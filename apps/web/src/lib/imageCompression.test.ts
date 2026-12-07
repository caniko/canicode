import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  compressImageForStash,
  compressImageToByteLimit,
  MAX_COMPRESSIBLE_SOURCE_BYTES,
  MAX_STASH_IMAGE_DATA_URL_CHARS,
  prepareImageForAttachment,
} from "./imageCompression";
import { decodeJxlToPng, readJxlSize } from "./jxlDecoder";

import type { SnapShotSource } from "@t3tools/contracts";
import { hydrateImagesFromPersisted } from "../composerDraftStore";
import { resizeSnapShotSource } from "./snapShotSource";

const mocks = vi.hoisted(() => ({
  heicTo: vi.fn(),
}));

vi.mock("./heicDecoder", () => ({
  loadHeicDecoder: async () => ({ heicTo: mocks.heicTo }),
}));

const originalCreateImageBitmap = globalThis.createImageBitmap;
const originalOffscreenCanvas = globalThis.OffscreenCanvas;

beforeEach(() => {
  vi.stubGlobal(
    "FileReader",
    class extends EventTarget {
      result: string | null = null;
      error: unknown = null;
      async readAsDataURL(blob: Blob) {
        try {
          const bytes = await blob.arrayBuffer();
          this.result = `data:${blob.type || "application/octet-stream"};base64,${Buffer.from(bytes).toString("base64")}`;
          this.dispatchEvent(new Event("load"));
        } catch (error) {
          this.error = error;
          this.dispatchEvent(new Event("error"));
        }
      }
    },
  );
});

function makeFile(sizeBytes: number, type = "image/png"): File {
  return new File([new Uint8Array(sizeBytes).fill(7)], "shot.png", { type });
}

function makeHeicFile(options?: {
  name?: string;
  type?: string;
  width?: number;
  height?: number;
  lastModified?: number;
  paddingBytes?: number;
}): File {
  const encoder = new TextEncoder();
  const makeBox = (name: string, ...contents: Uint8Array[]) => {
    const bytes = new Uint8Array(8 + contents.reduce((size, content) => size + content.length, 0));
    new DataView(bytes.buffer).setUint32(0, bytes.length);
    bytes.set(encoder.encode(name), 4);
    let offset = 8;
    for (const content of contents) {
      bytes.set(content, offset);
      offset += content.length;
    }
    return bytes;
  };

  const dimensions = new Uint8Array(12);
  const view = new DataView(dimensions.buffer);
  view.setUint32(4, options?.width ?? 4000);
  view.setUint32(8, options?.height ?? 3000);
  const properties = makeBox("iprp", makeBox("ipco", makeBox("ispe", dimensions)));

  return new File(
    [
      makeBox("ftyp", encoder.encode("heic"), new Uint8Array(4)),
      ...(options?.paddingBytes ? [makeBox("free", new Uint8Array(options.paddingBytes))] : []),
      makeBox("meta", new Uint8Array(4), properties),
    ],
    options?.name ?? "photo.heic",
    {
      type: options?.type ?? "image/heic",
      ...(options?.lastModified !== undefined ? { lastModified: options.lastModified } : {}),
    },
  );
}

function stubCanvasPipeline(
  sizeForQuality: (quality: number) => number,
  options?: { supportsWebp?: boolean; htmlCanvas?: boolean },
) {
  const supportsWebp = options?.supportsWebp ?? true;
  const close = vi.fn();
  const fillRect = vi.fn();
  const canvasSizes: Array<{ width: number; height: number }> = [];
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ width: 4000, height: 3000, close })),
  );
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      constructor(
        public width: number,
        public height: number,
      ) {
        canvasSizes.push({ width, height });
      }
      getContext() {
        return {
          fillStyle: "",
          globalCompositeOperation: "source-over",
          fillRect,
          drawImage: vi.fn(),
          getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([0, 0, 0, 255]) })),
        };
      }
      async convertToBlob({ type, quality }: { type: string; quality: number }) {
        const resolvedType = type === "image/webp" && !supportsWebp ? "image/png" : type;
        return new Blob([new Uint8Array(sizeForQuality(quality))], { type: resolvedType });
      }
    },
  );
  if (options?.htmlCanvas) {
    const Canvas = globalThis.OffscreenCanvas;
    class HtmlCanvas extends Canvas {
      toBlob(callback: BlobCallback, type: string, quality: number) {
        void this.convertToBlob({ type, quality }).then(callback);
      }
    }
    vi.stubGlobal("OffscreenCanvas", undefined);
    vi.stubGlobal("HTMLCanvasElement", HtmlCanvas);
    vi.stubGlobal("document", { createElement: () => new HtmlCanvas(0, 0) });
  }
  return { close, fillRect, canvasSizes };
}

