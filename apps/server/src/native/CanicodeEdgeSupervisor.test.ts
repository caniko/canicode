import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Edge from "./CanicodeEdgeSupervisor.ts";

const input = { upstreamPort: 49151, edgePort: 0, requireWireguard: true };
const report = {
  event: "listening",
  addresses: ["127.0.0.1:49152", "10.50.0.1:49152"],
  wgAddresses: ["10.50.0.1:49152"],
  wgInterface: "wg7",
  tls: false,
};

const withEdgeChild = Effect.fn(function* (stdout: string, stderr?: string) {
  const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  const commands: ReadonlyArray<string>[] = [];
  const spawner = ChildProcessSpawner.make((cmd) => {
    if (cmd._tag !== "StandardCommand") throw new Error("Expected a direct invocation");
    commands.push(cmd.args.map(String));
    const exitCode = Deferred.await(exited);
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode,
        exitStatus: exitCode.pipe(Effect.map((code) => ({ _tag: "Exited", code }) as const)),
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: stdout ? Stream.make(new TextEncoder().encode(`${stdout}\n`)) : Stream.empty,
        stderr: stderr ? Stream.make(new TextEncoder().encode(`${stderr}\n`)) : Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  const start = (options = input, platform: NodeJS.Platform = "linux") =>
    Edge.start(options).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Environment, { CANICODE_NATIVE_BIN: process.execPath }),
      Effect.provideService(HostProcess.Platform, platform),
    );
  return {
    start,
    commands,
    exitWith: (code: number) => Deferred.succeed(exited, ChildProcessSpawner.ExitCode(code)),
  };
});

it.effect("advertises the WireGuard address and surfaces a post-readiness edge exit", () =>
  Effect.gen(function* () {
    const { start, commands, exitWith } = yield* withEdgeChild(JSON.stringify(report));
    const running = yield* start();
    expect(commands).toEqual([["edge", "--upstream", "127.0.0.1:49151", "--port", "0", "--wg"]]);
    expect(running.endpoint).toEqual({
      edgeUrl: "http://10.50.0.1:49152",
      wgInterface: "wg7",
      tlsEnabled: false,
    });
    yield* exitWith(7);
    const error = yield* Effect.flip(running.awaitUnexpectedExit);
    expect(error.message).toBe("Canicode edge exited unexpectedly (code 7).");
  }),
);

it.effect("surfaces the native startup diagnostic when the child exits before listening", () =>
  Effect.gen(function* () {
    const text = "canicode-native: no active WireGuard interface";
    const { start, exitWith } = yield* withEdgeChild("", text);
    yield* exitWith(1);
    const failure = yield* Effect.flip(start());
    expect(failure.message).toBe(`Canicode edge exited unexpectedly (code 1). ${text}`);
  }),
);

it.effect(
  "rejects readiness that would advertise loopback instead of an explicit WireGuard listener",
  () =>
    Effect.gen(function* () {
      const { start } = yield* withEdgeChild(
        JSON.stringify({ ...report, wgAddresses: [], wgInterface: null }),
      );
      const failure = yield* Effect.flip(start());
      expect(failure.reason).toBe("readiness");
    }),
);

it.effect("rejects interface-bound ingress on Windows before spawning", () =>
  Effect.gen(function* () {
    const { start, commands } = yield* withEdgeChild(JSON.stringify(report));
    const failure = yield* Effect.flip(start(input, "win32"));
    expect(failure.reason).toBe("unsupported");
    expect(commands).toEqual([]);
  }),
);
