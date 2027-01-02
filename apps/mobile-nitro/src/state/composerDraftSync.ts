import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type ChatAttachment,
  COMPOSER_DRAFT_TOMBSTONE_TTL_MS,
  type ComposerContextRecord,
  type ConsumedComposerDraft,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type SyncedComposerDraftAttachment,
  type SyncedComposerDraftKey,
  type SyncedComposerDraftPayload,
  SyncedComposerDraftRecord,
  type SyncedNewThreadDraftTarget,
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
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";

import { onAppStateChange } from "../platform/deviceSignals.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import {
  type DraftAttachment,
  composerDraftAttachmentsAtom,
  invalidateAttachmentUpload,
  setRemoteDraftAttachments,
} from "./composerAttachments.ts";
import { rebindSyncedComposerContextRecords } from "./composerContextRebind.ts";
import {
  type ComposerDraft,
  applyRemoteComposerDraft,
  composerDraftsAtom,
  freshSessionAtom,
  freshSessionRevisionAtom,
  isNitroComposerDraftSyncSuppressed,
  isQueuedEditDraftKey,
  onComposerDraftEnvironmentCleared,
  runWithNitroComposerDraftSyncSuppressed,
  setFreshSessionPending,
  stampNitroComposerDraftSyncRevision,
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";
import { environmentCatalog } from "./environmentCatalog.ts";
import {
  type NewChatDraft,
  defaultWorkspaceMode,
  newChatDraftAtom,
  onNewChatExecuted,
  projectSettingsOf,
} from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  pendingReviewCommentsAtom,
  pendingReviewCommentsRevisionAtom,
  readPendingReviewCommentRefs,
  setRemoteReviewComments,
} from "./reviewComments.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "./server.ts";
import { environmentServerConfigsAtom } from "./threadList.ts";
import {
  applyRemoteComposerSettings,
  composerSettingsAtom,
  composerSettingsRevisionAtom,
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
} from "./threads.ts";
export interface SyncedNewChatDraft {
  readonly draftId: string;
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly logicalProjectKey?: string;
  readonly repositoryKey?: string;
  readonly environmentSelection?: "auto" | "manual";
  readonly loadBalancedEnvironmentId?: EnvironmentId | null;
  readonly workspaceMode: "local" | "worktree";
  readonly baseBranch: string | null;
  readonly worktreePath: string | null;
  readonly startFromOrigin: boolean;
  readonly workspaceExplicit?: boolean;
  readonly repositories: ReadonlyArray<string> | null;
  readonly checkoutPullRequest?: { readonly url: string; readonly branch: string };
  readonly pullRequestReference?: string;
  readonly createdAt: string;
  readonly prompt: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  readonly attachments: ReadonlyArray<SyncedComposerDraftAttachment>;
  readonly modelSelection?: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly syncUpdatedAtMs?: number;
  readonly syncOriginClientId?: string;
  readonly syncPayload?: SyncedComposerDraftPayload;
}

export const syncedNewChatDraftsAtom = Atom.make<ReadonlyArray<SyncedNewChatDraft>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:synced-new-chat-drafts"),
);

type NitroUploadInvalidation = {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
};

function resolveNitroProjectWorkspaceDefaults(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): { readonly workspaceMode: "local" | "worktree"; readonly startFromOrigin: boolean } {
  const project =
    typeof environmentProjects.projectAtom === "function"
      ? appAtomRegistry.get(environmentProjects.projectAtom({ environmentId, projectId }))
      : null;
  const config =
    typeof serverEnvironment.configValueAtom === "function"
      ? appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))
      : null;
  const workspaceMode =
    project !== null && isScratchProject(project, config?.scratchWorkspaceRoot)
      ? "local"
      : defaultWorkspaceMode(config, project);
  return {
    workspaceMode,
    startFromOrigin: projectSettingsOf(config, project).newWorktreesStartFromOrigin,
  };
}

function nitroDraftWorkspaceFields(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceMode: "local" | "worktree";
  readonly baseBranch: string | null;
  readonly worktreePath: string | null;
  readonly startFromOrigin: boolean;
  readonly workspaceExplicit?: boolean;
  readonly pullRequestReference?: string;
  readonly repositories: ReadonlyArray<string> | null;
}): {
  readonly workspaceMode: "local" | "worktree" | null;
  readonly startFromOrigin: boolean | null;
} {
  const hasExplicitWorkspace =
    input.workspaceExplicit === true ||
    input.baseBranch !== null ||
    input.worktreePath !== null ||
    input.pullRequestReference !== undefined ||
    input.repositories !== null;
  if (hasExplicitWorkspace) {
    return { workspaceMode: input.workspaceMode, startFromOrigin: input.startFromOrigin };
  }
  const defaults = resolveNitroProjectWorkspaceDefaults(input.environmentId, input.projectId);
  return {
    workspaceMode: input.workspaceMode === defaults.workspaceMode ? null : input.workspaceMode,
    startFromOrigin:
      input.startFromOrigin === defaults.startFromOrigin ? null : input.startFromOrigin,
  };
}

function mergeRemoteNitroAttachments(
  key: string,
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<SyncedComposerDraftAttachment>,
): {
  readonly merged: ReadonlyArray<DraftAttachment>;
  readonly invalidations: ReadonlyArray<NitroUploadInvalidation>;
} {
  const existing = appAtomRegistry.get(composerDraftAttachmentsAtom)[key]?.attachments ?? [];
  const existingById = new Map(existing.map((attachment) => [attachment.id, attachment] as const));
  const syncedIds = new Set<string>();
  const merged: DraftAttachment[] = [];
  const invalidations: NitroUploadInvalidation[] = [];

  for (const attachment of attachments) {
    syncedIds.add(attachment.id);
    const local = existingById.get(attachment.id);
    const incomingUploadId = attachment.uploadedDescriptor?.id ?? attachment.attachmentId;
    const localMatchesIncoming =
      local !== undefined &&
      local.uploadedAttachmentId === incomingUploadId &&
      local.uploadEnvironmentId === attachment.environmentId;
    if (local !== undefined && !localMatchesIncoming) {
      invalidations.push({ environmentId: attachment.environmentId, attachmentId: attachment.id });
      if (
        local.uploadEnvironmentId !== undefined &&
        local.uploadEnvironmentId !== attachment.environmentId
      ) {
        invalidations.push({
          environmentId: local.uploadEnvironmentId,
          attachmentId: attachment.id,
        });
      }
    }
    const preserveLocalFile = localMatchesIncoming && local.path !== "";
    const effectiveName = attachment.uploadedDescriptor?.name ?? attachment.name;
    const effectiveMimeType = attachment.uploadedDescriptor?.mimeType ?? attachment.mimeType;
    const effectiveSizeBytes = attachment.uploadedDescriptor?.sizeBytes ?? attachment.sizeBytes;
    const effectiveKind =
      attachment.type === "image" || attachment.uploadedDescriptor !== undefined ? "image" : "file";
    merged.push({
      id: attachment.id,
      kind: preserveLocalFile ? local.kind : effectiveKind,
      path: preserveLocalFile ? local.path : "",
      name: preserveLocalFile ? local.name : effectiveName,
      mimeType: preserveLocalFile ? local.mimeType : effectiveMimeType,
      sizeBytes: preserveLocalFile ? local.sizeBytes : effectiveSizeBytes,
      width: preserveLocalFile ? local.width : 0,
      height: preserveLocalFile ? local.height : 0,
      thumbnailPath: preserveLocalFile ? local.thumbnailPath : "",
      uploadedAttachmentId: incomingUploadId,
      uploadEnvironmentId: attachment.environmentId,
      ...(attachment.source !== undefined
        ? { source: attachment.source }
        : localMatchesIncoming && local.source !== undefined
          ? { source: local.source }
          : {}),
      ...(attachment.uploadedDescriptor !== undefined
        ? {
            normalizedUpload: {
              environmentId: attachment.environmentId,
              descriptor: attachment.uploadedDescriptor,
            },
          }
        : localMatchesIncoming && local.normalizedUpload !== undefined
          ? { normalizedUpload: local.normalizedUpload }
          : {}),
    });
  }

  // Retain local uploads that have not completed yet so remote text edits do not cancel them.
  for (const local of existing) {
    if (syncedIds.has(local.id)) continue;
    if (local.path !== "" && local.uploadedAttachmentId === undefined) {
      merged.push(local);
    } else {
      invalidations.push({
        environmentId: local.uploadEnvironmentId ?? environmentId,
        attachmentId: local.id,
      });
    }
  }
  return { merged, invalidations };
}

