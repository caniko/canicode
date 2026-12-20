import { Directory, File, Paths } from "expo-file-system";
import { AppState } from "react-native";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  COMPOSER_DRAFT_TOMBSTONE_TTL_MS,
  type EnvironmentId,
  type SyncedComposerDraftAttachment,
  type SyncedComposerDraftKey,
  type SyncedComposerDraftPayload,
  SyncedComposerDraftRecord,
  ThreadId,
  existingThreadDraftKey,
  newThreadDraftKey,
} from "@t3tools/contracts";
import {
  parseScopedThreadKey,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  type ComposerDraftSyncCoordinator,
  type ComposerDraftSyncEnvironmentTarget,
  createComposerDraftSyncCoordinator,
} from "@t3tools/client-runtime/state/composer-draft-sync";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { writeFileAtomically } from "../lib/atomic-file";
import type { DraftComposerAttachment } from "../lib/composerImages";
import { SerializedAsyncQueue } from "../lib/serialized-async-queue";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { isNewTaskDraftKey, newTaskDraftKey } from "./new-task-draft-key";
import { isQueuedEditDraftKey } from "./queued-edit-draft-key";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { environmentSession, sessionHasScope } from "./session";
import {
  type ComposerDraft,
  composerDraftsAtom,
  isMobileComposerDraftSyncSuppressed,
  markComposerDraftReset,
  runWithMobileComposerDraftSyncSuppressed,
  schedulePersistComposerState,
  stampMobileComposerDraftSyncRevision,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";

function isMobileTransientDraftKey(draftKey: string): boolean {
  return isQueuedEditDraftKey(draftKey) || draftKey.startsWith("pending-task:");
}

function mobileDraftHasUserContent(draft: ComposerDraft): boolean {
  return (
    draft.text.trim().length > 0 ||
    draft.attachments.length > 0 ||
    (draft.context?.records.length ?? 0) > 0
  );
}

function serializeMobileDraftAttachments(
  attachments: ReadonlyArray<DraftComposerAttachment>,
): ReadonlyArray<SyncedComposerDraftAttachment> {
  const result: SyncedComposerDraftAttachment[] = [];
  for (const attachment of attachments) {
    if (
      attachment.uploadedAttachmentId === undefined ||
      attachment.uploadEnvironmentId === undefined
    ) {
      continue;
    }
    if (attachment.type === "image") {
      result.push({
        id: attachment.id,
        type: "image",
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        attachmentId: attachment.uploadedAttachmentId,
        environmentId: attachment.uploadEnvironmentId,
        ...(attachment.source ? { source: attachment.source } : {}),
        ...(attachment.uploadedDescriptor
          ? { uploadedDescriptor: attachment.uploadedDescriptor }
          : {}),
      });
    } else {
      result.push({
        id: attachment.id,
        type: "file",
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        attachmentId: attachment.uploadedAttachmentId,
        environmentId: attachment.uploadEnvironmentId,
        ...(attachment.source ? { source: attachment.source } : {}),
      });
    }
  }
  return result;
}

function serializeMobileDraft(
  draftKey: string,
  draft: ComposerDraft,
): {
  readonly draftKey: SyncedComposerDraftKey;
  readonly kind: "thread" | "new";
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly payload: SyncedComposerDraftPayload;
  readonly syncUpdatedAtMs?: number;
  readonly syncOriginClientId?: string;
} | null {
  if (isMobileTransientDraftKey(draftKey) || !mobileDraftHasUserContent(draft)) {
    return null;
  }

  const commonFields = {
    prompt: draft.text,
    attachments: [...serializeMobileDraftAttachments(draft.attachments)],
    ...(draft.context !== undefined ? { context: draft.context } : {}),
    ...(draft.modelSelection !== undefined ? { modelSelection: draft.modelSelection } : {}),
    ...(draft.runtimeMode !== undefined ? { runtimeMode: draft.runtimeMode } : {}),
    ...(draft.interactionMode !== undefined ? { interactionMode: draft.interactionMode } : {}),
    ...(draft.freshContext === true ? { freshContext: true } : {}),
  };

  if (isNewTaskDraftKey(draftKey)) {
    if (draft.project === undefined) return null;
    const draftId = draftKey.slice("new-task:".length);
    if (draftId.length === 0) return null;
    const threadId = ThreadId.make(draftId);
    const ws = draft.workspaceSelection;
    return {
      draftKey: newThreadDraftKey(draftId),
      kind: "new",
      environmentId: draft.project.environmentId,
      threadId,
      ...(draft.syncUpdatedAtMs !== undefined ? { syncUpdatedAtMs: draft.syncUpdatedAtMs } : {}),
      ...(draft.syncOriginClientId !== undefined
        ? { syncOriginClientId: draft.syncOriginClientId }
        : {}),
      payload: {
        kind: "new",
        newTarget: {
          draftId,
          threadId,
          environmentId: draft.project.environmentId,
          projectId: draft.project.projectId,
          createdAt: draft.project.createdAt,
          envMode: ws?.mode ?? "local",
          branch: ws?.branch ?? null,
          worktreePath: ws?.worktreePath ?? null,
          startFromOrigin: ws?.startFromOrigin ?? false,
          ...(ws?.pullRequestReference !== undefined
            ? { pullRequestReference: ws.pullRequestReference }
            : {}),
          ...(ws?.repositories !== undefined ? { worktreeRepositories: [...ws.repositories] } : {}),
        },
        ...commonFields,
      },
    };
  }

  const ref = parseScopedThreadKey(draftKey);
  if (ref === null) return null;
  return {
    draftKey: existingThreadDraftKey(ref.environmentId, ref.threadId),
    kind: "thread",
    environmentId: ref.environmentId,
    threadId: ref.threadId,
    ...(draft.syncUpdatedAtMs !== undefined ? { syncUpdatedAtMs: draft.syncUpdatedAtMs } : {}),
    ...(draft.syncOriginClientId !== undefined
      ? { syncOriginClientId: draft.syncOriginClientId }
      : {}),
    payload: {
      kind: "thread",
      threadTarget: { environmentId: ref.environmentId, threadId: ref.threadId },
      ...commonFields,
    },
  };
}

function hydrateMobileDraft(
  record: SyncedComposerDraftRecord,
  existing: ComposerDraft | undefined,
): ComposerDraft | null {
  const payload = record.payload;
  if (payload === null) return null;

  const existingById = new Map((existing?.attachments ?? []).map((a) => [a.id, a] as const));
  const syncedIds = new Set<string>();
  const attachments: DraftComposerAttachment[] = [];

  for (const synced of payload.attachments) {
    syncedIds.add(synced.id);
    const local = existingById.get(synced.id);
    if (synced.type === "image") {
      const localImage = local?.type === "image" ? local : undefined;
      const source =
        synced.source && "kind" in synced.source && synced.source.kind === "snap-shot"
          ? synced.source
          : localImage?.source;
      attachments.push({
        type: "image",
        id: synced.id,
        name: synced.name,
        mimeType: synced.mimeType,
        sizeBytes: synced.sizeBytes,
        previewUri: localImage?.previewUri ?? "",
        ...(localImage?.fileUri !== undefined ? { fileUri: localImage.fileUri } : {}),
        ...(localImage?.dataUrl !== undefined ? { dataUrl: localImage.dataUrl } : {}),
        ...(localImage?.contentDigest !== undefined
          ? { contentDigest: localImage.contentDigest }
          : {}),
        uploadedAttachmentId: synced.attachmentId,
        uploadEnvironmentId: synced.environmentId,
        ...(synced.uploadedDescriptor !== undefined
          ? { uploadedDescriptor: synced.uploadedDescriptor }
          : localImage?.uploadedDescriptor !== undefined
            ? { uploadedDescriptor: localImage.uploadedDescriptor }
            : {}),
        ...(source !== undefined ? { source } : {}),
      });
    } else {
      const localFile = local?.type === "file" ? local : undefined;
      const source = synced.source && "_tag" in synced.source ? synced.source : localFile?.source;
      attachments.push({
        type: "file",
        id: synced.id,
        name: synced.name,
        mimeType: synced.mimeType,
        sizeBytes: synced.sizeBytes,
        fileUri: localFile?.fileUri ?? "",
        uploadedAttachmentId: synced.attachmentId,
        uploadEnvironmentId: synced.environmentId,
        ...(source !== undefined ? { source } : {}),
      });
    }
  }

  for (const local of existing?.attachments ?? []) {
    if (!syncedIds.has(local.id) && local.uploadedAttachmentId === undefined) {
      attachments.push(local);
    }
  }

  const newTarget = payload.newTarget;
  return {
    text: payload.prompt,
    ...(payload.context !== undefined ? { context: payload.context } : {}),
    attachments,
    ...(existing?.importedShareIds !== undefined
      ? { importedShareIds: existing.importedShareIds }
      : {}),
    ...(payload.modelSelection !== undefined && payload.modelSelection !== null
      ? { modelSelection: payload.modelSelection }
      : existing?.modelSelection !== undefined
        ? { modelSelection: existing.modelSelection }
        : {}),
    ...(payload.runtimeMode !== undefined && payload.runtimeMode !== null
      ? { runtimeMode: payload.runtimeMode }
      : existing?.runtimeMode !== undefined
        ? { runtimeMode: existing.runtimeMode }
        : {}),
    ...(payload.interactionMode !== undefined && payload.interactionMode !== null
      ? { interactionMode: payload.interactionMode }
      : existing?.interactionMode !== undefined
        ? { interactionMode: existing.interactionMode }
        : {}),
    ...(payload.freshContext === true ? { freshContext: true } : {}),
    ...(newTarget !== undefined
      ? {
          project: {
            environmentId: newTarget.environmentId,
            projectId: newTarget.projectId,
            createdAt: newTarget.createdAt,
          },
          workspaceSelection: {
            mode: newTarget.envMode,
            branch: newTarget.branch,
            worktreePath: newTarget.worktreePath,
            ...(newTarget.startFromOrigin ? { startFromOrigin: true } : {}),
            ...(newTarget.pullRequestReference !== undefined
              ? { pullRequestReference: newTarget.pullRequestReference }
              : {}),
            ...(newTarget.worktreeRepositories !== undefined
              ? { repositories: newTarget.worktreeRepositories }
              : {}),
          },
        }
      : {}),
    syncUpdatedAtMs: record.updatedAtMs,
    syncOriginClientId: record.originClientId,
  };
}

export function applyRemoteComposerDraftRecordsToMobileStore(
  records: ReadonlyArray<SyncedComposerDraftRecord>,
): void {
  if (records.length === 0) return;
  runWithMobileComposerDraftSyncSuppressed(() => {
    const current = appAtomRegistry.get(composerDraftsAtom);
    let next: Record<string, ComposerDraft> | null = null;
    const resetKeys: string[] = [];

    for (const record of records) {
      const mobileKey =
        record.kind === "new"
          ? newTaskDraftKey(
              record.draftKey.startsWith("new:")
                ? record.draftKey.slice("new:".length)
                : record.draftKey,
            )
          : scopedThreadKey(scopeThreadRef(record.environmentId, record.threadId));

      if (record.deletedAtMs !== null) {
        if ((next ?? current)[mobileKey] !== undefined) {
          next ??= { ...current };
          delete next[mobileKey];
          resetKeys.push(mobileKey);
        }
        continue;
      }

      const hydrated = hydrateMobileDraft(record, (next ?? current)[mobileKey]);
      if (hydrated === null || Equal.equals((next ?? current)[mobileKey], hydrated)) {
        continue;
      }
      next ??= { ...current };
      if ((next[mobileKey]?.text ?? "") !== hydrated.text) {
        resetKeys.push(mobileKey);
      }
      next[mobileKey] = hydrated;
    }

    if (next !== null) {
      appAtomRegistry.set(composerDraftsAtom, next);
      for (const key of resetKeys) {
        markComposerDraftReset(key);
      }
      schedulePersistComposerState();
    }
  });
}

const mobileComposerDraftSyncTargetsAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const configs = get(environmentServerConfigsAtom);
  const targets: ComposerDraftSyncEnvironmentTarget[] = [];
  for (const environmentId of catalog.entries.keys()) {
    const connState = AsyncResult.value(get(environmentCatalog.stateAtom(environmentId)));
    if (Option.isNone(connState) || connState.value.phase !== "connected") continue;
    const config = configs.get(environmentId);
    if (config?.environment.capabilities.composerDraftSync !== true) continue;
    const session = get(environmentSession.sessionStateAtom(environmentId));
    const canRead = sessionHasScope(session, AuthOrchestrationReadScope);
    const canOperate = sessionHasScope(session, AuthOrchestrationOperateScope);
    if (!canRead && !canOperate) continue;
    targets.push({ environmentId, canRead, canOperate });
  }
  return targets;
}).pipe(Atom.withLabel("mobile-composer-draft-sync-targets"));

