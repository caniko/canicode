import {
  EnvironmentId,
  ProjectId,
  type SyncedComposerDraftRecord,
  ThreadId,
  newThreadDraftKey,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "@effect/vitest";

import {
  ComposerDraftSyncEngine,
  EMPTY_ENVIRONMENT_COMPOSER_DRAFTS_STATE,
  type EnvironmentComposerDraftsState,
  applyComposerDraftsStreamEvent,
  createComposerDraftSyncCoordinator,
} from "./composerDraftSync.ts";

const envLaptop = EnvironmentId.make("env-laptop");
const envAtlas = EnvironmentId.make("env-atlas");
const projectA = ProjectId.make("proj-a");
const threadA = ThreadId.make("thread-a");
const draftKey = newThreadDraftKey("draft-1");

function makeNewPayload(prompt: string) {
  return {
    kind: "new" as const,
    newTarget: {
      draftId: "draft-1",
      threadId: threadA,
      environmentId: envLaptop,
      projectId: projectA,
      createdAt: "2026-12-19T00:00:00.000Z",
      envMode: "local" as const,
      branch: "main",
      worktreePath: null,
      startFromOrigin: false,
    },
    prompt,
    attachments: [],
  };
}

describe("ComposerDraftSyncEngine", () => {
  it("replicates drafts via an always-on peer and never resurrects after tombstone", () => {
    const laptopClient = new ComposerDraftSyncEngine("client-laptop");
    const desktopClient = new ComposerDraftSyncEngine("client-desktop");
    const laptopStore = new Map<typeof draftKey, SyncedComposerDraftRecord>();
    const atlasStore = new Map<typeof draftKey, SyncedComposerDraftRecord>();

    // Both clients start connected to their environments.
    laptopClient.applyEnvironmentState(envLaptop, laptopStore, new Set([envLaptop, envAtlas]));
    laptopClient.applyEnvironmentState(envAtlas, atlasStore, new Set([envLaptop, envAtlas]));

    // User writes a draft on laptop while connected to laptop + atlas.
    const written = laptopClient.recordLocalEdit({
      draftKey,
      kind: "new",
      environmentId: envLaptop,
      threadId: threadA,
      payload: makeNewPayload("Ship shared drafts"),
      nowMs: 1_000,
    });
    const outbound = laptopClient.takePendingOutbound([envLaptop, envAtlas]);
    expect(outbound.get(envLaptop)).toEqual([written]);
    expect(outbound.get(envAtlas)).toEqual([written]);

    // Both servers persist it; laptop now goes to sleep.
    laptopStore.set(draftKey, written);
    atlasStore.set(draftKey, written);

    // Desktop connects ONLY to atlas and receives the draft written on the sleeping laptop.
    const desktopSnap = desktopClient.applyEnvironmentState(
      envAtlas,
      atlasStore,
      new Set([envAtlas]),
    );
    expect(desktopSnap.remoteUpdates).toEqual([written]);

    // Desktop executes the draft; tombstone writes to atlas.
    const { record: tombstone, outboundByEnv: desktopTombstoneOut } =
      desktopClient.recordLocalTombstone(
        {
          draftKey,
          kind: "new",
          environmentId: envLaptop,
          threadId: threadA,
          reason: "executed",
          promotedTo: { environmentId: envAtlas, threadId: threadA },
          nowMs: 2_000,
        },
        [envAtlas],
      );
    expect(desktopTombstoneOut.get(envAtlas)).toEqual([tombstone]);
    atlasStore.set(draftKey, tombstone);

    // Laptop wakes up still holding the old active draft and connects to desktop.
    const reconnect = desktopClient.applyEnvironmentState(
      envLaptop,
      laptopStore,
      new Set([envAtlas, envLaptop]),
    );
    // Stale active draft from laptop does NOT overwrite tombstone; tombstone propagates to laptop!
    expect(reconnect.remoteUpdates).toEqual([]);
    expect(reconnect.outboundByEnv.get(envLaptop)).toEqual([tombstone]);
  });

  it("suppresses own echoes while preserving newer local edits", () => {
    const engine = new ComposerDraftSyncEngine("client-a");
    engine.applyEnvironmentState(envAtlas, new Map(), new Set([envAtlas]));

    const first = engine.recordLocalEdit({
      draftKey,
      kind: "new",
      environmentId: envLaptop,
      threadId: threadA,
      payload: makeNewPayload("Hello"),
      nowMs: 1_000,
    });
    const second = engine.recordLocalEdit({
      draftKey,
      kind: "new",
      environmentId: envLaptop,
      threadId: threadA,
      payload: makeNewPayload("Hello world"),
      nowMs: 1_001,
    });

    // Server echoes `first` after user already typed `second`.
    const step = engine.applyEnvironmentState(
      envAtlas,
      new Map([[draftKey, first]]),
      new Set([envAtlas]),
    );
    expect(step.remoteUpdates).toEqual([]);
    expect(engine.getRecord(draftKey)).toEqual(second);
    expect(step.outboundByEnv.get(envAtlas)).toEqual([second]);
  });

  it("accumulates snapshot and delta stream events without losing deltas", () => {
    let state: EnvironmentComposerDraftsState = EMPTY_ENVIRONMENT_COMPOSER_DRAFTS_STATE;
    const engine = new ComposerDraftSyncEngine("client-a");
    const first = engine.recordLocalEdit({
      draftKey,
      kind: "new",
      environmentId: envLaptop,
      threadId: threadA,
      payload: makeNewPayload("v1"),
      nowMs: 1_000,
    });
    const second = engine.recordLocalEdit({
      draftKey,
      kind: "new",
      environmentId: envLaptop,
      threadId: threadA,
      payload: makeNewPayload("v2"),
      nowMs: 2_000,
    });

    state = applyComposerDraftsStreamEvent(state, { type: "snapshot", records: [first] });
    expect(state.initialized).toBe(true);
    expect(state.records.get(draftKey)?.payload?.prompt).toBe("v1");

    state = applyComposerDraftsStreamEvent(state, { type: "delta", records: [second] });
    expect(state.records.get(draftKey)?.payload?.prompt).toBe("v2");
  });

  it("skips environments without capability and forgets environments without tombstones", async () => {
    const registry = AtomRegistry.make();
    const targetsAtom = Atom.make([{ environmentId: envAtlas, canRead: true, canOperate: true }]);
    const atlasAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>>(
      AsyncResult.success({
        initialized: true,
        revision: 1,
        records: new Map(),
      }),
    );
    const syncedTo: Array<{ envId: EnvironmentId; count: number }> = [];
    const coordinator = createComposerDraftSyncCoordinator({
      registry,
      originClientId: "client-1",
      targetsAtom,
      draftsLiveAtom: () => atlasAtom,
      syncEnvironment: async (envId, input) => {
        syncedTo.push({ envId, count: input.records.length });
        return { appliedKeys: input.records.map((r) => r.draftKey), records: input.records };
      },
      onRemoteRecords: () => {},
      debounceMs: 0,
    });

    coordinator.publishLocalEdit({
      draftKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      payload: makeNewPayload("Hello"),
      nowMs: 1_000,
    });
    await Promise.resolve();
    expect(syncedTo).toEqual([{ envId: envAtlas, count: 1 }]);

    // Unpairing an environment forgets it locally without emitting any tombstone RPC.
    coordinator.forgetEnvironment(envAtlas);
    await Promise.resolve();
    expect(syncedTo).toHaveLength(1);
    coordinator.dispose();
  });

  it("keeps failed sync batches pending and retries with backoff until delivery succeeds", async () => {
    vi.useFakeTimers();
    try {
      const registry = AtomRegistry.make();
      const targetsAtom = Atom.make([{ environmentId: envAtlas, canRead: true, canOperate: true }]);
      const atlasAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>>(
        AsyncResult.success({
          initialized: true,
          revision: 1,
          records: new Map(),
        }),
      );
      let attempts = 0;
      const delivered: string[] = [];
      const coordinator = createComposerDraftSyncCoordinator({
        registry,
        originClientId: "client-retry",
        targetsAtom,
        draftsLiveAtom: () => atlasAtom,
        syncEnvironment: async (_envId, input) => {
          attempts += 1;
          if (attempts === 1) {
            return null;
          }
          for (const record of input.records) {
            delivered.push(record.payload?.prompt ?? "");
          }
          return { appliedKeys: input.records.map((r) => r.draftKey), records: input.records };
        },
        onRemoteRecords: () => {},
        debounceMs: 0,
        retryBaseMs: 5,
        retryMaxMs: 20,
      });

      coordinator.publishLocalEdit({
        draftKey,
        kind: "new",
        environmentId: envAtlas,
        threadId: threadA,
        payload: makeNewPayload("Retry me"),
        nowMs: 2_000,
      });

      await vi.advanceTimersByTimeAsync(25);
      expect(attempts).toBeGreaterThanOrEqual(2);
      expect(delivered).toEqual(["Retry me"]);
      coordinator.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves persisted revision on seedLocal so stale local drafts never resurrect tombstones", () => {
    const registry = AtomRegistry.make();
    const tombstone: SyncedComposerDraftRecord = {
      draftKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      updatedAtMs: 5_000,
      originClientId: "other-client",
      deletedAtMs: 5_000,
      deletedReason: "executed",
      payload: null,
    };
    const targetsAtom = Atom.make([{ environmentId: envAtlas, canRead: true, canOperate: true }]);
    const atlasAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>>(
      AsyncResult.success({
        initialized: true,
        revision: 1,
        records: new Map([[draftKey, tombstone]]),
      }),
    );
    const remoteApplied: SyncedComposerDraftRecord[] = [];
    let syncCalls = 0;
    const coordinator = createComposerDraftSyncCoordinator({
      registry,
      originClientId: "client-reopen",
      targetsAtom,
      draftsLiveAtom: () => atlasAtom,
      syncEnvironment: async (_envId, input) => {
        syncCalls += 1;
        return { appliedKeys: input.records.map((r) => r.draftKey), records: input.records };
      },
      onRemoteRecords: (records) => remoteApplied.push(...records),
      debounceMs: 0,
    });

    // Async startup load delivers an older persisted local draft after the server tombstone arrived.
    coordinator.seedLocal([
      {
        draftKey,
        kind: "new",
        environmentId: envAtlas,
        threadId: threadA,
        updatedAtMs: 1_000,
        originClientId: "client-prev",
        deletedAtMs: null,
        deletedReason: null,
        payload: makeNewPayload("Stale local draft"),
      },
    ]);

    expect(syncCalls).toBe(0);
    expect(coordinator.engine.getRecord(draftKey)?.deletedReason).toBe("executed");
    expect(remoteApplied.some((record) => record.deletedReason === "executed")).toBe(true);
    coordinator.dispose();
  });

  it("persists undelivered offline tombstones across restarts until acknowledged", async () => {
    const registry1 = AtomRegistry.make();
    const offlineTargets = Atom.make<
      ReadonlyArray<{ environmentId: EnvironmentId; canRead: boolean; canOperate: boolean }>
    >([]);
    const emptyAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>>(
      AsyncResult.success(EMPTY_ENVIRONMENT_COMPOSER_DRAFTS_STATE),
    );
    let persistedTombstones: ReadonlyArray<SyncedComposerDraftRecord> = [];

    const first = createComposerDraftSyncCoordinator({
      registry: registry1,
      originClientId: "client-1",
      targetsAtom: offlineTargets,
      draftsLiveAtom: () => emptyAtom,
      syncEnvironment: async () => null,
      onRemoteRecords: () => {},
      onPendingTombstonesChange: (tombstones) => {
        persistedTombstones = tombstones;
      },
      debounceMs: 0,
    });

    first.seedLocal([
      {
        draftKey,
        kind: "new",
        environmentId: envAtlas,
        threadId: threadA,
        updatedAtMs: 1_000,
        originClientId: "other-client",
        deletedAtMs: null,
        deletedReason: null,
        payload: makeNewPayload("Will delete offline"),
      },
    ]);
    first.publishLocalTombstone({
      draftKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      reason: "deleted",
      nowMs: 2_000,
    });
    expect(persistedTombstones).toHaveLength(1);
    expect(persistedTombstones[0]?.deletedAtMs).toBe(2_000);
    first.dispose();

    // Restart client and reconnect to a server that still has the older active draft.
    const registry2 = AtomRegistry.make();
    const onlineTargets = Atom.make([{ environmentId: envAtlas, canRead: true, canOperate: true }]);
    const staleServerDraft: SyncedComposerDraftRecord = {
      draftKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      updatedAtMs: 1_000,
      originClientId: "other-client",
      deletedAtMs: null,
      deletedReason: null,
      payload: makeNewPayload("Will delete offline"),
    };
    const atlasAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>>(
      AsyncResult.success({
        initialized: true,
        revision: 1,
        records: new Map([[draftKey, staleServerDraft]]),
      }),
    );
    const remoteApplied: SyncedComposerDraftRecord[] = [];
    const delivered: SyncedComposerDraftRecord[] = [];

    const second = createComposerDraftSyncCoordinator({
      registry: registry2,
      originClientId: "client-2",
      targetsAtom: onlineTargets,
      draftsLiveAtom: () => atlasAtom,
      syncEnvironment: async (_envId, input) => {
        delivered.push(...input.records);
        return { appliedKeys: input.records.map((r) => r.draftKey), records: input.records };
      },
      onRemoteRecords: (records) => remoteApplied.push(...records),
      onPendingTombstonesChange: (tombstones) => {
        persistedTombstones = tombstones;
      },
      debounceMs: 0,
    });

    second.seedLocal(persistedTombstones);
    await Promise.resolve();
    await Promise.resolve();

    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.deletedAtMs).toBe(2_000);
    expect(remoteApplied.at(-1)?.deletedAtMs).toBe(2_000);
    expect(persistedTombstones).toEqual([]);
    second.dispose();
  });

  it("isolates permanently oversized drafts so valid drafts still sync", async () => {
    const registry = AtomRegistry.make();
    const targetsAtom = Atom.make([{ environmentId: envAtlas, canRead: true, canOperate: true }]);
    const atlasAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>>(
      AsyncResult.success({
        initialized: true,
        revision: 1,
        records: new Map(),
      }),
    );
    const oversizedKey = newThreadDraftKey("draft-oversized");
    const deliveredKeys: string[] = [];
    const firstBatch = Promise.withResolvers<void>();
    const secondBatch = Promise.withResolvers<void>();

    const coordinator = createComposerDraftSyncCoordinator({
      registry,
      originClientId: "client-1",
      targetsAtom,
      draftsLiveAtom: () => atlasAtom,
      syncEnvironment: async (_envId, input) => {
        deliveredKeys.push(...input.records.map((r) => r.draftKey));
        if (deliveredKeys.length === 1) firstBatch.resolve();
        if (deliveredKeys.length === 2) secondBatch.resolve();
        return { appliedKeys: input.records.map((r) => r.draftKey), records: input.records };
      },
      onRemoteRecords: () => {},
      debounceMs: 0,
    });

    coordinator.publishLocalEdit({
      draftKey: oversizedKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      payload: makeNewPayload("あ".repeat(100_000)),
      nowMs: 1_000,
    });
    coordinator.publishLocalEdit({
      draftKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      payload: makeNewPayload("Small valid draft"),
      nowMs: 1_100,
    });

    await firstBatch.promise;
    expect(deliveredKeys).toEqual([draftKey]);

    // Once trimmed back under the limit, the previously oversized draft syncs normally.
    coordinator.publishLocalEdit({
      draftKey: oversizedKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      payload: makeNewPayload("Trimmed draft"),
      nowMs: 1_200,
    });
    await secondBatch.promise;
    expect(deliveredKeys).toEqual([draftKey, oversizedKey]);
    coordinator.dispose();
  });

  it("reconciles previously learned remote drafts when an existing readable target gains operate access", async () => {
    const registry = AtomRegistry.make();
    const targetsAtom = Atom.make<
      ReadonlyArray<{ environmentId: EnvironmentId; canRead: boolean; canOperate: boolean }>
    >([
      { environmentId: envLaptop, canRead: true, canOperate: true },
      { environmentId: envAtlas, canRead: true, canOperate: false },
    ]);
    const remoteRecord: SyncedComposerDraftRecord = {
      draftKey,
      kind: "new",
      environmentId: envLaptop,
      threadId: threadA,
      updatedAtMs: 5_000,
      originClientId: "remote-client",
      deletedAtMs: null,
      deletedReason: null,
      payload: makeNewPayload("Learned while atlas was read-only"),
    };
    const laptopAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>>(
      AsyncResult.success({
        initialized: true,
        revision: 1,
        records: new Map([[draftKey, remoteRecord]]),
      }),
    );
    const atlasAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>>(
      AsyncResult.success({
        initialized: true,
        revision: 1,
        records: new Map(),
      }),
    );

    const syncedToAtlas: string[] = [];
    const deliveredToAtlas = Promise.withResolvers<void>();
    const coordinator = createComposerDraftSyncCoordinator({
      registry,
      originClientId: "client-local",
      targetsAtom,
      draftsLiveAtom: (envId) => (envId === envLaptop ? laptopAtom : atlasAtom),
      syncEnvironment: async (envId, input) => {
        if (envId === envAtlas) {
          for (const record of input.records) {
            if (record.payload) syncedToAtlas.push(record.payload.prompt);
          }
          deliveredToAtlas.resolve();
        }
        return { appliedKeys: input.records.map((r) => r.draftKey), records: input.records };
      },
      onRemoteRecords: () => {},
      debounceMs: 0,
    });

    expect(syncedToAtlas).toEqual([]);

    // Grant write access to atlas without changing atlasAtom's revision.
    registry.set(targetsAtom, [
      { environmentId: envLaptop, canRead: true, canOperate: true },
      { environmentId: envAtlas, canRead: true, canOperate: true },
    ]);

    await deliveredToAtlas.promise;
    expect(syncedToAtlas).toEqual(["Learned while atlas was read-only"]);
    coordinator.dispose();
  });

  it("retains pending tombstones across restarts until offline replica environments acknowledge them", async () => {
    const staleDraft: SyncedComposerDraftRecord = {
      draftKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      updatedAtMs: 1_000,
      originClientId: "origin-1",
      deletedAtMs: null,
      deletedReason: null,
      payload: makeNewPayload("Stale replica draft"),
    };

    // Session 1: envAtlas is online, envLaptop is offline in the catalog.
    const registry1 = AtomRegistry.make();
    const targets1 = Atom.make([{ environmentId: envAtlas, canRead: true, canOperate: true }]);
    const replicas1 = Atom.make<ReadonlyArray<EnvironmentId>>([envAtlas, envLaptop]);
    const atlasAtom1 = Atom.make<AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>>(
      AsyncResult.success({
        initialized: true,
        revision: 1,
        records: new Map([[draftKey, staleDraft]]),
      }),
    );
    let persistedTombstones: ReadonlyArray<SyncedComposerDraftRecord> = [];
    const atlasAcked = Promise.withResolvers<void>();
    const coordinator1 = createComposerDraftSyncCoordinator({
      registry: registry1,
      originClientId: "client-1",
      targetsAtom: targets1,
      replicaEnvironmentIdsAtom: replicas1,
      draftsLiveAtom: () => atlasAtom1,
      syncEnvironment: async (_envId, input) => {
        atlasAcked.resolve();
        return { appliedKeys: input.records.map((r) => r.draftKey), records: input.records };
      },
      onRemoteRecords: () => {},
      onPendingTombstonesChange: (tombstones) => {
        persistedTombstones = tombstones;
      },
      debounceMs: 0,
    });

    coordinator1.publishLocalTombstone({
      draftKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      reason: "deleted",
      nowMs: 2_000,
    });
    await atlasAcked.promise;
    await Promise.resolve();

    // Even after envAtlas acknowledged, the tombstone remains persisted because envLaptop has not.
    expect(persistedTombstones).toHaveLength(1);
    expect(persistedTombstones[0]?.deletedAtMs).toBe(2_000);
    coordinator1.dispose();

    // Session 2: restart with both envAtlas (tombstone) and envLaptop (stale active draft) online.
    const registry2 = AtomRegistry.make();
    const targets2 = Atom.make([
      { environmentId: envAtlas, canRead: true, canOperate: true },
      { environmentId: envLaptop, canRead: true, canOperate: true },
    ]);
    const replicas2 = Atom.make<ReadonlyArray<EnvironmentId>>([envAtlas, envLaptop]);
    const atlasAtom2 = Atom.make<AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>>(
      AsyncResult.success({
        initialized: true,
        revision: 1,
        records: new Map([[draftKey, persistedTombstones[0]!]]),
      }),
    );
    const laptopAtom2 = Atom.make<AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>>(
      AsyncResult.success({
        initialized: true,
        revision: 1,
        records: new Map([[draftKey, staleDraft]]),
      }),
    );
    const syncedToLaptop: SyncedComposerDraftRecord[] = [];
    const laptopAcked = Promise.withResolvers<void>();
    const coordinator2 = createComposerDraftSyncCoordinator({
      registry: registry2,
      originClientId: "client-2",
      targetsAtom: targets2,
      replicaEnvironmentIdsAtom: replicas2,
      draftsLiveAtom: (envId) => (envId === envAtlas ? atlasAtom2 : laptopAtom2),
      syncEnvironment: async (envId, input) => {
        if (envId === envLaptop) {
          syncedToLaptop.push(...input.records);
          laptopAcked.resolve();
        }
        return { appliedKeys: input.records.map((r) => r.draftKey), records: input.records };
      },
      onRemoteRecords: () => {},
      onPendingTombstonesChange: (tombstones) => {
        persistedTombstones = tombstones;
      },
      debounceMs: 0,
    });

    coordinator2.seedLocal(persistedTombstones);
    await laptopAcked.promise;
    await Promise.resolve();

    expect(syncedToLaptop.some((r) => r.draftKey === draftKey && r.deletedAtMs === 2_000)).toBe(
      true,
    );
    expect(persistedTombstones).toEqual([]);
    coordinator2.dispose();
  });

  it("prevents surviving replicas from restoring active drafts for removed environments across reloads", async () => {
    const laptopDraft: SyncedComposerDraftRecord = {
      draftKey,
      kind: "new",
      environmentId: envLaptop,
      threadId: threadA,
      updatedAtMs: 1_000,
      originClientId: "web:laptop",
      deletedAtMs: null,
      deletedReason: null,
      payload: makeNewPayload("Draft owned by removed laptop"),
    };
    const atlasDraftKey = newThreadDraftKey("draft-atlas-only");
    const atlasDraft: SyncedComposerDraftRecord = {
      draftKey: atlasDraftKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      updatedAtMs: 1_100,
      originClientId: "web:atlas",
      deletedAtMs: null,
      deletedReason: null,
      payload: makeNewPayload("Draft owned by atlas"),
    };

    const registry = AtomRegistry.make();
    const targetsAtom = Atom.make([{ environmentId: envAtlas, canRead: true, canOperate: true }]);
    const replicasAtom = Atom.make<ReadonlyArray<EnvironmentId>>([envAtlas]);
    const atlasAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>>(
      AsyncResult.success({
        initialized: true,
        revision: 1,
        records: new Map([
          [draftKey, laptopDraft],
          [atlasDraftKey, atlasDraft],
        ]),
      }),
    );
    const received: SyncedComposerDraftRecord[] = [];

    const coordinator = createComposerDraftSyncCoordinator({
      registry,
      originClientId: "client-reloaded",
      targetsAtom,
      replicaEnvironmentIdsAtom: replicasAtom,
      draftsLiveAtom: () => atlasAtom,
      syncEnvironment: async (_envId, input) => ({
        appliedKeys: input.records.map((r) => r.draftKey),
        records: input.records,
      }),
      onRemoteRecords: (records) => {
        received.push(...records);
      },
      debounceMs: 0,
    });

    // Reloaded with only envAtlas registered: envLaptop's replicated draft must not be restored.
    expect(received.map((record) => record.draftKey)).toEqual([atlasDraftKey]);
    expect(coordinator.engine.getRecord(draftKey)).toBeUndefined();

    // Later updates for the removed environment on the surviving replica are still ignored.
    registry.set(
      atlasAtom,
      AsyncResult.success({
        initialized: true,
        revision: 2,
        records: new Map([
          [
            draftKey,
            { ...laptopDraft, updatedAtMs: 2_000, payload: makeNewPayload("Updated on laptop") },
          ],
          [atlasDraftKey, atlasDraft],
        ]),
      }),
    );
    expect(received.map((record) => record.draftKey)).toEqual([atlasDraftKey]);

    // Re-registering envLaptop later (even while offline) hydrates its replicated draft from envAtlas.
    registry.set(replicasAtom, [envAtlas, envLaptop]);
    expect(received.map((record) => record.draftKey)).toEqual([atlasDraftKey, draftKey]);

    // Removing envLaptop again forgets its records from the engine without tombstoning envAtlas.
    registry.set(replicasAtom, [envAtlas]);
    coordinator.forgetEnvironment(envLaptop);
    expect(coordinator.engine.getRecord(draftKey)).toBeUndefined();
    coordinator.dispose();
  });
});
