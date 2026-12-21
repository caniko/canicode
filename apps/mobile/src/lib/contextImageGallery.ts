import type { ComposerContextRecord, EnvironmentId } from "@t3tools/contracts";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import type { FilePreviewItem } from "../components/ui/FilePreviewModal.types";
import { normalizedComposerImageSource } from "./composerImageGallery";
import {
  composerAttachmentInlineUri,
  isFileBackedComposerAttachment,
  type DraftComposerAttachment,
} from "./composerImages";

export function contextFilePreviewSource(
  record: ComposerContextRecord,
  local: DraftComposerAttachment | undefined,
  environmentId?: EnvironmentId,
): FilePreviewItem | null {
  if ("payload" in record || (record.kind !== "image" && record.kind !== "file")) return null;
  if (local?.mimeType === "image/jxl") return normalizedComposerImageSource(local, environmentId);
  const previewKind = filePreviewKind(record, { richDocuments: false });
  const kind = record.kind === "image" ? "image" : previewKind;
  if (kind !== "image" && kind !== "pdf") return null;
  const { name, mimeType } = record;
  const attachmentId = local?.uploadedAttachmentId ?? record.attachmentId;
  const remoteEnvironmentId = local?.uploadEnvironmentId ?? environmentId;
  const uri = composerAttachmentInlineUri(local);
  const source =
    local && isFileBackedComposerAttachment(local)
      ? { attachment: local }
      : uri
        ? { uri }
        : remoteEnvironmentId
          ? {
              environmentId: remoteEnvironmentId,
              resource: { _tag: "attachment" as const, attachmentId, fileName: name, mimeType },
            }
          : null;
  return source === null
    ? null
    : { kind, name, ...source, actionsSource: { name, mimeType, ...source } };
}

export function contextImageGallery(
  records: readonly ComposerContextRecord[],
  attachments: readonly DraftComposerAttachment[],
  environmentId?: EnvironmentId,
): FilePreviewItem[] {
  return records.flatMap((record): FilePreviewItem[] => {
    if (!("attachmentId" in record)) return [];
    const local = attachments.find(
      (item) =>
        item.id === record.attachmentId || item.uploadedAttachmentId === record.attachmentId,
    );
    const source = contextFilePreviewSource(record, local, environmentId);
    return source?.kind === "image" ? [source] : [];
  });
}
