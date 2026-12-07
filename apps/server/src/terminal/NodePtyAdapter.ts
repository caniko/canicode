import * as NodeStringDecoder from "node:string_decoder";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { CanicodeNativeClient, type NativeError } from "../native/CanicodeNativeClient.ts";
import type { NativeEvent } from "../native/NativeProtocol.ts";

const NATIVE_ADAPTER = "Canicode native PTY";
const MAX_WRITE_BYTES = 256 * 1024;
const MAX_STARTUP_BYTES = 1024 * 1024;

const MAX_PENDING_STARTUP_SEQUENCE = 256;
const LEADING_STARTUP_SEQUENCE =
  /^(?:\u001b\[[\x20-\x3f]*[\x40-\x7e]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\))/;
const INCOMPLETE_STARTUP_SEQUENCE = /^\u001b(?:\[[\x20-\x3f]*|\][^\u0007\u001b]*\u001b?)?$/;

const isAlternateScreenEnter = (sequence: string) =>
  sequence.startsWith("\u001b[?") &&
  sequence.endsWith("h") &&
  sequence
    .slice(3, -1)
    .split(";")
    .some((part) => {
      const mode = Number(part);
      return mode === 47 || mode === 1047 || mode === 1049;
    });

// ConPTY initializes every new PTY with CSI 2 J, which erases active viewport rows in place
// instead of scrolling them into scrollback, wiping the tail of restored session history.
// Rewriting that initial erase to CSI 22 J preserves active rows in scrollback on Ghostty
// while remaining a no-op on an empty screen.
function createWindowsInitialClearRewriter() {
  let done = false;
  let pending = "";

  const push = (chunk: string): string => {
    if (done) return chunk;
    const input = pending + chunk;
    pending = "";
    let index = 0;

    while (index < input.length) {
      const rest = input.slice(index);
      const match = LEADING_STARTUP_SEQUENCE.exec(rest);
      if (match) {
        const sequence = match[0];
        if (sequence === "\u001b[2J") {
          done = true;
          return `${input.slice(0, index)}\u001b[22J${input.slice(index + sequence.length)}`;
        }
        if (isAlternateScreenEnter(sequence)) {
          done = true;
          return input;
        }
        index += sequence.length;
        continue;
      }
      if (rest.length <= MAX_PENDING_STARTUP_SEQUENCE && INCOMPLETE_STARTUP_SEQUENCE.test(rest)) {
        pending = rest;
        return input.slice(0, index);
      }
      done = true;
      return input;
    }

    return input;
  };

  const flush = (): string => {
    done = true;
    const remainder = pending;
    pending = "";
    return remainder;
  };

  return { push, flush };
}

class TerminalEvents {
  private readonly decoder = new NodeStringDecoder.StringDecoder("utf8");
  private readonly clear;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  private startup: string[] | undefined = [];
  private startupBytes = 0;
  private exitEvent: PtyAdapter.PtyExitEvent | undefined;

  constructor(platform: NodeJS.Platform) {
    this.clear = platform === "win32" ? createWindowsInitialClearRewriter() : undefined;
  }

  get exited(): boolean {
    return this.exitEvent !== undefined;
  }

  private emit(data: string): boolean {
    if (data.length === 0) return true;
    if (this.startup) {
      this.startupBytes += Buffer.byteLength(data);
      if (this.startupBytes > MAX_STARTUP_BYTES) return false;
      this.startup.push(data);
    } else {
      for (const listener of this.dataListeners) listener(data);
    }
    return true;
  }

  output(data: string): boolean {
    const text = this.decoder.write(Buffer.from(data, "base64"));
    return this.emit(this.clear ? this.clear.push(text) : text);
  }

  exit(exitCode: number): void {
    if (this.exitEvent) return;
    const tail = this.decoder.end();
    this.emit(this.clear ? this.clear.push(tail) + this.clear.flush() : tail);
    this.exitEvent = { exitCode, signal: null };
    for (const listener of this.exitListeners) listener(this.exitEvent);
    this.dataListeners.clear();
    this.exitListeners.clear();
  }

  onData(callback: (data: string) => void): () => void {
    const startup = this.startup;
    this.startup = undefined;
    if (startup) for (const chunk of startup) callback(chunk);
    if (!this.exitEvent) this.dataListeners.add(callback);
    return () => {
      this.dataListeners.delete(callback);
    };
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    if (this.exitEvent) callback(this.exitEvent);
    else this.exitListeners.add(callback);
    return () => {
      this.exitListeners.delete(callback);
    };
  }
}

