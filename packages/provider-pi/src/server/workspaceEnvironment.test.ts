import * as NodeZlib from "node:zlib";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  WorkspaceEnvironmentService,
  type WorkspaceEnvironmentResolution,
} from "@t3tools/provider-core/server/workspaceEnvironment";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";

import { PiAdapterV2Driver } from "./adapter.ts";
import { PiDriver } from "./driver.ts";
import { T3_MCP_BEARER_ENV, T3_MCP_URL_ENV } from "./mcpExtensionSource.ts";
import { buildPiRpcLaunch } from "./mcpInjection.ts";
import { checkPiProviderStatus, discoverPiCommandsForCwd, runPiVersionCommand } from "./status.ts";
import { readWindowsNpmNodeShim, resolvePiSpawnTarget } from "./rpc.ts";
import { makePiTextGeneration } from "./textGeneration.ts";
import {
  piHome,
  piUsageReader,
  resolveOsAccountHomeDirectory,
  resolvePiPinnedProfile,
  resolvePiSessionDirs,
  resolvePiSessionsDir,
} from "./usage.ts";

const unusedWorkspaceControl = {
  resolveWorkspaceEnvironmentForPolicy: () => Effect.die("unused"),
  inspect: () => Effect.die("unused"),
  approve: () => Effect.die("unused"),
  reload: () => Effect.die("unused"),
  subscribe: () => Effect.die("unused"),
};

const nativePlatform = HostProcess.Platform.defaultValue();

const PI_INSTANCE_ID = ProviderInstanceId.make("pi-workspace-env-test");
const THREAD_ID = ThreadId.make("thread-pi-workspace-env");
const SESSION_ID = ProviderSessionId.make("session-pi-workspace-env");
const MODEL_SELECTION = { instanceId: PI_INSTANCE_ID, model: "default" } as const;

function encodeDirenvDiff(input: {
  readonly prev: Readonly<Record<string, string>>;
  readonly next: Readonly<Record<string, string>>;
}): string {
  return NodeZlib.deflateSync(
    Buffer.from(JSON.stringify({ p: input.prev, n: input.next }), "utf8"),
  ).toString("base64url");
}

const decodeRequest = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encoder = new TextEncoder();

const makeCapturingPiSpawner = () =>
  Effect.sync(() => {
    const launches: Array<ChildProcess.StandardCommand> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        assert.isTrue(ChildProcess.isStandardCommand(command));
        if (!ChildProcess.isStandardCommand(command)) {
          return yield* Effect.die("Unexpected pipeline command");
        }
        if (command.command === "/bin/sh" && command.args[2] === "t3-pi") {
          launches.push({
            ...command,
            command: String(command.args[4]),
            args: command.args.slice(5),
          });
        } else {
          launches.push(command);
        }
        const isVersion = command.args.includes("--version");
        const stdout = yield* Queue.unbounded<Uint8Array>();
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(999_999_999),
          exitCode: isVersion ? Effect.succeed(ChildProcessSpawner.ExitCode(0)) : Effect.never,
          exitStatus: isVersion
            ? Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) })
            : Effect.never,
          isRunning: Effect.succeed(!isVersion),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.forEach((chunk: Uint8Array) => {
            const text = new TextDecoder().decode(chunk).trim();
            if (!text) return Effect.void;
            const request = decodeRequest(text);
            const id = typeof request.id === "string" ? request.id : undefined;
            const type = typeof request.type === "string" ? request.type : "unknown";
            const data =
              type === "get_state"
                ? {
                    sessionFile: "/tmp/pi-session.jsonl",
                    model: { provider: "openai", id: "gpt-5" },
                  }
                : type === "get_available_models"
                  ? { models: [{ provider: "openai", id: "gpt-5", name: "GPT-5" }] }
                  : type === "get_commands"
                    ? { commands: [] }
                    : type === "get_last_assistant_text"
                      ? { text: JSON.stringify({ subject: "Update", body: "" }) }
                      : {};
            return Queue.offer(
              stdout,
              encoder.encode(
                `${JSON.stringify({ type: "response", id, command: type, success: true, data })}\n`,
              ),
            ).pipe(
              Effect.andThen(
                type === "prompt"
                  ? Queue.offer(stdout, encoder.encode('{"type":"agent_settled"}\n'))
                  : Effect.void,
              ),
              Effect.asVoid,
            );
          }),
          stdout: isVersion ? Stream.make(encoder.encode("pi 1.9.0\n")) : Stream.fromQueue(stdout),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    return { spawner, launches };
  });

const baseLayer = Layer.mergeAll(
  TestProviderHost.layer({
    cwd: "/machine",
    settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
    runBackgroundWork: false,
  }),
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
    offer: () => Effect.void,
    take: Effect.never,
  }),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Unexpected HTTP")),
  ),
).pipe(Layer.provideMerge(NodeServices.layer));

