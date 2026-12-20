// @effect-diagnostics globalDate:off globalTimers:off -- sync coordinator runs outside an Effect runtime
import {
  COMPOSER_DRAFT_SYNC_BATCH_LIMIT,
  MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES,
  type ComposerDraftsStreamEvent,
  type ComposerDraftsSyncInput,
  type ComposerDraftsSyncResult,
  type EnvironmentId,
  type ScopedThreadRef,
  type SyncedComposerDraftDeleteReason,
  type SyncedComposerDraftKey,
  type SyncedComposerDraftKind,
  type SyncedComposerDraftPayload,
  type SyncedComposerDraftRecord,
  type ThreadId,
  compareComposerDraftRecords,
  effectiveDraftTimestampMs,
  isComposerDraftRecordScopedToEnvironment,
  mergeComposerDraftRecord,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, type AtomRegistry } from "effect/reactivity";

const textEncoder = new TextEncoder();

function isWithinPayloadLimit(record: SyncedComposerDraftRecord): boolean {
  if (record.payload === null) return true;
  try {
    return (
      textEncoder.encode(JSON.stringify(record.payload)).byteLength <=
      MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES
    );
  } catch {
    return false;
  }
}

export interface EnvironmentComposerDraftsState {
  readonly initialized: boolean;
  readonly revision: number;
  readonly records: ReadonlyMap<SyncedComposerDraftKey, SyncedComposerDraftRecord>;
}

export const EMPTY_ENVIRONMENT_COMPOSER_DRAFTS_STATE: EnvironmentComposerDraftsState = {
  initialized: false,
  revision: 0,
  records: new Map(),
};

export function applyComposerDraftsStreamEvent(
  state: EnvironmentComposerDraftsState,
  event: ComposerDraftsStreamEvent,
): EnvironmentComposerDraftsState {
  if (event.type === "snapshot") {
    const records = new Map<SyncedComposerDraftKey, SyncedComposerDraftRecord>();
    for (const record of event.records) {
      records.set(record.draftKey, record);
    }
    return {
      initialized: true,
      revision: state.revision + 1,
      records,
    };
  }
  let nextRecords: Map<SyncedComposerDraftKey, SyncedComposerDraftRecord> | null = null;
  for (const incoming of event.records) {
    const existing = (nextRecords ?? state.records).get(incoming.draftKey);
    const { winner, changed } = mergeComposerDraftRecord(existing, incoming);
    if (!changed) continue;
    nextRecords ??= new Map(state.records);
    nextRecords.set(winner.draftKey, winner);
  }
  if (nextRecords === null) {
    return state;
  }
  return {
    initialized: true,
    revision: state.revision + 1,
    records: nextRecords,
  };
}

export interface ComposerDraftConvergenceStep {
  readonly remoteUpdates: ReadonlyArray<SyncedComposerDraftRecord>;
  readonly outboundByEnv: ReadonlyMap<EnvironmentId, ReadonlyArray<SyncedComposerDraftRecord>>;
}

export interface LocalComposerDraftEditInput {
  readonly draftKey: SyncedComposerDraftKey;
  readonly kind: SyncedComposerDraftKind;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly payload: SyncedComposerDraftPayload;
  readonly nowMs?: number;
}

export interface LocalComposerDraftTombstoneInput {
  readonly draftKey: SyncedComposerDraftKey;
  readonly kind: SyncedComposerDraftKind;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly reason: SyncedComposerDraftDeleteReason;
  readonly promotedTo?: ScopedThreadRef | null;
  readonly nowMs?: number;
}

function strictlyDominates(
  candidate: SyncedComposerDraftRecord,
  known: SyncedComposerDraftRecord | undefined,
): boolean {
  if (known === undefined) return true;
  return compareComposerDraftRecords(candidate, known) > 0;
}

/**
 * Pure, deterministic per-environment convergence state for shared composer drafts.
 * Each environment is authoritative only for drafts scoped to its own EnvironmentId;
 * records are never relayed across environments so an untrusted host cannot read,
 * overwrite, or tombstone another environment's drafts.
 */
