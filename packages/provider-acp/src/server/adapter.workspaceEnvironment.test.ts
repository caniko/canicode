// @effect-diagnostics nodeBuiltinImport:off -- Encode fixtures using direnv's on-disk format.
import * as NodeZlib from "node:zlib";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CheckpointId,
  MessageId,
  NodeId,
  ProjectId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import {
  WorkspaceEnvironmentService,
  workspaceBaselineFingerprint,
  type WorkspaceEnvironmentResolution,
} from "@t3tools/provider-core/server/workspaceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import { MinimumLogLevel } from "effect/References";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as TestClock from "effect/testing/TestClock";
import * as AcpErrors from "effect-acp/errors";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2RuntimeInput,
} from "./adapter.ts";

const deps = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
);
const instanceId = ProviderInstanceId.make("acp-workspace");
const threadId = ThreadId.make("acp-workspace");
const candidateError = new AcpErrors.AcpTransportError({
  detail: "candidate startup failed",
  cause: undefined,
});

const setup = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const cwd = path.join(root, "session");
  yield* fs.makeDirectory(cwd);
  const agent = yield* path.fromFileUrl(
    new URL("../../../../apps/server/scripts/acp-mock-agent.ts", import.meta.url),
  );
  const modelSelection = { instanceId, model: "default" };
  return {
    root,
    fs,
    path,
    agent,
    cwd,
    host: Layer.mock(ProviderHost.ProviderHost)({
      paths: {
        cwd,
        baseDir: root,
        stateDir: root,
        providerStatusCacheDir: root,
        attachmentsDir: root,
      },
      resolveAttachmentPath: () => null,
      settings: {
        get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
        changes: Stream.empty,
        subscribe: Effect.succeed(Stream.empty),
      },
    }),
    sessionInput: {
      threadId,
      providerSessionId: ProviderSessionId.make("acp-workspace"),
      modelSelection,
      runtimePolicy: ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd,
      }),
    },
  };
});

it.live.each(["absent", "not-allowed", "denied", "error", "defect"] as const)(
  "starts without a workspace delta for %s and redacts probe diagnostics",
  (status) =>
    Effect.gen(function* () {
      const h = yield* setup();
      const messages: unknown[] = [];
      const resolver = Layer.mock(WorkspaceEnvironmentService)({
        resolve: ({ cwd, baselineGeneration }) => {
          expect(cwd).toBe(h.cwd);
          if (status === "defect") return Effect.die(new Error("DIRENV_DIFF=fixture-secret"));
          const info = { cwd, baselineGeneration, rcPath: h.path.join(cwd, ".envrc") };
          return Effect.succeed<WorkspaceEnvironmentResolution>(
            status === "error"
              ? { ...info, status, reason: "DIRENV_DIFF=fixture-secret" }
              : { ...info, status },
          );
        },
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: { command: process.execPath, entrypoint: undefined },
        flavor: {
          consumesWorkspaceEnvironment: true,
          driver: ProviderDriverKind.make("acpRegistry"),
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (input) => {
            expect(input.workspaceEnvironmentDelta).toEqual({});
            return AcpSessionRuntime.make({
              ...input,
              spawn: { command: process.execPath, args: [h.agent], cwd: input.cwd },
            });
          },
        },
      }).pipe(Effect.provide(Layer.merge(h.host, resolver)));
      yield* adapter.openSession(h.sessionInput).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make(({ message, cause }) => {
              messages.push({ message, cause });
            }),
          ]),
        ),
        Effect.provideService(MinimumLogLevel, "Debug"),
      );
      const diagnostics = JSON.stringify(messages);
      expect(diagnostics).toContain(`"status":"${status === "defect" ? "error" : status}"`);
      expect(diagnostics).not.toMatch(/DIRENV_DIFF|fixture-secret/);
    }).pipe(Effect.provide(deps)),
);

