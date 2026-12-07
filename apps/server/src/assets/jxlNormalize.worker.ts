// @effect-diagnostics nodeBuiltinImport:off -- This entry runs in a standalone Node worker.
import * as NodeFSP from "node:fs/promises";
import * as NodeWorkerThreads from "node:worker_threads";
import { boundWasmMemory } from "@t3tools/shared/jxlWasmMemory";
import type * as JxlDecoder from "jxl-oxide-wasm";
import type { JxlWorkerInput, JxlWorkerResult } from "./jxlNormalize.ts";

async function decode(input: JxlWorkerInput): Promise<JxlWorkerResult> {
  // An embedded executable uses a data URL for the worker; bare imports cannot resolve there.
  const { default: init, JxlImage }: typeof JxlDecoder = await import(input.decoderUrl);
  const module = await NodeFSP.readFile(new URL(input.wasmUrl));
  await init({ module_or_path: boundWasmMemory(module) });

  const image = new JxlImage();
  try {
    image.feedBytes(new Uint8Array(input.bytes));
    if (!image.tryInit() || !image.loaded) return { error: "invalid" };
    const { width, height } = image;
    if (!width || !height) return { error: "invalid" };
    if (width > input.maxEdge || height > input.maxEdge || width * height > input.maxPixels) {
      return { error: "dimensions" };
    }
    image.forceSrgb = true;
    const png = image.render(0).encodeToPng();
    return png.byteLength > input.maxOutputBytes ? { error: "output" } : { png };
  } catch {
    return { error: "invalid" };
  } finally {
    image.free();
  }
}

const { parentPort, workerData } = NodeWorkerThreads;
if (!parentPort) throw new Error("JPEG XL decoder requires a parent port");
const result = await decode(workerData as JxlWorkerInput);
parentPort.postMessage(result, "png" in result ? [result.png.buffer as ArrayBuffer] : []);
