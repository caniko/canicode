import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type ComposerContextRecord,
  type ConsumedComposerDraft,
  type EnvironmentId,
  type ProjectId,
  type SyncedComposerDraftAttachment,
  type SyncedComposerDraftKey,
  type SyncedComposerDraftPayload,
  type SyncedComposerDraftRecord,
  type ThreadId,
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
import { AsyncResult, Atom } from "effect/reactivity";

import { onAppStateChange } from "../platform/deviceSignals.ts";
import { randomUUID } from "../platform/native.ts";
import {
  type DraftAttachment,
  composerDraftAttachmentsAtom,
  setRemoteDraftAttachments,
} from "./composerAttachments.ts";
import {
  applyRemoteComposerDraft,
  composerDraftsAtom,
  isNitroComposerDraftSyncSuppressed,
  runWithNitroComposerDraftSyncSuppressed,
  stampNitroComposerDraftSyncRevision,
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";
import { environmentCatalog } from "./environmentCatalog.ts";
import { type NewChatDraft, newChatDraftAtom, onNewChatExecuted } from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "./server.ts";
import { environmentServerConfigsAtom } from "./threadList.ts";

export interface SyncedNewChatDraft {
  readonly draftId: string;
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly logicalProjectKey?: string;
  readonly workspaceMode: "local" | "worktree";
  readonly baseBranch: string | null;
  readonly startFromOrigin: boolean;
  readonly repositories: ReadonlyArray<string> | null;
  readonly pullRequestReference?: string;
  readonly createdAt: string;
  readonly prompt: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  readonly attachments: ReadonlyArray<SyncedComposerDraftAttachment>;
  readonly syncUpdatedAtMs?: number;
  readonly syncOriginClientId?: string;
}

export const syncedNewChatDraftsAtom = Atom.make<ReadonlyArray<SyncedNewChatDraft>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:synced-new-chat-drafts"),
);

function toNitroDraftAttachments(
  attachments: ReadonlyArray<SyncedComposerDraftAttachment>,
): ReadonlyArray<DraftAttachment> {
  return attachments.map((attachment) => ({
    id: attachment.id,
    kind: attachment.type === "image" ? "image" : "file",
    path: "",
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
    width: 0,
    height: 0,
    thumbnailPath: "",
    uploadedAttachmentId: attachment.attachmentId,
    uploadEnvironmentId: attachment.environmentId,
    ...(attachment.uploadedDescriptor !== undefined
      ? {
          normalizedUpload: {
            environmentId: attachment.environmentId,
            descriptor: attachment.uploadedDescriptor,
          },
        }
      : {}),
  }));
}

function serializeNitroAttachments(
  attachments: ReadonlyArray<DraftAttachment>,
): ReadonlyArray<SyncedComposerDraftAttachment> {
  const result: SyncedComposerDraftAttachment[] = [];
  for (const attachment of attachments) {
    if (
      attachment.uploadedAttachmentId === undefined ||
      attachment.uploadEnvironmentId === undefined
    ) {
      continue;
    }
    result.push({
      id: attachment.id,
      type: attachment.kind === "image" ? "image" : "file",
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      attachmentId: attachment.uploadedAttachmentId,
      environmentId: attachment.uploadEnvironmentId,
      ...(attachment.normalizedUpload !== undefined
        ? { uploadedDescriptor: attachment.normalizedUpload.descriptor }
        : {}),
    });
  }
  return result;
}

export function openSyncedNewChatDraft(draft: SyncedNewChatDraft): void {
  const nextDraft: NewChatDraft = {
    draftId: draft.draftId,
    threadId: draft.threadId,
    environmentId: draft.environmentId,
    projectId: draft.projectId,
    workspaceMode: draft.workspaceMode,
    baseBranch: draft.baseBranch,
    startFromOrigin: draft.startFromOrigin,
    repositories: draft.repositories,
    ...(draft.pullRequestReference !== undefined
      ? { pullRequestReference: draft.pullRequestReference }
      : {}),
  };
  runWithNitroComposerDraftSyncSuppressed(() => {
    appAtomRegistry.set(newChatDraftAtom, nextDraft);
    const key = scopedThreadKey(scopeThreadRef(draft.environmentId, draft.threadId));
    applyRemoteComposerDraft(key, {
      text: draft.prompt,
      records: draft.records,
      ...(draft.syncUpdatedAtMs !== undefined ? { syncUpdatedAtMs: draft.syncUpdatedAtMs } : {}),
      ...(draft.syncOriginClientId !== undefined
        ? { syncOriginClientId: draft.syncOriginClientId }
        : {}),
    });
    setRemoteDraftAttachments(key, draft.environmentId, toNitroDraftAttachments(draft.attachments));
  });
}