export class ComposerDraftSyncEngine {
  readonly originClientId: string;
  private readonly recordsByEnv = new Map<
    EnvironmentId,
    Map<SyncedComposerDraftKey, SyncedComposerDraftRecord>
  >();
  private readonly knownByEnv = new Map<
    EnvironmentId,
    Map<SyncedComposerDraftKey, SyncedComposerDraftRecord>
  >();
  private readonly dirtyKeysByEnv = new Map<EnvironmentId, Set<SyncedComposerDraftKey>>();
  private readonly activeOwnerByDraftKey = new Map<SyncedComposerDraftKey, EnvironmentId>();
  constructor(originClientId: string) {
    this.originClientId = originClientId;
  }

  private getOrCreateEnvRecords(
    envId: EnvironmentId,
  ): Map<SyncedComposerDraftKey, SyncedComposerDraftRecord> {
    let records = this.recordsByEnv.get(envId);
    if (records === undefined) {
      records = new Map();
      this.recordsByEnv.set(envId, records);
    }
    return records;
  }

  private getOrCreateDirtyKeys(envId: EnvironmentId): Set<SyncedComposerDraftKey> {
    let dirty = this.dirtyKeysByEnv.get(envId);
    if (dirty === undefined) {
      dirty = new Set();
      this.dirtyKeysByEnv.set(envId, dirty);
    }
    return dirty;
  }

  private findOtherActiveRecord(
    excludeEnvId: EnvironmentId,
    draftKey: SyncedComposerDraftKey,
  ): SyncedComposerDraftRecord | undefined {
    let best: SyncedComposerDraftRecord | undefined;
    for (const [otherEnvId, otherRecords] of this.recordsByEnv) {
      if (otherEnvId === excludeEnvId) continue;
      const candidate = otherRecords.get(draftKey);
      if (candidate === undefined || candidate.deletedAtMs !== null) continue;
      if (best === undefined || compareComposerDraftRecords(candidate, best) > 0) {
        best = candidate;
      }
    }
    return best;
  }

  getRecord(
    environmentId: EnvironmentId,
    draftKey: SyncedComposerDraftKey,
  ): SyncedComposerDraftRecord | undefined {
    return this.recordsByEnv.get(environmentId)?.get(draftKey);
  }

  getAllRecords(): ReadonlyArray<SyncedComposerDraftRecord> {
    const records: SyncedComposerDraftRecord[] = [];
    for (const envRecords of this.recordsByEnv.values()) {
      for (const record of envRecords.values()) {
        records.push(record);
      }
    }
    return records;
  }

  getPendingTombstones(): ReadonlyArray<SyncedComposerDraftRecord> {
    const pending: SyncedComposerDraftRecord[] = [];
    for (const [envId, envRecords] of this.recordsByEnv) {
      const dirty = this.dirtyKeysByEnv.get(envId);
      const known = this.knownByEnv.get(envId);
      for (const record of envRecords.values()) {
        if (record.deletedAtMs === null) continue;
        const hasUnacknowledgedOwner =
          dirty?.has(record.draftKey) === true ||
          strictlyDominates(record, known?.get(record.draftKey));
        if (hasUnacknowledgedOwner) {
          pending.push(record);
        }
      }
    }
    pending.sort((left, right) => {
      const envCmp = left.environmentId.localeCompare(right.environmentId);
      return envCmp !== 0 ? envCmp : left.draftKey.localeCompare(right.draftKey);
    });
    return pending;
  }

