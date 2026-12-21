// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  type SyncedComposerDraftRecord,
  ThreadId,
  existingThreadDraftKey,
  newThreadDraftKey,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { sweepStalePendingAttachments } from "./attachmentStore.ts";
import * as ComposerDrafts from "./composerDrafts.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";

const envA = EnvironmentId.make("env-a");
const projectA = ProjectId.make("proj-a");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

const layerTest = ComposerDrafts.layer.pipe(
  Layer.provide(Layer.fresh(SqlitePersistence.layerMemory)),
);

function makeNewDraft(
  overrides: Partial<SyncedComposerDraftRecord> & { readonly prompt?: string } = {},
): SyncedComposerDraftRecord {
  const { prompt = "Build sync layer", ...rest } = overrides;
  return {
    draftKey: newThreadDraftKey("draft-1"),
    kind: "new",
    environmentId: envA,
    threadId: threadA,
    updatedAtMs: 10_000,
    originClientId: "client-1",
    deletedAtMs: null,
    deletedReason: null,
    payload: {
      kind: "new",
      newTarget: {
        draftId: "draft-1",
        threadId: threadA,
        environmentId: envA,
        projectId: projectA,
        createdAt: "2026-12-19T00:00:00.000Z",
        envMode: "local",
        branch: "main",
        worktreePath: null,
        startFromOrigin: false,
      },
      prompt,
      attachments: [
        {
          id: "img-1",
          type: "image",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 128,
          attachmentId: "pending-11111111-2222-3333-4444-555555555555",
          environmentId: envA,
        },
      ],
    },
    ...rest,
  };
}

