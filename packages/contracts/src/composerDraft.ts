import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  ChatImageAttachment,
  PastedTextAttachmentSource,
  SnapShotSource,
} from "./chatAttachment.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import { ScopedThreadRef, ThreadEnvMode } from "./environment.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const MAX_SYNCED_COMPOSER_DRAFTS = 500;
export const MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES = 256 * 1024;
export const COMPOSER_DRAFT_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const COMPOSER_DRAFT_SYNC_BATCH_LIMIT = 100;

export const SyncedComposerDraftKey = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(256),
).pipe(Schema.brand("SyncedComposerDraftKey"));
export type SyncedComposerDraftKey = typeof SyncedComposerDraftKey.Type;

export function existingThreadDraftKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): SyncedComposerDraftKey {
  return SyncedComposerDraftKey.make(`thread:${environmentId}:${threadId}`);
}

export function newThreadDraftKey(draftId: string): SyncedComposerDraftKey {
  return SyncedComposerDraftKey.make(`new:${draftId}`);
}

export const SyncedComposerDraftAttachmentSource = Schema.Union([
  SnapShotSource,
  PastedTextAttachmentSource,
]);
export type SyncedComposerDraftAttachmentSource = typeof SyncedComposerDraftAttachmentSource.Type;

export const SyncedComposerDraftAttachment = Schema.Struct({
  id: TrimmedNonEmptyString,
  type: Schema.Literals(["image", "file"]),
  name: TrimmedNonEmptyString,
  mimeType: TrimmedNonEmptyString,
  sizeBytes: NonNegativeInt,
  attachmentId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  source: Schema.optional(SyncedComposerDraftAttachmentSource),
  uploadedDescriptor: Schema.optional(ChatImageAttachment),
});
export type SyncedComposerDraftAttachment = typeof SyncedComposerDraftAttachment.Type;

export const SyncedExistingThreadDraftTarget = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type SyncedExistingThreadDraftTarget = typeof SyncedExistingThreadDraftTarget.Type;

export const SyncedNewThreadDraftTarget = Schema.Struct({
  draftId: TrimmedNonEmptyString,
  threadId: ThreadId,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  logicalProjectKey: Schema.optionalKey(Schema.String),
  repositoryKey: Schema.optionalKey(Schema.String),
  createdAt: IsoDateTime,
  environmentSelection: Schema.optionalKey(Schema.Literals(["auto", "manual"])),
  loadBalancedEnvironmentId: Schema.optionalKey(Schema.NullOr(EnvironmentId)),
  envMode: ThreadEnvMode,
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.Boolean,
  workspaceExplicit: Schema.optionalKey(Schema.Boolean),
  checkoutPullRequest: Schema.optionalKey(
    Schema.Struct({
      url: Schema.String,
      branch: Schema.String,
    }),
  ),
  pullRequestReference: Schema.optionalKey(Schema.String),
  worktreeRepositories: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type SyncedNewThreadDraftTarget = typeof SyncedNewThreadDraftTarget.Type;

export const SyncedComposerDraftKind = Schema.Literals(["thread", "new"]);
export type SyncedComposerDraftKind = typeof SyncedComposerDraftKind.Type;

export const SyncedComposerDraftPayload = Schema.Struct({
  kind: SyncedComposerDraftKind,
  threadTarget: Schema.optionalKey(SyncedExistingThreadDraftTarget),
  newTarget: Schema.optionalKey(SyncedNewThreadDraftTarget),
  prompt: Schema.String,
  attachments: Schema.Array(SyncedComposerDraftAttachment),
  context: Schema.optionalKey(OrchestrationMessageContext),
  modelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  modelSelectionExplicit: Schema.optionalKey(Schema.Boolean),
  runtimeMode: Schema.optionalKey(Schema.NullOr(RuntimeMode)),
  interactionMode: Schema.optionalKey(Schema.NullOr(ProviderInteractionMode)),
  freshContext: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter((payload) =>
    payload.kind === "thread"
      ? (payload.threadTarget !== undefined && payload.newTarget === undefined) ||
        "Existing-thread draft payload must provide threadTarget and omit newTarget."
      : (payload.newTarget !== undefined && payload.threadTarget === undefined) ||
        "New-thread draft payload must provide newTarget and omit threadTarget.",
  ),
);
export type SyncedComposerDraftPayload = typeof SyncedComposerDraftPayload.Type;

export const SyncedComposerDraftDeleteReason = Schema.Literals(["executed", "deleted"]);
export type SyncedComposerDraftDeleteReason = typeof SyncedComposerDraftDeleteReason.Type;

export const SyncedComposerDraftRecord = Schema.Struct({
  draftKey: SyncedComposerDraftKey,
  kind: SyncedComposerDraftKind,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  updatedAtMs: NonNegativeInt,
  originClientId: TrimmedNonEmptyString,
  deletedAtMs: Schema.NullOr(NonNegativeInt),
  deletedReason: Schema.NullOr(SyncedComposerDraftDeleteReason),
  promotedTo: Schema.optionalKey(Schema.NullOr(ScopedThreadRef)),
  payload: Schema.NullOr(SyncedComposerDraftPayload),
}).check(
  Schema.makeFilter((record) => {
    if (record.deletedAtMs === null) {
      if (record.deletedReason !== null || record.payload === null) {
        return "Active draft record must have payload and null deletedReason.";
      }
      if (record.payload.kind !== record.kind) {
        return "Active draft record kind must match payload kind.";
      }
      return true;
    }
    if (record.deletedReason === null || record.payload !== null) {
      return "Tombstone draft record must have deletedReason and null payload.";
    }
    return true;
  }),
);
export type SyncedComposerDraftRecord = typeof SyncedComposerDraftRecord.Type;

export const ConsumedComposerDraft = Schema.Struct({
  draftKey: SyncedComposerDraftKey,
  maxUpdatedAtMs: NonNegativeInt,
});
export type ConsumedComposerDraft = typeof ConsumedComposerDraft.Type;

export const ComposerDraftsStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    records: Schema.Array(SyncedComposerDraftRecord),
  }),
  Schema.Struct({
    type: Schema.Literal("delta"),
    records: Schema.Array(SyncedComposerDraftRecord),
  }),
]);
export type ComposerDraftsStreamEvent = typeof ComposerDraftsStreamEvent.Type;