let activeCoordinator: ComposerDraftSyncCoordinator | null = null;
const knownActiveByMobileKey = new Map<
  string,
  {
    readonly draftKey: SyncedComposerDraftKey;
    readonly kind: "thread" | "new";
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly payload: SyncedComposerDraftPayload;
    readonly syncUpdatedAtMs?: number;
    readonly syncOriginClientId?: string;
  }
>();

function snapshotMobileDrafts() {
  const drafts = appAtomRegistry.get(composerDraftsAtom);
  const entries = new Map<
    string,
    {
      readonly draftKey: SyncedComposerDraftKey;
      readonly kind: "thread" | "new";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly payload: SyncedComposerDraftPayload;
      readonly syncUpdatedAtMs?: number;
      readonly syncOriginClientId?: string;
    }
  >();
  for (const [mobileKey, draft] of Object.entries(drafts)) {
    const serialized = serializeMobileDraft(mobileKey, draft);
    if (serialized !== null) {
      entries.set(mobileKey, serialized);
    }
  }
  return entries;
}

function handleLocalMobileDraftsChange(): void {
  const coordinator = activeCoordinator;
  if (coordinator === null || isMobileComposerDraftSyncSuppressed()) {
    return;
  }
  const current = snapshotMobileDrafts();
  for (const [mobileKey, next] of current) {
    const prev = knownActiveByMobileKey.get(mobileKey);
    if (
      prev !== undefined &&
      prev.draftKey === next.draftKey &&
      prev.environmentId === next.environmentId &&
      prev.threadId === next.threadId &&
      Equal.equals(prev.payload, next.payload)
    ) {
      continue;
    }
    const record = coordinator.publishLocalEdit({
      draftKey: next.draftKey,
      kind: next.kind,
      environmentId: next.environmentId,
      threadId: next.threadId,
      payload: next.payload,
    });
    knownActiveByMobileKey.set(mobileKey, {
      ...next,
      syncUpdatedAtMs: record.updatedAtMs,
      syncOriginClientId: record.originClientId,
    });
    stampMobileComposerDraftSyncRevision(mobileKey, record.updatedAtMs, record.originClientId);
  }
  for (const [mobileKey, prev] of Array.from(knownActiveByMobileKey.entries())) {
    if (current.has(mobileKey)) continue;
    knownActiveByMobileKey.delete(mobileKey);
    coordinator.publishLocalTombstone({
      draftKey: prev.draftKey,
      kind: prev.kind,
      environmentId: prev.environmentId,
      threadId: prev.threadId,
      reason: "deleted",
    });
  }
}