function applyRemoteNitroAttachments(
  key: string,
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<SyncedComposerDraftAttachment>,
): void {
  const { merged, invalidations } = mergeRemoteNitroAttachments(key, environmentId, attachments);
  setRemoteDraftAttachments(key, environmentId, merged);
  for (const invalidation of invalidations) {
    invalidateAttachmentUpload(invalidation.environmentId, invalidation.attachmentId);
  }
}

function clearRemoteNitroAttachments(key: string, environmentId: EnvironmentId): void {
  const existing = appAtomRegistry.get(composerDraftAttachmentsAtom)[key]?.attachments ?? [];
  setRemoteDraftAttachments(key, environmentId, []);
  for (const attachment of existing) {
    invalidateAttachmentUpload(attachment.uploadEnvironmentId ?? environmentId, attachment.id);
  }
}

function serializeNitroAttachments(
  attachments: ReadonlyArray<DraftAttachment>,
  environmentId: EnvironmentId,
): ReadonlyArray<SyncedComposerDraftAttachment> {
  const result: SyncedComposerDraftAttachment[] = [];
  for (const attachment of attachments) {
    if (
      attachment.uploadedAttachmentId === undefined ||
      attachment.uploadEnvironmentId !== environmentId
    ) {
      continue;
    }
    const normalizedDescriptor =
      attachment.normalizedUpload?.environmentId === attachment.uploadEnvironmentId
        ? attachment.normalizedUpload.descriptor
        : undefined;
    result.push({
      id: attachment.id,
      type: normalizedDescriptor !== undefined || attachment.kind === "image" ? "image" : "file",
      name: normalizedDescriptor?.name ?? attachment.name,
      mimeType: normalizedDescriptor?.mimeType ?? attachment.mimeType,
      sizeBytes: normalizedDescriptor?.sizeBytes ?? attachment.sizeBytes,
      attachmentId: normalizedDescriptor?.id ?? attachment.uploadedAttachmentId,
      environmentId: attachment.uploadEnvironmentId,
      ...(attachment.source !== undefined ? { source: attachment.source } : {}),
      ...(normalizedDescriptor !== undefined ? { uploadedDescriptor: normalizedDescriptor } : {}),
    });
  }
  return result;
}

function syncedNewDraftToTarget(draft: SyncedNewChatDraft): SyncedNewThreadDraftTarget {
  return {
    draftId: draft.draftId,
    threadId: draft.threadId,
    environmentId: draft.environmentId,
    projectId: draft.projectId,
    ...(draft.logicalProjectKey !== undefined
      ? { logicalProjectKey: draft.logicalProjectKey }
      : {}),
    ...(draft.repositoryKey !== undefined ? { repositoryKey: draft.repositoryKey } : {}),
    createdAt: draft.createdAt,
    ...(draft.environmentSelection !== undefined
      ? { environmentSelection: draft.environmentSelection }
      : {}),
    ...(draft.loadBalancedEnvironmentId !== undefined
      ? { loadBalancedEnvironmentId: draft.loadBalancedEnvironmentId }
      : {}),
    envMode: draft.workspaceMode,
    branch: draft.baseBranch,
    worktreePath: draft.worktreePath,
    startFromOrigin: draft.startFromOrigin,
    ...(draft.workspaceExplicit === true ? { workspaceExplicit: true } : {}),
    ...(draft.checkoutPullRequest !== undefined
      ? { checkoutPullRequest: draft.checkoutPullRequest }
      : {}),
    ...(draft.pullRequestReference !== undefined
      ? { pullRequestReference: draft.pullRequestReference }
      : {}),
    ...(draft.repositories !== null ? { worktreeRepositories: [...draft.repositories] } : {}),
  };
}
function normalizeSyncedNitroPayload(
  payload: SyncedComposerDraftPayload,
): SyncedComposerDraftPayload {
  if (payload.context === undefined) return payload;
  const reboundRecords = rebindSyncedComposerContextRecords(
    payload.context.records,
    payload.attachments,
  );
  if (reboundRecords === payload.context.records) return payload;
  return {
    ...payload,
    context: {
      ...payload.context,
      records: reboundRecords,
    },
  };
}

function syncedNewChatDraftFromPayload(
  payload: SyncedComposerDraftPayload,
  target: SyncedNewThreadDraftTarget,
  syncUpdatedAtMs?: number,
  syncOriginClientId?: string,
): SyncedNewChatDraft {
  const normalizedPayload = normalizeSyncedNitroPayload(payload);
  return {
    draftId: target.draftId,
    threadId: target.threadId,
    environmentId: target.environmentId,
    projectId: target.projectId,
    ...(target.logicalProjectKey !== undefined
      ? { logicalProjectKey: target.logicalProjectKey }
      : {}),
    ...(target.repositoryKey !== undefined ? { repositoryKey: target.repositoryKey } : {}),
    ...(target.environmentSelection !== undefined
      ? { environmentSelection: target.environmentSelection }
      : {}),
    ...(target.loadBalancedEnvironmentId !== undefined
      ? { loadBalancedEnvironmentId: target.loadBalancedEnvironmentId }
      : {}),
    workspaceMode: target.envMode,
    baseBranch: target.branch,
    worktreePath: target.worktreePath,
    startFromOrigin: target.startFromOrigin,
    ...(target.workspaceExplicit === true ? { workspaceExplicit: true } : {}),
    repositories: target.worktreeRepositories ?? null,
    ...(target.checkoutPullRequest !== undefined
      ? { checkoutPullRequest: target.checkoutPullRequest }
      : {}),
    ...(target.pullRequestReference !== undefined
      ? { pullRequestReference: target.pullRequestReference }
      : {}),
    createdAt: target.createdAt,
    prompt: normalizedPayload.prompt,
    records: normalizedPayload.context?.records ?? [],
    attachments: normalizedPayload.attachments,
    ...(normalizedPayload.modelSelection !== undefined && normalizedPayload.modelSelection !== null
      ? { modelSelection: normalizedPayload.modelSelection }
      : {}),
    ...(normalizedPayload.runtimeMode !== undefined && normalizedPayload.runtimeMode !== null
      ? { runtimeMode: normalizedPayload.runtimeMode }
      : {}),
    ...(normalizedPayload.interactionMode !== undefined &&
    normalizedPayload.interactionMode !== null
      ? { interactionMode: normalizedPayload.interactionMode }
      : {}),
    ...(syncUpdatedAtMs !== undefined ? { syncUpdatedAtMs } : {}),
    ...(syncOriginClientId !== undefined ? { syncOriginClientId } : {}),
    syncPayload: normalizedPayload,
  };
}

export function openSyncedNewChatDraft(draft: SyncedNewChatDraft): void {
  const latest = syncedNewDraftsById.get(draft.draftId) ?? draft;
  const workspace = nitroDraftWorkspaceFields(latest);
  const nextDraft: NewChatDraft = {
    draftId: latest.draftId,
    threadId: latest.threadId,
    environmentId: latest.environmentId,
    projectId: latest.projectId,
    workspaceMode: workspace.workspaceMode,
    baseBranch: latest.baseBranch,
    worktreePath: latest.worktreePath,
    startFromOrigin: workspace.startFromOrigin,
    repositories: latest.repositories,
    ...(latest.pullRequestReference !== undefined
      ? { pullRequestReference: latest.pullRequestReference }
      : {}),
  };
  runWithNitroComposerDraftSyncSuppressed(() => {
    appAtomRegistry.set(newChatDraftAtom, nextDraft);
    const key = scopedThreadKey(scopeThreadRef(latest.environmentId, latest.threadId));
    const localDraft = appAtomRegistry.get(composerDraftsAtom).drafts[key];
    const localIsCurrent =
      localDraft?.newTarget?.draftId === latest.draftId &&
      (localDraft.syncUpdatedAtMs ?? 0) >= (latest.syncUpdatedAtMs ?? 0);
    if (localIsCurrent) {
      return;
    }
    applyRemoteComposerDraft(key, {
      text: latest.prompt,
      records: latest.records,
      newTarget: syncedNewDraftToTarget(latest),
      ...(latest.syncUpdatedAtMs !== undefined ? { syncUpdatedAtMs: latest.syncUpdatedAtMs } : {}),
      ...(latest.syncOriginClientId !== undefined
        ? { syncOriginClientId: latest.syncOriginClientId }
        : {}),
      ...(latest.syncPayload !== undefined ? { syncPayload: latest.syncPayload } : {}),
    });
    applyRemoteNitroAttachments(key, latest.environmentId, latest.attachments);
    applyRemoteComposerSettings(
      { environmentId: latest.environmentId, threadId: latest.threadId },
      {
        ...(latest.modelSelection !== undefined ? { modelSelection: latest.modelSelection } : {}),
        ...(latest.runtimeMode !== undefined ? { runtimeMode: latest.runtimeMode } : {}),
        ...(latest.interactionMode !== undefined
          ? { interactionMode: latest.interactionMode }
          : {}),
      },
    );
  });
}

