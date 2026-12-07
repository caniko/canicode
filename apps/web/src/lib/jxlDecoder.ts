import { GENERIC_MIME_TYPES } from "@t3tools/shared/image";

import { MAX_JXL_EDGE } from "./jxlDecodeLimits";

export const MAX_JXL_NATIVE_DECODE_PIXELS = 64_000_000;
const MAX_JXL_BOXES = 256;
// Two signature bytes plus up to 68 SizeHeader bits.
const JXL_SIZE_PREFIX_BYTES = 11;
const JXL_CONTAINER_SIGNATURE = [0, 0, 0, 12, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a];
const JXLC = 0x6a786c63;
const JXLP = 0x6a786c70;
const JXL_ASPECT_RATIOS = [
  [1, 1],
  [1, 1],
  [12, 10],
  [4, 3],
  [3, 2],
  [16, 9],
  [5, 4],
  [2, 1],
] as const;

export function isJxlImageFile(file: Pick<File, "name" | "type">): boolean {
  const type = file.type.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return (
    type === "image/jxl" ||
    ((type === "" || GENERIC_MIME_TYPES.has(type)) && /\.jxl$/i.test(file.name))
  );
}

function isJxlCodestream(bytes: Uint8Array): boolean {
  return bytes[0] === 0xff && bytes[1] === 0x0a;
}

function isJxlContainer(bytes: Uint8Array): boolean {
  return JXL_CONTAINER_SIGNATURE.every((byte, i) => bytes[i] === byte);
}

export async function hasJxlSignature(blob: Blob): Promise<boolean> {
  const bytes = new Uint8Array(await blob.slice(0, JXL_CONTAINER_SIGNATURE.length).arrayBuffer());
  return isJxlCodestream(bytes) || isJxlContainer(bytes);
}

async function readCodestreamPrefix(file: Blob): Promise<Uint8Array | null> {
  const signature = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (isJxlCodestream(signature)) {
    return signature.subarray(0, JXL_SIZE_PREFIX_BYTES);
  }
  if (!isJxlContainer(signature)) return null;

  const prefix = new Uint8Array(JXL_SIZE_PREFIX_BYTES);
  let length = 0;
  let offset = signature.length;
  let complete = false;
  let part = 0;
  for (let count = 0; offset < file.size; count++) {
    if (count === MAX_JXL_BOXES || file.size - offset < 8) return null;
    const header = new DataView(await file.slice(offset, offset + 16).arrayBuffer());
    let size = header.getUint32(0);
    const type = header.getUint32(4);
    let payload = offset + 8;
    if (size === 1) {
      if (header.byteLength < 16) return null;
      const extendedSize = header.getBigUint64(8);
      if (extendedSize > BigInt(file.size - offset)) return null;
      size = Number(extendedSize);
      payload += 8;
    } else if (size === 0) {
      size = file.size - offset;
    }
    const end = offset + size;
    if (end < payload || end > file.size) return null;
    offset = end;

    if (type !== JXLC && type !== JXLP) continue;
    if (complete) return null;
    if (type === JXLC) {
      if (part !== 0) return null;
      complete = true;
    } else {
      if (end - payload < 4) return null;
      const index = new DataView(await file.slice(payload, payload + 4).arrayBuffer()).getUint32(0);
      if ((index & 0x7fffffff) !== part++) return null;
      complete = index >>> 31 === 1;
      payload += 4;
    }
    const take = Math.min(end - payload, prefix.length - length);
    if (take > 0) {
      prefix.set(new Uint8Array(await file.slice(payload, payload + take).arrayBuffer()), length);
      length += take;
    }
  }
  return complete ? prefix.subarray(0, length) : null;
}

type JxlSizeResult =
  | { ok: true; width: number; height: number }
  | { ok: false; reason: "unreadable" | "too-large" };

export async function readJxlSize(file: Blob): Promise<JxlSizeResult> {
  const bytes = await readCodestreamPrefix(file);
  if (bytes?.[0] !== 0xff || bytes[1] !== 0x0a) return { ok: false, reason: "unreadable" };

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
    const [numerator, denominator] = JXL_ASPECT_RATIOS[ratio]!;
    const width = ratio === 0 ? dimension() : Math.floor((height * numerator) / denominator);
    if (width <= 0 || height <= 0) return { ok: false, reason: "unreadable" };
    if (
      width > MAX_JXL_EDGE ||
      height > MAX_JXL_EDGE ||
      width * height > MAX_JXL_NATIVE_DECODE_PIXELS
    ) {
      return { ok: false, reason: "too-large" };
    }
    return { ok: true, width, height };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { ok: false, reason: "unreadable" };
  }
}

// Each worker can allocate up to 512 MiB of WASM memory.
let jxlWorkerBusy = false;
const jxlWorkerWaiters = new Set<() => void>();

function waitForJxlWorker(signal?: AbortSignal): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const admit = () => {
    jxlWorkerWaiters.delete(admit);
    signal?.removeEventListener("abort", abort);
    resolve(true);
  };
  const abort = () => {
    jxlWorkerWaiters.delete(admit);
    resolve(false);
  };
  jxlWorkerWaiters.add(admit);
  signal?.addEventListener("abort", abort, { once: true });
  return promise;
}

function releaseJxlWorker() {
  const next = jxlWorkerWaiters.values().next().value;
  if (next) next();
  else jxlWorkerBusy = false;
}

// ArrayBuffer inputs are transferred to the worker; Blob inputs remain reusable.
export async function decodeJxlToPng(
  file: Blob | ArrayBuffer,
  { signal }: { signal?: AbortSignal } = {},
): Promise<Blob | null> {
  if (signal?.aborted) return null;
  if (jxlWorkerBusy && !(await waitForJxlWorker(signal))) return null;
  jxlWorkerBusy = true;
  const { promise, resolve } = Promise.withResolvers<ArrayBuffer | null>();
  let reader: FileReader | undefined;
  let worker: Worker | undefined;
  let timeout: number | undefined;
  const abort = () => {
    reader?.abort();
    resolve(null);
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (signal?.aborted) return null;
    let bytes: ArrayBuffer | null;
    if (file instanceof ArrayBuffer) {
      bytes = file;
    } else if (signal) {
      const read = Promise.withResolvers<ArrayBuffer | null>();
      const fileReader = new FileReader();
      reader = fileReader;
      fileReader.onload = () => read.resolve(fileReader.result as ArrayBuffer);
      fileReader.onerror = fileReader.onabort = () => read.resolve(null);
      fileReader.readAsArrayBuffer(file);
      bytes = await read.promise;
    } else {
      bytes = await file.arrayBuffer();
    }
    if (!bytes || signal?.aborted) return null;
    reader = undefined;
    const decoder = new Worker(new URL("./jxlDecode.worker.ts", import.meta.url), {
      type: "module",
    });
    worker = decoder;
    timeout = window.setTimeout(() => resolve(null), 30_000);
    decoder.onmessage = ({ data }: MessageEvent<ArrayBuffer | null>) => resolve(data);
    decoder.onerror = decoder.onmessageerror = () => resolve(null);
    decoder.postMessage(bytes, [bytes]);
    const png = await promise;
    return png && !signal?.aborted ? new Blob([png], { type: "image/png" }) : null;
  } catch {
    return null;
  } finally {
    signal?.removeEventListener("abort", abort);
    clearTimeout(timeout);
    worker?.terminate();
    releaseJxlWorker();
  }
}
