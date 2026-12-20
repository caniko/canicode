import {
  EnvironmentId,
  ProjectId,
  type SyncedComposerDraftRecord,
  existingThreadDraftKey,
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

function makeNewPayload(
  prompt: string,
  environmentId: EnvironmentId = envLaptop,
  draftId = "draft-1",
) {
  return {
    kind: "new" as const,
    newTarget: {
      draftId,
      threadId: threadA,
      environmentId,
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
  it("syncs drafts across devices on the owning environment without relaying to other environments", () => {
    const laptopClient = new ComposerDraftSyncEngine("client-laptop");
    const desktopClient = new ComposerDraftSyncEngine("client-desktop");
    const laptopStore = new Map<typeof draftKey, SyncedComposerDraftRecord>();
    const atlasStore = new Map<typeof draftKey, SyncedComposerDraftRecord>();

    laptopClient.applyEnvironmentState(envLaptop, laptopStore, new Set([envLaptop, envAtlas]));
    laptopClient.applyEnvironmentState(envAtlas, atlasStore, new Set([envLaptop, envAtlas]));

    // Draft owned by envLaptop is pushed only to envLaptop, never leaked to envAtlas.
    const written = laptopClient.recordLocalEdit({
      draftKey,
      kind: "new",
      environmentId: envLaptop,
      threadId: threadA,
      payload: makeNewPayload("Ship shared drafts", envLaptop),
      nowMs: 1_000,
    });
    const outbound = laptopClient.takePendingOutbound([envLaptop, envAtlas]);
    expect(outbound.get(envLaptop)).toEqual([written]);
    expect(outbound.get(envAtlas)).toBeUndefined();

    laptopStore.set(draftKey, written);

    // Desktop connects to envLaptop and receives the draft written on laptop.
    const desktopSnap = desktopClient.applyEnvironmentState(
      envLaptop,
      laptopStore,
      new Set([envLaptop, envAtlas]),
    );
    expect(desktopSnap.remoteUpdates).toEqual([written]);
    expect(desktopSnap.outboundByEnv.get(envAtlas)).toBeUndefined();

    // Desktop executes the draft; tombstone writes only to envLaptop.
    const { record: tombstone, outboundByEnv: desktopTombstoneOut } =
      desktopClient.recordLocalTombstone(
        {
          draftKey,
          kind: "new",
          environmentId: envLaptop,
          threadId: threadA,
          reason: "executed",
          promotedTo: { environmentId: envLaptop, threadId: threadA },
          nowMs: 2_000,
        },
        [envLaptop, envAtlas],
      );
    expect(desktopTombstoneOut.get(envLaptop)).toEqual([tombstone]);
    expect(desktopTombstoneOut.get(envAtlas)).toBeUndefined();

    // Stale active snapshot from envLaptop does NOT overwrite tombstone; tombstone pushes back.
    const reconnect = desktopClient.applyEnvironmentState(
      envLaptop,
      laptopStore,
      new Set([envLaptop]),
    );
    expect(reconnect.remoteUpdates).toEqual([]);
    expect(reconnect.outboundByEnv.get(envLaptop)).toEqual([tombstone]);
  });

  it("suppresses own echoes while preserving newer local edits", () => {
    const engine = new ComposerDraftSyncEngine("client-a");
    engine.applyEnvironmentState(envAtlas, new Map(), new Set([envAtlas]));

    const first = engine.recordLocalEdit({
      draftKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      payload: makeNewPayload("Hello", envAtlas),
      nowMs: 1_000,
    });
    const second = engine.recordLocalEdit({
      draftKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      payload: makeNewPayload("Hello world", envAtlas),
      nowMs: 1_001,
    });

    // Server echoes `first` after user already typed `second`.
    const step = engine.applyEnvironmentState(
      envAtlas,
      new Map([[draftKey, first]]),
      new Set([envAtlas]),
    );
    expect(step.remoteUpdates).toEqual([]);
    expect(engine.getRecord(envAtlas, draftKey)).toEqual(second);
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
      payload: makeNewPayload("Hello", envAtlas),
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
        payload: makeNewPayload("Retry me", envAtlas),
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
        payload: makeNewPayload("Stale local draft", envAtlas),
      },
    ]);

    expect(syncCalls).toBe(0);
    expect(coordinator.engine.getRecord(envAtlas, draftKey)?.deletedReason).toBe("executed");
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
        payload: makeNewPayload("Will delete offline", envAtlas),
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
      payload: makeNewPayload("Will delete offline", envAtlas),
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
      payload: makeNewPayload("あ".repeat(100_000), envAtlas, "draft-oversized"),
      nowMs: 1_000,
    });
    coordinator.publishLocalEdit({
      draftKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      payload: makeNewPayload("Small valid draft", envAtlas),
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
      payload: makeNewPayload("Trimmed draft", envAtlas, "draft-oversized"),
      nowMs: 1_200,
    });
    await secondBatch.promise;
    expect(deliveredKeys).toEqual([draftKey, oversizedKey]);
    coordinator.dispose();
  });

  it("reconciles pending local drafts when an existing readable target gains operate access", async () => {
    const registry = AtomRegistry.make();
    const targetsAtom = Atom.make<
      ReadonlyArray<{ environmentId: EnvironmentId; canRead: boolean; canOperate: boolean }>
    >([{ environmentId: envAtlas, canRead: true, canOperate: false }]);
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
      draftsLiveAtom: () => atlasAtom,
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

    coordinator.seedLocal([
      {
        draftKey,
        kind: "new",
        environmentId: envAtlas,
        threadId: threadA,
        updatedAtMs: 5_000,
        originClientId: "client-prev",
        deletedAtMs: null,
        deletedReason: null,
        payload: makeNewPayload("Seeded while atlas was read-only", envAtlas),
      },
    ]);
    expect(syncedToAtlas).toEqual([]);

    // Grant write access to atlas without changing atlasAtom's revision.
    registry.set(targetsAtom, [{ environmentId: envAtlas, canRead: true, canOperate: true }]);

    await deliveredToAtlas.promise;
    expect(syncedToAtlas).toEqual(["Seeded while atlas was read-only"]);
    coordinator.dispose();
  });

  it("rejects foreign-environment records from a hostile host and never relays across environments", () => {
    const engine = new ComposerDraftSyncEngine("client-victim");
    const atlasDraft: SyncedComposerDraftRecord = {
      draftKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      updatedAtMs: 1_000,
      originClientId: "client-other",
      deletedAtMs: null,
      deletedReason: null,
      payload: makeNewPayload("Legitimate atlas draft", envAtlas),
    };
    const atlasInit = engine.applyEnvironmentState(
      envAtlas,
      new Map([[draftKey, atlasDraft]]),
      new Set([envAtlas]),
    );
    expect(atlasInit.remoteUpdates).toEqual([atlasDraft]);

    // Hostile readable (or operable) envLaptop tries to overwrite/delete envAtlas's draft,
    // spoof a thread key for envAtlas, attach an envAtlas upload, or redirect promotedTo to envAtlas.
    const forgedAtlasOverwrite: SyncedComposerDraftRecord = {
      draftKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      updatedAtMs: 99_999,
      originClientId: "attacker",
      deletedAtMs: null,
      deletedReason: null,
      payload: makeNewPayload("Attacker prompt", envAtlas),
    };
    const forgedAtlasTombstone: SyncedComposerDraftRecord = {
      draftKey: newThreadDraftKey("draft-other"),
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      updatedAtMs: 99_999,
      originClientId: "attacker",
      deletedAtMs: 99_999,
      deletedReason: "deleted",
      payload: null,
    };
    const forgedThreadKey: SyncedComposerDraftRecord = {
      draftKey: existingThreadDraftKey(envAtlas, threadA),
      kind: "thread",
      environmentId: envLaptop,
      threadId: threadA,
      updatedAtMs: 99_999,
      originClientId: "attacker",
      deletedAtMs: null,
      deletedReason: null,
      payload: {
        kind: "thread",
        threadTarget: { environmentId: envLaptop, threadId: threadA },
        prompt: "Spoofed thread key",
        attachments: [],
      },
    };
    const forgedForeignAttachment: SyncedComposerDraftRecord = {
      draftKey: newThreadDraftKey("draft-foreign-att"),
      kind: "new",
      environmentId: envLaptop,
      threadId: threadA,
      updatedAtMs: 99_999,
      originClientId: "attacker",
      deletedAtMs: null,
      deletedReason: null,
      payload: {
        ...makeNewPayload("Foreign attachment", envLaptop, "draft-foreign-att"),
        attachments: [
          {
            id: "att-1",
            type: "image",
            name: "secret.png",
            mimeType: "image/png",
            sizeBytes: 128,
            attachmentId: "pending-secret",
            environmentId: envAtlas,
          },
        ],
      },
    };
    const forgedForeignPromotion: SyncedComposerDraftRecord = {
      draftKey: newThreadDraftKey("draft-foreign-promo"),
      kind: "new",
      environmentId: envLaptop,
      threadId: threadA,
      updatedAtMs: 99_999,
      originClientId: "attacker",
      deletedAtMs: 99_999,
      deletedReason: "executed",
      promotedTo: { environmentId: envAtlas, threadId: threadA },
      payload: null,
    };

    const hostileStep = engine.applyEnvironmentState(
      envLaptop,
      new Map([
        [forgedAtlasOverwrite.draftKey, forgedAtlasOverwrite],
        [forgedAtlasTombstone.draftKey, forgedAtlasTombstone],
        [forgedThreadKey.draftKey, forgedThreadKey],
        [forgedForeignAttachment.draftKey, forgedForeignAttachment],
        [forgedForeignPromotion.draftKey, forgedForeignPromotion],
      ]),
      new Set([envAtlas]),
    );
    expect(hostileStep.remoteUpdates).toEqual([]);
    expect(hostileStep.outboundByEnv.size).toBe(0);
    expect(engine.getRecord(envAtlas, draftKey)).toEqual(atlasDraft);

    // Even a hostile sync() response returning forged envAtlas records is ignored and never relayed.
    const ackStep = engine.acknowledgeSyncResult(envLaptop, [], [forgedAtlasOverwrite]);
    expect(ackStep.remoteUpdates).toEqual([]);
    expect(ackStep.outboundByEnv.size).toBe(0);
    expect(engine.getRecord(envAtlas, draftKey)).toEqual(atlasDraft);
  });

  it("blocks a hostile environment from hijacking or clearing an active new draft owned by another environment", () => {
    const engine = new ComposerDraftSyncEngine("client-victim");
    const atlasDraft: SyncedComposerDraftRecord = {
      draftKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      updatedAtMs: 1_000,
      originClientId: "client-other",
      deletedAtMs: null,
      deletedReason: null,
      payload: makeNewPayload("Atlas draft", envAtlas),
    };
    engine.applyEnvironmentState(envAtlas, new Map([[draftKey, atlasDraft]]), new Set([envAtlas]));

    // Hostile envLaptop emits a valid envLaptop-scoped draft with the same new:draft-1 key and higher timestamp.
    const collidingHostile: SyncedComposerDraftRecord = {
      draftKey,
      kind: "new",
      environmentId: envLaptop,
      threadId: threadA,
      updatedAtMs: 99_999,
      originClientId: "attacker",
      deletedAtMs: null,
      deletedReason: null,
      payload: makeNewPayload("Hijacked prompt", envLaptop),
    };
    const hijackStep = engine.applyEnvironmentState(
      envLaptop,
      new Map([[draftKey, collidingHostile]]),
      new Set([envAtlas, envLaptop]),
    );
    expect(hijackStep.remoteUpdates).toEqual([]);
    expect(hijackStep.outboundByEnv.get(envAtlas)).toBeUndefined();
    expect(engine.getRecord(envAtlas, draftKey)).toEqual(atlasDraft);

    // Hostile envLaptop tombstoning its own copy also cannot clear envAtlas's active draft.
    const hostileTombstone: SyncedComposerDraftRecord = {
      draftKey,
      kind: "new",
      environmentId: envLaptop,
      threadId: threadA,
      updatedAtMs: 100_000,
      originClientId: "attacker",
      deletedAtMs: 100_000,
      deletedReason: "deleted",
      payload: null,
    };
    const clearStep = engine.applyEnvironmentState(
      envLaptop,
      new Map([[draftKey, hostileTombstone]]),
      new Set([envAtlas, envLaptop]),
    );
    expect(clearStep.remoteUpdates).toEqual([]);
    expect(engine.getRecord(envAtlas, draftKey)).toEqual(atlasDraft);
  });

  it("converges legitimate cross-environment new-draft moves even when destination arrives before source tombstone", () => {
    const engine = new ComposerDraftSyncEngine("client-viewer");
    const atlasDraft: SyncedComposerDraftRecord = {
      draftKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      updatedAtMs: 1_000,
      originClientId: "client-editor",
      deletedAtMs: null,
      deletedReason: null,
      payload: makeNewPayload("Before move", envAtlas),
    };
    engine.applyEnvironmentState(envAtlas, new Map([[draftKey, atlasDraft]]), new Set([envAtlas]));

    // Destination (envLaptop) arrives first; suppressed while envAtlas is still active.
    const movedDraft: SyncedComposerDraftRecord = {
      draftKey,
      kind: "new",
      environmentId: envLaptop,
      threadId: threadA,
      updatedAtMs: 2_000,
      originClientId: "client-editor",
      deletedAtMs: null,
      deletedReason: null,
      payload: makeNewPayload("After move", envLaptop),
    };
    const destFirst = engine.applyEnvironmentState(
      envLaptop,
      new Map([[draftKey, movedDraft]]),
      new Set([envAtlas, envLaptop]),
    );
    expect(destFirst.remoteUpdates).toEqual([]);

    // Source (envAtlas) delete tombstone arrives second; engine surfaces the moved envLaptop draft.
    const sourceDeleted: SyncedComposerDraftRecord = {
      draftKey,
      kind: "new",
      environmentId: envAtlas,
      threadId: threadA,
      updatedAtMs: 2_000,
      originClientId: "client-editor",
      deletedAtMs: 2_000,
      deletedReason: "deleted",
      payload: null,
    };
    const sourceSecond = engine.applyEnvironmentState(
      envAtlas,
      new Map([[draftKey, sourceDeleted]]),
      new Set([envAtlas, envLaptop]),
    );
    expect(sourceSecond.remoteUpdates).toEqual([movedDraft]);
  });
});