it.live("does not probe direnv for a flavor without workspace consumers", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    let probes = 0;
    const resolver = Layer.mock(WorkspaceEnvironmentService)({
      resolve: () => {
        probes++;
        return Effect.die("A flavor without workspace consumers must not probe direnv");
      },
    });
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      selfInvocation: { command: process.execPath, entrypoint: undefined },
      flavor: {
        driver: ProviderDriverKind.make("acpRegistry"),
        capabilities: AcpProviderCapabilitiesV2,
        makeRuntime: (input) => {
          expect(input).not.toHaveProperty("workspaceEnvironmentDelta");
          return AcpSessionRuntime.make({
            ...input,
            spawn: { command: process.execPath, args: [h.agent], cwd: input.cwd },
          });
        },
      },
    }).pipe(Effect.provide(Layer.merge(h.host, resolver)));
    yield* adapter.openSession(h.sessionInput);
    expect(probes).toBe(0);
  }).pipe(Effect.provide(deps)),
);

it.live(
  "keeps terminal deltas scoped to their cwd and commits replacement deltas only on success",
  () =>
    Effect.gen(function* () {
      const h = yield* setup();
      const windows = (yield* HostProcess.Platform) === "win32";
      const alias = h.path.join(h.root, "alias");
      const nested = h.path.join(h.root, "nested");
      const target = h.path.join(nested, "target");
      const other = h.path.join(nested, "other");
      const missing = h.path.join(nested, "missing");
      yield* h.fs.makeDirectory(target, { recursive: true });
      yield* h.fs.makeDirectory(other);
      yield* h.fs.makeDirectory(h.path.join(h.root, "other"));
      yield* h.fs.writeFileString(h.path.join(nested, "file"), "not a directory");
      if (!windows) {
        yield* h.fs.symlink(h.cwd, alias);
        yield* h.fs.symlink(target, h.path.join(h.root, "traversal"));
      }
      const sessionInput = {
        ...h.sessionInput,
        runtimePolicy: { ...h.sessionInput.runtimePolicy, cwd: windows ? h.cwd : alias },
      };
      const unavailable = new Map(
        (["absent", "not-allowed", "denied", "error"] as const).map(
          (status) => [h.path.join(h.root, status), status] as const,
        ),
      );
      for (const cwd of unavailable.keys()) yield* h.fs.makeDirectory(cwd);
      const separator = windows ? ";" : ":";
      const hostEnvironment = {
        PATH: ["/direnv/tools", "/initial/host"].join(separator),
        VIRTUAL_ENV: "inherited-venv",
        DIRENV_DIFF: NodeZlib.deflateSync(
          JSON.stringify({
            p: { PATH: "/initial/host" },
            n: {
              PATH: ["/direnv/tools", "/initial/host"].join(separator),
              VIRTUAL_ENV: "inherited-venv",
            },
          }),
        ).toString("base64url"),
      };
      let generation = "original";
      let failCandidate = false;
      const resolveCalls: string[] = [];
      const baselineGenerations: string[] = [];
      const runtimeInputs: AcpAdapterV2RuntimeInput[] = [];
      const resolver = Layer.mock(WorkspaceEnvironmentService)({
        resolve: ({ cwd, baselineGeneration }) =>
          Effect.gen(function* () {
            resolveCalls.push(cwd);
            baselineGenerations.push(baselineGeneration);
            if (!windows && resolveCalls.length === 1) {
              // The launch occurs after the alias changes, but must use the probed directory.
              yield* h.fs.remove(alias);
              yield* h.fs.symlink(target, alias);
            }
            const info = { cwd, baselineGeneration, rcPath: h.path.join(cwd, ".envrc") };
            const status = unavailable.get(cwd);
            if (status === "error") return { ...info, status, reason: "fixture error" } as const;
            if (status !== undefined) return { ...info, status } as const;
            return {
              ...info,
              status: "ready",
              source: "approved-local",
              generation,
              resolvedAtMs: 0,
              delta: {
                WORKSPACE_VALUE: cwd === other ? "other" : generation,
                WORKSPACE_REMOVE: null,
              },
            } satisfies WorkspaceEnvironmentResolution;
          }).pipe(Effect.orDie),
      });
      type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const createHandlers: Parameters<Runtime["handleCreateTerminal"]>[0][] = [];
      const outputHandlers: Parameters<Runtime["handleTerminalOutput"]>[0][] = [];
      const waitHandlers: Parameters<Runtime["handleTerminalWaitForExit"]>[0][] = [];
      const mcp = yield* McpProviderSessions.McpProviderSessions;
      yield* mcp.set({
        environmentId: EnvironmentId.make("test"),
        threadId,
        providerInstanceId: instanceId,
        providerSessionId: "workspace-mcp",
        endpoint: "http://127.0.0.1:43126/mcp",
        authorizationHeader: "Bearer terminal-test",
        browserToolsAvailable: false,
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: { command: process.execPath, entrypoint: undefined },
        clientTerminals: {
          environment: {
            ...hostEnvironment,
            WORKSPACE_REMOVE: "inherited",
            BASH_ENV: "host-shell-hook",
          },
        },
        flavor: {
          driver: ProviderDriverKind.make("acpRegistry"),
          consumesWorkspaceEnvironment: true,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: Effect.fnUntraced(function* (input) {
            runtimeInputs.push(input);
            const runtime = yield* AcpSessionRuntime.make({
              ...input,
              spawn: { command: process.execPath, args: [h.agent], cwd: input.cwd },
            });
            return {
              ...runtime,
              ...(failCandidate ? { start: () => Effect.fail(candidateError) } : {}),
              handleCreateTerminal: (handler) =>
                Effect.sync(() => {
                  createHandlers.push(handler);
                }),
              handleTerminalOutput: (handler) =>
                Effect.sync(() => {
                  outputHandlers.push(handler);
                }),
              handleTerminalWaitForExit: (handler) =>
                Effect.sync(() => {
                  waitHandlers.push(handler);
                }),
            };
          }),
        },
      }).pipe(
        Effect.provide(Layer.merge(h.host, resolver)),
        Effect.provideService(HostProcess.Environment, hostEnvironment),
      );
      const session = yield* adapter.openSession(sessionInput);
      const providerThread = yield* session.ensureThread(sessionInput);
      const sessionId = providerThread.nativeThreadRef?.nativeId;
      if (sessionId == null) return yield* Effect.die("Missing live ACP session id");
      const probe = Effect.fnUntraced(function* (
        cwd?: string,
        create?: Parameters<Runtime["handleCreateTerminal"]>[0],
      ) {
        const created = yield* (create ?? createHandlers.at(-1)!)(
          {
            sessionId,
            command: process.execPath,
            args: [
              "-e",
              `const env = process.env;
               console.log(env.BASH_ENV || env.T3_ACP_MCP_AUTHORIZATION || env.VIRTUAL_ENV ||
                 [env.WORKSPACE_VALUE, env.WORKSPACE_REMOVE].join(':'));`,
            ],
            ...(cwd === undefined ? {} : { cwd }),
          },
          { requestId: "probe-create", method: "terminal/create" },
        );
        const terminal = { sessionId, terminalId: created.terminalId };
        yield* waitHandlers.at(-1)!(terminal, {
          requestId: "probe-wait",
          method: "terminal/wait_for_exit",
        });
        const { output } = yield* outputHandlers.at(-1)!(terminal, {
          requestId: "probe-output",
          method: "terminal/output",
        });
        return output.trim();
      });
      expect(runtimeInputs[0]?.cwd).toBe(h.cwd);
      expect(runtimeInputs[0]?.runtimePolicy).toBe(sessionInput.runtimePolicy);
      expect(runtimeInputs[0]?.processEnvironment?.T3_ACP_MCP_AUTHORIZATION).toBe(
        "Bearer terminal-test",
      );
      expect(runtimeInputs[0]?.workspaceEnvironmentDelta?.WORKSPACE_VALUE).toBe("original");
      expect(runtimeInputs[0]?.runtimePolicy).not.toHaveProperty("workspaceEnvironmentDelta");
      expect(yield* probe()).toBe("original:");
      expect(yield* probe(".")).toBe("original:");
      expect(yield* probe("../nested/other")).toBe("other:");
      const probesBeforeInvalidCwd = resolveCalls.length;
      for (const component of ["missing", "file"]) {
        expect(yield* Effect.result(probe(`../nested/${component}/../other`))).toMatchObject({
          _tag: "Failure",
          failure: { errorMessage: "Could not resolve the ACP terminal working directory." },
        });
      }
      expect(resolveCalls).toHaveLength(probesBeforeInvalidCwd);
      if (!windows) {
        expect(yield* probe("../traversal/../other")).toBe("other:");
        expect(Result.isFailure(yield* Effect.result(probe("../traversal/../missing")))).toBe(true);
        expect(resolveCalls.at(-1)).toBe(missing);
      }
      expect(resolveCalls.slice(0, 2)).toEqual([h.cwd, other]);
      expect(new Set(baselineGenerations)).toEqual(
        new Set([workspaceBaselineFingerprint({ PATH: "/initial/host" }, windows)]),
      );
      hostEnvironment.PATH += `${separator}/refreshed/host`;
      for (const cwd of unavailable.keys()) expect(yield* probe(cwd)).toBe(":inherited");
      expect(resolveCalls.slice(-unavailable.size)).toEqual([...unavailable.keys()]);
      expect(new Set(baselineGenerations)).toEqual(
        new Set([
          workspaceBaselineFingerprint({ PATH: "/initial/host" }, windows),
          workspaceBaselineFingerprint(
            { PATH: ["/initial/host", "/refreshed/host"].join(separator) },
            windows,
          ),
        ]),
      );
      hostEnvironment.PATH = ["/direnv/tools", "/initial/host"].join(separator);
      if (!windows) {
        yield* h.fs.remove(alias);
        yield* h.fs.symlink(h.cwd, alias);
      }
      const retiredCreate = createHandlers.at(-1)!;

      const rollback = session.rollbackThread({
        providerThread,
        providerThreadTurns: [],
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("workspace-rollback"),
          appRunOrdinal: 0,
        },
      });
      generation = "failed-candidate";
      failCandidate = true;
      expect(Result.isFailure(yield* Effect.result(rollback))).toBe(true);
      expect(runtimeInputs.at(-1)?.workspaceEnvironmentDelta?.WORKSPACE_VALUE).toBe(
        "failed-candidate",
      );
      expect(yield* probe()).toBe("original:");

      generation = "replacement";
      failCandidate = false;
      yield* rollback;
      expect(yield* probe()).toBe("replacement:");
      const probeCount = resolveCalls.length;
      expect(yield* Effect.result(probe(other, retiredCreate))).toMatchObject({
        _tag: "Failure",
        failure: { errorMessage: "The ACP runtime has been replaced." },
      });
      expect(resolveCalls).toHaveLength(probeCount);
    }).pipe(Effect.provide(deps)),
);