const syncedNewDraftsById = new Map<string, SyncedNewChatDraft>();

function publishSyncedNewDraftsAtom(): void {
  const sorted = Array.from(syncedNewDraftsById.values()).sort((left, right) =>
    right.createdAt.localeCompare(left.createdAt),
  );
  appAtomRegistry.set(syncedNewChatDraftsAtom, sorted);
}

export function applyRemoteComposerDraftRecordsToNitroStore(
  records: ReadonlyArray<SyncedComposerDraftRecord>,
): void {
  if (records.length === 0) return;
  let newDraftsChanged = false;

  for (const record of records) {
    if (record.kind === "new") {
      const draftId = record.draftKey.startsWith("new:")
        ? record.draftKey.slice("new:".length)
        : record.draftKey;
      if (record.deletedAtMs !== null) {
        if (syncedNewDraftsById.delete(draftId)) {
          newDraftsChanged = true;
        }
        const activeNew = appAtomRegistry.get(newChatDraftAtom);
        if (activeNew !== null && (activeNew.draftId ?? activeNew.threadId) === draftId) {
          const key =
            activeNew.environmentId !== null
              ? scopedThreadKey(scopeThreadRef(activeNew.environmentId, activeNew.threadId))
              : null;
          if (key !== null) applyRemoteComposerDraft(key, null);
        }
        continue;
      }

      const payload = record.payload;
      const target = payload?.newTarget;
      if (payload === null || target === undefined) continue;
      const synced: SyncedNewChatDraft = {
        draftId,
        threadId: target.threadId,
        environmentId: target.environmentId,
        projectId: target.projectId,
        ...(target.logicalProjectKey !== undefined
          ? { logicalProjectKey: target.logicalProjectKey }
          : {}),
        workspaceMode: target.envMode,
        baseBranch: target.branch,
        startFromOrigin: target.startFromOrigin,
        repositories: target.worktreeRepositories ?? null,
        ...(target.pullRequestReference !== undefined
          ? { pullRequestReference: target.pullRequestReference }
          : {}),
        createdAt: target.createdAt,
        prompt: payload.prompt,
        records: payload.context?.records ?? [],
        attachments: payload.attachments,
        syncUpdatedAtMs: record.updatedAtMs,
        syncOriginClientId: record.originClientId,
      };
      if (!Equal.equals(syncedNewDraftsById.get(draftId), synced)) {
        syncedNewDraftsById.set(draftId, synced);
        newDraftsChanged = true;
      }
      const activeNew = appAtomRegistry.get(newChatDraftAtom);
      if (activeNew !== null && (activeNew.draftId ?? activeNew.threadId) === draftId) {
        const key = scopedThreadKey(scopeThreadRef(target.environmentId, target.threadId));
        applyRemoteComposerDraft(key, {
          text: synced.prompt,
          records: synced.records,
          syncUpdatedAtMs: record.updatedAtMs,
          syncOriginClientId: record.originClientId,
        });
        setRemoteDraftAttachments(
          key,
          target.environmentId,
          toNitroDraftAttachments(synced.attachments),
        );
      }
      continue;
    }

    const threadKey = scopedThreadKey(scopeThreadRef(record.environmentId, record.threadId));
    if (record.deletedAtMs !== null) {
      applyRemoteComposerDraft(threadKey, null);
      setRemoteDraftAttachments(threadKey, record.environmentId, []);
      continue;
    }
    const payload = record.payload;
    if (payload === null) continue;
    applyRemoteComposerDraft(threadKey, {
      text: payload.prompt,
      records: payload.context?.records ?? [],
      syncUpdatedAtMs: record.updatedAtMs,
      syncOriginClientId: record.originClientId,
    });
    setRemoteDraftAttachments(
      threadKey,
      record.environmentId,
      toNitroDraftAttachments(payload.attachments),
    );
  }

  if (newDraftsChanged) {
    publishSyncedNewDraftsAtom();
  }
}

const nitroComposerDraftSyncTargetsAtom = Atom.make((get) => {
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
}).pipe(Atom.withLabel("nitro-composer-draft-sync-targets"));

