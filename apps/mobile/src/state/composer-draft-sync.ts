import { Directory, File, Paths } from "expo-file-system";
import { AppState } from "react-native";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  COMPOSER_DRAFT_TOMBSTONE_TTL_MS,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type OrchestrationMessageContext,
  type ProjectId,
  type SyncedComposerDraftAttachment,
  type SyncedComposerDraftKey,
  type SyncedComposerDraftPayload,
  SyncedComposerDraftRecord,
  ThreadId,
  type ThreadEnvMode,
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
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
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
import { invalidateComposerAttachmentUpload } from "./composer-attachment-uploads";
import { isNewTaskDraftKey, newTaskDraftKey } from "./new-task-draft-key";
import { projectHasThreadsAtom } from "./project-has-threads";
import { environmentProjects } from "./projects";
import { isQueuedEditDraftKey } from "./queued-edit-draft-key";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { environmentSession, sessionHasScope } from "./session";
import {
  type ComposerDraft,
  composerDraftsAtom,
  composerDraftsLoadedAtom,
  isMobileComposerDraftSyncSuppressed,
  markComposerDraftReset,
  onMobileDraftEnvironmentClear,
  onMobileDraftPendingSend,
  onMobileNewDraftExecuted,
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

function resolveMobileProjectWorkspaceDefaults(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): { readonly envMode: ThreadEnvMode; readonly startFromOrigin: boolean } {
  const serverConfig =
    appAtomRegistry.get(environmentServerConfigsAtom)?.get(environmentId) ?? null;
  const project =
    typeof environmentProjects.projectAtom === "function"
      ? appAtomRegistry.get(environmentProjects.projectAtom({ environmentId, projectId }))
      : null;
  const projectSettings = resolveProjectSettings(
    serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
    projectId,
    project,
    null,
  );
  const projectHasThreads =
    project !== null &&
    typeof projectHasThreadsAtom === "function" &&
    appAtomRegistry.get(projectHasThreadsAtom(project.environmentId)(project.id));
  const envMode: ThreadEnvMode =
    project !== null && isScratchProject(project, serverConfig?.scratchWorkspaceRoot)
      ? "local"
      : resolveNewThreadEnvMode({
          projectSettings,
          workspaceRoot: project?.workspaceRoot ?? null,
          newProjectsRoot: serverConfig?.newProjectsRoot,
          projectHasThreads,
        });
  return {
    envMode,
    startFromOrigin: projectSettings.settings.newWorktreesStartFromOrigin,
  };
}

function bindMobileSyncedContextAttachments(
  context: OrchestrationMessageContext | undefined,
  attachments: ReadonlyArray<SyncedComposerDraftAttachment>,
): OrchestrationMessageContext | undefined {
  if (context === undefined || attachments.length === 0) return context;
  const byId = new Map<
    string,
    {
      readonly attachmentId: string;
      readonly name: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
    }
  >();
  for (const attachment of attachments) {
    const bound = {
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
  let changed = false;
  const records = context.records.map((record) => {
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
  return changed ? { ...context, records } : context;
}

function rebindMobileHydratedContextAttachments(
  context: OrchestrationMessageContext | undefined,
  attachments: ReadonlyArray<SyncedComposerDraftAttachment>,
): OrchestrationMessageContext | undefined {
  if (context === undefined || attachments.length === 0) return context;
  const localIdByUploadedId = new Map<string, string>();
  for (const attachment of attachments) {
    localIdByUploadedId.set(attachment.attachmentId, attachment.id);
    if (attachment.uploadedDescriptor !== undefined) {
      localIdByUploadedId.set(attachment.uploadedDescriptor.id, attachment.id);
    }
  }
  let changed = false;
  const records = context.records.map((record) => {
    if ((record.kind !== "image" && record.kind !== "file") || !("attachmentId" in record)) {
      return record;
    }
    const localId = localIdByUploadedId.get(record.attachmentId);
    if (localId === undefined || localId === record.attachmentId) return record;
    changed = true;
    return { ...record, attachmentId: localId };
  });
  return changed ? { ...context, records } : context;
}

function pendingMobileAttachmentSignature(
  attachments: ReadonlyArray<DraftComposerAttachment>,
  targetEnvironmentId: EnvironmentId,
): string {
  return attachments
    .filter(
      (attachment) =>
        attachment.uploadedAttachmentId === undefined ||
        attachment.uploadEnvironmentId !== targetEnvironmentId,
    )
    .map((attachment) => `${attachment.type}:${attachment.id}`)
    .join("\0");
}

export function serializeMobileDraft(
  draftKey: string,
  draft: ComposerDraft,
): {
  readonly draftKey: SyncedComposerDraftKey;
  readonly kind: "thread" | "new";
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly payload: SyncedComposerDraftPayload;
  readonly pendingAttachmentSignature: string;
  readonly syncUpdatedAtMs?: number;
  readonly syncOriginClientId?: string;
} | null {
  if (isMobileTransientDraftKey(draftKey) || !mobileDraftHasUserContent(draft)) {
    return null;
  }

  const isNew = isNewTaskDraftKey(draftKey);
  const existingThreadRef = isNew ? null : parseScopedThreadKey(draftKey);
  const targetEnvironmentId = isNew
    ? draft.project?.environmentId
    : existingThreadRef?.environmentId;
  if (targetEnvironmentId === undefined) {
    return null;
  }
  const serializedAttachments = [
    ...serializeMobileDraftAttachments(draft.attachments, targetEnvironmentId),
  ];
  const serializedContext = bindMobileSyncedContextAttachments(
    draft.context,
    serializedAttachments,
  );
  const commonFields = {
    prompt: draft.text,
    attachments: serializedAttachments,
    ...(serializedContext !== undefined ? { context: serializedContext } : {}),
    ...(draft.modelSelection !== undefined
      ? { modelSelection: draft.modelSelection, modelSelectionExplicit: true }
      : {}),
    ...(draft.runtimeMode !== undefined ? { runtimeMode: draft.runtimeMode } : {}),
    ...(draft.interactionMode !== undefined ? { interactionMode: draft.interactionMode } : {}),
    ...(draft.freshContext === true ? { freshContext: true } : {}),
  };
  const pendingAttachmentSignature = pendingMobileAttachmentSignature(
    draft.attachments,
    targetEnvironmentId,
  );
  if (isNewTaskDraftKey(draftKey)) {
    if (draft.project === undefined) return null;
    const draftId = draftKey.slice("new-task:".length);
    if (draftId.length === 0) return null;
    const threadId = ThreadId.make(draftId);
    const ws = draft.workspaceSelection;
    const defaults = resolveMobileProjectWorkspaceDefaults(
      draft.project.environmentId,
      draft.project.projectId,
    );
    const existingWorktreePath = ws?.mode === "worktree" ? null : (ws?.worktreePath ?? null);
    const envMode = existingWorktreePath !== null ? "worktree" : (ws?.mode ?? defaults.envMode);
    return {
      draftKey: newThreadDraftKey(draftId),
      kind: "new",
      environmentId: draft.project.environmentId,
      threadId,
      pendingAttachmentSignature,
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
          ...(draft.project.logicalProjectKey !== undefined
            ? { logicalProjectKey: draft.project.logicalProjectKey }
            : {}),
          ...(draft.project.repositoryKey !== undefined
            ? { repositoryKey: draft.project.repositoryKey }
            : {}),
          createdAt: draft.project.createdAt,
          ...(draft.project.environmentSelection !== undefined
            ? { environmentSelection: draft.project.environmentSelection }
            : {}),
          ...(draft.project.loadBalancedEnvironmentId !== undefined
            ? { loadBalancedEnvironmentId: draft.project.loadBalancedEnvironmentId }
            : {}),
          envMode,
          branch: ws?.branch ?? null,
          worktreePath: existingWorktreePath,
          startFromOrigin: ws?.startFromOrigin ?? defaults.startFromOrigin,
          ...(ws !== undefined ? { workspaceExplicit: true } : {}),
          ...(draft.project.checkoutPullRequest !== undefined &&
          (ws?.branch === undefined ||
            ws.branch === null ||
            ws.branch === draft.project.checkoutPullRequest.branch)
            ? { checkoutPullRequest: draft.project.checkoutPullRequest }
            : {}),
          ...(ws?.pullRequestReference !== undefined
            ? { pullRequestReference: ws.pullRequestReference }
            : {}),
          ...(ws?.repositories !== undefined ? { worktreeRepositories: [...ws.repositories] } : {}),
        },
        ...commonFields,
      },
    };
  }

  if (existingThreadRef === null) return null;
  return {
    draftKey: existingThreadDraftKey(existingThreadRef.environmentId, existingThreadRef.threadId),
    kind: "thread",
    environmentId: existingThreadRef.environmentId,
    threadId: existingThreadRef.threadId,
    pendingAttachmentSignature,
    ...(draft.syncUpdatedAtMs !== undefined ? { syncUpdatedAtMs: draft.syncUpdatedAtMs } : {}),
    ...(draft.syncOriginClientId !== undefined
      ? { syncOriginClientId: draft.syncOriginClientId }
      : {}),
    payload: {
      kind: "thread",
      threadTarget: {
        environmentId: existingThreadRef.environmentId,
        threadId: existingThreadRef.threadId,
      },
      ...commonFields,
    },
  };
}

type UploadInvalidation = {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
};

function hydrateMobileDraft(
  record: SyncedComposerDraftRecord,
  existing: ComposerDraft | undefined,
  invalidations: UploadInvalidation[],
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
      const incomingUploadId = synced.uploadedDescriptor?.id ?? synced.attachmentId;
      const localMatchesIncoming =
        localImage !== undefined &&
        localImage.uploadedAttachmentId === incomingUploadId &&
        localImage.uploadEnvironmentId === synced.environmentId;
      if (local !== undefined && !localMatchesIncoming) {
        invalidations.push({ environmentId: synced.environmentId, attachmentId: synced.id });
        if (
          local.uploadEnvironmentId !== undefined &&
          local.uploadEnvironmentId !== synced.environmentId
        ) {
          invalidations.push({
            environmentId: local.uploadEnvironmentId,
            attachmentId: synced.id,
          });
        }
      }
      const source =
        synced.source && "kind" in synced.source && synced.source.kind === "snap-shot"
          ? synced.source
          : localMatchesIncoming
            ? localImage.source
            : undefined;
      attachments.push({
        type: "image",
        id: synced.id,
        name: synced.name,
        mimeType: synced.mimeType,
        sizeBytes: synced.sizeBytes,
        previewUri: localMatchesIncoming ? localImage.previewUri : "",
        ...(localMatchesIncoming && localImage.fileUri !== undefined
          ? { fileUri: localImage.fileUri }
          : {}),
        ...(localMatchesIncoming && localImage.dataUrl !== undefined
          ? { dataUrl: localImage.dataUrl }
          : {}),
        ...(localMatchesIncoming && localImage.contentDigest !== undefined
          ? { contentDigest: localImage.contentDigest }
          : {}),
        uploadedAttachmentId: incomingUploadId,
        uploadEnvironmentId: synced.environmentId,
        ...(synced.uploadedDescriptor !== undefined
          ? { uploadedDescriptor: synced.uploadedDescriptor }
          : localMatchesIncoming && localImage.uploadedDescriptor !== undefined
            ? { uploadedDescriptor: localImage.uploadedDescriptor }
            : {}),
        ...(source !== undefined ? { source } : {}),
      });
    } else {
      const localFile = local?.type === "file" ? local : undefined;
      const localMatchesIncoming =
        localFile !== undefined &&
        localFile.uploadedAttachmentId === synced.attachmentId &&
        localFile.uploadEnvironmentId === synced.environmentId;
      if (local !== undefined && !localMatchesIncoming) {
        invalidations.push({ environmentId: synced.environmentId, attachmentId: synced.id });
        if (
          local.uploadEnvironmentId !== undefined &&
          local.uploadEnvironmentId !== synced.environmentId
        ) {
          invalidations.push({
            environmentId: local.uploadEnvironmentId,
            attachmentId: synced.id,
          });
        }
      }
      const source =
        synced.source && "_tag" in synced.source
          ? synced.source
          : localMatchesIncoming
            ? localFile.source
            : undefined;
      attachments.push({
        type: "file",
        id: synced.id,
        name: synced.name,
        mimeType: synced.mimeType,
        sizeBytes: synced.sizeBytes,
        fileUri: localMatchesIncoming ? localFile.fileUri : "",
        uploadedAttachmentId: synced.attachmentId,
        uploadEnvironmentId: synced.environmentId,
        ...(source !== undefined ? { source } : {}),
      });
    }
  }

  for (const local of existing?.attachments ?? []) {
    if (syncedIds.has(local.id)) continue;
    if (local.uploadedAttachmentId === undefined) {
      attachments.push(local);
    } else {
      invalidations.push({
        environmentId: local.uploadEnvironmentId ?? record.environmentId,
        attachmentId: local.id,
      });
    }
  }

  const newTarget = payload.newTarget;
  const workspaceSelection = (() => {
    if (newTarget === undefined) return undefined;
    const hasExplicitWorkspace =
      newTarget.workspaceExplicit === true ||
      newTarget.branch !== null ||
      newTarget.worktreePath !== null ||
      newTarget.pullRequestReference !== undefined ||
      newTarget.worktreeRepositories !== undefined;
    const defaults = hasExplicitWorkspace
      ? null
      : resolveMobileProjectWorkspaceDefaults(newTarget.environmentId, newTarget.projectId);
    if (
      !hasExplicitWorkspace &&
      defaults !== null &&
      newTarget.envMode === defaults.envMode &&
      newTarget.startFromOrigin === defaults.startFromOrigin
    ) {
      return undefined;
    }
    return {
      mode: newTarget.worktreePath !== null ? "local" : newTarget.envMode,
      branch: newTarget.branch,
      worktreePath: newTarget.worktreePath,
      startFromOrigin: newTarget.startFromOrigin,
      ...(newTarget.pullRequestReference !== undefined
        ? { pullRequestReference: newTarget.pullRequestReference }
        : {}),
      ...(newTarget.worktreeRepositories !== undefined
        ? { repositories: newTarget.worktreeRepositories }
        : {}),
    };
  })();
  const hydratedContext = rebindMobileHydratedContextAttachments(
    payload.context,
    payload.attachments,
  );
  return {
    text: payload.prompt,
    ...(hydratedContext !== undefined ? { context: hydratedContext } : {}),
    attachments,
    ...(existing?.importedShareIds !== undefined
      ? { importedShareIds: existing.importedShareIds }
      : {}),
    ...(payload.modelSelection !== undefined && payload.modelSelection !== null
      ? { modelSelection: payload.modelSelection }
      : {}),
    ...(payload.runtimeMode !== undefined && payload.runtimeMode !== null
      ? { runtimeMode: payload.runtimeMode }
      : {}),
    ...(payload.interactionMode !== undefined && payload.interactionMode !== null
      ? { interactionMode: payload.interactionMode }
      : {}),
    ...(payload.freshContext === true ? { freshContext: true } : {}),
    ...(newTarget !== undefined
      ? {
          project: {
            environmentId: newTarget.environmentId,
            projectId: newTarget.projectId,
            createdAt: newTarget.createdAt,
            ...(newTarget.logicalProjectKey !== undefined
              ? { logicalProjectKey: newTarget.logicalProjectKey }
              : {}),
            ...(newTarget.repositoryKey !== undefined
              ? { repositoryKey: newTarget.repositoryKey }
              : {}),
            ...(newTarget.environmentSelection !== undefined
              ? { environmentSelection: newTarget.environmentSelection }
              : {}),
            ...(newTarget.loadBalancedEnvironmentId !== undefined
              ? { loadBalancedEnvironmentId: newTarget.loadBalancedEnvironmentId }
              : {}),
            ...(newTarget.checkoutPullRequest !== undefined
              ? { checkoutPullRequest: newTarget.checkoutPullRequest }
              : {}),
          },
          ...(workspaceSelection !== undefined ? { workspaceSelection } : {}),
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
    const invalidations: UploadInvalidation[] = [];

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
        const existingDraft = (next ?? current)[mobileKey];
        if (
          existingDraft !== undefined &&
          (record.kind !== "new" ||
            existingDraft.project === undefined ||
            existingDraft.project.environmentId === record.environmentId)
        ) {
          for (const attachment of existingDraft.attachments) {
            invalidations.push({
              environmentId: attachment.uploadEnvironmentId ?? record.environmentId,
              attachmentId: attachment.id,
            });
          }
          next ??= { ...current };
          delete next[mobileKey];
          resetKeys.push(mobileKey);
        }
        continue;
      }

      const hydrated = hydrateMobileDraft(record, (next ?? current)[mobileKey], invalidations);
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
    for (const invalidation of invalidations) {
      invalidateComposerAttachmentUpload(invalidation.environmentId, invalidation.attachmentId);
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
    readonly pendingAttachmentSignature: string;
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
      readonly pendingAttachmentSignature: string;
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

function forgetSyncedMobileComposerDraftEnvironment(environmentId: EnvironmentId): void {
  activeCoordinator?.forgetEnvironment(environmentId);
  for (const [mobileKey, entry] of knownActiveByMobileKey) {
    if (entry.environmentId === environmentId) knownActiveByMobileKey.delete(mobileKey);
  }
}

export function installComposerDraftSync(): () => void {
  const originClientId = `mobile:${uuidv4()}`;
  const seedReadyAtom = Atom.make(false);
  const gatedTargetsAtom = Atom.make((get) =>
    get(seedReadyAtom) ? get(mobileComposerDraftSyncTargetsAtom) : [],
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

  const syncHydratedMobileDrafts = () => {
    for (const [mobileKey, entry] of snapshotMobileDrafts()) {
      if (!knownActiveByMobileKey.has(mobileKey)) {
        knownActiveByMobileKey.set(mobileKey, entry);
      }
    }
  };
  syncHydratedMobileDrafts();
  const unsubscribeLoaded = appAtomRegistry.subscribe(composerDraftsLoadedAtom, (loaded) => {
    if (loaded) {
      syncHydratedMobileDrafts();
    }
  });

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
    .catch(() => undefined)
    .finally(() => {
      if (!disposed && activeCoordinator === coordinator) {
        appAtomRegistry.set(seedReadyAtom, true);
      }
    });
  const unsubscribeDrafts = appAtomRegistry.subscribe(
    composerDraftsAtom,
    handleLocalMobileDraftsChange,
  );
  const unsubscribeClear = onMobileDraftEnvironmentClear(
    forgetSyncedMobileComposerDraftEnvironment,
  );
  const unsubscribePendingSend = onMobileDraftPendingSend((mobileKey) => {
    knownActiveByMobileKey.delete(mobileKey);
  });
  const unsubscribeNewDraftExecuted = onMobileNewDraftExecuted(
    ({ draftKey, environmentId, threadId, expectedMaxUpdatedAtMs }) => {
      const draftId = draftKey.startsWith("new:") ? draftKey.slice("new:".length) : draftKey;
      const mobileKey = newTaskDraftKey(draftId);
      const tracked = knownActiveByMobileKey.get(mobileKey);
      const existing = coordinator.engine.getRecord(environmentId, draftKey);
      const localDraft = appAtomRegistry.get(composerDraftsAtom)[mobileKey];
      const currentActiveUpdatedAtMs = Math.max(
        existing !== undefined && existing.deletedAtMs === null ? existing.updatedAtMs : 0,
        tracked?.syncUpdatedAtMs ?? 0,
        localDraft?.syncUpdatedAtMs ?? 0,
      );
      if (
        expectedMaxUpdatedAtMs !== undefined &&
        currentActiveUpdatedAtMs > expectedMaxUpdatedAtMs
      ) {
        return;
      }
      knownActiveByMobileKey.delete(mobileKey);
      if (
        !(
          existing !== undefined &&
          existing.deletedAtMs !== null &&
          existing.deletedReason === "executed" &&
          existing.promotedTo?.environmentId === environmentId &&
          existing.promotedTo?.threadId === threadId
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
    },
  );
  const appStateSubscription = AppState.addEventListener("change", (nextState) => {
    if (nextState === "background" || nextState === "inactive") {
      coordinator.flushNow();
    }
  });

  return () => {
    disposed = true;
    unsubscribeLoaded();
    unsubscribeDrafts();
    unsubscribeClear();
    unsubscribePendingSend();
    unsubscribeNewDraftExecuted();
    appStateSubscription.remove();
    coordinator.dispose();
    if (activeCoordinator === coordinator) {
      activeCoordinator = null;
    }
    knownActiveByMobileKey.clear();
  };
}
