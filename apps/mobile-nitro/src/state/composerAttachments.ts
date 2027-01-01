import { useAtomValue } from "@effect/atom-react";
import { IMAGE_ATTACHMENT_MAX_EDGE } from "@t3tools/client-runtime/image-attachment-size";
import {
  attachmentUploadError,
  type AttachmentUploadStatus,
  createAttachmentUploadRegistry,
} from "@t3tools/client-runtime/state/attachment-uploads";
import {
  clampFileAttachmentUploadBytes,
  createAttachmentEnvironmentAtoms,
  deletePendingAttachmentUpload,
  fileAttachmentTooLargeMessage,
  normalizedJxlUploadLimit,
  parseNormalizedImageUpload,
  runAttachmentUploadCycle,
  verifyPersistedAttachmentUpload,
} from "@t3tools/client-runtime/state/attachments";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { nextPastedTextFileName } from "@t3tools/client-runtime/text-paste";
import {
  type AttachmentCreateUploadUrlInput,
  AuthOrchestrationOperateScope,
  type ChatAttachment,
  type ChatFileAttachment,
  type ChatImageAttachment,
  type EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  type ServerConfig,
  type SyncedComposerDraftAttachmentSource,
} from "@t3tools/contracts";
import { T3UIKit, type PickedAttachment } from "app-t3uikit";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { isAndroidRawJxl } from "../features/files/rawJxlDownload.ts";
import { type MessageResolver, m as mNow } from "../i18n/messages.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import { showAlert } from "../ui/uikit.ts";
import { assetEnvironment } from "./assets.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  environmentSession,
  readEnvironmentScope,
  serverEnvironment,
  sessionHasScope,
} from "./server.ts";

/** A picked photo, video or file waiting in a composer, copied into the app's cache. */
export type DraftAttachment = PickedAttachment & {
  readonly id: string;
  readonly kind: "image" | "video" | "file";
  readonly uploadedAttachmentId?: string;
  readonly uploadEnvironmentId?: EnvironmentId;
  readonly source?: SyncedComposerDraftAttachmentSource;
  readonly normalizedUpload?: {
    readonly environmentId: EnvironmentId;
    readonly descriptor: ChatImageAttachment;
  };
};

type Draft = {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<DraftAttachment>;
};
type UploadResult = string | ChatImageAttachment;

// Uploads held by a send can finish while the draft is empty.
const normalizedUploads = new Map<string, ChatImageAttachment>();
type UploadRequest = {
  readonly environmentId: EnvironmentId;
  readonly attachment: DraftAttachment;
};

const EMPTY: ReadonlyArray<DraftAttachment> = [];
export const composerDraftAttachmentsAtom = Atom.make<Readonly<Record<string, Draft>>>({}).pipe(
  Atom.keepAlive,
);
const draftsAtom = composerDraftAttachmentsAtom;

export function setRemoteDraftAttachments(
  key: string,
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftAttachment>,
): void {
  const current = appAtomRegistry.get(draftsAtom);
  const next = { ...current };
  if (attachments.length === 0) {
    delete next[key];
  } else {
    next[key] = { environmentId, attachments };
  }
  appAtomRegistry.set(draftsAtom, next);
}
const draftAttachmentsAtom = Atom.family((key: string) =>
  Atom.map(draftsAtom, (drafts) => drafts[key]?.attachments ?? EMPTY),
);
const uploadStatusesAtom = Atom.make<Readonly<Record<string, AttachmentUploadStatus>>>({}).pipe(
  Atom.keepAlive,
);
const uploadStatusAtom = Atom.family((key: string) =>
  Atom.map(uploadStatusesAtom, (statuses) => statuses[key]),
);

const attachmentCommands = createAttachmentEnvironmentAtoms(connectionAtomRuntime);
const uploadKey = (environmentId: EnvironmentId, attachmentId: string) =>
  `${environmentId}:${attachmentId}`;

// Match the server's two decoder slots without changing the general upload limit.
const normalizedUploadSlots = new Map<EnvironmentId, Semaphore.Semaphore>();
function normalizedSlotsFor(environmentId: EnvironmentId) {
  let slots = normalizedUploadSlots.get(environmentId);
  if (slots === undefined) {
    slots = Semaphore.makeUnsafe(2);
    normalizedUploadSlots.set(environmentId, slots);
  }
  return slots;
}

export function useDraftAttachments(key: string): ReadonlyArray<DraftAttachment> {
  return useAtomValue(draftAttachmentsAtom(key));
}

export function useAttachmentUploadStatus(
  environmentId: EnvironmentId,
  attachmentId: string,
): AttachmentUploadStatus | undefined {
  return useAtomValue(uploadStatusAtom(uploadKey(environmentId, attachmentId)));
}

type UploadConfig = Pick<ServerConfig, "environment"> | null;

function shouldNormalizeJxl(attachment: PickedAttachment, config: UploadConfig): boolean {
  const limit = normalizedJxlUploadLimit(config?.environment.capabilities);
  return (
    Platform.OS === "android" &&
    attachment.kind === "file" &&
    (attachment.mimeType.toLowerCase() === "image/jxl" || /\.jxl$/i.test(attachment.name)) &&
    limit !== undefined &&
    attachment.sizeBytes > 0 &&
    attachment.sizeBytes <= limit
  );
}

