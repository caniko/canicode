import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import {
  decodeJxlToPng,
  hasJxlSignature,
  MAX_JXL_NATIVE_DECODE_PIXELS,
  readJxlSize,
} from "~/lib/jxlDecoder";
import { readBoundedResponseBlob } from "./boundedResponseBlob";

type MediaReadLimit = {
  maxBytes: number;
  tooLarge: () => Error;
  signal?: AbortSignal;
};

export type AttachPreviewFile = (readFile: () => Promise<File>) => Promise<void>;

/** Resolves web references without inheriting the desktop renderer's custom app scheme. */
export function resolveProtocolRelativeMediaUrl(src: string): string {
  if (!src.startsWith("//")) return src;
  const protocol =
    typeof window !== "undefined" && window.location.protocol === "http:" ? "http:" : "https:";
  return `${protocol}${src}`;
}

function hexValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  const lower = code | 32;
  return lower >= 97 && lower <= 102 ? lower - 87 : -1;
}

function decodePercentBytes(payload: string, limit?: MediaReadLimit) {
  const maxBytes = limit?.maxBytes ?? Infinity;
  const scan = (output?: Uint8Array) => {
    let size = 0;
    for (let i = 0; i < payload.length;) {
      let code = payload.codePointAt(i)!;
      if (code === 37 && i + 2 < payload.length) {
        const high = hexValue(payload.charCodeAt(i + 1));
        const low = hexValue(payload.charCodeAt(i + 2));
        // Valid escapes are raw bytes, not UTF-8. Invalid escapes stay literal.
        if (high >= 0 && low >= 0) {
          if (output) output[size] = (high << 4) | low;
          size++;
          if (size > maxBytes) break;
          i += 3;
          continue;
        }
      }
      i += code < 0x10000 ? 1 : 2;
      // Match TextEncoder for lone UTF-16 surrogates.
      if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
      const width = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
      if (output) {
        if (width === 1) {
          output[size] = code;
        } else {
          const prefix = width === 2 ? 0xc0 : width === 3 ? 0xe0 : 0xf0;
          output[size] = prefix | (code >> (6 * (width - 1)));
          for (let byte = 1; byte < width; byte++) {
            output[size + byte] = 0x80 | ((code >> (6 * (width - 1 - byte))) & 0x3f);
          }
        }
      }
      size += width;
      if (size > maxBytes) break;
    }
    return size;
  };
  const size = scan();
  if (limit && size > maxBytes) throw limit.tooLarge();
  const output = new Uint8Array(size);
  scan(output);
  return output;
}

function decodeInlineMedia<A>(decode: () => A): A {
  try {
    return decode();
  } catch (cause) {
    throw new Error(m(msg("This inline media could not be decoded.")), { cause });
  }
}

/** Decodes inline media locally; desktop connect-src omits `data:`, so fetch() cannot read it. */
function readDataUrlBlob(src: string, limit?: MediaReadLimit): Blob {
  // A fragment is never part of the payload; a literal `#` in data must be escaped as `%23`.
  const url = src.split("#", 1)[0] ?? src;
  const comma = url.indexOf(",");
  const header = url.slice("data:".length, comma);
  const mimeType = (header.split(";", 1)[0] ?? "").trim();
  const payload = url.slice(comma + 1);
  if (comma < 0) {
    throw new Error(m(msg("This inline media could not be decoded.")), {
      cause: new Error(m(msg("Missing data URL payload."))),
    });
  }
  let bytes: Uint8Array<ArrayBuffer>;
  if (/;\s*base64\s*$/i.test(header)) {
    const base64 = decodeInlineMedia(() => decodeURIComponent(payload));
    if (limit) {
      const unpadded = base64.replace(/[ \t\n\f\r]/g, "").replace(/={1,2}$/, "");
      if (Math.floor((unpadded.length * 3) / 4) > limit.maxBytes) throw limit.tooLarge();
    }
    bytes = decodeInlineMedia(() => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)));
  } else {
    bytes = decodePercentBytes(payload, limit);
  }
  return new Blob([bytes], { type: mimeType || "text/plain" });
}