type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];

const openTerminalSession = Effect.fnUntraced(function* (options: {
  resolve: WorkspaceEnvironmentService["Service"]["resolve"];
  wrapRuntime?: (runtime: Runtime) => Runtime;
}) {
  const h = yield* setup();
  let handler: Parameters<Runtime["handleCreateTerminal"]>[0] | undefined;
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    selfInvocation: { command: process.execPath, entrypoint: undefined },
    clientTerminals: {},
    flavor: {
      driver: ProviderDriverKind.make("acpRegistry"),
      consumesWorkspaceEnvironment: true,
      capabilities: AcpProviderCapabilitiesV2,
      makeRuntime: Effect.fnUntraced(function* (input) {
        const runtime = yield* AcpSessionRuntime.make({
          ...input,
          spawn: { command: process.execPath, args: [h.agent], cwd: input.cwd },
        });
        return {
          ...(options.wrapRuntime?.(runtime) ?? runtime),
          handleCreateTerminal: (create) =>
            Effect.sync(() => {
              handler = create;
            }),
        };
      }),
    },
  }).pipe(
    Effect.provide(
      Layer.merge(
        h.host,
        Layer.mock(WorkspaceEnvironmentService)({
          resolve: options.resolve,
        }),
      ),
    ),
  );
  const session = yield* adapter.openSession(h.sessionInput);
  const providerThread = yield* session.ensureThread(h.sessionInput);
  const sessionId = providerThread.nativeThreadRef?.nativeId;
  if (handler === undefined || sessionId == null)
    return yield* Effect.die("Missing ACP terminal handler");
  const create = handler;
  const createTerminal = (command: string, cwd?: string) =>
    create(
      { sessionId, command, ...(cwd === undefined ? {} : { cwd }) },
      {
        requestId: "terminal-request",
        method: "terminal/create",
      },
    );
  return { ...h, session, providerThread, createTerminal };
});

