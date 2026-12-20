import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  COMPOSER_DRAFT_TOMBSTONE_TTL_MS,
  type ComposerContextId,
  type ConsumedComposerDraft,
  type EnvironmentContextRecord,
  type EnvironmentId,
  type ResponseContextRecord,
  type ScopedThreadRef,
  type SyncedComposerDraftAttachment,
  type SyncedComposerDraftKey,
  type SyncedComposerDraftPayload,
  SyncedComposerDraftRecord,
  type ThreadContextRecord,
  existingThreadDraftKey,
  newThreadDraftKey,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  replaceComposerContextReferences,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import {
  parseScopedThreadKey,
  scopeProjectRef,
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

import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  stampComposerDraftSyncRevision,
  type DraftThreadState,
  composerDraftHasUserContent,
  isComposerDraftSyncSuppressed,
  onComposerDraftEnvironmentCleared,
  resolveComposerDraftKey,
  runWithComposerDraftSyncSuppressed,
  useComposerDraftStore,
} from "./composerDraftStore";
import {
  armFreshSession,
  disarmFreshSession,
  freshSessionArmsAtom,
  readFreshSessionArm,
} from "./components/chat/freshSessionArms";
import { environmentCatalog } from "./connection/catalog";
import {
  invalidateCachedAttachmentUpload,
  readAttachmentUpload,
} from "./lib/attachmentUploadQueue";
import {
  type BoundComposerAttachment,
  asKnownContextRecord,
  buildMessageContext,
  previewAnnotationContextId,
  previewAnnotationFromRecord,
  reviewCommentContextId,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
  terminalContextRecord,
} from "./lib/composerContextRecords";
import { elementContextToPreviewAnnotation } from "./lib/elementContext";
import { newThreadId, randomUUID } from "./lib/utils";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { readProject, readThreadShell } from "./state/entities";
import { environmentServerConfigsAtom, serverEnvironment } from "./state/server";
import { environmentSession, sessionHasScope } from "./state/session";

const QUEUED_RUN_EDIT_PREFIX = "queued-edit:";

function isTransientDraftKey(key: string): boolean {
  return key.startsWith(QUEUED_RUN_EDIT_PREFIX) || key.includes(":question-");
}

function serializeDraftAttachments(
  draft: ComposerThreadDraftState,
  environmentId: EnvironmentId,
): ReadonlyArray<SyncedComposerDraftAttachment> {
  const attachments: SyncedComposerDraftAttachment[] = [];
  for (const image of draft.images) {
    if (image.uploadedAttachmentId === undefined || image.uploadEnvironmentId !== environmentId) {
      continue;
    }
    attachments.push({
      id: image.id,
      type: "image",
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      attachmentId: image.uploadedAttachmentId,
      environmentId: image.uploadEnvironmentId,
      ...(image.source ? { source: image.source } : {}),
    });
  }
  for (const file of draft.files) {
    if (file.uploadedAttachmentId === undefined || file.uploadEnvironmentId !== environmentId) {
      continue;
    }
    attachments.push({
      id: file.id,
      type: "file",
      name: file.name,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
      attachmentId: file.uploadedAttachmentId,
      environmentId: file.uploadEnvironmentId,
      ...(file.source ? { source: file.source } : {}),
    });
  }
  return attachments;
}

function pendingWebAttachmentSignature(
  draft: ComposerThreadDraftState,
  targetEnvironmentId: EnvironmentId,
): string {
  const pending: string[] = [];
  for (const image of draft.images) {
    if (
      image.uploadedAttachmentId === undefined ||
      image.uploadEnvironmentId !== targetEnvironmentId
    ) {
      pending.push(`image:${image.id}`);
    }
  }
  for (const file of draft.files) {
    if (
      file.uploadedAttachmentId === undefined ||
      file.uploadEnvironmentId !== targetEnvironmentId
    ) {
      pending.push(`file:${file.id}`);
    }
  }
  return pending.join("\0");
}

