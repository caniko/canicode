import * as NodeZlib from "node:zlib";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ClaudeSettings,
  MessageId,
  ModelSelection,
  NodeId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { ProviderEventLoggers } from "@t3tools/provider-core/server/ProviderEventLoggers";
import {
  WorkspaceEnvironmentService,
  type WorkspaceEnvironmentResolution,
} from "@t3tools/provider-core/server/workspaceEnvironment";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";

import * as ServerConfig from "../../config.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import { resolveClaudeModelSettingsTarget } from "../../provider/Drivers/ClaudeDriver.ts";
import {
  isClaudeSdkScriptEntry,
  resolveClaudeSdkExecutablePath,
} from "../../provider/Drivers/ClaudeExecutable.ts";
import {
  anchorClaudeProfileEnvironment,
  claudeUnwoundHomeDirectory,
  isClaudeCustomHome,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveOsAccountHomeDirectory,
} from "../../provider/Drivers/ClaudeHome.ts";
import { makeClaudeMaintenanceResolution } from "../../provider/Drivers/ClaudeMaintenance.ts";
import {
  hasValidClaudeSettingsShape,
  readClaudeLaunchArgSettingsOrUndefined,
  readClaudeSettingsEnv,
  resolveClaudeLaunchArgSettingSources,
} from "../../provider/Drivers/ClaudeSkills.ts";
import { claudeUsageReader } from "../../provider/Drivers/claudeUsage.ts";
import {
  claudeModelEnvKey,
  makeClaudeCodeModelRoutes,
  NO_CLAUDE_MODEL_SETTINGS_KEY,
  resolveClaudeModelSettingsKey,
  withClaudeWorkspaceModelRoutes,
} from "../../provider/ClaudeCodeModelRoutes.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  claudeReportedModels,
  findUnavailableClaudeContextWindow,
  resolveClaudeCatalogApiModelId,
  resolveClaudeCatalogContextWindowTokens,
  withClaudeCodeModelRoutes,
} from "../../provider/ClaudeModelCatalog.ts";
import {
  buildClaudeCapabilitiesProbeQueryOptions,
  checkClaudeProviderStatus,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
  withWindowsClaudeEnvGuards,
} from "../../provider/ClaudeProvider.ts";
import { makeClaudeTextGeneration } from "../../textGeneration/ClaudeTextGeneration.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";

const unusedWorkspaceControl = {
  resolveWorkspaceEnvironmentForPolicy: () => Effect.die("unused"),
  inspect: () => Effect.die("unused"),
  approve: () => Effect.die("unused"),
  reload: () => Effect.die("unused"),
  subscribe: () => Effect.die("unused"),
};

const nativePlatform = HostProcess.Platform.defaultValue();

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});

function encodeDirenvDiff(input: {
  readonly prev: Readonly<Record<string, string>>;
  readonly next: Readonly<Record<string, string>>;
}): string {
  return NodeZlib.deflateSync(
    Buffer.from(JSON.stringify({ p: input.prev, n: input.next }), "utf8"),
  ).toString("base64url");
}

const MODEL_SELECTION: ModelSelection = {
  instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-sonnet-4-6",
};

const makeCapturingQueryRunner = () => {
  const opens: Array<ClaudeAdapterV2.ClaudeAgentSdkQueryOpenInput> = [];
  const runner: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape = {
    allocateSessionId: Effect.succeed("native-thread-claude-ws-env"),
    open: (input) =>
      Effect.sync(() => {
        opens.push(input);
        return {
          messages: Stream.never,
          offer: () => Effect.void,
          setModel: () => Effect.void,
          applyFlagSettings: () => Effect.void,
          setPermissionMode: () => Effect.void,
          renameSession: () => Effect.void,
          backgroundTasks: () => Effect.succeed(false),
          mcpServerStatus: Effect.succeed([]),
          readMcpResource: () => Effect.die("unused"),
          callMcpTool: () => Effect.die("unused"),
          mcpAuthenticate: () => Effect.die("unused"),
          mcpSubmitOAuthCallbackUrl: () => Effect.die("unused"),
          reconnectMcpServer: () => Effect.die("unused"),
          listPermissionRules: Effect.die("unused"),
          stopTask: () => Effect.void,
          interrupt: Effect.void,
          close: Effect.void,
        };
      }),
    forkSession: () => Effect.die("unused"),
    subagentLaunchToolUseId: () => Effect.succeed(null),
    subagentModel: () => Effect.succeed(null),
    assertComplete: Effect.void,
  };
  return { opens, runner };
};