it.live("rejects a terminal create queued behind an admitted spawn when replacement commits", () =>
  Effect.gen(function* () {
    const candidateStarted = yield* Deferred.make<void>();
    const allowCandidate = yield* Deferred.make<void>();
    const spawnAdmitted = yield* Deferred.make<void>();
    const allowSpawn = yield* Deferred.make<void>();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    let runtimeCount = 0;
    const terminalSpawns: string[] = [];
    const h = yield* openTerminalSession({
      resolve: (request) => Effect.succeed({ ...request, status: "absent" }),
      wrapRuntime: (runtime) =>
        ++runtimeCount === 1
          ? runtime
          : {
              ...runtime,
              start: (...args) =>
                runtime.start(...args).pipe(
                  Effect.tap(() => Deferred.succeed(candidateStarted, undefined)),
                  Effect.tap(() => Deferred.await(allowCandidate)),
                ),
            },
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              command._tag !== "StandardCommand" ||
              !command.command.startsWith("test-terminal-")
            ) {
              return yield* spawner.spawn(command);
            }
            terminalSpawns.push(command.command);
            yield* Deferred.succeed(spawnAdmitted, undefined);
            yield* Deferred.await(allowSpawn);
            // Supply a real, short-lived handle after the test-controlled admission gate.
            return yield* spawner.spawn(
              ChildProcess.make(process.execPath, ["-e", ""], command.options),
            );
          }),
        ),
      ),
    );
    const rollback = yield* h.session
      .rollbackThread({
        providerThread: h.providerThread,
        providerThreadTurns: [],
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("queued-create"),
          appRunOrdinal: 0,
        },
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(candidateStarted);
    const admitted = yield* h
      .createTerminal("test-terminal-admitted")
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(spawnAdmitted);
    yield* Deferred.succeed(allowCandidate, undefined);
    yield* Effect.yieldNow;
    const queued = yield* h
      .createTerminal("test-terminal-stale")
      .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
    expect(rollback.pollUnsafe()).toBeUndefined();
    expect(queued.pollUnsafe()).toBeUndefined();
    yield* Deferred.succeed(allowSpawn, undefined);
    yield* Fiber.join(admitted);
    yield* Fiber.join(rollback);
    expect(yield* Fiber.join(queued)).toMatchObject({
      _tag: "Failure",
      failure: { errorMessage: "The ACP runtime has been replaced." },
    });
    expect(terminalSpawns).toEqual(["test-terminal-admitted"]);
  }).pipe(Effect.provide(deps)),
);

