const MAX_JXL_WASM_PAGES = 8_192; // 512 MiB

export function boundWasmMemory(bytes: Uint8Array<ArrayBuffer>) {
  let offset = 8;
  const readU32 = () => {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 28 && byte > 0x0f)) break;
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("Invalid JPEG XL decoder module");
  };
  while (offset < bytes.length) {
    const id = bytes[offset++];
    const lengthOffset = offset;
    const length = readU32();
    const end = offset + length;
    if (end > bytes.length) break;
    if (id !== 5) {
      offset = end;
      continue;
    }
    // The pinned module defines one non-shared 32-bit memory with only a minimum.
    if (readU32() !== 1 || readU32() !== 0) break;
    const min = readU32();
    if (offset !== end || min > MAX_JXL_WASM_PAGES) break;

    const limits = [1, 1];
    for (let pages of [min, MAX_JXL_WASM_PAGES]) {
      while (pages >= 0x80) {
        limits.push((pages & 0x7f) | 0x80);
        pages >>>= 7;
      }
      limits.push(pages);
    }
    const bounded = new Uint8Array(lengthOffset + 1 + limits.length + bytes.length - end);
    bounded.set(bytes.subarray(0, lengthOffset));
    bounded[lengthOffset] = limits.length;
    bounded.set(limits, lengthOffset + 1);
    bounded.set(bytes.subarray(end), lengthOffset + 1 + limits.length);
    return bounded;
  }
  throw new Error("JPEG XL decoder memory cannot be bounded");
}
