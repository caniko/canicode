import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import {
  isLocalLoopbackHost,
  isWildcardHost,
  normalizeHostname,
} from "@t3tools/shared/hostClassification";
import {
  OtlpHeadersFromString,
  OtlpProtocol,
  type SignalExport,
} from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { parsePersistedServerObservabilitySettings } from "@t3tools/shared/serverSettings";
import { DesktopBackendBootstrap, PortSchema } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as LogLevel from "effect/LogLevel";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { Argument, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { readBootstrapEnvelope } from "../bootstrap.ts";
import * as ServerConfig from "../config.ts";
import {
  disabled,
  enabled,
  nativeRuntimeOptions,
  parseBoolEnv,
  parseCidrs,
  parseEdgeUrl,
  type WithNativeRuntimeOptions,
} from "../native/NativeRuntimeConfig.ts";
import { expandHomePath, resolveBaseDir } from "../os-jank.ts";
import { selfHostedOtlpUrl } from "../observability/selfHostedOtlp.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { isServerOwnershipHeld } from "../serverOwnership.ts";
import { resolveHostCliCommand } from "./invocation.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";

const modeFlag = Flag.Literals("mode", ServerConfig.RuntimeMode.literals).pipe(
  Flag.withDescription("Runtime mode. The server binds to loopback unless explicitly exposed."),
  Flag.optional,
);
const listenPortSchema = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_535 }));
export const portFlag = Flag.Int("port").pipe(
  Flag.withSchema(listenPortSchema),
  Flag.withDescription("Port for the HTTP/WebSocket server."),
  Flag.optional,
);
const hostFlag = Flag.String("host").pipe(
  Flag.withDescription("Host/interface to bind. Binding all interfaces also requires --lan."),
  Flag.optional,
);
export const baseDirFlag = Flag.String("base-dir").pipe(
  Flag.withDescription(
    "Explicit Canicode data directory; runtime state is stored under userdata (equivalent to CANICODE_HOME).",
  ),
  Flag.optional,
);
const devUrlFlag = Flag.String("dev-url").pipe(
  Flag.withSchema(Schema.URLFromString),
  Flag.withDescription("Dev web URL to proxy/redirect to (equivalent to VITE_DEV_SERVER_URL)."),
  Flag.optional,
);
const noBrowserFlag = Flag.Boolean("no-browser").pipe(
  Flag.withDescription("Disable automatic browser opening."),
  Flag.optional,
);
const bootstrapFdFlag = Flag.Int("bootstrap-fd").pipe(
  Flag.withSchema(Schema.Int),
  Flag.withDescription("Read one-time bootstrap secrets from the given file descriptor."),
  Flag.optional,
);
const autoBootstrapProjectFromCwdFlag = Flag.Boolean("auto-bootstrap-project-from-cwd").pipe(
  Flag.withDescription(
    "Create a project for the current working directory on startup when missing.",
  ),
  Flag.optional,
);
const logWebSocketEventsFlag = Flag.Boolean("log-websocket-events").pipe(
  Flag.withDescription(
    "Emit server-side logs for outbound WebSocket push traffic (equivalent to CANICODE_LOG_WS_EVENTS).",
  ),
  Flag.withAlias("log-ws-events"),
  Flag.optional,
);
const tailscaleServeFlag = Flag.Boolean("tailscale-serve").pipe(
  Flag.withDescription("Advanced: expose this backend over HTTPS with Tailscale Serve."),
  Flag.optional,
);
const tailscaleServePortFlag = Flag.Int("tailscale-serve-port").pipe(
  Flag.withSchema(PortSchema),
  Flag.withDescription("HTTPS port for Tailscale Serve when --tailscale-serve is enabled."),
  Flag.optional,
);
const lanFlag = Flag.Boolean("lan").pipe(
  Flag.withDescription(
    "Accept connections from your local network and tailnet, not only this machine (equivalent to CANICODE_LAN).",
  ),
  Flag.optional,
);
export const wgFlag = Flag.String("wg").pipe(
  Flag.withDescription(
    "Enable WireGuard ingress. Omit the interface to discover it automatically.",
  ),
  Flag.optional,
);
export const wgCidrFlag = Flag.String("wg-cidr").pipe(
  Flag.withDescription("Allow WireGuard connections and peer routes in this CIDR (repeatable)."),
  Flag.atLeast(0),
);
export const peerMeshFlag = Flag.Boolean("peer-mesh").pipe(
  Flag.withDescription("Enable native peer mesh (equivalent to CANICODE_PEER_MESH_ENABLED)."),
  Flag.optional,
);
const cloudflareAccessFlag = Flag.Boolean("cloudflare-access").pipe(
  Flag.withDescription("Advanced: allow managed Cloudflare tunnels for T3 Connect."),
  Flag.optional,
);

