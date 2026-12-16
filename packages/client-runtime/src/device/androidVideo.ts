import type { AndroidVideoCodec } from "@t3tools/contracts/androidVideo";

// Probe common 8-bit profiles before requesting capture. The actual sequence header
// is checked separately: a successful probe is not a promise that decode will work.
export async function androidVideoOffer(): Promise<AndroidVideoCodec[]> {
  const supports = async (codec: string) => {
    try {
      const result = await VideoDecoder.isConfigSupported({
        codec,
        hardwareAcceleration: "prefer-hardware",
        optimizeForLatency: true,
      });
      return result.supported;
    } catch {
      return false;
    }
  };
  const [av1, hevc] = await Promise.all([supports("av01.0.08M.08"), supports("hvc1.1.6.L120.B0")]);
  const offer: AndroidVideoCodec[] = [];
  if (av1) offer.push("av1");
  if (hevc) offer.push("h265");
  offer.push("h264");
  return offer;
}

// AV1 §5.5: skip optional timing, operating points and coding tools to reach color_config.
function av1Sequence(bytes: Uint8Array, start: number, end: number) {
  let bit = start * 8;
  const read = (width = 1) => {
    if (bit + width > end * 8) throw new RangeError("Truncated AV1 sequence header");
    let value = 0;
    while (width-- > 0) {
      value = value * 2 + ((bytes[bit >> 3]! >> (7 - (bit & 7))) & 1);
      bit++;
    }
    return value;
  };
  const profile = read(3);
  read(); // still_picture
  const reduced = read();
  let level = 0;
  let tier = 0;
  if (reduced) level = read(5);
  else {
    let delayBits = 0;
    if (read()) {
      bit += 64;
      if (read()) {
        let zeros = 0;
        while (zeros < 32 && !read()) zeros++;
        if (zeros < 32) bit += zeros;
      }
      if (read()) {
        delayBits = read(5) + 1;
        bit += 42;
      }
    }
    const displayDelay = read();
    const points = read(5) + 1;
    for (let i = 0; i < points; i++) {
      bit += 12;
      const pointLevel = read(5);
      const pointTier = pointLevel > 7 ? read() : 0;
      if (i === 0) {
        level = pointLevel;
        tier = pointTier;
      }
      if (delayBits && read()) bit += 2 * delayBits + 1;
      if (displayDelay && read()) bit += 4;
    }
  }
  const widthBits = read(4) + 1;
  const heightBits = read(4) + 1;
  bit += widthBits + heightBits;
  if (!reduced && read()) bit += 7;
  bit += 3;
  if (!reduced) {
    bit += 4;
    const orderHint = read();
    if (orderHint) bit += 2;
    const screenTools = read() || read();
    if (screenTools && !read()) bit++;
    if (orderHint) bit += 3;
  }
  bit += 3;
  const depth = !read() ? "08" : profile === 2 && read() ? "12" : "10";
  return {
    codec: `av01.${profile}.${String(level).padStart(2, "0")}${tier ? "H" : "M"}.${depth}`,
    reduced,
  };
}

export function scanAv1Unit(bytes: Uint8Array) {
  let codec: string | undefined;
  let reduced = 0;
  let isKey = false;
  for (let cursor = 0; cursor < bytes.length;) {
    const header = bytes[cursor++]!;
    if (header & 0x81) throw new RangeError("Invalid AV1 OBU header");
    const type = (header >> 3) & 15;
    if (header & 4) cursor++;
    let end = bytes.length;
    if (header & 2) {
      let size = 0;
      for (let shift = 0; ; shift += 7) {
        if (cursor >= bytes.length || shift >= 56) throw new RangeError("Invalid AV1 OBU size");
        const octet = bytes[cursor++]!;
        size += (octet & 127) * 2 ** shift;
        if (!(octet & 128)) break;
      }
      end = cursor + size;
    }
    if (cursor > end || end > bytes.length) throw new RangeError("Truncated AV1 OBU");
    if (type === 1) ({ codec, reduced } = av1Sequence(bytes, cursor, end));
    if ((type === 3 || type === 6) && end > cursor) {
      // show_existing_frame=0, frame_type=KEY_FRAME, show_frame=1.
      isKey = !!reduced || (bytes[cursor]! & 0xf0) === 0x10;
      break;
    }
    cursor = end;
  }
  return { codec, isKey };
}

// HEVC SPS: the first byte after the NAL header precedes general_profile_tier_level.
// Compatibility bits are numbered MSB-first in the SPS but LSB-first in the codec string.
export function hevcCodecString(sps: Uint8Array) {
  let cursor = 3;
  const byte = () => {
    if (sps[cursor] === 3 && sps[cursor - 1] === 0 && sps[cursor - 2] === 0) cursor++;
    if (cursor >= sps.length) throw new RangeError("Truncated HEVC SPS");
    return sps[cursor++]!;
  };
  const profile = byte();
  const space = ["", "A", "B", "C"][profile >> 6];
  let compatibility = 0;
  for (let i = 0; i < 4; i++) {
    const flags = byte();
    for (let j = 0; j < 8; j++) compatibility |= ((flags >> (7 - j)) & 1) << (8 * i + j);
  }
  const constraints = [];
  for (let i = 0; i < 6; i++) constraints.push(byte());
  while (constraints.at(-1) === 0) constraints.pop();
  const suffix = constraints
    .map((value) => `.${value.toString(16).padStart(2, "0").toUpperCase()}`)
    .join("");
  return `hvc1.${space}${profile & 31}.${(compatibility >>> 0).toString(16)}.${profile & 32 ? "H" : "L"}${byte()}${suffix}`;
}
