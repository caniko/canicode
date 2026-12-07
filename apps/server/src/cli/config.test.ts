// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  DesktopBackendBootstrap,
  type DesktopBackendBootstrap as DesktopBackendBootstrapValue,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import packageJson from "../../package.json" with { type: "json" };
import { ServiceLauncherHostProcess } from "../cloud/serviceLauncherClient.ts";
import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
} from "../cloud/serviceProtocol.ts";
import { deriveServerPaths } from "../config.ts";
import { runtimeOptions } from "../native/NativeRuntimeConfig.ts";
import * as ProcessRunner from "../processRunner.ts";
import { acquireServerOwnership } from "../serverOwnership.ts";
import { resolveLocalOrigin } from "../startupAccess.ts";
import { resolveCliAuthConfig, resolveServerConfig } from "./config.ts";

const deriveExplicitServerPaths = (baseDir: string, devUrl: URL | undefined) =>
  deriveServerPaths(baseDir, devUrl, { baseDirIsExplicit: true });

const encodeDesktopBootstrap = Schema.encodeEffect(Schema.fromJsonString(DesktopBackendBootstrap));
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const makeDesktopBootstrap = (
  overrides: Partial<DesktopBackendBootstrapValue> = {},
): DesktopBackendBootstrapValue => ({
  mode: "desktop",
  noBrowser: true,
  port: 4888,
  t3Home: "/tmp/t3-bootstrap-home",
  host: "127.0.0.1",
  desktopBootstrapToken: "desktop-bootstrap-token",
  tailscaleServeEnabled: false,
  tailscaleServePort: 443,
  ...overrides,
});

const liveProcess = Effect.acquireRelease(
  Effect.promise(async () => {
    const child = NodeChildProcess.spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    await NodeEvents.EventEmitter.once(child, "spawn");
    return child;
  }),
  (child) =>
    Effect.promise(async () => {
      const exited = NodeEvents.EventEmitter.once(child, "exit");
      child.kill();
      await exited;
    }),
);

