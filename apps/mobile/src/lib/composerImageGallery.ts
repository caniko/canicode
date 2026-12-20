import { imageMimeType } from "@t3tools/shared/image";
import type { EnvironmentId } from "@t3tools/contracts";
import type { FilePreviewItem } from "../components/ui/FilePreviewModal.types";
import { isFileBackedComposerAttachment, type DraftComposerAttachment } from "./composerImages";
import { remoteAttachmentImageSource } from "./filePreviewGallery";

export function normalizedComposerImageSource(
  attachment: DraftComposerAttachment | undefined,
  environmentId?: EnvironmentId,
) {
  const descriptor = attachment?.type === "image" ? attachment.uploadedDescriptor : undefined;
  return descriptor &&
    attachment?.mimeType === "image/jxl" &&
    environmentId !== undefined &&
    attachment.uploadEnvironmentId === environmentId
    ? remoteAttachmentImageSource(environmentId, descriptor.id, descriptor)
    : null;
}

export function remoteComposerImageSource(
  attachment: DraftComposerAttachment | undefined,
  environmentId?: EnvironmentId,
) {
  const normalized = normalizedComposerImageSource(attachment, environmentId);
  if (normalized !== null) return normalized;
  if (
    attachment?.type === "image" &&
    attachment.mimeType !== "image/jxl" &&
    attachment.uploadedAttachmentId !== undefined &&
    attachment.uploadEnvironmentId !== undefined &&
    (environmentId === undefined || attachment.uploadEnvironmentId === environmentId)
  ) {
    return remoteAttachmentImageSource(
      attachment.uploadEnvironmentId,
      attachment.uploadedAttachmentId,
      attachment,
    );
  }
  return null;
}
export function composerImageGallery(
  attachments: readonly DraftComposerAttachment[],
  environmentId?: EnvironmentId,
): FilePreviewItem[] {
  return attachments.flatMap((attachment): FilePreviewItem[] => {
    if (attachment.mimeType === "image/jxl") {
      const source = normalizedComposerImageSource(attachment, environmentId);
      return source === null ? [] : [source];
    }
    if (attachment.type !== "image" && imageMimeType(attachment) === null) return [];
    if (environmentId !== undefined && attachment.uploadedAttachmentId) {
      return [
        remoteAttachmentImageSource(environmentId, attachment.uploadedAttachmentId, attachment),
      ];
    }
    if (isFileBackedComposerAttachment(attachment)) {
      return [{ kind: "image", name: attachment.name, attachment }];
    }
    return attachment.type === "image"
      ? [{ kind: "image", name: attachment.name, uri: attachment.dataUrl ?? attachment.previewUri }]
      : [];
  });
}
