import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { normalizeScreenshotPng } from "./ScreenshotNormalizer.ts";
import { readScreenshotFixture } from "./__fixtures__/screenshots.ts";

const [portrait, landscape] = await Promise.all([
  readScreenshotFixture("high-dpi-portrait.png"),
  readScreenshotFixture("small-landscape.png"),
]);

function chunk(type: string, value: Buffer) {
  const data = Buffer.concat([Buffer.alloc(4), Buffer.from(type), value, Buffer.alloc(4)]);
  data.writeUInt32BE(value.length);
  data.writeUInt32BE(NodeZlib.crc32(data.subarray(4, -4)), data.length - 4);
  return data;
}

// Generate valid grayscale PNGs for limits that the two screenshot fixtures don't hit.
function grayscale(width: number, height: number, rows = Buffer.alloc((width + 1) * height)) {
  const header = Buffer.from(landscape.subarray(0, 33));
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  header[25] = 0;
  header.writeUInt32BE(NodeZlib.crc32(header.subarray(12, 29)), 29);
  return Buffer.concat([
    header,
    chunk("IDAT", NodeZlib.deflateSync(rows)),
    landscape.subarray(-12),
  ]);
}

describe("normalizeScreenshotPng", () => {
  it("scales the full high-DPI portrait and reports the encoded dimensions", async () => {
    const { png, ...dimensions } = await normalizeScreenshotPng(portrait);
    expect(dimensions).toEqual({
      originalWidth: 1440,
      originalHeight: 3168,
      width: 727,
      height: 1600,
      scaled: true,
    });
    const { width, height } = dimensions;
    expect(Math.abs(width - (height * 1440) / 3168)).toBeLessThan(0.5);
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([width, height]);
    const decoded = await normalizeScreenshotPng(png);
    expect(decoded.scaled).toBe(false);
    // Four colored quadrants exercise every row filter, split IDATs and alpha.
    const raw = NodeZlib.inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
    const stride = 1 + width * 4;
    expect(raw.length).toBe(height * stride);
    const pixel = (x: number, y: number) => raw.readUInt32BE(y * stride + 1 + x * 4);
    expect(pixel(0, 0)).toBe(0xdc3020ff);
    expect(pixel(width - 1, 0)).toBe(0x20a050ff);
    expect(pixel(0, height - 1)).toBe(0x1450e0ff);
    expect(pixel(width - 1, height - 1)).toBe(0xffc03c80);
  });

  it("returns the original small screenshot without upscaling or re-encoding", async () => {
    const { png, ...dimensions } = await normalizeScreenshotPng(landscape);
    expect(png === landscape).toBe(true);
    expect(dimensions).toEqual({
      originalWidth: 800,
      originalHeight: 600,
      width: 800,
      height: 600,
      scaled: false,
    });
  });

  it.each([
    [1600, 1250, 1600, 1250],
    [1500, 1500, 1414, 1414],
    [1600, 1298, 1570, 1273], // rounding up would exceed two megapixels
    [16384, 1, 1600, 1],
    [1, 16384, 1, 1600],
  ])("bounds %i x %i without cropping or zero dimensions", async (w, h, width, height) => {
    const result = await normalizeScreenshotPng(grayscale(w, h));
    expect(result.width).toBe(width);
    expect(result.height).toBe(height);
    expect(result.scaled).toBe(w !== width || h !== height);
    expect(result.png.readUInt32BE(16)).toBe(width);
    expect(result.png.readUInt32BE(20)).toBe(height);
    expect(Math.max(width, height)).toBeLessThanOrEqual(1600);
    expect(width * height).toBeLessThanOrEqual(2_000_000);
  });

  it.each([1, 1601])("validates CRC-correct color metadata at width %i", async (width) => {
    const image = grayscale(width, 1);
    const withMetadata = (...chunks: Buffer[]) =>
      Buffer.concat([image.subarray(0, 33), ...chunks, image.subarray(33)]);
    const gamma = chunk("gAMA", Buffer.from([0, 0, 177, 143]));
    for (const input of [
      withMetadata(chunk("gAMA", Buffer.alloc(0))),
      withMetadata(chunk("gAMA", Buffer.alloc(4))),
      withMetadata(gamma, gamma),
      withMetadata(chunk("tRNS", Buffer.from([1, 0]))),
    ]) {
      await expect(normalizeScreenshotPng(input)).rejects.toMatchObject({ code: "INVALID_PNG" });
    }
    const valid = withMetadata(gamma, chunk("tRNS", Buffer.from([0, 255])));
    const { png } = await normalizeScreenshotPng(valid);
    expect(png.subarray(33, 63).equals(valid.subarray(33, 63))).toBe(true);
  });

  it("rejects malformed or incomplete chunks even for pass-through dimensions", async () => {
    const badSignature = Buffer.from(landscape);
    badSignature[0] = 0;
    const badHeader = Buffer.from(landscape);
    badHeader.write("IDAT", 12);
    const badCrc = Buffer.from(landscape);
    badCrc[41] = badCrc.readUInt8(41) ^ 1;
    for (const input of [
      badSignature,
      badHeader,
      badCrc,
      landscape.subarray(0, 24),
      landscape.subarray(0, 33),
      landscape.subarray(0, -12),
      grayscale(0, 1),
      grayscale(1, 1, Buffer.from([5, 0])),
      grayscale(1, 1, Buffer.alloc(1)),
      grayscale(1, 1, Buffer.alloc(1024 * 1024)),
    ]) {
      await expect(normalizeScreenshotPng(input)).rejects.toMatchObject({ code: "INVALID_PNG" });
    }
  });

  it("rejects excessive bytes and dimensions before attempting pixel decode", async () => {
    for (const input of [
      Buffer.alloc(32 * 1024 * 1024 + 1),
      grayscale(16385, 1, Buffer.alloc(0)),
      grayscale(1, 16385, Buffer.alloc(0)),
      grayscale(8192, 8192, Buffer.alloc(0)),
    ]) {
      await expect(normalizeScreenshotPng(input)).rejects.toMatchObject({ code: "PNG_TOO_LARGE" });
    }
  });
});