it.live("does not start a cross-cwd probe when live terminal capacity is exhausted", () =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const terminalExit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
    const child = ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      exitCode: Deferred.await(terminalExit),
      exitStatus: Deferred.await(terminalExit).pipe(
        Effect.map((code) => ({ _tag: "Exited", code })),
      ),
      isRunning: Effect.succeed(true),
      kill: () => Effect.void,
      stdin: Sink.drain,
      stdout: Stream.empty,
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
    const probes: string[] = [];
    const h = yield* openTerminalSession({
      resolve: (request) =>
        Effect.sync(() => {
          probes.push(request.cwd);
          return { ...request, status: "absent" };
        }),
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          command._tag === "StandardCommand" && command.command === "hold-terminal"
            ? Effect.succeed(child)
            : spawner.spawn(command),
        ),
      ),
    );
    yield* Effect.addFinalizer(() =>
      Deferred.succeed(terminalExit, ChildProcessSpawner.ExitCode(0)),
    );
    yield* Effect.forEach(Array.from({ length: 16 }), () => h.createTerminal("hold-terminal"), {
      discard: true,
    });
    expect(yield* Effect.result(h.createTerminal("hold-terminal", h.root))).toMatchObject({
      _tag: "Failure",
      failure: { errorMessage: expect.stringContaining("16 concurrent terminals") },
    });
    expect(probes).toEqual([h.cwd]);
  }).pipe(Effect.provide(deps)),
);

