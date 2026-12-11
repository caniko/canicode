// @effect-diagnostics nodeBuiltinImport:off -- Encode fixtures using direnv's on-disk format.
import * as NodeZlib from "node:zlib";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Sink from "effect/Sink";
import * as TestClock from "effect/testing/TestClock";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";

import {
  makeAcpClientTerminals,
  resolveEmbeddedTerminalContent,
  type AcpClientTerminals,
} from "./clientTerminals.ts";

const withTerminals = <A, E>(use: (terminals: AcpClientTerminals) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const terminals = yield* makeAcpClientTerminals({
      defaultCwd: process.cwd(),
    });
    return yield* use(terminals).pipe(Effect.ensuring(terminals.disposeAll));
  }).pipe(Effect.provide(NodeServices.layer));

describe("AcpClientTerminals", () => {
  it.live("runs a command, buffers output, and reports the exit status", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "session",
          command: process.execPath,
          args: ["-e", "console.log('hello from acp'); process.exit(3);"],
        });

        const exit = yield* terminals.waitForExit({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(exit.exitCode).toBe(3);

        const output = yield* terminals.output({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(output.output).toContain("hello from acp");
        expect(output.truncated).toBe(false);
        expect(output.exitStatus?.exitCode).toBe(3);
      }),
    ),
  );

  it.live("resolves terminal environment from the requesting ACP session", () =>
    Effect.gen(function* () {
      const inheritedEnvironment = yield* HostProcess.Environment;
      const terminals = yield* makeAcpClientTerminals({
        defaultCwd: process.cwd(),
        environmentForSession: (sessionId) =>
          sessionId === "unknown"
            ? undefined
            : {
                T3_ACP_MCP_AUTHORIZATION: sessionId === "session-a" ? "token-a" : "token-b",
                T3CODE_THREAD_ID: sessionId,
              },
      });
      yield* Effect.addFinalizer(() => terminals.disposeAll);
      inheritedEnvironment.T3_TEST_INHERITED = "refreshed";

      for (const [sessionId, expected] of [
        ["session-a", "token-a||session-a|refreshed|T3_TEST_OVERRIDE=request"],
        ["session-b", "token-b||session-b|refreshed|T3_TEST_OVERRIDE=request"],
        ["unknown", "|||refreshed|T3_TEST_OVERRIDE=inherited"],
      ] as const) {
        const created = yield* terminals.create({
          sessionId,
          command: process.execPath,
          args: [
            "-e",
            "const env = process.env; process.stdout.write([env.T3_ACP_MCP_AUTHORIZATION ?? '', env.t3_Acp_Mcp_Endpoint ?? '', env.T3CODE_THREAD_ID ?? '', env.T3_TEST_INHERITED, ...Object.keys(env).filter((name) => name.toUpperCase() === 'T3_TEST_OVERRIDE').map((name) => name + '=' + env[name])].join('|'))",
          ],
          ...(sessionId === "unknown"
            ? {}
            : {
                env: [
                  { name: "T3_TEST_OVERRIDE", value: "first" },
                  { name: "t3_Test_Override", value: "second" },
                  { name: "T3_TEST_OVERRIDE", value: "request" },
                ],
              }),
        });
        yield* terminals.waitForExit({ sessionId, terminalId: created.terminalId });
        const output = yield* terminals.output({ sessionId, terminalId: created.terminalId });
        expect(output.output).toBe(expected);
      }
    }).pipe(
      Effect.provideService(HostProcess.Environment, {
        ...process.env,
        T3_ACP_MCP_AUTHORIZATION: "launching-thread-token",
        t3_Acp_Mcp_Endpoint: "launching-thread-endpoint",
        T3CODE_THREAD_ID: "launching-thread",
        T3_TEST_INHERITED: "kept",
        T3_TEST_OVERRIDE: "inherited",
      }),
      // Exercise Windows' case-insensitive variable names on every OS.
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.live("uses the Windows instance PATH for Git and trusts only the session thread id", () =>
    Effect.gen(function* () {
      const lookupPaths: Array<string | undefined> = [];
      const terminals = yield* makeAcpClientTerminals({
        defaultCwd: process.cwd(),
        shellCommands: true,
        environment: {
          ...process.env,
          PATH: "/host",
          WORKSPACE_REMOVE: "host-value",
          t3_Acp_Mcp_Authorization: "host-bridge",
          T3CODE_THREAD_ID: "host-spoof",
        },
        environmentForSession: (id) =>
          id === "trusted"
            ? { t3code_thread_id: "session-thread", T3_ACP_MCP_CALL: "session-bridge" }
            : undefined,
        instanceEnvironment: {
          T3_ACP_MCP_AUTHORIZATION: "instance-bridge",
          T3CODE_THREAD_ID: "instance-spoof",
          Path: "C:\\Git\\cmd",
        },
      }).pipe(
        Effect.provideService(SpawnExecutableResolution, async (command, platform, env) => {
          expect(command).toBe("git");
          expect(platform).toBe("win32");
          lookupPaths.push(env.PATH ?? env.Path);
          return undefined;
        }),
      );
      yield* Effect.addFinalizer(() => terminals.disposeAll);
      for (const [sessionId, threadId] of [
        ["trusted", "session-thread"],
        ["unknown", undefined],
      ] as const) {
        const { terminalId } = yield* terminals.create(
          {
            sessionId,
            command: process.execPath,
            args: [
              "-e",
              "const env = process.env; process.stdout.write(JSON.stringify({ path: env.Path ?? env.PATH, added: env.WORKSPACE_ADD, removed: env.WORKSPACE_REMOVE, thread: env.T3CODE_THREAD_ID, bridge: Object.keys(env).filter(key => /^T3_ACP_MCP_/i.test(key)) }))",
            ],
            env: [
              { name: "t3_acp_mcp_endpoint", value: "request-bridge" },
              { name: "t3code_thread_id", value: "request-spoof" },
              { name: "PATH", value: "/workspace-only" },
            ],
          },
          {
            PATH: "/workspace",
            WORKSPACE_ADD: "workspace-value",
            WORKSPACE_REMOVE: null,
            T3_ACP_MCP_NODE: "workspace-bridge",
            T3CODE_THREAD_ID: "workspace-spoof",
          },
        );
        yield* terminals.waitForExit({ sessionId, terminalId });
        const { output } = yield* terminals.output({ sessionId, terminalId });
        expect(JSON.parse(output)).toEqual({
          path: "/workspace-only",
          ...(threadId === undefined ? {} : { thread: threadId }),
          added: "workspace-value",
          bridge: [],
        });
      }
      expect(lookupPaths).toEqual(["C:\\Git\\cmd", "C:\\Git\\cmd"]);
      // Legacy terminals (undefined delta, e.g. Devin) keep discovering Git from request PATH.
      const legacy = yield* terminals.create({
        sessionId: "legacy-session",
        command: "printf legacy",
        env: [{ name: "PATH", value: "C:\\RequestGit\\cmd" }],
      });
      yield* terminals.waitForExit({ sessionId: "legacy-session", terminalId: legacy.terminalId });
      expect(lookupPaths).toEqual(["C:\\Git\\cmd", "C:\\Git\\cmd", "C:\\RequestGit\\cmd"]);
      // S23: without an instance PATH override, workspace-scoped Git lookup unwinds direnv PATH.
      const unwoundLookups: Array<string | undefined> = [];
      const unwoundTerminals = yield* makeAcpClientTerminals({
        defaultCwd: process.cwd(),
        shellCommands: true,
        environment: {
          ...process.env,
          PATH: "C:\\DirenvGit\\cmd;C:\\HostGit\\cmd",
          DIRENV_DIFF: NodeZlib.deflateSync(
            JSON.stringify({
              p: { PATH: "C:\\HostGit\\cmd" },
              n: { PATH: "C:\\DirenvGit\\cmd;C:\\HostGit\\cmd" },
            }),
          ).toString("base64url"),
        },
      }).pipe(
        Effect.provideService(SpawnExecutableResolution, async (_command, _platform, env) => {
          unwoundLookups.push(env.PATH ?? env.Path);
          return undefined;
        }),
      );
      yield* Effect.addFinalizer(() => unwoundTerminals.disposeAll);
      const unwound = yield* unwoundTerminals.create(
        { sessionId: "unwound", command: "printf unwound" },
        {},
      );
      yield* unwoundTerminals.waitForExit({ sessionId: "unwound", terminalId: unwound.terminalId });
      expect(unwoundLookups).toEqual(["C:\\HostGit\\cmd"]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.live("runs Devin shell source with arguments, pipes, and session fallback variables", () =>
    Effect.gen(function* () {
      const terminals = yield* makeAcpClientTerminals({
        defaultCwd: process.cwd(),
        shellCommands: true,
        environmentForSession: () => ({ T3_ACP_MCP_NODE: "mailbox-probe" }),
      });
      yield* Effect.addFinalizer(() => terminals.disposeAll);
      const terminal = yield* terminals.create({
        sessionId: "devin",
        command: 'printf "%s\\n" "$T3_ACP_MCP_NODE" | tr a-z A-Z',
      });
      const exit = yield* terminals.waitForExit({ sessionId: "devin", ...terminal });
      const output = yield* terminals.output({ sessionId: "devin", ...terminal });
      expect(exit.exitCode).toBe(0);
      expect(output.output.trim()).toBe("MAILBOX-PROBE");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each([{ text: "a".repeat(64) + "TAIL", limit: 16 }])(
    "truncates buffered output from the beginning at the $limit byte limit",
    ({ text, limit }) =>
      withTerminals((terminals) =>
        Effect.gen(function* () {
          const created = yield* terminals.create({
            sessionId: "session",
            command: process.execPath,
            args: ["-e", `process.stdout.write(${JSON.stringify(text)});`],
            outputByteLimit: limit,
          });
          yield* terminals.waitForExit({ sessionId: "session", terminalId: created.terminalId });

          const output = yield* terminals.output({
            sessionId: "session",
            terminalId: created.terminalId,
          });
          expect(output.truncated).toBe(true);
          expect(output.output.endsWith("TAIL")).toBe(true);
          expect(Buffer.byteLength(output.output)).toBeLessThanOrEqual(limit);
          expect(output.output).not.toContain("\uFFFD");
        }),
      ),
  );

  it.live("kills long-running commands and rejects released terminal handles", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "session",
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000);"],
        });
        yield* terminals.kill({ sessionId: "session", terminalId: created.terminalId });
        const exit = yield* terminals.waitForExit({
          sessionId: "session",
          terminalId: created.terminalId,
        });
        expect(exit.exitCode === 0 ? null : exit.exitCode).not.toBe(0);
        // Windows has no signals: a killed process only reports an exit code.
        if (yield* HostProcess.isWindows) {
          expect(exit.signal).toBeNull();
        } else {
          expect(exit.signal).toBe("SIGTERM");
        }

        yield* terminals.release({ sessionId: "session", terminalId: created.terminalId });
        const rejected = yield* Effect.flip(
          terminals.output({ sessionId: "session", terminalId: created.terminalId }),
        );
        expect(rejected.message).toContain("unknown terminal ID");

        expect(terminals.readOutputSnapshot("session", created.terminalId)).toBeDefined();
      }),
    ),
  );

  it.effect("answers wait_for_exit when a background child keeps the output pipes open", () =>
    Effect.gen(function* () {
      // Models `sh -c "setsid server & echo done"`: sh exits, the orphan inherits stdout/stderr.
      const orphanExited = yield* Deferred.make<void>();
      const heldOpen = Stream.fromEffectDrain(Deferred.await(orphanExited));
      const child = ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode("done\n")).pipe(Stream.concat(heldOpen)),
        stderr: heldOpen,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
      const terminals = yield* makeAcpClientTerminals({ defaultCwd: process.cwd() }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.succeed(child)),
        ),
      );
      yield* Effect.addFinalizer(() =>
        Deferred.succeed(orphanExited, undefined).pipe(Effect.andThen(terminals.disposeAll)),
      );
      const terminal = yield* terminals.create({ sessionId: "session", command: "fixture" });
      const request = { sessionId: "session", ...terminal };
      const waiting = yield* terminals.waitForExit(request).pipe(Effect.forkChild);

      yield* TestClock.adjust("5 seconds");
      expect(waiting.pollUnsafe()).toBeDefined();
      expect(yield* Fiber.join(waiting)).toEqual({ exitCode: 0, signal: null });
      const output = yield* terminals.output(request);
      expect(output.output).toBe("done\n");
      expect(output.exitStatus).toEqual({ exitCode: 0, signal: null });
    }),
  );

  it.effect.each([{ deadline: "default", forceKillAfter: undefined, deadlineMillis: 5000 }])(
    "waits for the $deadline deadline before force-killing a SIGTERM-ignoring terminal",
    ({ forceKillAfter, deadlineMillis }) =>
      Effect.gen(function* () {
        const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const child = ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Deferred.await(exited),
          exitStatus: Effect.map(Deferred.await(exited), (code) => ({
            _tag: "Exited",
            code,
          })),
          isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
          // Model a process that only exits when the spawner escalates after its deadline.
          kill: (options) =>
            options?.forceKillAfter === undefined
              ? Deferred.await(exited).pipe(Effect.asVoid)
              : Effect.sleep(options.forceKillAfter).pipe(
                  Effect.andThen(Deferred.succeed(exited, ChildProcessSpawner.ExitCode(137))),
                  Effect.asVoid,
                ),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
        const terminals = yield* makeAcpClientTerminals({
          defaultCwd: process.cwd(),
          ...(forceKillAfter === undefined ? {} : { forceKillAfter }),
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.succeed(child)),
          ),
        );
        yield* Effect.addFinalizer(() =>
          Deferred.succeed(exited, ChildProcessSpawner.ExitCode(137)).pipe(
            Effect.andThen(terminals.disposeAll),
          ),
        );
        const terminal = yield* terminals.create({
          sessionId: "session",
          command: "ignores-SIGTERM",
        });
        const request = { sessionId: "session", ...terminal };
        const killing = yield* terminals.kill(request).pipe(Effect.forkChild);
        const waiting = yield* terminals.waitForExit(request).pipe(Effect.forkChild);

        yield* TestClock.adjust(deadlineMillis - 1);
        expect(yield* child.isRunning).toBe(true);
        expect(killing.pollUnsafe()).toBeUndefined();
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 millis");
        expect(yield* child.isRunning).toBe(false);
        yield* Fiber.join(killing);
        expect(yield* Fiber.join(waiting)).toEqual({ exitCode: 137, signal: null });
      }),
  );

  it.live("rejects terminal handles from a different ACP session", () =>
    withTerminals((terminals) =>
      Effect.gen(function* () {
        const created = yield* terminals.create({
          sessionId: "owner-session",
          command: process.execPath,
          args: ["-e", "process.stdout.write('owned');"],
        });
        const foreignRequest = {
          sessionId: "foreign-session",
          terminalId: created.terminalId,
        };
        const results = yield* Effect.forEach(
          [
            terminals.output(foreignRequest),
            terminals.waitForExit(foreignRequest),
            terminals.kill(foreignRequest),
            terminals.release(foreignRequest),
          ],
          (effect) => effect.pipe(Effect.result),
          { concurrency: "unbounded" },
        );

        expect(results.every(Result.isFailure)).toBe(true);
        expect(terminals.readOutputSnapshot("foreign-session", created.terminalId)).toBeUndefined();
        expect(terminals.readOutputSnapshot("owner-session", created.terminalId)).toBeDefined();
      }),
    ),
  );
});

