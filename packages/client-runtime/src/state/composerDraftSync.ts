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
 * Pure, deterministic multi-environment convergence state for shared composer drafts.
 * Every environment stores active drafts plus execute/delete tombstones; merging is
 * commutative, associative, and idempotent so connected environments converge without loops.
 */
export class ComposerDraftSyncEngine {
  readonly originClientId: string;
  private readonly recordsByKey = new Map<SyncedComposerDraftKey, SyncedComposerDraftRecord>();
  private readonly knownByEnv = new Map<
    EnvironmentId,
    Map<SyncedComposerDraftKey, SyncedComposerDraftRecord>
  >();
  private readonly dirtyKeys = new Set<SyncedComposerDraftKey>();

  constructor(originClientId: string) {
    this.originClientId = originClientId;
  }

  getRecord(draftKey: SyncedComposerDraftKey): SyncedComposerDraftRecord | undefined {
    return this.recordsByKey.get(draftKey);
  }

  getAllRecords(): ReadonlyArray<SyncedComposerDraftRecord> {
    return Array.from(this.recordsByKey.values());
  }
  getPendingTombstones(
    replicaEnvIds?: Iterable<EnvironmentId>,
  ): ReadonlyArray<SyncedComposerDraftRecord> {
    const pending: SyncedComposerDraftRecord[] = [];
    for (const record of this.recordsByKey.values()) {
      if (record.deletedAtMs === null) continue;
      const envIds = new Set<EnvironmentId>([record.environmentId, ...this.knownByEnv.keys()]);
      if (replicaEnvIds !== undefined) {
        for (const envId of replicaEnvIds) {
          envIds.add(envId);
        }
      }
      const hasUnacknowledgedReplica =
        this.dirtyKeys.has(record.draftKey) ||
        Array.from(envIds).some((envId) =>
          strictlyDominates(record, this.knownByEnv.get(envId)?.get(record.draftKey)),
        );
      if (hasUnacknowledgedReplica) {
        pending.push(record);
      }
    }
    pending.sort((left, right) => left.draftKey.localeCompare(right.draftKey));
    return pending;
  }