function serializeWebDraftPayload(
  key: string,
  draft: ComposerThreadDraftState,
  session: DraftThreadState | undefined,
): {
  readonly draftKey: SyncedComposerDraftKey;
  readonly kind: "thread" | "new";
  readonly environmentId: EnvironmentId;
  readonly threadId: DraftThreadState["threadId"];
  readonly payload: SyncedComposerDraftPayload;
  readonly pendingAttachmentSignature: string;
  readonly syncUpdatedAtMs?: number;
  readonly syncOriginClientId?: string;
} | null {
  if (isTransientDraftKey(key) || !composerDraftHasUserContent(draft)) {
    return null;
  }
  const existingThreadRef = session === undefined ? parseScopedThreadKey(key) : null;
  const targetEnvironmentId = session?.environmentId ?? existingThreadRef?.environmentId;
  if (targetEnvironmentId === undefined) {
    return null;
  }

  const boundAttachments: ReadonlyArray<BoundComposerAttachment> = [
    ...draft.images.flatMap((image) =>
      image.uploadedAttachmentId !== undefined && image.uploadEnvironmentId === targetEnvironmentId
        ? [{ attachment: image, attachmentId: image.uploadedAttachmentId }]
        : [],
    ),
    ...draft.files.flatMap((file) =>
      file.uploadedAttachmentId !== undefined && file.uploadEnvironmentId === targetEnvironmentId
        ? [{ attachment: file, attachmentId: file.uploadedAttachmentId }]
        : [],
    ),
  ];
  const context = buildMessageContext({
    terminalContexts: draft.terminalContexts,
    reviewComments: draft.reviewComments,
    previewAnnotations: draft.previewAnnotations,
    threadContexts: draft.threadContexts,
    environmentContexts: draft.environmentContexts,
    replyTo: draft.replyTo,
    attachments: boundAttachments,
  });
  const activeModelSelection =
    draft.activeProvider !== null
      ? (draft.modelSelectionByProvider[draft.activeProvider] ?? null)
      : null;
  const existingThread = existingThreadRef !== null ? readThreadShell(existingThreadRef) : null;
  const effectiveRuntimeMode =
    draft.runtimeMode ??
    (session !== undefined && session.runtimeMode !== "full-access" ? session.runtimeMode : null);
  const effectiveInteractionMode =
    draft.interactionMode ??
    (session !== undefined && session.interactionMode !== "default"
      ? session.interactionMode
      : existingThread !== null && existingThread.interactionMode !== "default"
        ? existingThread.interactionMode
        : null);
  const commonFields = {
    prompt: draft.prompt,
    attachments: [...serializeDraftAttachments(draft, targetEnvironmentId)],
    ...(context !== undefined ? { context } : {}),
    ...(activeModelSelection !== null ? { modelSelection: activeModelSelection } : {}),
    ...(draft.modelSelectionExplicit === true ? { modelSelectionExplicit: true } : {}),
    ...(effectiveRuntimeMode !== null ? { runtimeMode: effectiveRuntimeMode } : {}),
    ...(effectiveInteractionMode !== null ? { interactionMode: effectiveInteractionMode } : {}),
    ...(readFreshSessionArm(key) !== undefined ? { freshContext: true } : {}),
  };
  const pendingAttachmentSignature = pendingWebAttachmentSignature(draft, targetEnvironmentId);
  if (session !== undefined) {
    if (session.promotedTo != null) return null;
    const project = readProject(scopeProjectRef(session.environmentId, session.projectId));
    const repositoryKey = project?.repositoryIdentity?.canonicalKey;
    return {
      draftKey: newThreadDraftKey(key),
      kind: "new",
      environmentId: session.environmentId,
      threadId: session.threadId,
      pendingAttachmentSignature,
      ...(draft.syncUpdatedAtMs !== undefined ? { syncUpdatedAtMs: draft.syncUpdatedAtMs } : {}),
      ...(draft.syncOriginClientId !== undefined
        ? { syncOriginClientId: draft.syncOriginClientId }
        : {}),
      payload: {
        kind: "new",
        newTarget: {
          draftId: key,
          threadId: session.threadId,
          environmentId: session.environmentId,
          projectId: session.projectId,
          logicalProjectKey: session.logicalProjectKey,
          ...(repositoryKey !== undefined ? { repositoryKey } : {}),
          createdAt: session.createdAt,
          ...(session.environmentSelection !== undefined
            ? { environmentSelection: session.environmentSelection }
            : {}),
          ...(session.loadBalancedEnvironmentId !== undefined
            ? { loadBalancedEnvironmentId: session.loadBalancedEnvironmentId }
            : {}),
          envMode: session.envMode,
          branch: session.branch,
          worktreePath: session.worktreePath,
          startFromOrigin: session.startFromOrigin,
          ...(session.workspaceExplicit === true ? { workspaceExplicit: true } : {}),
          ...(session.checkoutPullRequest !== undefined
            ? { checkoutPullRequest: session.checkoutPullRequest }
            : {}),
          ...(session.pullRequestReference !== undefined
            ? { pullRequestReference: session.pullRequestReference }
            : {}),
          ...(session.worktreeRepositories !== undefined
            ? { worktreeRepositories: [...session.worktreeRepositories] }
            : {}),
        },
        ...commonFields,
      },
    };
  }

  const ref = existingThreadRef;
  if (ref === null) return null;
  return {
    draftKey: existingThreadDraftKey(ref.environmentId, ref.threadId),
    kind: "thread",
    environmentId: ref.environmentId,
    threadId: ref.threadId,
    pendingAttachmentSignature,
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

function hydrateWebDraftState(
  record: SyncedComposerDraftRecord,
  existing: ComposerThreadDraftState | undefined,
  uploadIdsToInvalidate: Set<string>,
  candidateRevokeBlobUrls: Set<string>,
): ComposerThreadDraftState | null {
  const payload = record.payload;
  if (payload === null) return null;

  const existingImagesById = new Map((existing?.images ?? []).map((img) => [img.id, img] as const));
  const existingFilesById = new Map(
    (existing?.files ?? []).map((file) => [file.id, file] as const),
  );
  const syncedImageIds = new Set<string>();
  const syncedFileIds = new Set<string>();
  const retainedLocalImageIds = new Set<string>();
  const images: ComposerImageAttachment[] = [];
  const files: ComposerFileAttachment[] = [];

  for (const attachment of payload.attachments) {
    if (attachment.type === "image") {
      syncedImageIds.add(attachment.id);
      const local = existingImagesById.get(attachment.id);
      const incomingUploadId = attachment.uploadedDescriptor?.id ?? attachment.attachmentId;
      const cachedUpload = readAttachmentUpload(attachment.id);
      const localMatchesIncoming =
        local !== undefined &&
        local.uploadedAttachmentId === incomingUploadId &&
        local.uploadEnvironmentId === attachment.environmentId;
      const cacheConflictsWithIncoming =
        cachedUpload !== undefined &&
        (cachedUpload.environmentId !== attachment.environmentId ||
          (cachedUpload.status === "ready" && cachedUpload.attachmentId !== incomingUploadId) ||
          (cachedUpload.status === "uploading" && !localMatchesIncoming));
      if (cacheConflictsWithIncoming || (local !== undefined && !localMatchesIncoming)) {
        uploadIdsToInvalidate.add(attachment.id);
        if (local !== undefined && !localMatchesIncoming && local.previewUrl.startsWith("blob:")) {
          candidateRevokeBlobUrls.add(local.previewUrl);
        }
      }
      if (localMatchesIncoming) {
        retainedLocalImageIds.add(attachment.id);
      }
      const source =
        attachment.source && "kind" in attachment.source && attachment.source.kind === "snap-shot"
          ? attachment.source
          : localMatchesIncoming
            ? local.source
            : undefined;
      images.push({
        type: "image",
        id: attachment.id,
        name: attachment.uploadedDescriptor?.name ?? attachment.name,
        mimeType: attachment.uploadedDescriptor?.mimeType ?? attachment.mimeType,
        sizeBytes: attachment.uploadedDescriptor?.sizeBytes ?? attachment.sizeBytes,
        previewUrl: localMatchesIncoming ? local.previewUrl : "",
        file: localMatchesIncoming ? local.file : null,
        uploadedAttachmentId: incomingUploadId,
        uploadEnvironmentId: attachment.environmentId,
        ...(source ? { source } : {}),
      });
    } else {
      syncedFileIds.add(attachment.id);
      const local = existingFilesById.get(attachment.id);
      const incomingUploadId = attachment.attachmentId;
      const cachedUpload = readAttachmentUpload(attachment.id);
      const localMatchesIncoming =
        local !== undefined &&
        local.uploadedAttachmentId === incomingUploadId &&
        local.uploadEnvironmentId === attachment.environmentId;
      const cacheConflictsWithIncoming =
        cachedUpload !== undefined &&
        (cachedUpload.environmentId !== attachment.environmentId ||
          (cachedUpload.status === "ready" && cachedUpload.attachmentId !== incomingUploadId) ||
          (cachedUpload.status === "uploading" && !localMatchesIncoming));
      if (cacheConflictsWithIncoming || (local !== undefined && !localMatchesIncoming)) {
        uploadIdsToInvalidate.add(attachment.id);
      }
      const source =
        attachment.source && "_tag" in attachment.source
          ? attachment.source
          : localMatchesIncoming
            ? local.source
            : undefined;
      files.push({
        type: "file",
        id: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        file: localMatchesIncoming ? local.file : null,
        uploadedAttachmentId: incomingUploadId,
        uploadEnvironmentId: attachment.environmentId,
        ...(source ? { source } : {}),
      });
    }
  }

  // Retain local attachments that are still uploading on this browser so remote text edits don't drop them.
  for (const localImage of existing?.images ?? []) {
    if (syncedImageIds.has(localImage.id)) continue;
    if (localImage.file !== null && localImage.uploadedAttachmentId === undefined) {
      images.push(localImage);
      retainedLocalImageIds.add(localImage.id);
    } else {
      uploadIdsToInvalidate.add(localImage.id);
      if (localImage.previewUrl.startsWith("blob:")) {
        candidateRevokeBlobUrls.add(localImage.previewUrl);
      }
    }
  }
  for (const localFile of existing?.files ?? []) {
    if (syncedFileIds.has(localFile.id)) continue;
    if (localFile.file !== null && localFile.uploadedAttachmentId === undefined) {
      files.push(localFile);
    } else {
      uploadIdsToInvalidate.add(localFile.id);
    }
  }

  const terminalContexts = [];
  const reviewComments = [];
  const previewAnnotations = [];
  const threadContexts: ThreadContextRecord[] = [];
  const environmentContexts: EnvironmentContextRecord[] = [];
  let replyTo: ResponseContextRecord | null = null;
  const reboundContextIds = new Map<
    string,
    { readonly kind: "preview-annotation" | null; readonly contextId: ComposerContextId }
  >();
  const registerRebind = (
    kind: string,
    fromId: string,
    toId: ComposerContextId,
    nextKind: "preview-annotation" | null = null,
  ) => {
    if (fromId !== toId || nextKind !== null) {
      reboundContextIds.set(`${kind}:${fromId}`, { kind: nextKind, contextId: toId });
    }
  };
  for (const image of images) {
    registerRebind("image", image.id, toKindScopedComposerContextId("image", image.id));
  }
  for (const file of files) {
    registerRebind("file", file.id, toKindScopedComposerContextId("file", file.id));
  }

  for (const rawRecord of payload.context?.records ?? []) {
    const known = asKnownContextRecord(rawRecord);
    if (!known) continue;
    switch (known.kind) {
      case "terminal": {
        const terminalDraft = terminalContextDraftFromRecord(known, record.threadId);
        terminalContexts.push(terminalDraft);
        registerRebind("terminal", known.contextId, terminalContextRecord(terminalDraft).contextId);
        break;
      }
      case "review-comment": {
        const comment = reviewCommentFromRecord(known);
        reviewComments.push(comment);
        registerRebind("review-comment", known.contextId, reviewCommentContextId(comment.id));
        break;
      }
      case "preview-annotation": {
        const annotation = previewAnnotationFromRecord(known);
        previewAnnotations.push(annotation);
        registerRebind(
          "preview-annotation",
          known.contextId,
          previewAnnotationContextId(annotation.id),
        );
        break;
      }
      case "element": {
        const strippedId = known.contextId.startsWith("element_")
          ? known.contextId.slice("element_".length)
          : known.contextId;
        const annotation = elementContextToPreviewAnnotation(
          known,
          strippedId.length > 0 ? strippedId : known.contextId,
          new Date(record.updatedAtMs).toISOString(),
        );
        previewAnnotations.push(annotation);
        registerRebind(
          "element",
          known.contextId,
          previewAnnotationContextId(annotation.id),
          "preview-annotation",
        );
        break;
      }
      case "image": {
        const matchedImage = images.find(
          (img) =>
            img.id === known.attachmentId ||
            img.id === known.contextId ||
            img.uploadedAttachmentId === known.attachmentId,
        );
        if (matchedImage !== undefined) {
          registerRebind(
            "image",
            known.contextId,
            toKindScopedComposerContextId("image", matchedImage.id),
          );
        }
        break;
      }
      case "file": {
        const matchedFile = files.find(
          (file) =>
            file.id === known.attachmentId ||
            file.id === known.contextId ||
            file.uploadedAttachmentId === known.attachmentId,
        );
        if (matchedFile !== undefined) {
          registerRebind(
            "file",
            known.contextId,
            toKindScopedComposerContextId("file", matchedFile.id),
          );
        }
        break;
      }
      case "thread":
        threadContexts.push(known);
        break;
      case "environment":
        environmentContexts.push(known);
        break;
      case "response":
        replyTo = known;
        break;
      default:
        break;
    }
  }

  const prompt =
    reboundContextIds.size === 0
      ? payload.prompt
      : replaceComposerContextReferences(payload.prompt, (occurrence) => {
          const rebound = reboundContextIds.get(`${occurrence.kind}:${occurrence.contextId}`);
          if (rebound === undefined) return occurrence.source;
          return formatComposerContextReference({
            kind: rebound.kind ?? occurrence.kind,
            contextId: rebound.contextId,
            label: occurrence.label,
          });
        });
  const modelSelectionByProvider: ComposerThreadDraftState["modelSelectionByProvider"] =
    payload.modelSelection !== undefined && payload.modelSelection !== null
      ? { [payload.modelSelection.instanceId]: payload.modelSelection }
      : {};
  const activeProvider =
    payload.modelSelection !== undefined && payload.modelSelection !== null
      ? payload.modelSelection.instanceId
      : null;

  return {
    prompt,
    images,
    files,
    nonPersistedImageIds: existing?.nonPersistedImageIds ?? [],
    persistedAttachments: (existing?.persistedAttachments ?? []).filter((attachment) =>
      retainedLocalImageIds.has(attachment.id),
    ),
    terminalContexts,
    previewAnnotations,
    reviewComments,
    threadContexts,
    environmentContexts,
    replyTo,
    modelSelectionByProvider,
    activeProvider,
    ...(payload.modelSelectionExplicit === true ? { modelSelectionExplicit: true } : {}),
    runtimeMode: payload.runtimeMode ?? null,
    interactionMode: payload.interactionMode ?? null,
    ...(payload.freshContext === true ? { freshContext: true } : {}),
    syncUpdatedAtMs: record.updatedAtMs,
    syncOriginClientId: record.originClientId,
  };
}

function hydrateWebDraftSession(record: SyncedComposerDraftRecord): DraftThreadState | null {
  const target = record.payload?.newTarget;
  if (target === undefined) return null;
  return {
    threadId: target.threadId,
    environmentId: target.environmentId,
    projectId: target.projectId,
    logicalProjectKey: target.logicalProjectKey ?? `${target.environmentId}:${target.projectId}`,
    ...(target.environmentSelection !== undefined
      ? { environmentSelection: target.environmentSelection }
      : {}),
    ...(target.loadBalancedEnvironmentId !== undefined
      ? { loadBalancedEnvironmentId: target.loadBalancedEnvironmentId }
      : {}),
    createdAt: target.createdAt,
    runtimeMode: record.payload?.runtimeMode ?? "full-access",
    interactionMode: record.payload?.interactionMode ?? "default",
    branch: target.branch,
    worktreePath: target.worktreePath,
    envMode: target.envMode,
    startFromOrigin: target.startFromOrigin,
    ...(target.workspaceExplicit === true ? { workspaceExplicit: true } : {}),
    ...(target.checkoutPullRequest !== undefined
      ? { checkoutPullRequest: target.checkoutPullRequest }
      : {}),
    ...(target.pullRequestReference !== undefined
      ? { pullRequestReference: target.pullRequestReference }
      : {}),
    ...(target.worktreeRepositories !== undefined
      ? { worktreeRepositories: target.worktreeRepositories }
      : {}),
    promotedTo: null,
  };
}

export function applyRemoteComposerDraftRecordsToWebStore(
  records: ReadonlyArray<SyncedComposerDraftRecord>,
): void {
  if (records.length === 0) return;
  runWithComposerDraftSyncSuppressed(() => {
    const uploadIdsToInvalidate = new Set<string>();
    const candidateRevokeBlobUrls = new Set<string>();
    const freshSessionUpdates: Array<{ readonly key: string; readonly armed: boolean }> = [];
    useComposerDraftStore.setState((state) => {
      let draftsByThreadKey = state.draftsByThreadKey;
      let draftThreadsByThreadKey = state.draftThreadsByThreadKey;
      let logicalProjectDraftThreadKeyByLogicalProjectKey =
        state.logicalProjectDraftThreadKeyByLogicalProjectKey;
      let promotedDraftRedirects = state.promotedDraftRedirects;
      let changed = false;

      const ensureDraftsCopy = () => {
        if (draftsByThreadKey === state.draftsByThreadKey) {
          draftsByThreadKey = { ...state.draftsByThreadKey };
        }
        changed = true;
      };
      const ensureSessionsCopy = () => {
        if (draftThreadsByThreadKey === state.draftThreadsByThreadKey) {
          draftThreadsByThreadKey = { ...state.draftThreadsByThreadKey };
        }
        changed = true;
      };
      const ensureLogicalCopy = () => {
        if (
          logicalProjectDraftThreadKeyByLogicalProjectKey ===
          state.logicalProjectDraftThreadKeyByLogicalProjectKey
        ) {
          logicalProjectDraftThreadKeyByLogicalProjectKey = {
            ...state.logicalProjectDraftThreadKeyByLogicalProjectKey,
          };
        }
        changed = true;
      };
      const ensureRedirectsCopy = () => {
        if (promotedDraftRedirects === state.promotedDraftRedirects) {
          promotedDraftRedirects = { ...state.promotedDraftRedirects };
        }
        changed = true;
      };

      for (const record of records) {
        if (record.kind === "new") {
          const draftId = record.draftKey.startsWith("new:")
            ? record.draftKey.slice("new:".length)
            : record.draftKey;
          const inFlightLaunch = inFlightDeferredLaunches.get(draftId);
          if (record.deletedAtMs !== null) {
            const existingSession = draftThreadsByThreadKey[draftId];
            if (
              existingSession !== undefined &&
              existingSession.environmentId !== record.environmentId
            ) {
              continue;
            }
            if (
              inFlightLaunch !== undefined &&
              record.environmentId === inFlightLaunch.environmentId &&
              recordSupersedesInFlightLaunch(record, inFlightLaunch)
            ) {
              inFlightLaunch.superseded = true;
            }
            freshSessionUpdates.push({ key: draftId, armed: false });
            const existingDraft = draftsByThreadKey[draftId];
            if (existingDraft !== undefined) {
              for (const image of existingDraft.images) {
                uploadIdsToInvalidate.add(image.id);
                if (image.previewUrl.startsWith("blob:")) {
                  candidateRevokeBlobUrls.add(image.previewUrl);
                }
              }
              for (const file of existingDraft.files) uploadIdsToInvalidate.add(file.id);
              ensureDraftsCopy();
              delete draftsByThreadKey[draftId];
            }
            if (draftId in draftThreadsByThreadKey) {
              ensureSessionsCopy();
              delete draftThreadsByThreadKey[draftId];
            }
            for (const [logicalKey, mappedDraftId] of Object.entries(
              logicalProjectDraftThreadKeyByLogicalProjectKey,
            )) {
              if (mappedDraftId === draftId) {
                ensureLogicalCopy();
                delete logicalProjectDraftThreadKeyByLogicalProjectKey[logicalKey];
              }
            }
            if (record.deletedReason === "executed" && record.promotedTo != null) {
              ensureRedirectsCopy();
              promotedDraftRedirects[draftId] = record.promotedTo;
            }
            continue;
          }

          recentlyExecutedKeys.delete(record.draftKey);
          const supersededInFlight =
            inFlightLaunch !== undefined &&
            record.environmentId === inFlightLaunch.environmentId &&
            recordSupersedesInFlightLaunch(record, inFlightLaunch);
          if (supersededInFlight) {
            inFlightLaunch.superseded = true;
          }
          const hydratedSession = hydrateWebDraftSession(record);
          const nextSession =
            hydratedSession !== null &&
            supersededInFlight &&
            hydratedSession.environmentId === inFlightLaunch.environmentId &&
            hydratedSession.threadId === inFlightLaunch.threadId
              ? {
                  ...hydratedSession,
                  threadId: (inFlightLaunch.replacementThreadId ??= newThreadId()),
                }
              : hydratedSession;
          const nextDraft = hydrateWebDraftState(
            record,
            draftsByThreadKey[draftId],
            uploadIdsToInvalidate,
            candidateRevokeBlobUrls,
          );
          if (nextSession === null || nextDraft === null) continue;
          freshSessionUpdates.push({
            key: draftId,
            armed: record.payload?.freshContext === true,
          });
          if (!Equal.equals(draftThreadsByThreadKey[draftId], nextSession)) {
            ensureSessionsCopy();
            draftThreadsByThreadKey[draftId] = nextSession;
          }
          if (!Equal.equals(draftsByThreadKey[draftId], nextDraft)) {
            ensureDraftsCopy();
            draftsByThreadKey[draftId] = nextDraft;
          }
          for (const [logicalKey, mappedDraftId] of Object.entries(
            logicalProjectDraftThreadKeyByLogicalProjectKey,
          )) {
            if (mappedDraftId === draftId && logicalKey !== nextSession.logicalProjectKey) {
              ensureLogicalCopy();
              delete logicalProjectDraftThreadKeyByLogicalProjectKey[logicalKey];
            }
          }
          if (!(nextSession.logicalProjectKey in logicalProjectDraftThreadKeyByLogicalProjectKey)) {
            ensureLogicalCopy();
            logicalProjectDraftThreadKeyByLogicalProjectKey[nextSession.logicalProjectKey] =
              draftId;
          }
          continue;
        }

        const threadKey = scopedThreadKey(scopeThreadRef(record.environmentId, record.threadId));
        if (record.deletedAtMs !== null) {
          freshSessionUpdates.push({ key: threadKey, armed: false });
          const existingDraft = draftsByThreadKey[threadKey];
          if (existingDraft !== undefined) {
            for (const image of existingDraft.images) {
              uploadIdsToInvalidate.add(image.id);
              if (image.previewUrl.startsWith("blob:")) {
                candidateRevokeBlobUrls.add(image.previewUrl);
              }
            }
            for (const file of existingDraft.files) uploadIdsToInvalidate.add(file.id);
            ensureDraftsCopy();
            delete draftsByThreadKey[threadKey];
          }
          continue;
        }
        const nextDraft = hydrateWebDraftState(
          record,
          draftsByThreadKey[threadKey],
          uploadIdsToInvalidate,
          candidateRevokeBlobUrls,
        );
        if (nextDraft !== null) {
          freshSessionUpdates.push({
            key: threadKey,
            armed: record.payload?.freshContext === true,
          });
          if (!Equal.equals(draftsByThreadKey[threadKey], nextDraft)) {
            ensureDraftsCopy();
            draftsByThreadKey[threadKey] = nextDraft;
          }
        }
      }

      if (!changed) return state;
      return {
        draftsByThreadKey,
        draftThreadsByThreadKey,
        logicalProjectDraftThreadKeyByLogicalProjectKey,
        promotedDraftRedirects,
      };
    });

    for (const imageId of uploadIdsToInvalidate) {
      invalidateCachedAttachmentUpload(imageId);
    }
    if (candidateRevokeBlobUrls.size > 0 && typeof URL.revokeObjectURL === "function") {
      const retainedBlobUrls = new Set(
        Object.values(useComposerDraftStore.getState().draftsByThreadKey).flatMap((draft) =>
          draft.images.map((image) => image.previewUrl),
        ),
      );
      for (const blobUrl of candidateRevokeBlobUrls) {
        if (!retainedBlobUrls.has(blobUrl)) {
          URL.revokeObjectURL(blobUrl);
        }
      }
    }
    for (const update of freshSessionUpdates) {
      if (update.armed) {
        if (readFreshSessionArm(update.key) === undefined) {
          armFreshSession(update.key);
        }
      } else {
        disarmFreshSession(update.key);
      }
    }
  });
}

const webComposerDraftSyncTargetsAtom = Atom.make((get) => {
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
}).pipe(Atom.withLabel("web-composer-draft-sync-targets"));

let activeCoordinator: ComposerDraftSyncCoordinator | null = null;
const knownActiveByWebKey = new Map<
  string,
  {
    readonly draftKey: SyncedComposerDraftKey;
    readonly kind: "thread" | "new";
    readonly environmentId: EnvironmentId;
    readonly threadId: DraftThreadState["threadId"];
    readonly payload: SyncedComposerDraftPayload;
    readonly pendingAttachmentSignature: string;
    readonly syncUpdatedAtMs?: number;
    readonly syncOriginClientId?: string;
  }
>();
const recentlyExecutedKeys = new Set<SyncedComposerDraftKey>();
interface InFlightDeferredLaunch {
  readonly draftKey: SyncedComposerDraftKey;
  readonly environmentId: EnvironmentId;
  readonly threadId: DraftThreadState["threadId"];
  readonly promotedTo: ScopedThreadRef;
  readonly maxUpdatedAtMs: number;
  readonly originClientId?: string;
  superseded: boolean;
  replacementThreadId?: DraftThreadState["threadId"];
}

function isOwnExecutedTombstoneRecord(
  record: SyncedComposerDraftRecord | undefined,
  promotedTo: ScopedThreadRef,
): boolean {
  return (
    record !== undefined &&
    record.deletedAtMs !== null &&
    record.deletedReason === "executed" &&
    record.promotedTo != null &&
    record.promotedTo.environmentId === promotedTo.environmentId &&
    record.promotedTo.threadId === promotedTo.threadId
  );
}

function recordSupersedesInFlightLaunch(
  record: SyncedComposerDraftRecord | undefined,
  launch: Pick<InFlightDeferredLaunch, "promotedTo" | "maxUpdatedAtMs" | "originClientId">,
): boolean {
  if (record === undefined || isOwnExecutedTombstoneRecord(record, launch.promotedTo)) {
    return false;
  }
  if (record.updatedAtMs > launch.maxUpdatedAtMs) {
    return true;
  }
  return (
    record.updatedAtMs === launch.maxUpdatedAtMs &&
    launch.maxUpdatedAtMs > 0 &&
    launch.originClientId !== undefined &&
    record.originClientId !== launch.originClientId
  );
}

const inFlightDeferredLaunches = new Map<string, InFlightDeferredLaunch>();

export function snapshotWebStoreDrafts() {
  const state = useComposerDraftStore.getState();
  const entries = new Map<
    string,
    {
      readonly draftKey: SyncedComposerDraftKey;
      readonly kind: "thread" | "new";
      readonly environmentId: EnvironmentId;
      readonly threadId: DraftThreadState["threadId"];
      readonly payload: SyncedComposerDraftPayload;
      readonly pendingAttachmentSignature: string;
      readonly syncUpdatedAtMs?: number;
      readonly syncOriginClientId?: string;
    }
  >();
  for (const [key, draft] of Object.entries(state.draftsByThreadKey)) {
    const serialized = serializeWebDraftPayload(key, draft, state.draftThreadsByThreadKey[key]);
    if (serialized !== null) {
      entries.set(key, serialized);
    }
  }
  return entries;
}

function handleLocalWebStoreChange(): void {
  const coordinator = activeCoordinator;
  if (coordinator === null || isComposerDraftSyncSuppressed()) {
    return;
  }
  const current = snapshotWebStoreDrafts();

  for (const [webKey, next] of current) {
    const prev = knownActiveByWebKey.get(webKey);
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
    recentlyExecutedKeys.delete(next.draftKey);
    const record = coordinator.publishLocalEdit({
      draftKey: next.draftKey,
      kind: next.kind,
      environmentId: next.environmentId,
      threadId: next.threadId,
      payload: next.payload,
    });
    knownActiveByWebKey.set(webKey, {
      ...next,
      syncUpdatedAtMs: record.updatedAtMs,
      syncOriginClientId: record.originClientId,
    });
    stampComposerDraftSyncRevision(
      webKey,
      record.updatedAtMs,
      record.originClientId,
      next.payload.freshContext === true,
    );
  }

  for (const [webKey, prev] of Array.from(knownActiveByWebKey.entries())) {
    if (current.has(webKey)) continue;
    knownActiveByWebKey.delete(webKey);
    if (recentlyExecutedKeys.delete(prev.draftKey)) {
      continue;
    }
    coordinator.publishLocalTombstone({
      draftKey: prev.draftKey,
      kind: prev.kind,
      environmentId: prev.environmentId,
      threadId: prev.threadId,
      reason: "deleted",
    });
  }
}

export function notifyComposerDraftExecuted(
  target: ComposerThreadTarget,
  promotedTo?: ScopedThreadRef | null,
): ConsumedComposerDraft | undefined {
  const coordinator = activeCoordinator;
  if (coordinator === null) return undefined;
  const state = useComposerDraftStore.getState();
  const webKey = resolveComposerDraftKey(state, target);
  if (webKey === null || isTransientDraftKey(webKey)) return undefined;

  const prev = knownActiveByWebKey.get(webKey);
  if (prev !== undefined) {
    const existing = coordinator.engine.getRecord(prev.environmentId, prev.draftKey);
    const maxUpdatedAtMs = Math.max(existing?.updatedAtMs ?? 0, prev.syncUpdatedAtMs ?? 0);
    knownActiveByWebKey.delete(webKey);
    recentlyExecutedKeys.add(prev.draftKey);
    coordinator.publishLocalTombstone({
      draftKey: prev.draftKey,
      kind: prev.kind,
      environmentId: prev.environmentId,
      threadId: prev.threadId,
      reason: "executed",
      ...(promotedTo !== undefined && promotedTo !== null ? { promotedTo } : {}),
    });
    return { draftKey: prev.draftKey, maxUpdatedAtMs };
  }

  const session = state.draftThreadsByThreadKey[webKey];
  if (session !== undefined) {
    const draftKey = newThreadDraftKey(webKey);
    const existing = coordinator.engine.getRecord(session.environmentId, draftKey);
    const maxUpdatedAtMs = Math.max(
      existing?.updatedAtMs ?? 0,
      state.draftsByThreadKey[webKey]?.syncUpdatedAtMs ?? 0,
    );
    recentlyExecutedKeys.add(draftKey);
    coordinator.publishLocalTombstone({
      draftKey,
      kind: "new",
      environmentId: session.environmentId,
      threadId: session.threadId,
      reason: "executed",
      ...(promotedTo !== undefined && promotedTo !== null ? { promotedTo } : {}),
    });
    return { draftKey, maxUpdatedAtMs };
  }

  const ref = parseScopedThreadKey(webKey);
  if (ref !== null) {
    const draftKey = existingThreadDraftKey(ref.environmentId, ref.threadId);
    const existing = coordinator.engine.getRecord(ref.environmentId, draftKey);
    const maxUpdatedAtMs = Math.max(
      existing?.updatedAtMs ?? 0,
      state.draftsByThreadKey[webKey]?.syncUpdatedAtMs ?? 0,
    );
    recentlyExecutedKeys.add(draftKey);
    coordinator.publishLocalTombstone({
      draftKey,
      kind: "thread",
      environmentId: ref.environmentId,
      threadId: ref.threadId,
      reason: "executed",
    });
    return { draftKey, maxUpdatedAtMs };
  }
  return undefined;
}

export interface DeferredComposerDraftExecution {
  readonly consumedDraft: ConsumedComposerDraft;
  /**
   * Publishes the executed tombstone (with `promotedTo`) once the destination thread exists.
   * Returns `true` when this launch still owns the draft, or `false` if a newer revision
   * superseded it while uploads or launch were in flight.
   */
  readonly commit: () => boolean;
  /**
   * Releases the deferred suppression if thread launch fails so the restored draft syncs again.
   * Returns `true` if a newer revision already superseded the failed launch.
   */
  readonly cancel: () => boolean;
}

/**
 * Prepares a synchronized new-draft promotion without publishing its executed tombstone yet, so
 * other devices do not navigate to a destination thread before uploads and launch create it.
 */
export function prepareDeferredComposerDraftExecution(
  target: ComposerThreadTarget,
  promotedTo: ScopedThreadRef,
): DeferredComposerDraftExecution | undefined {
  const coordinator = activeCoordinator;
  if (coordinator === null) return undefined;
  const state = useComposerDraftStore.getState();
  const webKey = resolveComposerDraftKey(state, target);
  if (webKey === null || isTransientDraftKey(webKey)) return undefined;

  const prev = knownActiveByWebKey.get(webKey);
  const session = state.draftThreadsByThreadKey[webKey];
  const environmentId = prev?.environmentId ?? session?.environmentId;
  const threadId = prev?.threadId ?? session?.threadId;
  const draftKey = prev?.draftKey ?? (session !== undefined ? newThreadDraftKey(webKey) : null);
  if (environmentId === undefined || threadId === undefined || draftKey === null) {
    return undefined;
  }

  const existing = coordinator.engine.getRecord(environmentId, draftKey);
  const maxUpdatedAtMs = Math.max(
    existing?.updatedAtMs ?? 0,
    prev?.syncUpdatedAtMs ?? 0,
    state.draftsByThreadKey[webKey]?.syncUpdatedAtMs ?? 0,
  );
  const originClientId =
    existing?.originClientId ??
    prev?.syncOriginClientId ??
    state.draftsByThreadKey[webKey]?.syncOriginClientId;
  const inFlightLaunch: InFlightDeferredLaunch = {
    draftKey,
    environmentId,
    threadId,
    promotedTo,
    maxUpdatedAtMs,
    ...(originClientId !== undefined ? { originClientId } : {}),
    superseded: false,
  };
  knownActiveByWebKey.delete(webKey);
  recentlyExecutedKeys.add(draftKey);
  inFlightDeferredLaunches.set(webKey, inFlightLaunch);

  const isSuperseded = (): boolean => {
    if (inFlightLaunch.superseded) {
      return true;
    }
    const currentCoordinator = activeCoordinator;
    const latest = currentCoordinator?.engine.getRecord(environmentId, draftKey);
    if (recordSupersedesInFlightLaunch(latest, inFlightLaunch)) {
      return true;
    }
    const liveDraft = useComposerDraftStore.getState().draftsByThreadKey[webKey];
    return liveDraft?.syncUpdatedAtMs !== undefined && liveDraft.syncUpdatedAtMs > maxUpdatedAtMs;
  };

  let settled = false;
  return {
    consumedDraft: { draftKey, maxUpdatedAtMs },
    commit: () => {
      if (settled) return false;
      settled = true;
      inFlightDeferredLaunches.delete(webKey);
      recentlyExecutedKeys.delete(draftKey);
      const currentCoordinator = activeCoordinator;
      if (isSuperseded()) {
        // Ensure the surviving newer draft does not share the already-created threadId with the
        // launched conversation, so neither shell promotion nor later sends collide with it.
        const liveSession = useComposerDraftStore.getState().draftThreadsByThreadKey[webKey];
        if (
          liveSession !== undefined &&
          liveSession.promotedTo == null &&
          liveSession.environmentId === promotedTo.environmentId &&
          liveSession.threadId === promotedTo.threadId
        ) {
          useComposerDraftStore.setState((current) => {
            const currentSession = current.draftThreadsByThreadKey[webKey];
            if (
              currentSession === undefined ||
              currentSession.promotedTo != null ||
              currentSession.environmentId !== promotedTo.environmentId ||
              currentSession.threadId !== promotedTo.threadId
            ) {
              return current;
            }
            return {
              draftThreadsByThreadKey: {
                ...current.draftThreadsByThreadKey,
                [webKey]: {
                  ...currentSession,
                  threadId: inFlightLaunch.replacementThreadId ?? newThreadId(),
                },
              },
            };
          });
        } else if (currentCoordinator !== null) {
          // Hydration already assigned a fresh threadId while suppressed; publish it now so other
          // devices also move off the launched threadId.
          const latest = currentCoordinator.engine.getRecord(environmentId, draftKey);
          if (
            latest?.deletedAtMs === null &&
            latest.payload?.newTarget?.threadId === promotedTo.threadId &&
            liveSession !== undefined &&
            liveSession.promotedTo == null &&
            liveSession.threadId !== promotedTo.threadId
          ) {
            knownActiveByWebKey.delete(webKey);
            handleLocalWebStoreChange();
          }
        }
        return false;
      }
      if (currentCoordinator === null) return true;
      const latest = currentCoordinator.engine.getRecord(environmentId, draftKey);
      if (!isOwnExecutedTombstoneRecord(latest, promotedTo)) {
        currentCoordinator.publishLocalTombstone({
          draftKey,
          kind: prev?.kind ?? "new",
          environmentId,
          threadId,
          reason: "executed",
          promotedTo,
        });
      }
      return true;
    },
    cancel: () => {
      if (settled) return false;
      settled = true;
      inFlightDeferredLaunches.delete(webKey);
      recentlyExecutedKeys.delete(draftKey);
      return isSuperseded();
    },
  };
}
const WEB_PENDING_TOMBSTONES_STORAGE_KEY = "t3code:composer-draft-pending-tombstones:v1";
const PendingTombstonesJson = Schema.fromJsonString(Schema.Array(SyncedComposerDraftRecord));
const decodePendingTombstones = Schema.decodeUnknownOption(PendingTombstonesJson);
const encodePendingTombstones = Schema.encodeSync(PendingTombstonesJson);

function loadPendingWebTombstones(): ReadonlyArray<SyncedComposerDraftRecord> {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(WEB_PENDING_TOMBSTONES_STORAGE_KEY);
    if (raw === null) return [];
    const decoded = decodePendingTombstones(raw);
    if (Option.isNone(decoded)) return [];
    const cutoff = Date.now() - COMPOSER_DRAFT_TOMBSTONE_TTL_MS;
    return decoded.value.filter(
      (record) => record.deletedAtMs !== null && record.deletedAtMs >= cutoff,
    );
  } catch {
    return [];
  }
}

function savePendingWebTombstones(tombstones: ReadonlyArray<SyncedComposerDraftRecord>): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (tombstones.length === 0) {
      localStorage.removeItem(WEB_PENDING_TOMBSTONES_STORAGE_KEY);
      return;
    }
    localStorage.setItem(WEB_PENDING_TOMBSTONES_STORAGE_KEY, encodePendingTombstones(tombstones));
  } catch {
    // Ignore storage quota / private-browsing failures.
  }
}

