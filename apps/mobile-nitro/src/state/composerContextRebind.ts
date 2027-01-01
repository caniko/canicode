import type {
  ComposerContextRecord,
  OrchestrationMessageContext,
  SyncedComposerDraftAttachment,
} from "@t3tools/contracts";

interface BoundAttachmentMetadata {
  readonly attachmentId: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

function applyAttachmentBinding(
  records: ReadonlyArray<ComposerContextRecord>,
  byId: ReadonlyMap<string, BoundAttachmentMetadata>,
): ReadonlyArray<ComposerContextRecord> {
  if (records.length === 0 || byId.size === 0) return records;
  let changed = false;
  const rebound = records.map((record) => {
    if ((record.kind !== "image" && record.kind !== "file") || !("attachmentId" in record)) {
      return record;
    }
    const target = byId.get(record.attachmentId);
    if (target === undefined) return record;
    if (
      record.attachmentId === target.attachmentId &&
      record.name === target.name &&
      record.mimeType === target.mimeType &&
      record.sizeBytes === target.sizeBytes
    ) {
      return record;
    }
    changed = true;
    return {
      ...record,
      attachmentId: target.attachmentId,
      name: target.name,
      mimeType: target.mimeType,
      sizeBytes: target.sizeBytes,
    };
  });
  return changed ? rebound : records;
}

/**
 * Rebinds synced image/file context records from composer-local ids to the payload's uploaded
 * attachment ids (and normalized JXL descriptors, if present).
 */
export function rebindSyncedComposerContextRecords(
  records: ReadonlyArray<ComposerContextRecord> | undefined,
  attachments: ReadonlyArray<SyncedComposerDraftAttachment>,
): ReadonlyArray<ComposerContextRecord> {
  if (records === undefined || records.length === 0) return [];
  if (attachments.length === 0) return records;
  const byId = new Map<string, BoundAttachmentMetadata>();
  for (const attachment of attachments) {
    const bound: BoundAttachmentMetadata = {
      attachmentId: attachment.uploadedDescriptor?.id ?? attachment.attachmentId,
      name: attachment.uploadedDescriptor?.name ?? attachment.name,
      mimeType: attachment.uploadedDescriptor?.mimeType ?? attachment.mimeType,
      sizeBytes: attachment.uploadedDescriptor?.sizeBytes ?? attachment.sizeBytes,
    };
    byId.set(attachment.id, bound);
    if (attachment.attachmentId !== attachment.id) {
      byId.set(attachment.attachmentId, bound);
    }
  }
  return applyAttachmentBinding(records, byId);
}

/**
 * Rebinds image/file context records to the uploaded attachment references sent with a turn.
 * Matches composer-local ids, synced uploaded ids, and normalized descriptor ids so re-uploads
 * or JXL normalizations cannot leave inline chips pointing at stale attachment ids.
 */
export function rebindComposerContextAttachments(
  context: OrchestrationMessageContext | undefined,
  draftAttachments: ReadonlyArray<{
    readonly id: string;
    readonly uploadedAttachmentId?: string;
    readonly normalizedUpload?: { readonly descriptor: { readonly id: string } };
  }>,
  uploadedReferences: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
  }>,
): OrchestrationMessageContext | undefined {
  if (context === undefined || draftAttachments.length === 0 || uploadedReferences.length === 0) {
    return context;
  }
  const byId = new Map<string, BoundAttachmentMetadata>();
  for (let index = 0; index < draftAttachments.length; index += 1) {
    const draft = draftAttachments[index]!;
    const uploaded = uploadedReferences[index];
    if (uploaded === undefined) continue;
    const bound: BoundAttachmentMetadata = {
      attachmentId: uploaded.id,
      name: uploaded.name,
      mimeType: uploaded.mimeType,
      sizeBytes: uploaded.sizeBytes,
    };
    byId.set(draft.id, bound);
    if (draft.uploadedAttachmentId !== undefined) {
      byId.set(draft.uploadedAttachmentId, bound);
    }
    if (draft.normalizedUpload !== undefined) {
      byId.set(draft.normalizedUpload.descriptor.id, bound);
    }
  }
  const records = applyAttachmentBinding(context.records, byId);
  return records === context.records ? context : { ...context, records };
}