  seedLocal(records: ReadonlyArray<SyncedComposerDraftRecord>): {
    readonly superseded: ReadonlyArray<SyncedComposerDraftRecord>;
    readonly hasPendingOutbound: boolean;
  } {
    const superseded: SyncedComposerDraftRecord[] = [];
    let hasPendingOutbound = false;
    for (const record of records) {
      const existing = this.recordsByKey.get(record.draftKey);
      const { winner, changed } = mergeComposerDraftRecord(existing, record);
      if (changed) {
        this.recordsByKey.set(winner.draftKey, winner);
        if (isWithinPayloadLimit(winner)) {
          this.dirtyKeys.add(winner.draftKey);
          hasPendingOutbound = true;
        } else {
          this.dirtyKeys.delete(winner.draftKey);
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
    const existing = this.recordsByKey.get(input.draftKey);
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
    this.recordsByKey.set(record.draftKey, record);
    if (isWithinPayloadLimit(record)) {
      this.dirtyKeys.add(record.draftKey);
    } else {
      this.dirtyKeys.delete(record.draftKey);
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
    const existing = this.recordsByKey.get(input.draftKey);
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
    this.recordsByKey.set(record.draftKey, record);
    this.dirtyKeys.delete(record.draftKey);
    const outboundByEnv = new Map<EnvironmentId, ReadonlyArray<SyncedComposerDraftRecord>>();
    for (const envId of operableEnvs) {
      const known = this.knownByEnv.get(envId)?.get(record.draftKey);
      if (strictlyDominates(record, known)) {
        outboundByEnv.set(envId, [record]);
      }
    }
    return { record, outboundByEnv };
  }

  applyEnvironmentState(
    envId: EnvironmentId,
    incomingRecords: ReadonlyMap<SyncedComposerDraftKey, SyncedComposerDraftRecord>,
    operableEnvs: ReadonlySet<EnvironmentId>,
    allowedEnvironmentIds?: ReadonlySet<EnvironmentId>,
  ): ComposerDraftConvergenceStep {
    this.knownByEnv.set(envId, new Map(incomingRecords));

    const remoteUpdates: SyncedComposerDraftRecord[] = [];
    const newlyWonKeys = new Set<SyncedComposerDraftKey>();

    for (const incoming of incomingRecords.values()) {
      if (
        incoming.deletedAtMs === null &&
        allowedEnvironmentIds !== undefined &&
        !allowedEnvironmentIds.has(incoming.environmentId)
      ) {
        continue;
      }
      const existing = this.recordsByKey.get(incoming.draftKey);
      const { winner, changed } = mergeComposerDraftRecord(existing, incoming);
      if (!changed) continue;
      this.recordsByKey.set(winner.draftKey, winner);
      newlyWonKeys.add(winner.draftKey);
      if (winner.originClientId !== this.originClientId) {
        this.dirtyKeys.delete(winner.draftKey);
        remoteUpdates.push(winner);
      }
    }

    const outboundByEnv = new Map<EnvironmentId, SyncedComposerDraftRecord[]>();
    const enqueue = (targetEnv: EnvironmentId, record: SyncedComposerDraftRecord) => {
      if (!isWithinPayloadLimit(record)) return;
      const list = outboundByEnv.get(targetEnv) ?? [];
      list.push(record);
      outboundByEnv.set(targetEnv, list);
    };

    // Push any unified records that strictly dominate what `envId` currently holds.
    if (operableEnvs.has(envId)) {
      const envKnown = this.knownByEnv.get(envId);
      for (const record of this.recordsByKey.values()) {
        if (strictlyDominates(record, envKnown?.get(record.draftKey))) {
          enqueue(envId, record);
        }
      }
    }

    // Replicate newly won records from `envId` to all other connected operable environments.
    for (const key of newlyWonKeys) {
      const record = this.recordsByKey.get(key);
      if (record === undefined) continue;
      for (const otherEnv of operableEnvs) {
        if (otherEnv === envId) continue;
        const otherKnown = this.knownByEnv.get(otherEnv);
        if (otherKnown === undefined) continue;
        if (strictlyDominates(record, otherKnown.get(key))) {
          enqueue(otherEnv, record);
        }
      }
    }

    return { remoteUpdates, outboundByEnv };
  }

  takePendingOutbound(
    operableEnvs: Iterable<EnvironmentId>,
  ): ReadonlyMap<EnvironmentId, ReadonlyArray<SyncedComposerDraftRecord>> {
    const outboundByEnv = new Map<EnvironmentId, SyncedComposerDraftRecord[]>();
    const envs = Array.from(operableEnvs);
    if (envs.length === 0 || this.dirtyKeys.size === 0) return outboundByEnv;
    const keys = Array.from(this.dirtyKeys);
    this.dirtyKeys.clear();

    for (const envId of envs) {
      const envKnown = this.knownByEnv.get(envId);
      const records: SyncedComposerDraftRecord[] = [];
      for (const key of keys) {
        const record = this.recordsByKey.get(key);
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
    const envKnown = this.knownByEnv.get(envId);
    const records: SyncedComposerDraftRecord[] = [];
    for (const [key, record] of this.recordsByKey) {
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
    const envKnown = this.knownByEnv.get(envId);
    let requeued = false;
    for (const record of records) {
      const current = this.recordsByKey.get(record.draftKey);
      if (current === undefined || !isWithinPayloadLimit(current)) continue;
      if (strictlyDominates(current, envKnown?.get(record.draftKey))) {
        this.dirtyKeys.add(record.draftKey);
        requeued = true;
      }
    }
    return requeued;
  }

  acknowledgeSyncResult(
    envId: EnvironmentId,
    sentRecords: ReadonlyArray<SyncedComposerDraftRecord>,
    returnedRecords: ReadonlyArray<SyncedComposerDraftRecord>,
    operableEnvs: ReadonlySet<EnvironmentId>,
    allowedEnvironmentIds?: ReadonlySet<EnvironmentId>,
  ): ComposerDraftConvergenceStep {
    let envKnown = this.knownByEnv.get(envId);
    if (envKnown === undefined) {
      envKnown = new Map();
      this.knownByEnv.set(envId, envKnown);
    }
    for (const sent of sentRecords) {
      const existingKnown = envKnown.get(sent.draftKey);
      const { winner } = mergeComposerDraftRecord(existingKnown, sent);
      envKnown.set(winner.draftKey, winner);
    }

    const remoteUpdates: SyncedComposerDraftRecord[] = [];
    const newlyWonKeys = new Set<SyncedComposerDraftKey>();
    for (const returned of returnedRecords) {
      const existingKnown = envKnown.get(returned.draftKey);
      envKnown.set(returned.draftKey, mergeComposerDraftRecord(existingKnown, returned).winner);
      if (
        returned.deletedAtMs === null &&
        allowedEnvironmentIds !== undefined &&
        !allowedEnvironmentIds.has(returned.environmentId)
      ) {
        continue;
      }

      const existing = this.recordsByKey.get(returned.draftKey);
      const { winner, changed } = mergeComposerDraftRecord(existing, returned);
      if (!changed) continue;
      this.recordsByKey.set(winner.draftKey, winner);
      newlyWonKeys.add(winner.draftKey);
      if (winner.originClientId !== this.originClientId) {
        this.dirtyKeys.delete(winner.draftKey);
        remoteUpdates.push(winner);
      }
    }

    const outboundByEnv = new Map<EnvironmentId, SyncedComposerDraftRecord[]>();
    for (const key of newlyWonKeys) {
      const record = this.recordsByKey.get(key);
      if (record === undefined || !isWithinPayloadLimit(record)) continue;
      for (const otherEnv of operableEnvs) {
        if (otherEnv === envId) continue;
        const otherKnown = this.knownByEnv.get(otherEnv);
        if (otherKnown === undefined) continue;
        if (strictlyDominates(record, otherKnown.get(key))) {
          const list = outboundByEnv.get(otherEnv) ?? [];
          list.push(record);
          outboundByEnv.set(otherEnv, list);
        }
      }
    }

    return { remoteUpdates, outboundByEnv };
  }

  forgetEnvironment(envId: EnvironmentId): void {
    this.knownByEnv.delete(envId);
    for (const [key, record] of Array.from(this.recordsByKey.entries())) {
      if (record.environmentId === envId) {
        this.recordsByKey.delete(key);
        this.dirtyKeys.delete(key);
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
  readonly replicaEnvironmentIdsAtom?: Atom.Atom<ReadonlyArray<EnvironmentId>>;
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
 * Coordinates live subscriptions and LWW + tombstone replication across all connected
 * capability-advertising environments for a single client runtime.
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
    const replicaEnvIds =
      options.replicaEnvironmentIdsAtom !== undefined
        ? options.registry.get(options.replicaEnvironmentIdsAtom)
        : undefined;
    const next = engine.getPendingTombstones(replicaEnvIds);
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

  const readAllowedEnvironmentIds = (): ReadonlySet<EnvironmentId> | undefined => {
    if (options.replicaEnvironmentIdsAtom === undefined) return undefined;
    const allowed = new Set<EnvironmentId>(options.registry.get(options.replicaEnvironmentIdsAtom));
    for (const target of options.registry.get(options.targetsAtom)) {
      allowed.add(target.environmentId);
    }
    return allowed;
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
          const step = engine.acknowledgeSyncResult(
            envId,
            chunk,
            result.records,
            operableEnvIds,
            readAllowedEnvironmentIds(),
          );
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

    const step = engine.applyEnvironmentState(
      envId,
      value.value.records,
      operableEnvIds,
      readAllowedEnvironmentIds(),
    );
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
  let knownReplicaEnvs =
    options.replicaEnvironmentIdsAtom !== undefined
      ? new Set<EnvironmentId>(options.registry.get(options.replicaEnvironmentIdsAtom))
      : null;
  const unsubscribeReplicas =
    options.replicaEnvironmentIdsAtom !== undefined
      ? options.registry.subscribe(options.replicaEnvironmentIdsAtom, () => {
          if (disposed || options.replicaEnvironmentIdsAtom === undefined) return;
          const nextReplicas = new Set<EnvironmentId>(
            options.registry.get(options.replicaEnvironmentIdsAtom),
          );
          let addedNewEnv = false;
          for (const envId of nextReplicas) {
            if (!knownReplicaEnvs?.has(envId)) {
              addedNewEnv = true;
              break;
            }
          }
          knownReplicaEnvs = nextReplicas;
          if (addedNewEnv) {
            for (const [subEnvId, sub] of envSubscriptions) {
              sub.lastRevision = -1;
              handleEnvAtomUpdate(subEnvId);
            }
          }
          notifyPendingTombstones();
        })
      : null;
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
      unsubscribeReplicas?.();
      for (const sub of envSubscriptions.values()) {
        sub.unsubscribe();
      }
      envSubscriptions.clear();
      operableEnvIds.clear();
      envPushChains.clear();
    },
  };
}
