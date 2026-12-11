import { boundWasmMemory } from "@t3tools/shared/jxlWasmMemory";
import init, { JxlImage } from "jxl-oxide-wasm";
import jxlWasmUrl from "jxl-oxide-wasm/module.wasm?url";

import { MAX_JXL_EDGE, MAX_JXL_WASM_DECODE_PIXELS } from "./jxlDecodeLimits";

async function decode(bytes: ArrayBuffer) {
  const response = await fetch(new URL(jxlWasmUrl, import.meta.url));
  if (!response.ok) throw new Error("Could not load JPEG XL decoder");
  await init({ module_or_path: boundWasmMemory(new Uint8Array(await response.arrayBuffer())) });

  const image = new JxlImage();
  try {
    image.feedBytes(new Uint8Array(bytes));
    if (!image.tryInit()) throw new Error("Incomplete JPEG XL header");
    const { width, height } = image;
    if (
      !width ||
      !height ||
      width > MAX_JXL_EDGE ||
      height > MAX_JXL_EDGE ||
      width * height > MAX_JXL_WASM_DECODE_PIXELS
    ) {
      throw new Error("JPEG XL dimensions exceed the decoder limits");
    }
    image.forceSrgb = true;
    return image.render(0).encodeToPng().buffer;
  } finally {
    image.free();
  }
}

self.addEventListener(
  "message",
  (event: MessageEvent<ArrayBuffer>) => {
    void decode(event.data).then(
      (png) => self.postMessage(png, { transfer: [png] }),
      () => self.postMessage(null, { transfer: [] }),
    );
  },
  { once: true },
);