afterEach(() => {
  mocks.heicTo.mockReset();
  vi.unstubAllGlobals();
  globalThis.createImageBitmap = originalCreateImageBitmap;
  globalThis.OffscreenCanvas = originalOffscreenCanvas;
});

describe("compressImageForStash", () => {
  it("keeps the exact data URL budget boundary and original bytes", async () => {
    const original = makeFile(3);
    const dataUrl = "data:image/png;base64,BwcH";

    const result = await compressImageForStash(original, dataUrl.length);

    expect(result.ok && result.image.dataUrl).toBe(dataUrl);
    expect(result.ok && result.image.recompressed).toBe(false);
    expect(await compressImageForStash(original, dataUrl.length - 1)).toEqual({
      ok: false,
      reason: "too-large",
    });
  });

  it("re-encodes an oversized image to WebP within the budget", async () => {
    const { close, fillRect } = stubCanvasPipeline(() => 120_000);

    const result = await compressImageForStash(makeFile(4_000_000));

    expect(result.ok).toBe(true);
    expect(result.ok && result.image.recompressed).toBe(true);
    expect(result.ok && result.image.mimeType).toBe("image/webp");
    expect(result.ok && result.image.dataUrl.length <= MAX_STASH_IMAGE_DATA_URL_CHARS).toBe(true);
    expect(result.ok && result.image.sizeBytes).toBeLessThan(4_000_000);
    expect(fillRect).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });

  it("falls back to JPEG with a white matte when WebP encoding is unavailable", async () => {
    const { fillRect } = stubCanvasPipeline(() => 120_000, { supportsWebp: false });

    const result = await compressImageForStash(makeFile(4_000_000));

    expect(result.ok && result.image.recompressed).toBe(true);
    expect(result.ok && result.image.mimeType).toBe("image/jpeg");
    expect(fillRect).toHaveBeenCalled();
  });

  it("steps quality down until the encoded image fits", async () => {
    const { close } = stubCanvasPipeline((quality) => (quality <= 0.68 ? 400_000 : 3_000_000));

    const result = await compressImageForStash(makeFile(9_000_000));

    expect(result.ok && result.image.recompressed).toBe(true);
    expect(result.ok && result.image.dataUrl.length <= MAX_STASH_IMAGE_DATA_URL_CHARS).toBe(true);
    expect(close).toHaveBeenCalled();
  });

  it("reports too-large when even the smallest encoding overflows the budget", async () => {
    const { close } = stubCanvasPipeline(() => 8_000_000);

    const result = await compressImageForStash(makeFile(9_000_000));

    expect(result).toEqual({ ok: false, reason: "too-large" });
    expect(close).toHaveBeenCalled();
  });

  it("compressImageToByteLimit refuses sources above the decode-safety ceiling", async () => {
    const bitmapSpy = vi.fn();
    vi.stubGlobal("createImageBitmap", bitmapSpy);

    const result = await compressImageToByteLimit(
      makeFile(MAX_COMPRESSIBLE_SOURCE_BYTES + 1),
      10 * 1024 * 1024,
    );

    expect(result).toEqual({ ok: false, reason: "too-large" });
    expect(bitmapSpy).not.toHaveBeenCalled();
  });
});