type Command = Effect.Effect<unknown, NativeError>;

const make = Effect.fn("NodePtyAdapter.make")(function* () {
  const native = yield* CanicodeNativeClient;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Scope.Scope;
  let nextSessionId = 0;

  return PtyAdapter.PtyAdapter.of({
    spawn: Effect.fn("NodePtyAdapter.spawn")(function* (input) {
      const sessionId = `terminal:${++nextSessionId}`;
      const session = { sessionId };
      const events = new TerminalEvents(platform);
      const commands = yield* Queue.dropping<Command>(256);
      const close = native.ptyClose(session);
      const acceptEvent = Effect.fn("NodePtyAdapter.acceptEvent")(function* ({
        event,
        payload,
      }: NativeEvent) {
        if (
          typeof payload !== "object" ||
          payload === null ||
          !("sessionId" in payload) ||
          payload.sessionId !== sessionId
        )
          return true;

        if (
          event === "pty.output" &&
          "dataBase64" in payload &&
          typeof payload.dataBase64 === "string"
        ) {
          if (events.output(payload.dataBase64)) return true;
          yield* Effect.logWarning("PTY startup output exceeded buffer limit", session);
          return false;
        }
        if (event === "pty.exit" && "exitCode" in payload && typeof payload.exitCode === "number") {
          events.exit(payload.exitCode);
          return false;
        }
        if (event === "pty.error") {
          yield* Effect.logWarning("Native PTY session failed", payload);
          return false;
        }
        return true;
      });

      const env: Record<string, string> = { TERM: "xterm-256color" };
      for (const [key, value] of Object.entries(input.env)) {
        if (value !== undefined) env[key] = value;
      }

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // A short-lived command can emit output and exit before its spawn reply.
          const watcher = yield* Effect.gen(function* () {
            yield* Queue.take(commands).pipe(
              Effect.flatMap((command) =>
                command.pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("Native PTY command failed", session, error),
                  ),
                ),
              ),
              Effect.forever,
              Effect.forkChild,
            );
            yield* Stream.runForEachWhile(native.subscribeEvents(), acceptEvent);
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Native PTY event stream failed", session, error),
            ),
            Effect.ensuring(
              Effect.suspend(() => {
                if (events.exited) return Effect.void;
                events.exit(1);
                return Effect.ignore(close);
              }),
            ),
            restore,
            Effect.forkIn(scope, { startImmediately: true }),
          );
          const result = yield* restore(
            native.ptySpawn({
              ...session,
              cwd: input.cwd,
              cols: input.cols,
              rows: input.rows,
              shell: input.shell,
              args: input.args ?? [],
              env,
              replaceEnv: true,
            }),
          ).pipe(
            Effect.mapError(
              (cause) =>
                new PtyAdapter.PtySpawnError({
                  adapter: NATIVE_ADAPTER,
                  shell: input.shell,
                  cause,
                }),
            ),
            Effect.onError(() => Fiber.interrupt(watcher)),
          );
          const enqueue = (command: Command) => {
            if (!events.exited && !Queue.offerUnsafe(commands, command)) {
              throw new Error("Native PTY command queue is full");
            }
          };
          return {
            pid: result.pid,
            device: result.device ?? undefined,
            write(data) {
              const bytes = typeof data === "string" ? Buffer.from(data) : data;
              enqueue(
                Effect.gen(function* () {
                  for (let offset = 0; offset < bytes.length; offset += MAX_WRITE_BYTES) {
                    yield* native.ptyWrite({
                      ...session,
                      dataBase64: bytes.toString("base64", offset, offset + MAX_WRITE_BYTES),
                    });
                  }
                }),
              );
            },
            resize(cols, rows) {
              enqueue(native.ptyResize({ ...session, cols, rows }));
            },
            kill(signal) {
              if (platform === "win32" || signal === undefined || signal === "SIGKILL") {
                enqueue(close);
              } else if (signal === "SIGHUP" || signal === "SIGINT" || signal === "SIGTERM") {
                enqueue(native.ptySignal({ ...session, signal }));
              } else {
                throw new Error(`Unsupported PTY signal: ${signal}`);
              }
            },
            onData: (callback) => events.onData(callback),
            onExit: (callback) => events.onExit(callback),
          } satisfies PtyAdapter.PtyProcess;
        }),
      );
    }),
  });
});

export const layer = Layer.effect(PtyAdapter.PtyAdapter, make());