/** apps/mobile's canUploadComposerAttachment: images need an upload-capable host, files its file cap. */
function canUpload(attachment: DraftAttachment, config: UploadConfig): boolean {
  const capabilities = config?.environment.capabilities;
  if (capabilities === undefined) return false;
  if (shouldNormalizeJxl(attachment, config)) return true;
  if (attachment.kind === "image") return true;
  return (
    capabilities.fileAttachments !== undefined &&
    attachment.sizeBytes <=
      clampFileAttachmentUploadBytes(capabilities.fileAttachments.maxUploadBytes)
  );
}

function imageMimeType(attachment: DraftAttachment) {
  const mimeType = PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.find(
    (type) => type === attachment.mimeType.toLowerCase(),
  );
  if (mimeType === undefined) throw new Error(`Unsupported image type for '${attachment.name}'.`);
  return mimeType;
}

function uploadInput(
  attachment: DraftAttachment,
  config: UploadConfig,
): AttachmentCreateUploadUrlInput {
  const fields = { name: attachment.name, sizeBytes: attachment.sizeBytes };
  if (shouldNormalizeJxl(attachment, config)) {
    return { type: "normalized-image", ...fields, mimeType: "image/jxl" };
  }
  return attachment.kind === "image"
    ? { ...fields, mimeType: imageMimeType(attachment) }
    : { type: "file" as const, ...fields, mimeType: attachment.mimeType };
}

function attachmentReference(
  attachment: DraftAttachment,
  id: string,
): ChatImageAttachment | ChatFileAttachment {
  const fields = { id, name: attachment.name, sizeBytes: attachment.sizeBytes };
  if (attachment.kind === "image") {
    const source =
      attachment.source && "kind" in attachment.source && attachment.source.kind === "snap-shot"
        ? attachment.source
        : undefined;
    return {
      type: "image",
      ...fields,
      mimeType: imageMimeType(attachment),
      ...(source !== undefined ? { source } : {}),
    };
  }
  const source = attachment.source && "_tag" in attachment.source ? attachment.source : undefined;
  return {
    type: "file",
    ...fields,
    mimeType: attachment.mimeType,
    ...(source !== undefined ? { source } : {}),
  };
}

const UPLOAD_STALL_CHECK_MS = 10_000;

/** Streams the cached file to the upload URL natively; aborting the signal cancels it. */
async function transfer(
  url: string,
  attachment: DraftAttachment,
  upload: AttachmentCreateUploadUrlInput,
  signal: AbortSignal,
  onProgress: (progress: number) => void,
  onTransportFailure: () => void,
): Promise<void | ChatImageAttachment> {
  signal.throwIfAborted();
  const id = randomUUID();
  const cancel = () => t3Platform().cancelUpload(id);
  signal.addEventListener("abort", cancel);
  // Native uploads to an origin that stopped accepting connections can hang without rejecting.
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const armStallCheck = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      onTransportFailure();
      armStallCheck();
    }, UPLOAD_STALL_CHECK_MS);
  };
  armStallCheck();
  const progress = (fraction: number) => {
    armStallCheck();
    onProgress(fraction);
  };
  let response: number | { status: number; body: string };
  try {
    response =
      upload.type === "normalized-image"
        ? await t3Platform().uploadCacheFileWithResponse(
            id,
            url,
            attachment.path,
            upload.mimeType,
            progress,
          )
        : await t3Platform().uploadCacheFile(id, url, attachment.path, upload.mimeType, progress);
  } catch (cause) {
    if (!signal.aborted) {
      onTransportFailure();
    }
    throw cause;
  } finally {
    clearTimeout(stallTimer);
    signal.removeEventListener("abort", cancel);
  }
  if (typeof response !== "number")
    return parseNormalizedImageUpload(response.status, response.body);
  if (response < 200 || response >= 300) {
    throw new Error(`Upload failed for '${attachment.name}' (${response}).`);
  }
}