function jxlSizePrefix(width: number, height: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(11);
  bytes.set([0xff, 0x0a]);
  let bit = 16;
  const write = (value: number, count: number) => {
    for (let i = 0; i < count; i++, bit++) {
      bytes[bit >>> 3]! |= ((value >>> i) & 1) << (bit & 7);
    }
  };
  write(0, 1); // Not the small (multiple of eight) encoding.
  write(3, 2);
  write(height - 1, 30);
  write(0, 3); // Explicit width, not an aspect ratio.
  write(3, 2);
  write(width - 1, 30);
  return bytes;
}

function box(
  type: string,
  payload: BlobPart[],
  sizeType: "normal" | "extended" | "eof" = "normal",
) {
  const body = new Blob(payload);
  const bytes = new Uint8Array(sizeType === "extended" ? 16 : 8);
  const header = new DataView(bytes.buffer);
  const size = bytes.length + body.size;
  header.setUint32(0, sizeType === "extended" ? 1 : sizeType === "eof" ? 0 : size);
  bytes.set(new TextEncoder().encode(type), 4);
  if (sizeType === "extended") header.setBigUint64(8, BigInt(size));
  return new Blob([bytes, body]);
}

describe("JPEG XL size guard", () => {
  const signature = new Uint8Array([0, 0, 0, 12, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]);
  const raw = jxlSizePrefix(3840, 2160);
  const fragmented = (lastIndex: number) =>
    new Blob([
      signature,
      box("jxlp", [new Uint8Array([0, 0, 0, 0]), raw.subarray(0, 1)], "extended"),
      box("free", [new Uint8Array(30)]),
      box("jxlp", [new Uint8Array([0x80, 0, 0, lastIndex]), raw.subarray(1)], "eof"),
    ]);

  it.each([
    ["raw codestream", new Blob([raw])],
    ["jxlc box", new Blob([signature, box("jxlc", [raw], "extended")])],
    ["split signature and size header", fragmented(1)],
  ])("accepts a bounded image: %s", async (_, source) => {
    expect(await readJxlSize(source)).toEqual({ ok: true, width: 3840, height: 2160 });
  });

  it.each([
    ["truncated SizeHeader", new Blob([raw.subarray(0, 4)])],
    ["fragment gap", fragmented(2)],
    ["truncated box", new Blob([signature, box("jxlc", [raw]).slice(0, 12)])],
    [
      "unbounded box scan",
      new Blob([
        signature,
        ...Array.from({ length: 256 }, () => box("free", [])),
        box("jxlc", [raw]),
      ]),
    ],
  ])("rejects malformed input before decoding: %s", async (_, source) => {
    const decode = vi.fn();
    vi.stubGlobal("createImageBitmap", decode);
    expect(await prepareImageForAttachment(new File([source], "bad.jxl"), 1024)).toEqual({
      ok: false,
      reason: "unreadable",
    });
    expect(decode).not.toHaveBeenCalled();
  });

  it.each([
    [16_385, 1],
    [10_000, 7_000],
  ])("rejects %ix%i before allocating a native decoded image", async (width, height) => {
    const decode = vi.fn();
    vi.stubGlobal("createImageBitmap", decode);
    expect(
      await prepareImageForAttachment(new File([jxlSizePrefix(width, height)], "huge.jxl"), 1024),
    ).toEqual({
      ok: false,
      reason: "too-large",
    });
    expect(decode).not.toHaveBeenCalled();
  });

  it("allows a 4000x3000 photo to decode natively and rejects >12.5 MP before WASM fallback", async () => {
    const { close } = stubCanvasPipeline(() => 4);
    const nativeBitmap = vi.fn(async () => ({ width: 4000, height: 3000, close }));
    vi.stubGlobal("createImageBitmap", nativeBitmap);
    const photo = await prepareImageForAttachment(
      new File([jxlSizePrefix(4000, 3000)], "photo.jxl", { type: "image/jxl" }),
      1024,
    );
    expect(photo.ok && photo.file.type).toBe("image/jpeg");
    expect(nativeBitmap).toHaveBeenCalledTimes(1);

    nativeBitmap.mockRejectedValueOnce(new Error("JXL not supported natively"));
    const oversizedForWasm = await prepareImageForAttachment(
      new File([jxlSizePrefix(4500, 3000)], "large.jxl", { type: "image/jxl" }),
      1024,
    );
    expect(oversizedForWasm).toEqual({ ok: false, reason: "too-large" });
  });

  it("serializes JPEG XL worker lifetimes and cancels queued reads on abort", async () => {
    vi.stubGlobal("window", { setTimeout });
    const firstRead = Promise.withResolvers<ArrayBuffer>();
    const firstPosted = Promise.withResolvers<() => void>();
    const readSecond = vi.fn(async () => new ArrayBuffer(1));
    const readAborted = vi.fn();
    const events: string[] = [];
    vi.stubGlobal("FileReader", function () {
      readAborted();
    });
    vi.stubGlobal(
      "Worker",
      class {
        onmessage?: (event: { data: ArrayBuffer }) => void;
        constructor() {
          events.push("start");
        }
        postMessage() {
          const reply = () => this.onmessage?.({ data: new ArrayBuffer(1) });
          if (events.length === 1) firstPosted.resolve(reply);
          else reply();
        }
        terminate() {
          events.push("stop");
        }
      },
    );

    const first = decodeJxlToPng(
      Object.assign(new Blob(), {
        arrayBuffer: () => firstRead.promise,
      }),
    );
    const controller = new AbortController();
    const aborted = decodeJxlToPng(new Blob(), { signal: controller.signal });
    const second = decodeJxlToPng(Object.assign(new Blob(), { arrayBuffer: readSecond }));
    controller.abort();
    expect(await aborted).toBeNull();
    expect(readAborted).not.toHaveBeenCalled();
    expect(readSecond).not.toHaveBeenCalled();
    expect(events).toEqual([]);

    firstRead.resolve(new ArrayBuffer(1));
    const finishFirst = await firstPosted.promise;
    expect(readSecond).not.toHaveBeenCalled();
    expect(events).toEqual(["start"]);
    finishFirst();
    expect((await first)?.type).toBe("image/png");
    expect((await second)?.type).toBe("image/png");
    expect(events).toEqual(["start", "stop", "start", "stop"]);
  });

  it("terminates a stalled JPEG XL worker at the 30-second decode deadline", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("window", { setTimeout });
      const posted = Promise.withResolvers<void>();
      const terminate = vi.fn();
      vi.stubGlobal(
        "Worker",
        class {
          postMessage() {
            posted.resolve();
          }
          terminate = terminate;
        },
      );
      const decode = decodeJxlToPng(new Blob([jxlSizePrefix(100, 100)]));
      await posted.promise;
      await vi.advanceTimersByTimeAsync(29_999);
      expect(terminate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await decode).toBeNull();
      expect(terminate).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries oversized transparent JPEG XL as PNG then JPEG rather than WebP", async () => {
    const mimes: string[] = [];
    const close = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 100, height: 100, close })),
    );
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        width: number;
        height: number;
        constructor(width: number, height: number) {
          this.width = width;
          this.height = height;
        }
        getContext() {
          return {
            fillStyle: "",
            globalCompositeOperation: "source-over",
            fillRect: vi.fn(),
            drawImage: vi.fn(),
            getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([0, 0, 0, 128]) })),
          };
        }
        async convertToBlob(options?: { type?: string }) {
          const type = options?.type ?? "image/png";
          mimes.push(type);
          // Initial and retried PNGs exceed 100 bytes; JPEG fallback fits.
          return new Blob([new Uint8Array(type === "image/png" ? 200 : 40)], { type });
        }
      },
    );

    const result = await prepareImageForAttachment(
      new File([jxlSizePrefix(100, 100)], "alpha.jxl", { type: "image/jxl" }),
      100,
    );

    expect(result.ok && result.file.type).toBe("image/jpeg");
    expect(result.ok && result.file.name).toBe("alpha.jpg");
    expect(mimes).not.toContain("image/webp");
  });

  it("keeps a transparent JPEG XL as PNG when downscaled PNG fits the byte limit", async () => {
    const close = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 100, height: 100, close })),
    );
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        width: number;
        height: number;
        constructor(width: number, height: number) {
          this.width = width;
          this.height = height;
        }
        getContext() {
          return {
            fillStyle: "",
            globalCompositeOperation: "source-over",
            fillRect: vi.fn(),
            drawImage: vi.fn(),
            getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([0, 0, 0, 128]) })),
          };
        }
        async convertToBlob(options?: { type?: string }) {
          const type = options?.type ?? "image/png";
          // Full-size PNG overflows 100 bytes; downscaled PNG (width < 100) fits.
          return new Blob([new Uint8Array(this.width < 100 ? 40 : 200)], { type });
        }
      },
    );

    const result = await prepareImageForAttachment(
      new File([jxlSizePrefix(100, 100)], "alpha.jxl", { type: "image/jxl" }),
      100,
    );

    expect(result.ok && result.file.type).toBe("image/png");
    expect(result.ok && result.file.name).toBe("alpha.png");
  });
});

