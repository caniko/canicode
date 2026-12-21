import { useAtomValue } from "@effect/atom-react";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  type ComposerContextRecord,
  type EnvironmentId,
  OrchestrationMessageContext,
  SyncedComposerDraftPayload,
  SyncedNewThreadDraftTarget,
} from "@t3tools/contracts";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as Equal from "effect/Equal";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";

import { t3Platform } from "../platform/native.ts";
import { appAtomRegistry } from "./registry.ts";

/**
 * apps/mobile's composer drafts: each composer's unsent text and the context records its mention
 * chips name, kept as a file beside the environment caches so a draft survives leaving the thread
 * and relaunching. Attachments stay in `composerAttachments.ts`.
 */
const DRAFTS_FILE = "composer-drafts.json";
const SAVE_DELAY_MS = 300;
const QUEUED_EDIT_PREFIX = "queued-edit:";

export function queuedEditDraftKey(ref: {
  readonly environmentId: string;
  readonly threadId: string;
}): string {
  return `${QUEUED_EDIT_PREFIX}${ref.environmentId}:${ref.threadId}`;
}

export function isQueuedEditDraftKey(key: string): boolean {
  return key.startsWith(QUEUED_EDIT_PREFIX);
}

export interface ComposerDraft {
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  readonly syncUpdatedAtMs?: number;
  readonly syncOriginClientId?: string;
  readonly syncPayload?: SyncedComposerDraftPayload;
  readonly newTarget?: SyncedNewThreadDraftTarget;
}

const EMPTY_DRAFT: ComposerDraft = { text: "", records: [] };

const DraftsDocument = Schema.Struct({
  version: Schema.Literal(1),
  drafts: Schema.Record(
    Schema.String,
    Schema.Struct({
      text: Schema.String,
      context: Schema.optional(OrchestrationMessageContext),
      syncUpdatedAtMs: Schema.optional(Schema.Number),
      syncOriginClientId: Schema.optional(Schema.String),
      syncPayload: Schema.optional(SyncedComposerDraftPayload),
      newTarget: Schema.optional(SyncedNewThreadDraftTarget),
    }),
  ),
});
const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(DraftsDocument));
const encodeDocument = Schema.encodeUnknownSync(Schema.fromJsonString(DraftsDocument));

export const composerDraftsAtom = Atom.make<{
  readonly drafts: Readonly<Record<string, ComposerDraft>>;
  readonly ready: boolean;
}>({ drafts: {}, ready: false }).pipe(Atom.keepAlive, Atom.withLabel("nitro:composer-drafts"));
const state = composerDraftsAtom;

let nitroDraftSyncSuppressDepth = 0;

export function isNitroComposerDraftSyncSuppressed(): boolean {
  return nitroDraftSyncSuppressDepth > 0;
}

export function runWithNitroComposerDraftSyncSuppressed<T>(fn: () => T): T {
  nitroDraftSyncSuppressDepth += 1;
  try {
    return fn();
  } finally {
    nitroDraftSyncSuppressDepth -= 1;
  }
}

type RemoteComposerDraftListener = (key: string, nextDraft: ComposerDraft | null) => void;
const remoteDraftListeners = new Set<RemoteComposerDraftListener>();

export function onRemoteComposerDraftApplied(listener: RemoteComposerDraftListener): () => void {
  remoteDraftListeners.add(listener);
  return () => {
    remoteDraftListeners.delete(listener);
  };
}

type EnvironmentDraftCleanupListener = (environmentId: EnvironmentId) => void | Promise<void>;
const environmentCleanupListeners = new Set<EnvironmentDraftCleanupListener>();

export function onComposerDraftEnvironmentCleared(
  listener: EnvironmentDraftCleanupListener,
): () => void {
  environmentCleanupListeners.add(listener);
  return () => {
    environmentCleanupListeners.delete(listener);
  };
}

