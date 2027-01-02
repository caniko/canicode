import * as Schema from "effect/Schema";
import { ChatImageAttachment, EnvironmentId, PastedTextAttachmentSource } from "@t3tools/contracts";

export const DraftComposerImageAttachmentSchema = Schema.Struct({
  id: Schema.String,
  previewUri: Schema.String,
  type: Schema.Literal("image"),
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  fileUri: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  dataUrl: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  contentDigest: Schema.optional(Schema.String),
  uploadedAttachmentId: Schema.optional(Schema.String),
  uploadEnvironmentId: Schema.optional(EnvironmentId),
  uploadedDescriptor: Schema.optional(ChatImageAttachment),
}).check(
  Schema.makeFilter(
    ({ fileUri, dataUrl, uploadedAttachmentId, uploadEnvironmentId }) =>
      fileUri !== undefined ||
      dataUrl !== undefined ||
      (uploadedAttachmentId !== undefined && uploadEnvironmentId !== undefined) ||
      "Image attachment has no file, inline bytes, or upload reference.",
  ),
);

export const DraftComposerFileAttachmentSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("file"),
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  fileUri: Schema.String,
  source: Schema.optional(PastedTextAttachmentSource),
  uploadedAttachmentId: Schema.optional(Schema.String),
  uploadEnvironmentId: Schema.optional(EnvironmentId),
}).check(
  Schema.makeFilter(
    ({ fileUri, uploadedAttachmentId, uploadEnvironmentId }) =>
      fileUri.length > 0 ||
      (uploadedAttachmentId !== undefined && uploadEnvironmentId !== undefined) ||
      "File attachment has no file or upload reference.",
  ),
);

export const DraftComposerAttachmentSchema = Schema.Union([
  DraftComposerImageAttachmentSchema,
  DraftComposerFileAttachmentSchema,
]);

export function stageComposerJxlFile(
  file: Pick<
    typeof DraftComposerFileAttachmentSchema.Type,
    "id" | "name" | "sizeBytes" | "fileUri"
  >,
): typeof DraftComposerImageAttachmentSchema.Type {
  const { id, name, sizeBytes, fileUri } = file;
  return { id, name, sizeBytes, fileUri, type: "image", mimeType: "image/jxl", previewUri: "" };
}