const syncedNewDraftsById = new Map<string, SyncedNewChatDraft>();

function publishSyncedNewDraftsAtom(): void {
  const sorted = Array.from(syncedNewDraftsById.values()).sort((left, right) =>
    right.createdAt.localeCompare(left.createdAt),
  );
  appAtomRegistry.set(syncedNewChatDraftsAtom, sorted);
}

function clearLocalNitroNewDraft(
  draftId: string,
  fallbackRef?: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
): void {
  runWithNitroComposerDraftSyncSuppressed(() => {
    const targets = new Map<
      string,
      { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }
    >();
    const activeNew = appAtomRegistry.get(newChatDraftAtom);
    const activeMatches =
      activeNew !== null && (activeNew.draftId ?? activeNew.threadId) === draftId;
    if (activeMatches && activeNew.environmentId !== null) {
      const key = scopedThreadKey(scopeThreadRef(activeNew.environmentId, activeNew.threadId));
      targets.set(key, { environmentId: activeNew.environmentId, threadId: activeNew.threadId });
    }
    for (const [key, draft] of Object.entries(appAtomRegistry.get(composerDraftsAtom).drafts)) {
      if (draft.newTarget?.draftId === draftId) {
        targets.set(key, {
          environmentId: draft.newTarget.environmentId,
          threadId: draft.newTarget.threadId,
        });
      }
    }
    if (fallbackRef !== undefined) {
      const key = scopedThreadKey(scopeThreadRef(fallbackRef.environmentId, fallbackRef.threadId));
      if (
        appAtomRegistry.get(composerDraftsAtom).drafts[key] !== undefined ||
        appAtomRegistry.get(composerDraftAttachmentsAtom)[key] !== undefined
      ) {
        targets.set(key, fallbackRef);
      }
    }
    for (const [key, ref] of targets) {
      applyRemoteComposerDraft(key, null);
      clearRemoteNitroAttachments(key, ref.environmentId);
      applyRemoteComposerSettings(ref, {});
      setRemoteReviewComments(ref, []);
    }
    if (activeMatches) {
      const nextId = randomUUID();
      appAtomRegistry.set(newChatDraftAtom, {
        draftId: nextId,
        threadId: ThreadId.make(nextId),
        environmentId: activeNew.environmentId,
        projectId: activeNew.projectId,
        workspaceMode: activeNew.workspaceMode,
        baseBranch: activeNew.baseBranch,
        worktreePath: null,
        startFromOrigin: activeNew.startFromOrigin,
        repositories: activeNew.repositories,
      });
    }
  });
}

