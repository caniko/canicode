import {
  EnvironmentId,
  ProjectId,
  type SyncedComposerDraftRecord,
  ThreadId,
  existingThreadDraftKey,
  newThreadDraftKey,
} from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  DraftId,
  clearComposerDraftsEnvironment,
  useComposerDraftStore,
} from "./composerDraftStore";
import { applyRemoteComposerDraftRecordsToWebStore } from "./composerDraftSync";

const envLaptop = EnvironmentId.make("env-laptop");
const envAtlas = EnvironmentId.make("env-atlas");
const projectA = ProjectId.make("proj-a");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

beforeEach(() => {
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    promotedDraftRedirects: {},
  });
});

describe("applyRemoteComposerDraftRecordsToWebStore", () => {
  it("hydrates remote new-thread and existing-thread drafts with remote image attachments", () => {
    const newRecord: SyncedComposerDraftRecord = {
      draftKey: newThreadDraftKey("draft-remote-1"),
      kind: "new",
      environmentId: envLaptop,
      threadId: threadA,
      updatedAtMs: 1_000,
      originClientId: "client-laptop",
      deletedAtMs: null,
      deletedReason: null,
      payload: {
        kind: "new",
        newTarget: {
          draftId: "draft-remote-1",
          threadId: threadA,
          environmentId: envLaptop,
          projectId: projectA,
          logicalProjectKey: "repo:canicode",
          createdAt: "2026-12-19T00:00:00.000Z",
          envMode: "worktree",
          branch: "main",
          worktreePath: null,
          startFromOrigin: true,
        },
        prompt: "Build cross-env draft sync",
        attachments: [
          {
            id: "img-1",
            type: "image",
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 512,
            attachmentId: "pending-11111111-2222-3333-4444-555555555555",
            environmentId: envLaptop,
          },
        ],
      },
    };
    const existingRecord: SyncedComposerDraftRecord = {
      draftKey: existingThreadDraftKey(envAtlas, threadB),
      kind: "thread",
      environmentId: envAtlas,
      threadId: threadB,
      updatedAtMs: 1_500,
      originClientId: "client-laptop",
      deletedAtMs: null,
      deletedReason: null,
      payload: {
        kind: "thread",
        threadTarget: { environmentId: envAtlas, threadId: threadB },
        prompt: "Continue on desktop",
        attachments: [],
      },
    };

    applyRemoteComposerDraftRecordsToWebStore([newRecord, existingRecord]);

    const state = useComposerDraftStore.getState();
    const draftId = DraftId.make("draft-remote-1");
    expect(state.draftThreadsByThreadKey[draftId]).toMatchObject({
      environmentId: envLaptop,
      projectId: projectA,
      logicalProjectKey: "repo:canicode",
      envMode: "worktree",
      branch: "main",
      startFromOrigin: true,
    });
    expect(state.draftsByThreadKey[draftId]?.prompt).toBe("Build cross-env draft sync");
    expect(state.draftsByThreadKey[draftId]?.images).toEqual([
      expect.objectContaining({
        id: "img-1",
        file: null,
        uploadedAttachmentId: "pending-11111111-2222-3333-4444-555555555555",
        uploadEnvironmentId: envLaptop,
      }),
    ]);

    const existingKey = scopedThreadKey(scopeThreadRef(envAtlas, threadB));
    expect(state.draftsByThreadKey[existingKey]?.prompt).toBe("Continue on desktop");
  });

  it("removes drafts and records promoted redirects on executed tombstones", () => {
    const draftId = DraftId.make("draft-remote-2");
    applyRemoteComposerDraftRecordsToWebStore([
      {
        draftKey: newThreadDraftKey(draftId),
        kind: "new",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 1_000,
        originClientId: "client-laptop",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "new",
          newTarget: {
            draftId,
            threadId: threadA,
            environmentId: envLaptop,
            projectId: projectA,
            createdAt: "2026-12-19T00:00:00.000Z",
            envMode: "local",
            branch: null,
            worktreePath: null,
            startFromOrigin: false,
          },
          prompt: "Draft to execute",
          attachments: [],
        },
      },
    ]);

    applyRemoteComposerDraftRecordsToWebStore([
      {
        draftKey: newThreadDraftKey(draftId),
        kind: "new",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 2_000,
        originClientId: "client-desktop",
        deletedAtMs: 2_000,
        deletedReason: "executed",
        promotedTo: { environmentId: envAtlas, threadId: threadA },
        payload: null,
      },
    ]);

    const state = useComposerDraftStore.getState();
    expect(state.draftThreadsByThreadKey[draftId]).toBeUndefined();
    expect(state.draftsByThreadKey[draftId]).toBeUndefined();
    expect(state.promotedDraftRedirects[draftId]).toEqual({
      environmentId: envAtlas,
      threadId: threadA,
    });
  });

  it("clears local environment drafts cleanly when unpairing an environment", () => {
    const existingKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    useComposerDraftStore.getState().setPrompt(scopeThreadRef(envLaptop, threadA), "Local only");
    clearComposerDraftsEnvironment(envLaptop);
    expect(useComposerDraftStore.getState().draftsByThreadKey[existingKey]).toBeUndefined();
  });
});