export function stampNitroComposerDraftSyncRevision(
  key: string,
  updatedAtMs: number,
  originClientId: string,
  syncPayload: SyncedComposerDraftPayload,
  newTarget?: SyncedNewThreadDraftTarget,
): void {
  runWithNitroComposerDraftSyncSuppressed(() => {
    const current = appAtomRegistry.get(state);
    const existing = current.drafts[key];
    if (
      existing === undefined &&
      newTarget === undefined &&
      syncPayload.attachments.length === 0 &&
      (syncPayload.context?.records.length ?? 0) === 0
    ) {
      return;
    }
    const base = existing ?? EMPTY_DRAFT;
    const resolvedNewTarget = newTarget ?? base.newTarget;
    if (
      existing !== undefined &&
      existing.syncUpdatedAtMs === updatedAtMs &&
      existing.syncOriginClientId === originClientId &&
      existing.newTarget === resolvedNewTarget &&
      Equal.equals(existing.syncPayload, syncPayload)
    ) {
      return;
    }
    appAtomRegistry.set(state, {
      ...current,
      drafts: {
        ...current.drafts,
        [key]: {
          ...base,
          syncUpdatedAtMs: updatedAtMs,
          syncOriginClientId: originClientId,
          syncPayload,
          ...(resolvedNewTarget !== undefined ? { newTarget: resolvedNewTarget } : {}),
        },
      },
    });
    scheduleSave();
  });
}

export function applyRemoteComposerDraft(key: string, nextDraft: ComposerDraft | null): void {
  runWithNitroComposerDraftSyncSuppressed(() => {
    const current = appAtomRegistry.get(state);
    const nextDrafts = { ...current.drafts };
    const hasPersistedPayload =
      nextDraft?.newTarget !== undefined ||
      (nextDraft?.syncPayload !== undefined &&
        (nextDraft.syncPayload.attachments.length > 0 ||
          (nextDraft.syncPayload.context?.records.length ?? 0) > 0));
    const normalized =
      nextDraft === null ||
      (nextDraft.text.trim() === "" && nextDraft.records.length === 0 && !hasPersistedPayload)
        ? null
        : nextDraft;
    if (normalized === null) {
      delete nextDrafts[key];
    } else {
      nextDrafts[key] = normalized;
    }
    appAtomRegistry.set(state, { ...current, drafts: nextDrafts });
    scheduleSave();
    for (const listener of remoteDraftListeners) {
      listener(key, normalized);
    }
  });
}

export function hasNewerSyncedComposerDraftRevision(input: {
  readonly key: string;
  readonly submittedSyncUpdatedAtMs?: number;
  readonly submittedSyncOriginClientId?: string;
  readonly remoteDraftApplied?: boolean;
}): boolean {
  if (input.remoteDraftApplied === true) return true;
  const latest = readComposerDraft(input.key);
  if (input.submittedSyncUpdatedAtMs !== undefined) {
    return (
      (latest.syncUpdatedAtMs ?? 0) > input.submittedSyncUpdatedAtMs ||
      (input.submittedSyncOriginClientId !== undefined &&
        latest.syncUpdatedAtMs === input.submittedSyncUpdatedAtMs &&
        latest.syncOriginClientId !== input.submittedSyncOriginClientId)
    );
  }
  return (
    latest.syncUpdatedAtMs !== undefined &&
    (latest.text.trim().length > 0 || latest.records.length > 0)
  );
}
let loading: Promise<void> | undefined;
let writes: Promise<void> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;