const uploadAttachment = Effect.fn("ComposerAttachments.upload")(function* (
  request: UploadRequest,
  onProgress: (progress: number) => void,
) {
  const { environmentId, attachment } = request;
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
    return yield* attachmentUploadError(new Error("This connection cannot upload attachments."));
  }
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  if (!canUpload(attachment, config)) {
    return yield* attachmentUploadError(
      new Error("This server does not support these attachments."),
    );
  }
  const upload = yield* Effect.try({
    try: () => uploadInput(attachment, config),
    catch: attachmentUploadError,
  });
  const saved = attachment.normalizedUpload;
  if (upload.type === "normalized-image" && saved?.environmentId === environmentId) {
    const verification = yield* verifyPersistedAttachmentUpload({
      registry: appAtomRegistry,
      createAssetUrl: assetEnvironment.createUrl,
      environmentId,
      attachmentId: saved.descriptor.id,
    });
    if (verification.status === "verified") return saved.descriptor;
    if (verification.status === "failed") return yield* attachmentUploadError(verification.error);
    clearCompletedUpload(request);
  }
  const checkHttpOrigin = () => {
    void runAtomCommand(appAtomRegistry, attachmentCommands.checkHttpOrigin, environmentId, {
      reportFailure: false,
      reportDefect: false,
    });
  };
  const cycle = runAttachmentUploadCycle({
    registry: appAtomRegistry,
    createUploadUrl: attachmentCommands.createUploadUrl,
    remove: attachmentCommands.remove,
    environmentId,
    upload,
    // Resolved at transfer time: a reconnect may move the base URL.
    resolveUploadUrl: (relativeUrl) => {
      const connection = appAtomRegistry.get(
        environmentSession.preparedConnectionValueAtom(environmentId),
      );
      return Option.isNone(connection)
        ? null
        : resolveAssetUrl(connection.value.httpBaseUrl, relativeUrl);
    },
    transport: (url) =>
      Effect.tryPromise({
        try: (signal) => transfer(url, attachment, upload, signal, onProgress, checkHttpOrigin),
        catch: attachmentUploadError,
      }),
  });
  const result = yield* upload.type === "normalized-image"
    ? cycle.pipe(Semaphore.withPermits(normalizedSlotsFor(environmentId), 1))
    : cycle;
  if (result.status === "uploaded") return result.descriptor ?? result.attachmentId;
  if (result.attachmentId !== null) {
    deletePendingAttachmentUpload({
      registry: appAtomRegistry,
      remove: attachmentCommands.remove,
      environmentId,
      attachmentId: result.attachmentId,
    });
  }
  return yield* attachmentUploadError(
    result.error instanceof Error
      ? result.error
      : new Error(`Upload failed for '${attachment.name}'.`),
  );
});

// Draft attachments upload as soon as their environment is connected and operable, like
// apps/mobile's composer upload worker; a send joins the running upload.
const uploadRequestsAtom = Atom.make((get) =>
  Object.values(get(draftsAtom)).flatMap(({ environmentId, attachments }) => {
    if (
      !sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      ) ||
      Option.isNone(get(environmentSession.preparedConnectionValueAtom(environmentId)))
    ) {
      return [];
    }
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return attachments
      .filter((attachment) => attachment.path !== "" && canUpload(attachment, config))
      .map((attachment) => ({ environmentId, attachment }));
  }),
).pipe(Atom.withLabel("nitro:composer-attachment-upload-requests"));

function clearCompletedUpload(request: UploadRequest): void {
  const { environmentId, attachment } = request;
  normalizedUploads.delete(uploadKey(environmentId, attachment.id));
  const drafts = appAtomRegistry.get(draftsAtom);
  for (const [draftKey, draft] of Object.entries(drafts)) {
    if (draft.environmentId !== environmentId) continue;
    const current = draft.attachments.find((candidate) => candidate.id === attachment.id);
    if (
      current === undefined ||
      (current.normalizedUpload === undefined &&
        current.uploadedAttachmentId === undefined &&
        current.uploadEnvironmentId === undefined)
    ) {
      continue;
    }
    appAtomRegistry.set(draftsAtom, {
      ...appAtomRegistry.get(draftsAtom),
      [draftKey]: {
        ...draft,
        attachments: draft.attachments.map((candidate) => {
          if (candidate !== current) return candidate;
          const {
            normalizedUpload: _clearedNormalized,
            uploadedAttachmentId: _clearedId,
            uploadEnvironmentId: _clearedEnv,
            ...rest
          } = candidate;
          return rest;
        }),
      },
    });
  }
}

function recordCompletedUpload(request: UploadRequest, result: UploadResult): void {
  const { environmentId, attachment } = request;
  const key = uploadKey(environmentId, attachment.id);
  const descriptor = typeof result === "string" ? undefined : result;
  const uploadedAttachmentId = typeof result === "string" ? result : result.id;
  if (descriptor === undefined) normalizedUploads.delete(key);
  else normalizedUploads.set(key, descriptor);
  const drafts = appAtomRegistry.get(draftsAtom);
  for (const [draftKey, draft] of Object.entries(drafts)) {
    if (draft.environmentId !== environmentId) continue;
    const current = draft.attachments.find((candidate) => candidate.id === attachment.id);
    if (
      current === undefined ||
      (current.uploadedAttachmentId === uploadedAttachmentId &&
        current.uploadEnvironmentId === environmentId &&
        current.normalizedUpload?.descriptor === descriptor)
    ) {
      continue;
    }
    appAtomRegistry.set(draftsAtom, {
      ...appAtomRegistry.get(draftsAtom),
      [draftKey]: {
        ...draft,
        attachments: draft.attachments.map((candidate) => {
          if (candidate !== current) return candidate;
          const { normalizedUpload: _previousNormalized, ...rest } = candidate;
          return {
            ...rest,
            uploadedAttachmentId,
            uploadEnvironmentId: environmentId,
            ...(descriptor !== undefined
              ? { normalizedUpload: { environmentId, descriptor } }
              : {}),
          };
        }),
      },
    });
  }
}