  seedLocal(records: ReadonlyArray<SyncedComposerDraftRecord>): {
    readonly superseded: ReadonlyArray<SyncedComposerDraftRecord>;
    readonly hasPendingOutbound: boolean;
  } {
    const superseded: SyncedComposerDraftRecord[] = [];
    let hasPendingOutbound = false;
    for (const record of records) {
      if (!isComposerDraftRecordScopedToEnvironment(record.environmentId, record)) {
        continue;
      }
      const envRecords = this.getOrCreateEnvRecords(record.environmentId);
      const dirty = this.getOrCreateDirtyKeys(record.environmentId);
      const existing = envRecords.get(record.draftKey);
      const { winner, changed } = mergeComposerDraftRecord(existing, record);
      if (changed) {
        envRecords.set(winner.draftKey, winner);
        if (winner.deletedAtMs === null) {
          if (!this.activeOwnerByDraftKey.has(winner.draftKey)) {
            this.activeOwnerByDraftKey.set(winner.draftKey, winner.environmentId);
          }
        } else if (this.activeOwnerByDraftKey.get(winner.draftKey) === winner.environmentId) {
          this.activeOwnerByDraftKey.delete(winner.draftKey);
        }
        if (isWithinPayloadLimit(winner)) {
          dirty.add(winner.draftKey);
          hasPendingOutbound = true;
        } else {
          dirty.delete(winner.draftKey);
        }
        if (
          existing !== undefined &&
          existing.deletedAtMs === null &&
          winner.deletedAtMs !== null
        ) {
          superseded.push(winner);
        }
      } else if (existing !== undefined && !Equal.equals(existing, record)) {
        superseded.push(existing);
      }
    }
    return { superseded, hasPendingOutbound };
  }

  recordLocalEdit(input: LocalComposerDraftEditInput): SyncedComposerDraftRecord {
    const envRecords = this.getOrCreateEnvRecords(input.environmentId);
    const dirty = this.getOrCreateDirtyKeys(input.environmentId);
    const existing = envRecords.get(input.draftKey);
    const nowMs = input.nowMs ?? Date.now();
    const prevTs = existing === undefined ? 0 : effectiveDraftTimestampMs(existing);
    const updatedAtMs = Math.max(nowMs, prevTs + 1);
    const record: SyncedComposerDraftRecord = {
      draftKey: input.draftKey,
      kind: input.kind,
      environmentId: input.environmentId,
      threadId: input.threadId,
      updatedAtMs,
      originClientId: this.originClientId,
      deletedAtMs: null,
      deletedReason: null,
      payload: input.payload,
    };
    envRecords.set(record.draftKey, record);
    this.activeOwnerByDraftKey.set(record.draftKey, record.environmentId);
    if (isWithinPayloadLimit(record)) {
      dirty.add(record.draftKey);
    } else {
      dirty.delete(record.draftKey);
    }
    return record;
  }

  recordLocalTombstone(
    input: LocalComposerDraftTombstoneInput,
    operableEnvs: Iterable<EnvironmentId>,
  ): {
    readonly record: SyncedComposerDraftRecord;
    readonly outboundByEnv: ReadonlyMap<EnvironmentId, ReadonlyArray<SyncedComposerDraftRecord>>;
  } {
    const envRecords = this.getOrCreateEnvRecords(input.environmentId);
    const existing = envRecords.get(input.draftKey);
    const nowMs = input.nowMs ?? Date.now();
    const prevTs = existing === undefined ? 0 : effectiveDraftTimestampMs(existing);
    const deletedAtMs = Math.max(nowMs, prevTs + 1);
    const record: SyncedComposerDraftRecord = {
      draftKey: input.draftKey,
      kind: input.kind,
      environmentId: input.environmentId,
      threadId: input.threadId,
      updatedAtMs: deletedAtMs,
      originClientId: this.originClientId,
      deletedAtMs,
      deletedReason: input.reason,
      ...(input.promotedTo !== undefined && input.promotedTo !== null
        ? { promotedTo: input.promotedTo }
        : {}),
      payload: null,
    };
    envRecords.set(record.draftKey, record);
    if (this.activeOwnerByDraftKey.get(record.draftKey) === record.environmentId) {
      this.activeOwnerByDraftKey.delete(record.draftKey);
    }
    this.dirtyKeysByEnv.get(input.environmentId)?.delete(record.draftKey);
    const outboundByEnv = new Map<EnvironmentId, ReadonlyArray<SyncedComposerDraftRecord>>();
    let ownerOperable = false;
    for (const envId of operableEnvs) {
      if (envId === input.environmentId) {
        ownerOperable = true;
        break;
      }
    }
    if (ownerOperable) {
      const known = this.knownByEnv.get(input.environmentId)?.get(record.draftKey);
      if (strictlyDominates(record, known)) {
        outboundByEnv.set(input.environmentId, [record]);
      }
    }
    return { record, outboundByEnv };
  }

