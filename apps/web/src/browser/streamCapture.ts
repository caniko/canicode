import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts";
import { getClientSettings } from "~/hooks/useSettings";
import { createMediaRecorder } from "./browserRecording";
import { createRecordingCompositor } from "./recordingCompositor";
import type { ServerBrowserHandle } from "./ServerBrowserSurface";

export function supportsStreamRecording() {
  return (
    typeof MediaRecorder !== "undefined" &&
    typeof HTMLCanvasElement.prototype.captureStream === "function"
  );
}

export async function downloadCapture(file: File) {
  const { canicodeDesktop } = globalThis as typeof globalThis & {
    canicodeDesktop?: { savePreviewCapture?: (bytes: Uint8Array) => Promise<void> };
  };
  if (canicodeDesktop?.savePreviewCapture) {
    await canicodeDesktop.savePreviewCapture(new Uint8Array(await file.arrayBuffer()));
    return;
  }
  const link = document.createElement("a");
  link.download = file.name;
  link.href = URL.createObjectURL(file);
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
}

export async function captureStreamScreenshot(canvas: HTMLCanvasElement) {
  const { promise, resolve } = Promise.withResolvers<Blob | null>();
  canvas.toBlob(resolve, "image/png");
  const blob = await promise;
  if (!blob?.size) throw new Error("Empty screenshot");
  return new File([blob], `preview-${Date.now()}.png`, { type: blob.type });
}

export async function recordStream(
  canvas: HTMLCanvasElement,
  subscribeInput: ServerBrowserHandle["subscribeInput"],
  signal: AbortSignal,
) {
  const settings = getClientSettings();
  const compositor = await createRecordingCompositor(
    canvas,
    {
      frameRate: settings.browserRecordingFrameRate,
      showKeyPresses: settings.browserRecordingShowKeyPresses,
      showMousePresses: settings.browserRecordingShowMousePresses,
    },
    (listener) => subscribeInput(listener, settings.browserRecordingShowKeyPresses),
  );
  try {
    if (signal.aborted) return null;
    const recorder = createMediaRecorder(compositor.stream);
    const chunks: Blob[] = [];
    let size = 0;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const stop = () => {
      if (recorder.state === "recording") recorder.stop();
    };
    recorder.ondataavailable = ({ data }) => {
      size += data.size;
      if (data.size) chunks.push(data);
      // stop() flushes another chunk and the container index. Keep the complete file for download.
      const reserve = Math.max(1024 * 1024, data.size * 2, recorder.videoBitsPerSecond / 8);
      if (size >= PROVIDER_SEND_TURN_MAX_FILE_BYTES - reserve) stop();
    };
    recorder.onstop = () => resolve();
    recorder.onerror = () => reject(new Error("Recording interrupted"));
    signal.addEventListener("abort", stop, { once: true });
    recorder.start(500);
    await promise;
    if (!chunks.length) throw new Error("No recorded frames");
    const type = (recorder.mimeType || chunks[0]!.type).split(";")[0]!;
    const extension = type === "video/mp4" ? "mp4" : "webm";
    return new File(chunks, `preview-${Date.now()}.${extension}`, { type });
  } finally {
    compositor.dispose();
  }
}