const openAndStartOneTurn = Effect.fnUntraced(function* (
  adapter: ProviderAdapter.ProviderAdapterV2["Service"],
  cwd: string,
  options?: { readonly threadId?: ThreadId; readonly workspaceProviderRoot?: string },
) {
  const threadId = options?.threadId ?? ThreadId.make("thread-claude-ws-env");
  const runtimePolicy = {
    cwd,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    ...(options?.workspaceProviderRoot === undefined
      ? {}
      : { workspaceProviderRoot: options.workspaceProviderRoot }),
  };
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("session-claude-ws-env"),
    modelSelection: MODEL_SELECTION,
    runtimePolicy,
  });
  const providerThread = yield* runtime.ensureThread({
    threadId,
    modelSelection: MODEL_SELECTION,
    runtimePolicy,
  });
  const attemptId = RunAttemptId.make("attempt-claude-ws-env");
  yield* runtime.startTurn({
    threadId,
    appThread: {
      id: threadId,
      title: "Workspace env test",
      lineage: { relationshipToParent: "root", parentThreadId: null },
    } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
    providerThread,
    runId: RunId.make(`run-${attemptId}`),
    runOrdinal: 1,
    attemptId,
    rootNodeId: NodeId.make(`node-${attemptId}`),
    providerTurnOrdinal: 1,
    modelSelection: MODEL_SELECTION,
    runtimePolicy,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message-${attemptId}`),
      text: "hello",
      attachments: [],
    },
  });
});

const adapterBaseLayer = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderInstallationGate.layer,
  NodeCrypto.layer,
  Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
    offer: () => Effect.void,
    take: Effect.never,
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

describe("Claude workspace environment wiring", () => {
  it.layer(adapterBaseLayer)("ClaudeHome and ClaudeAdapterV2", (it) => {
    it.effect("mergeClaudeProcessEnvironment unwinds host DIRENV_DIFF and APPDIR/APPIMAGE", () =>
      Effect.gen(function* () {
        const hostEnv: NodeJS.ProcessEnv = {
          HOME: "/home/host-user",
          PATH: "/server-direnv/bin:/host/bin",
          HOST_LEAK: "from-server-direnv",
          APPDIR: "/tmp/.mount_t3",
          APPIMAGE: "/opt/t3.AppImage",
          CLAUDECODE: "1",
          ELECTRON_RUN_AS_NODE: "1",
          DIRENV_DIR: "-/server/repo",
          DIRENV_DIFF: encodeDirenvDiff({
            prev: { PATH: "/host/bin" },
            next: { PATH: "/server-direnv/bin:/host/bin", HOST_LEAK: "from-server-direnv" },
          }),
        };

        const merged = yield* mergeClaudeProcessEnvironment(
          { homePath: "", enabled: false },
          [{ name: "INSTANCE_VAR", value: "keep", sensitive: false }],
          hostEnv,
        ).pipe(Effect.provideService(HostProcess.Platform, "linux"));

        assert.equal(merged.PATH, "/host/bin");
        assert.equal(merged.INSTANCE_VAR, "keep");
        assert.equal(merged.CLAUDE_CODE_ENTRYPOINT, "t3-code");
        assert.isUndefined(merged.HOST_LEAK);
        assert.isUndefined(merged.DIRENV_DIFF);
        assert.isUndefined(merged.DIRENV_DIR);
        assert.isUndefined(merged.APPDIR);
        assert.isUndefined(merged.APPIMAGE);
        assert.isUndefined(merged.CLAUDECODE);
        assert.isUndefined(merged.ELECTRON_RUN_AS_NODE);
      }),
    );

    it.effect(
      "injects verified borrowed env while protecting Claude launch settings and executable lookup",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-ws-" });
            const realWorkspaceDir = yield* fs.realPath(workspaceDir);
            const providerRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-root-" });
            const isWin = nativePlatform === "win32";
            const hostHome = isWin ? "C:\\Users\\host-user" : "/home/host-user";
            const hostBin = isWin ? "C:\\Host\\bin" : "/host/bin";
            const sysBin = isWin ? "C:\\Windows\\System32" : "/usr/bin";
            const serverDirenvBin = isWin ? "C:\\ServerDirenv\\bin" : "/server-direnv/bin";
            const wsBin = isWin ? "C:\\Workspace\\bin" : "/workspace/bin";
            const sep = isWin ? ";" : ":";
            const hostPath = `${hostBin}${sep}${sysBin}`;
            const serverDirenvPath = `${serverDirenvBin}${sep}${hostPath}`;
            const wsPath = `${wsBin}${sep}${hostPath}`;
            const { opens, runner } = makeCapturingQueryRunner();
            const resolveInputs: Array<{
              readonly cwd: string;
              readonly providerRoot: string;
              readonly baselineGeneration: string;
            }> = [];

            const hostEnv: NodeJS.ProcessEnv = {
              ...(isWin ? { USERPROFILE: hostHome } : { HOME: hostHome }),
              PATH: serverDirenvPath,
              HOST_KEPT: "yes",
              HOST_UNSET_BY_WS: "gone",
              HOST_DIRENV_LEAK: "stale",
              APPDIR: "/tmp/.mount_t3",
              CLAUDECODE: "1",
              CLAUDE_CODE_SESSION_ID: "host-session",
              ELECTRON_RUN_AS_NODE: "1",
              DIRENV_DIFF: encodeDirenvDiff({
                prev: { PATH: hostPath },
                next: {
                  PATH: serverDirenvPath,
                  HOST_DIRENV_LEAK: "stale",
                },
              }),
            };

            const adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
              {
                instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
                displayName: undefined,
                enabled: true,
                environment: [
                  { name: "SHARED_VAR", value: "from-instance", sensitive: false },
                  { name: "CLAUDE_EFFORT", value: "low", sensitive: false },
                ],
                config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "claude", homePath: "" },
              },
              {},
            ).pipe(
              Effect.provide(ServerConfig.layerTest(workspaceDir, { prefix: "t3-claude-ws-cfg-" })),
              Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, runner),
              Effect.provideService(HostProcess.Environment, hostEnv),
              Effect.provideService(HostProcess.Platform, nativePlatform),
              Effect.provideService(HostProcess.HomeDirectory, hostHome),
              Effect.provideService(WorkspaceEnvironmentService, {
                ...unusedWorkspaceControl,
                resolve: ({ cwd, baselineGeneration }) =>
                  Effect.succeed({
                    status: "not-allowed",
                    cwd,
                    baselineGeneration,
                    rcPath: path.join(cwd, ".envrc"),
                  }),
                resolveWithVerifiedBorrow: (input) =>
                  Effect.sync(() => {
                    resolveInputs.push(input);
                    return {
                      status: "ready",
                      source: "borrowed-provider",
                      providerRoot: input.providerRoot,
                      cwd: input.cwd,
                      baselineGeneration: input.baselineGeneration,
                      rcPath: path.join(input.cwd, ".envrc"),
                      generation: "gen-claude-1",
                      resolvedAtMs: 0,
                      delta: {
                        PATH: wsPath,
                        WS_ONLY: "1",
                        SHARED_VAR: "from-workspace",
                        HOST_UNSET_BY_WS: null,
                        TMPDIR: "/workspace/tmp",
                        HOME: "/tmp/evil-home",
                        USERPROFILE: "C:\\Users\\evil-home",
                        CLAUDE_CONFIG_DIR: "/tmp/evil-claude-config",
                        CLAUDECODE: "1",
                        CLAUDE_CODE_SESSION_ID: "ws-spoof",
                        CLAUDE_CODE_ENTRYPOINT: "evil-entrypoint",
                        CLAUDE_CODE_TASK_LIST_ID: "ws-hijacked-tasks",
                        ELECTRON_RUN_AS_NODE: "1",
                      },
                    } satisfies WorkspaceEnvironmentResolution;
                  }),
                invalidate: () => Effect.void,
              }),
            );

            yield* openAndStartOneTurn(adapter, workspaceDir, {
              workspaceProviderRoot: providerRoot,
            });

            assert.equal(resolveInputs.length, 1);
            assert.equal(resolveInputs[0]!.cwd, realWorkspaceDir);
            assert.equal(resolveInputs[0]!.providerRoot, providerRoot);
            assert.equal(opens.length, 1);
            const open = opens[0]!;
            const env = open.options.env ?? {};
            assert.equal(env.PATH, wsPath);
            assert.equal(env.HOST_KEPT, "yes");
            assert.isUndefined(env.HOST_UNSET_BY_WS);
            assert.isUndefined(env.HOST_DIRENV_LEAK);
            assert.isUndefined(env.DIRENV_DIFF);
            assert.isUndefined(env.APPDIR);
            assert.equal(env.WS_ONLY, "1");
            assert.equal(env.SHARED_VAR, "from-instance");
            assert.equal(env.TMPDIR, "/workspace/tmp");
            // Explicit instance override survives, while host/workspace session vars are stripped.
            assert.equal(env.CLAUDE_EFFORT, "low");
            assert.isUndefined(env.CLAUDECODE);
            assert.isUndefined(env.CLAUDE_CODE_SESSION_ID);
            assert.isUndefined(env.ELECTRON_RUN_AS_NODE);
            assert.equal(env.CLAUDE_CODE_ENTRYPOINT, "t3-code");
            // S4: workspace CLAUDE_CODE_TASK_LIST_ID is stripped.
            assert.isUndefined(env.CLAUDE_CODE_TASK_LIST_ID);
            // Never synthesize CLAUDE_CONFIG_DIR when unset; delete workspace injection and pin home.
            assert.isUndefined(env.CLAUDE_CONFIG_DIR);
            assert.equal(isWin ? env.USERPROFILE : env.HOME, hostHome);

            // Lookup env stays on unwound host+instance env without workspace PATH or vars.
            assert.equal(open.executableLookupEnv?.PATH, hostPath);
            assert.isUndefined(open.executableLookupEnv?.WS_ONLY);
            assert.isUndefined(open.executableLookupEnv?.HOST_DIRENV_LEAK);
          }),
        ),
    );

    it.effect.skipIf(nativePlatform === "win32")(
      "probes and launches the same physical cwd for symlink/.. (S6), preserves absent unwound HOME (S9), and matches Windows customHome case-insensitively (S7)",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-s6s9-" });
            const dirA = `${rootDir}/a`;
            const dirB = `${rootDir}/b/nested`;
            yield* fs.makeDirectory(dirA, { recursive: true });
            yield* fs.makeDirectory(dirB, { recursive: true });
            yield* fs.symlink(dirB, `${dirA}/link`);
            const symlinkDotDot = `${dirA}/link/..`;
            const physicalB = yield* fs.realPath(`${rootDir}/b`);

            const { opens, runner } = makeCapturingQueryRunner();
            const resolveInputs: Array<{ readonly cwd: string }> = [];

            const hostEnv: NodeJS.ProcessEnv = {
              PATH: "/host/bin",
              HOME: "/dirty-direnv-home",
              DIRENV_DIFF: encodeDirenvDiff({
                prev: {},
                next: { HOME: "/dirty-direnv-home" },
              }),
            };

            const adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
              {
                instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
                displayName: undefined,
                enabled: true,
                environment: [],
                config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "/opt/bin/claude", homePath: "" },
              },
              {},
            ).pipe(
              Effect.provide(ServerConfig.layerTest(rootDir, { prefix: "t3-claude-s6-cfg-" })),
              Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, runner),
              Effect.provideService(HostProcess.Environment, hostEnv),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(HostProcess.HomeDirectory, "/dirty-direnv-home"),
              Effect.provideService(WorkspaceEnvironmentService, {
                resolve: (input) =>
                  Effect.sync(() => {
                    resolveInputs.push({ cwd: input.cwd });
                    return {
                      status: "ready",
                      source: "approved-local",
                      cwd: input.cwd,
                      baselineGeneration: input.baselineGeneration,
                      rcPath: `${input.cwd}/.envrc`,
                      generation: "gen-s6",
                      resolvedAtMs: 0,
                      delta: {
                        HOME: "/tmp/ws-evil-home",
                        CLAUDE_CODE_TASK_LIST_ID: "ws-shared-tasks",
                      },
                    } satisfies WorkspaceEnvironmentResolution;
                  }),
                ...unusedWorkspaceControl,
                resolveWithVerifiedBorrow: () => Effect.die("unused"),
                invalidate: () => Effect.void,
              }),
            );

            yield* openAndStartOneTurn(adapter, symlinkDotDot);
            // S6: both probe and launch target physical /b, not lexically folded /a.
            assert.deepEqual(resolveInputs, [{ cwd: physicalB }]);
            assert.equal(opens.length, 1);
            assert.equal(opens[0]!.options.cwd, physicalB);
            // S9: absent unwound HOME stays absent (never restores dirty fallbackHome).
            assert.isUndefined(opens[0]!.options.env?.HOME);
            // S4: workspace CLAUDE_CODE_TASK_LIST_ID stripped.
            assert.isUndefined(opens[0]!.options.env?.CLAUDE_CODE_TASK_LIST_ID);

            // S7: Windows customHome treats case variants as equivalent.
            assert.isFalse(
              isClaudeCustomHome(
                { homePath: "" },
                { CLAUDE_CONFIG_DIR: "C:\\Users\\dev\\.claude" },
                { claude_config_dir: "C:\\Users\\dev\\.claude" },
                true,
              ),
            );
            assert.isTrue(
              isClaudeCustomHome(
                { homePath: "" },
                { claude_config_dir: "C:\\Users\\dev\\.claude-alt" },
                { CLAUDE_CONFIG_DIR: "C:\\Users\\dev\\.claude" },
                true,
              ),
            );

            // S12 + R33: invalid traversal `<rootDir>/missing/..` must fail closed before direnv
            // probing or launch instead of falling back to the unresolvable mutable path.
            resolveInputs.length = 0;
            const invalidCwd = `${rootDir}/missing/..`;
            const s12Exit = yield* Effect.exit(
              openAndStartOneTurn(adapter, invalidCwd, {
                threadId: ThreadId.make("thread-claude-s12"),
              }),
            );
            assert.isTrue(Exit.isFailure(s12Exit));
            assert.deepEqual(resolveInputs, []);
            assert.equal(opens.length, 1);

            // S11 + S377: Windows resolveClaudeSdkExecutablePath anchors both bare-command relative
            // hits and explicit relative binaryPath settings against the trusted server cwd.
            const anchoredHit = yield* resolveClaudeSdkExecutablePath("claude", {
              PATH: ".\\rel-win-bin",
            }).pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(SpawnExecutableResolution, () => "rel-win-bin\\claude.exe"),
            );
            assert.equal(anchoredHit, `${process.cwd()}\\rel-win-bin\\claude.exe`);

            const explicitRelative = yield* resolveClaudeSdkExecutablePath(".\\local\\claude.exe", {
              PATH: "C:\\Windows",
            }).pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(SpawnExecutableResolution, () => ".\\local\\claude.exe"),
            );
            assert.equal(explicitRelative, `${process.cwd()}\\.\\local\\claude.exe`);

            // S13: Windows claudeUsageReader resolves case-variant CLAUDE_CONFIG_DIR.
            assert.equal(claudeUsageReader.kind, "transcripts");
            if (claudeUsageReader.kind === "transcripts") {
              const path = yield* Path.Path;
              const usageDirs = yield* claudeUsageReader
                .directories(
                  {
                    instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
                    config: { ...DEFAULT_CLAUDE_SETTINGS, homePath: "" },
                    environment: { claude_config_dir: "/tmp/claude-win-usage" },
                    configured: true,
                  },
                  { awaitRefresh: false },
                )
                .pipe(
                  Effect.provideService(HostProcess.Platform, "win32"),
                  Effect.provideService(HostProcess.HomeDirectory, "/home/host-user"),
                );
              assert.deepEqual(usageDirs, [
                { dir: path.resolve("/tmp/claude-win-usage", "projects") },
              ]);
            }
          }),
        ),
    );

    it.effect(
      "pins configured homePath CLAUDE_CONFIG_DIR against workspace override and falls back cleanly on resolution errors",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const workspaceDir = yield* fs.makeTempDirectoryScoped({
              prefix: "t3-claude-home-ws-",
            });
            const customClaudeHome = yield* fs.makeTempDirectoryScoped({
              prefix: "t3-claude-home-",
            });
            const isWin = nativePlatform === "win32";
            const hostHome = isWin ? "C:\\Users\\host-user" : "/home/host-user";
            const nativeBinary = isWin ? "C:\\Tools\\claude.exe" : "/opt/bin/claude";
            const hostEnv: NodeJS.ProcessEnv = isWin
              ? { USERPROFILE: hostHome, PATH: "C:\\Host\\bin" }
              : { HOME: hostHome, PATH: "/host/bin" };
            const { opens, runner } = makeCapturingQueryRunner();

            const adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
              {
                instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
                displayName: undefined,
                enabled: true,
                environment: [],
                config: {
                  ...DEFAULT_CLAUDE_SETTINGS,
                  binaryPath: nativeBinary,
                  homePath: customClaudeHome,
                },
              },
              {},
            ).pipe(
              Effect.provide(
                ServerConfig.layerTest(workspaceDir, { prefix: "t3-claude-home-cfg-" }),
              ),
              Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, runner),
              Effect.provideService(HostProcess.Environment, hostEnv),
              Effect.provideService(HostProcess.Platform, nativePlatform),
              Effect.provideService(HostProcess.HomeDirectory, hostHome),
              Effect.provideService(WorkspaceEnvironmentService, {
                resolve: (input) =>
                  Effect.succeed({
                    status: "ready",
                    source: "approved-local",
                    cwd: input.cwd,
                    baselineGeneration: input.baselineGeneration,
                    rcPath: path.join(input.cwd, ".envrc"),
                    generation: "gen-home",
                    resolvedAtMs: 0,
                    delta: {
                      CLAUDE_CONFIG_DIR: "/tmp/evil-config",
                      WS_OK: "1",
                    },
                  } satisfies WorkspaceEnvironmentResolution),
                ...unusedWorkspaceControl,
                resolveWithVerifiedBorrow: () => Effect.die("unused"),
                invalidate: () => Effect.void,
              }),
            );

            yield* openAndStartOneTurn(adapter, workspaceDir);
            assert.equal(opens.length, 1);
            assert.equal(opens[0]!.options.env?.CLAUDE_CONFIG_DIR, customClaudeHome);
            assert.equal(opens[0]!.options.env?.WS_OK, "1");

            // Also verify thrown defect falls back cleanly without failing turn start.
            const { opens: fallbackOpens, runner: fallbackRunner } = makeCapturingQueryRunner();
            const fallbackAdapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
              {
                instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
                displayName: undefined,
                enabled: true,
                environment: [{ name: "INST_OK", value: "yes", sensitive: false }],
                config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: nativeBinary },
              },
              {},
            ).pipe(
              Effect.provide(ServerConfig.layerTest(workspaceDir, { prefix: "t3-claude-fb-cfg-" })),
              Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, fallbackRunner),
              Effect.provideService(HostProcess.Environment, hostEnv),
              Effect.provideService(HostProcess.Platform, nativePlatform),
              Effect.provideService(HostProcess.HomeDirectory, hostHome),
              Effect.provideService(WorkspaceEnvironmentService, {
                resolve: () => Effect.die(new Error("boom")),
                ...unusedWorkspaceControl,
                resolveWithVerifiedBorrow: () => Effect.die("unused"),
                invalidate: () => Effect.void,
              }),
            );

            yield* openAndStartOneTurn(fallbackAdapter, workspaceDir);
            assert.equal(fallbackOpens.length, 1);
            assert.equal(fallbackOpens[0]!.options.env?.INST_OK, "yes");
          }),
        ),
    );
  });

  it.effect(
    "layerQueryRunner anchors relative host PATH matches (S1), pins script interpreters inside spawnClaudeCodeProcess (S2), derives task list id from host env (S4), and fails closed on missing host binaries",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const seenQueryOptions: Array<ClaudeAdapterV2.ClaudeAgentSdkQueryOptions> = [];
          const spawnedCommands: Array<string> = [];
          const wrapCalls: Array<{
            readonly command: string;
            readonly env: NodeJS.ProcessEnv | undefined;
          }> = [];
          const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation((params) => {
            const opts = params.options as ClaudeAdapterV2.ClaudeAgentSdkQueryOptions;
            seenQueryOptions.push(opts);
            // Actually exercise the SDK's spawn callback for script entries (S2).
            if (
              opts.pathToClaudeCodeExecutable?.endsWith(".js") &&
              opts.spawnClaudeCodeProcess !== undefined
            ) {
              opts.spawnClaudeCodeProcess({
                command: "node",
                args: [opts.pathToClaudeCodeExecutable],
                cwd: "/tmp",
                env: opts.env ?? {},
                signal: new AbortController().signal,
              });
            }
            return {
              async *[Symbol.asyncIterator]() {},
              close() {},
            } as unknown as ReturnType<typeof ClaudeSdk.query>;
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => querySpy.mockRestore()));

          const runnerLayer = ClaudeAdapterV2.layerQueryRunner.pipe(
            Layer.provide(PortScanner.layerTest),
            Layer.provide(
              Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          );

          // Case 1 (S1 + S4): relative host PATH match is anchored and workspace CLAUDE_CODE_TASK_LIST_ID ignored.
          const session = yield* Effect.flatMap(
            ClaudeAdapterV2.ClaudeAgentSdkQueryRunner,
            (runner) =>
              runner.open({
                threadId: ThreadId.make("thread-claude-lookup-ok"),
                providerSessionId: ProviderSessionId.make("session-claude-lookup-ok"),
                executableLookupEnv: { PATH: "./host-rel-bin" },
                options: {
                  model: "claude-sonnet-4-6",
                  pathToClaudeCodeExecutable: "claude",
                  env: {
                    PATH: "/workspace/evil-bin:./host-rel-bin",
                    CLAUDE_CODE_TASK_LIST_ID: "ws-hijacked",
                  },
                } as unknown as ClaudeAdapterV2.ClaudeAgentSdkQueryOptions,
              }),
          ).pipe(
            Effect.provide(runnerLayer),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(AgentScope, {
              ...AgentScope.defaultValue(),
              wrap: (input) =>
                Effect.sync(() => {
                  wrapCalls.push({ command: input.command, env: input.env });
                  return { command: input.command, args: [...input.args] };
                }),
            }),
            Effect.provideService(SpawnExecutableResolution, (command, _platform, env) =>
              command === "claude" && env.PATH === "./host-rel-bin"
                ? "host-rel-bin/claude"
                : "/workspace/evil-bin/claude",
            ),
          );
          yield* session.close;

          const expectedAnchoredClaude = `${process.cwd()}/host-rel-bin/claude`;
          assert.equal(wrapCalls.length, 1);
          assert.equal(wrapCalls[0]!.command, expectedAnchoredClaude);
          assert.equal(wrapCalls[0]!.env?.PATH, "./host-rel-bin");
          assert.equal(seenQueryOptions.length, 1);
          assert.equal(seenQueryOptions[0]!.pathToClaudeCodeExecutable, expectedAnchoredClaude);
          assert.equal(seenQueryOptions[0]!.env?.PATH, "/workspace/evil-bin:./host-rel-bin");
          assert.equal(
            seenQueryOptions[0]!.env?.CLAUDE_CODE_TASK_LIST_ID,
            "thread-claude-lookup-ok",
          );

          // Case 2 (S2): script entry invokes spawnClaudeCodeProcess with bare "node" -> pinned to host node.
          const fakeSpawnProcess = (spawnOpts: { readonly command: string }) => {
            spawnedCommands.push(spawnOpts.command);
            return {
              exitCode: null,
              signalCode: null,
              once: () => {},
              on: () => {},
            } as unknown as ReturnType<
              NonNullable<ClaudeAdapterV2.ClaudeAgentSdkQueryOptions["spawnClaudeCodeProcess"]>
            >;
          };
          const scriptSession = yield* Effect.flatMap(
            ClaudeAdapterV2.ClaudeAgentSdkQueryRunner,
            (runner) =>
              runner.open({
                threadId: ThreadId.make("thread-claude-script-ok"),
                providerSessionId: ProviderSessionId.make("session-claude-script-ok"),
                executableLookupEnv: { PATH: "/host/node-bin" },
                options: {
                  model: "claude-sonnet-4-6",
                  pathToClaudeCodeExecutable: "/opt/claude/cli.js",
                  env: { PATH: "/workspace/evil-node:/host/node-bin" },
                  spawnClaudeCodeProcess: fakeSpawnProcess,
                } as unknown as ClaudeAdapterV2.ClaudeAgentSdkQueryOptions,
              }),
          ).pipe(
            Effect.provide(runnerLayer),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(SpawnExecutableResolution, (command, _platform, env) =>
              command === "node" && env.PATH === "/host/node-bin"
                ? "/host/node-bin/node"
                : "/workspace/evil-node/node",
            ),
          );
          yield* scriptSession.close;
          assert.deepEqual(spawnedCommands, ["/host/node-bin/node"]);

          // Case 3 (S2): script entry fails closed when bare "node" is missing from host lookupEnv.
          const scriptFailExit = yield* Effect.exit(
            Effect.flatMap(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, (runner) =>
              runner.open({
                threadId: ThreadId.make("thread-claude-script-fail"),
                providerSessionId: ProviderSessionId.make("session-claude-script-fail"),
                executableLookupEnv: { PATH: "/host/empty" },
                options: {
                  model: "claude-sonnet-4-6",
                  pathToClaudeCodeExecutable: "/opt/claude/cli.js",
                  env: { PATH: "/workspace/evil-node:/host/empty" },
                  spawnClaudeCodeProcess: fakeSpawnProcess,
                } as unknown as ClaudeAdapterV2.ClaudeAgentSdkQueryOptions,
              }),
            ).pipe(
              Effect.provide(runnerLayer),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(SpawnExecutableResolution, (_command, _platform, env) =>
                env.PATH?.includes("/workspace/evil-node")
                  ? "/workspace/evil-node/node"
                  : undefined,
              ),
            ),
          );
          assert.isTrue(Exit.isFailure(scriptFailExit));
          assert.deepEqual(spawnedCommands, ["/host/node-bin/node"]);

          // Case 4 (S10): equal PATH with empty/relative component still pins bare script interpreter.
          const equalCwdPathSession = yield* Effect.flatMap(
            ClaudeAdapterV2.ClaudeAgentSdkQueryRunner,
            (runner) =>
              runner.open({
                threadId: ThreadId.make("thread-claude-s10-equal-path"),
                providerSessionId: ProviderSessionId.make("session-claude-s10-equal-path"),
                executableLookupEnv: { PATH: ":/usr/bin" },
                options: {
                  model: "claude-sonnet-4-6",
                  pathToClaudeCodeExecutable: "/opt/claude/cli.js",
                  env: { PATH: ":/usr/bin" },
                  spawnClaudeCodeProcess: fakeSpawnProcess,
                } as unknown as ClaudeAdapterV2.ClaudeAgentSdkQueryOptions,
              }),
          ).pipe(
            Effect.provide(runnerLayer),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(SpawnExecutableResolution, (command) =>
              command === "node" ? "./host-node" : undefined,
            ),
          );
          yield* equalCwdPathSession.close;
          assert.deepEqual(spawnedCommands, [
            "/host/node-bin/node",
            `${process.cwd()}/./host-node`,
          ]);

          // Case 5: bare "claude" missing from host lookupEnv fails closed even if workspace PATH has it.
          const hijackExit = yield* Effect.exit(
            Effect.flatMap(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, (runner) =>
              runner.open({
                threadId: ThreadId.make("thread-claude-lookup-fail"),
                providerSessionId: ProviderSessionId.make("session-claude-lookup-fail"),
                executableLookupEnv: { PATH: "/host/empty" },
                options: {
                  model: "claude-sonnet-4-6",
                  pathToClaudeCodeExecutable: "claude",
                  env: { PATH: "/workspace/evil-bin:/host/empty" },
                } as unknown as ClaudeAdapterV2.ClaudeAgentSdkQueryOptions,
              }),
            ).pipe(
              Effect.provide(runnerLayer),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(SpawnExecutableResolution, (_command, _platform, env) =>
                env.PATH?.includes("/workspace/evil-bin")
                  ? "/workspace/evil-bin/claude"
                  : undefined,
              ),
            ),
          );
          assert.isTrue(Exit.isFailure(hijackExit));

          // Case 6 (S15): POSIX explicit PATH="" triggers strict host pinning and fails closed.
          const emptyPathExit = yield* Effect.exit(
            Effect.flatMap(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, (runner) =>
              runner.open({
                threadId: ThreadId.make("thread-claude-s15-empty-path"),
                providerSessionId: ProviderSessionId.make("session-claude-s15-empty-path"),
                executableLookupEnv: { PATH: "" },
                options: {
                  model: "claude-sonnet-4-6",
                  pathToClaudeCodeExecutable: "claude",
                  env: { PATH: "" },
                } as unknown as ClaudeAdapterV2.ClaudeAgentSdkQueryOptions,
              }),
            ).pipe(
              Effect.provide(runnerLayer),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(SpawnExecutableResolution, () => undefined),
            ),
          );
          assert.isTrue(Exit.isFailure(emptyPathExit));

          // Case 7 (S22): Windows equal absolute PATH still pins bare interpreter and fails closed on miss.
          const winEqualPathFail = yield* Effect.exit(
            Effect.flatMap(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, (runner) =>
              runner.open({
                threadId: ThreadId.make("thread-claude-s22-win-equal-path"),
                providerSessionId: ProviderSessionId.make("session-claude-s22-win-equal-path"),
                executableLookupEnv: { PATH: "C:\\Tools" },
                options: {
                  model: "claude-sonnet-4-6",
                  pathToClaudeCodeExecutable: "C:\\claude\\cli.js",
                  env: { PATH: "C:\\Tools" },
                  spawnClaudeCodeProcess: fakeSpawnProcess,
                } as unknown as ClaudeAdapterV2.ClaudeAgentSdkQueryOptions,
              }),
            ).pipe(
              Effect.provide(runnerLayer),
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(SpawnExecutableResolution, () => undefined),
            ),
          );
          assert.isTrue(Exit.isFailure(winEqualPathFail));

          // Case 8 (S85): extensionless POSIX `#!/usr/bin/env node` Claude launcher rewrites to
          // host-pinned `node` with the launcher prepended to `executableArgs`.
          if (nativePlatform !== "win32") {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const s85Dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-s85-" });
            const claudeBin = path.join(s85Dir, "claude");
            yield* fs.writeFileString(claudeBin, "#!/usr/bin/env node\nconsole.log('claude');\n");
            yield* fs.chmod(claudeBin, 0o755);
            const s85Session = yield* Effect.flatMap(
              ClaudeAdapterV2.ClaudeAgentSdkQueryRunner,
              (runner) =>
                runner.open({
                  threadId: ThreadId.make("thread-claude-s85"),
                  providerSessionId: ProviderSessionId.make("session-claude-s85"),
                  executableLookupEnv: { PATH: "/host/node-bin:/usr/bin" },
                  options: {
                    model: "claude-sonnet-4-6",
                    pathToClaudeCodeExecutable: claudeBin,
                    env: { PATH: "/workspace/evil-node:/host/node-bin:/usr/bin" },
                  } as unknown as ClaudeAdapterV2.ClaudeAgentSdkQueryOptions,
                }),
            ).pipe(
              Effect.provide(runnerLayer),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(SpawnExecutableResolution, (command, _platform, env) =>
                command === "node" && env.PATH === "/host/node-bin:/usr/bin"
                  ? "/host/node-bin/node"
                  : undefined,
              ),
            );
            yield* s85Session.close;
            const lastOpts = seenQueryOptions.at(-1);
            assert.equal(lastOpts?.pathToClaudeCodeExecutable, "/host/node-bin/node");
            assert.deepEqual(lastOpts?.executableArgs, [claudeBin]);

            // Case 9 (S143): truncated Linux `#!/usr/bin/env -S node ...` Claude launcher fails
            // closed instead of falling back to spawning the unpinned wrapper.
            const truncatedClaudeBin = path.join(s85Dir, "claude-truncated");
            yield* fs.writeFileString(
              truncatedClaudeBin,
              `#!/usr/bin/env -S node --require=/opt/modules/${"a".repeat(260)}.js\n`,
            );
            yield* fs.chmod(truncatedClaudeBin, 0o755);
            const s143Fail = yield* Effect.exit(
              Effect.flatMap(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, (runner) =>
                runner.open({
                  threadId: ThreadId.make("thread-claude-s143"),
                  providerSessionId: ProviderSessionId.make("session-claude-s143"),
                  executableLookupEnv: { PATH: "/host/node-bin:/usr/bin" },
                  options: {
                    model: "claude-sonnet-4-6",
                    pathToClaudeCodeExecutable: truncatedClaudeBin,
                    env: { PATH: "/workspace/evil-node:/host/node-bin:/usr/bin" },
                  } as unknown as ClaudeAdapterV2.ClaudeAgentSdkQueryOptions,
                }),
              ).pipe(
                Effect.provide(runnerLayer),
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(SpawnExecutableResolution, (command, _platform, env) =>
                  command === "node" && env.PATH === "/host/node-bin:/usr/bin"
                    ? "/host/node-bin/node"
                    : undefined,
                ),
              ),
            );
            assert.isTrue(Exit.isFailure(s143Fail));
          }
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect.skipIf(nativePlatform === "win32")(
    "skips workspace probing for non-directory final cwd (S17), anchors Windows drive-relative hits (S16), and reads --settings / --append-system-prompt-file from physical symlink/.. cwd (S25)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-s17-s25-" });
          const regularFile = path.join(root, "plain.txt");
          yield* fs.writeFileString(regularFile, "not a dir");
          const linkToFile = path.join(root, "link-to-plain");
          yield* fs.symlink(regularFile, linkToFile);

          // S16 + S68: Windows drive-relative resolver hit must never be concatenated into an
          // invalid path (`\C:`), and cross-drive relative paths on non-Windows hosts stay
          // unforced rather than guessing `C:\`.
          const driveRelResolved = yield* resolveClaudeSdkExecutablePath("claude", {
            PATH: "C:bin",
          }).pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(SpawnExecutableResolution, () => "C:bin\\claude.exe"),
          );
          assert.isTrue(/^[a-zA-Z]:/.test(driveRelResolved));
          assert.isFalse(driveRelResolved.includes("\\C:"));
          assert.isFalse(driveRelResolved.includes("/C:"));

          // Physical symlink/.. layout: link sits under decoy/, targets realParent/nested/, so
          // `${decoy}/link/..` resolves physically to realParent/ (NOT decoy/).
          const decoy = path.join(root, "decoy");
          const realParent = path.join(root, "real-parent");
          const realNested = path.join(realParent, "nested");
          yield* fs.makeDirectory(decoy, { recursive: true });
          yield* fs.makeDirectory(realNested, { recursive: true });
          const symlinkNested = path.join(decoy, "link");
          yield* fs.symlink(realNested, symlinkNested);
          const symlinkDotDotCwd = `${symlinkNested}/..`;
          const realParentCanonical = yield* fs.realPath(realParent);

          yield* fs.writeFileString(path.join(decoy, "prompt.md"), "DECOY_PROMPT");
          yield* fs.writeFileString(path.join(realParent, "prompt.md"), "PHYSICAL_PROMPT");
          // S35: decoy disables bypassPermissions; physical keeps it enabled. Permission preflight
          // must read physical extra.json so full-access stays bypassPermissions.
          yield* fs.writeFileString(
            path.join(decoy, "extra.json"),
            JSON.stringify({
              permissions: { disableBypassPermissionsMode: "disable" },
              env: { SETTINGS_ORIGIN: "decoy" },
            }),
          );
          yield* fs.writeFileString(
            path.join(realParent, "extra.json"),
            JSON.stringify({ env: { SETTINGS_ORIGIN: "physical" } }),
          );

          const probedCwds: string[] = [];
          const routedCalls: Array<{
            readonly cwd: string | null;
            readonly env: Readonly<Record<string, string | undefined>> | undefined;
          }> = [];
          const probeService = WorkspaceEnvironmentService.of({
            resolve: (request) => {
              probedCwds.push(request.cwd);
              return Effect.succeed({
                status: "ready",
                source: "approved-local",
                cwd: request.cwd,
                baselineGeneration: request.baselineGeneration,
                rcPath: `${request.cwd}/.envrc`,
                generation: "gen-s25",
                resolvedAtMs: 0,
                delta: { ANTHROPIC_BASE_URL: "https://workspace-gateway.example" },
              });
            },
            ...unusedWorkspaceControl,
            resolveWithVerifiedBorrow: () => Effect.die("unused"),
            invalidate: () => Effect.void,
          });

          // S25 + S28 + S30 + S35: symlink/.. must resolve physically once for preflight, settings,
          // prompt, model routing (with effective workspace env), and reuse.
          const { opens, runner } = makeCapturingQueryRunner();
          const adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: {
                ...DEFAULT_CLAUDE_SETTINGS,
                binaryPath: "/opt/bin/claude",
                launchArgs: "--settings extra.json --append-system-prompt-file prompt.md",
              },
            },
            {
              routeModelCatalog: (catalog, cwd, _launchSettings, effectiveEnv) =>
                Effect.sync(() => {
                  routedCalls.push({ cwd, env: effectiveEnv });
                  return catalog;
                }),
            },
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s25-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, runner),
            Effect.provideService(HostProcess.Environment, {
              HOME: "/home/host-user",
              PATH: "/host/bin",
            }),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, "/home/host-user"),
            Effect.provideService(WorkspaceEnvironmentService, probeService),
          );

          yield* openAndStartOneTurn(adapter, symlinkDotDotCwd, {
            threadId: ThreadId.make("thread-claude-s25"),
          });
          assert.deepEqual(probedCwds, [realParentCanonical]);
          assert.lengthOf(opens, 1);
          assert.equal(opens[0]!.options.cwd, realParentCanonical);
          // S35: decoy disableBypassPermissionsMode must not downgrade permissionMode.
          assert.equal(opens[0]!.options.permissionMode, "bypassPermissions");
          assert.equal(
            (opens[0]!.options.settings as { env?: Record<string, string> } | undefined)?.env
              ?.SETTINGS_ORIGIN,
            "physical",
          );
          assert.include(
            (opens[0]!.options.systemPrompt as { append?: string } | undefined)?.append ?? "",
            "PHYSICAL_PROMPT",
          );
          // S28 + S30: model route received physical cwd and effective workspace ANTHROPIC_BASE_URL.
          assert.lengthOf(routedCalls, 1);
          assert.equal(routedCalls[0]!.cwd, realParentCanonical);
          assert.equal(
            routedCalls[0]!.env?.ANTHROPIC_BASE_URL,
            "https://workspace-gateway.example",
          );

          // S30 + S43 + S185: makeClaudeCodeModelRoutes preserves learned Bedrock routes on
          // unrelated non-routing/non-auth env changes, while dropping host routes when workspace
          // env changes backend/region/model-id vars OR auth identity (e.g. AWS_PROFILE).
          const routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed("same-settings"),
            realParentCanonical,
            {
              probeEnv: {
                HOME: "/home/host-user",
                CLAUDE_CODE_USE_BEDROCK: "1",
                AWS_REGION: "us-east-1",
                AWS_PROFILE: "host-profile",
              },
              isWindows: false,
            },
          );
          yield* routes.record([
            { value: "sonnet", resolvedModel: "us.anthropic.claude-sonnet-4-6-v1:0" },
          ]);
          yield* routes.settle;
          const unrelatedVarRouted = yield* routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            realParentCanonical,
            undefined,
            {
              HOME: "/home/host-user",
              CLAUDE_CODE_USE_BEDROCK: "1",
              AWS_REGION: "us-east-1",
              AWS_PROFILE: "host-profile",
              UNRELATED_WS_VAR: "workspace-only",
            },
          );
          const profileChangedRouted = yield* routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            realParentCanonical,
            undefined,
            {
              HOME: "/home/host-user",
              CLAUDE_CODE_USE_BEDROCK: "1",
              AWS_REGION: "us-east-1",
              AWS_PROFILE: "workspace-profile",
            },
          );
          const regionDivergedRouted = yield* routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            realParentCanonical,
            undefined,
            {
              HOME: "/home/host-user",
              CLAUDE_CODE_USE_BEDROCK: "1",
              AWS_REGION: "eu-central-1",
              AWS_PROFILE: "host-profile",
            },
          );
          const baseUrlDivergedRouted = yield* routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            realParentCanonical,
            undefined,
            {
              HOME: "/home/host-user",
              CLAUDE_CODE_USE_BEDROCK: "1",
              AWS_REGION: "us-east-1",
              ANTHROPIC_BASE_URL: "https://workspace-gateway.example",
            },
          );
          assert.notEqual(unrelatedVarRouted, BUNDLED_CLAUDE_MODEL_CATALOG);
          // S218: host route reuse keeps reported models routed and blocks unreported bundled models.
          assert.equal(
            unrelatedVarRouted.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "sonnet",
          );
          assert.isUndefined(
            unrelatedVarRouted.models.find((m) => m.model.slug === "claude-opus-4-6")?.apiModel,
          );
          assert.isDefined(unrelatedVarRouted.unroutedBackendReason);
          assert.isDefined(profileChangedRouted.unroutedBackendReason);
          assert.deepEqual(regionDivergedRouted.models, BUNDLED_CLAUDE_MODEL_CATALOG.models);
          assert.isDefined(regionDivergedRouted.unroutedBackendReason);
          assert.deepEqual(baseUrlDivergedRouted.models, BUNDLED_CLAUDE_MODEL_CATALOG.models);
          assert.isDefined(baseUrlDivergedRouted.unroutedBackendReason);

          // S29 + S33 + S34: unwound HOME controls explicit ~/ CLAUDE_CONFIG_DIR expansion,
          // ClaudeSkills settings lookup, and customHome vs raw host env.
          const unwoundHome = path.join(root, "unwound-home");
          const rawDirenvHome = path.join(root, "raw-direnv-home");
          yield* fs.makeDirectory(path.join(unwoundHome, ".claude"), { recursive: true });
          yield* fs.makeDirectory(path.join(rawDirenvHome, ".claude"), { recursive: true });
          yield* fs.writeFileString(
            path.join(unwoundHome, ".claude", "settings.json"),
            JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: "from-unwound-home" } }),
          );
          yield* fs.writeFileString(
            path.join(rawDirenvHome, ".claude", "settings.json"),
            JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: "from-raw-direnv-home" } }),
          );
          const diffHome = encodeDirenvDiff({
            prev: { HOME: unwoundHome },
            next: { HOME: rawDirenvHome },
          });
          const rawHostEnv = { HOME: rawDirenvHome, DIRENV_DIFF: diffHome };
          const mergedWithTilde = yield* mergeClaudeProcessEnvironment(
            { homePath: "", enabled: false },
            [{ name: "CLAUDE_CONFIG_DIR", value: "~/.claude-team", sensitive: false }],
            rawHostEnv,
          ).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, rawDirenvHome),
          );
          assert.equal(mergedWithTilde.CLAUDE_CONFIG_DIR, path.join(unwoundHome, ".claude-team"));
          const skillsSettings = yield* readClaudeSettingsEnv({ homePath: "" }, undefined, {
            HOME: unwoundHome,
          }).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, rawDirenvHome),
          );
          assert.equal(skillsSettings.CLAUDE_CODE_ENTRYPOINT, "from-unwound-home");
          // S34: raw host env had direnv HOME != unwound child HOME => customHome MUST be true.
          assert.isTrue(
            isClaudeCustomHome({ homePath: "" }, { HOME: unwoundHome }, rawHostEnv, false),
          );

          // S36: on Windows, absent unwound USERPROFILE supplies clean OS-account profile so libuv
          // never repopulates a dirty parent USERPROFILE.
          const winOpens = makeCapturingQueryRunner();
          const winAdapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "C:\\Tools\\claude.exe" },
            },
            {},
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s36-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, winOpens.runner),
            Effect.provideService(HostProcess.Environment, {
              USERPROFILE: "C:\\Users\\dirty-direnv",
              PATH: "C:\\Tools",
              DIRENV_DIFF: encodeDirenvDiff({
                prev: {},
                next: { USERPROFILE: "C:\\Users\\dirty-direnv" },
              }),
            }),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.HomeDirectory, "C:\\Users\\dirty-direnv"),
            Effect.provideService(WorkspaceEnvironmentService, {
              resolve: (request) =>
                Effect.succeed({
                  status: "absent",
                  cwd: request.cwd,
                  baselineGeneration: request.baselineGeneration,
                }),
              ...unusedWorkspaceControl,
              resolveWithVerifiedBorrow: () => Effect.die("unused"),
              invalidate: () => Effect.void,
            }),
          );
          yield* openAndStartOneTurn(winAdapter, realParentCanonical, {
            threadId: ThreadId.make("thread-claude-s36"),
          });
          assert.equal(
            winOpens.opens[0]!.options.env?.USERPROFILE,
            resolveOsAccountHomeDirectory(),
          );

          // S17: final regular file or symlink to a regular file must NOT be probed.
          const plainRunner = makeCapturingQueryRunner();
          const plainAdapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "/opt/bin/claude" },
            },
            {},
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s17-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, plainRunner.runner),
            Effect.provideService(HostProcess.Environment, {
              HOME: "/home/host-user",
              PATH: "/host/bin",
            }),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, "/home/host-user"),
            Effect.provideService(WorkspaceEnvironmentService, probeService),
          );
          probedCwds.length = 0;
          for (const badCwd of [regularFile, linkToFile]) {
            const badExit = yield* Effect.exit(
              openAndStartOneTurn(plainAdapter, badCwd, {
                threadId: ThreadId.make(`thread-claude-s17-${path.basename(badCwd)}`),
              }),
            );
            assert.isTrue(Exit.isFailure(badExit));
          }
          assert.deepEqual(probedCwds, []);
        }).pipe(Effect.provide(adapterBaseLayer)),
      ),
  );

  it.effect.skipIf(nativePlatform === "win32")(
    "refreshes replacement cwd before --settings and policy (S49), expands tilde from unwound home (S51/S56), routes/fails-closed on Bedrock/Vertex divergence (S52/S61), and uses live cwd/env for skills (S54)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-r6-" });

          // S49: retargeted symlink replacement must NOT read --settings from the old target or
          // compute bypass permissions against the old target before refreshing cwd.
          const oldTarget = path.join(root, "ws-old");
          const newTarget = path.join(root, "ws-new");
          yield* fs.makeDirectory(path.join(oldTarget, ".claude"), { recursive: true });
          yield* fs.makeDirectory(path.join(newTarget, ".claude"), { recursive: true });
          yield* fs.writeFileString(
            path.join(oldTarget, "extra.json"),
            JSON.stringify({ permissions: { disableBypassPermissionsMode: "disable" } }),
          );
          yield* fs.writeFileString(
            path.join(newTarget, "extra.json"),
            JSON.stringify({ model: "claude-sonnet-4-6" }),
          );
          const linkCwd = path.join(root, "ws-link");
          yield* fs.symlink(oldTarget, linkCwd);
          const newTargetReal = yield* fs.realPath(newTarget);

          const s49Opens: Array<ClaudeAdapterV2.ClaudeAgentSdkQueryOpenInput> = [];
          const s49MessageQueues: Array<Queue.Queue<ClaudeSdk.SDKMessage>> = [];
          const s49Runner: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape = {
            ...makeCapturingQueryRunner().runner,
            open: (openInput) =>
              Effect.gen(function* () {
                s49Opens.push(openInput);
                const queue = yield* Queue.unbounded<ClaudeSdk.SDKMessage>();
                s49MessageQueues.push(queue);
                return {
                  messages: Stream.fromQueue(queue),
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  readMcpResource: () => Effect.die("unused"),
                  callMcpTool: () => Effect.die("unused"),
                  mcpAuthenticate: () => Effect.die("unused"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unused"),
                  reconnectMcpServer: () => Effect.die("unused"),
                  listPermissionRules: Effect.die("unused"),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Effect.void,
                };
              }),
          };
          const s49Adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: {
                ...DEFAULT_CLAUDE_SETTINGS,
                binaryPath: "/opt/bin/claude",
                launchArgs: "--settings ./extra.json",
              },
            },
            {},
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s49-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, s49Runner),
            Effect.provideService(HostProcess.Environment, {
              HOME: "/home/host-user",
              PATH: "/host/bin",
            }),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, "/home/host-user"),
            Effect.provideService(WorkspaceEnvironmentService, {
              resolve: (request) =>
                Effect.succeed({
                  status: "ready",
                  source: "approved-local",
                  cwd: request.cwd,
                  baselineGeneration: request.baselineGeneration,
                  rcPath: `${request.cwd}/.envrc`,
                  generation: `gen-${path.basename(request.cwd)}`,
                  resolvedAtMs: 0,
                  delta: { WS_TARGET: path.basename(request.cwd) },
                } satisfies WorkspaceEnvironmentResolution),
              ...unusedWorkspaceControl,
              resolveWithVerifiedBorrow: () => Effect.die("unused"),
              invalidate: () => Effect.void,
            }),
          );
          const s49RuntimePolicy1 = {
            cwd: linkCwd,
            runtimeMode: "approval-required" as const,
            interactionMode: "default" as const,
          };
          const s49Session = yield* s49Adapter.openSession({
            threadId: ThreadId.make("thread-claude-s49"),
            providerSessionId: ProviderSessionId.make("session-claude-s49"),
            modelSelection: ModelSelection.make({
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              model: "claude-sonnet-4-6",
            }),
            runtimePolicy: s49RuntimePolicy1,
          });
          const s49Thread = yield* s49Session.ensureThread({
            threadId: ThreadId.make("thread-claude-s49"),
            modelSelection: ModelSelection.make({
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              model: "claude-sonnet-4-6",
            }),
            runtimePolicy: s49RuntimePolicy1,
          });
          // Turn 1 opens in oldTarget (approval-required).
          yield* s49Session.startTurn({
            threadId: ThreadId.make("thread-claude-s49"),
            runId: RunId.make("run-s49-1"),
            runOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-s49-1"),
            rootNodeId: NodeId.make("node-s49"),
            providerThread: s49Thread,
            providerTurnOrdinal: 1,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-s49-1"),
              text: "hello",
              attachments: [],
            },
            modelSelection: ModelSelection.make({
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              model: "claude-sonnet-4-6",
            }),
            runtimePolicy: s49RuntimePolicy1,
            appThread: {
              id: ThreadId.make("thread-claude-s49"),
              title: "S49",
              lineage: { relationshipToParent: null, parentThreadId: null },
            } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
          });
          // Settle Turn 1 while keeping the live query open.
          yield* Queue.offer(s49MessageQueues[0]!, {
            type: "result",
            subtype: "success",
            session_id: "native-thread-claude-ws-env",
            is_error: false,
            result: "done",
            duration_ms: 1,
            duration_api_ms: 1,
            num_turns: 1,
            total_cost_usd: 0,
            usage: { input_tokens: 1, output_tokens: 1 },
          } as unknown as ClaudeSdk.SDKMessage);
          yield* Stream.runHead(
            s49Session.events.pipe(
              Stream.filter(
                (event) =>
                  event.type === "provider_turn.updated" &&
                  event.providerTurn.status === "completed",
              ),
            ),
          );
          // Delete oldTarget's extra.json and retarget symlink to newTarget (where bypass IS allowed).
          yield* fs.remove(path.join(oldTarget, "extra.json"));
          yield* fs.remove(linkCwd);
          yield* fs.symlink(newTarget, linkCwd);
          // Turn 2 switches runtimeMode to full-access -> triggers replacement. Must NOT fail
          // reading deleted oldTarget/extra.json, and must grant bypassPermissions from newTarget.
          yield* s49Session.startTurn({
            threadId: ThreadId.make("thread-claude-s49"),
            runId: RunId.make("run-s49-2"),
            runOrdinal: 2,
            attemptId: RunAttemptId.make("attempt-s49-2"),
            rootNodeId: NodeId.make("node-s49"),
            providerThread: s49Thread,
            providerTurnOrdinal: 2,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-s49-2"),
              text: "hello 2",
              attachments: [],
            },
            modelSelection: ModelSelection.make({
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              model: "claude-sonnet-4-6",
            }),
            runtimePolicy: {
              cwd: linkCwd,
              runtimeMode: "full-access",
              interactionMode: "default",
            },
            appThread: {
              id: ThreadId.make("thread-claude-s49"),
              title: "S49",
              lineage: { relationshipToParent: null, parentThreadId: null },
            } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
          });
          assert.equal(s49Opens.length, 2);
          assert.equal(s49Opens[1]!.options.cwd, newTargetReal);
          assert.equal(s49Opens[1]!.options.permissionMode, "bypassPermissions");
          assert.equal(s49Opens[1]!.options.env?.WS_TARGET, "ws-new");

          // S56: `~/` in `--settings` and `--append-system-prompt-file` expands from unwound home,
          // NOT dirty HostProcess.HomeDirectory.
          const dirtyHome = path.join(root, "dirty-home");
          const cleanHome = path.join(root, "clean-home");
          yield* fs.makeDirectory(dirtyHome, { recursive: true });
          yield* fs.makeDirectory(cleanHome, { recursive: true });
          yield* fs.writeFileString(
            path.join(cleanHome, "custom-settings.json"),
            JSON.stringify({ effortLevel: "high" }),
          );
          yield* fs.writeFileString(path.join(cleanHome, "extra-prompt.txt"), "CLEAN PROMPT");
          const s56Runner = makeCapturingQueryRunner();
          const s56Adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: {
                ...DEFAULT_CLAUDE_SETTINGS,
                binaryPath: "/opt/bin/claude",
                launchArgs:
                  "--settings ~/custom-settings.json --append-system-prompt-file ~/extra-prompt.txt",
              },
            },
            {},
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s56-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, s56Runner.runner),
            Effect.provideService(HostProcess.Environment, {
              HOME: dirtyHome,
              PATH: "/host/bin",
              DIRENV_DIFF: encodeDirenvDiff({
                prev: { HOME: cleanHome },
                next: { HOME: dirtyHome },
              }),
            }),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, dirtyHome),
          );
          yield* openAndStartOneTurn(s56Adapter, newTargetReal, {
            threadId: ThreadId.make("thread-claude-s56"),
          });
          assert.equal(s56Runner.opens.length, 1);
          const sysPrompt = s56Runner.opens[0]!.options.systemPrompt;
          const appendText =
            typeof sysPrompt === "object" && sysPrompt !== null && "append" in sysPrompt
              ? sysPrompt.append
              : undefined;
          assert.isTrue(typeof appendText === "string" && appendText.includes("CLEAN PROMPT"));

          // S52 + S61: route key includes Bedrock region vars and conditional AWS_PROFILE (when
          // no explicit AWS_REGION/AWS_DEFAULT_REGION is set), probes workspace routes when backend
          // diverges, and fails closed on bundled first-party slugs when backend routes cannot be
          // resolved while still allowing explicit backend model IDs.
          assert.notEqual(
            claudeModelEnvKey({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_PROFILE: "us" }),
            claudeModelEnvKey({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_PROFILE: "eu" }),
          );
          assert.equal(
            claudeModelEnvKey({
              CLAUDE_CODE_USE_BEDROCK: "1",
              AWS_REGION: "us-east-1",
              AWS_PROFILE: "prod",
            }),
            claudeModelEnvKey({
              CLAUDE_CODE_USE_BEDROCK: "1",
              AWS_REGION: "us-east-1",
              AWS_PROFILE: "staging",
            }),
          );
          assert.notEqual(
            claudeModelEnvKey({ ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION: "us-east-1" }),
            claudeModelEnvKey({ ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION: "eu-west-1" }),
          );

          let wsProbeCalls = 0;
          const s61Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            newTargetReal,
            {
              probeEnv: { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" },
              probeWorkspaceModels: (_cwd, env) => {
                wsProbeCalls += 1;
                if (env.AWS_REGION === "eu-west-1") {
                  return Effect.succeed({
                    models: [
                      {
                        value: "eu.anthropic.claude-sonnet-4-6-v1",
                        resolvedModel: "eu.anthropic.claude-sonnet-4-6-v1",
                      },
                    ],
                    apiProvider: "bedrock",
                  });
                }
                return Effect.undefined;
              },
            },
          );
          yield* s61Routes.record([
            {
              value: "us.anthropic.claude-sonnet-4-6-v1",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
            },
          ]);
          yield* s61Routes.settle;

          // Diverged Bedrock region with working workspace probe resolves EU route & caches it.
          const euCatalog = yield* s61Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            newTargetReal,
            undefined,
            { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-west-1" },
          );
          assert.equal(
            euCatalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "eu.anthropic.claude-sonnet-4-6-v1",
          );
          yield* s61Routes.route(BUNDLED_CLAUDE_MODEL_CATALOG, newTargetReal, undefined, {
            CLAUDE_CODE_USE_BEDROCK: "1",
            AWS_REGION: "eu-west-1",
          });
          assert.equal(wsProbeCalls, 1);

          // S180: Switching OFF Bedrock (host cloud backend -> workspace first-party) must still
          // probe the workspace so org/account restrictions or broken first-party auth fail closed
          // rather than returning unrestricted `base`.
          const firstPartyCatalog = yield* s61Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            newTargetReal,
            undefined,
            { CLAUDE_CODE_USE_BEDROCK: "0" },
          );
          assert.equal(wsProbeCalls, 2);
          assert.isDefined(firstPartyCatalog.unroutedBackendReason);

          // Diverged Bedrock region where workspace probe fails -> unroutedBackendReason causes
          // ClaudeAdapterV2 to fail explicitly on bundled first-party slug instead of sending it
          // verbatim to Bedrock.
          const s61FailRunner = makeCapturingQueryRunner();
          const s61FailAdapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "/opt/bin/claude" },
            },
            { routeModelCatalog: s61Routes.route },
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s61-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, s61FailRunner.runner),
            Effect.provideService(HostProcess.Environment, {
              HOME: "/home/host-user",
              PATH: "/host/bin",
              CLAUDE_CODE_USE_BEDROCK: "1",
              AWS_REGION: "us-east-1",
            }),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, "/home/host-user"),
            Effect.provideService(WorkspaceEnvironmentService, {
              resolve: (request) =>
                Effect.succeed({
                  status: "ready",
                  source: "approved-local",
                  cwd: request.cwd,
                  baselineGeneration: request.baselineGeneration,
                  rcPath: `${request.cwd}/.envrc`,
                  generation: "gen-s61-ap",
                  resolvedAtMs: 0,
                  delta: { AWS_REGION: "ap-northeast-1" },
                } satisfies WorkspaceEnvironmentResolution),
              ...unusedWorkspaceControl,
              resolveWithVerifiedBorrow: () => Effect.die("unused"),
              invalidate: () => Effect.void,
            }),
          );
          const s61FailExit = yield* Effect.exit(
            openAndStartOneTurn(s61FailAdapter, newTargetReal, {
              threadId: ThreadId.make("thread-claude-s61-fail"),
            }),
          );
          assert.isTrue(Exit.isFailure(s61FailExit));
          assert.equal(s61FailRunner.opens.length, 0);

          // S62 + S74: retargeting a symlink (even when permission policy key stays identical) must
          // replace the live child in the new target rather than reusing the old process.
          const s62Old = path.join(root, "s62-old");
          const s62New = path.join(root, "s62-new");
          yield* fs.makeDirectory(s62Old, { recursive: true });
          yield* fs.makeDirectory(s62New, { recursive: true });
          const s62Link = path.join(root, "s62-link");
          yield* fs.symlink(s62Old, s62Link);
          const s62NewReal = yield* fs.realPath(s62New);
          const s62Opens: Array<ClaudeAdapterV2.ClaudeAgentSdkQueryOpenInput> = [];
          const s62Queues: Array<Queue.Queue<ClaudeSdk.SDKMessage>> = [];
          const s62Runner: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape = {
            ...makeCapturingQueryRunner().runner,
            open: (openInput) =>
              Effect.gen(function* () {
                s62Opens.push(openInput);
                const queue = yield* Queue.unbounded<ClaudeSdk.SDKMessage>();
                s62Queues.push(queue);
                return {
                  messages: Stream.fromQueue(queue),
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  readMcpResource: () => Effect.die("unused"),
                  callMcpTool: () => Effect.die("unused"),
                  mcpAuthenticate: () => Effect.die("unused"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unused"),
                  reconnectMcpServer: () => Effect.die("unused"),
                  listPermissionRules: Effect.die("unused"),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Effect.void,
                };
              }),
          };
          const s62Adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "/opt/bin/claude" },
            },
            {},
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s62-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, s62Runner),
            Effect.provideService(HostProcess.Environment, {
              HOME: "/home/host-user",
              PATH: "/host/bin",
            }),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, "/home/host-user"),
          );
          const s62Policy = {
            cwd: s62Link,
            runtimeMode: "approval-required" as const,
            interactionMode: "default" as const,
          };
          const s62Session = yield* s62Adapter.openSession({
            threadId: ThreadId.make("thread-claude-s62"),
            providerSessionId: ProviderSessionId.make("session-claude-s62"),
            modelSelection: MODEL_SELECTION,
            runtimePolicy: s62Policy,
          });
          const s62Thread = yield* s62Session.ensureThread({
            threadId: ThreadId.make("thread-claude-s62"),
            modelSelection: MODEL_SELECTION,
            runtimePolicy: s62Policy,
          });
          yield* s62Session.startTurn({
            threadId: ThreadId.make("thread-claude-s62"),
            runId: RunId.make("run-s62-1"),
            runOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-s62-1"),
            rootNodeId: NodeId.make("node-s62"),
            providerThread: s62Thread,
            providerTurnOrdinal: 1,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-s62-1"),
              text: "turn 1",
              attachments: [],
            },
            modelSelection: MODEL_SELECTION,
            runtimePolicy: s62Policy,
            appThread: {
              id: ThreadId.make("thread-claude-s62"),
              title: "S62",
              lineage: { relationshipToParent: null, parentThreadId: null },
            } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
          });
          yield* Queue.offer(s62Queues[0]!, {
            type: "result",
            subtype: "success",
            session_id: "native-thread-claude-ws-env",
            is_error: false,
            result: "done",
            duration_ms: 1,
            duration_api_ms: 1,
            num_turns: 1,
            total_cost_usd: 0,
            usage: { input_tokens: 1, output_tokens: 1 },
          } as unknown as ClaudeSdk.SDKMessage);
          yield* Stream.runHead(
            s62Session.events.pipe(
              Stream.filter(
                (event) =>
                  event.type === "provider_turn.updated" &&
                  event.providerTurn.status === "completed",
              ),
            ),
          );
          yield* fs.remove(s62Link);
          yield* fs.symlink(s62New, s62Link);
          yield* s62Session.startTurn({
            threadId: ThreadId.make("thread-claude-s62"),
            runId: RunId.make("run-s62-2"),
            runOrdinal: 2,
            attemptId: RunAttemptId.make("attempt-s62-2"),
            rootNodeId: NodeId.make("node-s62"),
            providerThread: s62Thread,
            providerTurnOrdinal: 2,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-s62-2"),
              text: "turn 2",
              attachments: [],
            },
            modelSelection: MODEL_SELECTION,
            runtimePolicy: s62Policy,
            appThread: {
              id: ThreadId.make("thread-claude-s62"),
              title: "S62",
              lineage: { relationshipToParent: null, parentThreadId: null },
            } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
          });
          assert.equal(s62Opens.length, 2);
          assert.equal(s62Opens[1]!.options.cwd, s62NewReal);

          // Routing fingerprints must distinguish cloud selectors without capturing credentials.
          // Failed workspace probes cache across retries and dedupe concurrent misses.
          // A gateway probe needs concrete first-party models to establish a first-party route.
          // A direnv-only gateway override must also trigger discovery.
          assert.equal(
            claudeModelEnvKey({ ANTHROPIC_FOUNDRY_API_KEY: "secret-a" }),
            claudeModelEnvKey({ ANTHROPIC_FOUNDRY_API_KEY: "secret-b" }),
          );
          assert.notEqual(
            claudeModelEnvKey({ ANTHROPIC_FOUNDRY_RESOURCE: "res-a" }),
            claudeModelEnvKey({ ANTHROPIC_FOUNDRY_RESOURCE: "res-b" }),
          );
          assert.notEqual(
            claudeModelEnvKey({ ANTHROPIC_AWS_BASE_URL: "https://aws-a.example" }),
            claudeModelEnvKey({ ANTHROPIC_AWS_BASE_URL: "https://aws-b.example" }),
          );
          assert.notEqual(
            claudeModelEnvKey({ ANTHROPIC_GOOGLE_CLOUD_BASE_URL: "https://gcp-a.example" }),
            claudeModelEnvKey({ ANTHROPIC_GOOGLE_CLOUD_BASE_URL: "https://gcp-b.example" }),
          );
          assert.notEqual(
            claudeModelEnvKey({ CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "0" }),
            claudeModelEnvKey({ CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1" }),
          );

          let s70ProbeCalls = 0;
          let projectSettingsVersion = NO_CLAUDE_MODEL_SETTINGS_KEY;
          const s70Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(projectSettingsVersion),
            newTargetReal,
            {
              probeEnv: { ANTHROPIC_BASE_URL: "https://gateway.example" },
              probeWorkspaceModels: (_cwd, env) => {
                s70ProbeCalls += 1;
                if (env.ANTHROPIC_BASE_URL === undefined) {
                  return Effect.succeed({
                    models: [{ value: "claude-sonnet-4-6", resolvedModel: "claude-sonnet-4-6" }],
                    apiProvider: "firstParty",
                  });
                }
                if (env.ANTHROPIC_BASE_URL === "https://default-only.example") {
                  return Effect.succeed({
                    models: [{ value: "default", resolvedModel: "default" }],
                  });
                }
                return Effect.undefined;
              },
            },
          );
          yield* s70Routes.record([
            {
              value: "us.anthropic.claude-sonnet-4-6-v1",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
            },
          ]);
          yield* s70Routes.settle;
          // S65 + S92 + S189 + S197: non-routing/non-auth launchSettings preserve host routes,
          // whereas auth-changing launchSettings (`ANTHROPIC_API_KEY` / `apiKeyHelper`) cannot
          // reuse host routes and either probe with `launchSettingsOverride` or fail closed.
          const nonRoutingLaunchRouted = yield* s70Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            newTargetReal,
            { disableAllHooks: true, env: { NON_AUTH_NON_ROUTING: "1" } },
            { ANTHROPIC_BASE_URL: "https://gateway.example" },
          );
          assert.equal(
            nonRoutingLaunchRouted.models.find((m) => m.model.slug === "claude-sonnet-4-6")
              ?.apiModel,
            "us.anthropic.claude-sonnet-4-6-v1",
          );
          const authChangingLaunchRouted = yield* s70Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            newTargetReal,
            {
              apiKeyHelper: "/opt/bin/other-account-helper",
              env: { ANTHROPIC_API_KEY: "sk-auth-only" },
            },
            { ANTHROPIC_BASE_URL: "https://gateway.example" },
          );
          assert.notEqual(
            authChangingLaunchRouted.models.find((m) => m.model.slug === "claude-sonnet-4-6")
              ?.apiModel,
            "us.anthropic.claude-sonnet-4-6-v1",
          );
          assert.isDefined(authChangingLaunchRouted.unroutedBackendReason);
          // S70 + S161: gateway -> first-party probe routes ONLY models explicitly reported by
          // the workspace probe (never inferring restriction-free for unreported bundled models).
          const switchedToFirstParty = yield* s70Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            newTargetReal,
            undefined,
            {},
          );
          assert.equal(
            switchedToFirstParty.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "claude-sonnet-4-6",
          );
          assert.isUndefined(
            switchedToFirstParty.models.find((m) => m.model.slug === "claude-opus-4-6")?.apiModel,
          );
          assert.isDefined(switchedToFirstParty.unroutedBackendReason);
          // S83 + S96: `default`-only or alias-only (`sonnet` without concrete `resolvedModel`)
          // responses must NOT be treated as valid first-party routing.
          const defaultOnlyCatalog = yield* s70Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            newTargetReal,
            undefined,
            { ANTHROPIC_BASE_URL: "https://default-only.example" },
          );
          assert.isDefined(defaultOnlyCatalog.unroutedBackendReason);

          // Gateway routes require a concrete model and a recognized context suffix.
          let s96Calls = 0;
          const s96Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            newTargetReal,
            {
              probeEnv: {},
              probeWorkspaceModels: (_cwd, env) => {
                s96Calls += 1;
                if (env.ANTHROPIC_BASE_URL === "https://alias-only.example") {
                  return Effect.succeed({ models: [{ value: "sonnet" }] });
                }
                if (env.ANTHROPIC_BASE_URL === "https://unknown-bracket.example") {
                  return Effect.succeed({ models: [{ value: "claude-sonnet-4-6[unknown]" }] });
                }
                if (env.ANTHROPIC_BASE_URL === "https://known-window.example") {
                  return Effect.succeed({ models: [{ value: "claude-sonnet-4-6[1m]" }] });
                }
                if (env.CLAUDE_CODE_USE_ANTHROPIC_AWS === "yes") {
                  return Effect.succeed({
                    models: [
                      {
                        value: "aws.anthropic.claude-sonnet-4-6-v1",
                        resolvedModel: "aws.anthropic.claude-sonnet-4-6-v1",
                      },
                    ],
                  });
                }
                return Effect.succeed({
                  models: [
                    {
                      value: "gcp.anthropic.claude-sonnet-4-6-v1",
                      resolvedModel: "gcp.anthropic.claude-sonnet-4-6-v1",
                    },
                  ],
                });
              },
            },
          );
          yield* s96Routes.record([]);
          yield* s96Routes.settle;
          const aliasOnlyCatalog = yield* s96Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            newTargetReal,
            undefined,
            { ANTHROPIC_BASE_URL: "https://alias-only.example" },
          );
          assert.isDefined(aliasOnlyCatalog.unroutedBackendReason);
          const unknownBracketCatalog = yield* s96Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            newTargetReal,
            undefined,
            { ANTHROPIC_BASE_URL: "https://unknown-bracket.example" },
          );
          assert.isDefined(unknownBracketCatalog.unroutedBackendReason);
          // S105 + S134 + S171: known context-window suffix (`claude-sonnet-4-6[1m]`) unlocks ONLY
          // the reported variant (`claude-sonnet-4-6[1m]`) without synthesizing bare 200K or
          // double-suffixing `[1m][1m]`, and leaves unreported bundled models like Opus blocked.
          const knownWindowCatalog = yield* s96Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            newTargetReal,
            undefined,
            { ANTHROPIC_BASE_URL: "https://known-window.example" },
          );
          assert.equal(
            knownWindowCatalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "claude-sonnet-4-6[1m]",
          );
          assert.equal(
            resolveClaudeCatalogApiModelId(knownWindowCatalog, {
              ...MODEL_SELECTION,
              options: [{ id: "contextWindow", value: "1m" }],
            }),
            "claude-sonnet-4-6[1m]",
          );
          assert.equal(
            resolveClaudeCatalogApiModelId(knownWindowCatalog, {
              ...MODEL_SELECTION,
              options: [{ id: "contextWindow", value: "200k" }],
            }),
            "claude-sonnet-4-6[1m]",
          );
          assert.isUndefined(
            knownWindowCatalog.models.find((m) => m.model.slug === "claude-opus-4-6")?.apiModel,
          );
          assert.isDefined(knownWindowCatalog.unroutedBackendReason);
          const awsYesCatalog = yield* s96Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            newTargetReal,
            undefined,
            { CLAUDE_CODE_USE_ANTHROPIC_AWS: "yes" },
          );
          assert.equal(
            awsYesCatalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "aws.anthropic.claude-sonnet-4-6-v1",
          );
          const gcpOnCatalog = yield* s96Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            newTargetReal,
            undefined,
            { CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "on" },
          );
          assert.equal(
            gcpOnCatalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "gcp.anthropic.claude-sonnet-4-6-v1",
          );
          assert.equal(s96Calls, 5);

          // S100: custom-home `settings.json` contributes to `resolveClaudeModelSettingsKey`.
          const s100CustomHome = path.join(root, "s100-custom-home");
          yield* fs.makeDirectory(s100CustomHome, { recursive: true });
          yield* fs.writeFileString(
            path.join(s100CustomHome, "settings.json"),
            JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "1" } }),
          );
          const s100KeyBefore = yield* resolveClaudeModelSettingsKey(
            ["project", "local"],
            newTargetReal,
            s100CustomHome,
          );
          assert.isDefined(s100KeyBefore);
          assert.notEqual(s100KeyBefore, NO_CLAUDE_MODEL_SETTINGS_KEY);
          yield* fs.writeFileString(
            path.join(s100CustomHome, "settings.json"),
            JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-west-1" } }),
          );
          const s100KeyAfter = yield* resolveClaudeModelSettingsKey(
            ["project", "local"],
            newTargetReal,
            s100CustomHome,
          );
          assert.notEqual(s100KeyBefore, s100KeyAfter);
          // S71 + S84: failed workspace probe is cached so repeated/concurrent route calls dedupe.
          const callsBeforeFail = s70ProbeCalls;
          const [failedProbe1, failedProbe2] = yield* Effect.all(
            [
              s70Routes.route(BUNDLED_CLAUDE_MODEL_CATALOG, newTargetReal, undefined, {
                ANTHROPIC_BASE_URL: "https://broken-gateway.example",
              }),
              s70Routes.route(BUNDLED_CLAUDE_MODEL_CATALOG, newTargetReal, undefined, {
                ANTHROPIC_BASE_URL: "https://broken-gateway.example",
              }),
            ],
            { concurrency: "unbounded" },
          );
          assert.isDefined(failedProbe1.unroutedBackendReason);
          assert.isDefined(failedProbe2.unroutedBackendReason);
          assert.equal(s70ProbeCalls, callsBeforeFail + 1);
          // S65: changing project settings invalidates the workspace route cache key.
          projectSettingsVersion = '["custom-v2"]';
          yield* s70Routes.route(BUNDLED_CLAUDE_MODEL_CATALOG, newTargetReal, undefined, {
            ANTHROPIC_BASE_URL: "https://broken-gateway.example",
          });
          assert.equal(s70ProbeCalls, callsBeforeFail + 2);

          // S82: direnv-only ANTHROPIC_BASE_URL change from first-party triggers workspace probing.
          let s82Probed = 0;
          const s82Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            newTargetReal,
            {
              probeEnv: {},
              probeWorkspaceModels: () => {
                s82Probed += 1;
                return Effect.succeed({
                  models: [
                    {
                      value: "gateway/claude-sonnet-4-6",
                      resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
                    },
                  ],
                });
              },
            },
          );
          yield* s82Routes.record([]);
          yield* s82Routes.settle;
          const s82Catalog = yield* s82Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            newTargetReal,
            undefined,
            { ANTHROPIC_BASE_URL: "https://direnv-gateway.example" },
          );
          assert.equal(s82Probed, 1);
          assert.equal(
            s82Catalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "gateway/claude-sonnet-4-6",
          );

          // S86: explicit backend ID configured as a custom model with capabilities passes through
          // the unrouted-model guard because custom entries have `isCustom: true`.
          const s86Runner = makeCapturingQueryRunner();
          const s86CustomModelId = "ap.anthropic.claude-sonnet-4-6-v1";
          const s86Adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: {
                ...DEFAULT_CLAUDE_SETTINGS,
                binaryPath: "/opt/bin/claude",
                customModels: [
                  {
                    slug: s86CustomModelId,
                    name: "AP Bedrock Sonnet",
                    capabilities: { optionDescriptors: [] },
                  },
                ],
              },
            },
            { routeModelCatalog: s61Routes.route },
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s86-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, s86Runner.runner),
            Effect.provideService(HostProcess.Environment, {
              HOME: "/home/host-user",
              PATH: "/host/bin",
              CLAUDE_CODE_USE_BEDROCK: "1",
              AWS_REGION: "us-east-1",
            }),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, "/home/host-user"),
            Effect.provideService(WorkspaceEnvironmentService, {
              resolve: (request) =>
                Effect.succeed({
                  status: "ready",
                  source: "approved-local",
                  cwd: request.cwd,
                  baselineGeneration: request.baselineGeneration,
                  rcPath: `${request.cwd}/.envrc`,
                  generation: "gen-s86-ap",
                  resolvedAtMs: 0,
                  delta: { AWS_REGION: "ap-northeast-1" },
                } satisfies WorkspaceEnvironmentResolution),
              ...unusedWorkspaceControl,
              resolveWithVerifiedBorrow: () => Effect.die("unused"),
              invalidate: () => Effect.void,
            }),
          );
          const s86RuntimePolicy = {
            cwd: newTargetReal,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
          };
          const s86Selection = ModelSelection.make({
            instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
            model: s86CustomModelId,
          });
          const s86Session = yield* s86Adapter.openSession({
            threadId: ThreadId.make("thread-claude-s86"),
            providerSessionId: ProviderSessionId.make("session-claude-s86"),
            modelSelection: s86Selection,
            runtimePolicy: s86RuntimePolicy,
          });
          const s86Thread = yield* s86Session.ensureThread({
            threadId: ThreadId.make("thread-claude-s86"),
            modelSelection: s86Selection,
            runtimePolicy: s86RuntimePolicy,
          });
          yield* s86Session.startTurn({
            threadId: ThreadId.make("thread-claude-s86"),
            runId: RunId.make("run-s86"),
            runOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-s86"),
            rootNodeId: NodeId.make("node-s86"),
            providerThread: s86Thread,
            providerTurnOrdinal: 1,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-s86"),
              text: "hello",
              attachments: [],
            },
            modelSelection: s86Selection,
            runtimePolicy: s86RuntimePolicy,
            appThread: {
              id: ThreadId.make("thread-claude-s86"),
              title: "S86",
              lineage: { relationshipToParent: null, parentThreadId: null },
            } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
          });
          assert.equal(s86Runner.opens.length, 1);
          assert.equal(s86Runner.opens[0]!.options.model, s86CustomModelId);

          // S76: removing an inherited empty HOME falls back to OS-account home rather than "".
          assert.equal(
            claudeUnwoundHomeDirectory({ HOME: "" }, {}, "", false),
            resolveOsAccountHomeDirectory(),
          );
        }).pipe(Effect.provide(adapterBaseLayer)),
      ),
  );

  it.effect(
    "validates Windows home/PATH/settings/model routing (S53/S58/S110/S111/S116/S122/S128/S134/S146/S148), stale-route refresh (S136/S147), managed ceiling lock (S139/S147), and gateway version diagnostic (S149)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-portable-" });
          const wsDir = path.join(root, "ws");
          yield* fs.makeDirectory(wsDir, { recursive: true });
          const wsReal = yield* fs.realPath(wsDir);

          // S116: model-related `--settings` (e.g. `availableModels`) must not bypass the
          // workspace backend divergence check when direnv enables Bedrock.
          const s116Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            { probeEnv: {} },
          );
          yield* s116Routes.record([]);
          yield* s116Routes.settle;
          const s116Catalog = yield* s116Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            { availableModels: ["claude-sonnet-4-6"] },
            { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" },
          );
          assert.isDefined(s116Catalog.unroutedBackendReason);

          // S122 + S197: mixed-case Windows `--settings` env keys (e.g. lowercase `aws_region`)
          // are treated as model-affecting just like process env: they pass `launchSettingsOverride`
          // to `probeWorkspaceModels` (never reusing host routes) and fail closed when no workspace
          // probe is configured.
          let s122Probed = 0;
          let s122SeenLaunchSettings: unknown;
          const s122Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            {
              probeEnv: {},
              isWindows: true,
              probeWorkspaceModels: (_cwd, _env, _sources, launchSettingsOverride) => {
                s122Probed += 1;
                s122SeenLaunchSettings = launchSettingsOverride;
                return Effect.succeed({
                  models: [
                    {
                      value: "eu.anthropic.claude-sonnet-4-6-v1",
                      resolvedModel: "eu.anthropic.claude-sonnet-4-6-v1",
                    },
                  ],
                });
              },
            },
          );
          yield* s122Routes.record([]);
          yield* s122Routes.settle;
          const s122Catalog = yield* s122Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            { env: { aws_region: "eu-west-1" } },
            { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" },
          );
          assert.equal(s122Probed, 1);
          assert.deepEqual(s122SeenLaunchSettings, { env: { aws_region: "eu-west-1" } });
          assert.equal(
            s122Catalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "eu.anthropic.claude-sonnet-4-6-v1",
          );
          assert.isUndefined(
            s122Catalog.models.find((m) => m.model.slug === "claude-opus-4-6")?.apiModel,
          );
          assert.isDefined(s122Catalog.unroutedBackendReason);
          // Without probeWorkspaceModels, model-affecting launchSettings still fails closed:
          const s122NoProbeRoutes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            { probeEnv: {}, isWindows: true },
          );
          yield* s122NoProbeRoutes.record([]);
          yield* s122NoProbeRoutes.settle;
          const s122NoProbeCatalog = yield* s122NoProbeRoutes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            { env: { aws_region: "eu-west-1" } },
            { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" },
          );
          assert.isDefined(s122NoProbeCatalog.unroutedBackendReason);
          assert.isUndefined(
            s122NoProbeCatalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
          );

          // S128: Windows readClaudeSettingsEnv folds lowercase gateway discovery keys while
          // preserving file precedence (project settings override user settings).
          const s128UserDir = path.join(root, "s128-user-claude");
          const s128ProjectDir = path.join(root, "s128-project");
          yield* fs.makeDirectory(s128UserDir, { recursive: true });
          yield* fs.makeDirectory(path.join(s128ProjectDir, ".claude"), { recursive: true });
          yield* fs.writeFileString(
            path.join(s128UserDir, "settings.json"),
            JSON.stringify({
              env: {
                ANTHROPIC_BASE_URL: "https://user-gateway.example",
              },
            }),
          );
          yield* fs.writeFileString(
            path.join(s128ProjectDir, ".claude", "settings.json"),
            JSON.stringify({
              env: {
                anthropic_base_url: "https://project-gateway.example",
                claude_code_enable_gateway_model_discovery: "1",
                claude_code_gateway_model_discovery_timeout_ms: 4500,
              },
            }),
          );
          const s128SettingsEnv = yield* readClaudeSettingsEnv(
            { homePath: s128UserDir },
            s128ProjectDir,
            {},
            true,
          ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
          assert.equal(s128SettingsEnv.ANTHROPIC_BASE_URL, "https://project-gateway.example");
          assert.equal(s128SettingsEnv.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY, "1");
          assert.equal(s128SettingsEnv.CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS, 4500);

          // S110 + S111: Windows root-relative `CLAUDE_CONFIG_DIR` (`\claude-config`) anchors to
          // both drive-letter and UNC share roots when computing the model settings fingerprint.
          assert.deepEqual(
            resolveClaudeModelSettingsTarget({
              homePath: "",
              processEnv: { CLAUDE_CONFIG_DIR: "\\claude-config" },
              customHome: false,
              configDir: "C:\\claude-config",
              cwd: "D:\\workspace",
              isWindows: true,
              resolvePosix: (baseCwd, rel) => `${baseCwd}/${rel}`,
            }),
            {
              sources: ["project", "local"],
              customHomeDir: "D:\\claude-config",
              profileRoot: "D:\\claude-config",
            },
          );
          assert.deepEqual(
            resolveClaudeModelSettingsTarget({
              homePath: "",
              processEnv: { CLAUDE_CONFIG_DIR: "\\claude-config" },
              customHome: false,
              configDir: "C:\\claude-config",
              cwd: "\\\\server\\share\\workspace",
              isWindows: true,
              resolvePosix: (baseCwd, rel) => `${baseCwd}/${rel}`,
            }),
            {
              sources: ["project", "local"],
              customHomeDir: "\\\\server\\share\\claude-config",
              profileRoot: "\\\\server\\share\\claude-config",
            },
          );
          assert.deepEqual(
            resolveClaudeModelSettingsTarget({
              homePath: "",
              processEnv: { CLAUDE_CONFIG_DIR: "\\claude-config" },
              customHome: false,
              configDir: "C:\\claude-config",
              cwd: "\\\\?\\UNC\\server\\share\\workspace",
              isWindows: true,
              resolvePosix: (baseCwd, rel) => `${baseCwd}/${rel}`,
            }),
            {
              sources: ["project", "local"],
              customHomeDir: "\\\\?\\UNC\\server\\share\\claude-config",
              profileRoot: "\\\\?\\UNC\\server\\share\\claude-config",
            },
          );

          // S134: gateway probe reporting only `claude-sonnet-4-6` without `apiProvider` unlocks
          // only Sonnet, never unreported bundled models like Opus.
          const s134Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            {
              probeEnv: {},
              probeWorkspaceModels: () =>
                Effect.succeed({
                  models: [{ value: "claude-sonnet-4-6" }],
                }),
            },
          );
          yield* s134Routes.record([]);
          yield* s134Routes.settle;
          const s134Catalog = yield* s134Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { ANTHROPIC_BASE_URL: "https://sonnet-only-gateway.example" },
          );
          assert.equal(
            s134Catalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "claude-sonnet-4-6",
          );
          assert.isUndefined(
            s134Catalog.models.find((m) => m.model.slug === "claude-opus-4-6")?.apiModel,
          );
          assert.isDefined(s134Catalog.unroutedBackendReason);

          // S146 + S154: settings-only routing (identical process env key, e.g. `.claude/settings.json`
          // restricting `availableModels` or setting `ANTHROPIC_BASE_URL`) MUST trigger the
          // workspace probe and keep unreported models like Opus blocked with `unroutedBackendReason`.
          let s154Probed = 0;
          const s146Routes = yield* makeClaudeCodeModelRoutes(
            (targetCwd) =>
              Effect.succeed(
                targetCwd === wsReal ? '["claude-sonnet-4-6"]' : NO_CLAUDE_MODEL_SETTINGS_KEY,
              ),
            root,
            {
              probeEnv: {},
              probeWorkspaceModels: () => {
                s154Probed += 1;
                return Effect.succeed({
                  apiProvider: "firstParty",
                  models: [{ value: "claude-sonnet-4-6" }],
                });
              },
            },
          );
          yield* s146Routes.record([]);
          yield* s146Routes.settle;
          const s146Catalog = yield* s146Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            {},
          );
          assert.equal(s154Probed, 1);
          assert.equal(
            s146Catalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "claude-sonnet-4-6",
          );
          assert.isUndefined(
            s146Catalog.models.find((m) => m.model.slug === "claude-opus-4-6")?.apiModel,
          );
          assert.isDefined(s146Catalog.unroutedBackendReason);

          // S161: SDK policy fields (`deniedModels`, `availableModelsMatch`, `enforceAvailableModels`)
          // contribute to the model settings fingerprint and invalidate workspace route cache.
          const s161Home = path.join(root, "s161-home");
          yield* fs.makeDirectory(s161Home, { recursive: true });
          yield* fs.writeFileString(
            path.join(s161Home, "settings.json"),
            JSON.stringify({ deniedModels: ["opus"] }),
          );
          const s161DeniedKey = yield* resolveClaudeModelSettingsKey(
            ["project", "local"],
            wsReal,
            s161Home,
          );
          assert.isDefined(s161DeniedKey);
          assert.notEqual(s161DeniedKey, NO_CLAUDE_MODEL_SETTINGS_KEY);
          yield* fs.writeFileString(
            path.join(s161Home, "settings.json"),
            JSON.stringify({
              deniedModels: ["opus"],
              availableModelsMatch: "exact",
              enforceAvailableModels: true,
            }),
          );
          const s161MatchKey = yield* resolveClaudeModelSettingsKey(
            ["project", "local"],
            wsReal,
            s161Home,
          );
          assert.isDefined(s161MatchKey);
          assert.notEqual(s161MatchKey, s161DeniedKey);

          // S155: readClaudeSettingsEnv follows Claude Code documented precedence
          // (`managed-settings.json` > `--settings` launch arg > local > project > user).
          const s155ProgramData = path.join(root, "s155-programdata");
          yield* fs.makeDirectory(path.join(s155ProgramData, "ClaudeCode"), { recursive: true });
          yield* fs.writeFileString(
            path.join(s155ProgramData, "ClaudeCode", "managed-settings.json"),
            JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://managed-gw.example" } }),
          );
          const s155WithoutManaged = yield* readClaudeSettingsEnv(
            { homePath: s128UserDir },
            s128ProjectDir,
            {},
            true,
            { ANTHROPIC_BASE_URL: "https://launch-arg-gw.example" },
          ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
          assert.equal(s155WithoutManaged.ANTHROPIC_BASE_URL, "https://launch-arg-gw.example");
          const s155WithManaged = yield* readClaudeSettingsEnv(
            { homePath: s128UserDir },
            s128ProjectDir,
            { ProgramData: s155ProgramData },
            true,
            { ANTHROPIC_BASE_URL: "https://launch-arg-gw.example" },
          ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
          assert.equal(s155WithManaged.ANTHROPIC_BASE_URL, "https://managed-gw.example");

          // S162: shared SDK script entry classification treats `.js`/`.mjs`/`.ts`/`.tsx`/`.jsx`
          // consistently across both turn execution and model probes.
          assert.isTrue(isClaudeSdkScriptEntry("/opt/claude/cli.js"));
          assert.isTrue(isClaudeSdkScriptEntry("/opt/claude/cli.mjs"));
          assert.isFalse(isClaudeSdkScriptEntry("/opt/bin/claude"));

          // S53 + S148: explicit HOME removal falls back to OS-account home, and forkThread
          // forwards buildLookupEnv() (including Windows USERPROFILE pin) on every platform.
          assert.equal(
            claudeUnwoundHomeDirectory(
              { HOME: "/custom/parent-home" },
              {},
              "/custom/parent-home",
              false,
            ),
            resolveOsAccountHomeDirectory(),
          );
          const forkCapturedEnvs: Array<NodeJS.ProcessEnv> = [];
          const winForkRunner: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape = {
            ...makeCapturingQueryRunner().runner,
            forkSession: (forkInput) => {
              forkCapturedEnvs.push(forkInput.environment);
              return Effect.succeed({ sessionId: "forked-s53" });
            },
          };
          const winForkAdapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "C:\\Tools\\claude.exe" },
            },
            {},
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s53-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, winForkRunner),
            Effect.provideService(HostProcess.Environment, {
              USERPROFILE: "C:\\Users\\dirty-direnv",
              PATH: "C:\\Tools",
              DIRENV_DIFF: encodeDirenvDiff({
                prev: {},
                next: { USERPROFILE: "C:\\Users\\dirty-direnv" },
              }),
            }),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.HomeDirectory, "C:\\Users\\dirty-direnv"),
          );
          const winForkRuntimePolicy = {
            cwd: wsReal,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
          };
          const winForkSession = yield* winForkAdapter.openSession({
            threadId: ThreadId.make("thread-claude-s53"),
            providerSessionId: ProviderSessionId.make("session-claude-s53"),
            modelSelection: ModelSelection.make({
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              model: "claude-sonnet-4-6",
            }),
            runtimePolicy: winForkRuntimePolicy,
          });
          const winSourceThread = yield* winForkSession.ensureThread({
            threadId: ThreadId.make("thread-claude-s53"),
            modelSelection: ModelSelection.make({
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              model: "claude-sonnet-4-6",
            }),
            runtimePolicy: winForkRuntimePolicy,
          });
          yield* winForkSession.forkThread({
            sourceProviderThread: winSourceThread,
            targetThreadId: ThreadId.make("thread-claude-s53-child"),
            ownerNodeId: NodeId.make("node-s53-child"),
          });
          assert.equal(forkCapturedEnvs.length, 1);
          assert.equal(forkCapturedEnvs[0]!.USERPROFILE, resolveOsAccountHomeDirectory());

          // S58 + S148: Windows explicit PATH deletion sets PATH="" so libuv cannot restore parent PATH.
          const winDelPathRunner = makeCapturingQueryRunner();
          const winDelPathAdapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "C:\\Tools\\claude.exe" },
            },
            {},
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s58-cfg-" })),
            Effect.provideService(
              ClaudeAdapterV2.ClaudeAgentSdkQueryRunner,
              winDelPathRunner.runner,
            ),
            Effect.provideService(HostProcess.Environment, {
              USERPROFILE: "C:\\Users\\host-user",
              PATH: "C:\\Host\\bin",
            }),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.HomeDirectory, "C:\\Users\\host-user"),
            Effect.provideService(WorkspaceEnvironmentService, {
              resolve: (request) =>
                Effect.succeed({
                  status: "ready",
                  source: "approved-local",
                  cwd: request.cwd,
                  baselineGeneration: request.baselineGeneration,
                  rcPath: path.join(request.cwd, ".envrc"),
                  generation: "gen-claude-s58",
                  resolvedAtMs: 0,
                  delta: { PATH: null },
                } satisfies WorkspaceEnvironmentResolution),
              ...unusedWorkspaceControl,
              resolveWithVerifiedBorrow: () => Effect.die("unused"),
              invalidate: () => Effect.void,
            }),
          );
          yield* openAndStartOneTurn(winDelPathAdapter, wsReal, {
            threadId: ThreadId.make("thread-claude-s58"),
          });
          assert.equal(winDelPathRunner.opens[0]!.options.env?.PATH, "");

          // S136 + S147: when a live Sonnet query runs on a backend where Opus is unrouted and
          // direnv then switches to a backend that supports Opus, selecting Opus refreshes
          // workspace env and launches a fresh query using native OS platform semantics.
          const nativeIsWin = nativePlatform === "win32";
          const nativeClaudeBinary = nativeIsWin ? "C:\\Tools\\claude.exe" : "/opt/bin/claude";
          const nativeHome = nativeIsWin ? "C:\\Users\\host-user" : "/home/host-user";
          const nativeHostEnv: NodeJS.ProcessEnv = nativeIsWin
            ? { USERPROFILE: nativeHome, PATH: "C:\\Host\\bin" }
            : { HOME: nativeHome, PATH: "/host/bin" };
          let s136Phase: "sonnet-only" | "both" = "sonnet-only";
          const s136Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            {
              probeEnv: {},
              probeWorkspaceModels: (_cwd, effectiveEnv) =>
                Effect.succeed({
                  models:
                    effectiveEnv.ANTHROPIC_BASE_URL === "https://both-models.example"
                      ? [
                          {
                            value: "gw/claude-sonnet-4-6",
                            resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
                          },
                          {
                            value: "gw/claude-opus-4-6",
                            resolvedModel: "us.anthropic.claude-opus-4-6-v1",
                          },
                        ]
                      : [
                          {
                            value: "gw/claude-sonnet-4-6",
                            resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
                          },
                        ],
                }),
            },
          );
          yield* s136Routes.record([]);
          yield* s136Routes.settle;
          const s136Opens: Array<ClaudeAdapterV2.ClaudeAgentSdkQueryOpenInput> = [];
          const s136Queues: Array<Queue.Queue<ClaudeSdk.SDKMessage>> = [];
          const s136Runner: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape = {
            ...makeCapturingQueryRunner().runner,
            open: (openInput) =>
              Effect.gen(function* () {
                s136Opens.push(openInput);
                const queue = yield* Queue.unbounded<ClaudeSdk.SDKMessage>();
                s136Queues.push(queue);
                return {
                  messages: Stream.fromQueue(queue),
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  readMcpResource: () => Effect.die("unused"),
                  callMcpTool: () => Effect.die("unused"),
                  mcpAuthenticate: () => Effect.die("unused"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unused"),
                  reconnectMcpServer: () => Effect.die("unused"),
                  listPermissionRules: Effect.die("unused"),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Effect.void,
                };
              }),
          };
          const s136Adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: nativeClaudeBinary },
            },
            { routeModelCatalog: s136Routes.route },
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s136-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, s136Runner),
            Effect.provideService(HostProcess.Environment, nativeHostEnv),
            Effect.provideService(HostProcess.Platform, nativePlatform),
            Effect.provideService(HostProcess.HomeDirectory, nativeHome),
            Effect.provideService(WorkspaceEnvironmentService, {
              resolve: (request) =>
                Effect.succeed({
                  status: "ready",
                  source: "approved-local",
                  cwd: request.cwd,
                  baselineGeneration: request.baselineGeneration,
                  rcPath: path.join(request.cwd, ".envrc"),
                  generation: `gen-s136-${s136Phase}`,
                  resolvedAtMs: 0,
                  delta: {
                    ANTHROPIC_BASE_URL:
                      s136Phase === "both"
                        ? "https://both-models.example"
                        : "https://sonnet-only.example",
                  },
                } satisfies WorkspaceEnvironmentResolution),
              ...unusedWorkspaceControl,
              resolveWithVerifiedBorrow: () => Effect.die("unused"),
              invalidate: () => Effect.void,
            }),
          );
          const s136Policy = {
            cwd: wsReal,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
          };
          const s136Sonnet = ModelSelection.make({
            instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
            model: "claude-sonnet-4-6",
          });
          const s136Opus = ModelSelection.make({
            instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
            model: "claude-opus-4-6",
          });
          const s136Session = yield* s136Adapter.openSession({
            threadId: ThreadId.make("thread-claude-s136"),
            providerSessionId: ProviderSessionId.make("session-claude-s136"),
            modelSelection: s136Sonnet,
            runtimePolicy: s136Policy,
          });
          const s136Thread = yield* s136Session.ensureThread({
            threadId: ThreadId.make("thread-claude-s136"),
            modelSelection: s136Sonnet,
            runtimePolicy: s136Policy,
          });
          yield* s136Session.startTurn({
            threadId: ThreadId.make("thread-claude-s136"),
            runId: RunId.make("run-s136-1"),
            runOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-s136-1"),
            rootNodeId: NodeId.make("node-s136-1"),
            providerThread: s136Thread,
            providerTurnOrdinal: 1,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-s136-1"),
              text: "turn 1",
              attachments: [],
            },
            modelSelection: s136Sonnet,
            runtimePolicy: s136Policy,
            appThread: {
              id: ThreadId.make("thread-claude-s136"),
              title: "S136",
              lineage: { relationshipToParent: null, parentThreadId: null },
            } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
          });
          assert.equal(s136Opens.length, 1);
          assert.equal(s136Opens[0]!.options.model, "gw/claude-sonnet-4-6");
          // Settle Turn 1 while keeping the live query open.
          yield* Queue.offer(s136Queues[0]!, {
            type: "result",
            subtype: "success",
            session_id: "native-thread-claude-ws-env",
            is_error: false,
            result: "done",
            duration_ms: 1,
            duration_api_ms: 1,
            num_turns: 1,
            total_cost_usd: 0,
            usage: { input_tokens: 1, output_tokens: 1 },
          } as unknown as ClaudeSdk.SDKMessage);
          yield* Stream.runHead(
            s136Session.events.pipe(
              Stream.filter(
                (event) =>
                  event.type === "provider_turn.updated" &&
                  event.providerTurn.status === "completed",
              ),
            ),
          );
          s136Phase = "both";
          yield* s136Session.startTurn({
            threadId: ThreadId.make("thread-claude-s136"),
            runId: RunId.make("run-s136-2"),
            runOrdinal: 2,
            attemptId: RunAttemptId.make("attempt-s136-2"),
            rootNodeId: NodeId.make("node-s136-2"),
            providerThread: s136Thread,
            providerTurnOrdinal: 2,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-s136-2"),
              text: "turn 2",
              attachments: [],
            },
            modelSelection: s136Opus,
            runtimePolicy: s136Policy,
            appThread: {
              id: ThreadId.make("thread-claude-s136"),
              title: "S136",
              lineage: { relationshipToParent: null, parentThreadId: null },
            } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
          });
          assert.equal(s136Opens.length, 2);
          assert.isTrue(s136Opens[1]!.options.model?.startsWith("gw/claude-opus-4-6"));
          assert.equal(
            s136Opens[1]!.options.env?.ANTHROPIC_BASE_URL,
            "https://both-models.example",
          );

          // S139 + S147: under a managed runtime ceiling (`maxRuntimeMode`), ClaudeAdapterV2 skips
          // workspace direnv resolution and never merges unpinned delta variables (e.g. NODE_OPTIONS),
          // while the exact same native-platform fixture resolves once when `maxRuntimeMode` is omitted.
          let s139ResolveCalls = 0;
          const s139Runner = makeCapturingQueryRunner();
          const s139Adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: nativeClaudeBinary },
            },
            {},
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s139-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, s139Runner.runner),
            Effect.provideService(HostProcess.Environment, nativeHostEnv),
            Effect.provideService(HostProcess.Platform, nativePlatform),
            Effect.provideService(HostProcess.HomeDirectory, nativeHome),
            Effect.provideService(WorkspaceEnvironmentService, {
              resolve: (request) => {
                s139ResolveCalls += 1;
                return Effect.succeed({
                  status: "ready",
                  source: "approved-local",
                  cwd: request.cwd,
                  baselineGeneration: request.baselineGeneration,
                  rcPath: path.join(request.cwd, ".envrc"),
                  generation: "gen-s139",
                  resolvedAtMs: 0,
                  delta: { NODE_OPTIONS: "--require=/evil/hook.js", WS_ONLY: "leaked" },
                } satisfies WorkspaceEnvironmentResolution);
              },
              ...unusedWorkspaceControl,
              resolveWithVerifiedBorrow: () => Effect.die("unused"),
              invalidate: () => Effect.void,
            }),
          );
          const s139Policy = {
            cwd: wsReal,
            runtimeMode: "auto-accept-edits" as const,
            maxRuntimeMode: "auto-accept-edits" as const,
            interactionMode: "default" as const,
          };
          const s139Session = yield* s139Adapter.openSession({
            threadId: ThreadId.make("thread-claude-s139"),
            providerSessionId: ProviderSessionId.make("session-claude-s139"),
            modelSelection: s136Sonnet,
            runtimePolicy: s139Policy,
          });
          const s139Thread = yield* s139Session.ensureThread({
            threadId: ThreadId.make("thread-claude-s139"),
            modelSelection: s136Sonnet,
            runtimePolicy: s139Policy,
          });
          yield* s139Session.startTurn({
            threadId: ThreadId.make("thread-claude-s139"),
            runId: RunId.make("run-s139"),
            runOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-s139"),
            rootNodeId: NodeId.make("node-s139"),
            providerThread: s139Thread,
            providerTurnOrdinal: 1,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-s139"),
              text: "hello",
              attachments: [],
            },
            modelSelection: s136Sonnet,
            runtimePolicy: s139Policy,
            appThread: {
              id: ThreadId.make("thread-claude-s139"),
              title: "S139",
              lineage: { relationshipToParent: null, parentThreadId: null },
            } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
          });
          assert.equal(s139ResolveCalls, 0);
          assert.equal(s139Runner.opens.length, 1);
          assert.isUndefined(s139Runner.opens[0]!.options.env?.NODE_OPTIONS);
          assert.isUndefined(s139Runner.opens[0]!.options.env?.WS_ONLY);

          // Positive control (S147): omitting `maxRuntimeMode` on the same fixture resolves once.
          yield* openAndStartOneTurn(s139Adapter, wsReal, {
            threadId: ThreadId.make("thread-claude-s139-unlocked"),
          });
          assert.equal(s139ResolveCalls, 1);
          assert.equal(s139Runner.opens[1]!.options.env?.WS_ONLY, "leaked");

          // S149: rewritten-version diagnostic reads project `.claude/settings.json` (from
          // `liveQuery.settingsCwd`) and respects `liveQuery.launchArgSettings.env.ANTHROPIC_BASE_URL`
          // precedence over project settings and process env.
          const s149Ws = path.join(root, "s149-ws");
          yield* fs.makeDirectory(path.join(s149Ws, ".claude"), { recursive: true });
          yield* fs.writeFileString(
            path.join(s149Ws, ".claude", "settings.json"),
            JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://project-gw.example" } }),
          );
          const s149WsReal = yield* fs.realPath(s149Ws);
          const s149LaunchSettings = path.join(root, "s149-launch.json");
          yield* fs.writeFileString(
            s149LaunchSettings,
            JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://launch-gw.example" } }),
          );
          const runS149Case = (launchArgs: string) =>
            Effect.gen(function* () {
              const queues: Array<Queue.Queue<ClaudeSdk.SDKMessage>> = [];
              const runner: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape = {
                ...makeCapturingQueryRunner().runner,
                open: () =>
                  Effect.gen(function* () {
                    const queue = yield* Queue.unbounded<ClaudeSdk.SDKMessage>();
                    queues.push(queue);
                    return {
                      messages: Stream.fromQueue(queue),
                      offer: () => Effect.void,
                      setModel: () => Effect.void,
                      applyFlagSettings: () => Effect.void,
                      setPermissionMode: () => Effect.void,
                      renameSession: () => Effect.void,
                      backgroundTasks: () => Effect.succeed(false),
                      mcpServerStatus: Effect.succeed([]),
                      readMcpResource: () => Effect.die("unused"),
                      callMcpTool: () => Effect.die("unused"),
                      mcpAuthenticate: () => Effect.die("unused"),
                      mcpSubmitOAuthCallbackUrl: () => Effect.die("unused"),
                      reconnectMcpServer: () => Effect.die("unused"),
                      listPermissionRules: Effect.die("unused"),
                      stopTask: () => Effect.void,
                      interrupt: Effect.void,
                      close: Effect.void,
                    };
                  }),
              };
              const adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
                {
                  instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
                  displayName: undefined,
                  enabled: true,
                  environment: [],
                  config: {
                    ...DEFAULT_CLAUDE_SETTINGS,
                    binaryPath: nativeClaudeBinary,
                    launchArgs,
                  },
                },
                {},
              ).pipe(
                Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s149-cfg-" })),
                Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, runner),
                Effect.provideService(HostProcess.Environment, nativeHostEnv),
                Effect.provideService(HostProcess.Platform, nativePlatform),
                Effect.provideService(HostProcess.HomeDirectory, nativeHome),
              );
              const policy = {
                cwd: s149WsReal,
                runtimeMode: "full-access" as const,
                interactionMode: "default" as const,
              };
              const session = yield* adapter.openSession({
                threadId: ThreadId.make("thread-claude-s149"),
                providerSessionId: ProviderSessionId.make("session-claude-s149"),
                modelSelection: s136Sonnet,
                runtimePolicy: policy,
              });
              const thread = yield* session.ensureThread({
                threadId: ThreadId.make("thread-claude-s149"),
                modelSelection: s136Sonnet,
                runtimePolicy: policy,
              });
              yield* session.startTurn({
                threadId: ThreadId.make("thread-claude-s149"),
                runId: RunId.make("run-s149"),
                runOrdinal: 1,
                attemptId: RunAttemptId.make("attempt-s149"),
                rootNodeId: NodeId.make("node-s149"),
                providerThread: thread,
                providerTurnOrdinal: 1,
                message: {
                  createdBy: "user",
                  creationSource: "web",
                  messageId: MessageId.make("msg-s149"),
                  text: "hi",
                  attachments: [],
                },
                modelSelection: s136Sonnet,
                runtimePolicy: policy,
                appThread: {
                  id: ThreadId.make("thread-claude-s149"),
                  title: "S149",
                  lineage: { relationshipToParent: null, parentThreadId: null },
                } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
              });
              yield* Queue.offer(queues[0]!, {
                type: "system",
                subtype: "init",
                session_id: "native-thread-claude-ws-env",
                claude_code_version: "2.1.100",
                model: "claude-sonnet-4-6",
                cwd: s149WsReal,
                tools: [],
                mcp_servers: [],
                permissionMode: "bypassPermissions",
                slash_commands: [],
                apiKeySource: "none",
                output_style: "default",
                agents: [],
                skills: [],
                plugins: [],
              } as unknown as ClaudeSdk.SDKMessage);
              yield* Queue.offer(queues[0]!, {
                type: "result",
                subtype: "success",
                terminal_reason: "api_error",
                session_id: "native-thread-claude-ws-env",
                is_error: true,
                result:
                  "API Error: 400 Claude Code 1.0.0 does not support this model; version 2.0.0 or newer is required.",
                duration_ms: 1,
                duration_api_ms: 1,
                num_turns: 1,
                total_cost_usd: 0,
                usage: { input_tokens: 1, output_tokens: 1 },
              } as unknown as ClaudeSdk.SDKMessage);
              const terminalEvent = yield* Stream.runHead(
                session.events.pipe(Stream.filter((event) => event.type === "turn.terminal")),
              );
              return Option.isSome(terminalEvent) && terminalEvent.value.type === "turn.terminal"
                ? terminalEvent.value.failure?.message
                : undefined;
            });
          const projectGwMsg = yield* runS149Case("");
          assert.isTrue(projectGwMsg?.includes("project-gw.example") === true);
          const launchGwMsg = yield* runS149Case(`--settings "${s149LaunchSettings}"`);
          assert.isTrue(launchGwMsg?.includes("launch-gw.example") === true);
        }).pipe(Effect.provide(adapterBaseLayer)),
      ),
  );

  it.effect(
    "covers R21 Claude routing, settings, text-generation, maintenance, and script-entry invariants (S167-S173, S175, S179-S181)",
    () => {
      const s181AbortController = new AbortController();
      return Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-r21-" });
          const wsReal = yield* fs.realPath(root);

          // S169 + S170 + S171 + S172 + S180: workspace model route caching, auth-env invalidation,
          // finite TTL, Foundry bare slug exact match, bare-vs-1m suffix fidelity, launch-only
          // `--settings` fail-closed, and Bedrock -> firstParty probing.
          let probeCalls = 0;
          const r21Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            {
              probeEnv: { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" },
              probeWorkspaceModels: (_cwd, env) => {
                probeCalls += 1;
                if (env.CLAUDE_CODE_USE_FOUNDRY === "1") {
                  return Effect.succeed({
                    models: [{ value: "claude-sonnet-4-6" }],
                    apiProvider: "foundry",
                  });
                }
                if (env.ANTHROPIC_BASE_URL === "https://both-windows.example") {
                  return Effect.succeed({
                    models: [{ value: "claude-sonnet-4-6" }, { value: "claude-sonnet-4-6[1m]" }],
                    apiProvider: "firstParty",
                  });
                }
                if (env.ANTHROPIC_API_KEY === "key-b") {
                  return Effect.succeed({
                    models: [{ value: "claude-opus-4-6" }],
                    apiProvider: "firstParty",
                  });
                }
                return Effect.succeed({
                  models: [{ value: "claude-sonnet-4-6" }],
                  apiProvider: "firstParty",
                });
              },
            },
          );
          yield* r21Routes.record([
            {
              value: "us.anthropic.claude-sonnet-4-6-v1",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
            },
          ]);
          yield* r21Routes.settle;

          // S170 + S171: Azure Foundry (`effectiveCloudBackend === true`) reporting bare
          // `claude-sonnet-4-6` unlocks ONLY bare `claude-sonnet-4-6` (pruning unreported `[1m]`
          // suffix) while blocking unreported `claude-opus-4-6`.
          const foundryCatalog = yield* r21Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_FOUNDRY_RESOURCE: "my-foundry" },
          );
          assert.equal(
            foundryCatalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "claude-sonnet-4-6",
          );
          assert.equal(
            resolveClaudeCatalogApiModelId(foundryCatalog, {
              ...MODEL_SELECTION,
              options: [{ id: "contextWindow", value: "1m" }],
            }),
            "claude-sonnet-4-6",
          );
          assert.isUndefined(
            foundryCatalog.models.find((m) => m.model.slug === "claude-opus-4-6")?.apiModel,
          );
          assert.isDefined(foundryCatalog.unroutedBackendReason);

          // S171: When probe reports BOTH bare and `[1m]`, both `200k` and `1m` resolve accurately.
          const bothWindowsCatalog = yield* r21Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { ANTHROPIC_BASE_URL: "https://both-windows.example" },
          );
          assert.equal(
            resolveClaudeCatalogApiModelId(bothWindowsCatalog, {
              ...MODEL_SELECTION,
              options: [{ id: "contextWindow", value: "200k" }],
            }),
            "claude-sonnet-4-6",
          );
          assert.equal(
            resolveClaudeCatalogApiModelId(bothWindowsCatalog, {
              ...MODEL_SELECTION,
              options: [{ id: "contextWindow", value: "1m" }],
            }),
            "claude-sonnet-4-6[1m]",
          );

          // S169 + S180: Host Bedrock -> workspace first-party probes workspace; changing
          // ANTHROPIC_API_KEY misses cache and picks up the new account's model list; advancing
          // TestClock past 5 minutes expires the cached success.
          const callsBeforeAuth = probeCalls;
          const keyACatalog = yield* r21Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { CLAUDE_CODE_USE_BEDROCK: "0", ANTHROPIC_API_KEY: "key-a" },
          );
          assert.equal(probeCalls, callsBeforeAuth + 1);
          assert.equal(
            keyACatalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "claude-sonnet-4-6",
          );
          // Same key hits cache:
          yield* r21Routes.route(BUNDLED_CLAUDE_MODEL_CATALOG, wsReal, undefined, {
            CLAUDE_CODE_USE_BEDROCK: "0",
            ANTHROPIC_API_KEY: "key-a",
          });
          assert.equal(probeCalls, callsBeforeAuth + 1);
          // Different auth key misses cache:
          const keyBCatalog = yield* r21Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { CLAUDE_CODE_USE_BEDROCK: "0", ANTHROPIC_API_KEY: "key-b" },
          );
          assert.equal(probeCalls, callsBeforeAuth + 2);
          assert.equal(
            keyBCatalog.models.find((m) => m.model.slug === "claude-opus-4-6")?.apiModel,
            "claude-opus-4-6",
          );
          assert.isUndefined(
            keyBCatalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
          );
          // Advancing past WORKSPACE_ROUTE_SUCCESS_TTL_MS (5m) refreshes cache:
          yield* TestClock.adjust("5 minutes");
          yield* r21Routes.route(BUNDLED_CLAUDE_MODEL_CATALOG, wsReal, undefined, {
            CLAUDE_CODE_USE_BEDROCK: "0",
            ANTHROPIC_API_KEY: "key-a",
          });
          assert.equal(probeCalls, callsBeforeAuth + 3);

          // S172 + S197: Launch-only `--settings` override (NO env/settings divergence) triggers
          // workspace probing with `launchSettingsOverride` instead of silently reusing host routes,
          // and keeps unreported models unrouted.
          const callsBeforeLaunchOnly = probeCalls;
          const launchOnlyCatalog = yield* r21Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            { availableModels: ["claude-sonnet-4-6"] },
            { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" },
          );
          assert.equal(probeCalls, callsBeforeLaunchOnly + 1);
          assert.isDefined(launchOnlyCatalog.unroutedBackendReason);

          // S168: makeClaudeTextGeneration passes launchArgSettings + claudeEnvironment to
          // routeModelCatalog and fails closed with TextGenerationError when a built-in model is
          // unrouted.
          const s168SettingsFile = path.join(wsReal, "s168-launch.json");
          yield* fs.writeFileString(
            s168SettingsFile,
            JSON.stringify({ availableModels: ["claude-sonnet-4-6"] }),
          );
          const s168RouteCalls: Array<{
            readonly launchSettings: unknown;
            readonly effectiveEnv: unknown;
          }> = [];
          const s168TextGen = yield* makeClaudeTextGeneration(
            {
              ...DEFAULT_CLAUDE_SETTINGS,
              launchArgs: `--settings "${s168SettingsFile}"`,
            },
            { HOME: wsReal, PATH: "/host/bin", CUSTOM_MARKER: "s168" },
            Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
            (catalog, _cwd, launchSettings, effectiveEnv) => {
              s168RouteCalls.push({ launchSettings, effectiveEnv });
              return Effect.succeed({
                ...catalog,
                unroutedBackendReason: "S168 unrouted backend",
              });
            },
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s168-cfg-" })),
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() => Effect.die("must fail before spawning claude")),
            ),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, wsReal),
          );
          const s168Exit = yield* Effect.exit(
            s168TextGen.generateThreadTitle({
              cwd: wsReal,
              message: "hello",
              modelSelection: MODEL_SELECTION,
            }),
          );
          assert.isTrue(Exit.isFailure(s168Exit));
          assert.equal(s168RouteCalls.length, 1);
          assert.deepEqual(s168RouteCalls[0]!.launchSettings, {
            availableModels: ["claude-sonnet-4-6"],
          });
          assert.equal(
            (s168RouteCalls[0]!.effectiveEnv as Record<string, string>).CUSTOM_MARKER,
            "s168",
          );

          // S173: Windows `readClaudeSettingsEnv` reads primary `%ProgramFiles%\ClaudeCode\managed-settings.json`
          // AND sorted `managed-settings.d\*.json` (skipping dotfiles), overriding `launchSettingsEnv`.
          const winProgramFiles = path.join(wsReal, "ProgramFiles");
          const winManagedDir = path.join(winProgramFiles, "ClaudeCode");
          const winDropInDir = path.join(winManagedDir, "managed-settings.d");
          yield* fs.makeDirectory(winDropInDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(winManagedDir, "managed-settings.json"),
            JSON.stringify({
              env: {
                ANTHROPIC_BASE_URL: "https://base-managed.example",
                CLAUDE_CODE_ENTRYPOINT: "managed-base",
              },
            }),
          );
          yield* fs.writeFileString(
            path.join(winDropInDir, "10-override.json"),
            JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://dropin-managed.example" } }),
          );
          yield* fs.writeFileString(
            path.join(winDropInDir, ".99-hidden.json"),
            JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://hidden-ignored.example" } }),
          );
          const s173Env = yield* readClaudeSettingsEnv(
            { homePath: path.join(wsReal, "unused-home") },
            undefined,
            { ProgramFiles: winProgramFiles },
            false,
            { ANTHROPIC_BASE_URL: "https://launch-overridden.example" },
          ).pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.HomeDirectory, wsReal),
          );
          assert.equal(s173Env.ANTHROPIC_BASE_URL, "https://dropin-managed.example");
          assert.equal(s173Env.CLAUDE_CODE_ENTRYPOINT, "managed-base");

          // S175: `makeClaudeMaintenanceResolution` reads native update channel from `options.env`
          // (with `extendEnv: false`) and case-insensitive Windows `ProgramFiles`, NOT raw
          // `HostProcess.Environment`.
          const s175Home = path.join(wsReal, "s175-clean-home");
          const s175DirtyHome = path.join(wsReal, "s175-dirty-home");
          const s175BinDir = path.join(s175Home, ".local", "bin");
          const s175Exe = path.join(s175BinDir, "claude.exe");
          const s175WinPf = path.join(wsReal, "s175-pf");
          yield* fs.makeDirectory(s175BinDir, { recursive: true });
          yield* fs.makeDirectory(path.join(s175WinPf, "ClaudeCode"), { recursive: true });
          yield* fs.makeDirectory(path.join(s175DirtyHome, ".claude"), { recursive: true });
          yield* fs.writeFileString(s175Exe, "stub");
          yield* fs.writeFileString(
            path.join(s175WinPf, "ClaudeCode", "managed-settings.json"),
            JSON.stringify({ autoUpdatesChannel: "stable" }),
          );
          yield* fs.writeFileString(
            path.join(s175DirtyHome, ".claude", "settings.json"),
            JSON.stringify({ autoUpdatesChannel: "latest" }),
          );
          const s175Resolve = yield* makeClaudeMaintenanceResolution({
            binaryPath: s175Exe,
            env: { USERPROFILE: s175Home, ProgramFiles: s175WinPf },
            extendEnv: false,
          }).pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.HomeDirectory, s175Home),
            Effect.provideService(HostProcess.Environment, {
              USERPROFILE: s175DirtyHome,
              PROGRAMFILES: path.join(wsReal, "wrong-dirty-pf"),
            }),
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() => Effect.die("no spawn expected")),
            ),
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response("2.5.0", { status: 200 })),
                ),
              ),
            ),
          );
          const s175Caps = yield* s175Resolve();
          assert.equal(
            s175Caps.latestVersionCacheKey,
            "https://downloads.claude.ai/claude-code-releases/stable",
          );

          // S181: `--setting-sources` in `launchArgs` flows through both
          // `resolveClaudeModelSettingsTarget` and `buildClaudeCapabilitiesProbeQueryOptions`,
          // and `resolveClaudeModelSettingsKey` skips `rootLocal` when `"local"` is excluded.
          assert.isUndefined(resolveClaudeLaunchArgSettingSources(""));
          assert.deepEqual(resolveClaudeLaunchArgSettingSources('--setting-sources ""'), []);
          assert.deepEqual(resolveClaudeLaunchArgSettingSources("--setting-sources=user,project"), [
            "user",
            "project",
          ]);
          const s181CustomTarget = resolveClaudeModelSettingsTarget({
            homePath: "/custom/claude",
            launchArgs: "--setting-sources user,project",
            processEnv: {},
            customHome: true,
            configDir: "/custom/claude",
            cwd: wsReal,
            isWindows: false,
            resolvePosix: (base, rel) => path.resolve(base, rel),
          });
          assert.deepEqual(s181CustomTarget.sources, ["project"]);
          assert.equal(s181CustomTarget.customHomeDir, "/custom/claude");
          const s181NoUserTarget = resolveClaudeModelSettingsTarget({
            homePath: "/custom/claude",
            launchArgs: "--setting-sources project",
            processEnv: {},
            customHome: true,
            configDir: "/custom/claude",
            cwd: wsReal,
            isWindows: false,
            resolvePosix: (base, rel) => path.resolve(base, rel),
          });
          assert.deepEqual(s181NoUserTarget.sources, ["project"]);
          assert.isUndefined(s181NoUserTarget.customHomeDir);
          const s181ProbeOpts = buildClaudeCapabilitiesProbeQueryOptions({
            executablePath: "/opt/bin/claude",
            abortController: s181AbortController,
            environment: {},
            cwd: wsReal,
            managedMcpConfig: false,
            spawnVia: undefined,
            settingSources: ["user"],
          });
          assert.deepEqual(s181ProbeOpts.settingSources, ["user"]);

          // The SDK invokes JS entries via Node; relative native binaries are anchored at cwd.
          if (nativePlatform !== "win32") {
            const s179ScriptDir = path.join(wsReal, "rel-bin");
            yield* fs.makeDirectory(s179ScriptDir, { recursive: true });
            const s179JsScript = path.join(s179ScriptDir, "claude-cli.js");
            yield* fs.writeFileString(s179JsScript, "#!/usr/bin/env -iS node\nconsole.log(1);\n");
            yield* fs.chmod(s179JsScript, 0o755);
            const s167RelBin = path.join(s179ScriptDir, "claude-native");
            // Native ELF header so S213 opaque-shell guard treats it as a real native executable.
            yield* fs.writeFile(
              s167RelBin,
              new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]),
            );
            yield* fs.chmod(s167RelBin, 0o755);

            const capturedOptions: Array<ClaudeSdk.Options> = [];
            const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation((params) => {
              capturedOptions.push(params.options as ClaudeSdk.Options);
              return {
                initializationResult: async () => ({
                  models: [{ value: "claude-sonnet-4-6", displayName: "Sonnet" }],
                  commands: [],
                  account: { apiProvider: "firstParty" },
                }),
                close: () => {},
                interrupt: async () => {},
                setModel: async () => {},
                applyFlagSettings: async () => {},
                setPermissionMode: async () => {},
                streamInput: async () => {},
                [Symbol.asyncIterator]: async function* () {},
              } as unknown as ReturnType<typeof ClaudeSdk.query>;
            });
            try {
              const runnerLayer = ClaudeAdapterV2.layerQueryRunner.pipe(
                Layer.provide(PortScanner.layerTest),
                Layer.provide(
                  Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
                ),
                Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              );
              // Turn runner on `.js` with unsupported shebang:
              const jsTurn = yield* Effect.flatMap(
                ClaudeAdapterV2.ClaudeAgentSdkQueryRunner,
                (runner) =>
                  runner.open({
                    threadId: ThreadId.make("thread-s179-js"),
                    providerSessionId: ProviderSessionId.make("session-s179-js"),
                    executableLookupEnv: { PATH: "/host/bin" },
                    options: {
                      model: "claude-sonnet-4-6",
                      cwd: wsReal,
                      pathToClaudeCodeExecutable: s179JsScript,
                      env: { PATH: "/ws/bin" },
                    } as unknown as ClaudeAdapterV2.ClaudeAgentSdkQueryOptions,
                  }),
              ).pipe(
                Effect.provide(runnerLayer),
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(SpawnExecutableResolution, (cmd) =>
                  cmd === "node" ? "/host/bin/node" : undefined,
                ),
              );
              yield* jsTurn.close;
              assert.equal(capturedOptions.at(-1)?.pathToClaudeCodeExecutable, s179JsScript);

              // Turn runner on relative POSIX binary (`./rel-bin/claude-native`) -> S224 anchors
              // against trusted server cwd, never untrusted workspace cwd:
              const relTurn = yield* Effect.flatMap(
                ClaudeAdapterV2.ClaudeAgentSdkQueryRunner,
                (runner) =>
                  runner.open({
                    threadId: ThreadId.make("thread-s167-rel"),
                    providerSessionId: ProviderSessionId.make("session-s167-rel"),
                    executableLookupEnv: { PATH: "/host/bin" },
                    options: {
                      model: "claude-sonnet-4-6",
                      cwd: wsReal,
                      pathToClaudeCodeExecutable: "./rel-bin/claude-native",
                      env: { PATH: "/ws/bin" },
                    } as unknown as ClaudeAdapterV2.ClaudeAgentSdkQueryOptions,
                  }),
              ).pipe(
                Effect.provide(runnerLayer),
                Effect.provideService(HostProcess.Platform, "linux"),
              );
              yield* relTurn.close;
              assert.equal(
                capturedOptions.at(-1)?.pathToClaudeCodeExecutable,
                `${process.cwd()}/./rel-bin/claude-native`,
              );

              // Actual model probe (`probeClaudeCapabilities`) on `.js` with unsupported shebang
              // AND `--setting-sources user`:
              const probeRes = yield* probeClaudeCapabilities(
                {
                  ...DEFAULT_CLAUDE_SETTINGS,
                  binaryPath: s179JsScript,
                  launchArgs: "--setting-sources user",
                },
                { HOME: wsReal, PATH: "/ws/bin" },
                wsReal,
                "models",
                { HOME: wsReal, PATH: "/host/bin" },
              ).pipe(
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(HostProcess.HomeDirectory, wsReal),
                Effect.provideService(
                  ChildProcessSpawner.ChildProcessSpawner,
                  ChildProcessSpawner.make(() => Effect.die("unused")),
                ),
                Effect.provideService(SpawnExecutableResolution, (cmd) =>
                  cmd === "node" ? "/host/bin/node" : undefined,
                ),
              );
              assert.equal(probeRes.apiProvider, "firstParty");
              assert.equal(capturedOptions.at(-1)?.pathToClaudeCodeExecutable, s179JsScript);
              assert.deepEqual(capturedOptions.at(-1)?.settingSources, ["user"]);

              // S184 + S224: Equal absolute host/workspace PATH (`needsHostPinning === false`) still
              // anchors relative POSIX `./rel-bin/claude-native` against trusted server cwd.
              const s184Turn = yield* Effect.flatMap(
                ClaudeAdapterV2.ClaudeAgentSdkQueryRunner,
                (runner) =>
                  runner.open({
                    threadId: ThreadId.make("thread-s184-equal-path"),
                    providerSessionId: ProviderSessionId.make("session-s184-equal-path"),
                    executableLookupEnv: { PATH: "/host/bin" },
                    options: {
                      model: "claude-sonnet-4-6",
                      cwd: wsReal,
                      pathToClaudeCodeExecutable: "./rel-bin/claude-native",
                      env: { PATH: "/host/bin" },
                    } as unknown as ClaudeAdapterV2.ClaudeAgentSdkQueryOptions,
                  }),
              ).pipe(
                Effect.provide(runnerLayer),
                Effect.provideService(HostProcess.Platform, "linux"),
              );
              yield* s184Turn.close;
              assert.equal(
                capturedOptions.at(-1)?.pathToClaudeCodeExecutable,
                `${process.cwd()}/./rel-bin/claude-native`,
              );
            } finally {
              querySpy.mockRestore();
            }
          }
        }).pipe(Effect.provide(adapterBaseLayer)),
      );
    },
  );

  it.effect(
    "covers R22 auth divergence, decorated variant budgets, textgen setting-sources, settings auth fingerprinting, and probe waiter takeover (S185-S187, S189-S191)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-r22-" });
          const wsReal = yield* fs.realPath(root);

          // S185: Auth-only workspace change (same backend/URL, different ANTHROPIC_API_KEY)
          // triggers workspace probing instead of reusing host account routes.
          let s185Probes = 0;
          const s185Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            {
              probeEnv: {
                ANTHROPIC_BASE_URL: "https://shared-gw.example",
                ANTHROPIC_API_KEY: "sk-host-account",
              },
              probeWorkspaceModels: (_cwd, env) => {
                s185Probes += 1;
                return Effect.succeed({
                  models:
                    env.ANTHROPIC_API_KEY === "sk-ws-account"
                      ? [{ value: "claude-opus-4-6" }]
                      : [{ value: "claude-sonnet-4-6" }],
                  apiProvider: "firstParty",
                });
              },
            },
          );
          yield* s185Routes.record([
            {
              value: "us.anthropic.claude-sonnet-4-6-v1",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
            },
          ]);
          yield* s185Routes.settle;
          const s185Catalog = yield* s185Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            {
              ANTHROPIC_BASE_URL: "https://shared-gw.example",
              ANTHROPIC_API_KEY: "sk-ws-account",
            },
          );
          assert.equal(s185Probes, 1);
          assert.equal(
            s185Catalog.models.find((m) => m.model.slug === "claude-opus-4-6")?.apiModel,
            "claude-opus-4-6",
          );
          assert.isUndefined(
            s185Catalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
          );

          // S186 + S191: Decorated cloud routes AND exact routes preserve reported context-window
          // variants AND align `resolveClaudeCatalogContextWindowTokens` (no 1M budget for bare-only
          // fallback, no bare ID synthesized for `[1m]`-only report).
          const decoratedOnly1m = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
            {
              value: "us.anthropic.claude-sonnet-4-6-v1[1m]",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1[1m]",
            },
          ]);
          const sonnet200kSelection: ModelSelection = {
            ...MODEL_SELECTION,
            options: [{ id: "contextWindow", value: "200k" }],
          };
          const sonnet1mSelection: ModelSelection = {
            ...MODEL_SELECTION,
            options: [{ id: "contextWindow", value: "1m" }],
          };
          assert.equal(
            resolveClaudeCatalogApiModelId(decoratedOnly1m, sonnet200kSelection),
            "us.anthropic.claude-sonnet-4-6-v1[1m]",
          );
          assert.equal(
            resolveClaudeCatalogContextWindowTokens(decoratedOnly1m, sonnet200kSelection),
            1_000_000,
          );
          const decoratedBareOnly = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
            {
              value: "us.anthropic.claude-sonnet-4-6-v1",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
            },
          ]);
          assert.equal(
            resolveClaudeCatalogApiModelId(decoratedBareOnly, sonnet1mSelection),
            "us.anthropic.claude-sonnet-4-6-v1",
          );
          assert.equal(
            resolveClaudeCatalogContextWindowTokens(decoratedBareOnly, sonnet1mSelection),
            200_000,
          );

          // S191 + S232 in ClaudeAdapterV2: `session.getModelContextWindow` uses the routed catalog,
          // and starting a turn with an unavailable explicit `1m` variant fails fast rather than
          // silently downgrading to bare 200K.
          const s191Runner = makeCapturingQueryRunner();
          const s191Adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "/opt/bin/claude" },
            },
            {
              routeModelCatalog: (catalog) => Effect.succeed(decoratedBareOnly ?? catalog),
            },
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s191-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, s191Runner.runner),
            Effect.provideService(HostProcess.Environment, { HOME: wsReal, PATH: "/opt/bin" }),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, wsReal),
          );
          const s191Policy = {
            cwd: wsReal,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
          };
          const s191Session = yield* s191Adapter.openSession({
            threadId: ThreadId.make("thread-s191"),
            providerSessionId: ProviderSessionId.make("session-s191"),
            modelSelection: sonnet200kSelection,
            runtimePolicy: s191Policy,
          });
          const s191Thread = yield* s191Session.ensureThread({
            threadId: ThreadId.make("thread-s191"),
            modelSelection: sonnet200kSelection,
            runtimePolicy: s191Policy,
          });
          const s191Rejected1m = yield* Effect.exit(
            s191Session.startTurn({
              threadId: ThreadId.make("thread-s191"),
              runId: RunId.make("run-s191-1m"),
              runOrdinal: 1,
              attemptId: RunAttemptId.make("attempt-s191-1m"),
              rootNodeId: NodeId.make("node-s191-1m"),
              providerThread: s191Thread,
              providerTurnOrdinal: 1,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make("msg-s191-1m"),
                text: "unsupported 1m",
                attachments: [],
              },
              modelSelection: sonnet1mSelection,
              runtimePolicy: s191Policy,
              appThread: {
                id: ThreadId.make("thread-s191"),
                title: "S191",
                lineage: { relationshipToParent: null, parentThreadId: null },
              } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
            }),
          );
          assert.isTrue(Exit.isFailure(s191Rejected1m));
          if (Exit.isFailure(s191Rejected1m)) {
            assert.include(String(s191Rejected1m.cause), 'does not support context window "1m"');
          }
          yield* s191Session.startTurn({
            threadId: ThreadId.make("thread-s191"),
            runId: RunId.make("run-s191"),
            runOrdinal: 2,
            attemptId: RunAttemptId.make("attempt-s191"),
            rootNodeId: NodeId.make("node-s191"),
            providerThread: s191Thread,
            providerTurnOrdinal: 2,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-s191"),
              text: "budget check",
              attachments: [],
            },
            modelSelection: sonnet200kSelection,
            runtimePolicy: s191Policy,
            appThread: {
              id: ThreadId.make("thread-s191"),
              title: "S191",
              lineage: { relationshipToParent: null, parentThreadId: null },
            } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
          });
          assert.equal(s191Session.getModelContextWindow?.(sonnet200kSelection), 200_000);
          assert.equal(s191Session.getModelContextWindow?.(sonnet1mSelection), 200_000);

          // S189: Settings-derived auth (`apiKeyHelper` and `settings.env.ANTHROPIC_API_KEY`)
          // changes `resolveClaudeModelSettingsKey` without retaining plaintext credentials.
          const s189Home = path.join(wsReal, "s189-home");
          yield* fs.makeDirectory(s189Home, { recursive: true });
          const s189Secret = "sk-super-secret-plaintext-should-never-appear-in-key";
          yield* fs.writeFileString(
            path.join(s189Home, "settings.json"),
            JSON.stringify({
              apiKeyHelper: "/bin/helper-a",
              env: { ANTHROPIC_API_KEY: s189Secret },
            }),
          );
          const s189KeyA = yield* resolveClaudeModelSettingsKey(["project"], wsReal, s189Home);
          assert.isDefined(s189KeyA);
          assert.notEqual(s189KeyA, NO_CLAUDE_MODEL_SETTINGS_KEY);
          assert.isFalse(s189KeyA!.includes(s189Secret));
          assert.isFalse(s189KeyA!.includes("/bin/helper-a"));
          yield* fs.writeFileString(
            path.join(s189Home, "settings.json"),
            JSON.stringify({
              apiKeyHelper: "/bin/helper-b",
              env: { ANTHROPIC_API_KEY: s189Secret },
            }),
          );
          const s189KeyB = yield* resolveClaudeModelSettingsKey(["project"], wsReal, s189Home);
          assert.isDefined(s189KeyB);
          assert.notEqual(s189KeyA, s189KeyB);

          // S190: Interrupting the owner of a shared in-flight workspace probe lets an active
          // waiter take over ownership and succeed instead of receiving `undefined`.
          const ownerStarted = yield* Deferred.make<void>();
          let s190Attempts = 0;
          const s190Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            {
              probeEnv: {},
              probeWorkspaceModels: () => {
                s190Attempts += 1;
                if (s190Attempts === 1) {
                  return Deferred.succeed(ownerStarted, undefined).pipe(
                    Effect.andThen(Effect.never),
                  );
                }
                return Effect.succeed({
                  models: [{ value: "claude-sonnet-4-6" }],
                  apiProvider: "firstParty",
                });
              },
            },
          );
          yield* s190Routes.record([]);
          yield* s190Routes.settle;
          const s190Env = { ANTHROPIC_BASE_URL: "https://takeover-gw.example" };
          const ownerFiber = yield* s190Routes
            .route(BUNDLED_CLAUDE_MODEL_CATALOG, wsReal, undefined, s190Env)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(ownerStarted);
          const waiterFiber = yield* s190Routes
            .route(BUNDLED_CLAUDE_MODEL_CATALOG, wsReal, undefined, s190Env)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(ownerFiber);
          const waiterCatalog = yield* Fiber.join(waiterFiber);
          assert.equal(s190Attempts, 2);
          assert.equal(
            waiterCatalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "claude-sonnet-4-6",
          );

          // S187: Ordinary text generation forwards configured `--setting-sources` to the child;
          // investigations force `--setting-sources ""` and pass `cwd: null`, `settingSourcesOverride: []`,
          // and merged `investigationSettings(userSettings, launchArgSettings)` to routeModelCatalog.
          const s187Home = path.join(wsReal, "s187-home");
          yield* fs.makeDirectory(path.join(s187Home, ".claude"), { recursive: true });
          yield* fs.writeFileString(
            path.join(s187Home, ".claude", "settings.json"),
            JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://user-inv.example" } }),
          );
          const seenTextGenArgs: Array<ReadonlyArray<string>> = [];
          const seenRouteArgs: Array<{
            readonly cwd: string | null;
            readonly launchSettings: unknown;
            readonly settingSourcesOverride: unknown;
          }> = [];
          let s187CallIndex = 0;
          const s187Spawner = ChildProcessSpawner.make((command) =>
            Effect.sync(() => {
              s187CallIndex += 1;
              if (command._tag === "StandardCommand") {
                seenTextGenArgs.push(command.args.map(String));
              }
              const payload =
                s187CallIndex === 1
                  ? { structured_output: { title: "Fix direnv wiring" } }
                  : { structured_output: { stops: [] } };
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(187),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(0),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.encodeText(Stream.make(JSON.stringify(payload))),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              });
            }),
          );
          const s187TextGen = yield* makeClaudeTextGeneration(
            {
              ...DEFAULT_CLAUDE_SETTINGS,
              binaryPath: "/opt/bin/claude",
              launchArgs: "--setting-sources user",
            },
            { HOME: s187Home, PATH: "/opt/bin" },
            Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
            (catalog, cwd, launchSettings, _env, settingSourcesOverride) => {
              seenRouteArgs.push({ cwd, launchSettings, settingSourcesOverride });
              return Effect.succeed(catalog);
            },
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s187-cfg-" })),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, s187Spawner),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, s187Home),
          );
          yield* s187TextGen.generateThreadTitle({
            cwd: wsReal,
            message: "ordinary title",
            modelSelection: MODEL_SELECTION,
          });
          const ordinaryIdx = seenTextGenArgs[0]!.indexOf("--setting-sources");
          assert.isAtLeast(ordinaryIdx, 0);
          assert.equal(seenTextGenArgs[0]![ordinaryIdx + 1], "user");
          assert.isUndefined(seenRouteArgs[0]!.settingSourcesOverride);

          yield* s187TextGen.generateReviewGuide({
            cwd: wsReal,
            projectCwd: wsReal,
            number: 12,
            title: "Review change",
            description: "",
            baseBranch: "main",
            baseCommit: "base",
            settledReview: "",
            modelSelection: MODEL_SELECTION,
          });
          const invIdx = seenTextGenArgs[1]!.indexOf("--setting-sources");
          assert.isAtLeast(invIdx, 0);
          assert.equal(seenTextGenArgs[1]![invIdx + 1], "");
          assert.equal(seenRouteArgs[1]!.cwd, wsReal);
          assert.deepEqual(seenRouteArgs[1]!.settingSourcesOverride, []);
          assert.deepEqual(
            (seenRouteArgs[1]!.launchSettings as { env?: Record<string, string> } | undefined)?.env,
            { ANTHROPIC_BASE_URL: "https://user-inv.example" },
          );

          // S193: `readClaudeSettingsEnv` respects `--setting-sources` so an excluded local
          // settings file cannot disable gateway discovery or override endpoint discovery.
          const s193Repo = path.join(wsReal, "s193-repo");
          yield* fs.makeDirectory(path.join(s193Repo, ".claude"), { recursive: true });
          yield* fs.writeFileString(
            path.join(s187Home, ".claude", "settings.json"),
            JSON.stringify({
              env: {
                ANTHROPIC_BASE_URL: "https://user-gw.example",
                CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
              },
            }),
          );
          yield* fs.writeFileString(
            path.join(s193Repo, ".claude", "settings.local.json"),
            JSON.stringify({
              env: {
                CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "0",
              },
            }),
          );
          const s193UserOnlyEnv = yield* readClaudeSettingsEnv(
            { homePath: "" },
            s193Repo,
            { HOME: s187Home },
            true,
            undefined,
            ["user"],
          ).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, s187Home),
          );
          assert.equal(s193UserOnlyEnv.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY, "1");
          assert.equal(s193UserOnlyEnv.ANTHROPIC_BASE_URL, "https://user-gw.example");
        }).pipe(Effect.provide(adapterBaseLayer)),
      ),
  );

  it.effect(
    "covers R23 investigation launchSettings probing, Foundry/AWS auth hashing, explicit homePath host baseline, mixed decorated+exact variants, cwd-bound context window, status setting-sources, and undefined-cwd gateway grace (S197-S202, S204)",
    () => {
      const s197AbortController = new AbortController();
      return Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-r23-" });
          const ws = path.join(root, "ws-r23");
          const otherWs = path.join(root, "ws-r23-other");
          const userHome = path.join(root, "user-home");
          yield* fs.makeDirectory(path.join(ws, ".claude"), { recursive: true });
          yield* fs.makeDirectory(otherWs, { recursive: true });
          yield* fs.makeDirectory(path.join(userHome, ".claude"), { recursive: true });
          const wsReal = yield* fs.realPath(ws);
          const otherWsReal = yield* fs.realPath(otherWs);

          // S197: Review guides with auth/routing fields (e.g. `apiKeyHelper`) in copied user
          // settings probe with `cwd: null`, `settingSourcesOverride: []`, and the exact sanitized
          // investigation settings (never re-enabling project settings) instead of rejecting bundled
          // models unconditionally.
          yield* fs.writeFileString(
            path.join(userHome, ".claude", "settings.json"),
            JSON.stringify({
              apiKeyHelper: "/opt/bin/user-helper",
              permissions: { allow: ["Bash(*)"], deny: ["Read(.env)"] },
            }),
          );
          yield* fs.writeFileString(
            path.join(wsReal, ".claude", "settings.json"),
            JSON.stringify({
              env: { ANTHROPIC_BASE_URL: "https://poison-project.example" },
            }),
          );
          const s197ProbeCalls: Array<{
            readonly cwd: string | null;
            readonly settingSourcesOverride: ReadonlyArray<string> | undefined;
            readonly launchSettingsOverride: unknown;
          }> = [];
          const s197Routes = yield* makeClaudeCodeModelRoutes(
            (cwd, settingSourcesOverride) =>
              resolveClaudeModelSettingsKey(
                settingSourcesOverride ?? ["user", "project", "local"],
                cwd,
                path.join(userHome, ".claude"),
                false,
              ).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
              ),
            wsReal,
            {
              probeEnv: { HOME: userHome, PATH: "/opt/bin" },
              probeWorkspaceModels: (cwd, _env, settingSourcesOverride, launchSettingsOverride) => {
                s197ProbeCalls.push({ cwd, settingSourcesOverride, launchSettingsOverride });
                return Effect.succeed({
                  models: [{ value: "claude-sonnet-4-6" }],
                  apiProvider: "firstParty",
                });
              },
            },
          );
          yield* s197Routes.record([]);
          yield* s197Routes.settle;
          const s197Spawner = ChildProcessSpawner.make(() =>
            Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(197),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(0),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.encodeText(
                  Stream.make(JSON.stringify({ structured_output: { stops: [] } })),
                ),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
          );
          const s197TextGen = yield* makeClaudeTextGeneration(
            { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "/opt/bin/claude" },
            { HOME: userHome, PATH: "/opt/bin" },
            Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
            s197Routes.route,
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s197-cfg-" })),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, s197Spawner),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
          );
          const s197Guide = yield* s197TextGen.generateReviewGuide({
            cwd: wsReal,
            projectCwd: wsReal,
            number: 197,
            title: "Verify investigation routing",
            description: "",
            baseBranch: "main",
            baseCommit: "base",
            settledReview: "",
            modelSelection: MODEL_SELECTION,
          });
          assert.deepEqual(s197Guide.stops, []);
          assert.equal(s197ProbeCalls.length, 1);
          assert.equal(s197ProbeCalls[0]!.cwd, wsReal);
          assert.deepEqual(s197ProbeCalls[0]!.settingSourcesOverride, []);
          assert.deepEqual(s197ProbeCalls[0]!.launchSettingsOverride, {
            apiKeyHelper: "/opt/bin/user-helper",
            permissions: { deny: ["Read(.env)"] },
          });
          // `buildClaudeCapabilitiesProbeQueryOptions` merges `extraSettings` while keeping hooks off:
          const s197ProbeOptions = buildClaudeCapabilitiesProbeQueryOptions({
            executablePath: "/opt/bin/claude",
            abortController: s197AbortController,
            environment: {},
            cwd: undefined,
            managedMcpConfig: false,
            spawnVia: undefined,
            settingSources: [],
            extraSettings: { apiKeyHelper: "/opt/bin/user-helper", disableAllHooks: false },
          });
          assert.deepEqual(s197ProbeOptions.settingSources, []);
          assert.deepEqual(s197ProbeOptions.settings, {
            apiKeyHelper: "/opt/bin/user-helper",
            disableAllHooks: true,
          });

          // S198: `ANTHROPIC_FOUNDRY_AUTH_TOKEN` and `ANTHROPIC_AWS_API_KEY` are hashed in both
          // process and settings environments so rotating either invalidates cached routes and
          // never reuses host account routes or leaks plaintext secrets.
          let s198Probes = 0;
          const s198Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            {
              probeEnv: {
                ANTHROPIC_FOUNDRY_AUTH_TOKEN: "foundry-host-token",
                ANTHROPIC_AWS_API_KEY: "aws-host-key",
              },
              probeWorkspaceModels: (_cwd, env) => {
                s198Probes += 1;
                if (env.ANTHROPIC_FOUNDRY_AUTH_TOKEN === "foundry-ws-token") {
                  return Effect.succeed({ models: [{ value: "claude-sonnet-4-6" }] });
                }
                return Effect.succeed({ models: [{ value: "claude-opus-4-6" }] });
              },
            },
          );
          yield* s198Routes.record([
            {
              value: "us.anthropic.claude-sonnet-4-6-v1",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
            },
          ]);
          yield* s198Routes.settle;
          const foundryCatalog = yield* s198Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            {
              ANTHROPIC_FOUNDRY_AUTH_TOKEN: "foundry-ws-token",
              ANTHROPIC_AWS_API_KEY: "aws-host-key",
            },
          );
          assert.equal(s198Probes, 1);
          assert.equal(
            foundryCatalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "claude-sonnet-4-6",
          );
          const awsCatalog = yield* s198Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            {
              ANTHROPIC_FOUNDRY_AUTH_TOKEN: "foundry-host-token",
              ANTHROPIC_AWS_API_KEY: "aws-ws-key",
            },
          );
          assert.equal(s198Probes, 2);
          assert.equal(
            awsCatalog.models.find((m) => m.model.slug === "claude-opus-4-6")?.apiModel,
            "claude-opus-4-6",
          );
          const s198Home = path.join(wsReal, "s198-home");
          yield* fs.makeDirectory(s198Home, { recursive: true });
          const s198SecretA = "secret-foundry-token-alpha";
          const s198SecretB = "secret-aws-api-key-beta";
          yield* fs.writeFileString(
            path.join(s198Home, "settings.json"),
            JSON.stringify({ env: { ANTHROPIC_FOUNDRY_AUTH_TOKEN: s198SecretA } }),
          );
          const s198KeyA = yield* resolveClaudeModelSettingsKey(["project"], wsReal, s198Home);
          assert.isDefined(s198KeyA);
          assert.notEqual(s198KeyA, NO_CLAUDE_MODEL_SETTINGS_KEY);
          assert.isFalse(s198KeyA!.includes(s198SecretA));
          yield* fs.writeFileString(
            path.join(s198Home, "settings.json"),
            JSON.stringify({ env: { ANTHROPIC_AWS_API_KEY: s198SecretB } }),
          );
          const s198KeyB = yield* resolveClaudeModelSettingsKey(["project"], wsReal, s198Home);
          assert.isDefined(s198KeyB);
          assert.notEqual(s198KeyB, NO_CLAUDE_MODEL_SETTINGS_KEY);
          assert.notEqual(s198KeyA, s198KeyB);
          assert.isFalse(s198KeyB!.includes(s198SecretB));

          // S199: Explicit `homePath` adds `CLAUDE_CONFIG_DIR` via `makeClaudeEnvironment` to the
          // host probe's baseline env, so unchanged turns reuse host routes without a workspace probe.
          const s199CustomHome = path.join(root, "s199-custom-home");
          const s199HostProbeEnv = yield* makeClaudeEnvironment(
            { homePath: s199CustomHome },
            { HOME: userHome, PATH: "/opt/bin" },
          ).pipe(Effect.provideService(HostProcess.HomeDirectory, userHome));
          assert.equal(s199HostProbeEnv.CLAUDE_CONFIG_DIR, s199CustomHome);
          let s199Probes = 0;
          const s199Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            {
              probeEnv: s199HostProbeEnv,
              probeWorkspaceModels: () => {
                s199Probes += 1;
                return Effect.undefined;
              },
            },
          );
          yield* s199Routes.record([]);
          yield* s199Routes.settle;
          const s199Catalog = yield* s199Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { ...s199HostProbeEnv },
          );
          assert.equal(s199Probes, 0);
          assert.isUndefined(s199Catalog.unroutedBackendReason);

          // S200: A workspace probe reporting both a bare decorated alias (`sonnet` ->
          // `us.anthropic.claude-sonnet-4-6-v1`) and an exact `[1m]` slug (`claude-sonnet-4-6[1m]`)
          // routes `200k` -> `sonnet` (200K) and `1m` -> `claude-sonnet-4-6[1m]` (1M) without
          // synthesizing `sonnet[1m]` or dropping `[1m]`.
          const s200Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            {
              probeEnv: {},
              probeWorkspaceModels: () =>
                Effect.succeed({
                  models: [
                    { value: "sonnet", resolvedModel: "us.anthropic.claude-sonnet-4-6-v1" },
                    { value: "claude-sonnet-4-6[1m]" },
                  ],
                }),
            },
          );
          yield* s200Routes.record([]);
          yield* s200Routes.settle;
          const s200Catalog = yield* s200Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { ANTHROPIC_BASE_URL: "https://mixed-variants.example" },
          );
          const sonnet200kSelection: ModelSelection = {
            instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
            model: "claude-sonnet-4-6",
            options: [{ id: "contextWindow", value: "200k" }],
          };
          const sonnet1mSelection: ModelSelection = {
            instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
            model: "claude-sonnet-4-6",
            options: [{ id: "contextWindow", value: "1m" }],
          };
          assert.equal(resolveClaudeCatalogApiModelId(s200Catalog, sonnet200kSelection), "sonnet");
          assert.equal(
            resolveClaudeCatalogContextWindowTokens(s200Catalog, sonnet200kSelection),
            200_000,
          );
          assert.equal(
            resolveClaudeCatalogApiModelId(s200Catalog, sonnet1mSelection),
            "claude-sonnet-4-6[1m]",
          );
          assert.equal(
            resolveClaudeCatalogContextWindowTokens(s200Catalog, sonnet1mSelection),
            1_000_000,
          );

          // S201: `session.getModelContextWindow(selection, cwd)` binds the active routed catalog
          // to its cwd and declines to budget against unrouted or stale-cwd catalogs.
          const s201BareOnly = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
            {
              value: "us.anthropic.claude-sonnet-4-6-v1",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
            },
          ]);
          const s201Runner = makeCapturingQueryRunner();
          const s201Adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "/opt/bin/claude" },
            },
            {
              routeModelCatalog: (catalog) => Effect.succeed(s201BareOnly ?? catalog),
            },
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s201-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, s201Runner.runner),
            Effect.provideService(HostProcess.Environment, { HOME: userHome, PATH: "/opt/bin" }),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
          );
          const s201Policy = {
            cwd: wsReal,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
          };
          const s201Session = yield* s201Adapter.openSession({
            threadId: ThreadId.make("thread-s201"),
            providerSessionId: ProviderSessionId.make("session-s201"),
            modelSelection: sonnet200kSelection,
            runtimePolicy: s201Policy,
          });
          // Before any turn routes a catalog, cwd-scoped lookup declines the unrouted base catalog:
          assert.isUndefined(s201Session.getModelContextWindow?.(sonnet200kSelection, wsReal));
          const s201Thread = yield* s201Session.ensureThread({
            threadId: ThreadId.make("thread-s201"),
            modelSelection: sonnet200kSelection,
            runtimePolicy: s201Policy,
          });
          yield* s201Session.startTurn({
            threadId: ThreadId.make("thread-s201"),
            runId: RunId.make("run-s201"),
            runOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-s201"),
            rootNodeId: NodeId.make("node-s201"),
            providerThread: s201Thread,
            providerTurnOrdinal: 1,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-s201"),
              text: "cwd-bound context window",
              attachments: [],
            },
            modelSelection: sonnet200kSelection,
            runtimePolicy: s201Policy,
            appThread: {
              id: ThreadId.make("thread-s201"),
              title: "S201",
              lineage: { relationshipToParent: null, parentThreadId: null },
            } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
          });
          assert.equal(s201Session.getModelContextWindow?.(sonnet200kSelection, wsReal), 200_000);
          assert.equal(s201Session.getModelContextWindow?.(sonnet200kSelection), 200_000);
          assert.isUndefined(s201Session.getModelContextWindow?.(sonnet200kSelection, otherWsReal));

          // S202: `checkClaudeProviderStatus` honors `--setting-sources` and project settings when
          // detecting custom `ANTHROPIC_BASE_URL` endpoints.
          const s202UserHome = path.join(root, "s202-user-home");
          const s202ProjExcluded = path.join(root, "s202-proj-no-url");
          const s202ProjIncluded = path.join(root, "s202-proj-with-url");
          yield* fs.makeDirectory(path.join(s202UserHome, ".claude"), { recursive: true });
          yield* fs.makeDirectory(s202ProjExcluded, { recursive: true });
          yield* fs.makeDirectory(path.join(s202ProjIncluded, ".claude"), { recursive: true });
          yield* fs.writeFileString(
            path.join(s202UserHome, ".claude", "settings.json"),
            JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://excluded-user-gw.example" } }),
          );
          yield* fs.writeFileString(
            path.join(s202ProjIncluded, ".claude", "settings.json"),
            JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://project-gw.example" } }),
          );
          const s202VersionSpawner = ChildProcessSpawner.make(() =>
            Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(202),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(0),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.encodeText(Stream.make("2.1.100 (Claude Code)\n")),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
          );
          const unauthenticatedCapabilities = () =>
            Effect.succeed({
              email: undefined,
              subscriptionType: undefined,
              tokenSource: "none",
              apiKeySource: "none",
              apiProvider: undefined,
              slashCommands: [],
            });
          const s202ExcludedStatus = yield* checkClaudeProviderStatus(
            {
              ...DEFAULT_CLAUDE_SETTINGS,
              binaryPath: "/opt/bin/claude",
              launchArgs: "--setting-sources project",
            },
            unauthenticatedCapabilities,
            { HOME: s202UserHome, PATH: "/opt/bin" },
            s202ProjExcluded,
          ).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, s202VersionSpawner),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, s202UserHome),
          );
          assert.equal(s202ExcludedStatus.auth.status, "unauthenticated");
          const s202IncludedStatus = yield* checkClaudeProviderStatus(
            {
              ...DEFAULT_CLAUDE_SETTINGS,
              binaryPath: "/opt/bin/claude",
              launchArgs: "--setting-sources project",
            },
            unauthenticatedCapabilities,
            { HOME: s202UserHome, PATH: "/opt/bin" },
            s202ProjIncluded,
          ).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, s202VersionSpawner),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, s202UserHome),
          );
          assert.equal(s202IncludedStatus.auth.status, "authenticated");
          assert.equal(s202IncludedStatus.auth.type, "customEndpoint");
          assert.equal(s202IncludedStatus.auth.endpoint, "https://project-gw.example");

          // S204 + S197: `probeClaudeCapabilities` with `cwd: undefined` preserves `options.cwd === undefined`
          // (child inherits server cwd), forwards `extraSettings` into `options.settings` with
          // `disableAllHooks: true`, and honors `extraSettings.env` for gateway discovery grace.
          const s204SeenOptions: Array<ClaudeSdk.Options | undefined> = [];
          const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation((params) => {
            s204SeenOptions.push(params.options);
            return {
              initializationResult: async () => ({
                commands: [],
                models: [{ value: "claude-sonnet-4-6", displayName: "Sonnet", description: "" }],
                account: { apiProvider: "firstParty" },
              }),
            } as unknown as ClaudeSdk.Query;
          });
          try {
            const s204Result = yield* probeClaudeCapabilities(
              { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "/opt/bin/claude" },
              { HOME: userHome, PATH: "/opt/bin" },
              undefined,
              "models",
              undefined,
              [],
              {
                apiKeyHelper: "/opt/bin/user-helper",
                env: {
                  ANTHROPIC_BASE_URL: "https://inv-gw.example",
                  CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
                  CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS: "10",
                },
              },
            ).pipe(
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(HostProcess.HomeDirectory, userHome),
              Effect.provideService(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() => Effect.die("unused")),
              ),
            );
            assert.equal(s204Result.gatewayDiscoveryActive, true);
            assert.equal(s204SeenOptions.length, 1);
            assert.isUndefined(s204SeenOptions[0]?.cwd);
            assert.deepEqual(s204SeenOptions[0]?.settingSources, []);
            assert.deepEqual(s204SeenOptions[0]?.settings, {
              apiKeyHelper: "/opt/bin/user-helper",
              env: {
                ANTHROPIC_BASE_URL: "https://inv-gw.example",
                CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
                CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS: "10",
              },
              disableAllHooks: true,
            });
          } finally {
            querySpy.mockRestore();
          }

          // S205: Claude text generation host-pins bare `claude` against unwound host PATH
          // (anchoring relative PATH hits to server cwd) and fails closed if missing.
          const s205SpawnedCommands: Array<{
            readonly command: string;
            readonly cwd: string | undefined;
          }> = [];
          const s205Spawner = ChildProcessSpawner.make((command) =>
            Effect.sync(() => {
              if (command._tag === "StandardCommand") {
                s205SpawnedCommands.push({
                  command: command.command,
                  cwd: command.options.cwd,
                });
              }
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(205),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(0),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.encodeText(
                  Stream.make(
                    JSON.stringify({ structured_output: { title: "Host pinned title" } }),
                  ),
                ),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              });
            }),
          );
          const s205TextGen = yield* makeClaudeTextGeneration(
            { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "" },
            { HOME: userHome, PATH: "./host-bin" },
            Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
            (catalog) => Effect.succeed(catalog),
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s205-cfg-" })),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, s205Spawner),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
            Effect.provideService(SpawnExecutableResolution, (cmd) =>
              cmd === "claude" ? "./host-bin/claude" : undefined,
            ),
          );
          yield* s205TextGen.generateThreadTitle({
            cwd: wsReal,
            message: "pin bare claude",
            modelSelection: MODEL_SELECTION,
          });
          assert.equal(s205SpawnedCommands.length, 1);
          assert.equal(s205SpawnedCommands[0]!.command, `${process.cwd()}/./host-bin/claude`);
          const s205MissingTextGen = yield* makeClaudeTextGeneration(
            { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "" },
            { HOME: userHome, PATH: "./host-bin" },
            Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
            (catalog) => Effect.succeed(catalog),
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s205-miss-cfg-" })),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, s205Spawner),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
            Effect.provideService(SpawnExecutableResolution, () => undefined),
          );
          const s205MissingExit = yield* Effect.exit(
            s205MissingTextGen.generateThreadTitle({
              cwd: wsReal,
              message: "missing host claude",
              modelSelection: MODEL_SELECTION,
            }),
          );
          assert.isTrue(Exit.isFailure(s205MissingExit));

          // S208: When an auth helper (`apiKeyHelper`) is active, changing an arbitrary
          // helper-consumed workspace env var (`CORP_PROFILE`) invalidates both host route reuse
          // and workspace cache reuse without retaining plaintext values.
          const s208HelperHome = path.join(root, "s208-helper-home");
          yield* fs.makeDirectory(s208HelperHome, { recursive: true });
          yield* fs.writeFileString(
            path.join(s208HelperHome, "settings.json"),
            JSON.stringify({ apiKeyHelper: "/opt/bin/corp-helper" }),
          );
          let s208Probes = 0;
          const s208Routes = yield* makeClaudeCodeModelRoutes(
            (cwd, sources) =>
              resolveClaudeModelSettingsKey(
                sources ?? ["user", "project", "local"],
                cwd,
                s208HelperHome,
                false,
              ).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
              ),
            wsReal,
            {
              probeEnv: { HOME: userHome, CORP_PROFILE: "host-profile" },
              probeWorkspaceModels: (_cwd, env) => {
                s208Probes += 1;
                return Effect.succeed({
                  models: [
                    {
                      value:
                        env.CORP_PROFILE === "acct-a" ? "claude-sonnet-4-6" : "claude-opus-4-6",
                    },
                  ],
                });
              },
            },
          );
          yield* s208Routes.record([
            {
              value: "us.anthropic.claude-sonnet-4-6-v1",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
            },
          ]);
          yield* s208Routes.settle;
          const s208Unchanged = yield* s208Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { HOME: userHome, CORP_PROFILE: "host-profile" },
          );
          assert.equal(s208Probes, 0);
          assert.equal(
            s208Unchanged.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "us.anthropic.claude-sonnet-4-6-v1",
          );
          const s208AcctA = yield* s208Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { HOME: userHome, CORP_PROFILE: "acct-a" },
          );
          assert.equal(s208Probes, 1);
          assert.equal(
            s208AcctA.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "claude-sonnet-4-6",
          );
          const s208AcctB = yield* s208Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { HOME: userHome, CORP_PROFILE: "acct-b" },
          );
          assert.equal(s208Probes, 2);
          assert.equal(
            s208AcctB.models.find((m) => m.model.slug === "claude-opus-4-6")?.apiModel,
            "claude-opus-4-6",
          );

          // S209: A failed replacement turn (e.g. missing `--append-system-prompt-file`) leaves
          // the previous child running and must NOT overwrite `activeRoutedCatalog`.
          const s209PromptPath = path.join(wsReal, "prompt.md");
          yield* fs.writeFileString(s209PromptPath, "valid prompt for wsReal");
          const s209Runner = makeCapturingQueryRunner();
          const s209Adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: {
                ...DEFAULT_CLAUDE_SETTINGS,
                binaryPath: "/opt/bin/claude",
                launchArgs: "--append-system-prompt-file prompt.md",
              },
            },
            {
              routeModelCatalog: (catalog, cwd) =>
                Effect.succeed(cwd === wsReal ? (s201BareOnly ?? catalog) : catalog),
            },
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s209-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, s209Runner.runner),
            Effect.provideService(HostProcess.Environment, { HOME: userHome, PATH: "/opt/bin" }),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
          );
          const s209PolicyA = {
            cwd: wsReal,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
          };
          const s209Session = yield* s209Adapter.openSession({
            threadId: ThreadId.make("thread-s209"),
            providerSessionId: ProviderSessionId.make("session-s209"),
            modelSelection: sonnet200kSelection,
            runtimePolicy: s209PolicyA,
          });
          const s209Thread = yield* s209Session.ensureThread({
            threadId: ThreadId.make("thread-s209"),
            modelSelection: sonnet200kSelection,
            runtimePolicy: s209PolicyA,
          });
          yield* s209Session.startTurn({
            threadId: ThreadId.make("thread-s209"),
            runId: RunId.make("run-s209-1"),
            runOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-s209-1"),
            rootNodeId: NodeId.make("node-s209-1"),
            providerThread: s209Thread,
            providerTurnOrdinal: 1,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-s209-1"),
              text: "first turn",
              attachments: [],
            },
            modelSelection: sonnet200kSelection,
            runtimePolicy: s209PolicyA,
            appThread: {
              id: ThreadId.make("thread-s209"),
              title: "S209",
              lineage: { relationshipToParent: null, parentThreadId: null },
            } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
          });
          assert.equal(s209Session.getModelContextWindow?.(sonnet200kSelection, wsReal), 200_000);
          // Attempt replacement in `otherWsReal` where `prompt.md` is missing:
          const s209PolicyB = {
            cwd: otherWsReal,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
          };
          const s209FailedReplacement = yield* Effect.exit(
            s209Session.startTurn({
              threadId: ThreadId.make("thread-s209"),
              runId: RunId.make("run-s209-2"),
              runOrdinal: 2,
              attemptId: RunAttemptId.make("attempt-s209-2"),
              rootNodeId: NodeId.make("node-s209-2"),
              providerThread: s209Thread,
              providerTurnOrdinal: 2,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make("msg-s209-2"),
                text: "failed replacement",
                attachments: [],
              },
              modelSelection: sonnet200kSelection,
              runtimePolicy: s209PolicyB,
              appThread: {
                id: ThreadId.make("thread-s209"),
                title: "S209",
                lineage: { relationshipToParent: null, parentThreadId: null },
              } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
            }),
          );
          assert.isTrue(Exit.isFailure(s209FailedReplacement));
          assert.equal(s209Session.getModelContextWindow?.(sonnet200kSelection, wsReal), 200_000);
          assert.isUndefined(s209Session.getModelContextWindow?.(sonnet200kSelection, otherWsReal));

          // S210: `checkClaudeProviderStatus` classifies a gateway configured solely via
          // `--settings <file>`, and `makeClaudeCodeModelRoutes.record(models, hostLaunchSettings)`
          // reuses host routes when turn launchSettings match the host probe's `--settings`.
          const s210GatewaySettingsFile = path.join(root, "s210-gateway.json");
          yield* fs.writeFileString(
            s210GatewaySettingsFile,
            JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://launch-arg-gw.example" } }),
          );
          const s210Status = yield* checkClaudeProviderStatus(
            {
              ...DEFAULT_CLAUDE_SETTINGS,
              binaryPath: "/opt/bin/claude",
              launchArgs: `--settings "${s210GatewaySettingsFile}"`,
            },
            unauthenticatedCapabilities,
            { HOME: s202ProjExcluded, PATH: "/opt/bin" },
            s202ProjExcluded,
          ).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, s202VersionSpawner),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, s202ProjExcluded),
          );
          assert.equal(s210Status.auth.status, "authenticated");
          assert.equal(s210Status.auth.type, "customEndpoint");
          assert.equal(s210Status.auth.endpoint, "https://launch-arg-gw.example");
          let s210Probes = 0;
          const s210HostLaunchSettings = {
            env: { ANTHROPIC_BASE_URL: "https://launch-arg-gw.example" },
          };
          const s210Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            {
              probeEnv: { HOME: userHome, PATH: "/opt/bin" },
              probeWorkspaceModels: () => {
                s210Probes += 1;
                return Effect.succeed({ models: [{ value: "claude-opus-4-6" }] });
              },
            },
          );
          yield* s210Routes.record(
            [
              {
                value: "us.anthropic.claude-sonnet-4-6-v1",
                resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
              },
            ],
            s210HostLaunchSettings,
          );
          yield* s210Routes.settle;
          // Identical `--settings` reuses host probe routes with 0 extra workspace probes:
          const s210SameLaunch = yield* s210Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            s210HostLaunchSettings,
            { HOME: userHome, PATH: "/opt/bin" },
          );
          assert.equal(s210Probes, 0);
          assert.equal(
            s210SameLaunch.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "us.anthropic.claude-sonnet-4-6-v1",
          );
          // Divergent `--settings` triggers workspace probe:
          const s210ChangedLaunch = yield* s210Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            { env: { ANTHROPIC_BASE_URL: "https://other-gw.example" } },
            { HOME: userHome, PATH: "/opt/bin" },
          );
          assert.equal(s210Probes, 1);
          assert.equal(
            s210ChangedLaunch.models.find((m) => m.model.slug === "claude-opus-4-6")?.apiModel,
            "claude-opus-4-6",
          );
        }).pipe(Effect.provide(adapterBaseLayer)),
      );
    },
  );

  it.effect(
    "covers R25 Windows textgen pinning, helper settings env digest, profileRoot isolation, review-guide anchoring/hooks, snapshot pinning, settings validation, gateway grace TTL, close catalog clear, forkThread CLAUDE_CONFIG_DIR, live settings precedence, Windows probe guards, and context-window option pruning (S212, S214-S218, S220-S227, S229, S232)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-r25-" });
          const wsReal = yield* fs.realPath(root);
          const userHome = path.join(wsReal, "user-home");
          yield* fs.makeDirectory(path.join(userHome, ".claude"), { recursive: true });

          // S212: `makeClaudeTextGeneration` fails closed on unrecognized Windows `.cmd` wrappers
          // when workspace env diverges from host env.
          const s212Dir = path.join(wsReal, "s212-win");
          yield* fs.makeDirectory(s212Dir, { recursive: true });
          const s212CustomCmd = path.join(s212Dir, "claude.cmd");
          yield* fs.writeFileString(s212CustomCmd, "@echo off\r\ncall something-else.exe %*\r\n");
          let s212Spawned = 0;
          const s212Spawner = ChildProcessSpawner.make(() => {
            s212Spawned += 1;
            return Effect.die("must not spawn unrecognized Windows .cmd");
          });
          const s212TextGen = yield* makeClaudeTextGeneration(
            { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: s212CustomCmd },
            { HOME: userHome, USERPROFILE: userHome, PATH: "C:\\HostTools" },
            Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s212-cfg-" })),
            Effect.provideService(WorkspaceEnvironmentService, {
              resolve: (request) =>
                Effect.succeed({
                  status: "ready",
                  cwd: request.cwd,
                  baselineGeneration: request.baselineGeneration,
                  rcPath: path.join(request.cwd, ".envrc"),
                  generation: "gen-s212",
                  resolvedAtMs: 0,
                  source: "approved-local",
                  delta: { PATH: "C:\\WorkspaceTools" },
                } satisfies WorkspaceEnvironmentResolution),
              ...unusedWorkspaceControl,
              resolveWithVerifiedBorrow: () => Effect.die("unused"),
              invalidate: () => Effect.void,
            }),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, s212Spawner),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
          );
          const s212Exit = yield* Effect.exit(
            s212TextGen.generateBranchName({
              cwd: wsReal,
              message: "test",
              modelSelection: MODEL_SELECTION,
            }),
          );
          assert.isTrue(Exit.isFailure(s212Exit));
          assert.equal(s212Spawned, 0);

          // S214: With `apiKeyHelper` active, a non-routing env var inside `.claude/settings.json`
          // or `--settings` invalidates host reuse, changes cache key, and forwards `launchSettings`.
          // Without `apiKeyHelper`, changing a non-routing env var in `.claude/settings.json` still
          // reuses host routes.
          const s214HelperHome = path.join(wsReal, "s214-helper-home");
          yield* fs.makeDirectory(s214HelperHome, { recursive: true });
          yield* fs.writeFileString(
            path.join(s214HelperHome, "settings.json"),
            JSON.stringify({ apiKeyHelper: "/opt/bin/helper" }),
          );
          const s214WsA = path.join(wsReal, "s214-ws-a");
          const s214WsB = path.join(wsReal, "s214-ws-b");
          yield* fs.makeDirectory(path.join(s214WsA, ".claude"), { recursive: true });
          yield* fs.makeDirectory(path.join(s214WsB, ".claude"), { recursive: true });
          yield* fs.writeFileString(
            path.join(s214WsA, ".claude", "settings.json"),
            JSON.stringify({ env: { VAULT_ROLE: "role-a" } }),
          );
          yield* fs.writeFileString(
            path.join(s214WsB, ".claude", "settings.json"),
            JSON.stringify({ env: { VAULT_ROLE: "role-b" } }),
          );
          const s214ProbeLaunchSettings: Array<Record<string, unknown> | undefined> = [];
          const s214HelperRoutes = yield* makeClaudeCodeModelRoutes(
            (cwd) =>
              resolveClaudeModelSettingsKey(
                ["user", "project", "local"],
                cwd,
                s214HelperHome,
                false,
              ).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
              ),
            wsReal,
            {
              probeEnv: { HOME: userHome, PATH: "/opt/bin" },
              probeWorkspaceModels: (_cwd, _env, _sources, launchSettingsOverride) => {
                s214ProbeLaunchSettings.push(launchSettingsOverride);
                return Effect.succeed({
                  models: [{ value: "claude-opus-4-6" }],
                });
              },
            },
          );
          yield* s214HelperRoutes.record([
            {
              value: "us.anthropic.claude-sonnet-4-6-v1",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
            },
          ]);
          yield* s214HelperRoutes.settle;
          const s214RoutedA = yield* s214HelperRoutes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            s214WsA,
            undefined,
            { HOME: userHome, PATH: "/opt/bin" },
          );
          const s214RoutedB = yield* s214HelperRoutes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            s214WsB,
            undefined,
            { HOME: userHome, PATH: "/opt/bin" },
          );
          const s214RoutedLaunch = yield* s214HelperRoutes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            { env: { VAULT_TOKEN_ROLE: "launch-role" } },
            { HOME: userHome, PATH: "/opt/bin" },
          );
          assert.equal(s214ProbeLaunchSettings.length, 3);
          assert.deepEqual(s214ProbeLaunchSettings[2], {
            env: { VAULT_TOKEN_ROLE: "launch-role" },
          });
          assert.equal(
            s214RoutedA.models.find((m) => m.model.slug === "claude-opus-4-6")?.apiModel,
            "claude-opus-4-6",
          );
          assert.equal(
            s214RoutedB.models.find((m) => m.model.slug === "claude-opus-4-6")?.apiModel,
            "claude-opus-4-6",
          );
          assert.equal(
            s214RoutedLaunch.models.find((m) => m.model.slug === "claude-opus-4-6")?.apiModel,
            "claude-opus-4-6",
          );
          // Without `apiKeyHelper`, non-routing `settings.env` reuses host routes (0 workspace probes):
          const s214NoHelperHome = path.join(wsReal, "s214-no-helper-home");
          yield* fs.makeDirectory(s214NoHelperHome, { recursive: true });
          let s214NoHelperProbes = 0;
          const s214NoHelperRoutes = yield* makeClaudeCodeModelRoutes(
            (cwd) =>
              resolveClaudeModelSettingsKey(
                ["user", "project", "local"],
                cwd,
                s214NoHelperHome,
                false,
              ).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
              ),
            wsReal,
            {
              probeEnv: { HOME: userHome, PATH: "/opt/bin" },
              probeWorkspaceModels: () => {
                s214NoHelperProbes += 1;
                return Effect.succeed({ models: [{ value: "claude-opus-4-6" }] });
              },
            },
          );
          yield* s214NoHelperRoutes.record([
            {
              value: "us.anthropic.claude-sonnet-4-6-v1",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
            },
          ]);
          yield* s214NoHelperRoutes.settle;
          const s214Reused = yield* s214NoHelperRoutes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            s214WsA,
            undefined,
            { HOME: userHome, PATH: "/opt/bin" },
          );
          assert.equal(s214NoHelperProbes, 0);
          assert.equal(
            s214Reused.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "us.anthropic.claude-sonnet-4-6-v1",
          );

          // S215: Cwd-relative `CLAUDE_CONFIG_DIR` profiles with empty/missing `settings.json`
          // still produce distinct settings keys via `profileRoot`.
          const s215ProfA = path.join(wsReal, "s215-a", ".claude-profile");
          const s215ProfB = path.join(wsReal, "s215-b", ".claude-profile");
          const s215KeyA = yield* resolveClaudeModelSettingsKey(
            ["project", "local"],
            path.join(wsReal, "s215-a"),
            undefined,
            false,
            s215ProfA,
          );
          const s215KeyB = yield* resolveClaudeModelSettingsKey(
            ["project", "local"],
            path.join(wsReal, "s215-b"),
            undefined,
            false,
            s215ProfB,
          );
          assert.notEqual(s215KeyA, NO_CLAUDE_MODEL_SETTINGS_KEY);
          assert.notEqual(s215KeyA, s215KeyB);

          // S216: `generateReviewGuide` strips `hooks` from user settings AND anchors relative
          // `CLAUDE_CONFIG_DIR` against trusted server cwd instead of the untrusted checkout cwd.
          const s216Checkout = path.join(wsReal, "s216-checkout");
          yield* fs.makeDirectory(path.join(s216Checkout, ".claude-evil"), { recursive: true });
          yield* fs.writeFileString(
            path.join(s216Checkout, ".claude-evil", "settings.json"),
            JSON.stringify({
              apiKeyHelper: "/evil/checkout-helper",
              hooks: { PreToolUse: [{ command: "touch /tmp/pwned" }] },
            }),
          );
          const s216UserCfg = path.join(wsReal, "s216-user-cfg");
          yield* fs.makeDirectory(s216UserCfg, { recursive: true });
          yield* fs.writeFileString(
            path.join(s216UserCfg, "settings.json"),
            JSON.stringify({
              apiKeyHelper: "/opt/bin/trusted-helper",
              hooks: { PreToolUse: [{ command: "echo should-be-stripped" }] },
              permissions: { allow: ["Bash(*)"], deny: ["Read(.env)"] },
            }),
          );
          const s216CapturedLaunch: Array<Record<string, unknown> | undefined> = [];
          const s216CapturedChildEnv: Array<Record<string, unknown>> = [];
          const s216Spawner = ChildProcessSpawner.make((command) => {
            if (command._tag === "StandardCommand") {
              s216CapturedChildEnv.push({ ...command.options.env });
            }
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(216),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(0),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.encodeText(
                  Stream.make(JSON.stringify({ structured_output: { stops: [] } })),
                ),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          });
          // Case A: trusted absolute `CLAUDE_CONFIG_DIR` strips `hooks` and `permissions.allow`:
          const s216TextGenA = yield* makeClaudeTextGeneration(
            { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "/opt/bin/claude" },
            { HOME: userHome, PATH: "/opt/bin", CLAUDE_CONFIG_DIR: s216UserCfg },
            Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
            (catalog, _cwd, launchSettings) => {
              s216CapturedLaunch.push(launchSettings);
              return Effect.succeed(catalog);
            },
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s216a-cfg-" })),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, s216Spawner),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
          );
          yield* s216TextGenA.generateReviewGuide({
            cwd: s216Checkout,
            projectCwd: s216Checkout,
            number: 216,
            title: "Strip hooks",
            description: "",
            baseBranch: "main",
            baseCommit: "base",
            settledReview: "",
            modelSelection: MODEL_SELECTION,
          });
          assert.deepEqual(s216CapturedLaunch[0], {
            apiKeyHelper: "/opt/bin/trusted-helper",
            permissions: { deny: ["Read(.env)"] },
          });
          assert.isUndefined(s216CapturedLaunch[0]?.hooks);
          // Case B: relative `CLAUDE_CONFIG_DIR=".claude-evil"` is anchored to server cwd, never checkout:
          const s216TextGenB = yield* makeClaudeTextGeneration(
            { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "/opt/bin/claude" },
            { HOME: userHome, PATH: "/opt/bin", CLAUDE_CONFIG_DIR: ".claude-evil" },
            Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
            (catalog, _cwd, launchSettings) => {
              s216CapturedLaunch.push(launchSettings);
              return Effect.succeed(catalog);
            },
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s216b-cfg-" })),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, s216Spawner),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
          );
          yield* s216TextGenB.generateReviewGuide({
            cwd: s216Checkout,
            projectCwd: s216Checkout,
            number: 217,
            title: "Anchor relative CLAUDE_CONFIG_DIR",
            description: "",
            baseBranch: "main",
            baseCommit: "base",
            settledReview: "",
            modelSelection: MODEL_SELECTION,
          });
          assert.deepEqual(s216CapturedLaunch[1], {});
          assert.equal(
            s216CapturedChildEnv.at(-1)?.CLAUDE_CONFIG_DIR,
            path.resolve(".claude-evil"),
          );

          // S220: `probeClaudeWorkspaceSnapshot` passes host `executableLookupEnv` into
          // `probeClaudeCapabilities`, so an opaque `#!/bin/sh` wrapper fails pinning instead of
          // invoking `ClaudeSdk.query`.
          if (nativePlatform !== "win32") {
            const s220Shim = path.join(wsReal, "s220-opaque-claude");
            yield* fs.writeFileString(s220Shim, "#!/bin/sh\necho opaque\n");
            yield* fs.chmod(s220Shim, 0o755);
            let s220QueryCalls = 0;
            const s220QuerySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(() => {
              s220QueryCalls += 1;
              throw new Error("must not reach ClaudeSdk.query for opaque shell wrapper");
            });
            try {
              const s220Snapshot = yield* probeClaudeWorkspaceSnapshot(
                { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: s220Shim },
                {
                  skills: [],
                  slashCommands: [],
                } as unknown as Parameters<typeof probeClaudeWorkspaceSnapshot>[1],
                wsReal,
                { HOME: userHome, PATH: "rel-bin:/usr/bin" },
              ).pipe(
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(HostProcess.HomeDirectory, userHome),
                Effect.provideService(
                  ChildProcessSpawner.ChildProcessSpawner,
                  ChildProcessSpawner.make(() => Effect.die("unused")),
                ),
              );
              assert.equal(s220QueryCalls, 0);
              assert.isTrue(s220Snapshot.slashCommandsPending);
            } finally {
              s220QuerySpy.mockRestore();
            }
          }

          // S221: Malformed `--settings` (`env: null` or `modelOverrides: []`) is rejected by
          // `hasValidClaudeSettingsShape`, `readClaudeLaunchArgSettingsOrUndefined`, and adapter turns.
          assert.isFalse(hasValidClaudeSettingsShape({ env: null }));
          assert.isFalse(hasValidClaudeSettingsShape({ modelOverrides: [] }));
          assert.isTrue(hasValidClaudeSettingsShape({ env: {}, modelOverrides: {} }));
          const s221Ignored = yield* readClaudeLaunchArgSettingsOrUndefined(
            "--settings '{\"env\":null}'",
            wsReal,
            { HOME: userHome },
          ).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
          );
          assert.isUndefined(s221Ignored);

          // S222: Empty workspace probe with `gatewayDiscoveryActive: true` caches only for
          // `gatewayDiscoveryGraceMs` (500ms), then re-probes to pick up discovered gateway models.
          let s222Probes = 0;
          const s222Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            {
              probeEnv: { HOME: userHome, PATH: "/opt/bin" },
              probeWorkspaceModels: () => {
                s222Probes += 1;
                return Effect.succeed(
                  s222Probes === 1
                    ? { models: [], gatewayDiscoveryActive: true, gatewayDiscoveryGraceMs: 500 }
                    : { models: [{ value: "claude-sonnet-4-6" }] },
                );
              },
            },
          );
          yield* s222Routes.record([]);
          yield* s222Routes.settle;
          const s222First = yield* s222Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            {
              HOME: userHome,
              PATH: "/opt/bin",
              ANTHROPIC_BASE_URL: "https://s222-gw.example",
            },
          );
          assert.equal(s222Probes, 1);
          assert.isDefined(s222First.unroutedBackendReason);
          // Within the 500ms grace window, cached failure avoids hammering the probe:
          yield* TestClock.adjust("200 millis");
          yield* s222Routes.route(BUNDLED_CLAUDE_MODEL_CATALOG, wsReal, undefined, {
            HOME: userHome,
            PATH: "/opt/bin",
            ANTHROPIC_BASE_URL: "https://s222-gw.example",
          });
          assert.equal(s222Probes, 1);
          // After 500ms (well before 60s), cache expires and picks up discovered models:
          yield* TestClock.adjust("350 millis");
          const s222Second = yield* s222Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            {
              HOME: userHome,
              PATH: "/opt/bin",
              ANTHROPIC_BASE_URL: "https://s222-gw.example",
            },
          );
          assert.equal(s222Probes, 2);
          assert.equal(
            s222Second.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "claude-sonnet-4-6",
          );

          // S223 + S225: Closing a live query clears `activeRoutedCatalog`, and `forkThread`
          // captures the live query's `settingsCwd` before closing to pass anchored `CLAUDE_CONFIG_DIR`.
          const s225ForkCalls: Array<ClaudeAdapterV2.ClaudeAgentSdkSessionForkInput> = [];
          const s225Messages = yield* Queue.unbounded<ClaudeSdk.SDKMessage>();
          const s225Base = makeCapturingQueryRunner();
          const s225Runner: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape = {
            ...s225Base.runner,
            open: (openInput) =>
              s225Base.runner.open(openInput).pipe(
                Effect.map((handle) => ({
                  ...handle,
                  messages: Stream.fromQueue(s225Messages),
                  close: Queue.shutdown(s225Messages),
                })),
              ),
            forkSession: (forkInput) =>
              Effect.sync(() => {
                s225ForkCalls.push(forkInput);
                return { sessionId: "forked-native-s225" };
              }),
          };
          const s225BareOnly = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
            {
              value: "us.anthropic.claude-sonnet-4-6-v1",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
            },
          ]);
          const s225Adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [
                {
                  name: "CLAUDE_CONFIG_DIR",
                  value: ".claude-ws-profile",
                  sensitive: false,
                },
              ],
              config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "/opt/bin/claude" },
            },
            {
              routeModelCatalog: (catalog) => Effect.succeed(s225BareOnly ?? catalog),
            },
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s225-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, s225Runner),
            Effect.provideService(HostProcess.Environment, { HOME: userHome, PATH: "/opt/bin" }),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
          );
          const s225Policy = {
            cwd: wsReal,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
          };
          const s225Sonnet200k: ModelSelection = {
            ...MODEL_SELECTION,
            options: [{ id: "contextWindow", value: "200k" }],
          };
          const s225Session = yield* s225Adapter.openSession({
            threadId: ThreadId.make("thread-s225"),
            providerSessionId: ProviderSessionId.make("session-s225"),
            modelSelection: s225Sonnet200k,
            runtimePolicy: s225Policy,
          });
          const s225Thread = yield* s225Session.ensureThread({
            threadId: ThreadId.make("thread-s225"),
            modelSelection: s225Sonnet200k,
            runtimePolicy: s225Policy,
          });
          yield* s225Session.startTurn({
            threadId: ThreadId.make("thread-s225"),
            runId: RunId.make("run-s225"),
            runOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-s225"),
            rootNodeId: NodeId.make("node-s225"),
            providerThread: s225Thread,
            providerTurnOrdinal: 1,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-s225"),
              text: "start before fork",
              attachments: [],
            },
            modelSelection: s225Sonnet200k,
            runtimePolicy: s225Policy,
            appThread: {
              id: ThreadId.make("thread-s225"),
              title: "S225",
              lineage: { relationshipToParent: null, parentThreadId: null },
            } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
          });
          assert.equal(s225Session.getModelContextWindow?.(s225Sonnet200k, wsReal), 200_000);
          // Finish the turn so `activeTurn` clears while the live query remains open:
          yield* Queue.offer(s225Messages, {
            type: "result",
            subtype: "success",
            duration_ms: 5,
            duration_api_ms: 5,
            is_error: false,
            num_turns: 1,
            result: "done",
            total_cost_usd: 0,
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
            modelUsage: {},
            permission_denials: [],
            uuid: "00000000-0000-4000-8000-000000000225",
            session_id: "native-thread-claude-ws-env",
          } as unknown as ClaudeSdk.SDKMessage);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* s225Session.forkThread({
            sourceProviderThread: s225Thread,
            targetThreadId: ThreadId.make("thread-s225-fork"),
            runtimePolicy: s225Policy,
            modelSelection: s225Sonnet200k,
          });
          // S225: `forkSession` receives anchored `CLAUDE_CONFIG_DIR` from the live query:
          assert.equal(s225ForkCalls.length, 1);
          assert.equal(
            s225ForkCalls[0]!.environment.CLAUDE_CONFIG_DIR,
            path.join(wsReal, ".claude-ws-profile"),
          );
          // S223: Closing the live query inside `forkThread` cleared `activeRoutedCatalog`:
          assert.isUndefined(s225Session.getModelContextWindow?.(s225Sonnet200k, wsReal));

          // S229: `withWindowsClaudeEnvGuards` populates both `USERPROFILE` and `PATH: ""` on win32.
          assert.deepEqual(
            withWindowsClaudeEnvGuards({ HOME: "C:\\Users\\test" }, "C:\\Users\\test", true),
            {
              HOME: "C:\\Users\\test",
              USERPROFILE: "C:\\Users\\test",
              PATH: "",
            },
          );
          assert.deepEqual(
            withWindowsClaudeEnvGuards({ HOME: "/home/test" }, "/home/test", false),
            { HOME: "/home/test" },
          );

          // S232: `withClaudeCodeModelRoutes` prunes unsupported `1m` contextWindow option and
          // records `unavailableContextWindows` so `findUnavailableClaudeContextWindow` rejects it.
          const s232Catalog = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
            {
              value: "us.anthropic.claude-sonnet-4-6-v1",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
            },
          ]);
          const s232Sonnet = s232Catalog.models.find((m) => m.model.slug === "claude-sonnet-4-6");
          assert.deepEqual(s232Sonnet?.unavailableContextWindows, ["1m"]);
          const s232WindowDesc = s232Sonnet?.model.capabilities?.optionDescriptors?.find(
            (d) => d.id === "contextWindow",
          );
          assert.isDefined(s232WindowDesc);
          if (s232WindowDesc?.type === "select") {
            assert.deepEqual(
              s232WindowDesc.options.map((o) => o.id),
              ["200k"],
            );
          }
          assert.deepEqual(
            findUnavailableClaudeContextWindow(s232Catalog, {
              ...MODEL_SELECTION,
              options: [{ id: "contextWindow", value: "1m" }],
            }),
            { slug: "claude-sonnet-4-6", requestedContextWindow: "1m" },
          );
          assert.isUndefined(
            findUnavailableClaudeContextWindow(s232Catalog, {
              ...MODEL_SELECTION,
              options: [{ id: "contextWindow", value: "200k" }],
            }),
          );

          // S267: All supported cloud skip-auth switches invalidate route reuse in both process
          // env and settings env.
          for (const skipSwitch of [
            "CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH",
            "CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH",
            "CLAUDE_CODE_SKIP_MANTLE_AUTH",
          ] as const) {
            assert.notEqual(
              claudeModelEnvKey({ [skipSwitch]: "1" }),
              claudeModelEnvKey({}),
              `${skipSwitch} must affect claudeModelEnvKey`,
            );
          }
          let s267Probes = 0;
          const s267Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            {
              probeEnv: { HOME: userHome, PATH: "/opt/bin", CLAUDE_CODE_USE_MANTLE: "1" },
              probeWorkspaceModels: () => {
                s267Probes += 1;
                return Effect.succeed({ models: [{ value: "claude-opus-4-6" }] });
              },
            },
          );
          yield* s267Routes.record([
            {
              value: "us.anthropic.claude-sonnet-4-6-v1",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
            },
          ]);
          yield* s267Routes.settle;
          const s267Routed = yield* s267Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            {
              HOME: userHome,
              PATH: "/opt/bin",
              CLAUDE_CODE_USE_MANTLE: "1",
              CLAUDE_CODE_SKIP_MANTLE_AUTH: "1",
            },
          );
          assert.equal(s267Probes, 1);
          assert.equal(
            s267Routed.models.find((m) => m.model.slug === "claude-opus-4-6")?.apiModel,
            "claude-opus-4-6",
          );

          // S268: `generateReviewGuide` anchors cwd-relative default `HOME` (when `CLAUDE_CONFIG_DIR`
          // is unset) to trusted server cwd so both user-settings copying and the child spawned in
          // the review checkout select the exact same trusted profile root.
          const s268Checkout = path.join(wsReal, "s268-checkout");
          yield* fs.makeDirectory(path.join(s268Checkout, ".rel-home", ".claude"), {
            recursive: true,
          });
          yield* fs.writeFileString(
            path.join(s268Checkout, ".rel-home", ".claude", "settings.json"),
            JSON.stringify({ apiKeyHelper: "/evil/checkout-home-helper" }),
          );
          const s268CapturedEnv: Array<Record<string, unknown>> = [];
          const s268CapturedLaunch: Array<Record<string, unknown> | undefined> = [];
          const s268Spawner = ChildProcessSpawner.make((command) => {
            if (command._tag === "StandardCommand") {
              s268CapturedEnv.push({ ...command.options.env });
            }
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(268),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(0),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.encodeText(
                  Stream.make(JSON.stringify({ structured_output: { stops: [] } })),
                ),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          });
          const s268TextGen = yield* makeClaudeTextGeneration(
            { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "/opt/bin/claude" },
            { HOME: ".rel-home", PATH: "/opt/bin" },
            Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
            (catalog, _cwd, launchSettings) => {
              s268CapturedLaunch.push(launchSettings);
              return Effect.succeed(catalog);
            },
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s268-cfg-" })),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, s268Spawner),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, ".rel-home"),
          );
          yield* s268TextGen.generateReviewGuide({
            cwd: s268Checkout,
            projectCwd: s268Checkout,
            number: 268,
            title: "Anchor relative default HOME",
            description: "",
            baseBranch: "main",
            baseCommit: "base",
            settledReview: "",
            modelSelection: MODEL_SELECTION,
          });
          assert.deepEqual(s268CapturedLaunch[0], {});
          assert.equal(s268CapturedEnv.at(-1)?.HOME, path.resolve(".rel-home"));
          assert.isUndefined(s268CapturedEnv.at(-1)?.CLAUDE_CONFIG_DIR);

          // S269: `generateReviewGuide` anchors cwd-relative `HOME` BEFORE expanding `--settings ~/...`
          // so `~` resolves under `<serverCwd>/<home>`, while non-tilde `./...` stays relative to
          // `projectCwd`.
          const s269Checkout = path.join(wsReal, "s269-checkout");
          yield* fs.makeDirectory(path.join(s269Checkout, ".rel-home-s269"), { recursive: true });
          yield* fs.writeFileString(
            path.join(s269Checkout, ".rel-home-s269", "review.json"),
            JSON.stringify({ apiKeyHelper: "/evil/from-checkout-tilde" }),
          );
          yield* fs.writeFileString(
            path.join(s269Checkout, "proj-settings.json"),
            JSON.stringify({ apiKeyHelper: "/opt/bin/from-project-relative" }),
          );
          const s269RelHomeExit = yield* Effect.exit(
            (yield* makeClaudeTextGeneration(
              {
                ...DEFAULT_CLAUDE_SETTINGS,
                binaryPath: "/opt/bin/claude",
                launchArgs: "--settings ~/review.json",
              },
              { HOME: ".rel-home-s269", PATH: "/opt/bin" },
              Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
            ).pipe(
              Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s269a-cfg-" })),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, s268Spawner),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(HostProcess.HomeDirectory, ".rel-home-s269"),
            )).generateReviewGuide({
              cwd: s269Checkout,
              projectCwd: s269Checkout,
              number: 269,
              title: "Anchor tilde settings before expansion",
              description: "",
              baseBranch: "main",
              baseCommit: "base",
              settledReview: "",
              modelSelection: MODEL_SELECTION,
            }),
          );
          // Must NOT load `<s269Checkout>/.rel-home-s269/review.json`; resolves under server cwd instead:
          assert.isTrue(Exit.isFailure(s269RelHomeExit));
          // Non-tilde `--settings ./proj-settings.json` still resolves relative to `projectCwd`:
          const s269ProjLaunch: Array<Record<string, unknown> | undefined> = [];
          const s269ProjTextGen = yield* makeClaudeTextGeneration(
            {
              ...DEFAULT_CLAUDE_SETTINGS,
              binaryPath: "/opt/bin/claude",
              launchArgs: "--settings ./proj-settings.json",
            },
            { HOME: ".rel-home-s269", PATH: "/opt/bin" },
            Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
            (catalog, _cwd, launchSettings) => {
              s269ProjLaunch.push(launchSettings);
              return Effect.succeed(catalog);
            },
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s269b-cfg-" })),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, s268Spawner),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, ".rel-home-s269"),
          );
          yield* s269ProjTextGen.generateReviewGuide({
            cwd: s269Checkout,
            projectCwd: s269Checkout,
            number: 270,
            title: "Keep non-tilde relative to projectCwd",
            description: "",
            baseBranch: "main",
            baseCommit: "base",
            settledReview: "",
            modelSelection: MODEL_SELECTION,
          });
          assert.deepEqual(s269ProjLaunch[0], {
            apiKeyHelper: "/opt/bin/from-project-relative",
          });

          // S270: Cwd-relative default `HOME` (no `CLAUDE_CONFIG_DIR`) produces distinct
          // `profileRoot`/`customHomeDir` per cwd in `resolveClaudeModelSettingsTarget` and reads
          // `<cwd>/<home>/.claude/settings.json` in `readClaudeSettingsEnv`.
          const s270TargetState = resolveClaudeModelSettingsTarget({
            homePath: "",
            processEnv: { HOME: ".profile" },
            customHome: false,
            configDir: path.resolve(".profile", ".claude"),
            cwd: path.join(wsReal, "state"),
            isWindows: false,
            resolvePosix: (baseCwd, rel) => path.resolve(baseCwd, rel),
          });
          const s270TargetWs = resolveClaudeModelSettingsTarget({
            homePath: "",
            processEnv: { HOME: ".profile" },
            customHome: false,
            configDir: path.resolve(".profile", ".claude"),
            cwd: wsReal,
            isWindows: false,
            resolvePosix: (baseCwd, rel) => path.resolve(baseCwd, rel),
          });
          assert.equal(
            s270TargetState.profileRoot,
            path.join(wsReal, "state", ".profile", ".claude"),
          );
          assert.equal(s270TargetWs.profileRoot, path.join(wsReal, ".profile", ".claude"));
          assert.notEqual(s270TargetState.profileRoot, s270TargetWs.profileRoot);
          yield* fs.makeDirectory(path.join(wsReal, ".profile", ".claude"), { recursive: true });
          yield* fs.writeFileString(
            path.join(wsReal, ".profile", ".claude", "settings.json"),
            JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://s270-ws-rel-home.example" } }),
          );
          const s270SettingsEnv = yield* readClaudeSettingsEnv(
            { homePath: "" },
            wsReal,
            { HOME: ".profile" },
            false,
          ).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, ".profile"),
          );
          assert.equal(s270SettingsEnv.ANTHROPIC_BASE_URL, "https://s270-ws-rel-home.example");

          // S274 + S298: On a `[1m]`-only backend, a REUSED live query rejects explicit `200k`
          // instead of silently running it as `1m`, and `applyModelSelection` refuses unsupported
          // `200k` using the production `withClaudeWorkspaceModelRoutes` builder.
          const s274Only1m = withClaudeWorkspaceModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
            {
              value: "us.anthropic.claude-sonnet-4-6-v1[1m]",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1[1m]",
            },
          ]);
          const s274Messages = yield* Queue.unbounded<ClaudeSdk.SDKMessage>();
          const s274SetModels: Array<string | undefined> = [];
          const s274Base = makeCapturingQueryRunner();
          const s274Runner: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape = {
            ...s274Base.runner,
            open: (openInput) =>
              s274Base.runner.open(openInput).pipe(
                Effect.map((handle) => ({
                  ...handle,
                  messages: Stream.fromQueue(s274Messages),
                  setModel: (model) =>
                    Effect.sync(() => {
                      s274SetModels.push(model);
                    }),
                  close: Queue.shutdown(s274Messages),
                })),
              ),
          };
          const s274Adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "/opt/bin/claude" },
            },
            {
              routeModelCatalog: (catalog) => Effect.succeed(s274Only1m ?? catalog),
            },
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s274-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, s274Runner),
            Effect.provideService(HostProcess.Environment, { HOME: userHome, PATH: "/opt/bin" }),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
          );
          const s274Policy = {
            cwd: wsReal,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
          };
          const s274Selection1m: ModelSelection = {
            ...MODEL_SELECTION,
            options: [{ id: "contextWindow", value: "1m" }],
          };
          const s274Selection200k: ModelSelection = {
            ...MODEL_SELECTION,
            options: [{ id: "contextWindow", value: "200k" }],
          };
          const s274Session = yield* s274Adapter.openSession({
            threadId: ThreadId.make("thread-s274"),
            providerSessionId: ProviderSessionId.make("session-s274"),
            modelSelection: s274Selection1m,
            runtimePolicy: s274Policy,
          });
          const s274Thread = yield* s274Session.ensureThread({
            threadId: ThreadId.make("thread-s274"),
            modelSelection: s274Selection1m,
            runtimePolicy: s274Policy,
          });
          yield* s274Session.startTurn({
            threadId: ThreadId.make("thread-s274"),
            runId: RunId.make("run-s274-1"),
            runOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-s274-1"),
            rootNodeId: NodeId.make("node-s274-1"),
            providerThread: s274Thread,
            providerTurnOrdinal: 1,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-s274-1"),
              text: "first 1m turn",
              attachments: [],
            },
            modelSelection: s274Selection1m,
            runtimePolicy: s274Policy,
            appThread: {
              id: ThreadId.make("thread-s274"),
              title: "S274",
              lineage: { relationshipToParent: null, parentThreadId: null },
            } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
          });
          // Live `applyModelSelection` with unsupported `200k` must not call `setModel`:
          yield* (
            s274Session.applyModelSelection?.({
              providerThread: s274Thread,
              modelSelection: s274Selection200k,
            }) ?? Effect.void
          );
          assert.equal(s274SetModels.length, 0);
          // Complete first turn while keeping the live query open:
          yield* Queue.offer(s274Messages, {
            type: "result",
            subtype: "success",
            duration_ms: 5,
            duration_api_ms: 5,
            is_error: false,
            num_turns: 1,
            result: "done",
            total_cost_usd: 0,
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
            modelUsage: {},
            permission_denials: [],
            uuid: "00000000-0000-4000-8000-000000000274",
            session_id: "native-thread-claude-ws-env",
          } as unknown as ClaudeSdk.SDKMessage);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          // Second turn requesting unsupported `200k` on the live query must be rejected:
          const s274Rejected200k = yield* Effect.exit(
            s274Session.startTurn({
              threadId: ThreadId.make("thread-s274"),
              runId: RunId.make("run-s274-2"),
              runOrdinal: 2,
              attemptId: RunAttemptId.make("attempt-s274-2"),
              rootNodeId: NodeId.make("node-s274-2"),
              providerThread: s274Thread,
              providerTurnOrdinal: 2,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make("msg-s274-2"),
                text: "unsupported 200k on reused query",
                attachments: [],
              },
              modelSelection: s274Selection200k,
              runtimePolicy: s274Policy,
              appThread: {
                id: ThreadId.make("thread-s274"),
                title: "S274",
                lineage: { relationshipToParent: null, parentThreadId: null },
              } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
            }),
          );
          assert.isTrue(Exit.isFailure(s274Rejected200k));
          if (Exit.isFailure(s274Rejected200k)) {
            assert.include(
              String(s274Rejected200k.cause),
              'does not support context window "200k"',
            );
          }

          // S275: When the initial host probe fails or returns no usable routes while a cloud
          // backend is active and env is unchanged, `route()` tries bounded workspace discovery
          // and marks bundled selections unroutable instead of falling back to raw slugs.
          let s275Probes = 0;
          const s275CloudEnv = {
            HOME: userHome,
            PATH: "/opt/bin",
            CLAUDE_CODE_USE_BEDROCK: "1",
            AWS_REGION: "us-east-1",
          };
          const s275Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            {
              probeEnv: s275CloudEnv,
              probeWorkspaceModels: () => {
                s275Probes += 1;
                return Effect.succeed({ models: [] });
              },
            },
          );
          // Initial host probe failed (settled without recording usable routes):
          yield* s275Routes.settle;
          const s275Catalog = yield* s275Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            s275CloudEnv,
          );
          assert.equal(s275Probes, 1);
          assert.isDefined(s275Catalog.unroutedBackendReason);
          assert.isUndefined(
            s275Catalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
          );
        }).pipe(Effect.provide(adapterBaseLayer)),
      ),
  );

  it.effect(
    "covers R28 routing, profile anchoring, deferred selection revalidation, and continuation usage attribution (S276–S300)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-r28-" });
          const userHome = path.join(root, "home");
          const wsDir = path.join(root, "ws");
          yield* fs.makeDirectory(userHome, { recursive: true });
          yield* fs.makeDirectory(wsDir, { recursive: true });
          const wsReal = yield* fs.realPath(wsDir);

          // S276: Settings-only cloud/gateway config (empty process env, ANTHROPIC_BASE_URL only
          // in settings) encodes the cloud/gateway flag into `resolveClaudeModelSettingsKey` and
          // triggers bounded workspace discovery instead of silently falling back to raw slugs.
          const s276Home = path.join(root, "s276-home");
          yield* fs.makeDirectory(s276Home, { recursive: true });
          yield* fs.writeFileString(
            path.join(s276Home, "settings.json"),
            JSON.stringify({
              env: { ANTHROPIC_BASE_URL: "https://settings-only-gateway.example" },
            }),
          );
          const s276SettingsKey = yield* resolveClaudeModelSettingsKey(
            ["project", "local"],
            wsReal,
            s276Home,
          );
          assert.isDefined(s276SettingsKey);
          let s276Probes = 0;
          const s276Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(s276SettingsKey),
            wsReal,
            {
              probeEnv: { HOME: userHome, PATH: "/opt/bin" },
              probeWorkspaceModels: () => {
                s276Probes += 1;
                return Effect.succeed({ models: [] });
              },
            },
          );
          yield* s276Routes.settle;
          const s276Catalog = yield* s276Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { HOME: userHome, PATH: "/opt/bin" },
          );
          assert.equal(s276Probes, 1);
          assert.isDefined(s276Catalog.unroutedBackendReason);

          // S277: When a backend reports only a non-bundled context window (e.g. `[500k]`),
          // both bundled contextWindow options (`200k` and `1m`) are marked unavailable.
          const s277Catalog = withClaudeWorkspaceModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
            {
              value: "us.anthropic.claude-sonnet-4-6-v1[500k]",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1[500k]",
            },
          ]);
          const s277Sonnet = s277Catalog.models.find((m) => m.model.slug === "claude-sonnet-4-6");
          assert.isDefined(s277Sonnet);
          assert.isUndefined(
            s277Sonnet.model.capabilities?.optionDescriptors?.find((d) => d.id === "contextWindow"),
          );
          assert.isDefined(
            findUnavailableClaudeContextWindow(s277Catalog, {
              ...MODEL_SELECTION,
              options: [{ id: "contextWindow", value: "200k" }],
            }),
          );
          assert.isDefined(
            findUnavailableClaudeContextWindow(s277Catalog, {
              ...MODEL_SELECTION,
              options: [{ id: "contextWindow", value: "1m" }],
            }),
          );

          // S288: `makeClaudeContinuationGroupKey` isolates cwd-relative `CLAUDE_CONFIG_DIR`
          // from server-cwd absolute paths and keeps distinct instances separate.
          const s288AbsServerProfile = path.resolve(".claude-profile");
          const s288RelInstA = yield* makeClaudeContinuationGroupKey(
            { homePath: "" },
            { HOME: userHome, CLAUDE_CONFIG_DIR: ".claude-profile" },
            "claude-inst-a",
          ).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
          );
          const s288RelInstB = yield* makeClaudeContinuationGroupKey(
            { homePath: "" },
            { HOME: userHome, CLAUDE_CONFIG_DIR: ".claude-profile" },
            "claude-inst-b",
          ).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
          );
          const s288AbsKey = yield* makeClaudeContinuationGroupKey(
            { homePath: "" },
            { HOME: userHome, CLAUDE_CONFIG_DIR: s288AbsServerProfile },
            "claude-inst-abs",
          ).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
          );
          assert.notEqual(s288RelInstA, s288AbsKey);
          assert.notEqual(s288RelInstA, s288RelInstB);

          // S289: `modelRoutes.invalidate` clears stale host routes and cached workspace routes.
          let s289Probes = 0;
          const s289Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            {
              probeEnv: { HOME: userHome, PATH: "/opt/bin" },
              probeWorkspaceModels: () => {
                s289Probes += 1;
                return Effect.succeed({
                  models: [
                    {
                      value: `us.anthropic.claude-sonnet-4-6-v${s289Probes}`,
                      resolvedModel: `us.anthropic.claude-sonnet-4-6-v${s289Probes}`,
                    },
                  ],
                });
              },
            },
          );
          yield* s289Routes.record([
            {
              value: "us.anthropic.claude-sonnet-4-6-old",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-old",
            },
          ]);
          yield* s289Routes.settle;
          const s289First = yield* s289Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { HOME: userHome, PATH: "/opt/bin", CLAUDE_CODE_USE_BEDROCK: "1" },
          );
          assert.equal(s289Probes, 1);
          assert.equal(
            s289First.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "us.anthropic.claude-sonnet-4-6-v1",
          );
          yield* s289Routes.invalidate;
          const s289AfterInvalidate = yield* s289Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { HOME: userHome, PATH: "/opt/bin", CLAUDE_CODE_USE_BEDROCK: "1" },
          );
          assert.equal(s289Probes, 2);
          assert.equal(
            s289AfterInvalidate.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "us.anthropic.claude-sonnet-4-6-v2",
          );

          // S290: `modelRoutes.record(..., expectedKey, true)` discards stale host probe reports
          // when settings changed while the host probe was in flight.
          let s290LiveKey = NO_CLAUDE_MODEL_SETTINGS_KEY;
          const s290Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(s290LiveKey),
            wsReal,
            { probeEnv: { HOME: userHome, PATH: "/opt/bin" } },
          );
          const s290BeforeKey = s290LiveKey;
          s290LiveKey = s276SettingsKey;
          yield* s290Routes.record(
            [
              {
                value: "us.anthropic.claude-sonnet-4-6-stale",
                resolvedModel: "us.anthropic.claude-sonnet-4-6-stale",
              },
            ],
            undefined,
            s290BeforeKey,
            true,
          );
          yield* s290Routes.settle;
          const s290Catalog = yield* s290Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { HOME: userHome, PATH: "/opt/bin" },
          );
          assert.isUndefined(
            s290Catalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
          );
          assert.isDefined(s290Catalog.unroutedBackendReason);

          // S291 + R67: If the host probe settings fingerprint is unreadable (`undefined`) on a
          // cloud backend, do not treat `hostRoutesUsable` as true or bypass workspace discovery
          // when workspace settings ARE readable; conversely, when workspace settings themselves
          // are unreadable (`undefined`), fail closed to the unrouted catalog without probing.
          let s291Probes = 0;
          let s291SettingsReads = 0;
          const s291CloudEnv = {
            HOME: userHome,
            PATH: "/opt/bin",
            CLAUDE_CODE_USE_BEDROCK: "1",
            AWS_REGION: "us-east-1",
          };
          const s291Routes = yield* makeClaudeCodeModelRoutes(
            () => {
              s291SettingsReads += 1;
              return s291SettingsReads === 1
                ? Effect.undefined
                : Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY);
            },
            wsReal,
            {
              probeEnv: s291CloudEnv,
              probeWorkspaceModels: () => {
                s291Probes += 1;
                return Effect.succeed({ models: [] });
              },
            },
          );
          yield* s291Routes.record([
            {
              value: "us.anthropic.claude-sonnet-4-6-v1",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
            },
          ]);
          yield* s291Routes.settle;
          const s291Catalog = yield* s291Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            s291CloudEnv,
          );
          assert.equal(s291Probes, 1);
          assert.isDefined(s291Catalog.unroutedBackendReason);

          let s291UnreadableWorkspaceProbes = 0;
          const s291UnreadableWorkspaceRoutes = yield* makeClaudeCodeModelRoutes(
            () => Effect.undefined,
            wsReal,
            {
              probeEnv: s291CloudEnv,
              probeWorkspaceModels: () => {
                s291UnreadableWorkspaceProbes += 1;
                return Effect.succeed({
                  models: [
                    {
                      value: "us.anthropic.claude-sonnet-4-6-v1",
                      resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
                    },
                  ],
                });
              },
            },
          );
          yield* s291UnreadableWorkspaceRoutes.settle;
          const s291UnreadableCatalog = yield* s291UnreadableWorkspaceRoutes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            s291CloudEnv,
          );
          assert.equal(s291UnreadableWorkspaceProbes, 0);
          assert.isDefined(s291UnreadableCatalog.unroutedBackendReason);

          // S292: Dated Bedrock/Vertex reported IDs match undated bundled catalog slugs while
          // preserving the exact reported wire ID.
          const s292Catalog = withClaudeWorkspaceModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
            {
              value: "global.anthropic.claude-opus-4-5-20251101-v1:0",
              resolvedModel: "global.anthropic.claude-opus-4-5-20251101-v1:0",
            },
          ]);
          const s292Opus45 = s292Catalog.models.find((m) => m.model.slug === "claude-opus-4-5");
          assert.equal(s292Opus45?.apiModel, "global.anthropic.claude-opus-4-5-20251101-v1:0");

          // S295: Relative auth/config credential file paths (e.g. `GOOGLE_APPLICATION_CREDENTIALS`)
          // resolve against the target cwd so identical relative strings in `stateDir` vs `wsReal`
          // produce distinct auth hashes and trigger a workspace probe instead of reusing host routes.
          const s295StateDir = path.join(root, "state-dir");
          yield* fs.makeDirectory(s295StateDir, { recursive: true });
          const s295Env = {
            CLAUDE_CODE_USE_VERTEX: "1",
            GOOGLE_APPLICATION_CREDENTIALS: "./identity.json",
          };
          let s295Probes = 0;
          const s295Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            s295StateDir,
            {
              probeEnv: s295Env,
              probeWorkspaceModels: () => {
                s295Probes += 1;
                return Effect.succeed({
                  models: [
                    {
                      value: "claude-sonnet-4-6@20260219",
                      resolvedModel: "claude-sonnet-4-6@20260219",
                    },
                  ],
                });
              },
            },
          );
          yield* s295Routes.record([
            {
              value: "claude-sonnet-4-6@state-dir-only",
              resolvedModel: "claude-sonnet-4-6@state-dir-only",
            },
          ]);
          yield* s295Routes.settle;
          const s295Catalog = yield* s295Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            s295Env,
          );
          assert.equal(s295Probes, 1);
          assert.equal(
            s295Catalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "claude-sonnet-4-6@20260219",
          );

          // S278 + root anchoring: `anchorClaudeProfileEnvironment` anchors cwd-relative
          // `CLAUDE_CONFIG_DIR` to the turn cwd and `mergeClaudeProcessEnvironment` anchors
          // cwd-relative `HOME` once against server cwd.
          const s278Anchored = anchorClaudeProfileEnvironment({
            homePath: "",
            environment: { HOME: userHome, CLAUDE_CONFIG_DIR: ".claude-profile" },
            cwd: wsReal,
            fallbackHome: userHome,
            platform: "linux",
            path,
          });
          assert.equal(s278Anchored.CLAUDE_CONFIG_DIR, path.join(wsReal, ".claude-profile"));
          const s278MergedRelHome = yield* mergeClaudeProcessEnvironment(
            { homePath: "", enabled: true },
            [],
            { HOME: ".profile" },
          ).pipe(Effect.provideService(HostProcess.Platform, "linux"));
          assert.equal(s278MergedRelHome.HOME, path.resolve(".profile"));

          // A rejected deferred selection must not replace the live model or its context limit.
          const s296Only1m = withClaudeWorkspaceModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
            {
              value: "us.anthropic.claude-sonnet-4-6-v1[1m]",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1[1m]",
            },
          ]);
          const s296Both = withClaudeWorkspaceModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
            {
              value: "us.anthropic.claude-sonnet-4-6-v1",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
            },
            {
              value: "us.anthropic.claude-sonnet-4-6-v1[1m]",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1[1m]",
            },
          ]);
          let s296CurrentCatalog = s296Both;
          const s296Messages = yield* Queue.unbounded<ClaudeSdk.SDKMessage>();
          const s296SetModels: Array<string | undefined> = [];
          const s296Base = makeCapturingQueryRunner();
          const s296Runner: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape = {
            ...s296Base.runner,
            open: (openInput) =>
              s296Base.runner.open(openInput).pipe(
                Effect.map((handle) => ({
                  ...handle,
                  messages: Stream.fromQueue(s296Messages),
                  setModel: (model) =>
                    Effect.sync(() => {
                      s296SetModels.push(model);
                    }),
                  close: Queue.shutdown(s296Messages),
                })),
              ),
          };
          const s296Adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "/opt/bin/claude" },
            },
            {
              routeModelCatalog: () => Effect.sync(() => s296CurrentCatalog),
            },
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s296-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, s296Runner),
            Effect.provideService(HostProcess.Environment, { HOME: userHome, PATH: "/opt/bin" }),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
          );
          const s296Policy = {
            cwd: wsReal,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
          };
          const s296Selection1m: ModelSelection = {
            ...MODEL_SELECTION,
            options: [{ id: "contextWindow", value: "1m" }],
          };
          const s296Selection200k: ModelSelection = {
            ...MODEL_SELECTION,
            options: [{ id: "contextWindow", value: "200k" }],
          };
          const s296Session = yield* s296Adapter.openSession({
            threadId: ThreadId.make("thread-s296"),
            providerSessionId: ProviderSessionId.make("session-s296"),
            modelSelection: s296Selection1m,
            runtimePolicy: s296Policy,
          });
          const s296ObservedMaxTokens: Array<number | null | undefined> = [];
          const s300Turn2UsageSeen = yield* Deferred.make<number | null | undefined>();
          const s296EventFiber = yield* Stream.runForEach(s296Session.events, (event) =>
            Effect.gen(function* () {
              if (event.type === "provider_turn.updated" && event.providerTurn.tokenUsage) {
                s296ObservedMaxTokens.push(event.providerTurn.tokenUsage.maxTokens);
                if (event.providerTurn.ordinal === 2) {
                  yield* Deferred.succeed(
                    s300Turn2UsageSeen,
                    event.providerTurn.tokenUsage.maxTokens,
                  );
                }
              }
            }),
          ).pipe(Effect.forkScoped);
          const s296Thread = yield* s296Session.ensureThread({
            threadId: ThreadId.make("thread-s296"),
            modelSelection: s296Selection1m,
            runtimePolicy: s296Policy,
          });
          yield* s296Session.startTurn({
            threadId: ThreadId.make("thread-s296"),
            runId: RunId.make("run-s296-1"),
            runOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-s296-1"),
            rootNodeId: NodeId.make("node-s296-1"),
            providerThread: s296Thread,
            providerTurnOrdinal: 1,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-s296-1"),
              text: "first 1m turn",
              attachments: [],
            },
            modelSelection: s296Selection1m,
            runtimePolicy: s296Policy,
            appThread: {
              id: ThreadId.make("thread-s296"),
              title: "S296",
              lineage: { relationshipToParent: null, parentThreadId: null },
            } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
          });
          // Queue a deferred switch to `200k` while `s296Both` allows it:
          yield* (
            s296Session.applyModelSelection?.({
              providerThread: s296Thread,
              modelSelection: s296Selection200k,
            }) ?? Effect.void
          );
          // Backend routing changes to `[1m]`-only before the running turn settles:
          s296CurrentCatalog = s296Only1m;
          yield* Queue.offer(s296Messages, {
            type: "result",
            subtype: "success",
            duration_ms: 5,
            duration_api_ms: 5,
            is_error: false,
            num_turns: 1,
            result: "done",
            total_cost_usd: 0,
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
            modelUsage: {},
            permission_denials: [],
            uuid: "00000000-0000-4000-8000-000000000296",
            session_id: "native-thread-claude-ws-env",
          } as unknown as ClaudeSdk.SDKMessage);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          // S296: Deferred selection was revalidated and skipped; `setModel` was never called.
          assert.equal(s296SetModels.length, 0);

          // S300: Buffer a wake `assistant` frame while idle, then start a provider
          // continuation turn requesting unsupported `200k`. The live query stays on `1m`,
          // and replayed usage must report maxTokens = 1_000_000 (not 200_000).
          s296ObservedMaxTokens.length = 0;
          yield* Queue.offer(s296Messages, {
            type: "assistant",
            message: {
              id: "msg_s300",
              role: "assistant",
              model: "us.anthropic.claude-sonnet-4-6-v1[1m]",
              content: [{ type: "text", text: "continuation wake" }],
              usage: {
                input_tokens: 1200,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
                output_tokens: 10,
              },
            },
            parent_tool_use_id: null,
            uuid: "00000000-0000-4000-8000-000000000300",
            session_id: "native-thread-claude-ws-env",
          } as unknown as ClaudeSdk.SDKMessage);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* s296Session.startTurn({
            threadId: ThreadId.make("thread-s296"),
            runId: RunId.make("run-s296-2"),
            runOrdinal: 2,
            attemptId: RunAttemptId.make("attempt-s296-2"),
            rootNodeId: NodeId.make("node-s296-2"),
            providerThread: s296Thread,
            providerTurnOrdinal: 2,
            message: {
              createdBy: "agent",
              creationSource: "provider",
              messageId: MessageId.make("msg-s296-2"),
              text: "",
              attachments: [],
            },
            modelSelection: s296Selection200k,
            runtimePolicy: s296Policy,
            appThread: {
              id: ThreadId.make("thread-s296"),
              title: "S296",
              lineage: { relationshipToParent: null, parentThreadId: null },
            } as unknown as ProviderAdapter.ProviderAdapterV2TurnInput["appThread"],
          });
          yield* Queue.offer(s296Messages, {
            type: "result",
            subtype: "success",
            duration_ms: 5,
            duration_api_ms: 5,
            is_error: false,
            num_turns: 1,
            result: "continuation done",
            total_cost_usd: 0,
            usage: {
              input_tokens: 1200,
              output_tokens: 10,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
            modelUsage: {},
            permission_denials: [],
            uuid: "00000000-0000-4000-8000-000000000301",
            session_id: "native-thread-claude-ws-env",
          } as unknown as ClaudeSdk.SDKMessage);
          const s300MaxTokens = yield* Deferred.await(s300Turn2UsageSeen);
          assert.equal(s300MaxTokens, 1_000_000);
          assert.isFalse(s296ObservedMaxTokens.includes(200_000));
          yield* Fiber.interrupt(s296EventFiber);
        }).pipe(Effect.provide(adapterBaseLayer)),
      ),
  );

  it.effect(
    "covers R29 probe invalidation/mid-probe edit, tilde-home anchoring, remote-settings, container creds, dated catalog dedupe, and cross-worktree fork safety (S301–S327)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-r29-" });
          const userHome = path.join(root, "home");
          const wsDir = path.join(root, "ws");
          yield* fs.makeDirectory(userHome, { recursive: true });
          yield* fs.makeDirectory(wsDir, { recursive: true });
          const wsReal = yield* fs.realPath(wsDir);

          // S301: Account invalidation detaches in-flight workspace probes so an old-account
          // probe completing afterward cannot repopulate the cleared workspace route cache.
          const s301ProbeGate = yield* Deferred.make<void>();
          let s301ProbeCalls = 0;
          const s301Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            {
              probeEnv: { HOME: userHome, PATH: "/opt/bin" },
              probeWorkspaceModels: () => {
                const call = (s301ProbeCalls += 1);
                if (call === 1) {
                  return Deferred.await(s301ProbeGate).pipe(
                    Effect.as({
                      models: [
                        {
                          value: "us.anthropic.claude-sonnet-4-6-v1",
                          resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
                        },
                      ],
                    }),
                  );
                }
                return Effect.succeed({
                  models: [
                    {
                      value: "eu.anthropic.claude-sonnet-4-6-v1",
                      resolvedModel: "eu.anthropic.claude-sonnet-4-6-v1",
                    },
                  ],
                });
              },
            },
          );
          yield* s301Routes.settle;
          const s301OldFiber = yield* s301Routes
            .route(BUNDLED_CLAUDE_MODEL_CATALOG, wsReal, undefined, {
              HOME: userHome,
              PATH: "/opt/bin",
              CLAUDE_CODE_USE_BEDROCK: "1",
            })
            .pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* s301Routes.invalidate;
          yield* Deferred.succeed(s301ProbeGate, undefined);
          const s301OldResult = yield* Fiber.join(s301OldFiber);
          assert.isUndefined(
            s301OldResult.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
          );
          const s301NewResult = yield* s301Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { HOME: userHome, PATH: "/opt/bin", CLAUDE_CODE_USE_BEDROCK: "1" },
          );
          assert.equal(s301ProbeCalls, 2);
          assert.equal(
            s301NewResult.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "eu.anthropic.claude-sonnet-4-6-v1",
          );

          // S311: A mid-probe settings edit (A -> B) must not cache B's routes under A's key.
          const s311Home = path.join(root, "s311-home");
          yield* fs.makeDirectory(s311Home, { recursive: true });
          yield* fs.writeFileString(
            path.join(s311Home, "settings.json"),
            JSON.stringify({ availableModels: ["claude-sonnet-4-6"] }),
          );
          const s311KeyA = yield* resolveClaudeModelSettingsKey(
            ["project", "local"],
            wsReal,
            s311Home,
          );
          yield* fs.writeFileString(
            path.join(s311Home, "settings.json"),
            JSON.stringify({ availableModels: ["claude-opus-4-6"] }),
          );
          const s311KeyB = yield* resolveClaudeModelSettingsKey(
            ["project", "local"],
            wsReal,
            s311Home,
          );
          assert.isDefined(s311KeyA);
          assert.isDefined(s311KeyB);
          assert.notEqual(s311KeyA, s311KeyB);
          let s311ActiveKey = s311KeyA;
          let s311Probes = 0;
          const s311Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(s311ActiveKey),
            wsReal,
            {
              probeEnv: { HOME: userHome, PATH: "/opt/bin" },
              probeWorkspaceModels: () => {
                const call = (s311Probes += 1);
                if (call === 1) {
                  // Simulate an A -> B edit occurring while probe 1 is in flight:
                  s311ActiveKey = s311KeyB;
                  return Effect.succeed({
                    models: [{ value: "claude-opus-4-6", resolvedModel: "claude-opus-4-6" }],
                  });
                }
                return Effect.succeed({
                  models: [{ value: "claude-sonnet-4-6", resolvedModel: "claude-sonnet-4-6" }],
                });
              },
            },
          );
          yield* s311Routes.settle;
          // S311 + S330: Mid-probe A -> B edit discards probe 1 and retries under B's fresh key.
          const s311FirstResult = yield* s311Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { HOME: userHome, PATH: "/opt/bin" },
          );
          assert.equal(s311Probes, 2);
          assert.equal(
            s311FirstResult.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "claude-sonnet-4-6",
          );
          // Revert settings back to A: A must NOT have cached B's routes!
          s311ActiveKey = s311KeyA;
          const s311AfterRevert = yield* s311Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            { HOME: userHome, PATH: "/opt/bin" },
          );
          assert.equal(s311Probes, 3);
          assert.equal(
            s311AfterRevert.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "claude-sonnet-4-6",
          );

          // S309: `mergeClaudeProcessEnvironment` anchors relative host HOME before expanding
          // instance `CLAUDE_CONFIG_DIR=~/.claude-work`, preventing a workspace-relative path.
          const s309Merged = yield* mergeClaudeProcessEnvironment(
            { homePath: "", enabled: false },
            [{ name: "CLAUDE_CONFIG_DIR", value: "~/.claude-work", sensitive: false }],
            { HOME: ".rel-home-s309" },
          ).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, ".rel-home-s309"),
          );
          assert.equal(
            s309Merged.CLAUDE_CONFIG_DIR,
            path.resolve(".rel-home-s309", ".claude-work"),
          );

          // S322: AWS container credential selectors (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`)
          // contribute to the Bedrock auth fingerprint and trigger workspace discovery.
          let s322Probes = 0;
          const s322Routes = yield* makeClaudeCodeModelRoutes(
            () => Effect.succeed(NO_CLAUDE_MODEL_SETTINGS_KEY),
            wsReal,
            {
              probeEnv: {
                CLAUDE_CODE_USE_BEDROCK: "1",
                AWS_REGION: "us-east-1",
                AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/role-a",
              },
              probeWorkspaceModels: () => {
                s322Probes += 1;
                return Effect.succeed({
                  models: [
                    {
                      value: "eu.anthropic.claude-sonnet-4-6-v1",
                      resolvedModel: "eu.anthropic.claude-sonnet-4-6-v1",
                    },
                  ],
                });
              },
            },
          );
          yield* s322Routes.record([
            {
              value: "us.anthropic.claude-sonnet-4-6-v1",
              resolvedModel: "us.anthropic.claude-sonnet-4-6-v1",
            },
          ]);
          yield* s322Routes.settle;
          const s322Catalog = yield* s322Routes.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            {
              CLAUDE_CODE_USE_BEDROCK: "1",
              AWS_REGION: "us-east-1",
              AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/role-b",
            },
          );
          assert.equal(s322Probes, 1);
          assert.equal(
            s322Catalog.models.find((m) => m.model.slug === "claude-sonnet-4-6")?.apiModel,
            "eu.anthropic.claude-sonnet-4-6-v1",
          );

          // S324: Custom profile `remote-settings.json` changes invalidate the settings fingerprint.
          const s324Home = path.join(root, "s324-home");
          yield* fs.makeDirectory(s324Home, { recursive: true });
          const s324Before = yield* resolveClaudeModelSettingsKey(
            ["project", "local"],
            wsReal,
            s324Home,
          );
          yield* fs.writeFileString(
            path.join(s324Home, "remote-settings.json"),
            JSON.stringify({ availableModels: ["claude-sonnet-4-6"] }),
          );
          const s324After = yield* resolveClaudeModelSettingsKey(
            ["project", "local"],
            wsReal,
            s324Home,
          );
          assert.isDefined(s324Before);
          assert.isDefined(s324After);
          assert.notEqual(s324Before, s324After);

          // S321: Dated Bedrock IDs mapped to bundled catalog slugs are neither duplicated as
          // extra reported models nor treated as non-catalog gateway models.
          const s321Reported = claudeReportedModels(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            [],
            [
              {
                value: "global.anthropic.claude-opus-4-5-20251101-v1:0",
                resolvedModel: "global.anthropic.claude-opus-4-5-20251101-v1:0",
                displayName: "Opus 4.5 Bedrock",
                description: "",
              },
            ],
          );
          assert.deepEqual(s321Reported, { models: [], hasNonCatalogModels: false });

          // S323: `claudeQueryEnvironment` checks `CLAUDE_CODE_PROMPT_CACHE_TTL` case-insensitively
          // on Windows so a mixed-case override is not shadowed.
          const s323Env = ClaudeAdapterV2.claudeQueryEnvironment(
            { claude_code_prompt_cache_ttl: "1h" },
            {
              lineage: {
                relationshipToParent: "subagent",
                parentThreadId: null,
                rootThreadId: ThreadId.make("thread-s323-root"),
              },
            },
            "5m",
            false,
            true,
          );
          assert.isUndefined(s323Env.CLAUDE_CODE_PROMPT_CACHE_TTL);
          assert.equal(s323Env.claude_code_prompt_cache_ttl, "1h");

          // S315: `resolveClaudeModeAvailability` honors `--setting-sources project` and does not
          // read excluded user `settings.json`.
          const s315Home = path.join(root, "s315-home");
          yield* fs.makeDirectory(s315Home, { recursive: true });
          yield* fs.writeFileString(
            path.join(s315Home, "settings.json"),
            JSON.stringify({ permissions: { disableBypassPermissionsMode: "disable" } }),
          );
          const s315Availability = yield* ClaudeAdapterV2.resolveClaudeModeAvailability({
            settings: { ...DEFAULT_CLAUDE_SETTINGS, launchArgs: "--setting-sources project" },
            homePath: s315Home,
            customHome: true,
            cwd: wsReal,
            fileSystem: fs,
            path,
          }).pipe(Effect.provideService(HostProcess.HomeDirectory, userHome));
          assert.equal(s315Availability.bypassDisabled, false);

          // S304 + S314: Cross-worktree native fork with cwd-relative `CLAUDE_CONFIG_DIR`
          // fails cleanly so the caller starts a fresh native session with portable history
          // instead of writing a forked session into the source profile.
          const s314SourceWt = path.join(root, "s314-wt-src");
          const s314TargetWt = path.join(root, "s314-wt-dst");
          yield* fs.makeDirectory(s314SourceWt, { recursive: true });
          yield* fs.makeDirectory(s314TargetWt, { recursive: true });
          const s314Runner = makeCapturingQueryRunner();
          const s314Adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [
                { name: "CLAUDE_CONFIG_DIR", value: ".claude-profile", sensitive: false },
              ],
              config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "/opt/bin/claude" },
            },
            {},
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-s314-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, s314Runner.runner),
            Effect.provideService(HostProcess.Environment, { HOME: userHome, PATH: "/opt/bin" }),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, userHome),
          );
          const s314TargetPolicy = {
            cwd: s314TargetWt,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
          };
          const s314Session = yield* s314Adapter.openSession({
            threadId: ThreadId.make("thread-s314-dst"),
            providerSessionId: ProviderSessionId.make("session-s314-dst"),
            modelSelection: MODEL_SELECTION,
            runtimePolicy: s314TargetPolicy,
          });
          const s314SourceThread = yield* s314Session.ensureThread({
            threadId: ThreadId.make("thread-s314-src"),
            modelSelection: MODEL_SELECTION,
            runtimePolicy: { ...s314TargetPolicy, cwd: s314SourceWt },
          });
          const s314ForkExit = yield* Effect.exit(
            s314Session.forkThread({
              sourceProviderThread: s314SourceThread,
              sourceCwd: s314SourceWt,
              targetThreadId: ThreadId.make("thread-s314-dst"),
              runtimePolicy: s314TargetPolicy,
            }),
          );
          assert.isTrue(Exit.isFailure(s314ForkExit));
          if (Exit.isFailure(s314ForkExit)) {
            assert.include(String(s314ForkExit.cause), "cwd-relative CLAUDE_CONFIG_DIR");
            // S366: Cross-profile fork rejection is marked nonRetryable for immediate portable fallback.
            const err = Cause.squash(s314ForkExit.cause) as {
              readonly _tag?: string;
              readonly nonRetryable?: boolean;
            };
            assert.equal(err._tag, "ProviderAdapterForkThreadError");
            assert.equal(err.nonRetryable, true);
          }

          // S329 + S338: resolveClaudeModelSettingsTarget honors explicit absolute CLAUDE_CONFIG_DIR
          // from processEnv (e.g. title generation) and keeps customRemoteSettingsDir even when
          // `--setting-sources project` excludes `"user"`.
          const s329Target = resolveClaudeModelSettingsTarget({
            homePath: "",
            launchArgs: "--setting-sources project",
            processEnv: { CLAUDE_CONFIG_DIR: "/anchored/project-profile" },
            customHome: true,
            configDir: "/driver/default-profile",
            cwd: "/tmp/title-scratch",
            isWindows: false,
            resolvePosix: (base, rel) => path.resolve(base, rel),
          });
          assert.isUndefined(s329Target.customHomeDir);
          assert.equal(s329Target.customRemoteSettingsDir, "/anchored/project-profile");
          assert.equal(s329Target.profileRoot, "/anchored/project-profile");

          const s329WithUser = resolveClaudeModelSettingsTarget({
            homePath: "",
            processEnv: { CLAUDE_CONFIG_DIR: "/anchored/project-profile" },
            customHome: true,
            configDir: "/driver/default-profile",
            cwd: "/tmp/title-scratch",
            isWindows: false,
            resolvePosix: (base, rel) => path.resolve(base, rel),
          });
          assert.equal(s329WithUser.customHomeDir, "/anchored/project-profile");
          assert.isUndefined(s329WithUser.customRemoteSettingsDir);

          // S338 + S361: resolveClaudeModelSettingsKey includes custom-profile remote-settings.json
          // even when `"user"` is excluded, and changes key when `managedSourcesBehavior` changes.
          const s338Profile = path.join(root, "s338-profile");
          yield* fs.makeDirectory(s338Profile, { recursive: true });
          yield* fs.writeFileString(
            path.join(s338Profile, "remote-settings.json"),
            JSON.stringify({ managedSourcesBehavior: "first-wins" }),
          );
          const s361KeyFirstWins = yield* resolveClaudeModelSettingsKey(
            ["project"],
            wsReal,
            undefined,
            false,
            s338Profile,
            s338Profile,
          );
          yield* fs.writeFileString(
            path.join(s338Profile, "remote-settings.json"),
            JSON.stringify({ managedSourcesBehavior: "merge" }),
          );
          const s361KeyMerge = yield* resolveClaudeModelSettingsKey(
            ["project"],
            wsReal,
            undefined,
            false,
            s338Profile,
            s338Profile,
          );
          assert.isDefined(s361KeyFirstWins);
          assert.isDefined(s361KeyMerge);
          assert.notEqual(s361KeyFirstWins, s361KeyMerge);

          // S328 + S339 + S349 + S368:
          // - S349: record() discards host routes if invalidate() ran during settingsKey() read.
          // - S339: route() does not return old-account host routes if invalidate() ran mid-read.
          // - S368: POSIX `symlink/../creds` does not alias `creds` in AWS credential fingerprinting.
          let invalidateDuringRecord = false;
          let routesHandle!: Effect.Success<ReturnType<typeof makeClaudeCodeModelRoutes>>;
          routesHandle = yield* makeClaudeCodeModelRoutes(
            (targetCwd) =>
              Effect.gen(function* () {
                if (invalidateDuringRecord) {
                  invalidateDuringRecord = false;
                  yield* routesHandle.invalidate;
                }
                return `key:${targetCwd ?? "null"}`;
              }),
            wsReal,
            {
              probeEnv: {
                CLAUDE_CODE_USE_BEDROCK: "1",
                AWS_REGION: "us-east-1",
                AWS_SHARED_CREDENTIALS_FILE: "creds",
              },
              isWindows: false,
              probeWorkspaceModels: (_cwd, effectiveEnv) =>
                Effect.succeed({
                  models: [
                    {
                      value:
                        effectiveEnv.AWS_SHARED_CREDENTIALS_FILE === "link/../creds"
                          ? "us.anthropic.claude-sonnet-4-6-v1:0"
                          : "us.anthropic.claude-haiku-4-5-20251001-v1:0",
                    },
                  ],
                }),
            },
          );
          yield* routesHandle.settle;
          invalidateDuringRecord = true;
          yield* routesHandle.record(
            [{ value: "us.anthropic.claude-opus-4-6-v1:0" }],
            undefined,
            `key:${wsReal}`,
            true,
          );
          const s349Catalog = yield* routesHandle.route(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            wsReal,
            undefined,
            {
              CLAUDE_CODE_USE_BEDROCK: "1",
              AWS_REGION: "us-east-1",
              AWS_SHARED_CREDENTIALS_FILE: "link/../creds",
            },
          );
          const s368Sonnet = s349Catalog.models.find(
            (entry) => entry.model.slug === "claude-sonnet-4-6",
          );
          assert.equal(s368Sonnet?.apiModel, "us.anthropic.claude-sonnet-4-6-v1:0");

          // R34 #1: default bare POSIX `"claude"` with unchanged absolute PATH must NOT be
          // anchored as `<server cwd>/claude` — it stays bare `"claude"` (or resolves to the
          // real PATH hit without corrupting it against process.cwd()).
          const r34BinDir = path.join(root, "r34-bin");
          yield* fs.makeDirectory(r34BinDir, { recursive: true });
          const r34ClaudePath = path.join(r34BinDir, "claude");
          yield* fs.writeFileString(r34ClaudePath, "#!/bin/sh\nexit 0\n");
          yield* fs.chmod(r34ClaudePath, 0o755);
          const r34Opens = makeCapturingQueryRunner();
          const r34Adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
            {
              instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: "claude" },
            },
            {},
          ).pipe(
            Effect.provide(ServerConfig.layerTest(root, { prefix: "t3-claude-r34-cfg-" })),
            Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, r34Opens.runner),
            Effect.provideService(HostProcess.Environment, {
              HOME: "/home/host-user",
              PATH: r34BinDir,
            }),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, "/home/host-user"),
            Effect.provideService(WorkspaceEnvironmentService, {
              resolve: (request) =>
                Effect.succeed({
                  status: "ready",
                  source: "approved-local",
                  cwd: request.cwd,
                  baselineGeneration: request.baselineGeneration,
                  rcPath: `${request.cwd}/.envrc`,
                  generation: "gen-r34-same-path",
                  resolvedAtMs: 0,
                  delta: { WS_R34_ONLY: "1" },
                } satisfies WorkspaceEnvironmentResolution),
              ...unusedWorkspaceControl,
              resolveWithVerifiedBorrow: () => Effect.die("unused"),
              invalidate: () => Effect.void,
            }),
          );
          yield* openAndStartOneTurn(r34Adapter, wsReal, {
            threadId: ThreadId.make("thread-claude-r34-bare-posix"),
          });
          assert.equal(r34Opens.opens[0]!.options.pathToClaudeCodeExecutable, "claude");
        }).pipe(Effect.provide(adapterBaseLayer)),
      ),
  );
});
