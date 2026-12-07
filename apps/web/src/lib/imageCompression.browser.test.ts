import { describe, expect, it, vi } from "vite-plus/test";
import { createComposerImageThumbnail, prepareImageForAttachment } from "./imageCompression";
import workerUrl from "./jxlDecode.worker.ts?worker&url";

const opaqueJxl = "/woAcLASCAgQAGAASxKlQoUkloGNGwAMAA6eDwDKxT9jRswX";
const alphaJxl = "/woAcLASCAgQAGAASxKlQoUkloGNAwAGAIXHB0CV4Z85EYD6";
// Red/blue first frame, then green; the still image has orientation 6 (90° clockwise).
const animatedJxl = "/woAcEETAIgJCAABADQASxiLFcJB4AUCAEAAAQgABQAoAEsYixXCSUEO/QE=";
const orientedJxl = "/woAcAvEBAgAAQA0AEsYixXCQeAFAgBAAAE=";

async function makeImage(
  colorSpace: PredefinedColorSpace,
  fill: string,
  type: string,
): Promise<File> {
  const canvas = new OffscreenCanvas(2400, 1600);
  const context = canvas.getContext("2d", { colorSpace });
  if (!context) throw new Error("no 2d context");
  context.fillStyle = fill;
  context.fillRect(0, 0, 2400, 1600);
  const blob = await canvas.convertToBlob({ type, quality: 0.95 });
  return new File([blob], `shot.${type.slice(6)}`, { type });
}

/** `raw` ignores any embedded profile, as a reader without color management would. */
async function readPixel(file: Blob, raw = false): Promise<number[]> {
  const bitmap = await createImageBitmap(file, { colorSpaceConversion: raw ? "none" : "default" });
  const colorSpace = raw ? "srgb" : "display-p3";
  const canvas = new OffscreenCanvas(1, 1);
  const context = canvas.getContext("2d", { colorSpace });
  if (!context) throw new Error("no 2d context");
  context.drawImage(bitmap, 0, 0, 1, 1);
  bitmap.close();
  return Array.from(context.getImageData(0, 0, 1, 1, { colorSpace }).data.slice(0, 3));
}

async function expectSameColors(actual: Blob, expected: Blob) {
  expectNear(await readPixel(actual), await readPixel(expected));
  expectNear(await readPixel(actual, true), await readPixel(expected, true));
}

function expectNear(actual: number[], expected: number[]) {
  expected.forEach((channel, index) =>
    expect(Math.abs(actual[index]! - channel)).toBeLessThanOrEqual(2),
  );
}

