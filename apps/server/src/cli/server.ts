import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveWorktreeT3Home } from "@t3tools/shared/devHome";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { awaitServiceLauncherStop } from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import { runtimeOptions } from "../native/NativeRuntimeConfig.ts";
import { hasCloudPublicConfig } from "../cloud/publicConfig.ts";
import { SystemdSocket, SystemdSocketError } from "../systemdSocket.ts";
import { stopOnLauncherLoss } from "../launcherWatch.ts";
import { resolveBaseDir } from "../os-jank.ts";
import * as DatabaseMaintenance from "../persistence/DatabaseMaintenance.ts";
import * as ProcessRunner from "../processRunner.ts";
import { SuppressStartupPairing } from "../startupAccess.ts";
import * as AutomaticPort from "./automaticPort.ts";
import {
  type CliServerFlags,
  legacyHomeConfig,
  normalizeServerCwdArgument,
  resolveServerConfig,
  sharedServerCommandFlags,
} from "./config.ts";
import { attachMatchingServer } from "./pair.ts";

const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

// Untraced: a span that lasts the whole process would parent everything the server does.
const runServerCommand = Effect.fnUntraced(function* (
  flags: CliServerFlags,
  options?: {
    readonly startupPresentation?: ServerConfig.StartupPresentation;
    readonly forceAutoBootstrapProjectFromCwd?: boolean;
    readonly rejectRunningServer?: boolean;
    readonly suppressStartupPairing?: boolean;
  },
) {
  const socket = yield* SystemdSocket;
  if (
    socket !== undefined &&
    (!options?.suppressStartupPairing ||
      Option.isNone(flags.port) ||
      flags.port.value <= 0 ||
      Option.getOrUndefined(flags.host) !== "0.0.0.0" ||
      !Option.getOrUndefined(flags.lan) ||
      Option.isSome(flags.bootstrapFd) ||
      hasCloudPublicConfig)
  )
    return yield* new SystemdSocketError({});
  let baseDir = flags.baseDir;
  if (
    options?.rejectRunningServer &&
    Option.isNone(flags.bootstrapFd) &&
    Option.isNone(flags.devUrl)
  ) {
    const mode = yield* Config.String("T3CODE_MODE").pipe(Config.option);
    const bootstrapFd = yield* Config.String("T3CODE_BOOTSTRAP_FD").pipe(Config.option);
    const devUrl = yield* Config.String("VITE_DEV_SERVER_URL").pipe(Config.option);
    if (
      Option.getOrUndefined(Option.orElse(flags.mode, () => mode)) !== "desktop" &&
      Option.isNone(bootstrapFd) &&
      Option.isNone(devUrl)
    ) {
      const explicitHome = Option.filter(baseDir, (value) => value.trim().length > 0);
      const worktreeHome = Option.isNone(explicitHome)
        ? yield* resolveWorktreeT3Home(yield* HostProcess.WorkingDirectory)
        : undefined;
      const envHome = yield* legacyHomeConfig;
      const home = yield* resolveBaseDir(
        worktreeHome ?? Option.getOrUndefined(Option.orElse(explicitHome, () => envHome)),
      );
      baseDir = Option.some(home);
      const noBrowser = yield* Config.Boolean("T3CODE_NO_BROWSER").pipe(Config.withDefault(false));
      if (
        yield* attachMatchingServer(
          home,
          Option.getOrElse(flags.noBrowser, () => noBrowser),
          Option.getOrUndefined(flags.cwd),
        )
      )
        return;
    }
  }
  const logLevel = yield* GlobalFlag.LogLevel;
  const selectAutomaticPort = yield* AutomaticPort.make.pipe(Effect.provide(ProcessRunner.layer));
  const config = yield* resolveServerConfig({ ...flags, baseDir }, logLevel, {
    ...options,
    prepareDirectories: false,
    selectAutomaticPort,
  });
  if (socket !== undefined) {
    const native = runtimeOptions(config);
    if (
      config.mode === "desktop" ||
      config.devUrl ||
      !config.privateNetworkOnly ||
      config.tailscaleServeEnabled ||
      native.edge ||
      native.tls ||
      native.peerMesh ||
      native.cloudflareAccess ||
      native.wgInterface
    )
      return yield* new SystemdSocketError({});
  }
  const { prepareServerStartup } = yield* Effect.promise(
    () => import("../serverRuntimeStartup.ts"),
  );
  const exitCode = yield* prepareServerStartup(config);
  if (exitCode !== 0) {
    process.exitCode = exitCode;
    return;
  }
  const { runServer } = yield* Effect.promise(() => import("../server.ts"));
  const run = Effect.raceFirst(
    runServer.pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(SuppressStartupPairing, options?.suppressStartupPairing ?? false),
    ),
    awaitServiceLauncherStop().pipe(Effect.andThen(Effect.interrupt)),
  ).pipe(
    // Settings' Reclaim stops the server; repair once the database is closed, before the restart.
    Effect.ensuring(
      DatabaseMaintenance.runRequestedReclaim(config.dbPath).pipe(
        Effect.provide(DatabaseMaintenance.layer),
      ),
    ),
  );
  if (config.mode !== "desktop" || config.desktopBootstrapToken === undefined) return yield* run;
  return yield* stopOnLauncherLoss(run);
});

export const runDefaultServerCommand = Effect.fnUntraced(function* (flags: CliServerFlags) {
  if (Option.isSome(flags.cwd)) {
    const cwd = yield* normalizeServerCwdArgument(flags.cwd.value);
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const explicitPath =
      cwd === "." ||
      cwd === ".." ||
      cwd === "~" ||
      /[/\\]/.test(cwd) ||
      (platform === "win32" && /^[a-z]:/i.test(cwd));
    if (!explicitPath && (!(yield* fs.exists(cwd)) || (yield* fs.stat(cwd)).type !== "Directory")) {
      return yield* new CliError.UserError({
        cause: cwd,
        userMessage: `Unknown command ${yield* encodeCommand(cwd)}. Use "canicode --help" for commands or an explicit path such as "canicode ./my-project" for a new directory.`,
      });
    }
  }
  return yield* runServerCommand(flags, { rejectRunningServer: true });
});

export const startCommand = Command.make("start", { ...sharedServerCommandFlags }).pipe(
  Command.withDescription("Same as `canicode`."),
  Command.unlisted,
  Command.withHandler((flags) => runServerCommand(flags, { rejectRunningServer: true })),
);

// Serve never bootstraps a project, so it does not offer the flag that asks for one.
const { autoBootstrapProjectFromCwd: _, ...serveCommandFlags } = sharedServerCommandFlags;

export const serveCommand = Command.make("serve", {
  ...serveCommandFlags,
  startupPairing: Flag.Boolean("startup-pairing").pipe(
    Flag.withDefault(true),
    Flag.withDescription(
      "Mint and print a startup pairing credential. Disable with --no-startup-pairing.",
    ),
  ),
}).pipe(
  Command.withShortDescription("Run Canicode in this terminal, with no browser."),
  Command.withDescription(
    "Run Canicode in this terminal without opening a browser, and print pairing details. Use --wg [IFACE] for WireGuard access. The background service runs this command without printing credentials; get one with `canicode pair`.",
  ),
  Command.withHandler((flags) =>
    runServerCommand(
      { ...flags, autoBootstrapProjectFromCwd: Option.none() },
      {
        startupPresentation: "headless",
        forceAutoBootstrapProjectFromCwd: false,
        suppressStartupPairing: !flags.startupPairing,
      },
    ),
  ),
);
