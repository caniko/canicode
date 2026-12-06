import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizeOptionalFlagValue } from "@t3tools/shared/cliArgs";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestConsole from "effect/testing/TestConsole";

import { tlsCommand } from "./tls.ts";

const files = {
  caCert: "/tls output/ca-cert.pem",
  caKey: "/tls output/ca-key.pem",
  serverCert: "/tls output/server-cert.pem",
  serverKey: "/tls output/server-key.pem",
  sans: ["10.50.0.1", "wg.example.net"],
  days: 7,
  wgInterface: "wg7",
};

const run = Effect.fn(function* (args: ReadonlyArray<string>) {
  const commands: ReadonlyArray<string>[] = [];
  const code = ChildProcessSpawner.ExitCode(0);
  const spawner = ChildProcessSpawner.make((cmd) => {
    if (cmd._tag !== "StandardCommand") throw new Error("Expected a direct invocation");
    commands.push(cmd.args.map(String));
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(JSON.stringify(files))),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  const result = yield* Command.runWith(tlsCommand, { version: "0.0.0" })(
    normalizeOptionalFlagValue(args, "--wg"),
  ).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(HostProcess.Environment, { CANICODE_NATIVE_BIN: process.execPath }),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.result,
  );
  return { commands, result, text: (yield* TestConsole.logLines).join("\n") };
});

it.layer(NodeServices.layer)("canicode tls init", (it) => {
  it.effect(
    "passes named WireGuard interface, days, SANs, and force to native and emits JSON",
    () =>
      Effect.gen(function* () {
        const { commands, result, text } = yield* run([
          "init",
          "--wg",
          "wg7",
          "--out",
          ".",
          "--days",
          "7",
          "--force",
          "--san",
          "wg.example.net",
          "--san",
          "10.50.0.1",
          "--json",
        ]);
        expect(result._tag).toBe("Success");
        expect(commands).toEqual([
          [
            "tls",
            "init",
            "--out",
            process.cwd(),
            "--days",
            "7",
            "--wg=wg7",
            "--force",
            "--san=wg.example.net",
            "--san=10.50.0.1",
          ],
        ]);
        expect(JSON.parse(text)).toEqual(files);
      }),
  );

  it.effect("requests WireGuard discovery for bare --wg and shows how to start the TLS edge", () =>
    Effect.gen(function* () {
      const { commands, result, text } = yield* run(["init", "--wg"]);
      expect(result._tag).toBe("Success");
      expect(commands).toEqual([["tls", "init", "--out", process.cwd(), "--days", "365", "--wg"]]);
      expect(text).toContain(
        `CA certificate: ${files.caCert} (trust this CA on each client before pairing).`,
      );
      expect(text).toContain("IP/DNS SANs: 10.50.0.1, wg.example.net");
      expect(text).toContain("Validity: 7 days");
      expect(text).toContain(
        "CANICODE_TLS_CERT='/tls output/server-cert.pem' CANICODE_TLS_KEY='/tls output/server-key.pem' canicode serve --wg wg7",
      );
    }),
  );

  it.effect("rejects zero days without launching native", () =>
    Effect.gen(function* () {
      const { commands, result } = yield* run(["init", "--days", "0"]);
      expect(result._tag).toBe("Failure");
      expect(commands).toEqual([]);
    }),
  );
});