export const traceFileConfig = Config.String("T3CODE_TRACE_FILE").pipe(
  Config.option,
  Config.map(Option.getOrUndefined),
);
export const traceMaxFilesConfig = Config.Int("T3CODE_TRACE_MAX_FILES").pipe(
  Config.withDefault(10),
);

const LegacyOtlpConfig = Config.all({
  tracesUrl: Config.String("T3CODE_OTLP_TRACES_URL").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  metricsUrl: Config.String("T3CODE_OTLP_METRICS_URL").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  logsUrl: Config.String("T3CODE_OTLP_LOGS_URL").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  exportIntervalMs: Config.Int("T3CODE_OTLP_EXPORT_INTERVAL_MS").pipe(Config.withDefault(10_000)),
  headers: Config.schema(OtlpHeadersFromString, "T3CODE_OTLP_HEADERS").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  protocol: Config.schema(OtlpProtocol, "T3CODE_OTLP_PROTOCOL").pipe(
    Config.withDefault("http/json"),
  ),
});

const nonBlankHome = Option.filter((value: string) => value.trim().length > 0);

export const legacyHomeConfig = Config.all([
  Config.String("CANICODE_HOME").pipe(Config.option),
  Config.String("M3CODE_BASE_DIR").pipe(Config.option),
  Config.String("T3CODE_HOME").pipe(Config.option),
]).pipe(Config.map((homes) => Option.firstSomeOf(homes.map(nonBlankHome))));

