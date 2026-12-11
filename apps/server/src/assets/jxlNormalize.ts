// @effect-diagnostics nodeBuiltinImport:off -- The decoder runs in a bounded Node worker.
import * as NodeSea from "node:sea";
import * as NodeWorkerThreads from "node:worker_threads";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { readJxlDimensions } from "./jxlHeader.ts";

const MAX_EDGE = 16_384;
const MAX_PIXELS = 12_500_000;
const decodeSlots = Semaphore.makeUnsafe(2);
const workerName = "jxlNormalize.worker.mjs";

function withDecodeSlot<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return decodeSlots
    .withPermitsIfAvailable(1)(effect)
    .pipe(Effect.map(Option.getOrElse(() => ({ error: "busy" }) as const)));
}

class JxlWorkerError extends Schema.TaggedError<JxlWorkerError>()("JxlWorkerError", {
  cause: Schema.Defect(),
}) {}

export interface JxlWorkerInput {
  readonly decoderUrl: string;
  readonly wasmUrl: string;
  readonly bytes: ArrayBuffer;
  readonly maxEdge: number;
  readonly maxPixels: number;
  readonly maxOutputBytes: number;
}

export type JxlWorkerResult =
  | { readonly png: Uint8Array }
  | { readonly error: "invalid" | "dimensions" | "output" };

export const normalizeJxl = Effect.fn("AttachmentUpload.normalizeJxl")(function* (file: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const input = yield* fileSystem.readFile(file);
  const dimensions = readJxlDimensions(input);
  if (!dimensions) return { error: "invalid" } as const;
  if (
    dimensions.width > MAX_EDGE ||
    dimensions.height > MAX_EDGE ||
    dimensions.width * dimensions.height > MAX_PIXELS
  ) {
    return { error: "dimensions" } as const;
  }

  const bytes =
    input.buffer instanceof ArrayBuffer &&
    input.byteOffset === 0 &&
    input.byteLength === input.buffer.byteLength
      ? input.buffer
      : Uint8Array.from(input).buffer;
  const fromSource = import.meta.url.endsWith(".ts");
  return yield* Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        const script = NodeSea.isSea()
          ? new URL(
              `data:text/javascript;base64,${Buffer.from(NodeSea.getRawAsset(workerName)).toString("base64")}`,
            )
          : new URL(fromSource ? "./jxlNormalize.worker.ts" : `./${workerName}`, import.meta.url);
        return new NodeWorkerThreads.Worker(script, {
          workerData: {
            decoderUrl: import.meta.resolve("jxl-oxide-wasm"),
            wasmUrl: import.meta.resolve("jxl-oxide-wasm/module.wasm"),
            bytes,
            maxEdge: MAX_EDGE,
            maxPixels: MAX_PIXELS,
            maxOutputBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
          } satisfies JxlWorkerInput,
          transferList: [bytes],
          execArgv: fromSource ? ["--experimental-strip-types"] : [],
          resourceLimits: { maxOldGenerationSizeMb: 64 },
        });
      },
      catch: (cause) => new JxlWorkerError({ cause }),
    }),
    (worker) =>
      Effect.callback<JxlWorkerResult, JxlWorkerError>((resume) => {
        worker.once("message", (result: JxlWorkerResult) => resume(Effect.succeed(result)));
        worker.once("error", (cause: Error) => resume(Effect.fail(new JxlWorkerError({ cause }))));
        worker.once("exit", (code) =>
          resume(Effect.fail(new JxlWorkerError({ cause: { exitCode: code } }))),
        );
      }).pipe(Effect.timeout("30 seconds")),
    (worker) => Effect.promise(() => worker.terminate()),
  );
}, withDecodeSlot);