let registry: ReturnType<typeof createRegistry> | null = null;
function createRegistry() {
  const uploads = createAttachmentUploadRegistry<UploadRequest, UploadResult>({
    key: (request) => uploadKey(request.environmentId, request.attachment.id),
    environmentId: (request) => request.environmentId,
    concurrencyPerEnvironment: 3,
    upload: uploadAttachment,
    onUploaded: (request, result) => Effect.sync(() => recordCompletedUpload(request, result)),
    onChange: (statuses) => {
      for (const key of normalizedUploads.keys()) {
        if (statuses[key] === undefined) normalizedUploads.delete(key);
      }
      appAtomRegistry.set(uploadStatusesAtom, statuses);
    },
  });
  appAtomRegistry.subscribe(uploadRequestsAtom, (requests) => uploads.sync(requests), {
    immediate: true,
  });
  return uploads;
}
function uploads() {
  registry ??= createRegistry();
  return registry;
}

export function retryAttachmentUpload(environmentId: EnvironmentId, attachmentId: string): void {
  uploads().retry(uploadKey(environmentId, attachmentId));
}

export function invalidateAttachmentUpload(
  environmentId: EnvironmentId,
  attachmentId: string,
): void {
  const key = uploadKey(environmentId, attachmentId);
  normalizedUploads.delete(key);
  registry?.restart(key);
}

function setDraft(
  key: string,
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftAttachment>,
) {
  uploads();
  const { [key]: _previous, ...rest } = appAtomRegistry.get(draftsAtom);
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const scoped = attachments.map((attachment) => {
    let next = attachment;
    if (next.uploadEnvironmentId !== undefined && next.uploadEnvironmentId !== environmentId) {
      const { uploadedAttachmentId: _id, uploadEnvironmentId: _env, ...local } = next;
      next = local;
    }
    if (next.normalizedUpload === undefined) return next;
    if (
      next.normalizedUpload.environmentId === environmentId &&
      (next.path === "" || config === null || shouldNormalizeJxl(next, config))
    ) {
      return next;
    }
    const { normalizedUpload: _reference, ...local } = next;
    return local;
  });
  appAtomRegistry.set(
    draftsAtom,
    scoped.length === 0 ? rest : { ...rest, [key]: { environmentId, attachments: scoped } },
  );
}

export function readDraftAttachments(key: string): ReadonlyArray<DraftAttachment> {
  return appAtomRegistry.get(draftsAtom)[key]?.attachments ?? EMPTY;
}

/** Deletes the attachments' cached copies. */
export function discardAttachmentFiles(attachments: ReadonlyArray<DraftAttachment>): void {
  for (const attachment of attachments) {
    void t3Platform()
      .removeCacheFiles(attachment.path)
      .catch(() => undefined);
    if (attachment.thumbnailPath !== "") {
      void t3Platform()
        .removeCacheFiles(attachment.thumbnailPath)
        .catch(() => undefined);
    }
  }
}

export function removeDraftAttachment(key: string, environmentId: EnvironmentId, id: string): void {
  const attachments = readDraftAttachments(key);
  setDraft(
    key,
    environmentId,
    attachments.filter((attachment) => attachment.id !== id),
  );
  discardAttachmentFiles(attachments.filter((attachment) => attachment.id === id));
}

export function clearDraftAttachments(key: string, environmentId: EnvironmentId): void {
  const attachments = readDraftAttachments(key);
  setDraft(key, environmentId, EMPTY);
  discardAttachmentFiles(attachments);
}

/** Puts attachments back in the draft ahead of any picked since, e.g. after a failed send. */
export function restoreDraftAttachments(
  key: string,
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftAttachment>,
): void {
  const ids = new Set(attachments.map((attachment) => attachment.id));
  setDraft(key, environmentId, [
    ...attachments.map((attachment) => {
      const descriptor = normalizedUploads.get(uploadKey(environmentId, attachment.id));
      return descriptor === undefined
        ? attachment
        : { ...attachment, normalizedUpload: { environmentId, descriptor } };
    }),
    ...readDraftAttachments(key).filter((attachment) => !ids.has(attachment.id)),
  ]);
}

/** Moves draft attachments between keys without deleting their cached files or uploads. */
export function moveDraftAttachments(
  fromKey: string,
  toKey: string,
  environmentId: EnvironmentId,
): void {
  const attachments = readDraftAttachments(fromKey);
  if (attachments.length === 0) return;
  const release = holdDraftAttachments(environmentId, attachments);
  try {
    restoreDraftAttachments(toKey, environmentId, attachments);
    setDraft(fromKey, environmentId, EMPTY);
  } finally {
    release();
  }
}

/** Keeps `attachments`'s uploads alive until `release` without mutating the draft store. */
export function holdDraftAttachments(
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftAttachment>,
): () => void {
  const releases = attachments.map((attachment) => uploads().hold({ environmentId, attachment }));
  return () => {
    for (const release of releases) release();
  };
}