it.live("honors T3CODE_HOME through the executable without inheriting other T3CODE settings", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "canicode-bin-home-" });
    const home = NodePath.join(root, "legacy-home");
    const workspaceRoot = NodePath.join(root, "project");
    yield* fs.makeDirectory(workspaceRoot);
    const inherited = yield* HostProcess.Environment;
    const env = {
      PATH: inherited.PATH,
      SystemRoot: inherited.SystemRoot,
      HOME: root,
      USERPROFILE: root,
      DO_NOT_TRACK: "1",
      T3CODE_HOME: home,
      T3CODE_MODE: "invalid-inherited-mode",
    };
    const result = NodeChildProcess.execFileSync(
      process.execPath,
      [NodePath.resolve(import.meta.dirname, "../bin.ts"), "project", "import", "--file", "-"],
      {
        cwd: root,
        env,
        input: JSON.stringify([{ title: "fixture", workspaceRoot }]),
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    expect(JSON.parse(result)).toMatchObject({ created: 1 });
    expect((yield* fs.stat(NodePath.join(home, "userdata"))).type).toBe("Directory");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.layer(NodeServices.layer)("cli config resolution", (it) => {
  const defaultObservabilityConfig = {
    traceMinLevel: "Info",
    traceTimingEnabled: true,
    traceBatchWindowMs: 1_000,
    traceMaxBytes: 10 * 1024 * 1024,
    traceMaxFiles: 10,
    otlpEnabled: false,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpLogsUrl: undefined,
    otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
    otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
    otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
    otelEnvironment: OtelEnvironment.none,
    devAllowedOrigins: [],
  } as const;

  const openBootstrapFd = Effect.fn(function* (payload: DesktopBackendBootstrapValue) {
    const fs = yield* FileSystem.FileSystem;
    const filePath = yield* fs.makeTempFileScoped({ prefix: "t3-bootstrap-", suffix: ".ndjson" });
    const encoded = yield* encodeDesktopBootstrap(payload);
    yield* fs.writeFileString(filePath, `${encoded}\n`);
    return yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.openSync(filePath, "r")),
      // Windows cannot reopen the fd through /proc or /dev/fd, so the reader closes it.
      (fd) =>
        Effect.sync(() => {
          try {
            NodeFS.closeSync(fd);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EBADF") throw error;
          }
        }),
    );
  });

  it.effect("keeps stale records and supervised startup out of the manual launch preflight", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-preflight-" });
      const child = yield* liveProcess;
      assert(child.pid !== undefined);
      for (const [name, pid, mode, rejectRunningServer] of [
        ["stale", 2_147_483_647, "web", true],
        ["own-pid", process.pid, "web", true],
        ["desktop", child.pid, "desktop", true],
        ["serve", child.pid, "web", false],
      ] as const) {
        const baseDir = path.join(root, name);
        const stateDir = path.join(baseDir, "userdata");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "canicode\n");
        yield* fs.writeFileString(
          path.join(stateDir, "server.json"),
          yield* encodeUnknownJson({
            version: 1,
            pid,
            port: 3773,
            origin: "http://127.0.0.1:3773",
            startedAt: "2026-10-01T00:00:00.000Z",
          }),
        );
        const cwd = path.join(root, `${name}-project`);
        const configResult = yield* resolveServerConfig(
          {
            ...minimalWebFlags(baseDir),
            mode: Option.some(mode),
            port: Option.some(8788),
            cwd: Option.some(cwd),
          },
          Option.none(),
          { rejectRunningServer },
        ).pipe(
          Effect.provide(
            Layer.merge(
              NetService.layer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            ),
          ),
          Effect.result,
        );
        assert(Result.isSuccess(configResult));
        expect(configResult.success.cwd).toBe(cwd);
        expect(yield* fs.exists(cwd)).toBe(true);
      }
    }),
  );

  const acquireOwnership = (baseDir: string) =>
    acquireServerOwnership(NodePath.join(baseDir, "userdata", "server.json")).pipe(
      Effect.provide(Layer.merge(ProcessRunner.layer, NodeCrypto.layer)),
      Effect.provideService(HostProcess.HomeDirectory, baseDir),
      Effect.provideService(HostProcess.Environment, {}),
    );

  const resolveManualWebLaunch = (baseDir: string, cwd: string) =>
    resolveServerConfig({ ...minimalWebFlags(baseDir), cwd: Option.some(cwd) }, Option.none(), {
      rejectRunningServer: true,
    }).pipe(
      Effect.provide(
        Layer.merge(NetService.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
      ),
      Effect.mapError(String),
      Effect.result,
    );

  it.effect("refuses a manual web launch while a lock-aware server owns the T3 home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-preflight-live-" });
      yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "canicode\n");
      const child = yield* liveProcess;
      assert(child.pid !== undefined);
      const owner = yield* acquireOwnership(baseDir);
      yield* owner.publish({
        version: 1,
        pid: child.pid,
        port: 3773,
        origin: "http://127.0.0.1:3773",
        startedAt: "2026-10-01T00:00:00.000Z",
      });
      const cwd = path.join(baseDir, "project");
      const result = yield* resolveManualWebLaunch(baseDir, cwd);
      assert(Result.isFailure(result));
      expect(result.failure).toContain("A Canicode server is already running");
      expect(result.failure).toContain(`pid ${child.pid}`);
      expect(yield* fs.exists(cwd)).toBe(false);
    }),
  );

  it.effect(
    "allows a manual web launch when a lock-aware record's PID was reused by an unrelated process",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-preflight-reused-" });
        yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "canicode\n");
        const child = yield* liveProcess;
        assert(child.pid !== undefined);
        // The killed server's lock file stays behind, released.
        yield* Effect.scoped(acquireOwnership(baseDir));
        yield* fs.writeFileString(
          path.join(baseDir, "userdata", "server.json"),
          yield* encodeUnknownJson({
            version: 1,
            pid: child.pid,
            ownerId: "4ec9f94a-0000-4000-8000-000000000000",
            port: 3773,
            origin: "http://127.0.0.1:3773",
            startedAt: "2026-10-01T00:00:00.000Z",
          }),
        );
        const cwd = path.join(baseDir, "project");
        const result = yield* resolveManualWebLaunch(baseDir, cwd);
        expect(result).toEqual(Result.succeed(expect.objectContaining({ cwd })));
      }),
  );

  it.effect("does not expose an invalid reusable auth token", () =>
    Effect.gen(function* () {
      const secret = "short-secret";
      const baseDir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-cli-dev-auth-invalid-" })),
      );
      const flags = {
        mode: Option.some("web" as const),
        port: Option.some(8788),
        host: Option.none<string>(),
        baseDir: Option.some(baseDir),
        cwd: Option.none<string>(),
        devUrl: Option.some(new URL("http://127.0.0.1:5173")),
        noBrowser: Option.none<boolean>(),
        bootstrapFd: Option.none<number>(),
        autoBootstrapProjectFromCwd: Option.none<boolean>(),
        logWebSocketEvents: Option.none<boolean>(),
        tailscaleServeEnabled: Option.none<boolean>(),
        tailscaleServePort: Option.none<number>(),
        lan: Option.none<boolean>(),
      };
      const layerConfig = ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: { T3CODE_DEV_AUTH_TOKEN: secret } }),
      );
      const error = yield* resolveServerConfig(flags, Option.none()).pipe(
        Effect.provide(Layer.mergeAll(layerConfig, NetService.layer)),
        Effect.flip,
      );
      const desktop = yield* resolveServerConfig(
        { ...flags, mode: Option.some("desktop" as const) },
        Option.none(),
      ).pipe(Effect.provide(Layer.mergeAll(layerConfig, NetService.layer)));
      const staticWeb = yield* resolveServerConfig(
        { ...flags, devUrl: Option.none() },
        Option.none(),
      ).pipe(Effect.provide(Layer.mergeAll(layerConfig, NetService.layer)));

      expect(String(error)).not.toContain(secret);
      const serialized = yield* encodeUnknownJson(error);
      expect(serialized).not.toContain(secret);
      expect(desktop.devAuthToken).toBeUndefined();
      expect(staticWeb.devAuthToken).toBeUndefined();
    }),
  );

  it.effect("applies flag then env precedence over bootstrap envelope values", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "t3-cli-config-env-wins");
      const fd = yield* openBootstrapFd(
        makeDesktopBootstrap({
          port: 4888,
          host: "127.0.0.2",
          t3Home: "/tmp/t3-bootstrap-home",
          noBrowser: false,
          desktopBootstrapToken: "desktop-token",
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
        }),
      );
      const derivedPaths = yield* deriveExplicitServerPaths(
        baseDir,
        new URL("http://127.0.0.1:4173"),
      );

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.none(),
          port: Option.some(8788),
          host: Option.some("127.0.0.1"),
          baseDir: Option.none(),
          cwd: Option.none(),
          devUrl: Option.some(new URL("http://127.0.0.1:4173")),
          noBrowser: Option.none(),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
          tailscaleServeEnabled: Option.none(),
          tailscaleServePort: Option.none(),
          lan: Option.none(),
        },
        Option.some("Debug"),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_MODE: "web",
                  T3CODE_BOOTSTRAP_FD: String(fd),
                  CANICODE_HOME: baseDir,
                  T3CODE_NO_BROWSER: "true",
                  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "true",
                  T3CODE_LOG_WS_EVENTS: "true",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toMatchObject({
        logLevel: "Debug",
        ...defaultObservabilityConfig,
        mode: "web",
        port: 8788,
        cwd: process.cwd(),
        baseDir,
        ...derivedPaths,
        host: "127.0.0.1",
        staticDir: undefined,
        devUrl: new URL("http://127.0.0.1:4173"),
        noBrowser: true,
        startupPresentation: "browser",
        desktopBootstrapToken: "desktop-token",
        autoBootstrapProjectFromCwd: true,
        logWebSocketEvents: true,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      });
    }),
  );

  it.effect("selects compatible state homes in order without changing the state layout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { join } = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "canicode-cli-home-" });
      const flag = join(root, "flag");
      const canicode = join(root, "canicode");
      const m3 = join(root, "m3");
      const t3 = join(root, "t3");
      const worktreesDirectory = join(root, "projects", "worktrees");
      const rows = [
        {
          baseDir: flag,
          CANICODE_HOME: canicode,
          M3CODE_BASE_DIR: m3,
          T3CODE_HOME: t3,
          expected: flag,
        },
        {
          baseDir: undefined,
          CANICODE_HOME: canicode,
          M3CODE_BASE_DIR: m3,
          T3CODE_HOME: t3,
          expected: canicode,
        },
        {
          baseDir: undefined,
          CANICODE_HOME: "",
          M3CODE_BASE_DIR: m3,
          T3CODE_HOME: t3,
          expected: m3,
        },
        {
          baseDir: undefined,
          T3CODE_HOME: t3,
          expected: t3,
        },
        {
          baseDir: undefined,
          CANICODE_HOME: canicode,
          live: true,
          expected: canicode,
        },
        {
          baseDir: undefined,
          CANICODE_HOME: join(root, "checkout", ".canicode-dev"),
          live: true,
          expected: join(root, "checkout", ".canicode-dev"),
        },
        {
          baseDir: undefined,
          CANICODE_HOME: join(root, "dev-home-alias"),
          live: true,
          expected: join(root, "dev-home-alias"),
        },
        {
          baseDir: undefined,
          CANICODE_HOME: join(root, "linked-worktree", ".canicode-dev"),
          live: true,
          expected: join(root, "linked-worktree", ".canicode-dev"),
        },
      ];
      yield* fs.makeDirectory(join(root, "checkout", ".canicode-dev"), { recursive: true });
      yield* fs.symlink(join(root, "checkout", ".canicode-dev"), join(root, "dev-home-alias"));
      yield* fs.makeDirectory(join(root, "volume-dev-home"), { recursive: true });
      yield* fs.makeDirectory(join(root, "linked-worktree"), { recursive: true });
      yield* fs.symlink(
        join(root, "volume-dev-home"),
        join(root, "linked-worktree", ".canicode-dev"),
      );
      for (const { baseDir, expected, live, ...stateEnv } of rows) {
        const resolved = yield* resolveCliAuthConfig(
          {
            baseDir: Option.fromUndefinedOr(baseDir),
            devUrl: live ? Option.none() : Option.some(new URL("http://localhost:5173")),
          },
          Option.none(),
          { prepareDirectories: false },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              NetService.layer,
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: {
                    ...stateEnv,
                    CANICODE_WORKTREES_DIRECTORY: worktreesDirectory,
                    T3CODE_PORT: "3773",
                  },
                }),
              ),
            ),
          ),
        );
        expect(resolved.baseDir).toBe(expected);
        expect(resolved.stateDir).toBe(join(expected, "userdata"));
        expect(resolved.worktreesDir).toBe(
          live && expected === canicode ? worktreesDirectory : join(expected, "worktrees"),
        );
      }
    }),
  );

  it.effect("refuses an unmarked populated M3 home without modifying it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { join } = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "foreign-cli-home-" });
      const state = join(home, "userdata", "settings.json");
      yield* fs.makeDirectory(join(home, "userdata"));
      yield* fs.writeFileString(state, "{}\n");
      const error = yield* resolveCliAuthConfig({ baseDir: Option.none() }, Option.none()).pipe(
        Effect.provide(
          Layer.mergeAll(
            NetService.layer,
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { M3CODE_BASE_DIR: home } })),
          ),
        ),
        Effect.flip,
      );
      expect(String(error)).toContain("at an initialized Canicode base");
      expect(String(error)).toContain("migrate the existing data explicitly");
      expect(yield* fs.readDirectory(home)).toEqual(["userdata"]);
      expect(yield* fs.readFileString(state)).toBe("{}\n");
    }),
  );

  it.effect("forces noBrowser and disables auto-bootstrap for headless startup presentation", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "t3-cli-config-headless-base");
      const derivedPaths = yield* deriveExplicitServerPaths(baseDir, undefined);

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.some("web"),
          port: Option.some(3773),
          host: Option.none(),
          baseDir: Option.some(baseDir),
          cwd: Option.none(),
          devUrl: Option.none(),
          noBrowser: Option.none(),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
          tailscaleServeEnabled: Option.none(),
          tailscaleServePort: Option.none(),
          lan: Option.none(),
        },
        Option.none(),
        {
          startupPresentation: "headless",
        },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_NO_BROWSER: "false",
                  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "true",
                  T3CODE_OTLP_PROTOCOL: "invalid",
                  T3CODE_OTLP_EXPORT_INTERVAL_MS: "invalid",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toMatchObject({
        logLevel: "Info",
        ...defaultObservabilityConfig,
        mode: "web",
        port: 3773,
        cwd: process.cwd(),
        baseDir,
        ...derivedPaths,
        host: "127.0.0.1",
        staticDir: resolved.staticDir,
        devUrl: undefined,
        noBrowser: true,
        startupPresentation: "headless",
        desktopBootstrapToken: undefined,
        autoBootstrapProjectFromCwd: false,
        logWebSocketEvents: false,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      });
    }),
  );

  const minimalWebFlags = (baseDir: string) => ({
    mode: Option.some("web" as const),
    port: Option.some(3773),
    host: Option.none<string>(),
    baseDir: Option.some(baseDir),
    cwd: Option.none<string>(),
    devUrl: Option.none<URL>(),
    noBrowser: Option.none<boolean>(),
    bootstrapFd: Option.none<number>(),
    autoBootstrapProjectFromCwd: Option.none<boolean>(),
    logWebSocketEvents: Option.none<boolean>(),
    tailscaleServeEnabled: Option.none<boolean>(),
    tailscaleServePort: Option.none<number>(),
    lan: Option.none<boolean>(),
  });

  it.effect.each([
    {
      label: "bare --wg and default edge port",
      iface: "",
      platform: "linux",
      port: undefined,
      edgePort: 3773,
    },
    {
      label: "explicit interface with ephemeral edge",
      iface: "wg7",
      platform: "linux",
      port: 0,
      edgePort: 0,
    },
    {
      label: "external HTTPS edge on Windows",
      iface: "wg7",
      platform: "win32",
      port: 48001,
      external: "https://wg.example.net:9443",
    },
  ] as const)("keeps Node on loopback with $label", (input) =>
    Effect.gen(function* () {
      const baseDir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "canicode-cli-wg-" })),
      );
      const config = yield* resolveServerConfig(
        {
          ...minimalWebFlags(baseDir),
          host: Option.some("0.0.0.0"),
          port: Option.fromUndefinedOr(input.port),
          wgInterface: Option.some(input.iface),
          wgCidrs: ["10.50.0.0/24", "fd00::/64"],
          peerMesh: Option.some(true),
        },
        Option.none(),
      ).pipe(
        Effect.provideService(HostProcess.Platform, input.platform),
        Effect.provide(
          Layer.merge(
            NetService.layer,
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: "external" in input ? { CANICODE_EDGE_URL: input.external } : {},
              }),
            ),
          ),
        ),
      );
      expect(config).toMatchObject({
        host: "127.0.0.1",
        port: "external" in input ? input.port : 0,
      });
      expect(config.privateNetworkOnly).not.toBe(true);
      expect(runtimeOptions(config)).toMatchObject({
        wgInterface: input.iface || undefined,
        peerMesh: true,
        allowedCidrs: ["10.50.0.0/24", "fd00::/64"],
        edge: {
          requireWireguard: true,
          lan: false,
          edgePort: "edgePort" in input ? input.edgePort : undefined,
          externalEdgeUrl: "external" in input ? input.external : undefined,
        },
      });
    }),
  );

  it.effect.each([
    { host: "127.0.0.1", embedded: false },
    { host: "localhost", embedded: false },
    { host: "::1", embedded: false },
    { host: undefined, embedded: true },
    { host: "127.0.0.1", wg: "", enabled: "false", embedded: true },
    { host: "127.0.0.1", enabled: "true", embedded: true },
    { host: undefined, enabled: "0", embedded: false },
    { host: undefined, enabled: "false", embedded: false },
  ])("resolves interface-only ingress for $host (flag: $wg, env: $enabled)", (input) =>
    Effect.gen(function* () {
      const baseDir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "canicode-cli-wg-" })),
      );
      const config = yield* resolveServerConfig(
        {
          ...minimalWebFlags(baseDir),
          host: Option.fromUndefinedOr(input.host),
          port: Option.some(3773),
          wgInterface: Option.fromUndefinedOr(input.wg),
        },
        Option.none(),
      ).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provide(
          Layer.merge(
            NetService.layer,
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  CANICODE_WG_INTERFACE: "wg0",
                  ...(input.enabled !== undefined && { CANICODE_WG_ENABLED: input.enabled }),
                },
              }),
            ),
          ),
        ),
      );
      expect(config).toMatchObject({
        host: input.host === "::1" ? "::1" : "127.0.0.1",
        port: input.embedded ? 0 : 3773,
      });
      const native = runtimeOptions(config);
      expect(native.wgInterface).toBe("wg0");
      if (input.embedded) {
        expect(native.edge).toMatchObject({
          enabled: true,
          requireWireguard: true,
          edgePort: 3773,
        });
      } else {
        expect(native.edge).toBeUndefined();
      }
    }),
  );

  it.effect("rejects embedded WireGuard on Windows before binding", () =>
    Effect.gen(function* () {
      const baseDir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "canicode-cli-wg-windows-" })),
      );
      const failure = yield* resolveServerConfig(
        {
          ...minimalWebFlags(baseDir),
          wgInterface: Option.some(""),
        },
        Option.none(),
      ).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provide(
          Layer.merge(NetService.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
        ),
        Effect.flip,
      );
      expect(String(failure)).toContain(
        "Interface-bound WireGuard ingress is not supported on Windows",
      );
    }),
  );

  it.effect("binds, selects a port for and announces 127.0.0.1 when the host is localhost", () =>
    Effect.gen(function* () {
      const baseDir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-cli-localhost-host-" })),
      );
      const selected: Array<string | undefined> = [];
      const config = yield* resolveServerConfig(
        { ...minimalWebFlags(baseDir), port: Option.none(), host: Option.some("localhost") },
        Option.none(),
        {
          selectAutomaticPort: (_preferred, host) =>
            Effect.sync(() => {
              selected.push(host);
              return 50_123;
            }),
        },
      ).pipe(
        Effect.provide(
          Layer.merge(NetService.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
        ),
      );

      expect(config.host).toBe("127.0.0.1");
      expect(selected).toEqual(["127.0.0.1"]);
      expect(resolveLocalOrigin(config.host, config.port)).toBe("http://127.0.0.1:50123");
    }),
  );

  it.effect("uses the automatic port selector only when no port is configured", () =>
    Effect.gen(function* () {
      const baseDir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-cli-auto-port-" })),
      );
      const selected: Array<readonly [number, string | undefined]> = [];
      const selectAutomaticPort = (preferred: number, host: string | undefined) =>
        Effect.sync(() => {
          selected.push([preferred, host]);
          return 50_123;
        });
      const resolvePort = (flags: {
        readonly mode?: Option.Option<"web" | "desktop">;
        readonly port: Option.Option<number>;
        readonly host?: Option.Option<string>;
      }) =>
        resolveServerConfig({ ...minimalWebFlags(baseDir), ...flags }, Option.none(), {
          selectAutomaticPort,
        }).pipe(
          Effect.map((config) => config.port),
          Effect.provide(
            Layer.merge(
              NetService.layer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            ),
          ),
        );

      expect(yield* resolvePort({ port: Option.none() })).toBe(50_123);
      expect(yield* resolvePort({ port: Option.none(), host: Option.some("100.64.0.7") })).toBe(
        50_123,
      );
      expect(selected).toEqual([
        [3773, "127.0.0.1"],
        [3773, "100.64.0.7"],
      ]);
      expect(yield* resolvePort({ port: Option.some(8788) })).toBe(8788);
      expect(
        yield* resolvePort({ mode: Option.some("desktop" as const), port: Option.none() }),
      ).toBe(3773);
      expect(selected).toHaveLength(2);
    }),
  );

  it.effect(
    "resolves each signal's endpoint through T3CODE_OTLP_*_URL, an OTEL endpoint, the bootstrap envelope, and persisted Settings, in that order",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-cli-config-otel-precedence-",
        });
        const derivedPaths = yield* deriveExplicitServerPaths(baseDir, undefined);
        yield* fs.makeDirectory(path.dirname(derivedPaths.settingsPath), { recursive: true });
        yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "canicode\n");
        yield* fs.writeFileString(
          derivedPaths.settingsPath,
          `${JSON.stringify({ observability: { otlpLogsUrl: "http://settings:4318/v1/logs" } })}\n`,
        );

        const fd = yield* openBootstrapFd(
          makeDesktopBootstrap({
            otlpMetricsUrl: "http://bootstrap:4318/v1/metrics",
            otlpLogsUrl: "",
          }),
        );

        const resolved = yield* resolveServerConfig(
          {
            ...minimalWebFlags(baseDir),
            mode: Option.some("desktop"),
            port: Option.some(4888),
            bootstrapFd: Option.some(fd),
          },
          Option.none(),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: {
                    CANICODE_OTLP_ENABLED: "1",
                    T3CODE_OTLP_TRACES_URL: "http://t3:4318/v1/traces",
                    T3CODE_OTLP_HEADERS: "x-key=secret",
                    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://otel-traces:4318/custom",
                    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://otel-metrics:4318/custom",
                    OTEL_EXPORTER_OTLP_HEADERS: "x-key=otel",
                  },
                }),
              ),
              NetService.layer,
            ),
          ),
        );

        expect(resolved.otlpTracesUrl).toBe("http://t3:4318/v1/traces");
        expect(resolved.otlpTracesExport.headers).toEqual({ "x-key": "secret" });
        expect(resolved.otlpMetricsUrl).toBe("http://otel-metrics:4318/custom");
        expect(resolved.otlpMetricsExport).toEqual({
          ...DEFAULT_SIGNAL_EXPORT,
          protocol: "http/protobuf",
          headers: { "x-key": "otel" },
        });
        expect(resolved.otlpLogsUrl).toBe("http://settings:4318/v1/logs");
        expect(resolved.otlpLogsExport.headers).toBeUndefined();
        expect(resolved).toMatchObject({
          otlpTracesVariable: "T3CODE_OTLP_TRACES_URL",
          otlpMetricsVariable: "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
        });
        expect(resolved.otlpLogsVariable).toBeUndefined();
      }),
  );

  it.effect("falls back to the legacy OTLP opt-in only when the new flag is unset or empty", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const endpoint = "http://collector:4318/v1/traces";
      for (const flag of [undefined, "", "0", "false"]) {
        const resolved = yield* resolveServerConfig(minimalWebFlags(baseDir), Option.none()).pipe(
          Effect.provide(
            Layer.merge(
              NetService.layer,
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: {
                    ...(flag === undefined ? {} : { CANICODE_OTLP_ENABLED: flag }),
                    T3CODE_OTLP_ENABLED: "1",
                    T3CODE_OTLP_TRACES_URL: endpoint,
                  },
                }),
              ),
            ),
          ),
        );
        expect(resolved.otlpTracesUrl).toBe(flag ? undefined : endpoint);
      }
    }),
  );

  it.effect("defaults to loopback even under the service launcher unless LAN is enabled", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "t3-cli-config-service-host");
      const resolveHost = (input: {
        readonly connected: boolean;
        readonly env?: Record<string, string>;
      }) =>
        resolveServerConfig(minimalWebFlags(baseDir), Option.none()).pipe(
          Effect.map(({ host, privateNetworkOnly }) => ({ host, privateNetworkOnly })),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: input.env ?? {} })),
              NetService.layer,
            ),
          ),
          Effect.provideService(HostProcess.Environment, {
            [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify({
              protocol: SERVICE_LAUNCHER_PROTOCOL,
              childVersion: packageJson.version,
            }),
          }),
          Effect.provideService(ServiceLauncherHostProcess, {
            connected: input.connected,
            send: () => false,
            on: () => undefined,
            off: () => undefined,
          }),
        );

      expect(yield* resolveHost({ connected: true })).toEqual({
        host: "127.0.0.1",
        privateNetworkOnly: undefined,
      });
      // `service.env` reaches the server as its environment.
      expect(yield* resolveHost({ connected: true, env: { T3CODE_HOST: "127.0.0.1" } })).toEqual({
        host: "127.0.0.1",
        privateNetworkOnly: undefined,
      });
      expect(yield* resolveHost({ connected: true, env: { T3CODE_LAN: "false" } })).toEqual({
        host: "127.0.0.1",
        privateNetworkOnly: undefined,
      });
      expect(yield* resolveHost({ connected: false, env: { T3CODE_LAN: "true" } })).toEqual({
        host: "0.0.0.0",
        privateNetworkOnly: true,
      });
      // Without the launcher's IPC channel the context was inherited, e.g. by
      // `canicode serve` started from an agent inside the service.
      expect(yield* resolveHost({ connected: false })).toEqual({
        host: "127.0.0.1",
        privateNetworkOnly: undefined,
      });
    }),
  );
});