describe("HEIC attachment preparation", () => {
  it("converts a HEIC photo with a missing MIME type into a named JPEG", async () => {
    const original = makeHeicFile({
      name: "IMG_1234.HEIC",
      type: "",
      lastModified: 123,
    });
    const { close } = stubCanvasPipeline(() => 4);
    vi.mocked(createImageBitmap).mockRejectedValue(new Error("HEIC is not supported natively"));
    mocks.heicTo.mockResolvedValueOnce({ width: 4000, height: 3000, close });

    const result = await prepareImageForAttachment(original, 1024);

    expect(mocks.heicTo).toHaveBeenCalledWith({
      blob: original,
      type: "bitmap",
    });
    expect(result.ok && result.file.name).toBe("IMG_1234.jpg");
    expect(result.ok && result.file.type).toBe("image/jpeg");
    expect(result.ok && result.file.size).toBe(4);
    expect(result.ok && result.file.lastModified).toBe(123);
    expect(result.ok && result.recompressed).toBe(true);
  });
});

describe("attachment max edge", () => {
  const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  const u16 = (n: number) => [(n >>> 8) & 0xff, n & 0xff];
  const pngHeader = (width: number, height: number) => [
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...u32(13),
    0x49,
    0x48,
    0x44,
    0x52,
    ...u32(width),
    ...u32(height),
    8,
    6,
    0,
    0,
    0,
  ];
  const jpegHeader = (width: number, height: number) => [
    0xff,
    0xd8,
    0xff,
    0xc0,
    ...u16(17),
    8,
    ...u16(height),
    ...u16(width),
  ];
  const image = (header: number[], name: string, type: string) =>
    new File([new Uint8Array([...header, ...new Uint8Array(2048).fill(7)])], name, { type });

  function stubDecoder(bitmapSize: { width: number; height: number }) {
    const decode = vi.fn(async () => ({ ...bitmapSize, close: vi.fn() }));
    const canvases: Array<{ width: number; height: number }> = [];
    const encodes: Array<{ type: string; quality: number }> = [];
    const fillRect = vi.fn();
    vi.stubGlobal("createImageBitmap", decode);
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(width: number, height: number) {
          canvases.push({ width, height });
        }
        getContext() {
          return { fillRect, drawImage: vi.fn() };
        }
        async convertToBlob(options: { type: string; quality: number }) {
          encodes.push(options);
          return new Blob([new Uint8Array(500_000)], { type: options.type });
        }
      },
    );
    return { decode, canvases, encodes, fillRect };
  }

  it("scales a large PNG screenshot under the byte cap to 2000px and keeps it a PNG", async () => {
    const { decode, canvases, encodes, fillRect } = stubDecoder({ width: 3024, height: 1964 });
    const original = image(pngHeader(3024, 1964), "shot.png", "image/png");

    const result = await prepareImageForAttachment(original, 10 * 1024 * 1024);

    expect(decode).toHaveBeenCalledExactlyOnceWith(original, { imageOrientation: "from-image" });
    expect(canvases).toEqual([{ width: 2000, height: 1299 }]);
    expect(encodes.map(({ type }) => type)).toEqual(["image/png"]);
    expect(fillRect).not.toHaveBeenCalled();
    expect(result.ok && result.recompressed).toBe(true);
    expect(result.ok && result.imageSize).toEqual({ width: 2000, height: 1299 });
    expect(result.ok && result.file.name).toBe("shot.png");
    expect(result.ok && result.file.type).toBe("image/png");
  });

  it("scales a rotated JPEG by its displayed size and keeps it a JPEG", async () => {
    const { canvases, encodes } = stubDecoder({ width: 3024, height: 4032 });
    const original = image(jpegHeader(4032, 3024), "photo.jpg", "image/jpeg");

    const result = await prepareImageForAttachment(original, 10 * 1024 * 1024);

    expect(canvases).toEqual([{ width: 1500, height: 2000 }]);
    expect(encodes).toEqual([{ type: "image/jpeg", quality: 0.92 }]);
    expect(result.ok && result.file.type).toBe("image/jpeg");
    expect(result.ok && result.imageSize).toEqual({ width: 1500, height: 2000 });
  });

  it.each([{ label: "a 2000px PNG", header: pngHeader(2000, 1200), type: "image/png" }])(
    "passes $label through without decoding it",
    async ({ header, type }) => {
      const { decode } = stubDecoder({ width: 3000, height: 1040 });
      const original = image(header, "image", type);

      const result = await prepareImageForAttachment(original, 10 * 1024 * 1024);

      expect(result.ok && result.file).toBe(original);
      expect(result.ok && result.recompressed).toBe(false);
      expect(decode).not.toHaveBeenCalled();
    },
  );
});