/**
 * Takes `attachments` out of the draft for a send, keeping their uploads until `release`, so a
 * failed send puts them back ({@linkcode restoreDraftAttachments}) without uploading again.
 */
export function takeDraftAttachments(
  key: string,
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftAttachment>,
  expectedUploadIds?: ReadonlyMap<string, string>,
): () => void {
  const release = holdDraftAttachments(environmentId, attachments);
  const byId = new Map(attachments.map((attachment) => [attachment.id, attachment] as const));
  setDraft(
    key,
    environmentId,
    readDraftAttachments(key).filter((current) => {
      const submitted = byId.get(current.id);
      if (submitted === undefined) return true;
      const expectedUploadId = expectedUploadIds?.get(current.id) ?? submitted.uploadedAttachmentId;
      if (
        current.uploadedAttachmentId !== undefined &&
        expectedUploadId !== undefined &&
        current.uploadedAttachmentId !== expectedUploadId
      ) {
        return true;
      }
      if (
        current.uploadEnvironmentId !== undefined &&
        submitted.uploadEnvironmentId !== undefined &&
        current.uploadEnvironmentId !== submitted.uploadEnvironmentId
      ) {
        return true;
      }
      return false;
    }),
  );
  return release;
}

/** apps/mobile's composerAttachmentUploadBlockReason: a failed upload blocks send until retried. */
export function attachmentSendBlockReason(
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<{ readonly id: string }>,
  statuses: Readonly<Record<string, AttachmentUploadStatus>>,
  resolve: MessageResolver = mNow,
): string | null {
  if (attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
    return resolve(
      msg`Remove attachments until there are at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }}.`,
    );
  }
  return attachments.some(
    (attachment) => statuses[uploadKey(environmentId, attachment.id)]?.status === "failed",
  )
    ? resolve(msg("Retry or remove the failed attachment"))
    : null;
}

export function useAttachmentUploadStatuses() {
  return useAtomValue(uploadStatusesAtom);
}

/** One attachment's upload for a send: joins the composer's, verifying one that finished earlier. */
const uploadForSend = Effect.fn("ComposerAttachments.uploadForSend")(function* (
  request: UploadRequest,
) {
  if (
    request.attachment.path === "" &&
    request.attachment.uploadedAttachmentId !== undefined &&
    request.attachment.uploadEnvironmentId === request.environmentId
  ) {
    const verification = yield* verifyPersistedAttachmentUpload({
      registry: appAtomRegistry,
      createAssetUrl: assetEnvironment.createUrl,
      environmentId: request.environmentId,
      attachmentId: request.attachment.uploadedAttachmentId,
    });
    if (verification.status === "verified") {
      return request.attachment.normalizedUpload?.environmentId === request.environmentId
        ? request.attachment.normalizedUpload.descriptor
        : request.attachment.uploadedAttachmentId;
    }
    if (verification.status === "failed") {
      return yield* attachmentUploadError(verification.error);
    }
    return yield* attachmentUploadError(
      new Error(mNow(msg("This attachment is no longer available. Attach the file again."))),
    );
  }
  const queue = uploads();
  const key = uploadKey(request.environmentId, request.attachment.id);
  // An upload that finished earlier can outlive the server's pending-upload sweep.
  const finishedEarlier = queue.status(key)?.status === "ready";
  let result = yield* queue.upload(request);
  const expectedId =
    request.attachment.uploadEnvironmentId === request.environmentId
      ? request.attachment.uploadedAttachmentId
      : undefined;
  const resultId = typeof result === "string" ? result : result.id;
  if (expectedId !== undefined && resultId !== expectedId) {
    normalizedUploads.delete(key);
    queue.restart(key);
    result = yield* queue.upload(request);
  }
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(request.environmentId));
  if ((typeof result !== "string") !== shouldNormalizeJxl(request.attachment, config)) {
    clearCompletedUpload(request);
    queue.restart(key);
    return yield* queue.upload({
      ...request,
      attachment: { ...request.attachment, normalizedUpload: undefined },
    });
  }
  if (!finishedEarlier) return result;
  const verification = yield* verifyPersistedAttachmentUpload({
    registry: appAtomRegistry,
    createAssetUrl: assetEnvironment.createUrl,
    environmentId: request.environmentId,
    attachmentId: typeof result === "string" ? result : result.id,
  });
  if (verification.status === "verified") return result;
  if (verification.status === "failed") return yield* attachmentUploadError(verification.error);
  clearCompletedUpload(request);
  queue.restart(key);
  return yield* queue.upload({
    ...request,
    attachment: { ...request.attachment, normalizedUpload: undefined },
  });
});

/** Uploads the attachments in order and resolves their message references, or an error to show. */
export async function uploadAttachmentsForSend(
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<DraftAttachment>,
): Promise<
  | {
      readonly _tag: "Ready";
      readonly references: ReadonlyArray<ChatImageAttachment | ChatFileAttachment>;
      readonly draftAttachments: ReadonlyArray<DraftAttachment>;
    }
  | { readonly _tag: "Failed"; readonly message: string }
