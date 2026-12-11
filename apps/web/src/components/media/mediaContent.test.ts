import { expect, it, vi } from "vite-plus/test";
import { jxlFixture } from "../../../test/jxlFixture";
import { decodeJxlToPng } from "../../lib/jxlDecoder";
import { BINARY_PREVIEW_MAX_BYTES } from "../files/binaryPreviewProtocol";
import { decodeImagePreview } from "../files/decodeImagePreview";

import { downloadMedia, readMediaBlob, readMediaPng } from "./mediaContent";

vi.mock(import("../../lib/jxlDecoder"), async (original) => ({
  ...(await original()),
  decodeJxlToPng: vi.fn(),
}));

const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

it("copies a data URL image without fetching it", async () => {
  // The desktop renderer's connect-src rejects data: URLs the way fetch rejects a CORS failure.
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  const src = `data:image/png;base64,${btoa(String.fromCharCode(...PNG_BYTES))}`;

  const png = await readMediaPng(src);

  expect(fetch).not.toHaveBeenCalled();
  expect(png.type).toBe("image/png");
  expect([...new Uint8Array(await png.arrayBuffer())]).toEqual(PNG_BYTES);
});

it("reads media the renderer cannot fetch through the desktop main process", async () => {
  using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
  const readMedia = vi.fn().mockResolvedValue({
    status: 200,
    mimeType: "image/png",
    data: new Uint8Array(PNG_BYTES),
  });
  vi.stubGlobal("window", { desktopBridge: { readMedia } });
  try {
    const png = await readMediaPng("https://example.com/image.png");

    expect(fetch).toHaveBeenCalledOnce();
    expect(readMedia).toHaveBeenCalledWith("https://example.com/image.png");
    expect([...new Uint8Array(await png.arrayBuffer())]).toEqual(PNG_BYTES);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([
  { type: "image/jxl", container: false },
  { type: "application/octet-stream", container: false },
  { type: "", container: true },
])(
  "copies JPEG XL as PNG with MIME '$type' (container: $container)",
  async ({ type, container }) => {
    const bytes = jxlFixture(container);
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(new Blob([bytes], { type })));
    const png = new Blob([Uint8Array.from(PNG_BYTES)], { type: "image/png" });
    vi.mocked(decodeJxlToPng).mockReset().mockResolvedValue(png);
    vi.stubGlobal(
      "Image",
      class {
        decode() {
          return Promise.reject(new Error("Native JPEG XL decoding unsupported"));
        }
      },
    );

    try {
      const copied = await readMediaPng("https://example.com/image");
      expect(copied.type).toBe("image/png");
      const [original] = vi.mocked(decodeJxlToPng).mock.calls[0]!;
      expect(original).toBeInstanceOf(Blob);
      expect(new Uint8Array(await (original as Blob).arrayBuffer())).toEqual(bytes);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("copies a 24 MP JPEG XL image through the native decoder without invoking WASM", async () => {
  using _fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(jxlFixture(), { headers: { "content-type": "image/jxl" } }));
  vi.mocked(decodeJxlToPng).mockReset();
  vi.stubGlobal(
    "Image",
    class {
      naturalWidth = 6_000;
      naturalHeight = 4_000;
      decode = vi.fn().mockResolvedValue(undefined);
    },
  );
  const png = new Blob([Uint8Array.from(PNG_BYTES)], { type: "image/png" });
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage: vi.fn() }),
    toBlob: (callback: BlobCallback) => callback(png),
  };
  vi.stubGlobal("document", { createElement: () => canvas });
  try {
    expect(await readMediaPng("https://example.com/large.jxl")).toBe(png);
    expect([canvas.width, canvas.height]).toEqual([6_000, 4_000]);
    expect(decodeJxlToPng).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([
  {
    type: "image/jxl",
    bytes: Uint8Array.of(0xff, 0x0a),
    error: /could not decode/,
  },
  {
    type: "image/jpeg",
    // Square 8192 px SizeHeader: exceeds the pixel limit, not the edge limit.
    bytes: Uint8Array.of(0xff, 0x0a, 0xfa, 0xff, 0x01),
    error: /too large/,
  },
])(
  "preflights invalid JPEG XL served as $type before either decoder",
  async ({ type, bytes, error }) => {
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(bytes, { headers: { "content-type": type } }));
    vi.mocked(decodeJxlToPng).mockReset();
    const decode = vi.fn();
    const setSrc = vi.fn();
    vi.stubGlobal(
      "Image",
      class {
        set src(url: string) {
          setSrc(url);
        }
        decode = decode;
      },
    );
    try {
      await expect(readMediaPng("https://example.com/image")).rejects.toThrow(error);
      expect(setSrc).not.toHaveBeenCalled();
      expect(decode).not.toHaveBeenCalled();
      expect(decodeJxlToPng).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("reads percent-escaped inline JPEG XL within the decoded byte limit", async () => {
  const jxl = jxlFixture();
  const escaped = Array.from(jxl, (byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");
  const src = `data:image/jxl,${escaped}¢€🌿#fragment`;
  const expected = Uint8Array.of(...jxl, ...new TextEncoder().encode("¢€🌿"));
  const tooLarge = () => new Error("Over the preview limit");
  const blob = await readMediaBlob(src, { maxBytes: expected.length, tooLarge });
  expect(blob.type).toBe("image/jxl");
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(expected);
  await expect(readMediaBlob(src, { maxBytes: expected.length - 1, tooLarge })).rejects.toThrow(
    "Over the preview limit",
  );
});

it("rejects oversized clipboard reads from headers and from the stream without capping downloads", async () => {
  const bytes = jxlFixture();
  const src = "https://example.com/large.jxl";
  const maxBytes = 50 * 1024 * 1024;
  const headers = { "content-type": "image/jxl", "content-length": String(maxBytes + 1) };
  const declared = new Response(bytes, { headers });
  using declaredReader = vi.spyOn(declared.body!, "getReader");
  const cancel = vi.fn();
  const chunk = new Uint8Array(1024 * 1024);
  let remaining = 53;
  const stream = new ReadableStream<Uint8Array>({
    pull: (controller) => {
      if (remaining-- > 0) controller.enqueue(chunk);
      else controller.close();
    },
    cancel,
  });
  const streamed = new Response(stream, { headers: { "content-type": "image/jxl" } });
  using _fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(declared)
    .mockResolvedValueOnce(streamed)
    .mockResolvedValueOnce(new Response(bytes, { headers }));
  vi.mocked(decodeJxlToPng).mockReset();
  using createObjectURL = vi.spyOn(URL, "createObjectURL");
  const anchor = { href: "", download: "", click: vi.fn() };
  vi.stubGlobal("document", { createElement: () => anchor });
  vi.useFakeTimers();
  try {
    await expect(readMediaPng(src)).rejects.toThrow("too large");
    expect(declaredReader).not.toHaveBeenCalled();
    await expect(readMediaPng(src)).rejects.toThrow("too large");
    expect(cancel).toHaveBeenCalledOnce();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(decodeJxlToPng).not.toHaveBeenCalled();

    await downloadMedia(src, "large.jxl");
    expect(anchor.click).toHaveBeenCalledOnce();
    expect(anchor.download).toBe("large.jxl");
    const [download] = createObjectURL.mock.calls[0]!;
    if (!(download instanceof Blob)) throw new Error("Expected original download bytes");
    expect(download.type).toBe("image/jxl");
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes);
  } finally {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("previews protected desktop JPEG XL media but rejects bridge payloads above the preview cap", async () => {
  const src = "https://example.com/protected.jxl";
  const bytes = jxlFixture();
  const png = new Blob([Uint8Array.from(PNG_BYTES)], { type: "image/png" });
  using _fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(null, { status: 403 }));
  const readMedia = vi
    .fn()
    .mockResolvedValueOnce({ status: 200, mimeType: "image/jxl", data: bytes })
    .mockResolvedValueOnce({
      status: 200,
      mimeType: "image/jxl",
      data: new Uint8Array(BINARY_PREVIEW_MAX_BYTES + 1),
    });
  vi.mocked(decodeJxlToPng).mockReset().mockResolvedValue(png);
  vi.stubGlobal("window", { desktopBridge: { readMedia } });
  try {
    const signal = new AbortController().signal;
    expect(await decodeImagePreview(src, "jxl", signal)).toBe(png);
    expect(readMedia).toHaveBeenCalledWith(src);
    const [original] = vi.mocked(decodeJxlToPng).mock.calls[0]!;
    expect(new Uint8Array(await (original as Blob).arrayBuffer())).toEqual(bytes);
    await expect(decodeImagePreview(src, "jxl", signal)).rejects.toMatchObject({
      code: "file-too-large",
    });
    expect(decodeJxlToPng).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});
