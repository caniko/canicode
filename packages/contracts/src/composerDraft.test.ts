import * as Schema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";

import { EnvironmentId, ProjectId, ThreadId } from "./baseSchemas.ts";
import {
  SyncedComposerDraftRecord,
  compareComposerDraftRecords,
  existingThreadDraftKey,
  mergeComposerDraftRecord,
  newThreadDraftKey,
} from "./composerDraft.ts";

const envA = EnvironmentId.make("env-a");
const projectA = ProjectId.make("proj-a");
const threadA = ThreadId.make("thread-a");

const decodeRecord = Schema.decodeUnknownSync(SyncedComposerDraftRecord);

function makeActiveNewDraft(
  overrides: Partial<SyncedComposerDraftRecord> = {},
): SyncedComposerDraftRecord {
  const draftId = "draft-1";
  return {
    draftKey: newThreadDraftKey(draftId),
    kind: "new",
    environmentId: envA,
    threadId: threadA,
    updatedAtMs: 1_000,
    originClientId: "client-a",
    deletedAtMs: null,
    deletedReason: null,
    payload: {
      kind: "new",
      newTarget: {
        draftId,
        threadId: threadA,
        environmentId: envA,
        projectId: projectA,
        createdAt: "2026-12-19T00:00:00.000Z",
        envMode: "local",
        branch: "main",
        worktreePath: null,
        startFromOrigin: false,
      },
      prompt: "Refactor auth",
      attachments: [],
    },
    ...overrides,
  };
}

function makeTombstone(
  overrides: Partial<SyncedComposerDraftRecord> = {},
): SyncedComposerDraftRecord {
  return {
    draftKey: newThreadDraftKey("draft-1"),
    kind: "new",
    environmentId: envA,
    threadId: threadA,
    updatedAtMs: 1_000,
    originClientId: "client-a",
    deletedAtMs: 1_000,
    deletedReason: "executed",
    promotedTo: { environmentId: envA, threadId: threadA },
    payload: null,
    ...overrides,
  };
}

describe("SyncedComposerDraftRecord", () => {
  it("validates active and tombstone invariants", () => {
    const active = decodeRecord(makeActiveNewDraft());
    expect(active.kind).toBe("new");

    const threadDraft = decodeRecord({
      draftKey: existingThreadDraftKey(envA, threadA),
      kind: "thread",
      environmentId: envA,
      threadId: threadA,
      updatedAtMs: 2_000,
      originClientId: "client-b",
      deletedAtMs: null,
      deletedReason: null,
      payload: {
        kind: "thread",
        threadTarget: { environmentId: envA, threadId: threadA },
        prompt: "Follow-up prompt",
        attachments: [],
      },
    });
    expect(threadDraft.kind).toBe("thread");

    const tombstone = decodeRecord(makeTombstone());
    expect(tombstone.deletedReason).toBe("executed");

    expect(() =>
      decodeRecord({
        ...makeActiveNewDraft(),
        payload: null,
      }),
    ).toThrow();

    expect(() =>
      decodeRecord({
        ...makeTombstone(),
        payload: makeActiveNewDraft().payload,
      }),
    ).toThrow();
  });

  it("merges deterministically with tombstones beating active on equal timestamp", () => {
    const older = makeActiveNewDraft({ updatedAtMs: 1_000, originClientId: "client-z" });
    const newer = makeActiveNewDraft({ updatedAtMs: 2_000, originClientId: "client-a" });
    expect(mergeComposerDraftRecord(older, newer)).toEqual({ winner: newer, changed: true });
    expect(mergeComposerDraftRecord(newer, older)).toEqual({ winner: newer, changed: false });
    expect(mergeComposerDraftRecord(newer, newer)).toEqual({ winner: newer, changed: false });

    const activeTie = makeActiveNewDraft({ updatedAtMs: 2_000, originClientId: "client-z" });
    const tombstoneTie = makeTombstone({
      updatedAtMs: 2_000,
      deletedAtMs: 2_000,
      originClientId: "client-a",
    });
    expect(mergeComposerDraftRecord(activeTie, tombstoneTie)).toEqual({
      winner: tombstoneTie,
      changed: true,
    });
    expect(mergeComposerDraftRecord(tombstoneTie, activeTie)).toEqual({
      winner: tombstoneTie,
      changed: false,
    });

    const tieA = makeActiveNewDraft({ updatedAtMs: 3_000, originClientId: "client-a" });
    const tieB = makeActiveNewDraft({ updatedAtMs: 3_000, originClientId: "client-b" });
    expect(compareComposerDraftRecords(tieB, tieA)).toBe(1);
    expect(compareComposerDraftRecords(tieA, tieB)).toBe(-1);
    expect(mergeComposerDraftRecord(tieA, tieB).winner).toEqual(tieB);
    expect(mergeComposerDraftRecord(tieB, tieA).winner).toEqual(tieB);
  });

  it("breaks equal-revision ties antisymmetrically so upgraded legacy drafts converge", () => {
    const base = makeActiveNewDraft({ updatedAtMs: 0, originClientId: "legacy" });
    const legacyA: SyncedComposerDraftRecord = {
      ...base,
      payload: { ...base.payload!, prompt: "Alpha legacy draft" },
    };
    const legacyB: SyncedComposerDraftRecord = {
      ...base,
      payload: { ...base.payload!, prompt: "Beta legacy draft" },
    };

    const ab = compareComposerDraftRecords(legacyA, legacyB);
    const ba = compareComposerDraftRecords(legacyB, legacyA);
    expect(ab).not.toBe(0);
    expect(ab).toBe(-ba);

    const mergedAB = mergeComposerDraftRecord(legacyA, legacyB);
    const mergedBA = mergeComposerDraftRecord(legacyB, legacyA);
    expect(mergedAB.winner).toEqual(mergedBA.winner);
    expect(mergedAB.changed).not.toBe(mergedBA.changed);
    expect(mergeComposerDraftRecord(mergedAB.winner, legacyA).changed).toBe(false);
    expect(mergeComposerDraftRecord(mergedAB.winner, legacyB).changed).toBe(false);
  });
});