describe("resolveEmbeddedTerminalContent", () => {
  it("rewrites terminal content into text from the buffered snapshot", () => {
    const notification = {
      sessionId: "session",
      update: {
        sessionUpdate: "tool_call_update" as const,
        toolCallId: "call-1",
        content: [
          { type: "content" as const, content: { type: "text" as const, text: "before" } },
          { type: "terminal" as const, terminalId: "t3-term-1" },
          { type: "terminal" as const, terminalId: "t3-term-unknown" },
        ],
      },
    };

    const resolved = resolveEmbeddedTerminalContent(notification, (sessionId, terminalId) =>
      sessionId === "session" && terminalId === "t3-term-1"
        ? { output: "compiled 3 files", truncated: false, exitStatus: undefined }
        : undefined,
    );

    expect(resolved.update).toMatchObject({
      content: [
        { type: "content", content: { type: "text", text: "before" } },
        { type: "content", content: { type: "text", text: "compiled 3 files" } },
        { type: "content", content: { type: "text", text: "[terminal t3-term-unknown]" } },
      ],
    });
  });
});

describe("AcpClientTerminals CANICODE_HOME", () => {
  it.live("injects authoritative canicodeHome over inherited, session, and request env", () =>
    Effect.gen(function* () {
      const terminals = yield* makeAcpClientTerminals({
        defaultCwd: process.cwd(),
        canicodeHome: "/authoritative/canicode-home",
        environment: { ...process.env, CANICODE_HOME: "/wrong/inherited" },
        environmentForSession: () => ({ CANICODE_HOME: "/wrong/session" }),
      });
      const created = yield* terminals.create({
        sessionId: "sess-1",
        command: process.execPath,
        args: ["-e", "process.stdout.write(process.env.CANICODE_HOME ?? '')"],
        env: [{ name: "CANICODE_HOME", value: "/wrong/request" }],
      });
      yield* terminals.waitForExit({ sessionId: "sess-1", terminalId: created.terminalId });
      const out = yield* terminals.output({ sessionId: "sess-1", terminalId: created.terminalId });
      expect(out.output).toBe("/authoritative/canicode-home");
      yield* terminals.release({ sessionId: "sess-1", terminalId: created.terminalId });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