export function forgetSyncedComposerDraftEnvironment(environmentId: EnvironmentId): void {
  activeCoordinator?.forgetEnvironment(environmentId);
  for (const [webKey, entry] of Array.from(knownActiveByWebKey.entries())) {
    if (entry.environmentId === environmentId) {
      knownActiveByWebKey.delete(webKey);
    }
  }
  for (const [webKey, entry] of Array.from(inFlightDeferredLaunches.entries())) {
    if (entry.environmentId === environmentId) {
      inFlightDeferredLaunches.delete(webKey);
    }
  }
}

onComposerDraftEnvironmentCleared(forgetSyncedComposerDraftEnvironment);

export function restorePersistedWebFreshSessionArms(): void {
  runWithComposerDraftSyncSuppressed(() => {
    const { draftsByThreadKey } = useComposerDraftStore.getState();
    for (const [key, draft] of Object.entries(draftsByThreadKey)) {
      if (draft.freshContext === true && readFreshSessionArm(key) === undefined) {
        armFreshSession(key);
      }
    }
  });
}

export function startComposerDraftSync(): () => void {
  const originClientId = `web:${randomUUID()}`;
  const coordinator = createComposerDraftSyncCoordinator({
    registry: appAtomRegistry,
    originClientId,
    targetsAtom: webComposerDraftSyncTargetsAtom,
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
      applyRemoteComposerDraftRecordsToWebStore(records);
      // Sync local tracking map so remote-applied records are recognized if later deleted locally.
      const snapshot = snapshotWebStoreDrafts();
      knownActiveByWebKey.clear();
      for (const [k, v] of snapshot) {
        knownActiveByWebKey.set(k, v);
      }
    },
    onPendingTombstonesChange: savePendingWebTombstones,
  });
  activeCoordinator = coordinator;

  restorePersistedWebFreshSessionArms();

  // Seed pre-existing local drafts using their persisted revision (or epoch 0 for pre-sync drafts)
  // along with any undelivered local tombstones so stale drafts never resurrect on reload.
  const initialSnapshot = snapshotWebStoreDrafts();
  const seedRecords: SyncedComposerDraftRecord[] = [];
  for (const [webKey, entry] of initialSnapshot) {
    knownActiveByWebKey.set(webKey, entry);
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
  const pendingTombstones = loadPendingWebTombstones();
  if (seedRecords.length > 0 || pendingTombstones.length > 0) {
    coordinator.seedLocal([...seedRecords, ...pendingTombstones]);
  }

  const unsubscribeStore = useComposerDraftStore.subscribe(handleLocalWebStoreChange);
  const unsubscribeFreshSession = appAtomRegistry.subscribe(
    freshSessionArmsAtom,
    handleLocalWebStoreChange,
  );
  const handleVisibility = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      coordinator.flushNow();
    }
  };
  const handleBeforeUnload = () => {
    coordinator.flushNow();
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibility);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("beforeunload", handleBeforeUnload);
  }

  return () => {
    unsubscribeStore();
    unsubscribeFreshSession();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibility);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    }
    coordinator.dispose();
    if (activeCoordinator === coordinator) {
      activeCoordinator = null;
    }
    knownActiveByWebKey.clear();
    recentlyExecutedKeys.clear();
    inFlightDeferredLaunches.clear();
  };
}