let activeCoordinator: ComposerDraftSyncCoordinator | null = null;
const knownActiveByNitroKey = new Map<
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

function snapshotNitroDrafts() {
  const { drafts } = appAtomRegistry.get(composerDraftsAtom);
  const attachmentsByKey = appAtomRegistry.get(composerDraftAttachmentsAtom);
  const activeNew = appAtomRegistry.get(newChatDraftAtom);
  const activeNewKey =
    activeNew !== null && activeNew.environmentId !== null
      ? scopedThreadKey(scopeThreadRef(activeNew.environmentId, activeNew.threadId))
      : null;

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

  const allKeys = new Set([...Object.keys(drafts), ...Object.keys(attachmentsByKey)]);
  for (const key of allKeys) {
    const draft = drafts[key] ?? { text: "", records: [] };
    const attachments = serializeNitroAttachments(attachmentsByKey[key]?.attachments ?? []);
    if (draft.text.trim().length === 0 && draft.records.length === 0 && attachments.length === 0) {
      continue;
    }
    const context =
      draft.records.length > 0 ? { version: 1 as const, records: draft.records } : undefined;

    if (
      activeNew !== null &&
      activeNewKey === key &&
      activeNew.environmentId !== null &&
      activeNew.projectId !== null
    ) {
      const draftId = activeNew.draftId ?? activeNew.threadId;
      const existingSynced = syncedNewDraftsById.get(draftId);
      entries.set(key, {
        draftKey: newThreadDraftKey(draftId),
        kind: "new",
        environmentId: activeNew.environmentId,
        threadId: activeNew.threadId,
        ...(draft.syncUpdatedAtMs !== undefined ? { syncUpdatedAtMs: draft.syncUpdatedAtMs } : {}),
        ...(draft.syncOriginClientId !== undefined
          ? { syncOriginClientId: draft.syncOriginClientId }
          : {}),
        payload: {
          kind: "new",
          newTarget: {
            draftId,
            threadId: activeNew.threadId,
            environmentId: activeNew.environmentId,
            projectId: activeNew.projectId,
            ...(existingSynced?.logicalProjectKey !== undefined
              ? { logicalProjectKey: existingSynced.logicalProjectKey }
              : {}),
            createdAt: existingSynced?.createdAt ?? new Date().toISOString(),
            envMode: activeNew.workspaceMode ?? "local",
            branch: activeNew.baseBranch,
            worktreePath: null,
            startFromOrigin: activeNew.startFromOrigin ?? false,
            ...(activeNew.pullRequestReference !== undefined
              ? { pullRequestReference: activeNew.pullRequestReference }
              : {}),
            ...(activeNew.repositories !== null
              ? { worktreeRepositories: [...activeNew.repositories] }
              : {}),
          },
          prompt: draft.text,
          attachments: [...attachments],
          ...(context !== undefined ? { context } : {}),
        },
      });
      continue;
    }

    const ref = parseScopedThreadKey(key);
    if (ref === null) continue;
    entries.set(key, {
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
        prompt: draft.text,
        attachments: [...attachments],
        ...(context !== undefined ? { context } : {}),
      },
    });
  }
  return entries;
}

function handleLocalNitroChange(): void {
  const coordinator = activeCoordinator;
  if (coordinator === null || isNitroComposerDraftSyncSuppressed()) {
    return;
  }
  const current = snapshotNitroDrafts();
  for (const [key, next] of current) {
    const prev = knownActiveByNitroKey.get(key);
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
    knownActiveByNitroKey.set(key, {
      ...next,
      syncUpdatedAtMs: record.updatedAtMs,
      syncOriginClientId: record.originClientId,
    });
    stampNitroComposerDraftSyncRevision(key, record.updatedAtMs, record.originClientId);
  }
  for (const [key, prev] of Array.from(knownActiveByNitroKey.entries())) {
    if (current.has(key)) continue;
    knownActiveByNitroKey.delete(key);
    coordinator.publishLocalTombstone({
      draftKey: prev.draftKey,
      kind: prev.kind,
      environmentId: prev.environmentId,
      threadId: prev.threadId,
      reason: "deleted",
    });
  }
}