const MOBILE_PENDING_TOMBSTONES_DIRECTORY = "composer-drafts";
const MOBILE_PENDING_TOMBSTONES_FILE = "pending-tombstones-v1.json";
const MobilePendingTombstonesJson = Schema.fromJsonString(Schema.Array(SyncedComposerDraftRecord));
const decodeMobilePendingTombstones = Schema.decodeUnknownOption(MobilePendingTombstonesJson);
const encodeMobilePendingTombstones = Schema.encodeSync(MobilePendingTombstonesJson);
const mobilePendingTombstonesQueue = new SerializedAsyncQueue();

function pendingTombstonesFile(): File | null {
  try {
    const directory = new Directory(Paths.document, MOBILE_PENDING_TOMBSTONES_DIRECTORY);
    if (!directory.exists) {
      directory.create({ idempotent: true, intermediates: true });
    }
    return new File(directory, MOBILE_PENDING_TOMBSTONES_FILE);
  } catch {
    return null;
  }
}

async function loadMobilePendingTombstones(): Promise<ReadonlyArray<SyncedComposerDraftRecord>> {
  try {
    const file = pendingTombstonesFile();
    if (file === null || !file.exists) return [];
    const raw = await file.text();
    const decoded = decodeMobilePendingTombstones(raw);
    if (Option.isNone(decoded)) return [];
    const cutoff = Date.now() - COMPOSER_DRAFT_TOMBSTONE_TTL_MS;
    return decoded.value.filter(
      (record) => record.deletedAtMs !== null && record.deletedAtMs >= cutoff,
    );
  } catch {
    return [];
  }
}

