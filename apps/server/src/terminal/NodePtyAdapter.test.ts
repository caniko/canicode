import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { expect, it } from "vite-plus/test";

import { CanicodeNativeClient } from "../native/CanicodeNativeClient.ts";
import type { NativeEvent } from "../native/NativeProtocol.ts";
import * as NodePtyAdapter from "./NodePtyAdapter.ts";

const spawnInput = { shell: "/bin/sh", cwd: ".", cols: 80, rows: 24, env: {} };
const exited = (pty: PtyAdapter.PtyProcess) =>
  Effect.callback<PtyAdapter.PtyExitEvent>((resume) => {
    const stop = pty.onExit((event) => resume(Effect.succeed(event)));
    return Effect.sync(stop);
  });

it.each([
  {
    chunks: ["\u001b[?25l\u001b[", "2", "Jprompt", "\u001b[2Jlater"],
    expected: "\u001b[?25l\u001b[22Jprompt\u001b[2Jlater",
  },
  { chunks: ["\u001b]0;bash\u0007\u001b[2J$"], expected: "\u001b]0;bash\u0007\u001b[22J$" },
  { chunks: ["hello", "\u001b[2J"], expected: "hello\u001b[2J" },
  { chunks: ["\u001b[?1049h\u001b[2J"], expected: "\u001b[?1049h\u001b[2J" },
  { chunks: ["\u001b[?25l\u001b[2"], expected: "\u001b[?25l\u001b[2" },
  { chunks: [Buffer.from([0xe2]), Buffer.from([0x82, 0xac])], expected: "€" },
])(
  "preserves ConPTY startup bytes before reporting the exit: $expected",
  ({ chunks, expected }) => {
    const testNative = Layer.effect(
      CanicodeNativeClient,
      Effect.gen(function* () {
        const disabled = yield* CanicodeNativeClient;
        const events = yield* PubSub.unbounded<NativeEvent>();
        return {
          ...disabled,
          subscribeEvents: () => Stream.fromPubSub(events),
          ptySpawn: ({ sessionId }) =>
            Effect.gen(function* () {
              for (const chunk of chunks) {
                yield* PubSub.publish(events, {
                  event: "pty.output",
                  payload: { sessionId, dataBase64: Buffer.from(chunk).toString("base64") },
                });
              }
              yield* PubSub.publish(events, {
                event: "pty.exit",
                payload: { sessionId, exitCode: 7 },
              });
              return { sessionId, pid: 42 };
            }),
        };
      }),
    ).pipe(Layer.provide(CanicodeNativeClient.layerDisabled));
    return Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* PtyAdapter.PtyAdapter;
        const pty = yield* adapter.spawn(spawnInput);
        yield* exited(pty);
        let output = "";
        pty.onData((chunk) => {
          output += chunk;
        });
        expect(output).toBe(expected);
        expect(yield* exited(pty)).toEqual({ exitCode: 7, signal: null });
      }).pipe(
        Effect.provide(
          NodePtyAdapter.layer.pipe(
            Layer.provide(Layer.merge(testNative, Layer.succeed(HostProcess.Platform, "win32"))),
          ),
        ),
      ),
    );
  },
);

const itNative = it.runIf(process.env.CANICODE_TEST_NATIVE === "1" && process.platform !== "win32");
const shellEnv = { PATH: process.env.PATH };
const nativePtyLayer = NodePtyAdapter.layer.pipe(Layer.provide(CanicodeNativeClient.layer()));

itNative("streams real PTY data through the sidecar, resizes, writes bytes and exits", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const adapter = yield* PtyAdapter.PtyAdapter;
      const pty = yield* adapter.spawn({
        ...spawnInput,
        env: shellEnv,
        args: [
          "-c",
          "stty -echo; printf 'ready €\\n'; IFS= read -r line; stty size; printf 'reply:%s\\n' \"$line\"; exit 7",
        ],
      });
      let output = "";
      yield* Effect.callback<void>((resume) => {
        const stop = pty.onData((chunk) => {
          output += chunk;
          if (output.includes("ready €")) resume(Effect.void);
        });
        // Keep reading until the exit event, which follows the final output.
        pty.onExit(stop);
      });
      pty.resize(97, 33);
      pty.write(Buffer.from("terminal\n"));
      expect(yield* exited(pty)).toEqual({ exitCode: 7, signal: null });
      expect(output).toContain("33 97");
      expect(output).toContain("reply:terminal");
      expect(pty.pid).toBeGreaterThan(0);
    }).pipe(Effect.provide(nativePtyLayer)),
  ),
);

itNative("signals and closes real PTYs without losing the exit event", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const adapter = yield* PtyAdapter.PtyAdapter;
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        const pty = yield* adapter.spawn({
          ...spawnInput,
          args: ["-c", "trap 'exit 9' TERM; printf 'ready\\n'; read -r line"],
        });
        yield* Effect.callback<void>((resume) => {
          let output = "";
          const stop = pty.onData((chunk) => {
            output += chunk;
            if (output.includes("ready")) resume(Effect.void);
          });
          return Effect.sync(stop);
        });
        pty.kill(signal);
        const { exitCode } = yield* exited(pty);
        if (signal === "SIGTERM") expect(exitCode).toBe(9);
        else expect(exitCode).not.toBe(0);
      }
    }).pipe(Effect.provide(nativePtyLayer)),
  ),
);
