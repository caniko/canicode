import * as NodeModule from "node:module";
import * as NodeNet from "node:net";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

const NATIVE_ADAPTER = "Canicode native PTY";

interface NativeDisposable {
  dispose(): void;
}

interface NativePty {
  readonly pid: number;
  readonly ptsName?: string;
  readonly _socket?: NodeNet.Socket;
  readonly _agent?: { kill(): void };
  write(data: string | Buffer): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(callback: (data: string) => void): NativeDisposable;
  onExit(callback: (event: { exitCode: number; signal?: number }) => void): NativeDisposable;
}

interface NativePtyModule {
  spawn(
    shell: string,
    args: string[],
    options: { cwd: string; cols: number; rows: number; env: NodeJS.ProcessEnv; name: string },
  ): NativePty;
}

class NodePtyCancelError extends Schema.TaggedError<NodePtyCancelError>()("NodePtyCancelError", {
  terminalPid: Schema.Number,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to cancel Windows terminal startup for ${this.terminalPid}.`;
  }
}

type NodePtyModuleLoader = (input: {
  platform: NodeJS.Platform;
  architecture: string;
  launcherPath: string | undefined;
}) => Promise<NativePtyModule>;

// The SEA resolves native addons from disk. npm puts optional packages beside its launcher.
const requireNative = NodeModule.createRequire(import.meta.url);
const loadNodePty: NodePtyModuleLoader = async ({ platform, architecture, launcherPath }) => {
  const platformPackage = `@canicode/native-${platform}-${architecture}`;
  for (const [resolveFrom, candidates] of [
    [requireNative, ["./canicode.node", "@canicode/native", platformPackage]],
    ...(launcherPath
      ? [[NodeModule.createRequire(launcherPath), ["@canicode/native", platformPackage]] as const]
      : []),
  ] as const) {
    for (const name of candidates) {
      let filename: string;
      try {
        filename = resolveFrom.resolve(name);
      } catch (cause) {
        if (cause instanceof Error && "code" in cause && cause.code === "MODULE_NOT_FOUND")
          continue;
        throw cause;
      }
      const loaded: unknown = resolveFrom(filename);
      if (
        typeof loaded === "object" &&
        loaded !== null &&
        "spawn" in loaded &&
        typeof loaded.spawn === "function"
      ) {
        return loaded as NativePtyModule;
      }
      throw new Error(`${name} does not export the native PTY spawn API.`);
    }
  }
  throw new Error(`Could not find canicode.node, @canicode/native, or ${platformPackage}.`);
};

export const NodePtyModuleLoaderRef = Context.Reference<NodePtyModuleLoader>(
  "server/terminal/NodePtyModuleLoader",
  { defaultValue: () => loadNodePty },
);

// A deferred Windows backend reports its PID after the ConPTY data pipe connects.
const waitForWindowsPid = (process: NativePty, trackedProcess: NodePtyProcess, shell: string) =>
  Effect.callback<void, PtyAdapter.PtySpawnError>((resume) => {
    const hasPid = () => Number.isInteger(process.pid) && process.pid > 0;
    const failure = (cause: unknown) =>
      Effect.fail(new PtyAdapter.PtySpawnError({ adapter: NATIVE_ADAPTER, shell, cause }));

    if (hasPid()) {
      resume(Effect.void);
      return;
    }

    if (!("_socket" in process) || !(process._socket instanceof NodeNet.Socket)) {
      resume(failure(new Error("Windows PTY readiness socket is unavailable.")));
      return;
    }

    const socket = process._socket;
    const onReady = () => {
      cleanup();
      resume(
        hasPid()
          ? Effect.void
          : failure(new Error("Windows PTY became ready without a valid PID.")),
      );
    };
    const onError = (cause: Error) => {
      cleanup();
      resume(failure(cause));
    };
    const onClose = () => onError(new Error("Windows PTY closed before its PID was available."));
    let stopExit = () => {};
    const cleanup = () => {
      socket.off("ready_datapipe", onReady);
      socket.off("error", onError);
      socket.off("close", onClose);
      stopExit();
    };
    socket.once("ready_datapipe", onReady);
    socket.once("error", onError);
    socket.once("close", onClose);
    stopExit = trackedProcess.onExit(({ exitCode }) =>
      onError(
        new Error(`Windows PTY exited before its PID was available (exit code ${exitCode}).`),
      ),
    );
    return Effect.sync(cleanup);
  });

// The private agent cancels pending connections before a child exists; public kill waits for first output.
const killStartingWindowsPty = (process: NativePty) =>
  Effect.try({
    try: () => {
      if (
        "_agent" in process &&
        typeof process._agent === "object" &&
        process._agent !== null &&
        "kill" in process._agent &&
        typeof process._agent.kill === "function"
      ) {
        process._agent.kill();
      } else {
        process.kill();
      }
    },
    catch: (cause) => new NodePtyCancelError({ terminalPid: process.pid, cause }),
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("failed to cancel Windows terminal startup", {
        terminalPid: process.pid,
        cause: error,
      }),
    ),
  );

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

class NodePtyProcess implements PtyAdapter.PtyProcess {
  private readonly process: NativePty;
  private readonly platform: NodeJS.Platform;
  private exitEvent: PtyAdapter.PtyExitEvent | undefined;
  private readonly dataFlushers = new Set<() => void>();
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  private readonly exitSubscription: NativeDisposable;

  constructor(process: NativePty, platform: NodeJS.Platform) {
    this.process = process;
    this.platform = platform;
    this.exitSubscription = process.onExit((event) => {
      if (this.exitEvent) return;
      this.exitEvent = { exitCode: event.exitCode, signal: event.signal ?? null };
      this.exitSubscription.dispose();
      for (const flush of this.dataFlushers) flush();
      this.dataFlushers.clear();
      for (const listener of this.exitListeners) listener(this.exitEvent);
      this.exitListeners.clear();
    });
  }

  get pid(): number {
    return this.process.pid;
  }

  get device(): string | undefined {
    return "ptsName" in this.process && typeof this.process.ptsName === "string"
      ? this.process.ptsName
      : undefined;
  }

  write(data: string | Buffer): void {
    this.process.write(data);
  }

  resize(cols: number, rows: number): void {
    this.process.resize(cols, rows);
  }

  kill(signal?: string): void {
    // Windows terminates the process tree without a POSIX signal.
    this.process.kill(this.platform === "win32" ? undefined : signal);
  }

  onData(callback: (data: string) => void): () => void {
    if (this.platform !== "win32") {
      const disposable = this.process.onData(callback);
      return () => {
        disposable.dispose();
      };
    }

    const rewriter = createWindowsInitialClearRewriter();
    const flush = () => {
      const tail = rewriter.flush();
      if (tail.length > 0) callback(tail);
    };
    this.dataFlushers.add(flush);
    const disposable = this.process.onData((data) => {
      const rewritten = rewriter.push(data);
      if (rewritten.length > 0) callback(rewritten);
    });
    return () => {
      this.dataFlushers.delete(flush);
      disposable.dispose();
    };
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    if (this.exitEvent) {
      callback(this.exitEvent);
      return () => {};
    }
    this.exitListeners.add(callback);
    return () => {
      this.exitListeners.delete(callback);
    };
  }

  disposeExitSubscription(): void {
    this.exitSubscription.dispose();
    this.dataFlushers.clear();
    this.exitListeners.clear();
  }
}

const make = Effect.fn("NodePtyAdapter.make")(function* () {
  const loadNodePtyModule = yield* NodePtyModuleLoaderRef;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;

  const launcherPath = (yield* HostProcess.Environment).CANICODE_NPM_LAUNCHER_PATH;
  let nodePty: NativePtyModule | undefined;

  return PtyAdapter.PtyAdapter.of({
    spawn: Effect.fn("NodePtyAdapter.spawn")(function* (input) {
      const backend = (nodePty ??= yield* Effect.tryPromise({
        try: () => loadNodePtyModule({ platform, architecture, launcherPath }),
        catch: (cause) =>
          new PtyAdapter.PtySpawnError({
            adapter: `${NATIVE_ADAPTER} (backend unavailable for ${platform}-${architecture})`,
            shell: input.shell,
            cause,
          }),
      }));
      // ConPTY needs TERM set explicitly to avoid missing or 16-color values.
      const env =
        platform === "win32" && input.env["TERM"] === undefined
          ? { ...input.env, TERM: "xterm-256color" }
          : input.env;
      const ptyProcess = yield* Effect.try({
        try: () => {
          const nativeProcess = backend.spawn(input.shell, input.args ?? [], {
            cwd: input.cwd,
            cols: input.cols,
            rows: input.rows,
            env,
            name: "xterm-256color",
          });
          return { nativeProcess, process: new NodePtyProcess(nativeProcess, platform) };
        },
        catch: (cause) =>
          new PtyAdapter.PtySpawnError({
            adapter: NATIVE_ADAPTER,
            shell: input.shell,
            cause,
          }),
      });
      if (platform === "win32") {
        yield* waitForWindowsPid(ptyProcess.nativeProcess, ptyProcess.process, input.shell).pipe(
          Effect.onError(() =>
            Effect.sync(() => ptyProcess.process.disposeExitSubscription()).pipe(
              Effect.andThen(killStartingWindowsPty(ptyProcess.nativeProcess)),
            ),
          ),
        );
      }
      return ptyProcess.process;
    }),
  });
});

export const layer = Layer.effect(PtyAdapter.PtyAdapter, make());