> {
  if (attachments.length === 0)
    return { _tag: "Ready", references: [], draftAttachments: attachments };
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const unsupported = attachments.find((attachment) => !canUpload(attachment, config));
  if (unsupported !== undefined) {
    return {
      _tag: "Failed",
      message:
        unsupported.kind === "image"
          ? mNow(msg("This server does not support image uploads."))
          : mNow(msg("This server does not support file attachments.")),
    };
  }
  return Effect.runPromise(
    Effect.forEach(attachments, (attachment) => uploadForSend({ environmentId, attachment })).pipe(
      Effect.match({
        onSuccess: (results) => ({
          _tag: "Ready" as const,
          references: results.map((result, index) => {
            const attachment = attachments[index]!;
            if (typeof result === "string") {
              return attachmentReference(attachment, result);
            }
            const imageSource =
              attachment.source &&
              "kind" in attachment.source &&
              attachment.source.kind === "snap-shot"
                ? attachment.source
                : undefined;
            return imageSource !== undefined && result.source === undefined
              ? { ...result, source: imageSource }
              : result;
          }),
          draftAttachments: attachments.map((attachment, index) => {
            const result = results[index]!;
            if (typeof result !== "string") {
              if (
                attachment.normalizedUpload?.environmentId === environmentId &&
                attachment.normalizedUpload.descriptor === result
              )
                return attachment;
              return { ...attachment, normalizedUpload: { environmentId, descriptor: result } };
            }
            if (attachment.normalizedUpload === undefined) return attachment;
            const { normalizedUpload: _reference, ...local } = attachment;
            return local;
          }),
        }),
        onFailure: (error) => ({ _tag: "Failed" as const, message: error.message }),
      }),
    ),
  );
}

let picker: T3UIKit | undefined;

function pickerOptions(selectionLimit: number, includeVideos: boolean, config: UploadConfig) {
  const capabilities = config?.environment.capabilities;
  const maxNormalizedImageBytes =
    Platform.OS === "android" ? (normalizedJxlUploadLimit(capabilities) ?? 0) : 0;
  return {
    selectionLimit,
    includeVideos,
    allowRawJxl: maxNormalizedImageBytes > 0,
    maxNormalizedImageBytes,
    maxFileBytes: clampFileAttachmentUploadBytes(
      capabilities?.fileAttachments?.maxUploadBytes ??
        (config === null ? PROVIDER_SEND_TURN_MAX_FILE_BYTES : 0),
    ),
    maxImageBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
    maxImageEdge: IMAGE_ATTACHMENT_MAX_EDGE,
    imageMimeTypes: [...PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES],
  };
}