describe("JPEG XL attachment fallback", () => {
  it.each([
    ["opaque", opaqueJxl, "image/jpeg", "photo.jpg", 255, 2, 1],
    ["transparent", alphaJxl, "image/png", "photo.png", 64, 2, 1],
    ["animated", animatedJxl, "image/jpeg", "photo.jpg", 255, 2, 1],
    ["oriented", orientedJxl, "image/jpeg", "photo.jpg", 255, 1, 2],
  ] as const)(
    "converts %s JPEG XL when native decode rejects it",
    async (kind, encoded, mime, name, alpha, width, height) => {
      const source = new File(
        [Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))],
        "photo.jxl",
      );
      const createBitmap = window.createImageBitmap.bind(window);
      using native = vi
        .spyOn(window, "createImageBitmap")
        .mockImplementation((input) =>
          input === source ? Promise.reject(new Error("No native JPEG XL")) : createBitmap(input),
        );
      const [result, thumbnail] = await Promise.all([
        prepareImageForAttachment(source, 1_000),
        createComposerImageThumbnail(source),
      ]);
      expect(native).toHaveBeenCalledWith(source);
      expect(thumbnail).toMatch(/^data:image\/png;base64,/);
      if (!result.ok) throw new Error(result.reason);
      expect(result.file.name).toBe(name);
      expect(result.file.type).toBe(mime);
      const bitmap = await createBitmap(result.file);
      try {
        expect([bitmap.width, bitmap.height]).toEqual([width, height]);
        const context = new OffscreenCanvas(width, height).getContext("2d")!;
        context.drawImage(bitmap, 0, 0);
        const pixel = context.getImageData(0, 0, 1, 1).data;
        expect(pixel[3]).toBe(alpha);
        if (kind === "animated") {
          expect(pixel[0]).toBeGreaterThan(100);
          expect(pixel[1]).toBeLessThan(64);
        }
      } finally {
        bitmap.close();
      }
    },
  );

  it("uses only a local WASM asset under the desktop content security policy", async () => {
    const frame = document.createElement("iframe");
    frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:">`;
    const loaded = Promise.withResolvers<void>();
    frame.addEventListener("load", () => loaded.resolve(), { once: true });
    document.body.append(frame);
    try {
      await loaded.promise;
      const realm = frame.contentWindow as Window & typeof globalThis;
      const url = realm.URL.createObjectURL(
        new realm.Blob(
          [
            `import ${JSON.stringify(new URL(workerUrl, location.href).href)};
            const fetchAsset = self.fetch.bind(self);
            self.fetch = (input, options) => {
              self.postMessage({ request: String(input) });
              return fetchAsset(input, options);
            };
            self.addEventListener("securitypolicyviolation", (event) => {
              self.postMessage({ violation: event.violatedDirective });
            });`,
          ],
          { type: "text/javascript" },
        ),
      );
      const worker = new realm.Worker(url, { type: "module" });
      try {
        const requests: string[] = [];
        const violations: string[] = [];
        const result = Promise.withResolvers<ArrayBuffer | null>();
        worker.onmessage = ({
          data,
        }: MessageEvent<ArrayBuffer | null | { request?: string; violation?: string }>) => {
          if (data === null || data instanceof ArrayBuffer || data instanceof realm.ArrayBuffer) {
            result.resolve(data);
          } else if (data.request) requests.push(data.request);
          else if (data.violation) violations.push(data.violation);
        };
        worker.onerror = (error) => result.reject(new Error(error.message));
        const bytes = Uint8Array.from(atob(opaqueJxl), (char) => char.charCodeAt(0));
        worker.postMessage(bytes.buffer, [bytes.buffer]);
        const png = await result.promise;
        expect(png).not.toBeNull();
        expect(requests.map((request) => new URL(request).origin)).toEqual([location.origin]);
        expect(new URL(requests[0]!).pathname).toContain(".wasm");
        expect(violations).toEqual([]);
      } finally {
        worker.terminate();
        realm.URL.revokeObjectURL(url);
      }
    } finally {
      frame.remove();
    }
  });
});

describe("prepareImageForAttachment encoding", () => {
  // Main-thread canvas encodes are idle tasks and Blob reads wait behind busy frames.
  it("decodes, resizes and encodes off the main thread", async () => {
    const source = await makeImage("srgb", "#ff0000", "image/png");
    const convertToBlob = vi.spyOn(OffscreenCanvas.prototype, "convertToBlob");
    const decode = vi.spyOn(window, "createImageBitmap");
    try {
      const [result, thumbnail] = await Promise.all([
        prepareImageForAttachment(source, 20 * 1024 * 1024),
        createComposerImageThumbnail(source),
      ]);
      if (!result.ok) throw new Error(result.reason);
      expect(result.imageSize).toEqual({ width: 2000, height: 1333 });
      expect(thumbnail).toMatch(/^data:image\/png;base64,/);
      expect(convertToBlob).not.toHaveBeenCalled();
      expect(decode).not.toHaveBeenCalled();
    } finally {
      convertToBlob.mockRestore();
      decode.mockRestore();
    }
  });
});

describe("prepareImageForAttachment color", () => {
  // P3 green lies outside sRGB, so an sRGB canvas clips it; a P3 canvas would turn sRGB red's
  // stored (255,0,0) into P3 values.
  it.each([
    ["Display P3 PNG", "display-p3", "color(display-p3 0 1 0)", "image/png"],
    ["sRGB PNG", "srgb", "#ff0000", "image/png"],
  ] as const)("keeps a downscaled %s in its own color space", async (_, space, fill, type) => {
    const source = await makeImage(space, fill, type);

    const result = await prepareImageForAttachment(source, 20 * 1024 * 1024);
    if (!result.ok) throw new Error(result.reason);
    expect(result.recompressed).toBe(true);
    expect(result.imageSize).toEqual({ width: 2000, height: 1333 });
    await expectSameColors(result.file, source);
  });
});