  private collectRemoteUpdate(
    envId: EnvironmentId,
    existing: SyncedComposerDraftRecord | undefined,
    winner: SyncedComposerDraftRecord,
    remoteUpdates: SyncedComposerDraftRecord[],
  ): void {
    const currentOwner = this.activeOwnerByDraftKey.get(winner.draftKey);
    if (currentOwner !== undefined && currentOwner !== envId) {
      // Another environment currently owns this active draft key: block cross-env hijack or clear.
      return;
    }
    if (winner.deletedAtMs === null) {
      this.activeOwnerByDraftKey.set(winner.draftKey, envId);
      remoteUpdates.push(winner);
      return;
    }
    if (currentOwner === envId) {
      this.activeOwnerByDraftKey.delete(winner.draftKey);
    }
    const otherActive = this.findOtherActiveRecord(envId, winner.draftKey);
    if (
      otherActive !== undefined &&
      winner.deletedReason === "deleted" &&
      existing !== undefined &&
      existing.deletedAtMs === null
    ) {
      this.activeOwnerByDraftKey.set(winner.draftKey, otherActive.environmentId);
      remoteUpdates.push(otherActive);
      return;
    }
    if (otherActive === undefined) {
      remoteUpdates.push(winner);
    }
  }

  applyEnvironmentState(
    envId: EnvironmentId,
    incomingRecords: ReadonlyMap<SyncedComposerDraftKey, SyncedComposerDraftRecord>,
    operableEnvs: ReadonlySet<EnvironmentId>,
  ): ComposerDraftConvergenceStep {
    const scopedIncoming = new Map<SyncedComposerDraftKey, SyncedComposerDraftRecord>();
    for (const [key, incoming] of incomingRecords) {
      if (key !== incoming.draftKey) continue;
      if (!isComposerDraftRecordScopedToEnvironment(envId, incoming)) continue;
      scopedIncoming.set(key, incoming);
    }
    this.knownByEnv.set(envId, scopedIncoming);

    const envRecords = this.getOrCreateEnvRecords(envId);
    const dirty = this.dirtyKeysByEnv.get(envId);
    const remoteUpdates: SyncedComposerDraftRecord[] = [];

    for (const incoming of scopedIncoming.values()) {
      const existing = envRecords.get(incoming.draftKey);
      const { winner, changed } = mergeComposerDraftRecord(existing, incoming);
      if (!changed) continue;
      envRecords.set(winner.draftKey, winner);
      if (winner.originClientId !== this.originClientId) {
        dirty?.delete(winner.draftKey);
        this.collectRemoteUpdate(envId, existing, winner, remoteUpdates);
      }
    }

    const outboundByEnv = new Map<EnvironmentId, SyncedComposerDraftRecord[]>();
    if (operableEnvs.has(envId)) {
      const records: SyncedComposerDraftRecord[] = [];
      for (const record of envRecords.values()) {
        if (!isWithinPayloadLimit(record)) continue;
        if (strictlyDominates(record, scopedIncoming.get(record.draftKey))) {
          records.push(record);
        }
      }
      if (records.length > 0) {
        outboundByEnv.set(envId, records);
      }
    }

    return { remoteUpdates, outboundByEnv };
  }

