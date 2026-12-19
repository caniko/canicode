import type {
  ComposerImageAttachment,
  PersistedComposerImageAttachment,
} from "../../composerDraftStore";
import { readFileAsDataUrl } from "../../lib/imageCompression";

export async function serializeComposerImages(
  images: ReadonlyArray<ComposerImageAttachment>,
  persistedAttachments: ReadonlyArray<PersistedComposerImageAttachment>,
): Promise<PersistedComposerImageAttachment[]> {
  const existingPersistedById = new Map(
    persistedAttachments.map((attachment) => [attachment.id, attachment]),
  );
  const staged = await Promise.all(
    images.map(async (image) => {
      try {
        const existingDataUrl = existingPersistedById.get(image.id)?.dataUrl;
        const dataUrl =
          existingDataUrl !== undefined
            ? existingDataUrl
            : image.file !== null
              ? await readFileAsDataUrl(image.file)
              : "";
        if (
          dataUrl.length === 0 &&
          (image.uploadedAttachmentId === undefined || image.uploadEnvironmentId === undefined)
        ) {
          return undefined;
        }
        return {
          id: image.id,
          name: image.name,
          mimeType: image.mimeType,
          sizeBytes: image.sizeBytes,
          dataUrl,
          ...(image.source ? { source: image.source } : {}),
          ...(image.uploadedAttachmentId !== undefined && image.uploadEnvironmentId !== undefined
            ? {
                attachmentId: image.uploadedAttachmentId,
                environmentId: image.uploadEnvironmentId,
              }
            : {}),
        };
      } catch {
        return existingPersistedById.get(image.id);
      }
    }),
  );
  return staged.filter((attachment) => attachment !== undefined);
}
