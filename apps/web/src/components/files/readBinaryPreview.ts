import { readBoundedResponseBlob } from "../media/boundedResponseBlob";
import { BINARY_PREVIEW_MAX_BYTES } from "./binaryPreviewProtocol";
import { PreviewError } from "./previewFailure";

export async function readBinaryPreview(src: string, signal: AbortSignal) {
  const response = await fetch(src, { signal });
  if (!response.ok) throw new PreviewError({ code: "file-load-failed" });
  if (!response.body) throw new PreviewError({ code: "file-unavailable" });
  const blob = await readBoundedResponseBlob(
    response,
    BINARY_PREVIEW_MAX_BYTES,
    () => new PreviewError({ code: "file-too-large" }),
  );
  return blob.arrayBuffer();
}