function load() {
  loading ??= t3Platform()
    .readCacheFile(DRAFTS_FILE)
    .catch(() => undefined)
    .then((raw) => {
      const document = raw === undefined ? undefined : decodeDocument(raw);
      const saved: Record<string, ComposerDraft> = {};
      if (document?._tag === "Some") {
        for (const [key, draft] of Object.entries(document.value.drafts)) {
          saved[key] = {
            text: draft.text,
            records: draft.context?.records ?? [],
            ...(draft.syncUpdatedAtMs !== undefined
              ? { syncUpdatedAtMs: draft.syncUpdatedAtMs }
              : {}),
            ...(draft.syncOriginClientId !== undefined
              ? { syncOriginClientId: draft.syncOriginClientId }
              : {}),
            ...(draft.syncPayload !== undefined ? { syncPayload: draft.syncPayload } : {}),
            ...(draft.newTarget !== undefined ? { newTarget: draft.newTarget } : {}),
          };
        }
      }
      // Edits made before the file was read win over what it holds.
      runWithNitroComposerDraftSyncSuppressed(() => {
        const current = appAtomRegistry.get(state).drafts;
        appAtomRegistry.set(state, { drafts: { ...saved, ...current }, ready: true });
      });
    });
  return loading;
}

function persistCurrentDrafts(): Promise<void> {
  const drafts = Object.fromEntries(
    Object.entries(appAtomRegistry.get(state).drafts).flatMap(([key, draft]) =>
      isQueuedEditDraftKey(key) ||
      (draft.text.trim() === "" &&
        draft.records.length === 0 &&
        draft.newTarget === undefined &&
        (draft.syncPayload === undefined ||
          (draft.syncPayload.attachments.length === 0 &&
            (draft.syncPayload.context?.records.length ?? 0) === 0)))
        ? []
        : [
            [
              key,
              {
                text: draft.text,
                ...(draft.records.length > 0
                  ? { context: { version: 1 as const, records: draft.records } }
                  : {}),
                ...(draft.syncUpdatedAtMs !== undefined
                  ? { syncUpdatedAtMs: draft.syncUpdatedAtMs }
                  : {}),
                ...(draft.syncOriginClientId !== undefined
                  ? { syncOriginClientId: draft.syncOriginClientId }
                  : {}),
                ...(draft.syncPayload !== undefined ? { syncPayload: draft.syncPayload } : {}),
                ...(draft.newTarget !== undefined ? { newTarget: draft.newTarget } : {}),
              },
            ] as const,
          ],
    ),
  );
  return t3Platform().writeCacheFile(DRAFTS_FILE, encodeDocument({ version: 1, drafts }));
}

function scheduleSave() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    // After the read, so a save never drops drafts the file holds.
    writes = writes
      .then(load)
      .then(persistCurrentDrafts)
      // A failed write leaves the draft in memory; the next edit writes again.
      .catch(() => undefined);
  }, SAVE_DELAY_MS);
}

function removeDraftsForEnvironmentFromAtom(environmentId: EnvironmentId): void {
  runWithNitroComposerDraftSyncSuppressed(() => {
    const current = appAtomRegistry.get(state);
    let nextDrafts: Record<string, ComposerDraft> | null = null;
    const removedKeys: string[] = [];
    const queuedPrefix = `${QUEUED_EDIT_PREFIX}${environmentId}:`;
    for (const [key, draft] of Object.entries(current.drafts)) {
      const matchesEnv =
        draft.newTarget?.environmentId === environmentId ||
        key.startsWith(queuedPrefix) ||
        parseScopedThreadKey(key)?.environmentId === environmentId;
      if (!matchesEnv) continue;
      nextDrafts ??= { ...current.drafts };
      delete nextDrafts[key];
      removedKeys.push(key);
    }
    if (nextDrafts !== null) {
      appAtomRegistry.set(state, { ...current, drafts: nextDrafts });
      for (const key of removedKeys) {
        for (const listener of remoteDraftListeners) {
          listener(key, null);
        }
      }
    }
  });
}

export function clearComposerDraftsForEnvironment(environmentId: EnvironmentId): Promise<void> {
  clearTimeout(timer);
  const listenerPromises: Array<Promise<void>> = [];
  for (const listener of environmentCleanupListeners) {
    try {
      const result = listener(environmentId);
      if (result instanceof Promise) {
        listenerPromises.push(result.catch(() => undefined));
      }
    } catch {
      // Isolate cleanup listener failures so persisted drafts still clear.
    }
  }
  removeDraftsForEnvironmentFromAtom(environmentId);
  writes = writes
    .then(load)
    .then(() => {
      removeDraftsForEnvironmentFromAtom(environmentId);
      return persistCurrentDrafts();
    })
    .catch(() => undefined);
  return Promise.all([...listenerPromises, writes]).then(() => undefined);
}