export const ComposerDraftsSyncInput = Schema.Struct({
  records: Schema.Array(SyncedComposerDraftRecord).check(
    Schema.isMaxLength(COMPOSER_DRAFT_SYNC_BATCH_LIMIT),
  ),
});
export type ComposerDraftsSyncInput = typeof ComposerDraftsSyncInput.Type;

export const ComposerDraftsSyncResult = Schema.Struct({
  appliedKeys: Schema.Array(SyncedComposerDraftKey),
  records: Schema.Array(SyncedComposerDraftRecord),
});
export type ComposerDraftsSyncResult = typeof ComposerDraftsSyncResult.Type;

export const ComposerDraftSyncOperation = Schema.Literals([
  "list",
  "sync",
  "mark-executed",
  "decode",
  "payload-too-large",
]);
export type ComposerDraftSyncOperation = typeof ComposerDraftSyncOperation.Type;

export class ComposerDraftSyncError extends Schema.TaggedError<ComposerDraftSyncError>()(
  "ComposerDraftSyncError",
  {
    operation: ComposerDraftSyncOperation,
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail === undefined
      ? `Composer draft ${this.operation} failed.`
      : `Composer draft ${this.operation} failed: ${this.detail}`;
  }
}

export function effectiveDraftTimestampMs(
  record: Pick<SyncedComposerDraftRecord, "updatedAtMs" | "deletedAtMs">,
): number {
  return Math.max(record.updatedAtMs, record.deletedAtMs ?? 0);
}

/** Canonical JSON (sorted keys, `undefined` omitted) for deterministic equal-revision tie-breaking. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([leftKey], [rightKey]) => (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0));
  return `{${entries
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`)
    .join(",")}}`;
}

/** Total order over revisions: timestamp > tombstone > originClientId > canonical JSON. */
export function compareComposerDraftRecords(
  left: SyncedComposerDraftRecord,
  right: SyncedComposerDraftRecord,
): -1 | 0 | 1 {
  const leftTs = effectiveDraftTimestampMs(left);
  const rightTs = effectiveDraftTimestampMs(right);
  if (leftTs !== rightTs) {
    return leftTs > rightTs ? 1 : -1;
  }
  const leftDeleted = left.deletedAtMs !== null;
  const rightDeleted = right.deletedAtMs !== null;
  if (leftDeleted !== rightDeleted) {
    return leftDeleted ? 1 : -1;
  }
  if (left.originClientId !== right.originClientId) {
    return left.originClientId > right.originClientId ? 1 : -1;
  }
  if (Equal.equals(left, right)) {
    return 0;
  }
  const leftCanonical = canonicalJson(left);
  const rightCanonical = canonicalJson(right);
  if (leftCanonical !== rightCanonical) {
    return leftCanonical > rightCanonical ? 1 : -1;
  }
  return 0;
}

export function isComposerDraftRecordScopedToEnvironment(
  environmentId: EnvironmentId,
  record: SyncedComposerDraftRecord,
): boolean {
  if (record.environmentId !== environmentId) {
    return false;
  }
  if (record.promotedTo !== undefined && record.promotedTo !== null) {
    if (record.promotedTo.environmentId !== environmentId) {
      return false;
    }
  }
  if (record.kind === "thread") {
    if (record.draftKey !== existingThreadDraftKey(environmentId, record.threadId)) {
      return false;
    }
    if (record.payload !== null) {
      if (
        record.payload.kind !== "thread" ||
        record.payload.threadTarget?.environmentId !== environmentId ||
        record.payload.threadTarget.threadId !== record.threadId
      ) {
        return false;
      }
    }
  } else {
    if (!record.draftKey.startsWith("new:")) {
      return false;
    }
    if (record.payload !== null) {
      if (
        record.payload.kind !== "new" ||
        record.payload.newTarget?.environmentId !== environmentId ||
        record.draftKey !== newThreadDraftKey(record.payload.newTarget.draftId)
      ) {
        return false;
      }
    }
  }
  if (
    record.payload !== null &&
    record.payload.attachments.some((attachment) => attachment.environmentId !== environmentId)
  ) {
    return false;
  }
  return true;
}

export function mergeComposerDraftRecord(
  existing: SyncedComposerDraftRecord | undefined,
  incoming: SyncedComposerDraftRecord,
): { readonly winner: SyncedComposerDraftRecord; readonly changed: boolean } {
  if (existing === undefined) {
    return { winner: incoming, changed: true };
  }
  const cmp = compareComposerDraftRecords(incoming, existing);
  if (cmp > 0) {
    return { winner: incoming, changed: !Equal.equals(existing, incoming) };
  }
  return { winner: existing, changed: false };
}
