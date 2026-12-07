import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { decodeJxlToPng } from "~/lib/jxlDecoder";
import { readMediaBlob } from "../media/mediaContent";
import { BINARY_PREVIEW_MAX_BYTES } from "./binaryPreviewProtocol";

import { PreviewError, type PreviewFailure } from "./previewFailure";
import { previewFailureText } from "./previewFailureMessages";
import { readBinaryPreview } from "./readBinaryPreview";

export type ImagePreviewFormat = "heif" | "jxl" | "tiff";

export async function decodeImagePreview(
  src: string,
  format: ImagePreviewFormat,
  signal: AbortSignal,
) {
  let worker: Worker | undefined;
  const controller = new AbortController();
  try {
    return await new Promise<Blob>((resolve, reject) => {
      const fail = (message: string) => reject(new Error(message));
      const abort = () => fail(m(msg("Image decoding cancelled.")));
      signal.addEventListener("abort", abort, { signal: controller.signal });
      if (signal.aborted) return abort();
      const timer = setTimeout(() => fail(m(msg("This image took too long to decode."))), 30_000);
      controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      if (format === "jxl") {
        const decode = async () => {
          const bytes = await readMediaBlob(src, {
            maxBytes: BINARY_PREVIEW_MAX_BYTES,
            tooLarge: () => new PreviewError({ code: "file-too-large" }),
            signal: controller.signal,
          });
          const blob = await decodeJxlToPng(bytes, { signal: controller.signal });
          if (blob) resolve(blob);
          else fail(m(msg("Could not decode this image.")));
        };
        void decode().catch(reject);
        return;
      }
      const decoder = new Worker(new URL("./imageDecode.worker.ts", import.meta.url), {
        type: "module",
      });
      worker = decoder;
      decoder.addEventListener("error", () => fail(m(msg("Could not load the image decoder."))));
      decoder.addEventListener(
        "message",
        (event: MessageEvent<{ blob?: Blob; failure?: PreviewFailure }>) => {
          if (event.data.blob) resolve(event.data.blob);
          else if (event.data.failure) fail(previewFailureText(event.data.failure, m));
          else fail(m(msg("Could not decode this image.")));
        },
      );
      void readBinaryPreview(src, controller.signal)
        .then((bytes) => decoder.postMessage({ bytes, heif: format === "heif" }, [bytes]))
        .catch(reject);
    });
  } finally {
    controller.abort();
    worker?.terminate();
  }
}
