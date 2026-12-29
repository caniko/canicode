import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";
import * as Schema from "effect/Schema";

const compress = NodeUtil.promisify(NodeZlib.deflate);
const decompress = NodeUtil.promisify(NodeZlib.inflate);
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const maxLongEdge = 1600;
const maxPixels = 2_000_000;
const maxInputBytes = 32 * 1024 * 1024;
const maxDecodedBytes = 64 * 1024 * 1024;

class ScreenshotPngError extends Schema.TaggedError<ScreenshotPngError>()("ScreenshotPngError", {
  code: Schema.Literals(["INVALID_PNG", "PNG_TOO_LARGE"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
}) {}

function invalid(message: string): never {
  throw new ScreenshotPngError({ code: "INVALID_PNG", message });
}

function parsePng(input: Buffer) {
  if (input.length > maxInputBytes) {
    throw new ScreenshotPngError({ code: "PNG_TOO_LARGE", message: "Screenshot exceeds 32 MiB" });
  }
  if (
    input.length < 33 ||
    !input.subarray(0, 8).equals(signature) ||
    input.readUInt32BE(8) !== 13 ||
    input.toString("latin1", 12, 16) !== "IHDR"
  ) {
    invalid("Missing PNG signature or IHDR");
  }
  const width = input.readUInt32BE(16);
  const height = input.readUInt32BE(20);
  if (!width || !height) invalid("Empty screenshot");
  if (width > 16384 || height > 16384 || width * height > 16_777_216) {
    throw new ScreenshotPngError({
      code: "PNG_TOO_LARGE",
      message: "Screenshot dimensions exceed decode limits",
    });
  }
  const depth = input.readUInt8(24);
  const color = input.readUInt8(25);
  const channels = [1, 0, 3, 1, 2, 0, 4][color];
  if (
    !channels ||
    ![1, 2, 4, 8, 16].includes(depth) ||
    (depth < 8 && color !== 0 && color !== 3) ||
    (color === 3 && depth === 16) ||
    input.readUInt16BE(26) !== 0 ||
    input.readUInt8(28) > 1
  ) {
    invalid("Invalid PNG color depth, compression, filter or interlace method");
  }

  const data: Buffer[] = [];
  const colorChunks: Buffer[] = [];
  const seen = new Set<string>();
  let entries = 0;
  let transparency = false;
  let endedData = false;
  let chunks = 0;
  for (let offset = 8; offset + 12 <= input.length;) {
    if (++chunks > 8192)
      throw new ScreenshotPngError({ code: "PNG_TOO_LARGE", message: "Too many PNG chunks" });
    const size = input.readUInt32BE(offset);
    const end = offset + size + 8;
    const type = input.toString("latin1", offset + 4, offset + 8);
    if (
      end + 4 > input.length ||
      !/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) ||
      NodeZlib.crc32(input.subarray(offset + 4, end)) !== input.readUInt32BE(end)
    ) {
      invalid("Corrupt PNG chunk");
    }
    if (type === "IDAT") {
      if (endedData || (color === 3 && !entries)) invalid("Invalid IDAT order");
      data.push(input.subarray(offset + 8, end));
    } else if (type === "IEND") {
      if (size || end + 4 !== input.length || !data.length) invalid("Invalid PNG ending");
      return { width, height, bits: channels * depth, entries, color, colorChunks, data };
    } else if (["gAMA", "cHRM", "sRGB", "sBIT", "pHYs"].includes(type)) {
      const value = input.subarray(offset + 8, end);
      if (
        seen.has(type) ||
        data.length ||
        (type !== "pHYs" && entries) ||
        (type === "gAMA" && (size !== 4 || !value.readUInt32BE())) ||
        (type === "cHRM" && size !== 32) ||
        (type === "sRGB" && (size !== 1 || value.readUInt8() > 3)) ||
        (type === "pHYs" && (size !== 9 || value.readUInt8(8) > 1)) ||
        (type === "sBIT" &&
          (size !== (color === 3 ? 3 : channels) ||
            value.some((bits) => !bits || bits > (color === 3 ? 8 : depth))))
      ) {
        invalid(`Invalid PNG ${type} chunk`);
      }
      seen.add(type);
      if (type !== "pHYs") colorChunks.push(input.subarray(offset, end + 4));
    } else if (type === "PLTE" || type === "tRNS") {
      if (data.length || transparency || !size) invalid("Invalid PNG palette order");
      if (type === "PLTE") {
        if (
          entries ||
          color === 0 ||
          color === 4 ||
          size % 3 ||
          size > 3 * Math.min(256, 2 ** depth)
        ) {
          invalid("Invalid PNG palette");
        }
        entries = size / 3;
      } else {
        if (color === 3 ? size > entries : size !== (color === 0 ? 2 : color === 2 ? 6 : 0)) {
          invalid("Invalid PNG transparency");
        }
        if (color !== 3) {
          for (let i = offset + 8; i < end; i += 2) {
            if (input.readUInt16BE(i) >= 2 ** depth) invalid("Invalid PNG transparency sample");
          }
        }
        transparency = true;
      }
      colorChunks.push(input.subarray(offset, end + 4));
    } else if (offset !== 8) {
      if (/^[A-Z]/.test(type) || ["acTL", "fcTL", "fdAT"].includes(type)) {
        invalid("Expected a static PNG screenshot");
      }
      if (data.length) endedData = true;
    }
    offset = end + 4;
  }
  invalid("Missing PNG ending");
}

async function decodePixels(data: Buffer[], expected: number) {
  if (expected > maxDecodedBytes) {
    throw new ScreenshotPngError({
      code: "PNG_TOO_LARGE",
      message: "Decoded screenshot exceeds 64 MiB",
    });
  }
  const compressed = data.length === 1 ? data[0]! : Buffer.concat(data);
  // Node's info option exposes the consumed byte count, but lacks a typed overload.
  const result = (await decompress(compressed, { maxOutputLength: expected, info: true }).catch(
    (cause: unknown) => {
      throw new ScreenshotPngError({
        code: "INVALID_PNG",
        message: "Invalid PNG pixel stream",
        cause,
      });
    },
  )) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
  if (result.engine.bytesWritten !== compressed.length || result.buffer.length !== expected) {
    invalid("Incorrect PNG data length");
  }
  return result.buffer;
}

function paeth(a: number, b: number, c: number) {
  const da = Math.abs(b - c);
  const db = Math.abs(a - c);
  const dc = Math.abs(a + b - 2 * c);
  return da <= db && da <= dc ? a : db <= dc ? b : c;
}

// Each Adam7 pass has its own preceding row and packed scanline width.
const adam7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

function packedSample(bytes: Buffer, row: number, x: number, bits: number) {
  const bit = x * bits;
  return (bytes.readUInt8(row + (bit >> 3)) >> (8 - bits - (bit & 7))) & ((1 << bits) - 1);
}

function chunk(type: string, data: Buffer) {
  const result = Buffer.allocUnsafe(data.length + 12);
  result.writeUInt32BE(data.length);
  result.write(type, 4);
  data.copy(result, 8);
  result.writeUInt32BE(NodeZlib.crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

function dimensionsFor(originalWidth: number, originalHeight: number) {
  const long = Math.max(originalWidth, originalHeight);
  const short = Math.min(originalWidth, originalHeight);
  const target = Math.min(long, maxLongEdge, Math.floor(Math.sqrt((maxPixels * long) / short)));
  // Rounding the shorter edge up must not push the area back over budget.
  const other = Math.max(
    1,
    Math.min(Math.round((short * target) / long), Math.floor(maxPixels / target)),
  );
  const [width, height] = originalWidth >= originalHeight ? [target, other] : [other, target];
  return { width, height, originalWidth, originalHeight, scaled: target < long };
}

export async function normalizeScreenshotPng(input: Buffer): Promise<{
  png: Buffer;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  scaled: boolean;
}> {
  const image = parsePng(input);
  const { bits, color, entries, colorChunks, data } = image;
  const dimensions = dimensionsFor(image.width, image.height);
  const { width, height, originalWidth, originalHeight, scaled } = dimensions;

  const passes = input[28] ? adam7 : ([[0, 0, 1, 1]] as const);
  let expected = 0;
  const rows = passes.map(([left, top, dx, dy]) => {
    const columns = Math.ceil((originalWidth - left) / dx);
    const count = Math.ceil((originalHeight - top) / dy);
    const stride = 1 + Math.ceil((columns * bits) / 8);
    const start = expected;
    if (columns > 0) expected += count * stride;
    return { left, top, dx, dy, columns, count, stride, start };
  });
  const raw = await decodePixels(data, expected);
  const pixelBytes = Math.ceil(bits / 8);
  const stride = 1 + Math.ceil((width * bits) / 8);
  const output = scaled ? Buffer.alloc(stride * height) : undefined;
  for (const { left, top, dx, dy, columns, count, stride: rowBytes, start } of rows) {
    if (!columns) continue;
    for (let y = 0; y < count; y++) {
      const row = start + y * rowBytes + 1;
      const filter = raw.readUInt8(row - 1);
      if (filter > 4) invalid("Invalid PNG row filter");
      if (!scaled && color !== 3) continue;
      if (filter) {
        for (let i = row; i < row + rowBytes - 1; i++) {
          const a = i >= row + pixelBytes ? raw[i - pixelBytes]! : 0;
          const b = y ? raw[i - rowBytes]! : 0;
          const c = y && i >= row + pixelBytes ? raw[i - rowBytes - pixelBytes]! : 0;
          const predictor =
            filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c);
          raw[i] = raw[i]! + predictor;
        }
      }
      if (color === 3 && entries < 2 ** bits) {
        for (let x = 0; x < columns; x++) {
          if (packedSample(raw, row, x, bits) >= entries) invalid("Invalid PNG palette index");
        }
      }
      if (!output) continue;
      // Nearest pixel centers preserve palette indices, transparency and 16-bit samples.
      const sourceY = top + y * dy;
      const outY = Math.floor(((sourceY + 0.5) * height) / originalHeight);
      if (Math.floor(((outY + 0.5) * originalHeight) / height) !== sourceY) continue;
      const dest = outY * stride + 1;
      for (let x = 0; x < width; x++) {
        const sourceX = Math.floor(((x + 0.5) * originalWidth) / width) - left;
        if (sourceX < 0 || sourceX % dx) continue;
        const column = sourceX / dx;
        if (bits < 8) {
          const i = dest + ((x * bits) >> 3);
          output[i] =
            output[i]! | (packedSample(raw, row, column, bits) << (8 - bits - ((x * bits) & 7)));
        } else {
          const source = row + column * pixelBytes;
          for (let k = 0; k < pixelBytes; k++) output[dest + x * pixelBytes + k] = raw[source + k]!;
        }
      }
    }
  }
  if (!output) return { png: input, ...dimensions };
  const header = Buffer.from(input.subarray(16, 29));
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[12] = 0;
  const png = Buffer.concat([
    signature,
    chunk("IHDR", header),
    ...colorChunks,
    chunk("IDAT", await compress(output)),
    input.subarray(-12),
  ]);
  return { png, ...dimensions };
}