export function applyRemoteComposerDraftRecordsToNitroStore(
  records: ReadonlyArray<SyncedComposerDraftRecord>,
): void {
  if (records.length === 0) return;
  runWithNitroComposerDraftSyncSuppressed(() => {
    let newDraftsChanged = false;

    for (const record of records) {
      if (record.kind === "new") {
        const draftId = record.draftKey.startsWith("new:")
          ? record.draftKey.slice("new:".length)
          : record.draftKey;
        if (record.deletedAtMs !== null) {
          const existingSynced = syncedNewDraftsById.get(draftId);
          const activeNew = appAtomRegistry.get(newChatDraftAtom);
          const activeOwnedByOtherEnv =
            activeNew !== null &&
            (activeNew.draftId ?? activeNew.threadId) === draftId &&
            activeNew.environmentId !== null &&
            activeNew.environmentId !== record.environmentId;
          if (
            (existingSynced !== undefined &&
              existingSynced.environmentId !== record.environmentId) ||
            activeOwnedByOtherEnv
          ) {
            continue;
          }
          if (syncedNewDraftsById.delete(draftId)) {
            newDraftsChanged = true;
          }
          clearLocalNitroNewDraft(draftId, {
            environmentId: record.environmentId,
            threadId: record.threadId,
          });
          continue;
        }

        const payload = record.payload;
        const target = payload?.newTarget;
        if (payload === null || target === undefined) continue;
        const synced = syncedNewChatDraftFromPayload(
          payload,
          target,
          record.updatedAtMs,
          record.originClientId,
        );
        if (!Equal.equals(syncedNewDraftsById.get(draftId), synced)) {
          syncedNewDraftsById.set(draftId, synced);
          newDraftsChanged = true;
        }
        const activeNew = appAtomRegistry.get(newChatDraftAtom);
        const key = scopedThreadKey(scopeThreadRef(target.environmentId, target.threadId));
        const isActiveNew =
          activeNew !== null && (activeNew.draftId ?? activeNew.threadId) === draftId;
        const staleLocalKeys: Array<{
          readonly key: string;
          readonly environmentId: EnvironmentId;
          readonly threadId: ThreadId;
        }> = [];
        let hasLocalDraft = false;
        for (const [existingKey, existingDraft] of Object.entries(
          appAtomRegistry.get(composerDraftsAtom).drafts,
        )) {
          if (existingDraft.newTarget?.draftId !== draftId) continue;
          hasLocalDraft = true;
          if (existingKey !== key) {
            staleLocalKeys.push({
              key: existingKey,
              environmentId: existingDraft.newTarget.environmentId,
              threadId: existingDraft.newTarget.threadId,
            });
          }
        }
        if (isActiveNew && activeNew.environmentId !== null) {
          const previousKey = scopedThreadKey(
            scopeThreadRef(activeNew.environmentId, activeNew.threadId),
          );
          if (previousKey !== key && !staleLocalKeys.some((entry) => entry.key === previousKey)) {
            staleLocalKeys.push({
              key: previousKey,
              environmentId: activeNew.environmentId,
              threadId: activeNew.threadId,
            });
          }
        }
        for (const stale of staleLocalKeys) {
          applyRemoteComposerDraft(stale.key, null);
          clearRemoteNitroAttachments(stale.key, stale.environmentId);
          applyRemoteComposerSettings(
            { environmentId: stale.environmentId, threadId: stale.threadId },
            {},
          );
          setRemoteReviewComments(
            { environmentId: stale.environmentId, threadId: stale.threadId },
            [],
          );
        }
        if (isActiveNew) {
          const workspace = nitroDraftWorkspaceFields(synced);
          appAtomRegistry.set(newChatDraftAtom, {
            draftId,
            threadId: target.threadId,
            environmentId: target.environmentId,
            projectId: target.projectId,
            workspaceMode: workspace.workspaceMode,
            baseBranch: target.branch,
            worktreePath: target.worktreePath,
            startFromOrigin: workspace.startFromOrigin,
            repositories: target.worktreeRepositories ?? null,
            ...(target.pullRequestReference !== undefined
              ? { pullRequestReference: target.pullRequestReference }
              : {}),
          });
        }
        if (isActiveNew || hasLocalDraft) {
          applyRemoteComposerDraft(key, {
            text: synced.prompt,
            records: synced.records,
            newTarget: target,
            syncUpdatedAtMs: record.updatedAtMs,
            syncOriginClientId: record.originClientId,
            ...(synced.syncPayload !== undefined ? { syncPayload: synced.syncPayload } : {}),
          });
          applyRemoteNitroAttachments(key, target.environmentId, synced.attachments);
          applyRemoteComposerSettings(
            { environmentId: target.environmentId, threadId: target.threadId },
            {
              ...(synced.modelSelection !== undefined
                ? { modelSelection: synced.modelSelection }
                : {}),
              ...(synced.runtimeMode !== undefined ? { runtimeMode: synced.runtimeMode } : {}),
              ...(synced.interactionMode !== undefined
                ? { interactionMode: synced.interactionMode }
                : {}),
            },
          );
          setRemoteReviewComments(
            { environmentId: target.environmentId, threadId: target.threadId },
            [],
          );
        }
        continue;
      }

      const threadKey = scopedThreadKey(scopeThreadRef(record.environmentId, record.threadId));
      if (record.deletedAtMs !== null) {
        applyRemoteComposerDraft(threadKey, null);
        clearRemoteNitroAttachments(threadKey, record.environmentId);
        applyRemoteComposerSettings(
          { environmentId: record.environmentId, threadId: record.threadId },
          {},
        );
        setRemoteReviewComments(
          { environmentId: record.environmentId, threadId: record.threadId },
          [],
        );
        setFreshSessionPending(threadKey, false);
        continue;
      }
      const payload = record.payload;
      if (payload === null) continue;
      const normalizedPayload = normalizeSyncedNitroPayload(payload);
      applyRemoteComposerDraft(threadKey, {
        text: normalizedPayload.prompt,
        records: normalizedPayload.context?.records ?? [],
        syncUpdatedAtMs: record.updatedAtMs,
        syncOriginClientId: record.originClientId,
        syncPayload: normalizedPayload,
      });
      applyRemoteNitroAttachments(threadKey, record.environmentId, normalizedPayload.attachments);
      applyRemoteComposerSettings(
        { environmentId: record.environmentId, threadId: record.threadId },
        {
          ...(payload.modelSelection !== undefined && payload.modelSelection !== null
            ? { modelSelection: payload.modelSelection }
            : {}),
          ...(payload.runtimeMode !== undefined && payload.runtimeMode !== null
            ? { runtimeMode: payload.runtimeMode }
            : {}),
          ...(payload.interactionMode !== undefined && payload.interactionMode !== null
            ? { interactionMode: payload.interactionMode }
            : {}),
        },
      );
      setRemoteReviewComments(
        { environmentId: record.environmentId, threadId: record.threadId },
        [],
      );
      setFreshSessionPending(threadKey, payload.freshContext === true);
    }
    if (newDraftsChanged) {
      publishSyncedNewDraftsAtom();
    }
  });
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

interface NitroSnapshotEntry {
  readonly nitroKey: string;
  readonly draftKey: SyncedComposerDraftKey;
  readonly kind: "thread" | "new";
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly payload: SyncedComposerDraftPayload;
  readonly pendingAttachmentSignature: string;
  readonly syncUpdatedAtMs?: number;
  readonly syncOriginClientId?: string;
  readonly syncPayload?: SyncedComposerDraftPayload;
}

let activeCoordinator: ComposerDraftSyncCoordinator | null = null;
const knownActiveByDraftKey = new Map<SyncedComposerDraftKey, NitroSnapshotEntry>();

const NITRO_PENDING_TOMBSTONES_FILE = "composer-draft-pending-tombstones.json";
const NitroPendingTombstonesJson = Schema.fromJsonString(Schema.Array(SyncedComposerDraftRecord));
const decodeNitroPendingTombstones = Schema.decodeUnknownOption(NitroPendingTombstonesJson);
const encodeNitroPendingTombstones = Schema.encodeSync(NitroPendingTombstonesJson);
let nitroPendingTombstonesWriteChain: Promise<void> = Promise.resolve();

async function loadNitroPendingTombstones(): Promise<ReadonlyArray<SyncedComposerDraftRecord>> {
  try {
    const raw = await t3Platform().readCacheFile(NITRO_PENDING_TOMBSTONES_FILE);
    if (raw === undefined) return [];
    const decoded = decodeNitroPendingTombstones(raw);
    if (Option.isNone(decoded)) return [];
    const cutoff = Date.now() - COMPOSER_DRAFT_TOMBSTONE_TTL_MS;
    return decoded.value.filter(
      (record) => record.deletedAtMs !== null && record.deletedAtMs >= cutoff,
    );
  } catch {
    return [];
  }
}

function saveNitroPendingTombstones(tombstones: ReadonlyArray<SyncedComposerDraftRecord>): void {
  const encoded = encodeNitroPendingTombstones(tombstones);
  nitroPendingTombstonesWriteChain = nitroPendingTombstonesWriteChain
    .then(() => t3Platform().writeCacheFile(NITRO_PENDING_TOMBSTONES_FILE, encoded))
    .catch(() => undefined);
}

export function snapshotNitroDrafts(): Map<SyncedComposerDraftKey, NitroSnapshotEntry> {
  const { drafts } = appAtomRegistry.get(composerDraftsAtom);
  const attachmentsByKey = appAtomRegistry.get(composerDraftAttachmentsAtom);
  const activeNew = appAtomRegistry.get(newChatDraftAtom);
  const activeNewKey =
    activeNew !== null && activeNew.environmentId !== null
      ? scopedThreadKey(scopeThreadRef(activeNew.environmentId, activeNew.threadId))
      : null;

  const entries = new Map<SyncedComposerDraftKey, NitroSnapshotEntry>();

  const pendingCommentRefs = readPendingReviewCommentRefs();
  const allKeys = new Set([
    ...Object.keys(drafts),
    ...Object.keys(attachmentsByKey),
    ...pendingCommentRefs.map(([k]) => k),
  ]);
  for (const key of allKeys) {
    if (isQueuedEditDraftKey(key)) continue;
    const draft = drafts[key] ?? { text: "", records: [] };
    const keyRef =
      activeNew !== null && activeNewKey === key && activeNew.environmentId !== null
        ? { environmentId: activeNew.environmentId, threadId: activeNew.threadId }
        : draft.newTarget !== undefined
          ? { environmentId: draft.newTarget.environmentId, threadId: draft.newTarget.threadId }
          : parseScopedThreadKey(key);
    const localAttachments = attachmentsByKey[key]?.attachments ?? [];
    const attachments =
      keyRef !== null ? serializeNitroAttachments(localAttachments, keyRef.environmentId) : [];
    const pendingAttachmentSignature =
      keyRef !== null
        ? localAttachments
            .filter(
              (attachment) =>
                attachment.uploadedAttachmentId === undefined ||
                attachment.uploadEnvironmentId !== keyRef.environmentId,
            )
            .map((attachment) => `${attachment.kind}:${attachment.id}`)
            .join("\0")
        : "";
    const pendingComments =
      keyRef !== null ? appAtomRegistry.get(pendingReviewCommentsAtom(keyRef)) : [];
    if (
      draft.text.trim().length === 0 &&
      draft.records.length === 0 &&
      attachments.length === 0 &&
      pendingAttachmentSignature.length === 0 &&
      pendingComments.length === 0
    ) {
      continue;
    }
    const missingCommentRefs = pendingComments
      .map((comment) => comment.reference)
      .filter((reference) => !draft.text.includes(reference));
    const prompt =
      missingCommentRefs.length === 0
        ? draft.text
        : [draft.text, ...missingCommentRefs].filter((part) => part.length > 0).join("\n\n");
    const seenRecordIds = new Set(draft.records.map((record) => record.contextId));
    const mergedRecords = rebindSyncedComposerContextRecords(
      [
        ...draft.records,
        ...pendingComments
          .map((comment) => comment.record)
          .filter((record) => !seenRecordIds.has(record.contextId)),
      ],
      attachments,
    );
    const context =
      mergedRecords.length > 0 ? { version: 1 as const, records: mergedRecords } : undefined;
    if (activeNew !== null && activeNewKey === key) {
      if (activeNew.environmentId === null || activeNew.projectId === null) {
        continue;
      }
      const draftId = activeNew.draftId ?? activeNew.threadId;
      const existingSynced = syncedNewDraftsById.get(draftId);
      const settings = appAtomRegistry.get(
        composerSettingsAtom({
          environmentId: activeNew.environmentId,
          threadId: activeNew.threadId,
        }),
      );
      const defaults = resolveNitroProjectWorkspaceDefaults(
        activeNew.environmentId,
        activeNew.projectId,
      );
      const workspaceExplicit =
        activeNew.workspaceMode !== null ||
        activeNew.startFromOrigin !== null ||
        activeNew.baseBranch !== null ||
        activeNew.worktreePath != null ||
        activeNew.pullRequestReference !== undefined ||
        activeNew.repositories !== null;
      const draftKey = newThreadDraftKey(draftId);
      entries.set(draftKey, {
        nitroKey: key,
        draftKey,
        kind: "new",
        environmentId: activeNew.environmentId,
        threadId: activeNew.threadId,
        pendingAttachmentSignature,
        ...(draft.syncUpdatedAtMs !== undefined ? { syncUpdatedAtMs: draft.syncUpdatedAtMs } : {}),
        ...(draft.syncOriginClientId !== undefined
          ? { syncOriginClientId: draft.syncOriginClientId }
          : {}),
        ...(draft.syncPayload !== undefined ? { syncPayload: draft.syncPayload } : {}),
        payload: {
          kind: "new",
          newTarget: (() => {
            const sourceTarget =
              draft.newTarget?.environmentId === activeNew.environmentId &&
              draft.newTarget?.projectId === activeNew.projectId
                ? draft.newTarget
                : undefined;
            const sourceSynced =
              existingSynced?.environmentId === activeNew.environmentId &&
              existingSynced?.projectId === activeNew.projectId
                ? existingSynced
                : undefined;
            const logicalProjectKey =
              sourceTarget?.logicalProjectKey ?? sourceSynced?.logicalProjectKey;
            const repositoryKey = sourceTarget?.repositoryKey ?? sourceSynced?.repositoryKey;
            const environmentSelection =
              sourceTarget?.environmentSelection ?? sourceSynced?.environmentSelection;
            const loadBalancedEnvironmentId =
              sourceTarget?.loadBalancedEnvironmentId !== undefined
                ? sourceTarget.loadBalancedEnvironmentId
                : sourceSynced?.loadBalancedEnvironmentId;
            const checkoutPullRequest =
              sourceTarget?.checkoutPullRequest ?? sourceSynced?.checkoutPullRequest;
            return {
              draftId,
              threadId: activeNew.threadId,
              environmentId: activeNew.environmentId,
              projectId: activeNew.projectId,
              ...(logicalProjectKey !== undefined ? { logicalProjectKey } : {}),
              ...(repositoryKey !== undefined ? { repositoryKey } : {}),
              createdAt:
                draft.newTarget?.createdAt ?? existingSynced?.createdAt ?? new Date().toISOString(),
              ...(environmentSelection !== undefined ? { environmentSelection } : {}),
              ...(loadBalancedEnvironmentId !== undefined ? { loadBalancedEnvironmentId } : {}),
              envMode: activeNew.worktreePath
                ? "worktree"
                : (activeNew.workspaceMode ?? defaults.workspaceMode),
              branch: activeNew.baseBranch,
              worktreePath: activeNew.worktreePath ?? null,
              startFromOrigin: activeNew.startFromOrigin ?? defaults.startFromOrigin,
              ...(workspaceExplicit ? { workspaceExplicit: true } : {}),
              ...(checkoutPullRequest !== undefined &&
              (activeNew.baseBranch === null || activeNew.baseBranch === checkoutPullRequest.branch)
                ? { checkoutPullRequest }
                : {}),
              ...(activeNew.pullRequestReference !== undefined
                ? { pullRequestReference: activeNew.pullRequestReference }
                : {}),
              ...(activeNew.repositories !== null
                ? { worktreeRepositories: [...activeNew.repositories] }
                : {}),
            };
          })(),
          prompt,
          attachments: [...attachments],
          ...(context !== undefined ? { context } : {}),
          ...(settings.modelSelection !== undefined
            ? { modelSelection: settings.modelSelection, modelSelectionExplicit: true }
            : {}),
          ...(settings.runtimeMode !== undefined ? { runtimeMode: settings.runtimeMode } : {}),
          ...(settings.interactionMode !== undefined
            ? { interactionMode: settings.interactionMode }
            : {}),
        },
      });
      continue;
    }

    if (draft.newTarget !== undefined) {
      const target = draft.newTarget;
      const draftKey = newThreadDraftKey(target.draftId);
      const settings = appAtomRegistry.get(
        composerSettingsAtom({
          environmentId: target.environmentId,
          threadId: target.threadId,
        }),
      );
      entries.set(draftKey, {
        nitroKey: key,
        draftKey,
        kind: "new",
        environmentId: target.environmentId,
        threadId: target.threadId,
        pendingAttachmentSignature,
        ...(draft.syncUpdatedAtMs !== undefined ? { syncUpdatedAtMs: draft.syncUpdatedAtMs } : {}),
        ...(draft.syncOriginClientId !== undefined
          ? { syncOriginClientId: draft.syncOriginClientId }
          : {}),
        ...(draft.syncPayload !== undefined ? { syncPayload: draft.syncPayload } : {}),
        payload: {
          kind: "new",
          newTarget: target,
          prompt,
          attachments: [...attachments],
          ...(context !== undefined ? { context } : {}),
          ...(settings.modelSelection !== undefined
            ? { modelSelection: settings.modelSelection, modelSelectionExplicit: true }
            : {}),
          ...(settings.runtimeMode !== undefined ? { runtimeMode: settings.runtimeMode } : {}),
          ...(settings.interactionMode !== undefined
            ? { interactionMode: settings.interactionMode }
            : {}),
        },
      });
      continue;
    }

    const ref = parseScopedThreadKey(key);
    if (ref === null) continue;
    const settings = appAtomRegistry.get(
      composerSettingsAtom({ environmentId: ref.environmentId, threadId: ref.threadId }),
    );
    const threadDetail = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref));
    const threadShell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
    const inheritedInteractionMode =
      threadDetail?.projection.thread.interactionMode ?? threadShell?.interactionMode;
    const effectiveInteractionMode =
      settings.interactionMode ??
      (inheritedInteractionMode !== undefined && inheritedInteractionMode !== "default"
        ? inheritedInteractionMode
        : undefined);
    const draftKey = existingThreadDraftKey(ref.environmentId, ref.threadId);
    entries.set(draftKey, {
      nitroKey: key,
      draftKey,
      kind: "thread",
      environmentId: ref.environmentId,
      threadId: ref.threadId,
      pendingAttachmentSignature,
      ...(draft.syncUpdatedAtMs !== undefined ? { syncUpdatedAtMs: draft.syncUpdatedAtMs } : {}),
      ...(draft.syncOriginClientId !== undefined
        ? { syncOriginClientId: draft.syncOriginClientId }
        : {}),
      ...(draft.syncPayload !== undefined ? { syncPayload: draft.syncPayload } : {}),
      payload: {
        kind: "thread",
        threadTarget: { environmentId: ref.environmentId, threadId: ref.threadId },
        prompt,
        attachments: [...attachments],
        ...(context !== undefined ? { context } : {}),
        ...(settings.modelSelection !== undefined
          ? { modelSelection: settings.modelSelection, modelSelectionExplicit: true }
          : {}),
        ...(settings.runtimeMode !== undefined ? { runtimeMode: settings.runtimeMode } : {}),
        ...(effectiveInteractionMode !== undefined
          ? { interactionMode: effectiveInteractionMode }
          : {}),
        ...(appAtomRegistry.get(freshSessionAtom(key)) ? { freshContext: true } : {}),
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
  let newDraftsChanged = false;
  for (const [draftKey, next] of current) {
    const prev = knownActiveByDraftKey.get(draftKey);
    if (
      prev !== undefined &&
      prev.environmentId === next.environmentId &&
      prev.threadId === next.threadId &&
      Equal.equals(prev.payload, next.payload) &&
      prev.pendingAttachmentSignature === next.pendingAttachmentSignature
    ) {
      continue;
    }
    if (prev !== undefined && prev.environmentId !== next.environmentId) {
      coordinator.publishLocalTombstone({
        draftKey: prev.draftKey,
        kind: prev.kind,
        environmentId: prev.environmentId,
        threadId: prev.threadId,
        reason: "deleted",
      });
    }
    const record = coordinator.publishLocalEdit({
      draftKey: next.draftKey,
      kind: next.kind,
      environmentId: next.environmentId,
      threadId: next.threadId,
      payload: next.payload,
    });
    knownActiveByDraftKey.set(draftKey, {
      ...next,
      syncUpdatedAtMs: record.updatedAtMs,
      syncOriginClientId: record.originClientId,
      syncPayload: next.payload,
    });
    stampNitroComposerDraftSyncRevision(
      next.nitroKey,
      record.updatedAtMs,
      record.originClientId,
      next.payload,
      next.payload.kind === "new" ? next.payload.newTarget : undefined,
    );
    if (next.payload.kind === "new" && next.payload.newTarget !== undefined) {
      const synced = syncedNewChatDraftFromPayload(
        next.payload,
        next.payload.newTarget,
        record.updatedAtMs,
        record.originClientId,
      );
      if (!Equal.equals(syncedNewDraftsById.get(synced.draftId), synced)) {
        syncedNewDraftsById.set(synced.draftId, synced);
        newDraftsChanged = true;
      }
    }
  }
  for (const [draftKey, prev] of Array.from(knownActiveByDraftKey.entries())) {
    if (current.has(draftKey)) continue;
    knownActiveByDraftKey.delete(draftKey);
    if (
      prev.payload.kind === "new" &&
      prev.payload.newTarget !== undefined &&
      syncedNewDraftsById.delete(prev.payload.newTarget.draftId)
    ) {
      newDraftsChanged = true;
    }
    coordinator.publishLocalTombstone({
      draftKey: prev.draftKey,
      kind: prev.kind,
      environmentId: prev.environmentId,
      threadId: prev.threadId,
      reason: "deleted",
    });
  }
  if (newDraftsChanged) {
    publishSyncedNewDraftsAtom();
  }
}
function replaceNewDraftPayloadThreadId(
  payload: SyncedComposerDraftPayload,
  nextThreadId: ThreadId,
): SyncedComposerDraftPayload {
  return payload.kind === "new" && payload.newTarget !== undefined
    ? {
        ...payload,
        newTarget: {
          ...payload.newTarget,
          threadId: nextThreadId,
        },
      }
    : payload;
}

function reassignSurvivingNewDraftThreadId(input: {
  readonly coordinator: ComposerDraftSyncCoordinator;
  readonly draftId: string;
  readonly environmentId: EnvironmentId;
  readonly launchedThreadId: ThreadId;
}): void {
  const { coordinator, draftId, environmentId, launchedThreadId } = input;
  const draftKey = newThreadDraftKey(draftId);
  const oldRef = { environmentId, threadId: launchedThreadId };
  const oldKey = scopedThreadKey(scopeThreadRef(environmentId, launchedThreadId));
  const activeNew = appAtomRegistry.get(newChatDraftAtom);
  const activeMatchesOld =
    activeNew !== null &&
    (activeNew.draftId ?? activeNew.threadId) === draftId &&
    activeNew.environmentId === environmentId &&
    activeNew.threadId === launchedThreadId;
  const syncedNew = syncedNewDraftsById.get(draftId);
  const syncedMatchesOld =
    syncedNew !== undefined &&
    syncedNew.environmentId === environmentId &&
    syncedNew.threadId === launchedThreadId;
  const localDraft = appAtomRegistry.get(composerDraftsAtom).drafts[oldKey];
  const localMatchesOld =
    localDraft !== undefined && (localDraft.newTarget?.draftId === draftId || activeMatchesOld);
  const engineRecord = coordinator.engine.getRecord(environmentId, draftKey);
  const engineMatchesOld =
    engineRecord !== undefined &&
    engineRecord.deletedAtMs === null &&
    engineRecord.payload?.kind === "new" &&
    engineRecord.payload.newTarget !== undefined &&
    engineRecord.payload.newTarget.environmentId === environmentId &&
    engineRecord.payload.newTarget.threadId === launchedThreadId;

  if (!activeMatchesOld && !syncedMatchesOld && !localMatchesOld && !engineMatchesOld) {
    return;
  }

  const existingAlternativeThreadId =
    activeNew !== null &&
    (activeNew.draftId ?? activeNew.threadId) === draftId &&
    activeNew.environmentId === environmentId &&
    activeNew.threadId !== launchedThreadId
      ? activeNew.threadId
      : syncedNew !== undefined &&
          syncedNew.environmentId === environmentId &&
          syncedNew.threadId !== launchedThreadId
        ? syncedNew.threadId
        : undefined;
  const nextThreadId = existingAlternativeThreadId ?? ThreadId.make(randomUUID());
  const nextRef = { environmentId, threadId: nextThreadId };
  const nextKey = scopedThreadKey(scopeThreadRef(environmentId, nextThreadId));

  runWithNitroComposerDraftSyncSuppressed(() => {
    if (localMatchesOld && localDraft !== undefined) {
      applyRemoteComposerDraft(nextKey, {
        ...localDraft,
        ...(localDraft.newTarget !== undefined
          ? { newTarget: { ...localDraft.newTarget, threadId: nextThreadId } }
          : {}),
        ...(localDraft.syncPayload !== undefined
          ? { syncPayload: replaceNewDraftPayloadThreadId(localDraft.syncPayload, nextThreadId) }
          : {}),
      });
      applyRemoteComposerDraft(oldKey, null);
    }
    if (localMatchesOld || activeMatchesOld || syncedMatchesOld) {
      const oldAttachments =
        appAtomRegistry.get(composerDraftAttachmentsAtom)[oldKey]?.attachments ?? [];
      if (oldAttachments.length > 0) {
        setRemoteDraftAttachments(nextKey, environmentId, oldAttachments);
        setRemoteDraftAttachments(oldKey, environmentId, []);
      }
      const oldSettings = appAtomRegistry.get(composerSettingsAtom(oldRef));
      if (
        oldSettings.modelSelection !== undefined ||
        oldSettings.runtimeMode !== undefined ||
        oldSettings.interactionMode !== undefined
      ) {
        applyRemoteComposerSettings(nextRef, oldSettings);
        applyRemoteComposerSettings(oldRef, {});
      }
      const oldComments = appAtomRegistry.get(pendingReviewCommentsAtom(oldRef));
      if (oldComments.length > 0) {
        setRemoteReviewComments(nextRef, oldComments);
        setRemoteReviewComments(oldRef, []);
      }
    }
    if (activeMatchesOld && activeNew !== null) {
      appAtomRegistry.set(newChatDraftAtom, {
        ...activeNew,
        threadId: nextThreadId,
      });
    }
    if (syncedMatchesOld && syncedNew !== undefined) {
      syncedNewDraftsById.set(draftId, {
        ...syncedNew,
        threadId: nextThreadId,
        ...(syncedNew.syncPayload !== undefined
          ? { syncPayload: replaceNewDraftPayloadThreadId(syncedNew.syncPayload, nextThreadId) }
          : {}),
      });
      publishSyncedNewDraftsAtom();
    }
  });

  const snapshotEntry = snapshotNitroDrafts().get(draftKey);
  if (snapshotEntry !== undefined) {
    const record = coordinator.publishLocalEdit({
      draftKey: snapshotEntry.draftKey,
      kind: snapshotEntry.kind,
      environmentId: snapshotEntry.environmentId,
      threadId: snapshotEntry.threadId,
      payload: snapshotEntry.payload,
    });
    knownActiveByDraftKey.set(draftKey, {
      ...snapshotEntry,
      syncUpdatedAtMs: record.updatedAtMs,
      syncOriginClientId: record.originClientId,
      syncPayload: snapshotEntry.payload,
    });
    stampNitroComposerDraftSyncRevision(
      snapshotEntry.nitroKey,
      record.updatedAtMs,
      record.originClientId,
      snapshotEntry.payload,
      snapshotEntry.payload.kind === "new" ? snapshotEntry.payload.newTarget : undefined,
    );
    if (snapshotEntry.payload.kind === "new" && snapshotEntry.payload.newTarget !== undefined) {
      syncedNewDraftsById.set(
        draftId,
        syncedNewChatDraftFromPayload(
          snapshotEntry.payload,
          snapshotEntry.payload.newTarget,
          record.updatedAtMs,
          record.originClientId,
        ),
      );
      publishSyncedNewDraftsAtom();
    }
    coordinator.flushNow();
    return;
  }

  const basePayload = syncedNew?.syncPayload ?? engineRecord?.payload;
  if (
    basePayload !== undefined &&
    basePayload !== null &&
    basePayload.kind === "new" &&
    basePayload.newTarget !== undefined
  ) {
    const nextPayload = replaceNewDraftPayloadThreadId(basePayload, nextThreadId);
    if (nextPayload.kind === "new" && nextPayload.newTarget !== undefined) {
      const record = coordinator.publishLocalEdit({
        draftKey,
        kind: "new",
        environmentId,
        threadId: nextThreadId,
        payload: nextPayload,
      });
      syncedNewDraftsById.set(
        draftId,
        syncedNewChatDraftFromPayload(
          nextPayload,
          nextPayload.newTarget,
          record.updatedAtMs,
          record.originClientId,
        ),
      );
      publishSyncedNewDraftsAtom();
      coordinator.flushNow();
    }
  }
}

export function deleteSyncedNewChatDraft(draftId: string): void {
  const draftKey = newThreadDraftKey(draftId);
  const existing = syncedNewDraftsById.get(draftId);
  const tracked = knownActiveByDraftKey.get(draftKey);
  if (syncedNewDraftsById.delete(draftId)) {
    publishSyncedNewDraftsAtom();
  }
  knownActiveByDraftKey.delete(draftKey);
  clearLocalNitroNewDraft(
    draftId,
    existing !== undefined
      ? { environmentId: existing.environmentId, threadId: existing.threadId }
      : tracked !== undefined
        ? { environmentId: tracked.environmentId, threadId: tracked.threadId }
        : undefined,
  );
  const targetEnvId = existing?.environmentId ?? tracked?.environmentId;
  const targetThreadId = existing?.threadId ?? tracked?.threadId;
  if (targetEnvId !== undefined && targetThreadId !== undefined) {
    activeCoordinator?.publishLocalTombstone({
      draftKey,
      kind: "new",
      environmentId: targetEnvId,
      threadId: targetThreadId,
      reason: "deleted",
    });
  }
}

export function notifyNitroThreadDraftExecuted(
  ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  },
  expectedMaxUpdatedAtMs?: number,
): ConsumedComposerDraft | undefined {
  const coordinator = activeCoordinator;
  if (coordinator === null) return undefined;
  const key = scopedThreadKey(scopeThreadRef(ref.environmentId, ref.threadId));
  const localDraft = appAtomRegistry.get(composerDraftsAtom).drafts[key];
  const draftKey =
    localDraft?.newTarget !== undefined
      ? newThreadDraftKey(localDraft.newTarget.draftId)
      : existingThreadDraftKey(ref.environmentId, ref.threadId);
  const prev = knownActiveByDraftKey.get(draftKey);
  const existing = coordinator.engine.getRecord(ref.environmentId, draftKey);
  const currentUpdatedAtMs = Math.max(
    existing?.updatedAtMs ?? 0,
    prev?.syncUpdatedAtMs ?? 0,
    localDraft?.syncUpdatedAtMs ?? 0,
  );
  if (expectedMaxUpdatedAtMs !== undefined && currentUpdatedAtMs > expectedMaxUpdatedAtMs) {
    return undefined;
  }
  const maxUpdatedAtMs = expectedMaxUpdatedAtMs ?? currentUpdatedAtMs;
  knownActiveByDraftKey.delete(draftKey);
  coordinator.publishLocalTombstone({
    draftKey,
    kind: prev?.kind ?? (localDraft?.newTarget !== undefined ? "new" : "thread"),
    environmentId: ref.environmentId,
    threadId: ref.threadId,
    reason: "executed",
  });
  return { draftKey, maxUpdatedAtMs };
}

export function hydratePersistedNitroSyncPayloads(): void {
  const { drafts } = appAtomRegistry.get(composerDraftsAtom);
  runWithNitroComposerDraftSyncSuppressed(() => {
    for (const [key, draft] of Object.entries(drafts)) {
      if (isQueuedEditDraftKey(key) || draft.syncPayload === undefined) continue;
      const payload = draft.syncPayload;
      const draftKey =
        payload.kind === "new" && payload.newTarget !== undefined
          ? newThreadDraftKey(payload.newTarget.draftId)
          : payload.kind === "thread" && payload.threadTarget !== undefined
            ? existingThreadDraftKey(
                payload.threadTarget.environmentId,
                payload.threadTarget.threadId,
              )
            : null;
      if (draftKey === null || knownActiveByDraftKey.has(draftKey)) continue;
      const ref =
        payload.kind === "new" && payload.newTarget !== undefined
          ? {
              environmentId: payload.newTarget.environmentId,
              threadId: payload.newTarget.threadId,
            }
          : payload.threadTarget;
      if (ref === undefined) continue;
      const existingSettings = appAtomRegistry.get(composerSettingsAtom(ref));
      if (
        existingSettings.modelSelection === undefined &&
        existingSettings.runtimeMode === undefined &&
        existingSettings.interactionMode === undefined &&
        ((payload.modelSelection !== undefined && payload.modelSelection !== null) ||
          (payload.runtimeMode !== undefined && payload.runtimeMode !== null) ||
          (payload.interactionMode !== undefined && payload.interactionMode !== null))
      ) {
        applyRemoteComposerSettings(ref, {
          ...(payload.modelSelection !== undefined && payload.modelSelection !== null
            ? { modelSelection: payload.modelSelection }
            : {}),
          ...(payload.runtimeMode !== undefined && payload.runtimeMode !== null
            ? { runtimeMode: payload.runtimeMode }
            : {}),
          ...(payload.interactionMode !== undefined && payload.interactionMode !== null
            ? { interactionMode: payload.interactionMode }
            : {}),
        });
      }
      if (
        payload.kind === "thread" &&
        payload.freshContext === true &&
        !appAtomRegistry.get(freshSessionAtom(key))
      ) {
        setFreshSessionPending(key, true);
      }
      if (
        payload.attachments.length > 0 &&
        (appAtomRegistry.get(composerDraftAttachmentsAtom)[key]?.attachments.length ?? 0) === 0
      ) {
        applyRemoteNitroAttachments(key, ref.environmentId, payload.attachments);
      }
      if (
        payload.context !== undefined &&
        appAtomRegistry.get(pendingReviewCommentsAtom(ref)).length === 0
      ) {
        const existingRecordIds = new Set(draft.records.map((record) => record.contextId));
        const persistedPendingComments = payload.context.records.flatMap((record) => {
          if (
            "payload" in record ||
            record.kind !== "review-comment" ||
            existingRecordIds.has(record.contextId)
          ) {
            return [];
          }
          const reference = formatComposerContextReference(record);
          if (draft.text.includes(reference)) {
            return [];
          }
          return [{ reference, record }];
        });
        if (persistedPendingComments.length > 0) {
          setRemoteReviewComments(ref, persistedPendingComments);
        }
      }
    }
  });
}

export function didNitroDraftChangeWhileUploading(input: {
  readonly remoteDraftApplied: boolean;
  readonly submittedText: string;
  readonly submittedDraft: ComposerDraft;
  readonly currentDraft: ComposerDraft;
  readonly submittedAttachments: ReadonlyArray<DraftAttachment>;
  readonly currentAttachments: ReadonlyArray<DraftAttachment>;
  readonly uploadedReferences: ReadonlyArray<ChatAttachment>;
  readonly environmentId: EnvironmentId;
  readonly localOriginClientId?: string | null;
}): boolean {
  if (input.remoteDraftApplied) return true;
  if (input.currentDraft.text.trim() !== input.submittedText) return true;
  if (!Equal.equals(input.currentDraft.records, input.submittedDraft.records)) return true;

  if (input.currentAttachments.length !== input.submittedAttachments.length) return true;
  for (let index = 0; index < input.submittedAttachments.length; index += 1) {
    const submitted = input.submittedAttachments[index]!;
    const current = input.currentAttachments.find((candidate) => candidate.id === submitted.id);
    if (current === undefined) return true;
    const expectedUploadId = input.uploadedReferences[index]?.id ?? submitted.uploadedAttachmentId;
    if (
      current.uploadedAttachmentId !== undefined &&
      expectedUploadId !== undefined &&
      current.uploadedAttachmentId !== expectedUploadId
    ) {
      return true;
    }
    const expectedEnvId = submitted.uploadEnvironmentId ?? input.environmentId;
    if (
      current.uploadEnvironmentId !== undefined &&
      current.uploadEnvironmentId !== expectedEnvId
    ) {
      return true;
    }
  }

  const submittedUpdatedAtMs = input.submittedDraft.syncUpdatedAtMs;
  const currentUpdatedAtMs = input.currentDraft.syncUpdatedAtMs;
  const revisionChanged =
    (currentUpdatedAtMs ?? 0) > (submittedUpdatedAtMs ?? 0) ||
    (currentUpdatedAtMs !== undefined &&
      currentUpdatedAtMs === submittedUpdatedAtMs &&
      input.currentDraft.syncOriginClientId !== input.submittedDraft.syncOriginClientId);
  if (!revisionChanged) return false;

  // Allow revision advances caused solely by this send's own local upload completion.
  const originClientId = input.localOriginClientId ?? activeCoordinator?.originClientId ?? null;
  if (originClientId === null || input.currentDraft.syncOriginClientId !== originClientId) {
    return true;
  }
  const currentPayload = input.currentDraft.syncPayload;
  if (currentPayload === undefined) return true;
  const submittedPayload = input.submittedDraft.syncPayload;
  if (submittedPayload === undefined) {
    if (
      currentPayload.prompt.trim() !== input.submittedText ||
      (currentPayload.context?.records.length ?? 0) > 0 ||
      currentPayload.freshContext === true
    ) {
      return true;
    }
    return false;
  }
  return !Equal.equals(
    { ...submittedPayload, attachments: [] },
    { ...currentPayload, attachments: [] },
  );
}

export async function forgetSyncedNitroComposerDraftEnvironment(
  environmentId: EnvironmentId,
): Promise<void> {
  activeCoordinator?.forgetEnvironment(environmentId);
  for (const [draftKey, entry] of Array.from(knownActiveByDraftKey.entries())) {
    if (entry.environmentId === environmentId) {
      knownActiveByDraftKey.delete(draftKey);
    }
  }
  let newDraftsChanged = false;
  for (const [draftId, entry] of Array.from(syncedNewDraftsById.entries())) {
    if (entry.environmentId === environmentId) {
      syncedNewDraftsById.delete(draftId);
      newDraftsChanged = true;
    }
  }
  if (newDraftsChanged) {
    publishSyncedNewDraftsAtom();
  }
  runWithNitroComposerDraftSyncSuppressed(() => {
    const activeNew = appAtomRegistry.get(newChatDraftAtom);
    if (activeNew !== null && activeNew.environmentId === environmentId) {
      appAtomRegistry.set(newChatDraftAtom, null);
    }
    const keysToClear = new Map<
      string,
      { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }
    >();
    const drafts = appAtomRegistry.get(composerDraftsAtom).drafts;
    for (const [key, draft] of Object.entries(drafts)) {
      if (draft.newTarget?.environmentId === environmentId) {
        keysToClear.set(key, {
          environmentId,
          threadId: draft.newTarget.threadId,
        });
        continue;
      }
      const ref = parseScopedThreadKey(key);
      if (ref !== null && ref.environmentId === environmentId) {
        keysToClear.set(key, ref);
      }
    }
    for (const key of Object.keys(appAtomRegistry.get(composerDraftAttachmentsAtom))) {
      const ref = parseScopedThreadKey(key);
      if (ref !== null && ref.environmentId === environmentId) {
        keysToClear.set(key, ref);
      }
    }
    for (const [key, ref] of keysToClear) {
      clearRemoteNitroAttachments(key, ref.environmentId);
      applyRemoteComposerSettings(ref, {});
      setRemoteReviewComments(ref, []);
      setFreshSessionPending(key, false);
    }
  });
  if (activeCoordinator === null) {
    const persisted = await loadNitroPendingTombstones();
    const remaining = persisted.filter((record) => record.environmentId !== environmentId);
    if (remaining.length !== persisted.length) {
      saveNitroPendingTombstones(remaining);
      await nitroPendingTombstonesWriteChain;
    }
  }
}

onComposerDraftEnvironmentCleared(forgetSyncedNitroComposerDraftEnvironment);

export function startComposerDraftSync(): () => void {
  const originClientId = `mobile-nitro:${randomUUID()}`;
  const seedReadyAtom = Atom.make(false);
  const gatedTargetsAtom = Atom.make((get) =>
    get(seedReadyAtom) ? get(nitroComposerDraftSyncTargetsAtom) : [],
  );
  const coordinator = createComposerDraftSyncCoordinator({
    registry: appAtomRegistry,
    originClientId,
    targetsAtom: gatedTargetsAtom,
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
      knownActiveByDraftKey.clear();
      for (const [draftKey, entry] of snapshot) {
        knownActiveByDraftKey.set(draftKey, entry);
      }
    },
    onPendingTombstonesChange: saveNitroPendingTombstones,
  });
  activeCoordinator = coordinator;

  const syncHydratedNitroDrafts = () => {
    hydratePersistedNitroSyncPayloads();
    for (const [draftKey, entry] of snapshotNitroDrafts()) {
      if (!knownActiveByDraftKey.has(draftKey)) {
        knownActiveByDraftKey.set(draftKey, entry);
      }
    }
  };
  syncHydratedNitroDrafts();
  let hydratedSnapshotSynced = appAtomRegistry.get(composerDraftsAtom).ready;
  const unsubscribeHydrated = appAtomRegistry.subscribe(composerDraftsAtom, (next) => {
    if (!hydratedSnapshotSynced && next.ready) {
      hydratedSnapshotSynced = true;
      syncHydratedNitroDrafts();
    }
  });

  let disposed = false;
  void Promise.all([waitForComposerDraftsLoaded(), loadNitroPendingTombstones()])
    .then(([, pendingTombstones]) => {
      if (disposed || activeCoordinator !== coordinator) return;
      hydratePersistedNitroSyncPayloads();
      const initial = snapshotNitroDrafts();
      const seedRecords: SyncedComposerDraftRecord[] = [];
      let newDraftsChanged = false;
      let hasPreHydrationMergedLocalEdit = false;
      for (const [draftKey, entry] of initial) {
        const prev = knownActiveByDraftKey.get(draftKey);
        if (
          prev !== undefined &&
          prev.syncOriginClientId === coordinator.originClientId &&
          !Equal.equals(prev.payload, entry.payload)
        ) {
          hasPreHydrationMergedLocalEdit = true;
          continue;
        }
        knownActiveByDraftKey.set(draftKey, entry);
        if (entry.payload.kind === "new" && entry.payload.newTarget !== undefined) {
          const synced = syncedNewChatDraftFromPayload(
            entry.payload,
            entry.payload.newTarget,
            entry.syncUpdatedAtMs,
            entry.syncOriginClientId,
          );
          if (!syncedNewDraftsById.has(synced.draftId)) {
            syncedNewDraftsById.set(synced.draftId, synced);
            newDraftsChanged = true;
          }
        }
        const revisionMatchesPayload =
          entry.syncUpdatedAtMs !== undefined &&
          entry.syncPayload !== undefined &&
          Equal.equals(entry.payload, entry.syncPayload);
        seedRecords.push({
          draftKey: entry.draftKey,
          kind: entry.kind,
          environmentId: entry.environmentId,
          threadId: entry.threadId,
          updatedAtMs: revisionMatchesPayload ? entry.syncUpdatedAtMs : 0,
          originClientId: revisionMatchesPayload
            ? (entry.syncOriginClientId ?? "legacy")
            : "legacy",
          deletedAtMs: null,
          deletedReason: null,
          payload: entry.payload,
        });
      }
      if (newDraftsChanged) {
        publishSyncedNewDraftsAtom();
      }
      if (seedRecords.length > 0 || pendingTombstones.length > 0) {
        coordinator.seedLocal([...seedRecords, ...pendingTombstones]);
      }
      if (hasPreHydrationMergedLocalEdit) {
        handleLocalNitroChange();
      }
    })
    .catch(() => undefined)
    .finally(() => {
      if (!disposed && activeCoordinator === coordinator) {
        appAtomRegistry.set(seedReadyAtom, true);
      }
    });
  const unsubscribeDrafts = appAtomRegistry.subscribe(composerDraftsAtom, handleLocalNitroChange);
  const unsubscribeNewChat = appAtomRegistry.subscribe(newChatDraftAtom, handleLocalNitroChange);
  const unsubscribeAttachments = appAtomRegistry.subscribe(
    composerDraftAttachmentsAtom,
    handleLocalNitroChange,
  );
  const unsubscribeSettings = appAtomRegistry.subscribe(
    composerSettingsRevisionAtom,
    handleLocalNitroChange,
  );
  const unsubscribeFreshSession = appAtomRegistry.subscribe(
    freshSessionRevisionAtom,
    handleLocalNitroChange,
  );
  const unsubscribeReviewComments = appAtomRegistry.subscribe(
    pendingReviewCommentsRevisionAtom,
    handleLocalNitroChange,
  );
  const unsubscribeExecuted = onNewChatExecuted(
    ({ draftId, environmentId, threadId, expectedMaxUpdatedAtMs }) => {
      const draftKey = newThreadDraftKey(draftId);
      const prev = knownActiveByDraftKey.get(draftKey);
      const existing = coordinator.engine.getRecord(environmentId, draftKey);
      const syncedNew = syncedNewDraftsById.get(draftId);
      const drafts = appAtomRegistry.get(composerDraftsAtom).drafts;
      const localKey = scopedThreadKey(scopeThreadRef(environmentId, threadId));
      const localDraft = drafts[localKey];
      const syncedKey =
        syncedNew !== undefined
          ? scopedThreadKey(scopeThreadRef(syncedNew.environmentId, syncedNew.threadId))
          : undefined;
      const syncedLocalDraft = syncedKey !== undefined ? drafts[syncedKey] : undefined;
      const currentActiveUpdatedAtMs = Math.max(
        existing !== undefined && existing.deletedAtMs === null ? existing.updatedAtMs : 0,
        prev?.syncUpdatedAtMs ?? 0,
        syncedNew?.syncUpdatedAtMs ?? 0,
        localDraft?.syncUpdatedAtMs ?? 0,
        syncedLocalDraft?.syncUpdatedAtMs ?? 0,
      );
      if (
        expectedMaxUpdatedAtMs !== undefined &&
        currentActiveUpdatedAtMs > expectedMaxUpdatedAtMs
      ) {
        reassignSurvivingNewDraftThreadId({
          coordinator,
          draftId,
          environmentId,
          launchedThreadId: threadId,
        });
        return false;
      }
      knownActiveByDraftKey.delete(draftKey);
      if (syncedNewDraftsById.delete(draftId)) {
        publishSyncedNewDraftsAtom();
      }
      runWithNitroComposerDraftSyncSuppressed(() => {
        applyRemoteComposerDraft(localKey, null);
      });
      if (
        !(
          existing !== undefined &&
          existing.deletedAtMs !== null &&
          existing.deletedReason === "executed"
        )
      ) {
        coordinator.publishLocalTombstone({
          draftKey,
          kind: "new",
          environmentId,
          threadId,
          reason: "executed",
          promotedTo: { environmentId, threadId },
        });
      }
      return true;
    },
  );
  const unsubscribeAppState = onAppStateChange((state) => {
    if (state === "background" || state === "inactive") {
      coordinator.flushNow();
    }
  });

  return () => {
    disposed = true;
    unsubscribeHydrated();
    unsubscribeDrafts();
    unsubscribeNewChat();
    unsubscribeAttachments();
    unsubscribeSettings();
    unsubscribeFreshSession();
    unsubscribeReviewComments();
    unsubscribeExecuted();
    unsubscribeAppState();
    coordinator.dispose();
    if (activeCoordinator === coordinator) {
      activeCoordinator = null;
    }
    knownActiveByDraftKey.clear();
  };
}