it.effect(
  "holds a cross-cwd probe slot until the subprocess settles after caller interruption",
  () =>
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const releaseProbes = Promise.withResolvers<void>();
      const saturated = yield* Deferred.make<void>();
      const fifthResolvedCwd = yield* Deferred.make<void>();
      const fs = yield* FileSystem.FileSystem;
      let fifthCwd: string | undefined;
      let probes = 0;
      let inFlight = 0;
      let peak = 0;
      const h = yield* openTerminalSession({
        resolve: (request) =>
          Effect.gen(function* () {
            if (!request.cwd.endsWith("session")) {
              probes++;
              peak = Math.max(peak, ++inFlight);
              if (probes === 4) yield* Deferred.succeed(saturated, undefined);
              yield* Effect.promise(() =>
                releaseProbes.promise.finally(() => {
                  inFlight--;
                }),
              );
            }
            return { ...request, status: "absent" };
          }),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          stat: (cwd) =>
            fs
              .stat(cwd)
              .pipe(
                Effect.tap(() =>
                  cwd === fifthCwd ? Deferred.succeed(fifthResolvedCwd, undefined) : Effect.void,
                ),
              ),
        }),
      );
      yield* Effect.gen(function* () {
        const running = yield* Effect.forEach(Array.from({ length: 4 }), () =>
          h
            .createTerminal("missing-terminal-command", h.root)
            .pipe(Effect.result, Effect.forkIn(scope)),
        );
        yield* Deferred.await(saturated);
        const interrupted = yield* Fiber.interrupt(running[0]!).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        fifthCwd = h.path.join(h.root, "fifth");
        yield* h.fs.makeDirectory(fifthCwd);
        const fifth = yield* h
          .createTerminal("missing-terminal-command", `${fifthCwd}${h.path.sep}.`)
          .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(fifthResolvedCwd);
        yield* TestClock.adjust("25 millis");
        expect(probes).toBe(4);
        releaseProbes.resolve();
        yield* Fiber.join(interrupted);
        yield* Fiber.join(fifth);
        expect(probes).toBe(5);
        expect(peak).toBe(4);
      }).pipe(Effect.ensuring(Effect.sync(() => releaseProbes.resolve())));
    }).pipe(Effect.provide(deps)),
);

