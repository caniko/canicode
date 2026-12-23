// @effect-diagnostics nodeBuiltinImport:off -- Existing receipts require synchronous SHA-256 inside SQLite transactions.
import * as NodeCrypto from "node:crypto";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export const repo = "caniko/canicode";
export const root = `repos/${repo}`;
export const sha256 = (value: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

export class WatchError extends Schema.TaggedError<WatchError, { readonly brand: unique symbol }>()(
  "WatchError",
  { message: Schema.String },
) {}
export const isWatchError = Schema.is(WatchError);
export const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
export const failure = (message: string) => new WatchError({ message });
export const ensure = (ok: unknown, message: string) =>
  ok ? Effect.void : Effect.fail(failure(message));
export const attempt = <T>(run: () => T, message: string) =>
  Effect.try({
    try: run,
    catch: (cause) => (isWatchError(cause) ? cause : failure(message)),
  });
export const parse = <T>(data: string | Uint8Array) =>
  attempt<T>(
    () =>
      JSON.parse(
        typeof data === "string" ? data : new TextDecoder("utf-8", { fatal: true }).decode(data),
      ),
    "invalid JSON response",
  );
export const setting = (key: string) => Config.String(key).pipe(Config.withDefault(""));

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((item, index) => deepEqual(item, right[index]))
    );
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) {
      return false;
    }
    return leftKeys.every(
      (key) => Object.prototype.hasOwnProperty.call(right, key) && deepEqual(left[key], right[key]),
    );
  }
  return false;
}

function stripBaselineFields(value: unknown): unknown {
  if (!isPlainObject(value)) {
    return value;
  }
  const clone: Record<string, unknown> = { ...value };
  if (isPlainObject(clone.canicodeBaseline)) {
    const baseline: Record<string, unknown> = { ...clone.canicodeBaseline };
    delete baseline.upstreamTag;
    delete baseline.upstreamCommit;
    clone.canicodeBaseline = baseline;
  }
  return clone;
}

export function policiesMatchIgnoringBaseline(livePolicy: unknown, pinnedPolicy: unknown): boolean {
  return deepEqual(stripBaselineFields(livePolicy), stripBaselineFields(pinnedPolicy));
}

interface Options {
  cwd?: string | undefined;
  env?: Record<string, string> | undefined;
  limit?: number;
  input?: string;
}

export const bounded = Effect.fn("Upstream.bounded")(function* <E, R>(
  stream: Stream.Stream<Uint8Array, E, R>,
  limit: number,
) {
  const chunks: Uint8Array[] = [];
  let length = 0;
  yield* Stream.runForEach(stream, (chunk) => {
    length += chunk.byteLength;
    if (length > limit) return Effect.fail(failure(`output exceeds ${limit} bytes`));
    chunks.push(chunk);
    return Effect.void;
  });
  return Buffer.concat(chunks, length);
});

export const execute = Effect.fn("Upstream.execute")(
  function* (exe: string, args: string[], options: Options = {}) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(exe, args, {
        cwd: options.cwd,
        env: options.env,
        stderr: "ignore",
        stdin: options.input === undefined ? "ignore" : Stream.make(Buffer.from(options.input)),
      }),
    );
    const output = yield* bounded(child.stdout, options.limit ?? 128 * 1024 * 1024);
    const status = Number(yield* child.exitCode);
    yield* ensure(status === 0, `${exe} exited with status ${status}`);
    return { output, status };
  },
  Effect.scoped,
  Effect.timeout("120 seconds"),
  Effect.mapError((cause) =>
    isWatchError(cause) ? cause : failure("upstream command failed or timed out"),
  ),
);

export class Commands extends Context.Service<
  Commands,
  {
    run: (
      exe: string,
      args: string[],
      options?: Options,
    ) => Effect.Effect<
      { output: Buffer; status: number },
      WatchError,
      ChildProcessSpawner.ChildProcessSpawner
    >;
  }
>()("@t3tools/scripts/upstream/runtime/Commands") {}

export const run = Effect.fn("Upstream.run")(function* (
  exe: string,
  args: string[],
  options?: Options,
) {
  return (yield* (yield* Commands).run(exe, args, options)).output;
});
export const gh = (args: string[], options?: Options) =>
  run("gh", ["api", "--hostname", "github.com", ...args], options);
export function github<T>(path: string, body?: object) {
  return (
    body === undefined ? gh([path]) : gh([path, "--input", "-"], { input: JSON.stringify(body) })
  ).pipe(Effect.flatMap(parse<T>));
}
export function pages<T>(path: string) {
  return gh([path, "--paginate", "--slurp"]).pipe(
    Effect.flatMap(parse<T[][]>),
    Effect.map((data) => data.flat()),
  );
}