describe("snapshot coordinates after compression", () => {
  const source: SnapShotSource = {
    kind: "snap-shot",
    capturedAt: "2026-09-01T00:00:00.000Z",
    appName: "Editor",
    windowTitle: "main.ts",
    accessibility: {
      format: "element-tree",
      coordinateSpace: "captured-image",
      imageSize: { width: 2560, height: 1600 },
      truncated: false,
      root: {
        role: "window",
        bounds: { x: 0, y: 0, width: 2560, height: 1600 },
        children: [
          {
            role: "button",
            name: "Save",
            bounds: { x: 2400, y: 1400, width: 100, height: 100 },
            children: [],
          },
          { role: "static_text", name: "Untitled", bounds: null, children: [] },
        ],
      },
    },
  };

  it.each(["delivery"])(
    "rescales the source and restores it with the compressed %s image",
    async (path) => {
      stubCanvasPipeline(() => 100);
      vi.stubGlobal(
        "createImageBitmap",
        vi.fn(async () => ({ width: 2560, height: 1600, close: vi.fn() })),
      );
      const original = makeFile(2000);
      const compressed =
        path === "stash"
          ? await compressImageForStash(original, 1000)
          : await compressImageToByteLimit(original, 1000);
      expect(compressed.ok).toBe(true);
      if (!compressed.ok) throw new Error("Compression failed");
      const image =
        "image" in compressed
          ? compressed.image
          : {
              ...compressed,
              mimeType: compressed.file.type,
              sizeBytes: compressed.file.size,
              dataUrl: `data:${compressed.file.type};base64,${Buffer.from(await compressed.file.arrayBuffer()).toString("base64")}`,
            };
      expect(image.imageSize).toEqual({ width: 2000, height: 1250 });
      const resized = resizeSnapShotSource(source, image.imageSize);
      const [restored] = hydrateImagesFromPersisted([
        {
          id: "capture",
          name: "window.webp",
          mimeType: image.mimeType,
          sizeBytes: image.sizeBytes,
          dataUrl: image.dataUrl,
          source: resized,
        },
      ]);
      expect(restored?.source?.accessibility).toMatchObject({
        imageSize: { width: 2000, height: 1250 },
        root: {
          bounds: { x: 0, y: 0, width: 2000, height: 1250 },
          children: [{ bounds: { x: 1875, y: 1094, width: 78, height: 78 } }, { bounds: null }],
        },
      });
      expect(source.accessibility).toMatchObject({ imageSize: { width: 2560, height: 1600 } });
    },
  );
});