export function deleteSyncedNewChatDraft(draftId: string): void {
  const existing = syncedNewDraftsById.get(draftId);
  if (syncedNewDraftsById.delete(draftId)) {
    publishSyncedNewDraftsAtom();
  }
  const activeNew = appAtomRegistry.get(newChatDraftAtom);
  if (activeNew !== null && (activeNew.draftId ?? activeNew.threadId) === draftId) {
    const key =
      activeNew.environmentId !== null
        ? scopedThreadKey(scopeThreadRef(activeNew.environmentId, activeNew.threadId))
        : null;
    if (key !== null) {
      knownActiveByNitroKey.delete(key);
      applyRemoteComposerDraft(key, null);
    }
  }
  if (existing !== undefined) {
    activeCoordinator?.publishLocalTombstone({
      draftKey: newThreadDraftKey(draftId),
      kind: "new",
      environmentId: existing.environmentId,
      threadId: existing.threadId,
      reason: "deleted",
    });
  }
}
export function notifyNitroThreadDraftExecuted(ref: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): ConsumedComposerDraft | undefined {
  const coordinator = activeCoordinator;
  if (coordinator === null) return undefined;
  const key = scopedThreadKey(scopeThreadRef(ref.environmentId, ref.threadId));
  const prev = knownActiveByNitroKey.get(key);
  const draftKey = prev?.draftKey ?? existingThreadDraftKey(ref.environmentId, ref.threadId);
  const existing = coordinator.engine.getRecord(draftKey);
  const localDraft = appAtomRegistry.get(composerDraftsAtom).drafts[key];
  const maxUpdatedAtMs = Math.max(
    existing?.updatedAtMs ?? 0,
    prev?.syncUpdatedAtMs ?? 0,
    localDraft?.syncUpdatedAtMs ?? 0,
  );
  knownActiveByNitroKey.delete(key);
  coordinator.publishLocalTombstone({
    draftKey,
    kind: prev?.kind ?? "thread",
    environmentId: ref.environmentId,
    threadId: ref.threadId,
    reason: "executed",
  });
  return { draftKey, maxUpdatedAtMs };
}

export function startComposerDraftSync(): () => void {
  const originClientId = `mobile-nitro:${randomUUID()}`;
  const coordinator = createComposerDraftSyncCoordinator({
    registry: appAtomRegistry,
    originClientId,
    targetsAtom: nitroComposerDraftSyncTargetsAtom,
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
      applyRemoteComposerDraftRecordsToNitroStore(records);
      const snapshot = snapshotNitroDrafts();
      knownActiveByNitroKey.clear();
      for (const [k, v] of snapshot) {
        knownActiveByNitroKey.set(k, v);
      }
    },
  });
  activeCoordinator = coordinator;

  let disposed = false;
  void waitForComposerDraftsLoaded()
    .then(() => {
      if (disposed || activeCoordinator !== coordinator) return;
      const initial = snapshotNitroDrafts();
      const seedRecords: SyncedComposerDraftRecord[] = [];
      for (const [key, entry] of initial) {
        knownActiveByNitroKey.set(key, entry);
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
      if (seedRecords.length > 0) {
        coordinator.seedLocal(seedRecords);
      }
    })
    .catch(() => undefined);

  const unsubscribeDrafts = appAtomRegistry.subscribe(composerDraftsAtom, handleLocalNitroChange);
  const unsubscribeNewChat = appAtomRegistry.subscribe(newChatDraftAtom, handleLocalNitroChange);
  const unsubscribeAttachments = appAtomRegistry.subscribe(
    composerDraftAttachmentsAtom,
    handleLocalNitroChange,
  );
  const unsubscribeExecuted = onNewChatExecuted(({ draftId, environmentId, threadId }) => {
    const key = scopedThreadKey(scopeThreadRef(environmentId, threadId));
    knownActiveByNitroKey.delete(key);
    if (syncedNewDraftsById.delete(draftId)) {
      publishSyncedNewDraftsAtom();
    }
    coordinator.publishLocalTombstone({
      draftKey: newThreadDraftKey(draftId),
      kind: "new",
      environmentId,
      threadId,
      reason: "executed",
      promotedTo: { environmentId, threadId },
    });
  });
  const unsubscribeAppState = onAppStateChange((state) => {
    if (state === "background" || state === "inactive") {
      coordinator.flushNow();
    }
  });

  return () => {
    disposed = true;
    unsubscribeDrafts();
    unsubscribeNewChat();
    unsubscribeAttachments();
    unsubscribeExecuted();
    unsubscribeAppState();
    coordinator.dispose();
    if (activeCoordinator === coordinator) {
      activeCoordinator = null;
    }
    knownActiveByNitroKey.clear();
  };
}