async function fetchMediaBlob(src: string, limit?: MediaReadLimit): Promise<Blob> {
  const response = await fetch(src, limit ? { signal: limit.signal ?? null } : undefined).catch(
    () => null,
  );
  limit?.signal?.throwIfAborted();
  const rendererReturnedPage =
    limit && response?.ok && response.headers.get("content-type")?.split(";", 1)[0] === "text/html";
  if (response?.ok && !rendererReturnedPage) {
    return limit
      ? readBoundedResponseBlob(response, limit.maxBytes, limit.tooLarge)
      : response.blob();
  }
  void response?.body?.cancel().catch(() => undefined);
  // An <img> can show media that fetch() may not read (CORS, CSP, cookies); desktop reads it natively.
  const desktop = typeof window === "undefined" ? undefined : window.desktopBridge;
  const native =
    desktop && /^https?:/i.test(src) ? await desktop.readMedia(src).catch(() => null) : null;
  limit?.signal?.throwIfAborted();
  if (native && native.status >= 200 && native.status < 300) {
    if (limit && native.data.byteLength > limit.maxBytes) throw limit.tooLarge();
    const { data } = native;
    const bytes =
      data.buffer instanceof ArrayBuffer
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
    return new Blob([bytes], { type: native.mimeType });
  }
  if (rendererReturnedPage) throw mediaPageError();
  const status = native?.status ?? response?.status;
  if (status !== undefined)
    throw new Error(m(msg`The file could not be fetched (HTTP ${{ status }}).`));
  throw new Error(
    desktop
      ? m(msg("The file could not be fetched. Check the connection and try again."))
      : m(
          msg(
            "The file could not be fetched. The host may block browser access (CORS), or the connection may be unavailable.",
          ),
        ),
  );
}

export async function readMediaBlob(src: string, limit?: MediaReadLimit): Promise<Blob> {
  if (/^data:/i.test(src)) return readDataUrlBlob(src, limit);
  const blob = await fetchMediaBlob(src, limit);
  if (blob.type.split(";", 1)[0] === "text/html") throw mediaPageError();
  return blob;
}

function mediaPageError() {
  return new Error(
    m(msg("This link returned a web page instead of media. Open the original URL.")),
  );
}

export async function downloadMedia(src: string, name: string): Promise<void> {
  const url = URL.createObjectURL(await readMediaBlob(src));
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

const MAX_CLIPBOARD_SOURCE_BYTES = 50 * 1024 * 1024;

export async function readMediaPng(src: string): Promise<Blob> {
  const blob = await readMediaBlob(src, {
    maxBytes: MAX_CLIPBOARD_SOURCE_BYTES,
    tooLarge: copyDimensionsError,
  });
  const mimeType = blob.type.split(";", 1)[0]?.trim() ?? "";
  const isJxl = mimeType === "image/jxl" || (await hasJxlSignature(blob));
  if (isJxl) {
    const size = await readJxlSize(blob);
    if (!size.ok) throw size.reason === "too-large" ? copyDimensionsError() : copyDecodeError();
  } else if (mimeType === "image/png") {
    return blob;
  }

  const url = URL.createObjectURL(blob);
  const image = new Image();
  image.src = url;
  try {
    try {
      await image.decode();
    } catch (cause) {
      if (isJxl) {
        const png = await decodeJxlToPng(blob);
        if (png) return png;
      }
      throw copyDecodeError(cause);
    }
    const { naturalWidth: width, naturalHeight: height } = image;
    if (width <= 0 || height <= 0 || width * height > MAX_JXL_NATIVE_DECODE_PIXELS) {
      throw copyDimensionsError();
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error(m(msg("Image copying is unavailable in this browser.")));
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (png) =>
          png
            ? resolve(png)
            : reject(new Error(m(msg("The image could not be converted to PNG.")))),
        "image/png",
      );
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

function copyDimensionsError(): Error {
  return new Error(
    m(msg("This image is too large or has no usable dimensions. Try saving it instead.")),
  );
}

function copyDecodeError(cause?: unknown): Error {
  return new Error(
    m(msg("The browser could not decode this image for copying. Try saving it instead.")),
    { cause },
  );
}