const ATTACHMENT_LIMIT_MESSAGE = msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments per message.`;

/** apps/mobile's onNativePasteImages: pasted or dropped images join the draft, fitted like picks. */
export async function addPastedImages(input: {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly fileURLs: ReadonlyArray<string>;
}): Promise<void> {
  const title = mNow(msg("Could not paste images"));
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(input.environmentId));
  const remaining = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - readDraftAttachments(input.key).length;
  if (remaining <= 0) {
    void showAlert(title, mNow(ATTACHMENT_LIMIT_MESSAGE));
    return;
  }
  picker ??= new T3UIKit();
  let result: Awaited<ReturnType<T3UIKit["importAttachmentFiles"]>>;
  try {
    result = await picker.importAttachmentFiles(
      input.fileURLs.slice(0, remaining),
      pickerOptions(remaining, false, config),
    );
  } catch {
    void showAlert(title, mNow(msg("Try again.")));
    return;
  }
  const accepted: DraftAttachment[] = [];
  const rejected: DraftAttachment[] = [];
  for (const picked of result.attachments) {
    const attachment: DraftAttachment = {
      ...picked,
      kind: picked.kind === "image" ? "image" : "file",
      id: randomUUID(),
    };
    if (
      Platform.OS === "android" &&
      picked.mimeType === "image/jxl" &&
      !canUpload(attachment, config)
    ) {
      rejected.push(attachment);
    } else {
      accepted.push(attachment);
    }
  }
  discardAttachmentFiles(rejected);
  if (accepted.length > 0) {
    setDraft(input.key, input.environmentId, [...readDraftAttachments(input.key), ...accepted]);
  }
  const problems = [
    ...(input.fileURLs.length > remaining ? [mNow(ATTACHMENT_LIMIT_MESSAGE)] : []),
    ...(result.failedNames.length > 0 || rejected.length > 0
      ? [mNow(msg("Some images could not be read."))]
      : []),
  ];
  if (problems.length > 0) void showAlert(title, problems.join("\n\n"));
}

/**
 * apps/mobile's onNativePasteText: a paste too long for the draft becomes a `pasted-text.txt`
 * attachment. Resolves false when the server cannot take it as a file, so the caller can insert it.
 */
export async function addPastedTextAttachment(input: {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly text: string;
}): Promise<boolean> {
  const title = mNow(msg("Could not attach pasted text"));
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(input.environmentId));
  const maxUploadBytes = config?.environment.capabilities.fileAttachments?.maxUploadBytes;
  if (maxUploadBytes === undefined) return false;
  const existing = readDraftAttachments(input.key);
  if (existing.length >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
    void showAlert(title, mNow(ATTACHMENT_LIMIT_MESSAGE));
    return true;
  }
  const name = nextPastedTextFileName(existing.map((attachment) => attachment.name));
  const sizeBytes = new TextEncoder().encode(input.text).byteLength;
  const limit = clampFileAttachmentUploadBytes(maxUploadBytes);
  if (sizeBytes > limit) {
    void showAlert(title, fileAttachmentTooLargeMessage(name, limit, mNow));
    return true;
  }
  const id = randomUUID();
  const path = `composer-attachments/${id}-${name}`;
  try {
    await t3Platform().writeCacheFile(path, input.text);
  } catch {
    void showAlert(title, mNow(msg("Try again.")));
    return true;
  }
  setDraft(input.key, input.environmentId, [
    ...readDraftAttachments(input.key),
    {
      id,
      kind: "file",
      path,
      name,
      mimeType: "text/plain;charset=utf-8",
      sizeBytes,
      width: 0,
      height: 0,
      thumbnailPath: "",
      source: { _tag: "pasted-text" },
    },
  ]);
  return true;
}

export function remoteDraftImageDescriptor(
  attachment: DraftAttachment,
  environmentId: EnvironmentId,
): ChatImageAttachment | undefined {
  if (attachment.normalizedUpload?.environmentId === environmentId) {
    return attachment.normalizedUpload.descriptor;
  }
  if (
    attachment.kind === "image" &&
    attachment.path === "" &&
    attachment.uploadedAttachmentId !== undefined &&
    attachment.uploadEnvironmentId === environmentId
  ) {
    return {
      type: "image",
      id: attachment.uploadedAttachmentId,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
    };
  }
  return undefined;
}

export function remoteDraftAttachmentDescriptor(
  attachment: DraftAttachment,
  environmentId: EnvironmentId,
): ChatAttachment | undefined {
  const imageDescriptor = remoteDraftImageDescriptor(attachment, environmentId);
  if (imageDescriptor !== undefined) {
    return imageDescriptor;
  }
  if (
    attachment.path === "" &&
    attachment.uploadedAttachmentId !== undefined &&
    attachment.uploadEnvironmentId === environmentId
  ) {
    return {
      type: "file",
      id: attachment.uploadedAttachmentId,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
    };
  }
  return undefined;
}

export function previewDraftAttachments(
  attachments: ReadonlyArray<DraftAttachment>,
  id: string,
  environmentId: EnvironmentId,
  openUploaded: (attachment: ChatAttachment, gallery: ChatAttachment[]) => void,
): void {
  const selected = attachments.find((attachment) => attachment.id === id);
  if (selected === undefined) return;
  const uploadedDescriptor = remoteDraftAttachmentDescriptor(selected, environmentId);
  if (uploadedDescriptor !== undefined) {
    openUploaded(
      uploadedDescriptor,
      attachments.flatMap((attachment) => {
        const descriptor = remoteDraftAttachmentDescriptor(attachment, environmentId);
        return descriptor !== undefined ? [descriptor] : [];
      }),
    );
    return;
  }
  if (selected.path === "") return;
  const isRawJxl = (attachment: DraftAttachment) =>
    isAndroidRawJxl(attachment) || isAndroidRawJxl({ name: attachment.path });
  picker ??= new T3UIKit();
  if (isRawJxl(selected)) {
    picker.openCacheFile(selected.path, selected.name);
    return;
  }
  const local = attachments.filter(
    (attachment) => attachment.path !== "" && (Platform.OS !== "android" || !isRawJxl(attachment)),
  );
  const selectedIndex = local.indexOf(selected);
  if (selectedIndex < 0) return;
  picker.previewCacheFiles(
    local.map((attachment) => attachment.path),
    local.map((attachment) => attachment.name),
    selectedIndex,
  );
}

/**
 * apps/mobile's Photo Library and Choose Files: picks into the draft up to the per-message cap,
 * alerting what could not be attached.
 */
export async function pickDraftAttachments(input: {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly source: "media" | "files";
}): Promise<void> {
  const { key, environmentId, source } = input;
  const title =
    source === "media"
      ? mNow(msg("Could not attach photo or video"))
      : mNow(msg("Could not attach file"));
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const maxUploadBytes = config?.environment.capabilities.fileAttachments?.maxUploadBytes;
  const allowRawJxl =
    Platform.OS === "android" &&
    normalizedJxlUploadLimit(config?.environment.capabilities) !== undefined;
  if (source === "files" && maxUploadBytes === undefined && !allowRawJxl) {
    void showAlert(title, mNow(msg("This server does not support file attachments.")));
    return;
  }
  const remaining = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - readDraftAttachments(key).length;
  if (remaining <= 0) {
    void showAlert(title, mNow(ATTACHMENT_LIMIT_MESSAGE));
    return;
  }
  picker ??= new T3UIKit();
  const options = pickerOptions(remaining, maxUploadBytes !== undefined, config);
  let result: Awaited<ReturnType<T3UIKit["pickMedia"]>>;
  try {
    result =
      source === "media" ? await picker.pickMedia(options) : await picker.pickDocuments(options);
  } catch {
    void showAlert(
      title,
      source === "media"
        ? mNow(msg("Could not open the photo library."))
        : mNow(msg("Could not open the file picker.")),
    );
    return;
  }
  const fileLimit = clampFileAttachmentUploadBytes(
    maxUploadBytes ?? PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  );
  const problems = result.failedNames.map((name) => mNow(msg`Could not read '${{ name }}'.`));
  const accepted: DraftAttachment[] = [];
  const rejected: PickedAttachment[] = [];
  for (const picked of result.attachments) {
    const kind = picked.kind === "image" || picked.kind === "video" ? picked.kind : "file";
    const problem =
      accepted.length >= remaining
        ? mNow(ATTACHMENT_LIMIT_MESSAGE)
        : kind === "video" && source === "media" && maxUploadBytes === undefined
          ? mNow(msg("Video attachments are unavailable here."))
          : kind !== "image" && !shouldNormalizeJxl(picked, config)
            ? maxUploadBytes === undefined && config !== null
              ? mNow(msg("This server does not support file attachments."))
              : picked.sizeBytes > fileLimit
                ? fileAttachmentTooLargeMessage(picked.name, fileLimit, mNow)
                : null
            : null;
    if (problem === null) {
      accepted.push({ ...picked, kind, id: randomUUID() });
    } else {
      rejected.push(picked);
      if (!problems.includes(problem)) problems.push(problem);
    }
  }
  discardAttachmentFiles(rejected.map((picked) => ({ ...picked, id: "", kind: "file" })));
  if (accepted.length > 0) {
    setDraft(key, environmentId, [...readDraftAttachments(key), ...accepted]);
  }
  if (problems.length > 0) void showAlert(title, problems.join("\n\n"));
}

/**
 * Imports files shared from another app (iOS Share Extension or Android Share Intent) into a
 * composer draft, enforcing per-message count and server file-size caps.
 */
export async function addSharedAttachmentFiles(input: {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly fileURLs: ReadonlyArray<string>;
}): Promise<{ readonly addedCount: number; readonly warnings: ReadonlyArray<string> }> {
  if (input.fileURLs.length === 0) return { addedCount: 0, warnings: [] };
  const remaining = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - readDraftAttachments(input.key).length;
  if (remaining <= 0) {
    return { addedCount: 0, warnings: [mNow(ATTACHMENT_LIMIT_MESSAGE)] };
  }
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(input.environmentId));
  const maxUploadBytes = config?.environment.capabilities.fileAttachments?.maxUploadBytes;
  const fileLimit = clampFileAttachmentUploadBytes(
    maxUploadBytes ?? PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  );
  const warnings: string[] = [];
  if (input.fileURLs.length > remaining) {
    warnings.push(mNow(ATTACHMENT_LIMIT_MESSAGE));
  }
  picker ??= new T3UIKit();
  let result: Awaited<ReturnType<T3UIKit["importAttachmentFiles"]>>;
  try {
    result = await picker.importAttachmentFiles(input.fileURLs.slice(0, remaining), {
      ...pickerOptions(remaining, true, config),
      allowRawJxl: true,
    });
  } catch {
    return {
      addedCount: 0,
      warnings: [...warnings, mNow(msg("Could not import shared content."))],
    };
  }
  for (const failed of result.failedNames) {
    warnings.push(mNow(msg`Could not read '${{ name: failed }}'.`));
  }
  const accepted: DraftAttachment[] = [];
  const rejected: PickedAttachment[] = [];
  for (const picked of result.attachments) {
    const kind = picked.kind === "image" || picked.kind === "video" ? picked.kind : "file";
    const problem =
      accepted.length >= remaining
        ? mNow(ATTACHMENT_LIMIT_MESSAGE)
        : picked.sizeBytes <= 0
          ? mNow(msg`'${{ name: picked.name }}' is empty or could not be read.`)
          : kind !== "image" &&
              !shouldNormalizeJxl(picked, config) &&
              config !== null &&
              maxUploadBytes === undefined
            ? mNow(
                msg`'${{ name: picked.name }}' was skipped because this server does not support files.`,
              )
            : kind !== "image" &&
                !shouldNormalizeJxl(picked, config) &&
                picked.sizeBytes > fileLimit
              ? fileAttachmentTooLargeMessage(picked.name, fileLimit, mNow)
              : null;
    if (problem === null) {
      accepted.push({ ...picked, kind, id: randomUUID() });
    } else {
      rejected.push(picked);
      if (!warnings.includes(problem)) warnings.push(problem);
    }
  }
  discardAttachmentFiles(rejected.map((picked) => ({ ...picked, id: "", kind: "file" })));
  if (accepted.length > 0) {
    setDraft(input.key, input.environmentId, [...readDraftAttachments(input.key), ...accepted]);
  }
  return { addedCount: accepted.length, warnings };
}
