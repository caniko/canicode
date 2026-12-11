const CONTAINER_SIGNATURE = [0, 0, 0, 12, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a];
const JXLC = 0x6a786c63;
const JXLP = 0x6a786c70;
const ASPECT_RATIOS = [
  [0, 1],
  [1, 1],
  [12, 10],
  [4, 3],
  [3, 2],
  [16, 9],
  [5, 4],
  [2, 1],
] as const;

export function jxlSignature(bytes: Uint8Array): "codestream" | "container" | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0x0a) return "codestream";
  if (CONTAINER_SIGNATURE.every((byte, index) => bytes[index] === byte)) return "container";
}

function codestreamPrefix(bytes: Uint8Array): Uint8Array | undefined {
  const signature = jxlSignature(bytes);
  if (signature === "codestream") return bytes;
  if (signature !== "container") return;

  // Two signature bytes and at most 68 SizeHeader bits, possibly split across boxes.
  const prefix = new Uint8Array(11);
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let length = 0;
  let offset = CONTAINER_SIGNATURE.length;
  let complete = false;
  let part = 0;
  for (let count = 0; offset < bytes.length; count++) {
    if (count === 256 || bytes.length - offset < 8) return;
    let size = header.getUint32(offset);
    const type = header.getUint32(offset + 4);
    let payload = offset + 8;
    if (size === 1) {
      if (bytes.length - offset < 16) return;
      const extendedSize = header.getBigUint64(payload);
      if (extendedSize > BigInt(bytes.length - offset)) return;
      size = Number(extendedSize);
      payload += 8;
    } else if (size === 0) {
      size = bytes.length - offset;
    }
    const end = offset + size;
    if (end < payload || end > bytes.length) return;
    offset = end;

    if (type !== JXLC && type !== JXLP) continue;
    if (complete) return;
    if (type === JXLC) {
      if (part !== 0) return;
      complete = true;
    } else {
      if (end - payload < 4) return;
      const index = header.getUint32(payload);
      if ((index & 0x7fffffff) !== part++) return;
      complete = index >>> 31 === 1;
      payload += 4;
    }
    const take = Math.min(end - payload, prefix.length - length);
    prefix.set(bytes.subarray(payload, payload + take), length);
    length += take;
  }
  return complete ? prefix.subarray(0, length) : undefined;
}

export function readJxlDimensions(input: Uint8Array) {
  const bytes = codestreamPrefix(input);
  if (bytes?.[0] !== 0xff || bytes[1] !== 0x0a) return;
  let bit = 16;
  const read = (count: number) => {
    if (bit + count > bytes.length * 8) throw new RangeError("Truncated JPEG XL size header");
    let value = 0;
    for (let i = 0; i < count; i++, bit++) {
      value |= ((bytes[bit >>> 3]! >>> (bit & 7)) & 1) << i;
    }
    return value;
  };
  try {
    const small = read(1) === 1;
    const dimension = () => (small ? 8 * (1 + read(5)) : 1 + read([9, 13, 18, 30][read(2)]!));
    const height = dimension();
    const ratio = read(3);
    const [numerator, denominator] = ASPECT_RATIOS[ratio]!;
    const width = ratio === 0 ? dimension() : Math.floor((height * numerator) / denominator);
    if (width > 0) return { width, height };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
}