function saveMobilePendingTombstones(tombstones: ReadonlyArray<SyncedComposerDraftRecord>): void {
  void mobilePendingTombstonesQueue
    .run(async () => {
      const file = pendingTombstonesFile();
      if (file === null) return;
      if (tombstones.length === 0) {
        if (file.exists) file.delete();
        return;
      }
      await writeFileAtomically(file, encodeMobilePendingTombstones(tombstones));
    })
    .catch(() => undefined);
}

export function forgetSyncedMobileComposerDraftEnvironment(environmentId: EnvironmentId): void {
  activeCoordinator?.forgetEnvironment(environmentId);
  for (const [mobileKey, entry] of Array.from(knownActiveByMobileKey.entries())) {
    if (entry.environmentId === environmentId) {
      knownActiveByMobileKey.delete(mobileKey);
    }
  }
}

export function installComposerDraftSync(): () => void {
  const originClientId = `mobile:${uuidv4()}`;
  const coordinator = createComposerDraftSyncCoordinator({
    registry: appAtomRegistry,
    originClientId,
    targetsAtom: mobileComposerDraftSyncTargetsAtom,
    draftsLiveAtom: (environmentId) =>
      serverEnvironment.composerDraftsLive({ environmentId, input: {} }),
    syncEnvironment: async (environmentId, input) => {
      const result = await runAtomCommand(appAtomRegistry, serverEnvironment.syncComposerDrafts, {
        environmentId,
        input,
      });
      return result._tag === "Success" ? result.value : null;
    },
    onRemoteRecords: (records) => {
      applyRemoteComposerDraftRecordsToMobileStore(records);
      const snapshot = snapshotMobileDrafts();
      knownActiveByMobileKey.clear();
      for (const [k, v] of snapshot) {
        knownActiveByMobileKey.set(k, v);
      }
    },
    onPendingTombstonesChange: saveMobilePendingTombstones,
  });
  activeCoordinator = coordinator;

  let disposed = false;
  void Promise.all([waitForComposerDraftsLoaded(), loadMobilePendingTombstones()])
    .then(([, pendingTombstones]) => {
      if (disposed || activeCoordinator !== coordinator) return;
      const initial = snapshotMobileDrafts();
      const seedRecords: SyncedComposerDraftRecord[] = [];
      for (const [mobileKey, entry] of initial) {
        knownActiveByMobileKey.set(mobileKey, entry);
        seedRecords.push({
          draftKey: entry.draftKey,
          kind: entry.kind,
          environmentId: entry.environmentId,
          threadId: entry.threadId,
          updatedAtMs: entry.syncUpdatedAtMs ?? 0,
          originClientId: entry.syncOriginClientId ?? "legacy",
          deletedAtMs: null,
          deletedReason: null,
          payload: entry.payload,
        });
      }
      if (seedRecords.length > 0 || pendingTombstones.length > 0) {
        coordinator.seedLocal([...seedRecords, ...pendingTombstones]);
      }
    })
    .catch(() => undefined);
  const unsubscribeDrafts = appAtomRegistry.subscribe(
    composerDraftsAtom,
    handleLocalMobileDraftsChange,
  );
  const appStateSubscription = AppState.addEventListener("change", (nextState) => {
    if (nextState === "background" || nextState === "inactive") {
      coordinator.flushNow();
    }
  });

  return () => {
    disposed = true;
    unsubscribeDrafts();
    appStateSubscription.remove();
    coordinator.dispose();
    if (activeCoordinator === coordinator) {
      activeCoordinator = null;
    }
    knownActiveByMobileKey.clear();
  };
}