  takePendingOutbound(
    operableEnvs: Iterable<EnvironmentId>,
  ): ReadonlyMap<EnvironmentId, ReadonlyArray<SyncedComposerDraftRecord>> {
    const outboundByEnv = new Map<EnvironmentId, SyncedComposerDraftRecord[]>();
    for (const envId of operableEnvs) {
      const dirty = this.dirtyKeysByEnv.get(envId);
      if (dirty === undefined || dirty.size === 0) continue;
      const envRecords = this.recordsByEnv.get(envId);
      const envKnown = this.knownByEnv.get(envId);
      const keys = Array.from(dirty);
      dirty.clear();
      const records: SyncedComposerDraftRecord[] = [];
      for (const key of keys) {
        const record = envRecords?.get(key);
        if (record === undefined || !isWithinPayloadLimit(record)) continue;
        if (strictlyDominates(record, envKnown?.get(key))) {
          records.push(record);
        }
      }
      if (records.length > 0) {
        outboundByEnv.set(envId, records);
      }
    }
    return outboundByEnv;
  }

  collectOutboundForEnvironment(envId: EnvironmentId): ReadonlyArray<SyncedComposerDraftRecord> {
    const envRecords = this.recordsByEnv.get(envId);
    if (envRecords === undefined) return [];
    const envKnown = this.knownByEnv.get(envId);
    const records: SyncedComposerDraftRecord[] = [];
    for (const [key, record] of envRecords) {
      if (!isWithinPayloadLimit(record)) continue;
      if (strictlyDominates(record, envKnown?.get(key))) {
        records.push(record);
      }
    }
    return records;
  }

  requeueOutbound(
    envId: EnvironmentId,
    records: ReadonlyArray<SyncedComposerDraftRecord>,
  ): boolean {
    const envRecords = this.recordsByEnv.get(envId);
    if (envRecords === undefined) return false;
    const envKnown = this.knownByEnv.get(envId);
    const dirty = this.getOrCreateDirtyKeys(envId);
    let requeued = false;
    for (const record of records) {
      if (record.environmentId !== envId) continue;
      const current = envRecords.get(record.draftKey);
      if (current === undefined || !isWithinPayloadLimit(current)) continue;
      if (strictlyDominates(current, envKnown?.get(record.draftKey))) {
        dirty.add(record.draftKey);
        requeued = true;
      }
    }
    return requeued;
  }

  acknowledgeSyncResult(
    envId: EnvironmentId,
    sentRecords: ReadonlyArray<SyncedComposerDraftRecord>,
    returnedRecords: ReadonlyArray<SyncedComposerDraftRecord>,
  ): ComposerDraftConvergenceStep {
    let envKnown = this.knownByEnv.get(envId);
    if (envKnown === undefined) {
      envKnown = new Map();
      this.knownByEnv.set(envId, envKnown);
    }
    for (const sent of sentRecords) {
      if (!isComposerDraftRecordScopedToEnvironment(envId, sent)) continue;
      const existingKnown = envKnown.get(sent.draftKey);
      const { winner } = mergeComposerDraftRecord(existingKnown, sent);
      envKnown.set(winner.draftKey, winner);
    }

    const envRecords = this.getOrCreateEnvRecords(envId);
    const dirty = this.dirtyKeysByEnv.get(envId);
    const remoteUpdates: SyncedComposerDraftRecord[] = [];
    for (const returned of returnedRecords) {
      if (!isComposerDraftRecordScopedToEnvironment(envId, returned)) continue;
      const existingKnown = envKnown.get(returned.draftKey);
      envKnown.set(returned.draftKey, mergeComposerDraftRecord(existingKnown, returned).winner);

      const existing = envRecords.get(returned.draftKey);
      const { winner, changed } = mergeComposerDraftRecord(existing, returned);
      if (!changed) continue;
      envRecords.set(winner.draftKey, winner);
      if (winner.originClientId !== this.originClientId) {
        dirty?.delete(winner.draftKey);
        this.collectRemoteUpdate(envId, existing, winner, remoteUpdates);
      }
    }

    return { remoteUpdates, outboundByEnv: new Map() };
  }