const EnvServerConfig = Config.all({
  logLevel: Config.LogLevel("T3CODE_LOG_LEVEL").pipe(Config.withDefault("Info")),
  traceMinLevel: Config.LogLevel("T3CODE_TRACE_MIN_LEVEL").pipe(Config.withDefault("Info")),
  traceTimingEnabled: Config.Boolean("T3CODE_TRACE_TIMING_ENABLED").pipe(Config.withDefault(true)),
  traceFile: traceFileConfig,
  traceMaxBytes: Config.Int("T3CODE_TRACE_MAX_BYTES").pipe(Config.withDefault(10 * 1024 * 1024)),
  traceMaxFiles: traceMaxFilesConfig,
  traceBatchWindowMs: Config.Int("T3CODE_TRACE_BATCH_WINDOW_MS").pipe(Config.withDefault(1_000)),
  otlpEnabled: Config.all([
    Config.String("CANICODE_OTLP_ENABLED").pipe(Config.withDefault("")),
    Config.String("T3CODE_OTLP_ENABLED").pipe(Config.withDefault("")),
  ]).pipe(Config.map(([canicode, legacy]) => (canicode || legacy) === "1")),
  mode: Config.schema(ServerConfig.RuntimeMode, "T3CODE_MODE").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  port: Config.schema(listenPortSchema, "T3CODE_PORT").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  host: Config.String("T3CODE_HOST").pipe(Config.option, Config.map(Option.getOrUndefined)),
  home: legacyHomeConfig,
  worktreesDirectory: Config.String("CANICODE_WORKTREES_DIRECTORY").pipe(Config.withDefault("")),
  devUrl: Config.URL("VITE_DEV_SERVER_URL").pipe(Config.option, Config.map(Option.getOrUndefined)),
  devAllowedOrigins: Config.String("T3CODE_DEV_ALLOWED_ORIGINS").pipe(
    Config.withDefault(""),
    Config.map((value) =>
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  ),
  noBrowser: Config.Boolean("T3CODE_NO_BROWSER").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  bootstrapFd: Config.Int("T3CODE_BOOTSTRAP_FD").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  autoBootstrapProjectFromCwd: Config.Boolean("T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  logWebSocketEvents: Config.Boolean("T3CODE_LOG_WS_EVENTS").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  tailscaleServeEnabled: Config.Boolean("T3CODE_TAILSCALE_SERVE").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  tailscaleServePort: Config.Port("T3CODE_TAILSCALE_SERVE_PORT").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  lan: Config.Boolean("T3CODE_LAN").pipe(Config.option, Config.map(Option.getOrUndefined)),
  wgInterface: Config.String("CANICODE_WG_INTERFACE").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  wgEnabled: Config.String("CANICODE_WG_ENABLED").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  externalEdgeUrl: Config.String("CANICODE_EDGE_URL").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  peerMesh: Config.String("CANICODE_PEER_MESH_ENABLED").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  wgCidrs: Config.String("CANICODE_WG_CIDRS").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  tlsCert: Config.String("CANICODE_TLS_CERT").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  tlsKey: Config.String("CANICODE_TLS_KEY").pipe(Config.option, Config.map(Option.getOrUndefined)),
  disableProcessMonitor: Config.Boolean("CANICODE_DISABLE_PROCESS_MONITOR").pipe(
    Config.withDefault(false),
  ),
  cloudflareAccess: Config.Boolean("CANICODE_ENABLE_CLOUDFLARE_ACCESS").pipe(
    Config.withDefault(false),
  ),
});

const DevAuthTokenConfig = Config.Redacted("T3CODE_DEV_AUTH_TOKEN").pipe(
  Config.map((token) => Redacted.make(Redacted.value(token).trim())),
  Config.mapEffect((token) =>
    Redacted.value(token).length === 0 || Redacted.value(token).length >= 32
      ? Effect.succeed(token)
      : Effect.fail(
          new Config.ConfigError(
            new Schema.SchemaError(
              new SchemaIssue.InvalidValue({
                message: "T3CODE_DEV_AUTH_TOKEN must contain at least 32 characters.",
              }),
            ),
          ),
        ),
  ),
  Config.option,
  Config.map(Option.filter((token) => Redacted.value(token).length > 0)),
  Config.map(Option.getOrUndefined),
);

export interface CliServerFlags {
  readonly mode: Option.Option<ServerConfig.RuntimeMode>;
  readonly port: Option.Option<number>;
  readonly host: Option.Option<string>;
  readonly baseDir: Option.Option<string>;
  readonly cwd: Option.Option<string>;
  readonly devUrl: Option.Option<URL>;
  readonly noBrowser: Option.Option<boolean>;
  readonly bootstrapFd: Option.Option<number>;
  readonly autoBootstrapProjectFromCwd: Option.Option<boolean>;
  readonly logWebSocketEvents: Option.Option<boolean>;
  readonly tailscaleServeEnabled: Option.Option<boolean>;
  readonly tailscaleServePort: Option.Option<number>;
  readonly lan: Option.Option<boolean>;
  readonly wgInterface?: Option.Option<string>;
  readonly wgCidrs?: ReadonlyArray<string>;
  readonly peerMesh?: Option.Option<boolean>;
  readonly cloudflareAccess?: Option.Option<boolean>;
}

export interface CliAuthLocationFlags {
  readonly baseDir: Option.Option<string>;
  readonly devUrl?: Option.Option<URL>;
}

export const authLocationFlags = {
  baseDir: baseDirFlag,
  devUrl: devUrlFlag,
} as const;

export const projectLocationFlags = {
  baseDir: baseDirFlag,
} as const;

export const sharedServerCommandFlags = {
  mode: modeFlag,
  port: portFlag,
  host: hostFlag,
  baseDir: baseDirFlag,
  cwd: Argument.String("cwd").pipe(
    Argument.withDescription(
      "Working directory for provider sessions (defaults to the current directory).",
    ),
    Argument.optional,
  ),
  devUrl: devUrlFlag,
  noBrowser: noBrowserFlag,
  bootstrapFd: bootstrapFdFlag,
  autoBootstrapProjectFromCwd: autoBootstrapProjectFromCwdFlag,
  logWebSocketEvents: logWebSocketEventsFlag,
  tailscaleServeEnabled: tailscaleServeFlag,
  tailscaleServePort: tailscaleServePortFlag,
  lan: lanFlag,
  wgInterface: wgFlag,
  wgCidrs: wgCidrFlag,
  peerMesh: peerMeshFlag,
  cloudflareAccess: cloudflareAccessFlag,
} as const;

const resolveOptionPrecedence = <Value>(
  ...values: ReadonlyArray<Option.Option<Value>>
): Option.Option<Value> => Option.firstSomeOf(values);

const loadPersistedObservabilitySettings = Effect.fn(function* (settingsPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(settingsPath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) {
    return { otlpTracesUrl: undefined, otlpMetricsUrl: undefined, otlpLogsUrl: undefined };
  }

  const raw = yield* fs.readFileString(settingsPath).pipe(Effect.orElseSucceed(() => ""));
  return parsePersistedServerObservabilitySettings(raw);
});

export const normalizeServerCwdArgument = Effect.fn("config.normalizeServerCwdArgument")(function* (
  argument: string,
) {
  const cwd = argument.trimEnd();
  const trimmed = cwd.trimStart();
  if (cwd === trimmed || trimmed === "." || trimmed === "..") return trimmed;
  const path = yield* Path.Path;
  return path.parse(yield* expandHomePath(trimmed)).root === "" ? cwd : trimmed;
});

export const resolveServerConfig = Effect.fn("config.resolveServerConfig")(function* (
  flags: CliServerFlags,
  cliLogLevel: Option.Option<LogLevel.LogLevel>,
  options?: {
    readonly startupPresentation?: ServerConfig.StartupPresentation;
    readonly forceAutoBootstrapProjectFromCwd?: boolean;
    readonly rejectRunningServer?: boolean;
    readonly prepareDirectories?: boolean;
    readonly selectAutomaticPort?: (
      preferred: number,
      host: string | undefined,
    ) => Effect.Effect<number, NetService.NetError | CliError.UserError>;
  },
) {
  const { findAvailablePort } = yield* NetService.NetService;
  const selectAutomaticPort = options?.selectAutomaticPort ?? findAvailablePort;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const env = yield* EnvServerConfig;
  const normalizedFlags = {
    mode: flags.mode ?? Option.none(),
    port: flags.port ?? Option.none(),
    host: flags.host ?? Option.none(),
    baseDir: flags.baseDir ?? Option.none(),
    cwd: flags.cwd ?? Option.none(),
    devUrl: flags.devUrl ?? Option.none(),
    noBrowser: flags.noBrowser ?? Option.none(),
    bootstrapFd: flags.bootstrapFd ?? Option.none(),
    autoBootstrapProjectFromCwd: flags.autoBootstrapProjectFromCwd ?? Option.none(),
    logWebSocketEvents: flags.logWebSocketEvents ?? Option.none(),
    tailscaleServeEnabled: flags.tailscaleServeEnabled ?? Option.none(),
    tailscaleServePort: flags.tailscaleServePort ?? Option.none(),
    lan: flags.lan ?? Option.none(),
  } satisfies CliServerFlags;
  const bootstrapFd = Option.getOrUndefined(normalizedFlags.bootstrapFd) ?? env.bootstrapFd;
  const bootstrapEnvelope =
    bootstrapFd !== undefined
      ? yield* readBootstrapEnvelope(DesktopBackendBootstrap, bootstrapFd)
      : Option.none();
  const bootstrap = Option.getOrUndefined(bootstrapEnvelope);

  const mode: ServerConfig.RuntimeMode = Option.getOrElse(
    resolveOptionPrecedence(
      normalizedFlags.mode,
      Option.fromUndefinedOr(env.mode),
      Option.fromUndefinedOr(bootstrap?.mode),
    ),
    () => "web",
  );

  const devUrl = Option.getOrElse(
    resolveOptionPrecedence(normalizedFlags.devUrl, Option.fromUndefinedOr(env.devUrl)),
    () => undefined,
  );
  const devAuthToken =
    mode === "web" && devUrl !== undefined ? yield* DevAuthTokenConfig : undefined;
  const explicitBaseDir = Option.orElse(nonBlankHome(normalizedFlags.baseDir), () => env.home);
  const baseDir = yield* resolveBaseDir(
    Option.getOrUndefined(
      resolveOptionPrecedence(explicitBaseDir, Option.fromUndefinedOr(bootstrap?.t3Home)),
    ),
    { claim: options?.prepareDirectories !== false },
  );
  const rawCwd = Option.isSome(normalizedFlags.cwd)
    ? yield* normalizeServerCwdArgument(normalizedFlags.cwd.value)
    : process.cwd().trim();
  const cwd = path.resolve(yield* expandHomePath(rawCwd));
  const defaultPaths = yield* ServerConfig.deriveServerPaths(baseDir, devUrl, {
    baseDirIsExplicit: Option.isSome(explicitBaseDir),
  });
  const canonicalBaseDir = yield* fs
    .realPath(baseDir)
    .pipe(Effect.orElseSucceed(() => baseDir));
  const privateWorktrees =
    ServerConfig.usesPrivateWorktrees({ baseDir, devUrl }, path) ||
    ServerConfig.usesPrivateWorktrees({ baseDir: canonicalBaseDir, devUrl }, path);
  const worktreesDir = resolveWorktreesDirectory(
    privateWorktrees ? "" : env.worktreesDirectory,
    defaultPaths.worktreesDir,
    path,
    yield* HostProcess.HomeDirectory,
  );
  if (worktreesDir === null) {
    return yield* new CliError.UserError({
      cause: "CANICODE_WORKTREES_DIRECTORY must be an absolute directory, not a filesystem root.",
    });
  }
  const derivedPaths = { ...defaultPaths, worktreesDir };
  // An interactive CLI must not start over a discovered server. Lifetime locking
  // and supervisor handoff are separate; this preflight cannot arbitrate two starts.
  if (options?.rejectRunningServer && mode === "web") {
    const runtime = yield* readPersistedServerRuntimeState(derivedPaths.serverRuntimeStatePath);
    // A killed container can leave a record whose PID is now ours or an unrelated process's.
    // Lock-aware records are live only while their owner still holds the lock.
    if (
      Option.isSome(runtime) &&
      runtime.value.pid > 0 &&
      runtime.value.pid !== process.pid &&
      isProcessAlive(runtime.value.pid) &&
      (runtime.value.ownerId === undefined ||
        isServerOwnershipHeld(derivedPaths.serverRuntimeStatePath))
    ) {
      // Pair with this home explicitly; a linked worktree may have its own dev server.
      const { command: pairCommand } = yield* resolveHostCliCommand("pair", [
        "--base-dir",
        baseDir,
      ]);
      return yield* new CliError.UserError({
        cause: `A Canicode server is already running for ${baseDir} (pid ${runtime.value.pid}, ${runtime.value.origin}). To open it, run \`${pairCommand}\` and open the pairing URL it prints. To start another server, stop this one first or use a different --base-dir.`,
      });
    }
  }
  const serverTracePath = env.traceFile ?? derivedPaths.serverTracePath;
  if (options?.prepareDirectories !== false) {
    yield* fs.makeDirectory(cwd, { recursive: true });
    yield* ServerConfig.ensureServerDirectories(derivedPaths);
    yield* fs.makeDirectory(path.dirname(serverTracePath), { recursive: true });
  }
  const persistedObservabilitySettings = yield* loadPersistedObservabilitySettings(
    derivedPaths.settingsPath,
  );
  const startupPresentation = options?.startupPresentation ?? "browser";
  const isHeadlessStartup = startupPresentation === "headless";
  const noBrowser = Option.getOrElse(
    resolveOptionPrecedence(
      isHeadlessStartup ? Option.some(true) : Option.none(),
      normalizedFlags.noBrowser,
      Option.fromUndefinedOr(env.noBrowser),
      Option.fromUndefinedOr(bootstrap?.noBrowser),
    ),
    () => mode === "desktop",
  );
  const desktopBootstrapToken = bootstrap?.desktopBootstrapToken;
  const desktopBootstrapSecret = bootstrap?.desktopBootstrapSecret;
  const desktopReadinessSecret = bootstrap?.desktopReadinessSecret;
  const shellEnvironmentPrepared = bootstrap?.shellEnvironmentPrepared;
  const desktopTelemetryFd = bootstrap?.desktopTelemetryFd;
  const desktopTelemetryControlFd = bootstrap?.desktopTelemetryControlFd;
  const desktopAppUpdate = bootstrap?.desktopAppUpdate;
  const desktopBrowserFd = bootstrap?.desktopBrowserFd;
  const desktopBrowserControlFd = bootstrap?.desktopBrowserControlFd;
  const resourceMonitorPath = bootstrap?.resourceMonitorPath;
  const autoBootstrapProjectFromCwd = Option.getOrElse(
    resolveOptionPrecedence(
      Option.fromUndefinedOr(options?.forceAutoBootstrapProjectFromCwd),
      isHeadlessStartup ? Option.some(false) : Option.none(),
      normalizedFlags.autoBootstrapProjectFromCwd,
      Option.fromUndefinedOr(env.autoBootstrapProjectFromCwd),
    ),
    () => mode === "web",
  );
  const logWebSocketEvents = Option.getOrElse(
    resolveOptionPrecedence(
      normalizedFlags.logWebSocketEvents,
      Option.fromUndefinedOr(env.logWebSocketEvents),
    ),
    () => Boolean(devUrl),
  );
  const tailscaleServeEnabled = Option.getOrElse(
    resolveOptionPrecedence(
      normalizedFlags.tailscaleServeEnabled,
      Option.fromUndefinedOr(env.tailscaleServeEnabled),
      Option.fromUndefinedOr(bootstrap?.tailscaleServeEnabled),
    ),
    () => false,
  );
  const tailscaleServePort = Option.getOrElse(
    resolveOptionPrecedence(
      normalizedFlags.tailscaleServePort,
      Option.fromUndefinedOr(env.tailscaleServePort),
      Option.fromUndefinedOr(bootstrap?.tailscaleServePort),
    ),
    () => 443,
  );
  const staticDir = devUrl ? undefined : yield* ServerConfig.resolveStaticDir();
  const explicitHost = resolveOptionPrecedence(
    normalizedFlags.host,
    Option.fromUndefinedOr(env.host),
    Option.fromUndefinedOr(bootstrap?.host),
  ).pipe(
    Option.map((host) => {
      const normalized = normalizeHostname(host.trim());
      const authority = normalized.includes(":") ? `[${normalized}]` : normalized;
      const address = URL.parse(`http://${authority}`)?.hostname;
      if (isWildcardHost(address)) return normalizeHostname(address!);
      if (address === "[::1]") return "::1";
      // `localhost` resolves to either loopback family, and another OS account can hold this
      // port on the other one. Bind and announce one address so pairing URLs reach this server.
      return normalized === "localhost" ? "127.0.0.1" : host.trim();
    }),
  );
  const lan = Option.getOrUndefined(normalizedFlags.lan) ?? env.lan ?? false;
  const requestedHost = Option.getOrUndefined(explicitHost);
  const wg = Option.getOrUndefined(flags.wgInterface ?? Option.none());
  const wgInterface = wg?.trim() || env.wgInterface?.trim() || undefined;
  const wgCidrs = flags.wgCidrs ?? [];
  const tlsCert = env.tlsCert?.trim() || undefined;
  const tlsKey = env.tlsKey?.trim() || undefined;
  const externalEdgeUrl = env.externalEdgeUrl?.trim() || undefined;
  const externalEdgeOrigin = externalEdgeUrl && parseEdgeUrl(externalEdgeUrl)?.origin;
  if (externalEdgeUrl && !externalEdgeOrigin) {
    return yield* new CliError.UserError({ cause: "CANICODE_EDGE_URL must be an HTTP(S) origin." });
  }
  const edgeConfigured =
    (tlsCert !== undefined && tlsKey !== undefined) || Boolean(externalEdgeOrigin);
  // Loopback service units can provide an interface solely for peer route verification.
  const explicitLoopback = requestedHost !== undefined && isLocalLoopbackHost(requestedHost);
  const requireWireguard =
    wg !== undefined ||
    (!disabled(env.wgEnabled) &&
      (enabled(env.wgEnabled) ||
        (wgInterface !== undefined && (!explicitLoopback || edgeConfigured))));
  const edgeEnabled = requireWireguard || edgeConfigured;
  const embeddedEdge = edgeEnabled && !externalEdgeOrigin;
  if (embeddedEdge && requireWireguard && (yield* HostProcess.Platform) === "win32") {
    return yield* new CliError.UserError({
      cause:
        "Interface-bound WireGuard ingress is not supported on Windows; use an external CANICODE_EDGE_URL.",
    });
  }
  if (!edgeEnabled && (isWildcardHost(requestedHost) || requestedHost === "") && !lan) {
    return yield* new CliError.UserError({
      cause: "Binding all interfaces requires --lan (or T3CODE_LAN=true).",
    });
  }
  const privateNetworkOnly =
    !edgeEnabled &&
    lan &&
    (requestedHost === undefined || requestedHost === "" || isWildcardHost(requestedHost));
  const host = edgeEnabled
    ? "127.0.0.1"
    : requestedHost || (privateNetworkOnly ? "0.0.0.0" : "127.0.0.1");
  if ((tlsCert === undefined) !== (tlsKey === undefined)) {
    return yield* new CliError.UserError({
      cause: "Set both CANICODE_TLS_CERT and CANICODE_TLS_KEY to configure WireGuard edge TLS.",
    });
  }
  const port = yield* Option.match(
    resolveOptionPrecedence(
      normalizedFlags.port,
      Option.fromUndefinedOr(env.port),
      Option.fromUndefinedOr(bootstrap?.port),
    ),
    {
      onSome: (value) => Effect.succeed(value),
      onNone: () => {
        if (edgeEnabled || mode === "desktop") {
          return Effect.succeed(ServerConfig.DEFAULT_PORT);
        }
        return selectAutomaticPort(ServerConfig.DEFAULT_PORT, host);
      },
    },
  );
  if (port === 0 && !embeddedEdge) {
    return yield* new CliError.UserError({
      cause: "--port 0 requires an embedded WireGuard edge.",
    });
  }
  const logLevel = Option.getOrElse(cliLogLevel, () => env.logLevel);

  const otel = env.otlpEnabled ? yield* OtelEnvironment.load : OtelEnvironment.none;
  const legacy = env.otlpEnabled ? yield* LegacyOtlpConfig : undefined;

  const signalExport: SignalExport = {
    protocol: legacy?.protocol ?? "http/json",
    headers: legacy?.headers,
    exportIntervalMs: legacy?.exportIntervalMs ?? 10_000,
  };
  const resolveEndpoint = (
    signal: "traces" | "metrics" | "logs",
    url: string | undefined,
    bootstrapUrl: string | undefined,
    settingsUrl: string | undefined,
  ) => {
    if (!env.otlpEnabled) return undefined;
    const endpoint = OtelEnvironment.resolveSignalEndpoint(
      otel,
      signal,
      { url, export: signalExport },
      { bootstrapUrl, settingsUrl },
    );
    return endpoint && selfHostedOtlpUrl(env.otlpEnabled, endpoint.url) ? endpoint : undefined;
  };
  const traces = resolveEndpoint(
    "traces",
    legacy?.tracesUrl,
    bootstrap?.otlpTracesUrl,
    persistedObservabilitySettings.otlpTracesUrl,
  );
  const metrics = resolveEndpoint(
    "metrics",
    legacy?.metricsUrl,
    bootstrap?.otlpMetricsUrl,
    persistedObservabilitySettings.otlpMetricsUrl,
  );
  const logs = resolveEndpoint(
    "logs",
    legacy?.logsUrl,
    bootstrap?.otlpLogsUrl,
    persistedObservabilitySettings.otlpLogsUrl,
  );

  const config: WithNativeRuntimeOptions = {
    logLevel,
    traceMinLevel: env.traceMinLevel,
    traceTimingEnabled: env.traceTimingEnabled,
    traceBatchWindowMs: env.traceBatchWindowMs,
    traceMaxBytes: env.traceMaxBytes,
    traceMaxFiles: env.traceMaxFiles,
    otlpEnabled: env.otlpEnabled,
    otlpTracesUrl: traces?.url,
    otlpMetricsUrl: metrics?.url,
    otlpLogsUrl: logs?.url,
    otlpTracesExport: traces?.export ?? signalExport,
    otlpMetricsExport: metrics?.export ?? signalExport,
    otlpLogsExport: logs?.export ?? signalExport,
    ...(traces !== undefined ? { otlpTracesSource: traces.source } : {}),
    ...(traces?.variable !== undefined ? { otlpTracesVariable: traces.variable } : {}),
    ...(metrics !== undefined ? { otlpMetricsSource: metrics.source } : {}),
    ...(metrics?.variable !== undefined ? { otlpMetricsVariable: metrics.variable } : {}),
    ...(logs !== undefined ? { otlpLogsSource: logs.source } : {}),
    ...(logs?.variable !== undefined ? { otlpLogsVariable: logs.variable } : {}),
    otelEnvironment: otel,
    mode,
    port: embeddedEdge ? 0 : port,
    cwd,
    baseDir,
    ...derivedPaths,
    serverTracePath,
    host,
    ...(privateNetworkOnly ? { privateNetworkOnly } : {}),
    staticDir,
    devUrl,
    ...(devAuthToken === undefined ? {} : { devAuthToken }),
    devAllowedOrigins: env.devAllowedOrigins,
    noBrowser,
    startupPresentation,
    desktopBootstrapToken,
    ...(desktopBootstrapSecret === undefined ? {} : { desktopBootstrapSecret }),
    ...(desktopReadinessSecret === undefined ? {} : { desktopReadinessSecret }),
    ...(shellEnvironmentPrepared === undefined ? {} : { shellEnvironmentPrepared }),
    desktopTelemetryFd,
    desktopTelemetryControlFd,
    ...(desktopAppUpdate === undefined ? {} : { desktopAppUpdate }),
    desktopBrowserFd,
    desktopBrowserControlFd,
    resourceMonitorPath,
    autoBootstrapProjectFromCwd,
    logWebSocketEvents,
    tailscaleServeEnabled,
    tailscaleServePort,
    [nativeRuntimeOptions]: {
      wgInterface,
      allowedCidrs:
        wgCidrs.length > 0
          ? wgCidrs.flatMap((cidr) => parseCidrs(cidr) ?? [])
          : parseCidrs(env.wgCidrs),
      tls:
        tlsCert && tlsKey ? { cert: path.resolve(tlsCert), key: path.resolve(tlsKey) } : undefined,
      peerMesh:
        Option.getOrUndefined(flags.peerMesh ?? Option.none()) ?? parseBoolEnv(env.peerMesh),
      edge: edgeEnabled
        ? {
            enabled: true,
            requireWireguard,
            lan,
            externalEdgeUrl: externalEdgeOrigin || undefined,
            edgePort: embeddedEdge ? port : undefined,
          }
        : undefined,
      disableProcessMonitor: env.disableProcessMonitor,
      cloudflareAccess:
        Option.getOrUndefined(flags.cloudflareAccess ?? Option.none()) ?? env.cloudflareAccess,
    },
  };

  return config;
});

export const resolveCliAuthConfig = (
  flags: CliAuthLocationFlags,
  cliLogLevel: Option.Option<LogLevel.LogLevel>,
  options?: { readonly quietLogs?: boolean; readonly prepareDirectories?: boolean },
) => {
  const resolved = resolveServerConfig(
    {
      mode: Option.none(),
      port: Option.none(),
      host: Option.none(),
      baseDir: flags.baseDir,
      cwd: Option.none(),
      devUrl: flags.devUrl ?? Option.none(),
      noBrowser: Option.none(),
      bootstrapFd: Option.none(),
      autoBootstrapProjectFromCwd: Option.none(),
      logWebSocketEvents: Option.none(),
      tailscaleServeEnabled: Option.none(),
      tailscaleServePort: Option.none(),
      lan: Option.none(),
    },
    cliLogLevel,
    options,
  );
  // Logs go to stdout, where --json and --token-only print, and resolving can
  // log, for example when it sweeps abandoned attachment uploads.
  return options?.quietLogs === true
    ? resolved.pipe(Effect.provideService(References.MinimumLogLevel, "Error"))
    : resolved;
};

const DurationShorthandPattern = /^(?<value>\d+)(?<unit>ms|s|m|h|d|w)$/i;

const parseDurationInput = (value: string): Duration.Duration | null => {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  const shorthand = DurationShorthandPattern.exec(trimmed);
  const normalizedInput = shorthand?.groups
    ? (() => {
        const amountText = shorthand.groups.value;
        const unitText = shorthand.groups.unit;
        if (typeof amountText !== "string" || typeof unitText !== "string") {
          return null;
        }

        const amount = Number.parseInt(amountText, 10);
        if (!Number.isFinite(amount)) return null;

        switch (unitText.toLowerCase()) {
          case "ms":
            return `${amount} millis`;
          case "s":
            return `${amount} seconds`;
          case "m":
            return `${amount} minutes`;
          case "h":
            return `${amount} hours`;
          case "d":
            return `${amount} days`;
          case "w":
            return `${amount} weeks`;
          default:
            return null;
        }
      })()
    : (trimmed as Duration.Input);

  if (normalizedInput === null) return null;

  const decoded = Duration.fromInput(normalizedInput as Duration.Input);
  return Option.isSome(decoded) ? decoded.value : null;
};

export const DurationFromString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Duration,
    SchemaTransformation.transformEffect({
      decode: (value) => {
        const duration = parseDurationInput(value);
        if (duration !== null) {
          return Effect.succeed(duration);
        }
        return Effect.fail(
          new SchemaIssue.InvalidValue({
            message: "Invalid duration. Use values like 5m, 1h, 30d, or 15 minutes.",
          }),
        );
      },
      encode: (duration) => Effect.succeed(Duration.format(duration)),
    }),
  ),
);