it.live("rechecks the new turn's execution policy after the cross-cwd probe", () =>
  Effect.gen(function* () {
    const probeStarted = yield* Deferred.make<void>();
    const resumeProbe = yield* Deferred.make<void>();
    const h = yield* openTerminalSession({
      resolve: (request) =>
        Effect.gen(function* () {
          if (!request.cwd.endsWith("session")) {
            yield* Deferred.succeed(probeStarted, undefined);
            yield* Deferred.await(resumeProbe);
          }
          return { ...request, status: "absent" };
        }),
    });
    const pending = yield* h
      .createTerminal("must-not-spawn", h.root)
      .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
    yield* Effect.gen(function* () {
      yield* Deferred.await(probeStarted);
      const now = yield* DateTime.now;
      const { modelSelection } = h.sessionInput;
      const runtimePolicy = ProviderAdapterV2RuntimePolicy.make({
        ...h.sessionInput.runtimePolicy,
        runtimeMode: "approval-required",
      });
      yield* h.session.startTurn({
        ...h.sessionInput,
        providerThread: h.providerThread,
        runtimePolicy,
        runId: RunId.make("policy-change"),
        attemptId: RunAttemptId.make("policy-change"),
        rootNodeId: NodeId.make("policy-change"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        message: {
          messageId: MessageId.make("policy-change"),
          createdBy: "user",
          creationSource: "server",
          text: "Check policy",
          attachments: [],
        },
        appThread: {
          id: threadId,
          projectId: ProjectId.make("acp-workspace"),
          createdBy: "user",
          creationSource: "server",
          title: "Test policy change",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: h.providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
    }).pipe(Effect.ensuring(Deferred.succeed(resumeProbe, undefined)));
    expect(yield* Fiber.join(pending)).toMatchObject({
      _tag: "Failure",
      failure: { errorMessage: expect.stringContaining("requires approval for terminal/create") },
    });
  }).pipe(Effect.provide(deps)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "resolves symlinked startup cwd components before folding ..",
  () =>
    Effect.gen(function* () {
      const h = yield* setup();
      const target = h.path.join(h.root, "target");
      const targetSession = h.path.join(target, "session");
      const targetOther = h.path.join(target, "other");
      const alias = h.path.join(h.root, "alias");
      yield* h.fs.makeDirectory(targetSession, { recursive: true });
      yield* h.fs.makeDirectory(targetOther, { recursive: true });
      yield* h.fs.makeDirectory(h.path.join(h.root, "other"), { recursive: true });
      yield* h.fs.symlink(targetSession, alias);
      const probed: string[] = [];
      const launched: string[] = [];
      const resolver = Layer.mock(WorkspaceEnvironmentService)({
        resolve: ({ cwd, baselineGeneration }) => {
          probed.push(cwd);
          return Effect.succeed({ status: "absent", cwd, baselineGeneration });
        },
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: { command: process.execPath, entrypoint: undefined },
        flavor: {
          consumesWorkspaceEnvironment: true,
          driver: ProviderDriverKind.make("acpRegistry"),
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (input) => {
            launched.push(input.cwd);
            return AcpSessionRuntime.make({
              ...input,
              spawn: { command: process.execPath, args: [h.agent], cwd: input.cwd },
            });
          },
        },
      }).pipe(Effect.provide(Layer.merge(h.host, resolver)));
      const session = yield* adapter.openSession({
        ...h.sessionInput,
        runtimePolicy: ProviderAdapterV2RuntimePolicy.make({
          ...h.sessionInput.runtimePolicy,
          cwd: `${alias}/../other`,
        }),
      });
      expect(probed).toEqual([targetOther]);
      expect(launched).toEqual([targetOther]);
      expect(session.providerSession.cwd).toBe(targetOther);
      // S24: `..` inside a symlink target resolves via kernel realpath(3), not lexical folding.
      const nestedLeaf = h.path.join(h.root, "nested", "leaf");
      const nestedOther = h.path.join(h.root, "nested", "other");
      const hop = h.path.join(h.root, "hop");
      const nestedAlias = h.path.join(h.root, "nested-alias");
      yield* h.fs.makeDirectory(nestedLeaf, { recursive: true });
      yield* h.fs.makeDirectory(nestedOther, { recursive: true });
      yield* h.fs.symlink(nestedLeaf, hop);
      yield* h.fs.symlink(`${hop}/../other`, nestedAlias);
      const nestedSession = yield* adapter.openSession({
        ...h.sessionInput,
        providerSessionId: ProviderSessionId.make("acp-workspace-nested-link"),
        runtimePolicy: ProviderAdapterV2RuntimePolicy.make({
          ...h.sessionInput.runtimePolicy,
          cwd: nestedAlias,
        }),
      });
      expect(probed.at(-1)).toBe(nestedOther);
      expect(launched.at(-1)).toBe(nestedOther);
      expect(nestedSession.providerSession.cwd).toBe(nestedOther);
      const missingResult = yield* adapter
        .openSession({
          ...h.sessionInput,
          providerSessionId: ProviderSessionId.make("acp-workspace-missing-parent"),
          runtimePolicy: ProviderAdapterV2RuntimePolicy.make({
            ...h.sessionInput.runtimePolicy,
            cwd: `${h.path.join(h.root, "missing")}/../other`,
          }),
        })
        .pipe(Effect.result);
      expect(Result.isFailure(missingResult)).toBe(true);
      expect(probed).toEqual([targetOther, nestedOther]);
      expect(launched).toEqual([targetOther, nestedOther]);
    }).pipe(Effect.provide(deps)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "re-resolves same-cwd terminals after host baseline changes and binds canonical cwd to file callbacks",
  () =>
    Effect.gen(function* () {
      const h = yield* setup();
      const targetDir = h.path.join(h.root, "target");
      const targetSub = h.path.join(targetDir, "sub");
      const targetOther = h.path.join(targetDir, "other");
      const alias = h.path.join(h.root, "alias");
      yield* h.fs.makeDirectory(targetSub, { recursive: true });
      yield* h.fs.makeDirectory(targetOther, { recursive: true });
      yield* h.fs.symlink(targetSub, alias);
      const startupCwd = `${alias}/../other`;
      const hostEnvironment: NodeJS.ProcessEnv = { ...process.env, HOST_GEN: "v1" };
      const resolveBaselines: Array<string> = [];
      const readCwds: Array<string | null> = [];
      const createHandlers: Array<Parameters<Runtime["handleCreateTerminal"]>[0]> = [];
      const readHandlers: Array<Parameters<Runtime["handleReadTextFile"]>[0]> = [];
      const resolver = Layer.mock(WorkspaceEnvironmentService)({
        resolve: ({ cwd, baselineGeneration }) => {
          resolveBaselines.push(baselineGeneration);
          return Effect.succeed({
            status: "ready",
            cwd,
            baselineGeneration,
            rcPath: `${cwd}/.envrc`,
            source: "approved-local",
            generation: `gen-${resolveBaselines.length}`,
            resolvedAtMs: 0,
            delta: { WORKSPACE_GEN: `gen-${resolveBaselines.length}` },
          });
        },
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: { command: process.execPath, entrypoint: undefined },
        clientTerminals: { environment: hostEnvironment },
        flavor: {
          consumesWorkspaceEnvironment: true,
          driver: ProviderDriverKind.make("acpRegistry"),
          capabilities: AcpProviderCapabilitiesV2,
          clientFileSystem: {
            readTextFile: (_request, cwd) => {
              readCwds.push(cwd);
              return Effect.succeed({ content: "ok" });
            },
          },
          makeRuntime: Effect.fnUntraced(function* (input) {
            const runtime = yield* AcpSessionRuntime.make({
              ...input,
              spawn: { command: process.execPath, args: [h.agent], cwd: input.cwd },
            });
            return {
              ...runtime,
              handleCreateTerminal: (handler) =>
                Effect.sync(() => {
                  createHandlers.push(handler);
                }),
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readHandlers.push(handler);
                }),
            };
          }),
        },
      }).pipe(
        Effect.provide(Layer.merge(h.host, resolver)),
        Effect.provideService(HostProcess.Environment, hostEnvironment),
      );
      const sessionInput = {
        ...h.sessionInput,
        runtimePolicy: ProviderAdapterV2RuntimePolicy.make({
          ...h.sessionInput.runtimePolicy,
          cwd: startupCwd,
        }),
      };
      const session = yield* adapter.openSession(sessionInput);
      const providerThread = yield* session.ensureThread(sessionInput);
      const sessionId = providerThread.nativeThreadRef?.nativeId;
      if (sessionId == null) return yield* Effect.die("Missing live ACP session id");
      expect(resolveBaselines).toHaveLength(1);
      // Same-cwd terminal before host refresh reuses startup delta without re-probing.
      yield* createHandlers.at(-1)!(
        { sessionId, command: "missing-terminal-command" },
        { requestId: "t1", method: "terminal/create" },
      ).pipe(Effect.ignore);
      expect(resolveBaselines).toHaveLength(1);
      // After host baseline changes, same-cwd terminal must re-resolve instead of reusing stale delta.
      hostEnvironment.HOST_GEN = "v2";
      yield* createHandlers.at(-1)!(
        { sessionId, command: "missing-terminal-command" },
        { requestId: "t2", method: "terminal/create" },
      ).pipe(Effect.ignore);
      expect(resolveBaselines).toHaveLength(2);
      expect(resolveBaselines[1]).not.toBe(resolveBaselines[0]);
      // File callback receives bound canonical cwd when policy.cwd names the session cwd.
      yield* readHandlers.at(-1)!(
        { sessionId, path: "file.txt" },
        { requestId: "r1", method: "fs/read_text_file" },
      );
      expect(readCwds).toEqual([targetOther]);
    }).pipe(Effect.provide(deps)),
);