describe("ComposerDraftsService", () => {
  it.effect("persists active drafts, broadcasts live deltas, and rejects stale writes", () =>
    Effect.gen(function* () {
      const drafts = yield* ComposerDrafts.ComposerDraftsService;
      const updates = yield* drafts.subscribeChanges;
      const deltaFiber = yield* updates.pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);

      const initial = makeNewDraft({ updatedAtMs: 10_000, prompt: "first" });
      const firstResult = yield* drafts.sync({ records: [initial] });
      expect(firstResult.appliedKeys).toEqual([initial.draftKey]);

      const stale = makeNewDraft({
        updatedAtMs: 9_000,
        prompt: "stale",
        originClientId: "client-2",
      });
      const staleResult = yield* drafts.sync({ records: [stale] });
      expect(staleResult.appliedKeys).toEqual([]);
      expect(staleResult.records[0]?.payload?.prompt).toBe("first");

      const newer = makeNewDraft({
        updatedAtMs: 11_000,
        prompt: "second",
        originClientId: "client-2",
      });
      const secondResult = yield* drafts.sync({ records: [newer] });
      expect(secondResult.appliedKeys).toEqual([newer.draftKey]);

      const listed = yield* drafts.list;
      expect(listed).toHaveLength(1);
      expect(listed[0]?.payload?.prompt).toBe("second");

      const events = yield* Fiber.join(deltaFiber);
      expect(events).toHaveLength(2);
      expect(events[0]?.records[0]?.payload?.prompt).toBe("first");
      expect(events[1]?.records[0]?.payload?.prompt).toBe("second");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("tombstones drafts on thread execution and prevents stale resurrection", () =>
    Effect.gen(function* () {
      const drafts = yield* ComposerDrafts.ComposerDraftsService;
      const newDraft = makeNewDraft({ updatedAtMs: 10_000 });
      const existingDraft: SyncedComposerDraftRecord = {
        draftKey: existingThreadDraftKey(envA, threadB),
        kind: "thread",
        environmentId: envA,
        threadId: threadB,
        updatedAtMs: 10_000,
        originClientId: "client-1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "thread",
          threadTarget: { environmentId: envA, threadId: threadB },
          prompt: "follow-up",
          attachments: [],
        },
      };
      yield* drafts.sync({ records: [newDraft, existingDraft] });

      // A stale execution request cannot tombstone a newer draft revision.
      const skippedStale = yield* drafts.markExecuted({
        environmentId: envA,
        draftKey: newDraft.draftKey,
        maxUpdatedAtMs: newDraft.updatedAtMs - 1,
        promotedTo: { environmentId: envA, threadId: threadA },
      });
      expect(skippedStale).toHaveLength(0);

      const promoted = yield* drafts.markExecuted({
        environmentId: envA,
        draftKey: newDraft.draftKey,
        maxUpdatedAtMs: newDraft.updatedAtMs,
        promotedTo: { environmentId: envA, threadId: threadA },
      });
      expect(promoted).toHaveLength(1);
      expect(promoted[0]?.deletedReason).toBe("executed");
      expect(promoted[0]?.promotedTo).toEqual({ environmentId: envA, threadId: threadA });
      expect(promoted[0]?.payload).toBeNull();

      // Offline client replaying older active record cannot resurrect it.
      const replay = yield* drafts.sync({ records: [newDraft] });
      expect(replay.appliedKeys).toEqual([]);
      expect(replay.records[0]?.deletedReason).toBe("executed");

      const turnExecuted = yield* drafts.markExecuted({
        environmentId: envA,
        draftKey: existingDraft.draftKey,
        maxUpdatedAtMs: existingDraft.updatedAtMs,
      });
      expect(turnExecuted).toHaveLength(1);
      expect(turnExecuted[0]?.deletedReason).toBe("executed");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("tracks active draft attachments and protects them from stale pending sweep", () =>
    Effect.gen(function* () {
      const drafts = yield* ComposerDrafts.ComposerDraftsService;
      const draft = makeNewDraft();
      yield* drafts.sync({ records: [draft] });

      const protectedIds = yield* drafts.referencedAttachmentIds;
      expect(protectedIds.has("pending-11111111-2222-3333-4444-555555555555")).toBe(true);

      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-draft-sweep-"));
      try {
        const keepPath = NodePath.join(dir, "pending-11111111-2222-3333-4444-555555555555.png");
        const expirePath = NodePath.join(dir, "pending-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.png");
        NodeFS.writeFileSync(keepPath, "keep");
        NodeFS.writeFileSync(expirePath, "expire");
        const nowMs = yield* Clock.currentTimeMillis;
        const oldSeconds = Math.floor((nowMs - 48 * 60 * 60 * 1000) / 1000);
        NodeFS.utimesSync(keepPath, oldSeconds, oldSeconds);
        NodeFS.utimesSync(expirePath, oldSeconds, oldSeconds);

        const swept = sweepStalePendingAttachments({
          attachmentsDir: dir,
          nowMs,
          protectedAttachmentIds: protectedIds,
        });
        expect(swept.deleted).toBe(1);
        expect(NodeFS.existsSync(keepPath)).toBe(true);
        expect(NodeFS.existsSync(expirePath)).toBe(false);

        yield* drafts.markExecuted({
          environmentId: envA,
          draftKey: draft.draftKey,
          maxUpdatedAtMs: draft.updatedAtMs,
        });
        const afterTombstone = yield* drafts.referencedAttachmentIds;
        expect(afterTombstone.size).toBe(0);
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects foreign-environment records when expectedEnvironmentId is enforced", () =>
    Effect.gen(function* () {
      const drafts = yield* ComposerDrafts.ComposerDraftsService;
      const envB = EnvironmentId.make("env-b");
      const draftA = makeNewDraft();
      yield* drafts.sync({ records: [draftA] }, envA);

      const failure = yield* drafts.sync({ records: [draftA] }, envB).pipe(Effect.flip);
      expect(failure.operation).toBe("sync");
      expect(yield* drafts.listForEnvironment(envA)).toHaveLength(1);
      expect(yield* drafts.listForEnvironment(envB)).toHaveLength(0);
    }).pipe(Effect.provide(layerTest)),
  );
});