function update(key: string, transform: (draft: ComposerDraft) => ComposerDraft) {
  void load();
  const current = appAtomRegistry.get(state);
  appAtomRegistry.set(state, {
    ...current,
    drafts: { ...current.drafts, [key]: transform(current.drafts[key] ?? EMPTY_DRAFT) },
  });
  scheduleSave();
}

export function readComposerDraft(key: string): ComposerDraft {
  return appAtomRegistry.get(state).drafts[key] ?? EMPTY_DRAFT;
}

/** Resolves once the saved drafts file has been read into memory. */
export function waitForComposerDraftsLoaded(): Promise<void> {
  return load();
}

/** Whether the saved drafts have been read, so a composer that mounted earlier can take its own. */
export function useComposerDraftsReady(): boolean {
  void load();
  return useAtomValue(state, (value) => value.ready);
}

export function setComposerDraftText(key: string, text: string): void {
  if (readComposerDraft(key).text === text) return;
  update(key, (draft) => ({ ...draft, text }));
}

/**
 * Adds the record a mention chip names; false when the draft already holds as many records as a
 * message can carry. A record already attached is kept once.
 */
export function addComposerDraftRecord(key: string, record: ComposerContextRecord): boolean {
  const { records } = readComposerDraft(key);
  if (records.some((existing) => existing.contextId === record.contextId)) return true;
  if (records.length >= COMPOSER_CONTEXT_MAX_RECORDS) return false;
  update(key, (draft) => ({ ...draft, records: [...draft.records, record] }));
  return true;
}

/** The records whose chips `text` still names, as the context its send carries. */
export function composerDraftContext(
  key: string,
  text: string,
): ReadonlyArray<ComposerContextRecord> {
  return readComposerDraft(key).records.filter((record) =>
    text.includes(formatComposerContextReference(record)),
  );
}

export function clearComposerDraft(key: string): void {
  const draft = readComposerDraft(key);
  if (
    draft.text === "" &&
    draft.records.length === 0 &&
    draft.newTarget === undefined &&
    draft.syncPayload === undefined &&
    draft.syncUpdatedAtMs === undefined &&
    draft.syncOriginClientId === undefined
  ) {
    return;
  }
  update(key, () => EMPTY_DRAFT);
}

/** Puts a failed send's text and records back, keeping records added since. */
export function restoreComposerDraft(
  key: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
): void {
  update(key, (draft) => ({
    ...(draft.newTarget !== undefined ? { newTarget: draft.newTarget } : {}),
    text,
    records: [
      ...records,
      ...draft.records.filter(
        (record) => !records.some((restored) => restored.contextId === record.contextId),
      ),
    ],
  }));
}

const freshSessionFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));
export const freshSessionRevisionAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:fresh-session-revision"),
);

/** Set while `/clear` is armed: the thread's next message starts a fresh provider session. */
export function freshSessionAtom(key: string) {
  return freshSessionFamily(key);
}

export function setFreshSessionPending(key: string, pending: boolean): void {
  const atom = freshSessionFamily(key);
  if (appAtomRegistry.get(atom) === pending) return;
  appAtomRegistry.set(atom, pending);
  appAtomRegistry.set(freshSessionRevisionAtom, appAtomRegistry.get(freshSessionRevisionAtom) + 1);
}

const keepFullHistoryFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

/** apps/mobile's compact-before-send opt-out: the thread's next send keeps its full history. */
export function keepFullHistoryAtom(key: string) {
  return keepFullHistoryFamily(key);
}

export function setKeepFullHistory(key: string, keep: boolean): void {
  appAtomRegistry.set(keepFullHistoryFamily(key), keep);
}