  forgetEnvironment(envId: EnvironmentId): void {
    this.knownByEnv.delete(envId);
    this.recordsByEnv.delete(envId);
    this.dirtyKeysByEnv.delete(envId);
    for (const [key, owner] of Array.from(this.activeOwnerByDraftKey.entries())) {
      if (owner === envId) {
        this.activeOwnerByDraftKey.delete(key);
      }
    }
  }
}

export interface ComposerDraftSyncEnvironmentTarget {
  readonly environmentId: EnvironmentId;
  readonly canRead: boolean;
  readonly canOperate: boolean;
}

export interface ComposerDraftSyncCoordinator {
  readonly originClientId: string;
  readonly engine: ComposerDraftSyncEngine;
  readonly seedLocal: (records: ReadonlyArray<SyncedComposerDraftRecord>) => void;
  readonly publishLocalEdit: (input: LocalComposerDraftEditInput) => SyncedComposerDraftRecord;
  readonly publishLocalTombstone: (
    input: LocalComposerDraftTombstoneInput,
  ) => SyncedComposerDraftRecord;
  readonly flushNow: () => void;
  readonly forgetEnvironment: (environmentId: EnvironmentId) => void;
  readonly dispose: () => void;
}

export interface CreateComposerDraftSyncCoordinatorOptions {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly originClientId: string;
  readonly targetsAtom: Atom.Atom<ReadonlyArray<ComposerDraftSyncEnvironmentTarget>>;
  readonly draftsLiveAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>>;
  readonly syncEnvironment: (
    environmentId: EnvironmentId,
    input: ComposerDraftsSyncInput,
  ) => Promise<ComposerDraftsSyncResult | null>;
  readonly onRemoteRecords: (records: ReadonlyArray<SyncedComposerDraftRecord>) => void;
  readonly onPendingTombstonesChange?: (
    tombstones: ReadonlyArray<SyncedComposerDraftRecord>,
  ) => void;
  readonly debounceMs?: number;
  readonly retryBaseMs?: number;
  readonly retryMaxMs?: number;
}
function chunkRecords(
  records: ReadonlyArray<SyncedComposerDraftRecord>,
): ReadonlyArray<ReadonlyArray<SyncedComposerDraftRecord>> {
  if (records.length <= COMPOSER_DRAFT_SYNC_BATCH_LIMIT) {
    return [records];
  }
  const chunks: Array<ReadonlyArray<SyncedComposerDraftRecord>> = [];
  for (let index = 0; index < records.length; index += COMPOSER_DRAFT_SYNC_BATCH_LIMIT) {
    chunks.push(records.slice(index, index + COMPOSER_DRAFT_SYNC_BATCH_LIMIT));
  }
  return chunks;
}

/**
 * Coordinates live subscriptions and per-environment LWW + tombstone synchronization
 * across connected capability-advertising environments for a single client runtime.
 */
