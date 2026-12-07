import { useEffect, useRef, useState, type ComponentProps, type SyntheticEvent } from "react";
import { isHeicImageFile } from "../../lib/imageCompression";
import { isJxlImageFile } from "../../lib/jxlDecoder";
import type { ImagePreviewFormat } from "../files/decodeImagePreview";

type AttachmentImageProps = ComponentProps<"img"> & { name: string; mimeType?: string | undefined };

// Keep import expressions outside hooks until React Compiler supports them.
const loadImageDecoder = () => import("../files/decodeImagePreview");

export function AttachmentImage({ name, mimeType, ...props }: AttachmentImageProps) {
  const file = { name, type: mimeType ?? "" };
  const format = isJxlImageFile(file)
    ? "jxl"
    : isHeicImageFile(file)
      ? "heif"
      : /\.tiff?$/i.test(name) || /^image\/tiff$/i.test(file.type)
        ? "tiff"
        : undefined;
  return format ? <DecodedImage key={props.src} {...props} format={format} /> : <img {...props} />;
}

type DecodeAttempt = { readonly controller: AbortController; objectUrl?: string };

function DecodedImage({
  format,
  src,
  onLoad,
  onError,
  ...props
}: ComponentProps<"img"> & { format: ImagePreviewFormat }) {
  const [previewUrl, setPreviewUrl] = useState<string>();
  // One decode per mount; the parent keys this component by src.
  const decodeRef = useRef<DecodeAttempt | null>(null);

  // Let browsers with native support load the original without running a worker.
  const decode = (event: SyntheticEvent<HTMLImageElement>) => {
    if (decodeRef.current !== null || !src) return onError?.(event);
    const attempt: DecodeAttempt = { controller: new AbortController() };
    decodeRef.current = attempt;
    const { signal } = attempt.controller;
    void loadImageDecoder()
      .then(async ({ decodeImagePreview }) => {
        if (signal.aborted) return;
        const blob = await decodeImagePreview(src, format, signal);
        if (signal.aborted) return;
        attempt.objectUrl = URL.createObjectURL(blob);
        setPreviewUrl(attempt.objectUrl);
      })
      .catch(() => {
        if (!signal.aborted) onError?.(event);
      });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the async decode and its blob URL live as long as this component
  useEffect(
    () => () => {
      const attempt = decodeRef.current;
      if (attempt === null) return;
      attempt.controller.abort();
      if (attempt.objectUrl) URL.revokeObjectURL(attempt.objectUrl);
    },
    [],
  );

  return <img {...props} src={previewUrl ?? src} onLoad={onLoad} onError={decode} />;
}