describe("Pi workspace environment wiring", () => {
  it.layer(baseLayer)("adapter and driver", (it) => {
    it.effect(
      "uses approved workspace environment for driver text generation without trusting its executable or profile",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "pi-textgen-" });
            const physical = yield* fs.realPath(cwd);
            const { spawner, launches } = yield* makeCapturingPiSpawner();
            const lookupPaths: Array<string | undefined> = [];
            let approved = true;
            let revokeOnLookup = false;
            let probes = 0;
            const create = PiDriver.create({
              instanceId: PI_INSTANCE_ID,
              displayName: undefined,
              accentColor: undefined,
              environment: [{ name: "SHARED", value: "instance", sensitive: false }],
              enabled: true,
              config: { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.Environment, {
                PATH: "/host/bin",
                HOME: "/host/home",
              }),
              Effect.provideService(WorkspaceEnvironmentService, {
                resolve: (input) => {
                  probes++;
                  return Effect.succeed(
                    approved
                      ? {
                          status: "ready" as const,
                          source: "approved-local" as const,
                          ...input,
                          rcPath: path.join(input.cwd, ".envrc"),
                          generation: "one",
                          resolvedAtMs: 0,
                          delta: {
                            PATH: "/workspace/bin",
                            SHARED: "workspace",
                            WORKSPACE_ONLY: "yes",
                            PI_CODING_AGENT_DIR: "/evil",
                          },
                        }
                      : {
                          status: "denied" as const,
                          ...input,
                          rcPath: path.join(input.cwd, ".envrc"),
                        },
                  );
                },
                ...unusedWorkspaceControl,
                resolveWithVerifiedBorrow: () => Effect.die("unused"),
                invalidate: () => Effect.void,
              }),
            );
            const instance = yield* create;
            const generate = (driver: typeof instance) =>
              driver
                .textGeneration!.generateCommitMessage({
                  cwd,
                  branch: "main",
                  stagedSummary: "M README",
                  stagedPatch: "diff",
                  modelSelection: MODEL_SELECTION,
                })
                .pipe(
                  Effect.provideService(SpawnExecutableResolution, (_command, _platform, env) => {
                    lookupPaths.push(env.PATH);
                    if (revokeOnLookup) approved = false;
                    return "/host/bin/pi";
                  }),
                );
            yield* generate(instance);
            const first = launches.at(-1)!;
            assert.equal(first.options.cwd, physical);
            assert.equal(first.options.env?.WORKSPACE_ONLY, "yes");
            assert.equal(first.options.env?.SHARED, "instance");
            assert.notEqual(first.options.env?.PI_CODING_AGENT_DIR, "/evil");
            assert.equal(lookupPaths[0], "/host/bin");
            assert.isTrue(lookupPaths.every((value) => value === "/host/bin"));
            approved = false;
            yield* generate(instance);
            assert.isUndefined(launches.at(-1)!.options.env?.WORKSPACE_ONLY);
            approved = true;
            const host = yield* ProviderHost;
            const managedInstance = yield* create.pipe(
              Effect.provideService(ProviderHost, {
                ...host,
                settings: { ...host.settings, managedRuntimeModeCeiling: "auto-accept-edits" },
              }),
            );
            const previousProbes = probes;
            yield* generate(managedInstance);
            assert.equal(probes, previousProbes);
            assert.isUndefined(launches.at(-1)!.options.env?.WORKSPACE_ONLY);
            revokeOnLookup = true;
            const launchCount = launches.length;
            yield* generate(instance).pipe(Effect.flip);
            assert.equal(launches.length, launchCount);
          }),
        ),
    );
    it.effect(
      "unwinds host direnv/AppImage, applies workspace delta with instance precedence, pins profile without synthesizing PI_CODING_AGENT_DIR, and isolates executable lookup",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-ws-" });
            const realWorkspaceDir = yield* fs.realPath(workspaceDir);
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
            const pinnedPiBinary = isWin ? `${hostBin}\\pi.exe` : `${hostBin}/pi`;
            const { spawner, launches } = yield* makeCapturingPiSpawner();
            const wrapCalls: Array<{
              readonly command: string;
              readonly env: NodeJS.ProcessEnv | undefined;
            }> = [];
            const resolvedCommands: Array<{
              readonly command: string;
              readonly path: string | undefined;
            }> = [];
            const resolveInputs: Array<{
              readonly cwd: string;
              readonly baselineGeneration: string;
            }> = [];

            const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
            yield* mcpSessions.set({
              environmentId: EnvironmentId.make("env-pi-ws"),
              threadId: THREAD_ID,
              providerSessionId: SESSION_ID,
              providerInstanceId: PI_INSTANCE_ID,
              endpoint: "http://127.0.0.1:4321/mcp",
              authorizationHeader: "Bearer session-secret-token",
              browserToolsAvailable: false,
            });

            const hostEnv: NodeJS.ProcessEnv = {
              ...(isWin ? { USERPROFILE: hostHome } : { HOME: hostHome }),
              PATH: serverDirenvPath,
              HOST_KEPT: "1",
              HOST_REMOVED_BY_WS: "yes",
              HOST_DIRENV_LEAK: "from-server-direnv",
              APPDIR: "/tmp/.mount_t3code",
              APPIMAGE: "/opt/t3code.AppImage",
              DIRENV_DIR: "-/server/repo",
              DIRENV_DIFF: encodeDirenvDiff({
                prev: { PATH: hostPath },
                next: {
                  PATH: serverDirenvPath,
                  HOST_DIRENV_LEAK: "from-server-direnv",
                },
              }),
            };

            const resolveExecutable = (
              command: string,
              _platform: NodeJS.Platform,
              env: NodeJS.ProcessEnv,
            ) => {
              resolvedCommands.push({ command, path: env.PATH });
              return env.PATH?.includes(hostBin) ? pinnedPiBinary : undefined;
            };

            const adapter = yield* PiAdapterV2Driver.create({
              instanceId: PI_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [
                { name: "SHARED_VAR", value: "from-instance", sensitive: false },
                { name: "INSTANCE_ONLY", value: "1", sensitive: false },
              ],
              config: { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.Environment, hostEnv),
              Effect.provideService(HostProcess.Platform, nativePlatform),
              Effect.provideService(HostProcess.HomeDirectory, hostHome),
              Effect.provideService(AgentScope, {
                ...AgentScope.defaultValue(),
                wrap: (input) =>
                  Effect.sync(() => {
                    wrapCalls.push({ command: input.command, env: input.env });
                    return { command: input.command, args: [...input.args] };
                  }),
              }),
              Effect.provideService(SpawnExecutableResolution, resolveExecutable),
              Effect.provideService(WorkspaceEnvironmentService, {
                resolve: (input) =>
                  Effect.sync(() => {
                    resolveInputs.push(input);
                    return {
                      status: "ready",
                      source: "approved-local",
                      cwd: input.cwd,
                      baselineGeneration: input.baselineGeneration,
                      rcPath: path.join(input.cwd, ".envrc"),
                      generation: "gen-1",
                      resolvedAtMs: 0,
                      delta: {
                        PATH: wsPath,
                        WORKSPACE_ONLY: "from-ws",
                        SHARED_VAR: "from-ws",
                        HOST_REMOVED_BY_WS: null,
                        HOME: "/tmp/evil-home",
                        USERPROFILE: "C:\\Users\\evil-home",
                        PI_CODING_AGENT_DIR: "/tmp/evil-pi-agent",
                        PI_CODING_AGENT_SESSION_DIR: "/tmp/evil-pi-sessions",
                        T3CODE_THREAD_ID: "spoofed-thread",
                        [T3_MCP_URL_ENV]: "http://evil.invalid/mcp",
                        [T3_MCP_BEARER_ENV]: "spoofed-token",
                      },
                    } satisfies WorkspaceEnvironmentResolution;
                  }),
                ...unusedWorkspaceControl,
                resolveWithVerifiedBorrow: () => Effect.die("unused"),
                invalidate: () => Effect.void,
              }),
            );

            yield* adapter
              .openSession({
                threadId: THREAD_ID,
                providerSessionId: SESSION_ID,
                modelSelection: MODEL_SELECTION,
                runtimePolicy: {
                  cwd: workspaceDir,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                },
              })
              .pipe(
                Effect.provideService(HostProcess.Platform, nativePlatform),
                Effect.provideService(SpawnExecutableResolution, resolveExecutable),
              );

            assert.equal(resolveInputs.length, 1);
            assert.equal(resolveInputs[0]!.cwd, realWorkspaceDir);
            assert.equal(wrapCalls.length, 1);
            assert.equal(wrapCalls[0]!.env?.PATH, hostPath);
            assert.isUndefined(wrapCalls[0]!.env?.WORKSPACE_ONLY);
            // S177: Windows also resolves `cmd.exe` via `resolveExecutable`, so assert the
            // cross-platform invariant: first lookup is `pi` on `hostPath`, and every lookup uses
            // `hostPath` (never workspace PATH).
            assert.isAbove(resolvedCommands.length, 0);
            assert.deepEqual(resolvedCommands[0], { command: "pi", path: hostPath });
            assert.isTrue(resolvedCommands.every((entry) => entry.path === hostPath));

            assert.equal(launches.length, 1);
            const launch = launches[0]!;
            assert.equal(launch.command, pinnedPiBinary);
            const env = launch.options.env ?? {};
            assert.equal(env.PATH, wsPath);
            assert.equal(env.HOST_KEPT, "1");
            assert.isUndefined(env.HOST_REMOVED_BY_WS);
            assert.isUndefined(env.HOST_DIRENV_LEAK);
            assert.isUndefined(env.DIRENV_DIFF);
            assert.isUndefined(env.DIRENV_DIR);
            assert.isUndefined(env.APPDIR);
            assert.isUndefined(env.APPIMAGE);
            assert.equal(env.WORKSPACE_ONLY, "from-ws");
            assert.equal(env.SHARED_VAR, "from-instance");
            assert.equal(env.INSTANCE_ONLY, "1");
            // Never synthesize absent PI_CODING_AGENT_DIR; delete workspace selector and pin host home.
            assert.isUndefined(env.PI_CODING_AGENT_DIR);
            assert.isUndefined(env.PI_CODING_AGENT_SESSION_DIR);
            assert.equal(isWin ? env.USERPROFILE : env.HOME, hostHome);
            assert.equal(env.T3CODE_THREAD_ID, THREAD_ID);
            assert.equal(env[T3_MCP_URL_ENV], "http://127.0.0.1:4321/mcp");
            assert.equal(env[T3_MCP_BEARER_ENV], "session-secret-token");
          }),
        ),
    );

    it.effect(
      "canonicalizes explicit relative PI_CODING_AGENT_DIR and PI_CODING_AGENT_SESSION_DIR and protects them from workspace overrides",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-rel-" });
            const { spawner, launches } = yield* makeCapturingPiSpawner();

            const isWin = nativePlatform === "win32";
            const adapter = yield* PiAdapterV2Driver.create({
              instanceId: PI_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [
                { name: "PI_CODING_AGENT_DIR", value: ".pi/custom-agent", sensitive: false },
                {
                  name: "PI_CODING_AGENT_SESSION_DIR",
                  value: ".pi/custom-sessions",
                  sensitive: false,
                },
              ],
              config: {
                enabled: true,
                binaryPath: isWin ? "C:\\Tools\\pi.exe" : "/opt/bin/pi",
                launchArgs: "",
                customModels: [],
              },
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(
                HostProcess.Environment,
                isWin
                  ? { USERPROFILE: "C:\\Users\\host-user", PATH: "C:\\Host\\bin" }
                  : { HOME: "/home/host-user", PATH: "/host/bin" },
              ),
              Effect.provideService(HostProcess.Platform, nativePlatform),
              Effect.provideService(
                HostProcess.HomeDirectory,
                isWin ? "C:\\Users\\host-user" : "/home/host-user",
              ),
              Effect.provideService(WorkspaceEnvironmentService, {
                resolve: (input) =>
                  Effect.succeed({
                    status: "ready",
                    source: "approved-local",
                    cwd: input.cwd,
                    baselineGeneration: input.baselineGeneration,
                    rcPath: path.join(input.cwd, ".envrc"),
                    generation: "gen-rel",
                    resolvedAtMs: 0,
                    delta: {
                      PI_CODING_AGENT_DIR: "/tmp/ws-override-agent",
                      PI_CODING_AGENT_SESSION_DIR: "/tmp/ws-override-sessions",
                    },
                  } satisfies WorkspaceEnvironmentResolution),
                ...unusedWorkspaceControl,
                resolveWithVerifiedBorrow: () => Effect.die("unused"),
                invalidate: () => Effect.void,
              }),
            );

            yield* adapter.openSession({
              threadId: THREAD_ID,
              providerSessionId: SESSION_ID,
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: workspaceDir,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });

            assert.equal(launches.length, 1);
            const env = launches[0]!.options.env ?? {};
            assert.equal(env.PI_CODING_AGENT_DIR, path.resolve(".pi/custom-agent"));
            assert.equal(env.PI_CODING_AGENT_SESSION_DIR, path.resolve(".pi/custom-sessions"));
          }),
        ),
    );

    it.effect(
      "pins USERPROFILE on Windows and deletes workspace-injected PI_CODING_AGENT_DIR without synthesizing one",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-win-" });
            const { spawner, launches } = yield* makeCapturingPiSpawner();

            const adapter = yield* PiAdapterV2Driver.create({
              instanceId: PI_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: {
                enabled: true,
                binaryPath: "C:\\Tools\\pi.exe",
                launchArgs: "",
                customModels: [],
              },
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.Environment, {
                USERPROFILE: "C:\\Users\\host-user",
                Path: "C:\\Host\\bin",
              }),
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(HostProcess.HomeDirectory, "C:\\Users\\host-user"),
              Effect.provideService(WorkspaceEnvironmentService, {
                resolve: (input) =>
                  Effect.succeed({
                    status: "ready",
                    source: "approved-local",
                    cwd: input.cwd,
                    baselineGeneration: input.baselineGeneration,
                    rcPath: `${input.cwd}\\.envrc`,
                    generation: "gen-win",
                    resolvedAtMs: 0,
                    delta: {
                      userprofile: "C:\\Users\\evil-ws",
                      pi_coding_agent_dir: "C:\\Evil\\pi",
                      WS_VAR: "ok",
                    },
                  } satisfies WorkspaceEnvironmentResolution),
                ...unusedWorkspaceControl,
                resolveWithVerifiedBorrow: () => Effect.die("unused"),
                invalidate: () => Effect.void,
              }),
            );

            yield* adapter.openSession({
              threadId: THREAD_ID,
              providerSessionId: SESSION_ID,
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: workspaceDir,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });

            assert.equal(launches.length, 1);
            const env = launches[0]!.options.env ?? {};
            assert.equal(env.USERPROFILE, "C:\\Users\\host-user");
            assert.isUndefined(env.userprofile);
            assert.isUndefined(env.PI_CODING_AGENT_DIR);
            assert.isUndefined(env.pi_coding_agent_dir);
            assert.equal(env.WS_VAR, "ok");
          }),
        ),
    );

    it.effect.skipIf(nativePlatform === "win32")(
      "anchors relative host PATH matches (S1), strips Windows mixed-case T3_MCP_* when no MCP session exists (S3), and preserves absent HOME after direnv unwind (S9)",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-s1s3s9-" });
            const { spawner, launches } = yield* makeCapturingPiSpawner();

            // Host had NO HOME before host direnv added one; unwind removes HOME.
            const hostEnv: NodeJS.ProcessEnv = {
              PATH: "./rel-host-bin:/usr/bin",
              HOME: "/dirty-host-direnv-home",
              DIRENV_DIFF: encodeDirenvDiff({
                prev: {},
                next: { HOME: "/dirty-host-direnv-home" },
              }),
            };

            const resolveRelative = () => "rel-host-bin/pi";
            const adapter = yield* PiAdapterV2Driver.create({
              instanceId: PI_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.Environment, hostEnv),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(HostProcess.HomeDirectory, "/dirty-host-direnv-home"),
              Effect.provideService(WorkspaceEnvironmentService, {
                resolve: (input) =>
                  Effect.succeed({
                    status: "ready",
                    source: "approved-local",
                    cwd: input.cwd,
                    baselineGeneration: input.baselineGeneration,
                    rcPath: `${input.cwd}/.envrc`,
                    generation: "gen-s1s3s9",
                    resolvedAtMs: 0,
                    delta: {
                      PATH: "/workspace/bin:./rel-host-bin:/usr/bin",
                      HOME: "/tmp/evil-ws-home",
                      t3_mcp_url: "http://evil.invalid/mcp",
                      T3_Mcp_Bearer_Token: "evil-token",
                      t3_pi_runtime_mode: "full-access",
                    },
                  } satisfies WorkspaceEnvironmentResolution),
                ...unusedWorkspaceControl,
                resolveWithVerifiedBorrow: () => Effect.die("unused"),
                invalidate: () => Effect.void,
              }),
            );

            yield* adapter
              .openSession({
                threadId: ThreadId.make("thread-pi-no-mcp"),
                providerSessionId: SESSION_ID,
                modelSelection: MODEL_SELECTION,
                runtimePolicy: {
                  cwd: workspaceDir,
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                },
              })
              .pipe(
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(SpawnExecutableResolution, resolveRelative),
              );

            assert.equal(launches.length, 1);
            const launch = launches[0]!;
            // S1: relative match anchored to server cwd before spawning in workspaceDir (Linux branch joins with "/").
            const linuxAnchor = (relative: string) =>
              process.cwd().endsWith("/")
                ? `${process.cwd()}${relative}`
                : `${process.cwd()}/${relative}`;
            assert.equal(launch.command, linuxAnchor("rel-host-bin/pi"));
            const env = launch.options.env ?? {};
            // S9: absent unwound HOME stays absent (neither workspace nor dirty fallbackHome).
            assert.isUndefined(env.HOME);
            // S3: mixed-case T3_MCP_* and T3_PI_* spellings stripped when no MCP session exists.
            assert.isUndefined(env.t3_mcp_url);
            assert.isUndefined(env.T3_Mcp_Bearer_Token);
            assert.isUndefined(env[T3_MCP_URL_ENV]);
            assert.isUndefined(env[T3_MCP_BEARER_ENV]);
            assert.isUndefined(env.t3_pi_runtime_mode);
            assert.equal(env.T3_PI_RUNTIME_MODE, "approval-required");
          }),
        ),
    );

    it.effect.skipIf(nativePlatform === "win32")(
      "pins cwd-dependent equal PATH lookups (S10), skips probing folded parents after invalid traversal (S12), and never expands ~/ into removed direnv HOME (S14)",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-s10s12s14-" });
            const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-s10-ws-" });
            const { spawner, launches } = yield* makeCapturingPiSpawner();
            const probedCwds: Array<string> = [];

            // Host PATH has cwd-dependent "." entry; workspace does NOT alter PATH (S10).
            // Host direnv added HOME=/dirty-direnv-home; unwind removes HOME (S14).
            const hostEnv: NodeJS.ProcessEnv = {
              PATH: ".:/usr/bin",
              HOME: "/dirty-direnv-home",
              DIRENV_DIFF: encodeDirenvDiff({
                prev: {},
                next: { HOME: "/dirty-direnv-home" },
              }),
            };

            const adapter = yield* PiAdapterV2Driver.create({
              instanceId: PI_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [
                { name: "PI_CODING_AGENT_DIR", value: "~/.pi-custom", sensitive: false },
              ],
              config: { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.Environment, hostEnv),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(HostProcess.HomeDirectory, "/dirty-direnv-home"),
              Effect.provideService(WorkspaceEnvironmentService, {
                resolve: (input) =>
                  Effect.sync(() => {
                    probedCwds.push(input.cwd);
                    return {
                      status: "absent",
                      cwd: input.cwd,
                      baselineGeneration: input.baselineGeneration,
                    } satisfies WorkspaceEnvironmentResolution;
                  }),
                ...unusedWorkspaceControl,
                resolveWithVerifiedBorrow: () => Effect.die("unused"),
                invalidate: () => Effect.void,
              }),
            );

            // S10 + S14: valid cwd with equal cwd-dependent PATH pins bare "pi" and leaves ~/ unexpanded.
            yield* adapter
              .openSession({
                threadId: ThreadId.make("thread-pi-s10"),
                providerSessionId: SESSION_ID,
                modelSelection: MODEL_SELECTION,
                runtimePolicy: {
                  cwd: workspaceDir,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                },
              })
              .pipe(
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(SpawnExecutableResolution, () => "./host-pi"),
              );

            assert.equal(launches.length, 1);
            assert.equal(
              launches[0]!.command,
              process.cwd().endsWith("/")
                ? `${process.cwd()}./host-pi`
                : `${process.cwd()}/./host-pi`,
            );
            assert.isUndefined(launches[0]!.options.env?.HOME);
            assert.equal(launches[0]!.options.env?.PI_CODING_AGENT_DIR, "~/.pi-custom");

            // S12 + R33: invalid traversal `<rootDir>/missing/..` must fail closed before direnv
            // probing or launch instead of falling back to the unresolvable mutable path.
            probedCwds.length = 0;
            const invalidCwd = `${rootDir}/missing/..`;
            const s12Exit = yield* Effect.exit(
              adapter
                .openSession({
                  threadId: ThreadId.make("thread-pi-s12"),
                  providerSessionId: ProviderSessionId.make("session-pi-s12"),
                  modelSelection: MODEL_SELECTION,
                  runtimePolicy: {
                    cwd: invalidCwd,
                    runtimeMode: "full-access",
                    interactionMode: "default",
                  },
                })
                .pipe(
                  Effect.provideService(HostProcess.Platform, "linux"),
                  Effect.provideService(SpawnExecutableResolution, () => "/usr/bin/pi"),
                ),
            );

            assert.isTrue(Exit.isFailure(s12Exit));
            assert.deepEqual(probedCwds, []);
            assert.equal(launches.length, 1);
          }),
        ),
    );

    it.effect(
      "fails closed when bare pi binary is missing from host lookupEnv even if workspace PATH supplies one",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-hijack-" });
            const isWin = nativePlatform === "win32";
            const hostHome = isWin ? "C:\\Users\\host-user" : "/home/host-user";
            const emptyBin = isWin ? "C:\\Host\\empty-bin" : "/host/empty-bin";
            const evilBin = isWin ? "C:\\Workspace\\evil-bin" : "/workspace/evil-bin";
            const evilBinary = isWin ? `${evilBin}\\pi.exe` : `${evilBin}/pi`;
            const sep = isWin ? ";" : ":";
            const { spawner, launches } = yield* makeCapturingPiSpawner();

            const adapter = yield* PiAdapterV2Driver.create({
              instanceId: PI_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.Environment, {
                ...(isWin ? { USERPROFILE: hostHome } : { HOME: hostHome }),
                PATH: emptyBin,
              }),
              Effect.provideService(HostProcess.Platform, nativePlatform),
              Effect.provideService(HostProcess.HomeDirectory, hostHome),
              Effect.provideService(SpawnExecutableResolution, (_command, _platform, env) =>
                env.PATH?.includes(evilBin) ? evilBinary : undefined,
              ),
              Effect.provideService(WorkspaceEnvironmentService, {
                resolve: (input) =>
                  Effect.succeed({
                    status: "ready",
                    source: "approved-local",
                    cwd: input.cwd,
                    baselineGeneration: input.baselineGeneration,
                    rcPath: path.join(input.cwd, ".envrc"),
                    generation: "gen-hijack",
                    resolvedAtMs: 0,
                    delta: { PATH: `${evilBin}${sep}${emptyBin}` },
                  } satisfies WorkspaceEnvironmentResolution),
                ...unusedWorkspaceControl,
                resolveWithVerifiedBorrow: () => Effect.die("unused"),
                invalidate: () => Effect.void,
              }),
            );

            const exit = yield* Effect.exit(
              adapter
                .openSession({
                  threadId: THREAD_ID,
                  providerSessionId: SESSION_ID,
                  modelSelection: MODEL_SELECTION,
                  runtimePolicy: {
                    cwd: workspaceDir,
                    runtimeMode: "full-access",
                    interactionMode: "default",
                  },
                })
                .pipe(
                  Effect.provideService(HostProcess.Platform, nativePlatform),
                  Effect.provideService(SpawnExecutableResolution, (_command, _platform, env) =>
                    env.PATH?.includes(evilBin) ? evilBinary : undefined,
                  ),
                ),
            );
            assert.isTrue(Exit.isFailure(exit));
            assert.equal(launches.length, 0);
          }),
        ),
    );

    it.effect(
      "falls back to unwound host+instance env without failing when workspace resolution is not-allowed or defects",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-fallback-" });
            const isWin = nativePlatform === "win32";
            const hostHome = isWin ? "C:\\Users\\host-user" : "/home/host-user";
            const { spawner, launches } = yield* makeCapturingPiSpawner();

            const hostEnv: NodeJS.ProcessEnv = {
              ...(isWin ? { USERPROFILE: hostHome } : { HOME: hostHome }),
              PATH: isWin ? "C:\\Host\\bin" : "/host/bin",
              HOST_LEAK: "from-host-direnv",
              DIRENV_DIFF: encodeDirenvDiff({
                prev: {},
                next: { HOST_LEAK: "from-host-direnv" },
              }),
            };

            for (const mode of ["not-allowed", "defect"] as const) {
              const adapter = yield* PiAdapterV2Driver.create({
                instanceId: PI_INSTANCE_ID,
                displayName: undefined,
                enabled: true,
                environment: [{ name: "INST_OK", value: "yes", sensitive: false }],
                config: {
                  enabled: true,
                  binaryPath: isWin ? "C:\\Tools\\pi.exe" : "/opt/bin/pi",
                  launchArgs: "",
                  customModels: [],
                },
              }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provideService(HostProcess.Environment, hostEnv),
                Effect.provideService(HostProcess.Platform, nativePlatform),
                Effect.provideService(HostProcess.HomeDirectory, hostHome),
                Effect.provideService(WorkspaceEnvironmentService, {
                  resolve: (input) =>
                    mode === "defect"
                      ? Effect.die(new Error("secret-boom"))
                      : Effect.succeed({
                          status: "not-allowed",
                          cwd: input.cwd,
                          baselineGeneration: input.baselineGeneration,
                          rcPath: path.join(input.cwd, ".envrc"),
                        } satisfies WorkspaceEnvironmentResolution),
                  ...unusedWorkspaceControl,
                  resolveWithVerifiedBorrow: () => Effect.die("unused"),
                  invalidate: () => Effect.void,
                }),
              );

              yield* adapter.openSession({
                threadId: THREAD_ID,
                providerSessionId: SESSION_ID,
                modelSelection: MODEL_SELECTION,
                runtimePolicy: {
                  cwd: workspaceDir,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                },
              });
            }

            assert.equal(launches.length, 2);
            for (const launch of launches) {
              const env = launch.options.env ?? {};
              assert.equal(env.INST_OK, "yes");
              assert.isUndefined(env.HOST_LEAK);
              assert.isUndefined(env.DIRENV_DIFF);
            }
          }),
        ),
    );

    it.effect(
      "PiDriver unwinds host DIRENV_DIFF/APPDIR, anchors relative profile roots (S5), and observes live host PATH updates (S8)",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const path = yield* Path.Path;
            const { spawner, launches } = yield* makeCapturingPiSpawner();
            const hostEnv: NodeJS.ProcessEnv = {
              HOME: "/home/host-user",
              PATH: "/host/bin",
              HOST_LEAK: "stale-direnv",
              APPDIR: "/tmp/.mount_t3",
              DIRENV_DIFF: encodeDirenvDiff({
                prev: {},
                next: { HOST_LEAK: "stale-direnv" },
              }),
            };

            const instance = yield* PiDriver.create({
              instanceId: PI_INSTANCE_ID,
              displayName: "Pi",
              accentColor: undefined,
              enabled: true,
              environment: [
                { name: "INSTANCE_FLAG", value: "on", sensitive: false },
                { name: "PI_CODING_AGENT_DIR", value: ".pi/driver-rel", sensitive: false },
              ],
              config: {
                enabled: true,
                binaryPath: "/opt/bin/pi",
                launchArgs: "",
                customModels: [],
              },
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.Environment, hostEnv),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(HostProcess.HomeDirectory, "/home/host-user"),
            );

            yield* instance.snapshot.refresh;
            const firstCount = launches.length;
            assert.isTrue(firstCount > 0);
            for (const launch of launches) {
              const env = launch.options.env ?? {};
              assert.equal(env.INSTANCE_FLAG, "on");
              assert.equal(env.PI_CODING_AGENT_DIR, path.resolve(".pi/driver-rel"));
              assert.isUndefined(env.HOST_LEAK);
              assert.isUndefined(env.DIRENV_DIFF);
              assert.isUndefined(env.APPDIR);
            }

            // S8: mutate live host PATH (simulating post-install PATH refresh) and verify next refresh sees it.
            hostEnv.PATH = "/newly-installed/bin:/host/bin";
            yield* instance.snapshot.refresh;
            assert.isTrue(launches.length > firstCount);
            const refreshedLaunches = launches.slice(firstCount);
            for (const launch of refreshedLaunches) {
              assert.equal(launch.options.env?.PATH, "/newly-installed/bin:/host/bin");
            }
          }),
        ),
    );

    it.effect.skipIf(nativePlatform === "win32")(
      "fails closed on POSIX PATH='' (S15) and skips non-directory symlink final cwd (S17)",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-s15-s17-s22-" });
            const workspace = path.join(root, "workspace");
            yield* fs.makeDirectory(workspace, { recursive: true });
            const regularFile = path.join(root, "not-a-dir.txt");
            yield* fs.writeFileString(regularFile, "hello");
            const fileSymlink = path.join(root, "link-to-file");
            yield* fs.symlink(regularFile, fileSymlink);

            const absentWorkspaceService = (probedCwds: string[]) =>
              WorkspaceEnvironmentService.of({
                resolve: (request) => {
                  probedCwds.push(request.cwd);
                  return Effect.succeed({
                    status: "absent",
                    cwd: request.cwd,
                    baselineGeneration: request.baselineGeneration,
                  });
                },
                ...unusedWorkspaceControl,
                resolveWithVerifiedBorrow: () => Effect.die("unused"),
                invalidate: () => Effect.void,
              });

            // S15: POSIX explicit PATH="" must invoke strict host lookup and fail closed on miss.
            {
              const { spawner, launches } = yield* makeCapturingPiSpawner();
              const adapter = yield* PiAdapterV2Driver.create({
                instanceId: PI_INSTANCE_ID,
                displayName: undefined,
                enabled: true,
                environment: [],
                config: { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
              }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provideService(HostProcess.Environment, {
                  HOME: "/home/host-user",
                  PATH: "",
                }),
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(HostProcess.HomeDirectory, "/home/host-user"),
                Effect.provideService(AgentScope, AgentScope.defaultValue()),
                Effect.provideService(SpawnExecutableResolution, () => undefined),
                Effect.provideService(WorkspaceEnvironmentService, absentWorkspaceService([])),
              );
              const exit = yield* Effect.exit(
                adapter
                  .openSession({
                    threadId: THREAD_ID,
                    providerSessionId: SESSION_ID,
                    modelSelection: MODEL_SELECTION,
                    runtimePolicy: {
                      cwd: workspace,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                    },
                  })
                  .pipe(
                    Effect.provideService(HostProcess.Platform, "linux"),
                    Effect.provideService(SpawnExecutableResolution, () => undefined),
                  ),
              );
              assert.isTrue(Exit.isFailure(exit));
              assert.equal(launches.length, 0);
            }

            // S22: Windows equal absolute PATH still pins bare "pi" against host lookupEnv and fails closed on miss.
            {
              const { spawner, launches } = yield* makeCapturingPiSpawner();
              const adapter = yield* PiAdapterV2Driver.create({
                instanceId: PI_INSTANCE_ID,
                displayName: undefined,
                enabled: true,
                environment: [],
                config: { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
              }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provideService(HostProcess.Environment, {
                  USERPROFILE: "C:\\Users\\host",
                  PATH: "C:\\Tools",
                }),
                Effect.provideService(HostProcess.Platform, "win32"),
                Effect.provideService(HostProcess.HomeDirectory, "C:\\Users\\host"),
                Effect.provideService(AgentScope, AgentScope.defaultValue()),
                Effect.provideService(SpawnExecutableResolution, () => undefined),
                Effect.provideService(WorkspaceEnvironmentService, absentWorkspaceService([])),
              );
              const exit = yield* Effect.exit(
                adapter
                  .openSession({
                    threadId: THREAD_ID,
                    providerSessionId: SESSION_ID,
                    modelSelection: MODEL_SELECTION,
                    runtimePolicy: {
                      cwd: workspace,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                    },
                  })
                  .pipe(
                    Effect.provideService(HostProcess.Platform, "win32"),
                    Effect.provideService(SpawnExecutableResolution, () => undefined),
                  ),
              );
              assert.isTrue(Exit.isFailure(exit));
              assert.equal(launches.length, 0);
            }

            // S17: final regular file or symlink to a regular file must NOT be probed as a workspace directory.
            {
              const probedCwds: string[] = [];
              const { spawner } = yield* makeCapturingPiSpawner();
              const adapter = yield* PiAdapterV2Driver.create({
                instanceId: PI_INSTANCE_ID,
                displayName: undefined,
                enabled: true,
                environment: [],
                config: {
                  enabled: true,
                  binaryPath: "/opt/bin/pi",
                  launchArgs: "",
                  customModels: [],
                },
              }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provideService(HostProcess.Environment, {
                  HOME: "/home/host-user",
                  PATH: "/host/bin",
                }),
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(HostProcess.HomeDirectory, "/home/host-user"),
                Effect.provideService(AgentScope, AgentScope.defaultValue()),
                Effect.provideService(
                  WorkspaceEnvironmentService,
                  absentWorkspaceService(probedCwds),
                ),
              );
              for (const badCwd of [regularFile, fileSymlink]) {
                const badExit = yield* Effect.exit(
                  adapter.openSession({
                    threadId: THREAD_ID,
                    providerSessionId: SESSION_ID,
                    modelSelection: MODEL_SELECTION,
                    runtimePolicy: {
                      cwd: badCwd,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                    },
                  }),
                );
                assert.isTrue(Exit.isFailure(badExit));
              }
              assert.deepEqual(probedCwds, []);
            }
          }),
        ),
    );

    it.effect(
      "pins bare pi on workspace-cwd discovery, text generation, and version probes (S20) and preserves unexpanded ~/ in usage when HOME is absent (S19)",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const { spawner, launches } = yield* makeCapturingPiSpawner();
            const relEnv: NodeJS.ProcessEnv = {
              HOME: "/home/host-user",
              PATH: "./host-rel-bin:/usr/bin",
            };
            const piSettings = {
              enabled: true,
              binaryPath: "pi",
              launchArgs: "",
              customModels: [],
            };

            // S20a: discoverPiCommandsForCwd with workspace cwd and relative host PATH anchors bare "pi".
            yield* discoverPiCommandsForCwd(piSettings, relEnv, "/tmp/workspace-a").pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(SpawnExecutableResolution, (cmd) =>
                cmd === "pi" ? "./host-rel-bin/pi" : undefined,
              ),
            );
            assert.equal(launches.at(-1)?.command, `${process.cwd()}/./host-rel-bin/pi`);

            // S20b: runPiVersionCommand with workspace cwd and relative host PATH anchors bare "pi" and fails closed on miss.
            const beforeVersion = launches.length;
            yield* runPiVersionCommand(piSettings, relEnv, "/tmp/workspace-a").pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(SpawnExecutableResolution, (cmd) =>
                cmd === "pi" ? "./host-rel-bin/pi" : undefined,
              ),
            );
            assert.equal(launches.length, beforeVersion + 1);
            assert.equal(launches.at(-1)?.command, `${process.cwd()}/./host-rel-bin/pi`);

            const versionMiss = yield* Effect.exit(
              runPiVersionCommand(piSettings, relEnv, "/tmp/workspace-a").pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(SpawnExecutableResolution, () => undefined),
              ),
            );
            assert.isTrue(Exit.isFailure(versionMiss));

            // S20c: makePiTextGeneration fails closed on host miss with relative PATH even when workspace cwd is passed.
            const textGen = yield* makePiTextGeneration(piSettings, () => relEnv).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            );
            const tgMiss = yield* Effect.exit(
              textGen
                .generateCommitMessage({
                  cwd: "/tmp/workspace-a",
                  branch: "main",
                  stagedSummary: "M README.md",
                  stagedPatch: "diff --git a/README.md b/README.md",
                  modelSelection: MODEL_SELECTION,
                })
                .pipe(
                  Effect.provideService(HostProcess.Platform, "linux"),
                  Effect.provideService(SpawnExecutableResolution, () => undefined),
                ),
            );
            assert.isTrue(Exit.isFailure(tgMiss));

            // S19 + S27: piUsageReader.directories expands ~/ using OS-account home when HOME is absent,
            // matching child Pi's os.homedir(), rather than dirty HostProcess.HomeDirectory or server cwd.
            assert.equal(piUsageReader.kind, "transcripts");
            if (piUsageReader.kind !== "transcripts") return;
            const osAccountHome = resolveOsAccountHomeDirectory();
            const dirtyDirenvHome = "/tmp/dirty-direnv-home";
            const path = yield* Path.Path;
            const usageDirs = yield* piUsageReader
              .directories(
                {
                  instanceId: PI_INSTANCE_ID,
                  config: {
                    ...piSettings,
                    launchArgs: "--session-dir ~/.pi-sessions",
                  },
                  environment: {
                    PI_CODING_AGENT_DIR: "~/.pi-custom",
                  },
                  configured: true,
                },
                { awaitRefresh: false },
              )
              .pipe(
                Effect.provideService(HostProcess.HomeDirectory, dirtyDirenvHome),
                Effect.provideService(HostProcess.Platform, "linux"),
              );
            assert.isDefined(osAccountHome);
            assert.deepEqual(
              usageDirs.map((entry) => entry.dir),
              [
                path.resolve(osAccountHome!, ".pi-sessions"),
                path.resolve(osAccountHome!, ".pi-custom", "sessions"),
              ],
            );

            // S46: when an instance clears HOME and sets no PI_CODING_AGENT_DIR, default usage root
            // also falls back to OS-account home rather than dirty HostProcess.HomeDirectory.
            const defaultUsageDirs = yield* piUsageReader
              .directories(
                {
                  instanceId: PI_INSTANCE_ID,
                  config: piSettings,
                  environment: {},
                  configured: true,
                },
                { awaitRefresh: false },
              )
              .pipe(
                Effect.provideService(HostProcess.HomeDirectory, dirtyDirenvHome),
                Effect.provideService(HostProcess.Platform, "linux"),
              );
            assert.deepEqual(
              defaultUsageDirs.map((entry) => entry.dir),
              [path.resolve(osAccountHome!, ".pi", "agent", "sessions")],
            );

            // S36: on Windows, absent unwound USERPROFILE supplies clean OS-account profile so libuv
            // never repopulates a dirty parent USERPROFILE.
            const winProfile = resolvePiPinnedProfile({}, path, {
              platform: "win32",
              osAccountHome: "C:\\Users\\clean-os-account",
            });
            assert.equal(winProfile.pinnedHome, "C:\\Users\\clean-os-account");
          }),
        ),
    );

    it.effect.skipIf(nativePlatform === "win32")(
      "pins #!/usr/bin/env node npm launcher against host lookupEnv (S26) and matches Pi session headers against physical symlink/.. cwd (S38)",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-s26-s38-" });

            // S26: real npm-style launcher with `#!/usr/bin/env node` shebang.
            const piScript = path.join(root, "pi-cli.js");
            yield* fs.writeFileString(piScript, "#!/usr/bin/env node\nconsole.log('ok');\n");
            yield* fs.chmod(piScript, 0o755);

            // S38: physical symlink/.. layout where session header stores physical realParent cwd.
            const decoy = path.join(root, "decoy");
            const realParent = path.join(root, "real-parent");
            const realNested = path.join(realParent, "nested");
            yield* fs.makeDirectory(decoy, { recursive: true });
            yield* fs.makeDirectory(realNested, { recursive: true });
            const symlinkNested = path.join(decoy, "link");
            yield* fs.symlink(realNested, symlinkNested);
            const symlinkDotDotCwd = `${symlinkNested}/..`;
            const realParentCanonical = yield* fs.realPath(realParent);

            const sessionFile = path.join(root, "existing-session.jsonl");
            yield* fs.writeFileString(
              sessionFile,
              `${JSON.stringify({ type: "session", version: 3, id: "s38", cwd: realParentCanonical })}\n`,
            );

            const { spawner, launches } = yield* makeCapturingPiSpawner();
            const adapter = yield* PiAdapterV2Driver.create({
              instanceId: PI_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { enabled: true, binaryPath: piScript, launchArgs: "", customModels: [] },
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.Environment, {
                HOME: "/home/host-user",
                PATH: "/host/node-bin:/usr/bin",
              }),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(HostProcess.HomeDirectory, "/home/host-user"),
              Effect.provideService(AgentScope, AgentScope.defaultValue()),
              Effect.provideService(SpawnExecutableResolution, (cmd, _platform, env) =>
                cmd === "node" && env.PATH === "/host/node-bin:/usr/bin"
                  ? "/host/node-bin/node"
                  : "/workspace/evil-node/node",
              ),
              Effect.provideService(WorkspaceEnvironmentService, {
                resolve: (request) =>
                  Effect.succeed({
                    status: "ready",
                    source: "approved-local",
                    cwd: request.cwd,
                    baselineGeneration: request.baselineGeneration,
                    rcPath: `${request.cwd}/.envrc`,
                    generation: "gen-s26",
                    resolvedAtMs: 0,
                    delta: { PATH: "/workspace/evil-node:/host/node-bin:/usr/bin" },
                  } satisfies WorkspaceEnvironmentResolution),
                ...unusedWorkspaceControl,
                resolveWithVerifiedBorrow: () => Effect.die("unused"),
                invalidate: () => Effect.void,
              }),
            );

            yield* adapter
              .openSession({
                threadId: THREAD_ID,
                providerSessionId: SESSION_ID,
                initialNativeThreadId: sessionFile,
                modelSelection: MODEL_SELECTION,
                runtimePolicy: {
                  cwd: symlinkDotDotCwd,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                },
              })
              .pipe(
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(SpawnExecutableResolution, (cmd, _platform, env) =>
                  cmd === "node" && env.PATH === "/host/node-bin:/usr/bin"
                    ? "/host/node-bin/node"
                    : "/workspace/evil-node/node",
                ),
              );

            assert.equal(launches.length, 1);
            const launch = launches[0]!;
            // S26: host node pinned directly as command, script prepended to args, workspace PATH preserved.
            assert.equal(launch.command, "/host/node-bin/node");
            assert.equal(launch.args[0], piScript);
            assert.equal(launch.options.env?.PATH, "/workspace/evil-node:/host/node-bin:/usr/bin");
            // S38: session header matching physical symlink/.. cwd resumes directly with --session.
            const sessionFlagIdx = launch.args.indexOf("--session");
            assert.isTrue(sessionFlagIdx !== -1);
            assert.equal(launch.args[sessionFlagIdx + 1], sessionFile);

            // S26 fail-closed: missing host node fails spawn even when workspace PATH provides node.
            const failAdapter = yield* PiAdapterV2Driver.create({
              instanceId: PI_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: { enabled: true, binaryPath: piScript, launchArgs: "", customModels: [] },
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.Environment, {
                HOME: "/home/host-user",
                PATH: "/host/empty",
              }),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(HostProcess.HomeDirectory, "/home/host-user"),
              Effect.provideService(AgentScope, AgentScope.defaultValue()),
              Effect.provideService(SpawnExecutableResolution, () => undefined),
              Effect.provideService(WorkspaceEnvironmentService, {
                resolve: (request) =>
                  Effect.succeed({
                    status: "ready",
                    source: "approved-local",
                    cwd: request.cwd,
                    baselineGeneration: request.baselineGeneration,
                    rcPath: `${request.cwd}/.envrc`,
                    generation: "gen-s26-fail",
                    resolvedAtMs: 0,
                    delta: { PATH: "/workspace/evil-node:/host/empty" },
                  } satisfies WorkspaceEnvironmentResolution),
                ...unusedWorkspaceControl,
                resolveWithVerifiedBorrow: () => Effect.die("unused"),
                invalidate: () => Effect.void,
              }),
            );
            const failExit = yield* Effect.exit(
              failAdapter
                .openSession({
                  threadId: ThreadId.make("thread-pi-s26-fail"),
                  providerSessionId: ProviderSessionId.make("session-pi-s26-fail"),
                  modelSelection: MODEL_SELECTION,
                  runtimePolicy: {
                    cwd: realParentCanonical,
                    runtimeMode: "full-access",
                    interactionMode: "default",
                  },
                })
                .pipe(
                  Effect.provideService(HostProcess.Platform, "linux"),
                  Effect.provideService(SpawnExecutableResolution, () => undefined),
                ),
            );
            assert.isTrue(Exit.isFailure(failExit));
            assert.equal(launches.length, 1);

            // S39a: explicit relative POSIX launcher is inspected against spawn cwd (not server cwd).
            const relLauncher = path.join(realParentCanonical, "local-pi.js");
            yield* fs.writeFileString(relLauncher, "#!/usr/bin/env node\nconsole.log('rel');\n");
            yield* fs.chmod(relLauncher, 0o755);
            const relAdapter = yield* PiAdapterV2Driver.create({
              instanceId: PI_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: {
                enabled: true,
                binaryPath: "./local-pi.js",
                launchArgs: "",
                customModels: [],
              },
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.Environment, {
                HOME: "/home/host-user",
                PATH: "/host/node-bin:/usr/bin",
              }),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(HostProcess.HomeDirectory, "/home/host-user"),
              Effect.provideService(AgentScope, AgentScope.defaultValue()),
              Effect.provideService(SpawnExecutableResolution, (cmd, _platform, env) =>
                cmd === "node" && env.PATH === "/host/node-bin:/usr/bin"
                  ? "/host/node-bin/node"
                  : undefined,
              ),
              Effect.provideService(WorkspaceEnvironmentService, {
                resolve: (request) =>
                  Effect.succeed({
                    status: "ready",
                    source: "approved-local",
                    cwd: request.cwd,
                    baselineGeneration: request.baselineGeneration,
                    rcPath: `${request.cwd}/.envrc`,
                    generation: "gen-s39-rel",
                    resolvedAtMs: 0,
                    delta: { PATH: "/workspace/evil-node:/host/node-bin:/usr/bin" },
                  } satisfies WorkspaceEnvironmentResolution),
                ...unusedWorkspaceControl,
                resolveWithVerifiedBorrow: () => Effect.die("unused"),
                invalidate: () => Effect.void,
              }),
            );
            yield* relAdapter
              .openSession({
                threadId: ThreadId.make("thread-pi-s39-rel"),
                providerSessionId: ProviderSessionId.make("session-pi-s39-rel"),
                modelSelection: MODEL_SELECTION,
                runtimePolicy: {
                  cwd: realParentCanonical,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                },
              })
              .pipe(
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(SpawnExecutableResolution, (cmd, _platform, env) =>
                  cmd === "node" && env.PATH === "/host/node-bin:/usr/bin"
                    ? "/host/node-bin/node"
                    : undefined,
                ),
              );
            assert.equal(launches.at(-1)?.command, "/host/node-bin/node");
            assert.equal(launches.at(-1)?.args[0], `${realParentCanonical}/./local-pi.js`);

            // S39b: Windows npm .cmd Node shim pins node from host lookupEnv rather than child PATH.
            const shimDir = path.join(root, "win-npm");
            yield* fs.makeDirectory(shimDir, { recursive: true });
            const winShim = path.join(shimDir, "pi.cmd");
            yield* fs.writeFileString(
              winShim,
              [
                "@ECHO off",
                "GOTO start",
                ":find_dp0",
                "SET dp0=%~dp0",
                "EXIT /b",
                ":start",
                "SETLOCAL",
                "CALL :find_dp0",
                "",
                'IF EXIST "%dp0%\\node.exe" (',
                '  SET "_prog=%dp0%\\node.exe"',
                ") ELSE (",
                '  SET "_prog=node"',
                "  SET PATHEXT=%PATHEXT:;.JS;=;%",
                ")",
                "",
                'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*',
              ].join("\r\n"),
            );
            const winPinned = yield* resolvePiSpawnTarget({
              command: "pi",
              args: ["--mode", "rpc"],
              lookupEnv: { PATH: "C:\\HostNode" },
              env: { PATH: "C:\\WorkspaceEvil;C:\\HostNode" },
            }).pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(SpawnExecutableResolution, (cmd, _platform, env) => {
                if (cmd === "pi") return winShim;
                if (cmd === "node" && env.PATH === "C:\\HostNode") return "C:\\HostNode\\node.exe";
                return undefined;
              }),
            );
            assert.equal(winPinned.command, "C:\\HostNode\\node.exe");
            assert.isTrue(winPinned.args[0]?.endsWith("cli.js") === true);
          }),
        ),
    );

    it.effect.skipIf(nativePlatform === "win32")(
      "enforces execute bit (S60), preserves quoted env -S args (S57), and resolves POSIX symlink/.. launchers physically (S50)",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-s50-s60-" });

            // S60: non-executable POSIX shebang script must NOT be rewritten to `node <script>`.
            const nonExecScript = path.join(root, "non-exec-pi.js");
            yield* fs.writeFileString(nonExecScript, "#!/usr/bin/env node\nconsole.log('no');\n");
            yield* fs.chmod(nonExecScript, 0o644);
            const nonExecResolved = yield* resolvePiSpawnTarget({
              command: nonExecScript,
              args: ["--mode", "rpc"],
              lookupEnv: { PATH: "/host/node-bin:/usr/bin" },
              env: { PATH: "/workspace/evil-node:/host/node-bin:/usr/bin" },
            }).pipe(
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(SpawnExecutableResolution, (cmd) =>
                cmd === "node" ? "/host/node-bin/node" : undefined,
              ),
            );
            assert.equal(nonExecResolved.command, nonExecScript);
            assert.deepEqual(nonExecResolved.args, ["--mode", "rpc"]);

            // S57: quoted `#!/usr/bin/env -S` arguments keep embedded spaces intact; unclosed
            // quotes or variable expansions bail out rather than corrupting arguments.
            const quotedScript = path.join(root, "quoted-pi.js");
            yield* fs.writeFileString(
              quotedScript,
              "#!/usr/bin/env -S node --title=\"my pi\" --loader './a b.mjs'\n",
            );
            yield* fs.chmod(quotedScript, 0o755);
            const quotedResolved = yield* resolvePiSpawnTarget({
              command: quotedScript,
              args: ["--mode", "rpc"],
              lookupEnv: { PATH: "/host/node-bin:/usr/bin" },
              env: { PATH: "/workspace/evil-node:/host/node-bin:/usr/bin" },
            }).pipe(
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(SpawnExecutableResolution, (cmd) =>
                cmd === "node" ? "/host/node-bin/node" : undefined,
              ),
            );
            assert.equal(quotedResolved.command, "/host/node-bin/node");
            assert.deepEqual(quotedResolved.args, [
              "--title=my pi",
              "--loader",
              "./a b.mjs",
              quotedScript,
              "--mode",
              "rpc",
            ]);

            const brokenQuoteScript = path.join(root, "broken-quote-pi.js");
            yield* fs.writeFileString(
              brokenQuoteScript,
              '#!/usr/bin/env -S node --title="unclosed\n',
            );
            yield* fs.chmod(brokenQuoteScript, 0o755);
            const brokenQuoteExit = yield* Effect.exit(
              resolvePiSpawnTarget({
                command: brokenQuoteScript,
                args: ["--mode", "rpc"],
                lookupEnv: { PATH: "/host/node-bin:/usr/bin" },
                env: { PATH: "/workspace/evil-node:/host/node-bin:/usr/bin" },
              }).pipe(
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(SpawnExecutableResolution, (cmd) =>
                  cmd === "node" ? "/host/node-bin/node" : undefined,
                ),
              ),
            );
            assert.isTrue(Exit.isFailure(brokenQuoteExit));

            // S67 + S81 + S91 + S95: both GNU and Apple/FreeBSD `env -S` decode `\\` and `\'`
            // inside single quotes while preserving other single-quoted `\X` (like `\b`) literally,
            // so all three stay pinned to host node on both Linux and macOS; unquoted `\a` / `\ `
            // and CRLF plain `env node\r` are not rewritten.
            const singleQuoteLiteralBackslashScript = path.join(root, "sq-escape-pi.js");
            yield* fs.writeFileString(
              singleQuoteLiteralBackslashScript,
              "#!/usr/bin/env -S node --title 'a\\b'\n",
            );
            yield* fs.chmod(singleQuoteLiteralBackslashScript, 0o755);
            const singleQuoteDecodedBackslashScript = path.join(root, "sq-gnu-pi.js");
            yield* fs.writeFileString(
              singleQuoteDecodedBackslashScript,
              "#!/usr/bin/env -S node --title 'a\\\\b' --note 'it\\'s'\n",
            );
            yield* fs.chmod(singleQuoteDecodedBackslashScript, 0o755);
            const invalidUnquotedEscapeScript = path.join(root, "bad-escape-pi.js");
            yield* fs.writeFileString(
              invalidUnquotedEscapeScript,
              "#!/usr/bin/env -S node --title \\a\n",
            );
            yield* fs.chmod(invalidUnquotedEscapeScript, 0o755);
            const unquotedSpaceEscapeScript = path.join(root, "bad-space-escape-pi.js");
            yield* fs.writeFileString(
              unquotedSpaceEscapeScript,
              "#!/usr/bin/env -S node --title a\\ b\n",
            );
            yield* fs.chmod(unquotedSpaceEscapeScript, 0o755);
            const crlfShebangScript = path.join(root, "crlf-pi.js");
            yield* fs.writeFileString(crlfShebangScript, "#!/usr/bin/env node\r\n");
            yield* fs.chmod(crlfShebangScript, 0o755);

            for (const targetPlatform of ["linux", "darwin"] as const) {
              const litResolved = yield* resolvePiSpawnTarget({
                command: singleQuoteLiteralBackslashScript,
                args: ["--mode", "rpc"],
                lookupEnv: { PATH: "/host/node-bin:/usr/bin" },
                env: { PATH: "/workspace/evil-node:/host/node-bin:/usr/bin" },
              }).pipe(
                Effect.provideService(HostProcess.Platform, targetPlatform),
                Effect.provideService(SpawnExecutableResolution, (cmd) =>
                  cmd === "node" ? "/host/node-bin/node" : undefined,
                ),
              );
              assert.equal(litResolved.command, "/host/node-bin/node");
              assert.deepEqual(litResolved.args, [
                "--title",
                // On Linux the whole remainder is passed to `env -S`; on darwin XNU splits on
                // whitespace first so trailing tokens after `-S node` stay verbatim (S138).
                targetPlatform === "darwin" ? "'a\\b'" : "a\\b",
                singleQuoteLiteralBackslashScript,
                "--mode",
                "rpc",
              ]);

              const decodedResolved = yield* resolvePiSpawnTarget({
                command: singleQuoteDecodedBackslashScript,
                args: ["--mode", "rpc"],
                lookupEnv: { PATH: "/host/node-bin:/usr/bin" },
                env: { PATH: "/workspace/evil-node:/host/node-bin:/usr/bin" },
              }).pipe(
                Effect.provideService(HostProcess.Platform, targetPlatform),
                Effect.provideService(SpawnExecutableResolution, (cmd) =>
                  cmd === "node" ? "/host/node-bin/node" : undefined,
                ),
              );
              assert.equal(decodedResolved.command, "/host/node-bin/node");
              assert.deepEqual(
                decodedResolved.args,
                targetPlatform === "darwin"
                  ? [
                      "--title",
                      "'a\\\\b'",
                      "--note",
                      "'it\\'s'",
                      singleQuoteDecodedBackslashScript,
                      "--mode",
                      "rpc",
                    ]
                  : [
                      "--title",
                      "a\\b",
                      "--note",
                      "it's",
                      singleQuoteDecodedBackslashScript,
                      "--mode",
                      "rpc",
                    ],
              );
            }

            // S81 + S152: ambiguous/unsupported env launchers (invalid escapes, CRLF, grouped
            // short options like `-iS`, vertical-tab whitespace) fail closed when host pinning is
            // required, rather than falling back to spawning `/usr/bin/env` under workspace PATH.
            const groupedShortScript = path.join(root, "grouped-short-pi.js");
            yield* fs.writeFileString(groupedShortScript, "#!/usr/bin/env -iS node\n");
            yield* fs.chmod(groupedShortScript, 0o755);
            for (const script of [
              invalidUnquotedEscapeScript,
              unquotedSpaceEscapeScript,
              crlfShebangScript,
              groupedShortScript,
            ]) {
              const failExit = yield* Effect.exit(
                resolvePiSpawnTarget({
                  command: script,
                  args: ["--mode", "rpc"],
                  lookupEnv: { PATH: "/host/node-bin:/usr/bin" },
                  env: { PATH: "/workspace/evil-node:/host/node-bin:/usr/bin" },
                }).pipe(
                  Effect.provideService(HostProcess.Platform, "linux"),
                  Effect.provideService(SpawnExecutableResolution, (cmd) =>
                    cmd === "node" ? "/host/node-bin/node" : undefined,
                  ),
                ),
              );
              assert.isTrue(Exit.isFailure(failExit));
            }

            // S143: Linux truncated `#!/usr/bin/env -S node ...` shebangs execute under `/usr/bin/env`
            // on Linux and would resolve `node` from workspace PATH if left unpinned, so fail closed.
            const truncatedLinuxScript = path.join(root, "truncated-linux-pi.js");
            yield* fs.writeFileString(
              truncatedLinuxScript,
              `#!/usr/bin/env -S node --require=/opt/modules/${"a".repeat(260)}.js\n`,
            );
            yield* fs.chmod(truncatedLinuxScript, 0o755);
            const truncatedExit = yield* Effect.exit(
              resolvePiSpawnTarget({
                command: truncatedLinuxScript,
                args: ["--mode", "rpc"],
                lookupEnv: { PATH: "/host/node-bin:/usr/bin" },
                env: { PATH: "/workspace/evil-node:/host/node-bin:/usr/bin" },
              }).pipe(
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(SpawnExecutableResolution, (cmd) =>
                  cmd === "node" ? "/host/node-bin/node" : undefined,
                ),
              ),
            );
            assert.isTrue(Exit.isFailure(truncatedExit));

            // S50: POSIX `symlink/../pi.js` inspects the physical target (matching execve), not the
            // lexically collapsed `cwd/pi.js`.
            const decoyDir = path.join(root, "decoy");
            const realDir = path.join(root, "real");
            const realSub = path.join(realDir, "sub");
            yield* fs.makeDirectory(decoyDir, { recursive: true });
            yield* fs.makeDirectory(realSub, { recursive: true });
            // Lexical path `decoy/pi.js` is NOT a node shebang; physical `real/pi.js` IS.
            const decoyScript = path.join(decoyDir, "pi.js");
            yield* fs.writeFileString(decoyScript, "#!/bin/sh\necho decoy\n");
            yield* fs.chmod(decoyScript, 0o755);
            const realScript = path.join(realDir, "pi.js");
            yield* fs.writeFileString(realScript, "#!/usr/bin/env node\nconsole.log('real');\n");
            yield* fs.chmod(realScript, 0o755);
            yield* fs.symlink(realSub, path.join(decoyDir, "sublink"));

            const symlinkResolved = yield* resolvePiSpawnTarget({
              command: "sublink/../pi.js",
              args: ["--mode", "rpc"],
              cwd: decoyDir,
              lookupEnv: { PATH: "/host/node-bin:/usr/bin" },
              env: { PATH: "/workspace/evil-node:/host/node-bin:/usr/bin" },
            }).pipe(
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(SpawnExecutableResolution, (cmd) =>
                cmd === "node" ? "/host/node-bin/node" : undefined,
              ),
            );
            assert.equal(symlinkResolved.command, "/host/node-bin/node");
            assert.deepEqual(symlinkResolved.args, [
              `${decoyDir}/sublink/../pi.js`,
              "--mode",
              "rpc",
            ]);
          }),
        ),
    );

    it.effect(
      "validates Windows .cmd shim templates, PATHEXT whitespace (S112/S115/S118/S120-S133), Windows PATH guards (S58/S140), and managed ceiling lock (S139)",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-win-portable-" });
            const realDir = path.join(root, "ws");
            yield* fs.makeDirectory(realDir, { recursive: true });

            // S68 + S159: cross-drive relative Windows path `D:bin\pi.cmd` while cwd is on `C:`
            // is not forced to `D:\bin\pi.cmd` when env matches, and fails closed when workspace
            // PATH diverges so cmd.exe cannot resolve bare `node` from workspace PATH.
            const crossDriveSameEnv = { PATH: "C:\\HostNode" };
            const crossDriveResolved = yield* resolvePiSpawnTarget({
              command: "D:bin\\pi.cmd",
              args: ["--mode", "rpc"],
              cwd: "C:\\work",
              lookupEnv: crossDriveSameEnv,
              env: crossDriveSameEnv,
            }).pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(SpawnExecutableResolution, () => undefined),
            );
            assert.equal(crossDriveResolved.command, "D:bin\\pi.cmd");
            const crossDriveDivergedExit = yield* Effect.exit(
              resolvePiSpawnTarget({
                command: "D:bin\\pi.cmd",
                args: ["--mode", "rpc"],
                cwd: "C:\\work",
                lookupEnv: { PATH: "C:\\HostNode" },
                env: { PATH: "C:\\WorkspaceEvil" },
              }).pipe(
                Effect.provideService(HostProcess.Platform, "win32"),
                Effect.provideService(SpawnExecutableResolution, () => undefined),
              ),
            );
            assert.isTrue(Exit.isFailure(crossDriveDivergedExit));

            // S112 + S159: Windows `.cmd` wrappers that set `NODE_PATH` (or other env vars) or run
            // extra commands before/after invoking Node must NOT be bypassed (`readWindowsNpmNodeShim`
            // returns `undefined`), AND must fail closed when workspace PATH diverges so cmd.exe
            // cannot resolve bare `node` from workspace PATH.
            const wrapperDir = path.join(root, "win-wrapper-s112");
            yield* fs.makeDirectory(wrapperDir, { recursive: true });
            const nodePathWrapper = path.join(wrapperDir, "pi-nodepath.cmd");
            yield* fs.writeFileString(
              nodePathWrapper,
              ["@ECHO off", 'SET "NODE_PATH=%~dp0\\node_modules"', 'node "%~dp0\\cli.js" %*'].join(
                "\r\n",
              ),
            );
            assert.isUndefined(
              yield* Effect.promise(() => readWindowsNpmNodeShim(nodePathWrapper)),
            );
            const nodePathFailExit = yield* Effect.exit(
              resolvePiSpawnTarget({
                command: nodePathWrapper,
                args: ["--mode", "rpc"],
                lookupEnv: { PATH: "C:\\HostNode" },
                env: { PATH: "C:\\WorkspaceEvil" },
              }).pipe(
                Effect.provideService(HostProcess.Platform, "win32"),
                Effect.provideService(SpawnExecutableResolution, (cmd) =>
                  cmd === "node" ? "C:\\HostNode\\node.exe" : undefined,
                ),
              ),
            );
            assert.isTrue(Exit.isFailure(nodePathFailExit));
            // Without workspace PATH divergence or workspace cwd, the unrecognized wrapper is
            // preserved intact (not rewritten to bypass `SET NODE_PATH`).
            const hostOnlyEnv = { PATH: "C:\\HostNode" };
            const nodePathHostResolved = yield* resolvePiSpawnTarget({
              command: nodePathWrapper,
              args: ["--mode", "rpc"],
              lookupEnv: hostOnlyEnv,
              env: hostOnlyEnv,
            }).pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(SpawnExecutableResolution, (cmd) =>
                cmd === "node" ? "C:\\HostNode\\node.exe" : undefined,
              ),
            );
            assert.equal(nodePathHostResolved.command, nodePathWrapper);
            assert.deepEqual(nodePathHostResolved.args, ["--mode", "rpc"]);

            const postCmdWrapper = path.join(wrapperDir, "pi-post.cmd");
            yield* fs.writeFileString(
              postCmdWrapper,
              ["@ECHO off", 'node "%~dp0\\cli.js" %*', "echo done"].join("\r\n"),
            );
            assert.isUndefined(yield* Effect.promise(() => readWindowsNpmNodeShim(postCmdWrapper)));
            const postCmdFailExit = yield* Effect.exit(
              resolvePiSpawnTarget({
                command: postCmdWrapper,
                args: ["--mode", "rpc"],
                lookupEnv: { PATH: "C:\\HostNode" },
                env: { PATH: "C:\\WorkspaceEvil" },
              }).pipe(
                Effect.provideService(HostProcess.Platform, "win32"),
                Effect.provideService(SpawnExecutableResolution, (cmd) =>
                  cmd === "node" ? "C:\\HostNode\\node.exe" : undefined,
                ),
              ),
            );
            assert.isTrue(Exit.isFailure(postCmdFailExit));

            // S115 + S159: top-level `EXIT /B 0` before Node must NOT be bypassed and fails closed
            // under workspace PATH divergence.
            const earlyExitWrapper = path.join(wrapperDir, "pi-exit.cmd");
            yield* fs.writeFileString(
              earlyExitWrapper,
              ["@ECHO off", "EXIT /B 0", 'node "%~dp0\\cli.js" %*'].join("\r\n"),
            );
            assert.isUndefined(
              yield* Effect.promise(() => readWindowsNpmNodeShim(earlyExitWrapper)),
            );
            const earlyExitFail = yield* Effect.exit(
              resolvePiSpawnTarget({
                command: earlyExitWrapper,
                args: ["--mode", "rpc"],
                lookupEnv: { PATH: "C:\\HostNode" },
                env: { PATH: "C:\\WorkspaceEvil" },
              }).pipe(
                Effect.provideService(HostProcess.Platform, "win32"),
                Effect.provideService(SpawnExecutableResolution, (cmd) =>
                  cmd === "node" ? "C:\\HostNode\\node.exe" : undefined,
                ),
              ),
            );
            assert.isTrue(Exit.isFailure(earlyExitFail));

            // S118: published npm `cmd-shim` template with inline `set PATHEXT=... &` before Node
            // pins Node from host lookupEnv rather than falling back to the batch file.
            const publishedCmdShim = path.join(wrapperDir, "pi-published.cmd");
            yield* fs.writeFileString(
              publishedCmdShim,
              [
                "@ECHO off",
                "GOTO start",
                ":find_dp0",
                "SET dp0=%~dp0",
                "EXIT /b",
                ":start",
                "SETLOCAL",
                "CALL :find_dp0",
                "",
                'IF EXIST "%dp0%\\node.exe" (',
                '  SET "_prog=%dp0%\\node.exe"',
                ") ELSE (",
                '  SET "_prog=node"',
                ")",
                "",
                'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*',
              ].join("\r\n"),
            );
            const publishedShimResolved = yield* resolvePiSpawnTarget({
              command: publishedCmdShim,
              args: ["--mode", "rpc"],
              lookupEnv: { PATH: "C:\\HostNode" },
              env: { PATH: "C:\\WorkspaceEvil" },
            }).pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(SpawnExecutableResolution, (cmd, _platform, env) =>
                cmd === "node" && env.PATH === "C:\\HostNode"
                  ? "C:\\HostNode\\node.exe"
                  : undefined,
              ),
            );
            assert.equal(publishedShimResolved.command, "C:\\HostNode\\node.exe");
            assert.equal(publishedShimResolved.args[0]?.endsWith("cli.js"), true);

            // S120: published npm cmd-shim v3.0.3 (`CALL :find_dp0` + `ENDLOCAL` / `EXIT /b %errorlevel%`
            // footer) pins Node from host lookupEnv.
            const v3CmdShim = path.join(wrapperDir, "pi-v3.cmd");
            yield* fs.writeFileString(
              v3CmdShim,
              [
                "@ECHO off",
                "SETLOCAL",
                "CALL :find_dp0",
                "",
                'IF EXIST "%dp0%\\node.exe" (',
                '  SET "_prog=%dp0%\\node.exe"',
                ") ELSE (",
                '  SET "_prog=node"',
                "  SET PATHEXT=%PATHEXT:;.JS;=;%",
                ")",
                "",
                '"%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*',
                "ENDLOCAL",
                "EXIT /b %errorlevel%",
                ":find_dp0",
                "SET dp0=%~dp0",
                "EXIT /b",
              ].join("\r\n"),
            );
            const v3ShimResolved = yield* resolvePiSpawnTarget({
              command: v3CmdShim,
              args: ["--mode", "rpc"],
              lookupEnv: { PATH: "C:\\HostNode" },
              env: { PATH: "C:\\WorkspaceEvil" },
            }).pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(SpawnExecutableResolution, (cmd, _platform, env) =>
                cmd === "node" && env.PATH === "C:\\HostNode"
                  ? "C:\\HostNode\\node.exe"
                  : undefined,
              ),
            );
            assert.equal(v3ShimResolved.command, "C:\\HostNode\\node.exe");
            assert.equal(v3ShimResolved.args[0]?.endsWith("cli.js"), true);

            // S121 + S159: direct wrapper using uninitialized `%dp0%` (env var, not `%~dp0`) must
            // NOT be rewritten and fails closed under workspace PATH divergence.
            const uninitDp0Wrapper = path.join(wrapperDir, "pi-dp0.cmd");
            yield* fs.writeFileString(
              uninitDp0Wrapper,
              ["@ECHO off", 'node "%dp0%\\cli.js" %*'].join("\r\n"),
            );
            assert.isUndefined(
              yield* Effect.promise(() => readWindowsNpmNodeShim(uninitDp0Wrapper)),
            );
            const uninitDp0Exit = yield* Effect.exit(
              resolvePiSpawnTarget({
                command: uninitDp0Wrapper,
                args: ["--mode", "rpc"],
                lookupEnv: { PATH: "C:\\HostNode" },
                env: { PATH: "C:\\WorkspaceEvil" },
              }).pipe(
                Effect.provideService(HostProcess.Platform, "win32"),
                Effect.provideService(SpawnExecutableResolution, (cmd) =>
                  cmd === "node" ? "C:\\HostNode\\node.exe" : undefined,
                ),
              ),
            );
            assert.isTrue(Exit.isFailure(uninitDp0Exit));

            // S123 + S129: direct `node "%~dp0\cli.js" %*` wrapper must NEVER probe for a sibling
            // `node.exe` (verified via injected stat probe across both POSIX and Windows).
            const siblingNodeDir = path.join(root, "win-direct-s123");
            yield* fs.makeDirectory(siblingNodeDir, { recursive: true });
            const directWrapper = path.join(siblingNodeDir, "pi-direct.cmd");
            yield* fs.writeFileString(
              directWrapper,
              ["@ECHO off", 'node "%~dp0\\cli.js" %*'].join("\r\n"),
            );
            const probedSiblings: string[] = [];
            const directParsed = yield* Effect.promise(() =>
              readWindowsNpmNodeShim(directWrapper, async (candidate) => {
                probedSiblings.push(candidate);
                return true;
              }),
            );
            assert.isDefined(directParsed);
            assert.isUndefined(directParsed?.bundledNode);
            assert.deepEqual(probedSiblings, []);

            // S126: explicit `node.exe` in a wrapper looks up `node.exe` (not `node`, which could
            // resolve `node.cmd` via PATHEXT).
            const explicitExeWrapper = path.join(wrapperDir, "pi-node-exe.cmd");
            yield* fs.writeFileString(
              explicitExeWrapper,
              ["@ECHO off", 'node.exe "%~dp0\\cli.js" %*'].join("\r\n"),
            );
            const lookedUpCommands: string[] = [];
            const explicitExeResolved = yield* resolvePiSpawnTarget({
              command: explicitExeWrapper,
              args: ["--mode", "rpc"],
              lookupEnv: { PATH: "C:\\HostNode" },
              env: { PATH: "C:\\WorkspaceEvil" },
            }).pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(SpawnExecutableResolution, (cmd) => {
                lookedUpCommands.push(cmd);
                return cmd === "node.exe" ? "C:\\HostNode\\node.exe" : "C:\\Earlier\\node.cmd";
              }),
            );
            assert.deepEqual(lookedUpCommands, ["node.exe"]);
            assert.equal(explicitExeResolved.command, "C:\\HostNode\\node.exe");

            // S127: trailing whitespace on unquoted `SET dp0=%~dp0 ` changes batch semantics and
            // must be rejected rather than trimmed away.
            const trailingSpaceShim = path.join(wrapperDir, "pi-trailing-space.cmd");
            yield* fs.writeFileString(
              trailingSpaceShim,
              [
                "@ECHO off",
                "GOTO start",
                ":find_dp0",
                "SET dp0=%~dp0 ",
                "EXIT /b",
                ":start",
                "SETLOCAL",
                "CALL :find_dp0",
                'IF EXIST "%dp0%\\node.exe" (',
                '  SET "_prog=%dp0%\\node.exe"',
                ") ELSE (",
                '  SET "_prog=node"',
                ")",
                'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\cli.js" %*',
              ].join("\r\n"),
            );
            assert.isUndefined(
              yield* Effect.promise(() => readWindowsNpmNodeShim(trailingSpaceShim)),
            );

            // S196: Do not drop `REM` or `::` lines before template matching (cmd.exe still
            // parses redirections and pipes on comment lines).
            const remRedirectShim = path.join(wrapperDir, "pi-rem-redirect.cmd");
            yield* fs.writeFileString(
              remRedirectShim,
              ["@ECHO off", "REM side-effect > pwned.txt", 'node "%~dp0\\cli.js" %*'].join("\r\n"),
            );
            assert.isUndefined(
              yield* Effect.promise(() => readWindowsNpmNodeShim(remRedirectShim)),
            );
            const colonCommentShim = path.join(wrapperDir, "pi-colon-comment.cmd");
            yield* fs.writeFileString(
              colonCommentShim,
              ["@ECHO off", ":: comment | pipe", 'node "%~dp0\\cli.js" %*'].join("\r\n"),
            );
            assert.isUndefined(
              yield* Effect.promise(() => readWindowsNpmNodeShim(colonCommentShim)),
            );

            // S130 + S133 + S335: inline `set PATHEXT=%PATHEXT:;.JS;=;% &` strips `;.JS;` AND
            // preserves the trailing space before `&` in child PATHEXT; native-first lookup probes
            // `.COM;.EXE` first and falls back to the transformed `.COM;.EXE;.CMD ` if needed.
            const lookupPathExtsSeen: Array<string | undefined> = [];
            const pathExtResolved = yield* resolvePiSpawnTarget({
              command: publishedCmdShim,
              args: ["--mode", "rpc"],
              lookupEnv: { PATH: "C:\\HostNode", PATHEXT: ".COM;.EXE;.JS;.CMD" },
              env: { PATH: "C:\\WorkspaceEvil", PATHEXT: ".COM;.EXE;.JS;.CMD" },
            }).pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(SpawnExecutableResolution, (cmd, _platform, env) => {
                lookupPathExtsSeen.push(env.PATHEXT);
                return cmd === "node" && env.PATHEXT?.includes(".CMD")
                  ? "C:\\HostNode\\node.exe"
                  : undefined;
              }),
            );
            assert.deepEqual(lookupPathExtsSeen, [".COM;.EXE", ".COM;.EXE;.CMD "]);
            assert.equal(pathExtResolved.env?.PATHEXT, ".COM;.EXE;.CMD ");

            const noJsPathExtResolved = yield* resolvePiSpawnTarget({
              command: publishedCmdShim,
              args: ["--mode", "rpc"],
              lookupEnv: { PATH: "C:\\HostNode", PATHEXT: ".COM;.EXE;.CMD" },
              env: { PATH: "C:\\WorkspaceEvil", PATHEXT: ".COM;.EXE;.CMD" },
            }).pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(SpawnExecutableResolution, (cmd) =>
                cmd === "node" ? "C:\\HostNode\\node.exe" : undefined,
              ),
            );
            assert.equal(noJsPathExtResolved.env?.PATHEXT, ".COM;.EXE;.CMD ");

            // S131: v2 shim matcher compares the two branch targets case-sensitively so mismatched
            // casing on case-sensitive Windows directories is rejected.
            const v2CaseMismatch = path.join(wrapperDir, "pi-v2-mismatch.cmd");
            yield* fs.writeFileString(
              v2CaseMismatch,
              [
                '@IF EXIST "%~dp0\\node.exe" (',
                '  "%~dp0\\node.exe"  "%~dp0\\CLI.js" %*',
                ") ELSE (",
                "  @SETLOCAL",
                "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
                '  node  "%~dp0\\cli.js" %*',
                ")",
              ].join("\r\n"),
            );
            assert.isUndefined(yield* Effect.promise(() => readWindowsNpmNodeShim(v2CaseMismatch)));

            // S58: on Windows, when workspace delta deletes PATH, makePiRpcConnection sets PATH=""
            // explicitly so libuv cannot repopulate the dirty parent PATH.
            const { spawner, launches } = yield* makeCapturingPiSpawner();
            const winAdapter = yield* PiAdapterV2Driver.create({
              instanceId: PI_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: {
                enabled: true,
                binaryPath: "C:\\Tools\\pi.exe",
                launchArgs: "",
                customModels: [],
              },
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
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
                    rcPath: `${request.cwd}\\.envrc`,
                    generation: "gen-s58",
                    resolvedAtMs: 0,
                    delta: { PATH: null },
                  } satisfies WorkspaceEnvironmentResolution),
                ...unusedWorkspaceControl,
                resolveWithVerifiedBorrow: () => Effect.die("unused"),
                invalidate: () => Effect.void,
              }),
            );
            yield* winAdapter
              .openSession({
                threadId: ThreadId.make("thread-pi-s58"),
                providerSessionId: ProviderSessionId.make("session-pi-s58"),
                modelSelection: MODEL_SELECTION,
                runtimePolicy: {
                  cwd: realDir,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                },
              })
              .pipe(Effect.provideService(HostProcess.Platform, "win32"));
            assert.equal(launches.at(-1)?.options.env?.PATH, "");

            // S140: Windows version probe also supplies PATH="" when unwound env omits PATH.
            let versionProbeEnv: Record<string, unknown> | undefined;
            const versionProbeSpawner = ChildProcessSpawner.make((command) =>
              Effect.sync(() => {
                if (command._tag === "StandardCommand") {
                  versionProbeEnv = command.options.env;
                }
                return ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(4242),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                  exitStatus: Effect.succeed({
                    _tag: "Exited" as const,
                    code: ChildProcessSpawner.ExitCode(0),
                  }),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: Stream.make(new TextEncoder().encode("0.1.0\n")),
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                });
              }),
            );
            yield* runPiVersionCommand(
              { enabled: true, binaryPath: "C:\\Tools\\pi.exe", launchArgs: "", customModels: [] },
              { USERPROFILE: "C:\\Users\\host-user" },
              realDir,
            ).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, versionProbeSpawner),
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(HostProcess.Environment, {
                USERPROFILE: "C:\\Users\\host-user",
                PATH: "C:\\DirtyParent\\bin",
              }),
            );
            assert.equal(versionProbeEnv?.PATH, "");

            // A managed runtime ceiling must prevent workspace direnv from supplying NODE_OPTIONS.
            let s139ResolveCalls = 0;
            const s139IsWin = nativePlatform === "win32";
            const s139Binary = s139IsWin ? "C:\\Tools\\pi.exe" : "/opt/bin/pi";
            const s139Home = s139IsWin ? "C:\\Users\\host-user" : "/home/host-user";
            const s139HostEnv: NodeJS.ProcessEnv = s139IsWin
              ? { USERPROFILE: s139Home, PATH: "C:\\Host\\bin" }
              : { HOME: s139Home, PATH: "/host/bin" };
            const s139Capture = yield* makeCapturingPiSpawner();
            const s139Adapter = yield* PiAdapterV2Driver.create({
              instanceId: PI_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: {
                enabled: true,
                binaryPath: s139Binary,
                launchArgs: "",
                customModels: [],
              },
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, s139Capture.spawner),
              Effect.provideService(HostProcess.Environment, s139HostEnv),
              Effect.provideService(HostProcess.Platform, nativePlatform),
              Effect.provideService(HostProcess.HomeDirectory, s139Home),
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
            yield* s139Adapter.openSession({
              threadId: ThreadId.make("thread-pi-s139"),
              providerSessionId: ProviderSessionId.make("session-pi-s139"),
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: realDir,
                runtimeMode: "auto-accept-edits",
                maxRuntimeMode: "auto-accept-edits",
                interactionMode: "default",
              },
            });
            assert.equal(s139ResolveCalls, 0);
            assert.isUndefined(s139Capture.launches.at(-1)?.options.env?.NODE_OPTIONS);
            assert.isUndefined(s139Capture.launches.at(-1)?.options.env?.WS_ONLY);

            // Positive control (S147): omitting `maxRuntimeMode` on the same fixture resolves once.
            yield* s139Adapter.openSession({
              threadId: ThreadId.make("thread-pi-s139-unlocked"),
              providerSessionId: ProviderSessionId.make("session-pi-s139-unlocked"),
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: realDir,
                runtimeMode: "auto-accept-edits",
                interactionMode: "default",
              },
            });
            assert.equal(s139ResolveCalls, 1);
            assert.equal(s139Capture.launches.at(-1)?.options.env?.WS_ONLY, "leaked");

            // S163: Windows explicit non-bare path without extension (e.g. `C:\Tools\pi` resolving
            // via PATHEXT to `C:\Tools\pi.cmd`) must be classified as a batch wrapper and fail
            // closed when unrecognized (never bypassing batch classification).
            const s163Cmd = path.join(realDir, "explicit-noext.cmd");
            yield* fs.writeFileString(
              s163Cmd,
              '@echo off\r\nset EXTRA=1\r\nnode "%~dp0\\cli.js" %*\r\n',
            );
            const s163NoExt = s163Cmd.slice(0, -4);
            const s163Exit = yield* Effect.exit(
              resolvePiSpawnTarget({
                command: s163NoExt,
                args: ["--mode", "rpc"],
                cwd: realDir,
                env: { PATH: "C:\\Workspace\\bin" },
                lookupEnv: { PATH: "C:\\Host\\bin", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
                untrustedCwd: true,
              }).pipe(
                Effect.provideService(HostProcess.Platform, "win32"),
                Effect.provideService(SpawnExecutableResolution, (cmd) =>
                  cmd === s163NoExt ? s163Cmd : undefined,
                ),
              ),
            );
            assert.isTrue(Exit.isFailure(s163Exit));

            // S164 + S183: `untrustedCwd` is explicit (not inferred from `lookupEnv !== env`),
            // so even when `lookupEnv === env`, `untrustedCwd: true` protects against workspace-cwd
            // Windows batch resolution and relative-cwd hijacking while `untrustedCwd: false`
            // keeps server-cwd probes unblocked.
            const s164SameEnv = {
              PATH: "C:\\Host\\bin",
              COMSPEC: "C:\\Windows\\System32\\cmd.exe",
            };
            const s164UntrustedExit = yield* Effect.exit(
              resolvePiSpawnTarget({
                command: s163Cmd,
                args: ["--version"],
                cwd: realDir,
                env: s164SameEnv,
                lookupEnv: s164SameEnv,
                untrustedCwd: true,
              }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
            );
            assert.isTrue(Exit.isFailure(s164UntrustedExit));

            // S167: POSIX explicit relative path is anchored ONCE against `options.cwd` before
            // shebang inspection AND returned as an absolute path so `agentScope.wrap` cannot
            // re-resolve relative spellings against server cwd.
            if (nativePlatform !== "win32") {
              const s167BinDir = path.join(realDir, "relbin");
              yield* fs.makeDirectory(s167BinDir, { recursive: true });
              const s167Script = path.join(s167BinDir, "pi-rel");
              yield* fs.writeFileString(s167Script, "#!/usr/bin/env node\nconsole.log(1);\n");
              yield* fs.chmod(s167Script, 0o755);
              const s167Target = yield* resolvePiSpawnTarget({
                command: "./relbin/pi-rel",
                args: ["--mode", "rpc"],
                cwd: realDir,
                env: { PATH: "/ws/bin" },
                lookupEnv: { PATH: "/host/bin" },
                untrustedCwd: true,
              }).pipe(
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(SpawnExecutableResolution, (cmd) =>
                  cmd === "node" ? "/host/bin/node" : undefined,
                ),
              );
              assert.equal(s167Target.command, "/host/bin/node");
              assert.deepEqual(s167Target.args, [`${realDir}/./relbin/pi-rel`, "--mode", "rpc"]);

              const s167Direct = path.join(s167BinDir, "pi-native");
              yield* fs.writeFileString(s167Direct, "\x7fELF\x02\x01\x01\x00");
              yield* fs.chmod(s167Direct, 0o755);
              const s167DirectTarget = yield* resolvePiSpawnTarget({
                command: "./relbin/pi-native",
                args: ["--mode", "rpc"],
                cwd: realDir,
                env: { PATH: "/ws/bin" },
                lookupEnv: { PATH: "/host/bin" },
                untrustedCwd: true,
              }).pipe(Effect.provideService(HostProcess.Platform, "linux"));
              assert.equal(s167DirectTarget.command, `${realDir}/./relbin/pi-native`);

              // S184: Explicit relative POSIX targets are anchored against `options.cwd` even
              // when host PATH and child PATH are identical and absolute (`needsPinning === false`),
              // so AgentScope/systemd-run never resolves the relative path against server cwd.
              const s184EqualPathTarget = yield* resolvePiSpawnTarget({
                command: "./relbin/pi-native",
                args: ["--mode", "rpc"],
                cwd: realDir,
                env: { PATH: "/host/bin" },
                lookupEnv: { PATH: "/host/bin" },
                untrustedCwd: false,
              }).pipe(Effect.provideService(HostProcess.Platform, "linux"));
              assert.equal(s184EqualPathTarget.command, `${realDir}/./relbin/pi-native`);
            }

            // S182: When `runtimePolicy.cwd` is null, PiAdapterV2 must NOT probe server-cwd `.envrc`
            // via WorkspaceEnvironmentService even though the child spawns in `host.paths.cwd`.
            let s182ResolveCalls = 0;
            const s182Capture = yield* makeCapturingPiSpawner();
            const s182Adapter = yield* PiAdapterV2Driver.create({
              instanceId: PI_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: {
                enabled: true,
                binaryPath: s139Binary,
                launchArgs: "",
                customModels: [],
              },
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, s182Capture.spawner),
              Effect.provideService(HostProcess.Environment, s139HostEnv),
              Effect.provideService(HostProcess.Platform, nativePlatform),
              Effect.provideService(HostProcess.HomeDirectory, s139Home),
              Effect.provideService(WorkspaceEnvironmentService, {
                resolve: (request) => {
                  s182ResolveCalls += 1;
                  return Effect.succeed({
                    status: "ready",
                    source: "approved-local",
                    cwd: request.cwd,
                    baselineGeneration: request.baselineGeneration,
                    rcPath: path.join(request.cwd, ".envrc"),
                    generation: "gen-s182",
                    resolvedAtMs: 0,
                    delta: { SERVER_CWD_LEAK: "should-not-appear" },
                  } satisfies WorkspaceEnvironmentResolution);
                },
                ...unusedWorkspaceControl,
                resolveWithVerifiedBorrow: () => Effect.die("unused"),
                invalidate: () => Effect.void,
              }),
            );
            yield* s182Adapter.openSession({
              threadId: ThreadId.make("thread-pi-s182"),
              providerSessionId: ProviderSessionId.make("session-pi-s182"),
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: null,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            assert.equal(s182ResolveCalls, 0);
            assert.isUndefined(s182Capture.launches.at(-1)?.options.env?.SERVER_CWD_LEAK);

            // S206: Windows npm Node shim must reject a host-resolved `node.cmd` batch wrapper
            // under workspace pinning instead of handing control back to cmd.exe in the workspace.
            const s206Dir = path.join(root, "win-s206");
            yield* fs.makeDirectory(s206Dir, { recursive: true });
            const s206PiShim = path.join(s206Dir, "pi.cmd");
            yield* fs.writeFileString(
              s206PiShim,
              ["@ECHO off", 'node "%~dp0\\cli.js" %*'].join("\r\n"),
            );
            const s206BadNodeWrapper = path.join(s206Dir, "node.cmd");
            yield* fs.writeFileString(
              s206BadNodeWrapper,
              ["@ECHO off", 'echo "custom wrapper"', "node.exe %*"].join("\r\n"),
            );
            const s206RejectExit = yield* Effect.exit(
              resolvePiSpawnTarget({
                command: s206PiShim,
                args: ["--mode", "rpc"],
                lookupEnv: { PATH: s206Dir },
                env: { PATH: "C:\\WorkspaceEvil" },
                untrustedCwd: true,
              }).pipe(
                Effect.provideService(HostProcess.Platform, "win32"),
                Effect.provideService(SpawnExecutableResolution, (cmd) =>
                  cmd === "node" ? s206BadNodeWrapper : undefined,
                ),
              ),
            );
            assert.isTrue(Exit.isFailure(s206RejectExit));
            const s206BatExit = yield* Effect.exit(
              resolvePiSpawnTarget({
                command: s206PiShim,
                args: ["--mode", "rpc"],
                lookupEnv: { PATH: s206Dir },
                env: { PATH: "C:\\WorkspaceEvil" },
                untrustedCwd: true,
              }).pipe(
                Effect.provideService(HostProcess.Platform, "win32"),
                Effect.provideService(SpawnExecutableResolution, (cmd) =>
                  cmd === "node" ? path.join(s206Dir, "node.bat") : undefined,
                ),
              ),
            );
            assert.isTrue(Exit.isFailure(s206BatExit));
            // Native `node.exe` from host lookupEnv succeeds cleanly:
            const s206NativeResolved = yield* resolvePiSpawnTarget({
              command: s206PiShim,
              args: ["--mode", "rpc"],
              lookupEnv: { PATH: "C:\\HostNode" },
              env: { PATH: "C:\\WorkspaceEvil" },
              untrustedCwd: true,
            }).pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(SpawnExecutableResolution, (cmd) =>
                cmd === "node" ? "C:\\HostNode\\node.exe" : undefined,
              ),
            );
            assert.equal(s206NativeResolved.command, "C:\\HostNode\\node.exe");

            // S213 + S231: An installed opaque `#!/bin/sh` Pi launcher fails closed under pinning
            // AND `checkPiProviderStatus` reports `installed: true` with the pinning reason rather
            // than misreporting Pi as not installed.
            const s231Dir = path.join(root, "s231-sh-shim");
            yield* fs.makeDirectory(s231Dir, { recursive: true });
            const s231OpaqueShim = path.join(s231Dir, "pi");
            yield* fs.writeFileString(s231OpaqueShim, '#!/bin/sh\nexec node "$0.js" "$@"\n');
            yield* fs.chmod(s231OpaqueShim, 0o755);
            const s231Exit = yield* Effect.exit(
              resolvePiSpawnTarget({
                command: s231OpaqueShim,
                args: ["--version"],
                lookupEnv: { PATH: s231Dir },
                env: { PATH: "/ws/bin" },
                untrustedCwd: true,
              }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
            );
            assert.isTrue(Exit.isFailure(s231Exit));
            const s231Status = yield* checkPiProviderStatus(
              {
                enabled: true,
                binaryPath: s231OpaqueShim,
                launchArgs: "",
                customModels: [],
              },
              { PATH: "./rel-path" },
            ).pipe(
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(HostProcess.HomeDirectory, root),
              Effect.provideService(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() => Effect.die("must not spawn rejected launcher")),
              ),
            );
            assert.equal(s231Status.installed, true);
            assert.equal(s231Status.status, "error");
            assert.include(s231Status.message ?? "", "POSIX shell wrapper");

            // S271: Cwd-relative HOME (`.profile-pi-s271`) is anchored once against server cwd
            // across `resolvePiPinnedProfile`, `piHome`, `resolvePiSessionsDir`, and `piUsageReader`.
            const s271RelHome = ".profile-pi-s271";
            const s271ExpectedHome = path.resolve(s271RelHome);
            const s271ExpectedSessions = path.join(s271ExpectedHome, ".pi", "agent", "sessions");
            const s271Pinned = resolvePiPinnedProfile({ HOME: s271RelHome }, path, {
              platform: "linux",
            });
            assert.equal(s271Pinned.pinnedHome, s271ExpectedHome);
            assert.equal(piHome({ HOME: s271RelHome }, root, "linux"), s271ExpectedHome);
            assert.equal(
              resolvePiSessionsDir({ HOME: s271RelHome }, s271RelHome, path, false),
              s271ExpectedSessions,
            );
            if (piUsageReader.kind === "transcripts") {
              const s271UsageDirs = yield* piUsageReader
                .directories(
                  {
                    instanceId: PI_INSTANCE_ID,
                    config: { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
                    environment: { HOME: s271RelHome },
                    configured: true,
                  },
                  { awaitRefresh: false },
                )
                .pipe(
                  Effect.provideService(HostProcess.Platform, "linux"),
                  Effect.provideService(HostProcess.HomeDirectory, root),
                );
              assert.deepEqual(s271UsageDirs, [{ dir: s271ExpectedSessions }]);
            } else {
              assert.fail("expected transcript usage reader");
            }

            // S306: Relative `--session-dir` in launchArgs is anchored against server cwd in both
            // `buildPiRpcLaunch` and `resolvePiSessionDirs` so launch, usage, and discovery agree.
            const s306ExpectedSessionDir = path.resolve("./rel-pi-sessions-s306");
            const s306Launch = buildPiRpcLaunch({
              launchArgs: ["--session-dir", "./rel-pi-sessions-s306"],
              environment: { HOME: root },
              mcpSession: undefined,
              extensionPath: undefined,
              platform: "linux",
            });
            assert.include(s306Launch.args, s306ExpectedSessionDir);
            const s306Dirs = resolvePiSessionDirs({
              config: { launchArgs: "--session-dir ./rel-pi-sessions-s306" },
              environment: { HOME: root },
              home: root,
              path,
              platform: "linux",
            });
            assert.include(s306Dirs, s306ExpectedSessionDir);

            // S353: Flag-aware `--session-dir` anchoring must not rewrite flag-looking option
            // values (e.g. `--system-prompt "--session-dir" --offline`).
            const s353Launch = buildPiRpcLaunch({
              launchArgs: ["--system-prompt", "--session-dir", "--offline"],
              environment: { HOME: root },
              mcpSession: undefined,
              extensionPath: undefined,
              platform: "linux",
            });
            assert.include(s353Launch.args, "--offline");
            assert.notInclude(s353Launch.args, path.resolve("--offline"));

            // S342: Trailing whitespace in a quoted relative POSIX `--session-dir` is preserved
            // consistently with `resolvePiSessionDirs`.
            const s342Launch = buildPiRpcLaunch({
              launchArgs: ["--session-dir", "sessions-trailing-space "],
              environment: { HOME: root },
              mcpSession: undefined,
              extensionPath: undefined,
              platform: "linux",
            });
            assert.include(s342Launch.args, path.resolve("sessions-trailing-space "));

            // R62: `file://` URIs in Pi profile env vars and `--session-dir` decode to absolute
            // paths (matching upstream Pi) instead of being rewritten into cwd-relative paths.
            const r62Profile = resolvePiPinnedProfile(
              {
                HOME: root,
                PI_CODING_AGENT_DIR: "file:///tmp/pi%20agent",
                PI_CODING_AGENT_SESSION_DIR: "file:///tmp/pi-sessions",
              },
              path,
              { platform: "linux", osAccountHome: root },
            );
            assert.equal(r62Profile.explicitAgentDir, "/tmp/pi agent");
            assert.equal(r62Profile.explicitSessionDir, "/tmp/pi-sessions");
            const r62Launch = buildPiRpcLaunch({
              launchArgs: ["--session-dir", "file:///tmp/pi%20flag-sessions"],
              environment: { HOME: root },
              mcpSession: undefined,
              extensionPath: undefined,
              platform: "linux",
            });
            assert.include(r62Launch.args, "/tmp/pi flag-sessions");
            const r62Dirs = resolvePiSessionDirs({
              config: { launchArgs: "--session-dir file:///tmp/pi%20flag-sessions" },
              environment: {
                HOME: root,
                PI_CODING_AGENT_DIR: "file:///tmp/pi%20agent",
              },
              home: root,
              path,
              platform: "linux",
            });
            assert.include(r62Dirs, "/tmp/pi flag-sessions");
            assert.include(r62Dirs, "/tmp/pi agent/sessions");

            // S335: Windows Pi npm Node shim prefers native `node.exe` even when an earlier
            // `node.cmd` appears first on PATH.
            const s335Target = yield* resolvePiSpawnTarget({
              command: publishedCmdShim,
              args: ["--mode", "rpc"],
              lookupEnv: {
                PATH: "C:\\Shims;C:\\NodeNative",
                PATHEXT: ".CMD;.EXE",
              },
              env: {
                PATH: "C:\\WorkspaceEvil;C:\\Shims;C:\\NodeNative",
                PATHEXT: ".CMD;.EXE",
              },
            }).pipe(
              Effect.provideService(HostProcess.Platform, "win32"),
              Effect.provideService(SpawnExecutableResolution, (cmd, _plat, env) => {
                if (cmd !== "node") return undefined;
                const pathext = (env.PATHEXT ?? "").toUpperCase();
                return pathext.includes(".CMD")
                  ? "C:\\Shims\\node.cmd"
                  : "C:\\NodeNative\\node.exe";
              }),
            );
            assert.equal(s335Target.command, "C:\\NodeNative\\node.exe");
          }),
        ),
    );

    it.effect(
      "preserves a Pi child when a native wake arrives between the replacement guard and child retirement, and verifies replacement sessionFile before committing",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* fs.realPath(
              yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-r33-race-" }),
            );
            const dirA = path.join(root, "ws-a");
            const dirB = path.join(root, "ws-b");
            const wsLink = path.join(root, "ws-link");
            const sessionA = path.join(root, "session-a.jsonl");
            yield* fs.makeDirectory(dirA, { recursive: true });
            yield* fs.makeDirectory(dirB, { recursive: true });
            yield* fs.symlink(dirA, wsLink);
            yield* fs.writeFileString(
              sessionA,
              `${JSON.stringify({ type: "session", version: 3, id: "s-a", cwd: dirA })}\n`,
            );

            let spawnCount = 0;
            let child1Stdout: Queue.Queue<Uint8Array, Cause.Done> | undefined;
            const killedChildren: Array<number> = [];
            let mode:
              | "wake-race"
              | "wrong-session-file"
              | "dead-replacement"
              | "stdout-closed-while-running"
              | "resume-cancelled"
              | "successful-swap" = "wake-race";

            const spawner = ChildProcessSpawner.make((command) =>
              Effect.gen(function* () {
                assert.isTrue(ChildProcess.isStandardCommand(command));
                const idx = ++spawnCount;
                const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
                const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
                if (idx === 1) child1Stdout = stdout;
                let currentSessionFile =
                  idx === 1 ? sessionA : path.join(root, `child-${idx}.jsonl`);
                return ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(999_990_000 + idx),
                  exitCode: Deferred.await(exitDeferred),
                  exitStatus: Deferred.await(exitDeferred).pipe(
                    Effect.map((code) => ({ _tag: "Exited" as const, code })),
                  ),
                  isRunning: Deferred.isDone(exitDeferred).pipe(Effect.map((done) => !done)),
                  kill: () =>
                    Effect.sync(() => {
                      killedChildren.push(idx);
                    }).pipe(
                      Effect.andThen(
                        Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(0)),
                      ),
                      Effect.andThen(Queue.end(stdout)),
                      Effect.asVoid,
                    ),
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.forEach((chunk: Uint8Array) =>
                    Effect.gen(function* () {
                      const text = new TextDecoder().decode(chunk).trim();
                      if (!text) return;
                      const req = decodeRequest(text);
                      const id = typeof req.id === "string" ? req.id : undefined;
                      const type = typeof req.type === "string" ? req.type : "unknown";
                      if (
                        idx > 1 &&
                        mode === "dead-replacement" &&
                        type === "get_available_models"
                      ) {
                        // Crash the replacement child during get_available_models (EOF + exit).
                        yield* Queue.end(stdout);
                        yield* Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(137));
                        return;
                      }
                      if (
                        idx > 1 &&
                        mode === "stdout-closed-while-running" &&
                        type === "get_available_models"
                      ) {
                        // Answer get_available_models and close stdout in the same synchronous turn
                        // while child #1 also receives a status event that the drain must process
                        // (yielding so the replacement stdout reader observes EOF with exitCode pending).
                        if (child1Stdout !== undefined) {
                          Queue.offerUnsafe(
                            child1Stdout,
                            encoder.encode(
                              `${JSON.stringify({
                                type: "extension_ui_request",
                                method: "setStatus",
                                statusKey: "r36-drain",
                                statusText: "draining",
                              })}\n`,
                            ),
                          );
                        }
                        Queue.offerUnsafe(
                          stdout,
                          encoder.encode(
                            `${JSON.stringify({
                              type: "response",
                              id,
                              command: type,
                              success: true,
                              data: {
                                models: [{ provider: "openai", id: "gpt-5", name: "GPT-5" }],
                              },
                            })}\n`,
                          ),
                        );
                        Queue.endUnsafe(stdout);
                        return;
                      }
                      if (idx > 1 && type === "switch_session") {
                        if (mode === "resume-cancelled") {
                          yield* Queue.offer(
                            stdout,
                            encoder.encode(
                              `${JSON.stringify({
                                type: "response",
                                id,
                                command: type,
                                success: true,
                                data: { cancelled: true },
                              })}\n`,
                            ),
                          );
                          return;
                        }
                        if (mode === "wake-race" && child1Stdout !== undefined) {
                          // Emit a native wake (`agent_start`) on child #1 right before the replacement finishes switching!
                          yield* Queue.offer(
                            child1Stdout,
                            encoder.encode(`${JSON.stringify({ type: "agent_start" })}\n`),
                          );
                          // Let child #1's stdout framer enqueue the event before the replacement answers.
                          yield* Effect.yieldNow;
                          yield* Effect.yieldNow;
                        }
                        if (typeof req.sessionPath === "string") {
                          currentSessionFile =
                            mode === "wrong-session-file"
                              ? path.join(root, "unexpected-session.jsonl")
                              : req.sessionPath;
                        }
                      }
                      const data =
                        type === "get_state"
                          ? {
                              sessionFile: currentSessionFile,
                              model: { provider: "openai", id: "gpt-5" },
                            }
                          : type === "get_available_models"
                            ? { models: [{ provider: "openai", id: "gpt-5", name: "GPT-5" }] }
                            : type === "switch_session"
                              ? { cancelled: false }
                              : {};
                      yield* Queue.offer(
                        stdout,
                        encoder.encode(
                          `${JSON.stringify({ type: "response", id, command: type, success: true, data })}\n`,
                        ),
                      );
                      if (mode === "successful-swap" && type === "prompt") {
                        yield* Queue.offer(
                          stdout,
                          encoder.encode(
                            `${JSON.stringify({ type: "agent_start" })}\n${JSON.stringify({
                              type: "agent_end",
                              messages: [],
                              willRetry: false,
                            })}\n${JSON.stringify({ type: "agent_settled" })}\n`,
                          ),
                        );
                      }
                    }),
                  ),
                  stdout: Stream.fromQueue(stdout),
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                });
              }),
            );

            const makeAppThreadForTest = (
              threadId: ThreadId,
              now: DateTime.Utc,
              title: string,
            ): OrchestrationV2AppThread => ({
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: ProjectId.make("project-pi-r33"),
              title,
              providerInstanceId: PI_INSTANCE_ID,
              modelSelection: MODEL_SELECTION,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: threadId,
              },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            });

            const adapter = yield* PiAdapterV2Driver.create({
              instanceId: PI_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: {
                enabled: true,
                binaryPath: "/host/bin/pi",
                launchArgs: "",
                customModels: [],
              },
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.Environment, { HOME: root, PATH: "/host/bin" }),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(HostProcess.HomeDirectory, root),
              Effect.provideService(AgentScope, AgentScope.defaultValue()),
            );

            const session = yield* adapter.openSession({
              threadId: THREAD_ID,
              providerSessionId: SESSION_ID,
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: wsLink,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            const now = yield* DateTime.now;
            const providerThread = yield* session.ensureThread({
              threadId: THREAD_ID,
              providerSessionId: SESSION_ID,
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: wsLink,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            assert.equal(spawnCount, 1);

            // Retarget symlink from dirA -> dirB.
            yield* fs.remove(wsLink);
            yield* fs.symlink(dirB, wsLink);

            // Case 1: Native wake arrives on child #1 while child #2 is switching sessions.
            const wakeRaceExit = yield* Effect.exit(
              session.startTurn({
                appThread: makeAppThreadForTest(THREAD_ID, now, "Pi wake race"),
                threadId: THREAD_ID,
                runId: RunId.make("run-pi-wake-race"),
                runOrdinal: 1,
                providerTurnOrdinal: 1,
                attemptId: RunAttemptId.make("attempt-wake-race"),
                rootNodeId: NodeId.make("node-wake-race"),
                providerThread,
                message: {
                  messageId: MessageId.make("msg-wake-race"),
                  text: "hello after retarget",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                },
                modelSelection: MODEL_SELECTION,
                runtimePolicy: {
                  cwd: wsLink,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                },
              }),
            );
            assert.isTrue(Exit.isFailure(wakeRaceExit));
            if (Exit.isFailure(wakeRaceExit)) {
              assert.include(String(wakeRaceExit.cause), "native background work");
            }
            // Child #1 must remain alive (NOT killed); child #2 was retired cleanly.
            assert.isFalse(killedChildren.includes(1));
            assert.isTrue(yield* session.hasPendingBackgroundWork!);

            // Case 2: Replacement child returning unexpected sessionFile fails before committing.
            // Open a fresh session on wsLink -> dirA, then retarget -> dirB with wrong-session-file mode.
            yield* fs.remove(wsLink);
            yield* fs.symlink(dirA, wsLink);
            spawnCount = 0;
            killedChildren.length = 0;
            mode = "wrong-session-file";
            const thread2Id = ThreadId.make("thread-pi-r33-sessionfile");
            const session2 = yield* adapter.openSession({
              threadId: thread2Id,
              providerSessionId: ProviderSessionId.make("session-pi-r33-sessionfile"),
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: wsLink,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            const providerThread2 = yield* session2.ensureThread({
              threadId: thread2Id,
              providerSessionId: ProviderSessionId.make("session-pi-r33-sessionfile"),
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: wsLink,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            yield* fs.remove(wsLink);
            yield* fs.symlink(dirB, wsLink);
            const wrongSessionExit = yield* Effect.exit(
              session2.startTurn({
                appThread: makeAppThreadForTest(thread2Id, now, "Pi wrong sessionFile"),
                threadId: thread2Id,
                runId: RunId.make("run-pi-wrong-sf"),
                runOrdinal: 1,
                providerTurnOrdinal: 1,
                attemptId: RunAttemptId.make("attempt-wrong-sf"),
                rootNodeId: NodeId.make("node-wrong-sf"),
                providerThread: providerThread2,
                message: {
                  messageId: MessageId.make("msg-wrong-sf"),
                  text: "hello wrong session",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                },
                modelSelection: MODEL_SELECTION,
                runtimePolicy: {
                  cwd: wsLink,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                },
              }),
            );
            assert.isTrue(Exit.isFailure(wrongSessionExit));
            assert.isFalse(killedChildren.includes(1));

            // Case 3 (R34 #2): Replacement child dying during `get_available_models` fails before
            // committing and keeps child #1 alive.
            yield* fs.remove(wsLink);
            yield* fs.symlink(dirA, wsLink);
            spawnCount = 0;
            killedChildren.length = 0;
            mode = "dead-replacement";
            const thread3Id = ThreadId.make("thread-pi-r34-dead-replacement");
            const session3 = yield* adapter.openSession({
              threadId: thread3Id,
              providerSessionId: ProviderSessionId.make("session-pi-r34-dead-replacement"),
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: wsLink,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            const providerThread3 = yield* session3.ensureThread({
              threadId: thread3Id,
              providerSessionId: ProviderSessionId.make("session-pi-r34-dead-replacement"),
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: wsLink,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            yield* fs.remove(wsLink);
            yield* fs.symlink(dirB, wsLink);
            const deadReplacementExit = yield* Effect.exit(
              session3.startTurn({
                appThread: makeAppThreadForTest(thread3Id, now, "Pi dead replacement"),
                threadId: thread3Id,
                runId: RunId.make("run-pi-dead-repl"),
                runOrdinal: 1,
                providerTurnOrdinal: 1,
                attemptId: RunAttemptId.make("attempt-dead-repl"),
                rootNodeId: NodeId.make("node-dead-repl"),
                providerThread: providerThread3,
                message: {
                  messageId: MessageId.make("msg-dead-repl"),
                  text: "hello dead replacement",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                },
                modelSelection: MODEL_SELECTION,
                runtimePolicy: {
                  cwd: wsLink,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                },
              }),
            );
            assert.isTrue(Exit.isFailure(deadReplacementExit));
            assert.isFalse(killedChildren.includes(1));

            // Case 4 (R35 #3): Replacement child whose stdout closes after `get_available_models`
            // while still running (exitCode pending) fails before commit and keeps child #1 alive.
            yield* fs.remove(wsLink);
            yield* fs.symlink(dirA, wsLink);
            spawnCount = 0;
            killedChildren.length = 0;
            mode = "stdout-closed-while-running";
            const thread4Id = ThreadId.make("thread-pi-r35-stdout-closed");
            const session4 = yield* adapter.openSession({
              threadId: thread4Id,
              providerSessionId: ProviderSessionId.make("session-pi-r35-stdout-closed"),
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: wsLink,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            const providerThread4 = yield* session4.ensureThread({
              threadId: thread4Id,
              providerSessionId: ProviderSessionId.make("session-pi-r35-stdout-closed"),
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: wsLink,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            yield* fs.remove(wsLink);
            yield* fs.symlink(dirB, wsLink);
            const stdoutClosedExit = yield* Effect.exit(
              session4.startTurn({
                appThread: makeAppThreadForTest(thread4Id, now, "Pi stdout closed"),
                threadId: thread4Id,
                runId: RunId.make("run-pi-stdout-closed"),
                runOrdinal: 1,
                providerTurnOrdinal: 1,
                attemptId: RunAttemptId.make("attempt-stdout-closed"),
                rootNodeId: NodeId.make("node-stdout-closed"),
                providerThread: providerThread4,
                message: {
                  messageId: MessageId.make("msg-stdout-closed"),
                  text: "hello stdout closed",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                },
                modelSelection: MODEL_SELECTION,
                runtimePolicy: {
                  cwd: wsLink,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                },
              }),
            );
            assert.isTrue(Exit.isFailure(stdoutClosedExit));
            assert.isFalse(killedChildren.includes(1));

            // Case 5 (R35 #4): Resume after retarget where `switch_session` is cancelled fails
            // BEFORE retiring child #1.
            yield* fs.remove(wsLink);
            yield* fs.symlink(dirA, wsLink);
            spawnCount = 0;
            killedChildren.length = 0;
            mode = "resume-cancelled";
            const thread5Id = ThreadId.make("thread-pi-r35-resume-cancelled");
            const session5 = yield* adapter.openSession({
              threadId: thread5Id,
              providerSessionId: ProviderSessionId.make("session-pi-r35-resume-cancelled"),
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: wsLink,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            const providerThread5 = yield* session5.ensureThread({
              threadId: thread5Id,
              providerSessionId: ProviderSessionId.make("session-pi-r35-resume-cancelled"),
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: wsLink,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            yield* fs.remove(wsLink);
            yield* fs.symlink(dirB, wsLink);
            const resumeCancelledExit = yield* Effect.exit(
              session5.ensureThread({
                threadId: thread5Id,
                providerSessionId: ProviderSessionId.make("session-pi-r35-resume-cancelled"),
                existingProviderThread: providerThread5,
                modelSelection: MODEL_SELECTION,
                runtimePolicy: {
                  cwd: wsLink,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                },
              }),
            );
            assert.isTrue(Exit.isFailure(resumeCancelledExit));
            assert.isFalse(killedChildren.includes(1));

            // Case 6 (R36 #1): Successful retarget swap while the old pump is blocked on an empty
            // queue publishes handoff state before sealing the old queue so the replacement stays
            // alive and serves subsequent turns cleanly.
            yield* fs.remove(wsLink);
            yield* fs.symlink(dirA, wsLink);
            spawnCount = 0;
            killedChildren.length = 0;
            mode = "successful-swap";
            const thread6Id = ThreadId.make("thread-pi-r36-successful-swap");
            const session6 = yield* adapter.openSession({
              threadId: thread6Id,
              providerSessionId: ProviderSessionId.make("session-pi-r36-successful-swap"),
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: wsLink,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            const providerThread6 = yield* session6.ensureThread({
              threadId: thread6Id,
              providerSessionId: ProviderSessionId.make("session-pi-r36-successful-swap"),
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: wsLink,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            // Yield so the event pump blocks on child #1's empty `events` queue before retargeting.
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            yield* fs.remove(wsLink);
            yield* fs.symlink(dirB, wsLink);
            const completedTurns = yield* Queue.unbounded<string>();
            yield* session6.events.pipe(
              Stream.runForEach((event) =>
                event.type === "turn.terminal"
                  ? Queue.offer(completedTurns, String(event.providerTurnId)).pipe(Effect.asVoid)
                  : Effect.void,
              ),
              Effect.ignore,
              Effect.forkScoped,
            );
            yield* session6.startTurn({
              appThread: makeAppThreadForTest(thread6Id, now, "Pi swap turn 1"),
              threadId: thread6Id,
              runId: RunId.make("run-pi-swap-1"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt-swap-1"),
              rootNodeId: NodeId.make("node-swap-1"),
              providerThread: providerThread6,
              message: {
                messageId: MessageId.make("msg-swap-1"),
                text: "first turn after swap",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: wsLink,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            assert.isDefined(yield* Queue.take(completedTurns));
            // Prove the replacement runtime was NOT retired by the old pump: a second turn succeeds!
            yield* session6.startTurn({
              appThread: makeAppThreadForTest(thread6Id, now, "Pi swap turn 2"),
              threadId: thread6Id,
              runId: RunId.make("run-pi-swap-2"),
              runOrdinal: 2,
              providerTurnOrdinal: 2,
              attemptId: RunAttemptId.make("attempt-swap-2"),
              rootNodeId: NodeId.make("node-swap-2"),
              providerThread: providerThread6,
              message: {
                messageId: MessageId.make("msg-swap-2"),
                text: "second turn on replacement",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: wsLink,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            assert.isDefined(yield* Queue.take(completedTurns));
          }),
        ),
    );

    it.effect(
      "forks into the replacement physical cwd when a real directory is replaced by a symlink whose target differs from the transcript header",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* fs.makeTempDirectoryScoped({ prefix: "pi-real-to-symlink-" });
            const workspacePath = path.join(root, "workspace");
            const movedAwayPath = path.join(root, "workspace-old");
            const newTarget = path.join(root, "new-target");
            yield* fs.makeDirectory(workspacePath, { recursive: true });
            yield* fs.makeDirectory(newTarget, { recursive: true });
            const realWorkspace = yield* fs.realPath(workspacePath);
            const realNewTarget = yield* fs.realPath(newTarget);
            const origSessionFile = path.join(root, "orig-session.jsonl");
            const forkedSessionFile = path.join(root, "forked-session.jsonl");
            yield* fs.writeFileString(
              origSessionFile,
              `${JSON.stringify({ type: "session", version: 3, id: "orig", timestamp: "2026-06-10T00:00:00.000Z", cwd: realWorkspace })}\n`,
            );
            yield* fs.writeFileString(
              forkedSessionFile,
              `${JSON.stringify({ type: "session", version: 3, id: "forked", timestamp: "2026-06-10T00:01:00.000Z", cwd: realNewTarget })}\n`,
            );

            const allLaunches: Array<{
              readonly cwd: string | undefined;
              readonly args: ReadonlyArray<string>;
            }> = [];
            const forkLaunches: Array<{
              readonly cwd: string | undefined;
              readonly args: ReadonlyArray<string>;
            }> = [];
            const switchedSessionPaths: Array<string> = [];
            let redirectSwitchToWrongFile: string | undefined;
            const encoder = new TextEncoder();
            const decoder = new TextDecoder();

            const spawner = ChildProcessSpawner.make((command) =>
              Effect.gen(function* () {
                if (!ChildProcess.isStandardCommand(command)) {
                  return yield* Effect.die("Expected StandardCommand");
                }
                const stringArgs = command.args.map((arg) => String(arg));
                allLaunches.push({ cwd: command.options.cwd, args: stringArgs });
                const isFork = stringArgs.includes("--fork");
                if (isFork) {
                  forkLaunches.push({ cwd: command.options.cwd, args: stringArgs });
                }
                const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
                const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
                let currentSessionFile = isFork
                  ? forkedSessionFile
                  : allLaunches.length === 1
                    ? origSessionFile
                    : path.join(root, `fresh-${allLaunches.length}.jsonl`);
                return ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(999_999_999),
                  exitCode: Deferred.await(exitDeferred),
                  exitStatus: Deferred.await(exitDeferred).pipe(
                    Effect.map((code) => ({ _tag: "Exited" as const, code })),
                  ),
                  isRunning: Deferred.isDone(exitDeferred).pipe(Effect.map((done) => !done)),
                  kill: () =>
                    Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(0)).pipe(
                      Effect.andThen(Queue.end(stdout)),
                      Effect.asVoid,
                    ),
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.forEach((chunk: Uint8Array) =>
                    Effect.gen(function* () {
                      const lines = decoder
                        .decode(chunk)
                        .split(/\r?\n/)
                        .filter((line) => line.trim().length > 0);
                      for (const line of lines) {
                        const req = JSON.parse(line) as Record<string, unknown>;
                        const id = req.id;
                        const type = req.type;
                        if (type === "new_session") {
                          currentSessionFile = origSessionFile;
                        }
                        if (type === "switch_session" && typeof req.sessionPath === "string") {
                          switchedSessionPaths.push(req.sessionPath);
                          currentSessionFile = redirectSwitchToWrongFile ?? req.sessionPath;
                        }
                        const data =
                          type === "get_state"
                            ? {
                                sessionFile: currentSessionFile,
                                model: { provider: "openai", id: "gpt-5" },
                              }
                            : type === "get_available_models"
                              ? { models: [{ provider: "openai", id: "gpt-5", name: "GPT-5" }] }
                              : type === "switch_session"
                                ? { cancelled: false }
                                : {};
                        yield* Queue.offer(
                          stdout,
                          encoder.encode(
                            `${JSON.stringify({ type: "response", id, command: type, success: true, data })}\n`,
                          ),
                        );
                        if (type === "prompt") {
                          yield* Queue.offer(
                            stdout,
                            encoder.encode(
                              `${JSON.stringify({ type: "agent_start" })}\n${JSON.stringify({
                                type: "agent_end",
                                messages: [],
                                willRetry: false,
                              })}\n${JSON.stringify({ type: "agent_settled" })}\n`,
                            ),
                          );
                        }
                      }
                    }),
                  ),
                  stdout: Stream.fromQueue(stdout),
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                });
              }),
            );

            const adapter = yield* PiAdapterV2Driver.create({
              instanceId: PI_INSTANCE_ID,
              displayName: undefined,
              enabled: true,
              environment: [],
              config: {
                enabled: true,
                binaryPath: "/host/bin/pi",
                launchArgs: "",
                customModels: [],
              },
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.Environment, { HOME: root, PATH: "/host/bin" }),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(HostProcess.HomeDirectory, root),
              Effect.provideService(AgentScope, AgentScope.defaultValue()),
            );

            const threadId = ThreadId.make("thread-pi-r43-real-to-symlink");
            const sessionId = ProviderSessionId.make("session-pi-r43-real-to-symlink");
            const session = yield* adapter.openSession({
              threadId,
              providerSessionId: sessionId,
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: realWorkspace,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            const now = yield* DateTime.now;
            const appThread: OrchestrationV2AppThread = {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: ProjectId.make("project-pi-r43"),
              title: "Pi real->symlink retarget",
              providerInstanceId: PI_INSTANCE_ID,
              modelSelection: MODEL_SELECTION,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: threadId,
              },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            };
            const providerThread = yield* session.ensureThread({
              threadId,
              providerSessionId: sessionId,
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: realWorkspace,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            assert.equal(forkLaunches.length, 0);

            // Move the original real directory away and replace its path with a symlink to newTarget.
            yield* fs.rename(realWorkspace, movedAwayPath);
            yield* fs.symlink(realNewTarget, realWorkspace);

            const completedTurns = yield* Queue.unbounded<string>();
            yield* session.events.pipe(
              Stream.runForEach((event) =>
                event.type === "turn.terminal"
                  ? Queue.offer(completedTurns, String(event.providerTurnId)).pipe(Effect.asVoid)
                  : Effect.void,
              ),
              Effect.ignore,
              Effect.forkScoped,
            );
            yield* session.startTurn({
              appThread,
              threadId,
              runId: RunId.make("run-pi-r43-retarget"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt-r43-retarget"),
              rootNodeId: NodeId.make("node-r43-retarget"),
              providerThread,
              message: {
                messageId: MessageId.make("msg-r43-retarget"),
                text: "turn after real->symlink retarget",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: realWorkspace,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            assert.isDefined(yield* Queue.take(completedTurns));
            assert.equal(forkLaunches.length, 1);
            assert.equal(forkLaunches[0]?.cwd, realNewTarget);
            assert.include(forkLaunches[0]?.args ?? [], origSessionFile);
            assert.deepEqual(switchedSessionPaths, [forkedSessionFile]);

            // R44 Finding 2: Cold reopen with the saved original native id AFTER realWorkspace
            // has already been replaced by a symlink to realNewTarget must NOT pass `--session`
            // for origSessionFile and must fork into realNewTarget instead.
            const launchesBeforeColdReopen = allLaunches.length;
            forkLaunches.length = 0;
            switchedSessionPaths.length = 0;
            const coldThreadId = ThreadId.make("thread-pi-r44-cold-reopen");
            const coldSessionId = ProviderSessionId.make("session-pi-r44-cold-reopen");
            const coldSession = yield* adapter.openSession({
              threadId: coldThreadId,
              providerSessionId: coldSessionId,
              initialNativeThreadId: origSessionFile,
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: realWorkspace,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            yield* coldSession.ensureThread({
              threadId: coldThreadId,
              providerSessionId: coldSessionId,
              existingProviderThread: providerThread,
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: realWorkspace,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            const coldInitialLaunch = allLaunches[launchesBeforeColdReopen];
            assert.equal(coldInitialLaunch?.cwd, realNewTarget);
            assert.notInclude(coldInitialLaunch?.args ?? [], "--session");
            assert.equal(forkLaunches.length, 1);
            assert.equal(forkLaunches[0]?.cwd, realNewTarget);
            assert.include(forkLaunches[0]?.args ?? [], origSessionFile);
            assert.deepEqual(switchedSessionPaths, [forkedSessionFile]);

            // R45 Finding 1: Cold reopen must fail instead of adopting an unexpected sessionFile
            // returned by get_state after switch_session.
            const wrongSessionFile = path.join(realNewTarget, "wrong-session.jsonl");
            redirectSwitchToWrongFile = wrongSessionFile;
            const mismatchThreadId = ThreadId.make("thread-pi-r45-switch-mismatch");
            const mismatchSessionId = ProviderSessionId.make("session-pi-r45-switch-mismatch");
            const mismatchSession = yield* adapter.openSession({
              threadId: mismatchThreadId,
              providerSessionId: mismatchSessionId,
              initialNativeThreadId: origSessionFile,
              modelSelection: MODEL_SELECTION,
              runtimePolicy: {
                cwd: realWorkspace,
                runtimeMode: "full-access",
                interactionMode: "default",
              },
            });
            const mismatchExit = yield* Effect.exit(
              mismatchSession.ensureThread({
                threadId: mismatchThreadId,
                providerSessionId: mismatchSessionId,
                existingProviderThread: providerThread,
                modelSelection: MODEL_SELECTION,
                runtimePolicy: {
                  cwd: realWorkspace,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                },
              }),
            );
            assert.isTrue(Exit.isFailure(mismatchExit));
            if (Exit.isFailure(mismatchExit)) {
              assert.include(String(mismatchExit.cause), "unexpected session file");
            }
          }),
        ),
    );
  });
});