export function createComposerDraftSyncCoordinator(
  options: CreateComposerDraftSyncCoordinatorOptions,
): ComposerDraftSyncCoordinator {
  const engine = new ComposerDraftSyncEngine(options.originClientId);
  const debounceMs = options.debounceMs ?? 500;
  const retryBaseMs = options.retryBaseMs ?? 1_000;
  const retryMaxMs = options.retryMaxMs ?? 30_000;
  let disposed = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let lastPendingTombstones: ReadonlyArray<SyncedComposerDraftRecord> = [];
  const notifyPendingTombstones = () => {
    if (disposed || options.onPendingTombstonesChange === undefined) return;
    const next = engine.getPendingTombstones();
    if (Equal.equals(lastPendingTombstones, next)) return;
    lastPendingTombstones = next;
    options.onPendingTombstonesChange(next);
  };

  const operableEnvIds = new Set<EnvironmentId>();
  const envSubscriptions = new Map<
    EnvironmentId,
    { readonly unsubscribe: () => void; lastRevision: number }
  >();
  const envPushChains = new Map<EnvironmentId, Promise<void>>();
  const retryTimers = new Map<EnvironmentId, ReturnType<typeof setTimeout>>();
  const retryAttempts = new Map<EnvironmentId, number>();

  const clearRetryTimer = (envId: EnvironmentId) => {
    const timer = retryTimers.get(envId);
    if (timer !== undefined) {
      clearTimeout(timer);
      retryTimers.delete(envId);
    }
  };

  const clearRetry = (envId: EnvironmentId) => {
    clearRetryTimer(envId);
    retryAttempts.delete(envId);
  };

  const scheduleRetry = (envId: EnvironmentId) => {
    if (disposed || !operableEnvIds.has(envId) || retryTimers.has(envId)) return;
    const attempt = retryAttempts.get(envId) ?? 0;
    retryAttempts.set(envId, attempt + 1);
    const delayMs = Math.min(retryMaxMs, retryBaseMs * 2 ** Math.min(attempt, 10));
    const timer = setTimeout(() => {
      retryTimers.delete(envId);
      if (disposed || !operableEnvIds.has(envId)) return;
      flushNow();
    }, delayMs);
    retryTimers.set(envId, timer);
  };

  const dispatchOutbound = (
    outboundByEnv: ReadonlyMap<EnvironmentId, ReadonlyArray<SyncedComposerDraftRecord>>,
  ) => {
    if (disposed) return;
    for (const [envId, records] of outboundByEnv) {
      if (records.length === 0) continue;
      if (!operableEnvIds.has(envId)) {
        engine.requeueOutbound(envId, records);
        continue;
      }
      const chunks = chunkRecords(records);
      const run = async () => {
        for (let index = 0; index < chunks.length; index += 1) {
          const chunk = chunks[index]!;
          const remaining = () => chunks.slice(index).flat();
          if (disposed) return;
          if (!operableEnvIds.has(envId)) {
            engine.requeueOutbound(envId, remaining());
            return;
          }
          const result = await options.syncEnvironment(envId, { records: chunk }).catch(() => null);
          if (disposed) return;
          if (result === null) {
            if (engine.requeueOutbound(envId, remaining()) && operableEnvIds.has(envId)) {
              scheduleRetry(envId);
            }
            return;
          }
          clearRetry(envId);
          const step = engine.acknowledgeSyncResult(envId, chunk, result.records);
          if (step.remoteUpdates.length > 0) {
            options.onRemoteRecords(step.remoteUpdates);
          }
          notifyPendingTombstones();
          if (step.outboundByEnv.size > 0) {
            dispatchOutbound(step.outboundByEnv);
          }
        }
      };
      const previous = envPushChains.get(envId);
      const next = (
        previous === undefined ? run() : previous.catch(() => undefined).then(run)
      ).finally(() => {
        if (envPushChains.get(envId) === next) {
          envPushChains.delete(envId);
        }
      });
      envPushChains.set(envId, next);
    }
  };

  const handleEnvAtomUpdate = (envId: EnvironmentId) => {
    if (disposed) return;
    const entry = envSubscriptions.get(envId);
    if (entry === undefined) return;
    const value = AsyncResult.value(options.registry.get(options.draftsLiveAtom(envId)));
    if (Option.isNone(value) || !value.value.initialized) return;
    if (value.value.revision === entry.lastRevision) return;
    entry.lastRevision = value.value.revision;

    const step = engine.applyEnvironmentState(envId, value.value.records, operableEnvIds);
    if (step.remoteUpdates.length > 0) {
      options.onRemoteRecords(step.remoteUpdates);
    }
    notifyPendingTombstones();
    if (step.outboundByEnv.size > 0) {
      dispatchOutbound(step.outboundByEnv);
    }
  };

  const syncTargets = () => {
    if (disposed) return;
    const targets = options.registry.get(options.targetsAtom);
    const nextReadable = new Set<EnvironmentId>();
    const previouslyOperable = new Set(operableEnvIds);
    operableEnvIds.clear();
    for (const target of targets) {
      if (target.canRead) nextReadable.add(target.environmentId);
      if (target.canOperate) operableEnvIds.add(target.environmentId);
    }

    for (const [envId, sub] of envSubscriptions) {
      if (!nextReadable.has(envId)) {
        sub.unsubscribe();
        envSubscriptions.delete(envId);
        clearRetry(envId);
      }
    }
    for (const envId of Array.from(retryTimers.keys())) {
      if (!operableEnvIds.has(envId)) {
        clearRetry(envId);
      }
    }

    const newlySubscribed = new Set<EnvironmentId>();
    for (const envId of nextReadable) {
      if (envSubscriptions.has(envId)) continue;
      newlySubscribed.add(envId);
      const entry = {
        lastRevision: -1,
        unsubscribe: () => {},
      };
      envSubscriptions.set(envId, entry);
      entry.unsubscribe = options.registry.subscribe(options.draftsLiveAtom(envId), () => {
        handleEnvAtomUpdate(envId);
      });
      handleEnvAtomUpdate(envId);
    }

    const newlyOperableOutbound = new Map<
      EnvironmentId,
      ReadonlyArray<SyncedComposerDraftRecord>
    >();
    for (const envId of operableEnvIds) {
      if (previouslyOperable.has(envId) || newlySubscribed.has(envId)) continue;
      const sub = envSubscriptions.get(envId);
      // Readable targets that have not emitted an initial snapshot yet will reconcile on arrival.
      if (sub !== undefined && sub.lastRevision < 0) continue;
      const records = engine.collectOutboundForEnvironment(envId);
      if (records.length > 0) {
        newlyOperableOutbound.set(envId, records);
      }
    }
    if (newlyOperableOutbound.size > 0) {
      dispatchOutbound(newlyOperableOutbound);
    }
    notifyPendingTombstones();
  };
  const unsubscribeTargets = options.registry.subscribe(options.targetsAtom, syncTargets);
  syncTargets();
  const flushNow = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    for (const envId of Array.from(retryTimers.keys())) {
      clearRetryTimer(envId);
    }
    if (disposed) return;
    const outbound = engine.takePendingOutbound(operableEnvIds);
    if (outbound.size > 0) {
      dispatchOutbound(outbound);
    }
  };

  const scheduleFlush = () => {
    if (disposed) return;
    if (debounceMs <= 0) {
      flushNow();
      return;
    }
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
    }
    flushTimer = setTimeout(flushNow, debounceMs);
  };

  return {
    originClientId: options.originClientId,
    engine,
    seedLocal: (records) => {
      const { superseded, hasPendingOutbound } = engine.seedLocal(records);
      if (superseded.length > 0) {
        options.onRemoteRecords(superseded);
      }
      notifyPendingTombstones();
      if (hasPendingOutbound && operableEnvIds.size > 0) {
        scheduleFlush();
      }
    },
    publishLocalEdit: (input) => {
      const record = engine.recordLocalEdit(input);
      notifyPendingTombstones();
      scheduleFlush();
      return record;
    },
    publishLocalTombstone: (input) => {
      const { record, outboundByEnv } = engine.recordLocalTombstone(input, operableEnvIds);
      notifyPendingTombstones();
      if (outboundByEnv.size > 0) {
        dispatchOutbound(outboundByEnv);
      }
      return record;
    },
    flushNow,
    forgetEnvironment: (environmentId) => {
      engine.forgetEnvironment(environmentId);
      clearRetry(environmentId);
      const sub = envSubscriptions.get(environmentId);
      if (sub !== undefined) {
        sub.unsubscribe();
        envSubscriptions.delete(environmentId);
      }
      operableEnvIds.delete(environmentId);
      envPushChains.delete(environmentId);
      notifyPendingTombstones();
    },
    dispose: () => {
      disposed = true;
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      for (const envId of Array.from(retryTimers.keys())) {
        clearRetry(envId);
      }
      retryAttempts.clear();
      unsubscribeTargets();
      for (const sub of envSubscriptions.values()) {
        sub.unsubscribe();
      }
      envSubscriptions.clear();
      operableEnvIds.clear();
      envPushChains.clear();
    },
  };
}
