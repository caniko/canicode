import { EnvironmentId, MessageId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../platform/native.ts", () => ({ randomUUID: () => "uuid" }));
vi.mock("./composerAttachments.ts", () => ({
  clearDraftAttachments: vi.fn(),
  moveDraftAttachments: vi.fn(),
  readDraftAttachments: () => [],
}));
vi.mock("./composerDrafts.ts", async () => {
  const actual = await vi.importActual<typeof import("./composerDrafts.ts")>("./composerDrafts.ts");
  return {
    ...actual,
    clearComposerDraft: vi.fn(),
    readComposerDraft: () => ({ text: "", records: [] }),
    restoreComposerDraft: vi.fn(),
  };
});
vi.mock("./threads.ts", () => ({
  environmentThreadDetails: {
    threadAtom: () => Atom.make(null),
    quietThreadAtom: () => Atom.make(null),
    statusAtom: () => Atom.make("idle"),
    queueWorkflowAtom: () => Atom.make(null),
    queuedCountAtom: () => Atom.make(0),
  },
  threadEnvironment: {
    snapshotAtom: () => Atom.make(null),
  },
}));
import { queuedEditDraftKey } from "./composerDrafts.ts";
import { activeComposerDraftKey, beginQueuedRunEdit, endQueuedRunEdit } from "./threadRun.ts";

describe("mobile-nitro activeComposerDraftKey", () => {
  it("routes external composer insertions to the queued-edit draft while editing a queued run", () => {
    const ref = {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
    };
    const normalKey = `${ref.environmentId}:${ref.threadId}`;
    expect(activeComposerDraftKey(ref)).toBe(normalKey);

    beginQueuedRunEdit(ref, {
      runId: RunId.make("run-1"),
      messageId: MessageId.make("msg-1"),
      originalText: "Queued prompt",
      existingAttachments: [],
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      followsThreadSelection: true,
    });

    expect(activeComposerDraftKey(ref)).toBe(queuedEditDraftKey(ref));

    endQueuedRunEdit(ref);
    expect(activeComposerDraftKey(ref)).toBe(normalKey);
  });
});
