import {
  ComposerContextId,
  EnvironmentId,
  ProjectId,
  type SyncedComposerDraftRecord,
  ThreadId,
  existingThreadDraftKey,
  newThreadDraftKey,
} from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  DraftId,
  clearComposerDraftsEnvironment,
  finalizePromotedDraftThreadByRef,
  markPromotedDraftThreadByRef,
  useComposerDraftStore,
} from "./composerDraftStore";
import {
  disarmFreshSession,
  freshSessionArmsAtom,
  readFreshSessionArm,
} from "./components/chat/freshSessionArms";
import {
  applyRemoteComposerDraftRecordsToWebStore,
  prepareDeferredComposerDraftExecution,
  restorePersistedWebFreshSessionArms,
  snapshotWebStoreDrafts,
  startComposerDraftSync,
} from "./composerDraftSync";
import { readAttachmentUpload, useAttachmentUploadStore } from "./lib/attachmentUploadQueue";
import { buildMessageContext } from "./lib/composerContextRecords";
import { appAtomRegistry } from "./rpc/atomRegistry";
import * as entities from "./state/entities";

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
  useAttachmentUploadStore.setState({ uploadsByImageId: {} });
  appAtomRegistry.set(freshSessionArmsAtom, {});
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

  it("invalidates cached uploads and drops stale local previews when a remote image revision changes", () => {
    const existingKey = scopedThreadKey(scopeThreadRef(envAtlas, threadB));
    const originalFile = new File(["old"], "shot.png", { type: "image/png" });
    useComposerDraftStore.setState({
      draftsByThreadKey: {
        [existingKey]: {
          prompt: "Inspect screenshot",
          images: [
            {
              type: "image",
              id: "img-edited",
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: 3,
              previewUrl: "blob:stale-preview",
              file: originalFile,
              uploadedAttachmentId: "att-v1",
              uploadEnvironmentId: envAtlas,
            },
          ],
          files: [],
          nonPersistedImageIds: [],
          persistedAttachments: [
            {
              id: "img-edited",
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: 3,
              dataUrl: "data:image/png;base64,old",
            },
          ],
          terminalContexts: [],
          previewAnnotations: [],
          reviewComments: [],
          threadContexts: [],
          environmentContexts: [],
          replyTo: null,
          modelSelectionByProvider: {},
          activeProvider: null,
          runtimeMode: null,
          interactionMode: null,
        },
      },
    });
    useAttachmentUploadStore.setState({
      uploadsByImageId: {
        "img-edited": {
          status: "ready",
          environmentId: envAtlas,
          attachmentId: "att-v1",
        },
      },
    });

    applyRemoteComposerDraftRecordsToWebStore([
      {
        draftKey: existingThreadDraftKey(envAtlas, threadB),
        kind: "thread",
        environmentId: envAtlas,
        threadId: threadB,
        updatedAtMs: 3_000,
        originClientId: "client-other",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "thread",
          threadTarget: { environmentId: envAtlas, threadId: threadB },
          prompt: "Inspect edited screenshot",
          attachments: [
            {
              id: "img-edited",
              type: "image",
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: 128,
              attachmentId: "att-v2",
              environmentId: envAtlas,
            },
          ],
        },
      },
    ]);

    const draft = useComposerDraftStore.getState().draftsByThreadKey[existingKey];
    expect(draft?.images).toEqual([
      expect.objectContaining({
        id: "img-edited",
        previewUrl: "",
        file: null,
        uploadedAttachmentId: "att-v2",
        uploadEnvironmentId: envAtlas,
      }),
    ]);
    expect(draft?.persistedAttachments).toEqual([]);
    expect(readAttachmentUpload("img-edited")).toBeUndefined();
  });

  it("hydrates and disarms freshContext across remote thread draft updates and tombstones", () => {
    const existingKey = scopedThreadKey(scopeThreadRef(envAtlas, threadB));

    applyRemoteComposerDraftRecordsToWebStore([
      {
        draftKey: existingThreadDraftKey(envAtlas, threadB),
        kind: "thread",
        environmentId: envAtlas,
        threadId: threadB,
        updatedAtMs: 1_000,
        originClientId: "client-mobile",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "thread",
          threadTarget: { environmentId: envAtlas, threadId: threadB },
          prompt: "Start fresh after /clear",
          attachments: [],
          freshContext: true,
        },
      },
    ]);

    const initialArm = readFreshSessionArm(existingKey);
    expect(initialArm).toBeDefined();

    // Subsequent remote edit that still has freshContext: true preserves the existing arm.
    applyRemoteComposerDraftRecordsToWebStore([
      {
        draftKey: existingThreadDraftKey(envAtlas, threadB),
        kind: "thread",
        environmentId: envAtlas,
        threadId: threadB,
        updatedAtMs: 1_500,
        originClientId: "client-mobile",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "thread",
          threadTarget: { environmentId: envAtlas, threadId: threadB },
          prompt: "Start fresh after /clear (edited)",
          attachments: [],
          freshContext: true,
        },
      },
    ]);
    expect(readFreshSessionArm(existingKey)).toBe(initialArm);

    // Remote edit clearing freshContext disarms it.
    applyRemoteComposerDraftRecordsToWebStore([
      {
        draftKey: existingThreadDraftKey(envAtlas, threadB),
        kind: "thread",
        environmentId: envAtlas,
        threadId: threadB,
        updatedAtMs: 2_000,
        originClientId: "client-mobile",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "thread",
          threadTarget: { environmentId: envAtlas, threadId: threadB },
          prompt: "Continue existing session",
          attachments: [],
        },
      },
    ]);
    expect(readFreshSessionArm(existingKey)).toBeUndefined();

    // Re-arm remotely then clear on tombstone.
    applyRemoteComposerDraftRecordsToWebStore([
      {
        draftKey: existingThreadDraftKey(envAtlas, threadB),
        kind: "thread",
        environmentId: envAtlas,
        threadId: threadB,
        updatedAtMs: 2_500,
        originClientId: "client-mobile",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "thread",
          threadTarget: { environmentId: envAtlas, threadId: threadB },
          prompt: "Arm again",
          attachments: [],
          freshContext: true,
        },
      },
    ]);
    expect(readFreshSessionArm(existingKey)).toBeDefined();

    applyRemoteComposerDraftRecordsToWebStore([
      {
        draftKey: existingThreadDraftKey(envAtlas, threadB),
        kind: "thread",
        environmentId: envAtlas,
        threadId: threadB,
        updatedAtMs: 3_000,
        originClientId: "client-mobile",
        deletedAtMs: 3_000,
        deletedReason: "executed",
        payload: null,
      },
    ]);
    expect(readFreshSessionArm(existingKey)).toBeUndefined();
    disarmFreshSession(existingKey);
  });

  it("preserves mobile pullRequestReference on web hydration and clears it on manual branch switch", () => {
    const draftId = DraftId.make("draft-pr-mobile");
    applyRemoteComposerDraftRecordsToWebStore([
      {
        draftKey: newThreadDraftKey(draftId),
        kind: "new",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 1_000,
        originClientId: "mobile:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "new",
          newTarget: {
            draftId,
            threadId: threadA,
            environmentId: envLaptop,
            projectId: projectA,
            createdAt: "2026-12-20T00:00:00.000Z",
            envMode: "worktree",
            branch: null,
            worktreePath: null,
            startFromOrigin: false,
            workspaceExplicit: true,
            pullRequestReference: "https://github.com/caniko/canicode/pull/89",
          },
          prompt: "Review fork PR",
          attachments: [],
        },
      },
    ]);

    expect(useComposerDraftStore.getState().draftThreadsByThreadKey[draftId]).toMatchObject({
      envMode: "worktree",
      branch: null,
      worktreePath: null,
      pullRequestReference: "https://github.com/caniko/canicode/pull/89",
    });

    useComposerDraftStore.getState().setDraftThreadContext(draftId, { branch: "main" });
    expect(
      useComposerDraftStore.getState().draftThreadsByThreadKey[draftId]?.pullRequestReference,
    ).toBeUndefined();
  });

  it("persists freshContext on the web draft and restores freshSessionArmsAtom on reload", () => {
    const existingKey = scopedThreadKey(scopeThreadRef(envAtlas, threadB));
    applyRemoteComposerDraftRecordsToWebStore([
      {
        draftKey: existingThreadDraftKey(envAtlas, threadB),
        kind: "thread",
        environmentId: envAtlas,
        threadId: threadB,
        updatedAtMs: 4_000,
        originClientId: "mobile:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "thread",
          threadTarget: { environmentId: envAtlas, threadId: threadB },
          prompt: "Start fresh after reload",
          attachments: [],
          freshContext: true,
        },
      },
    ]);

    expect(useComposerDraftStore.getState().draftsByThreadKey[existingKey]?.freshContext).toBe(
      true,
    );
    expect(readFreshSessionArm(existingKey)).toBeDefined();

    // Simulate browser reload where freshSessionArmsAtom resets while persisted drafts remain.
    appAtomRegistry.set(freshSessionArmsAtom, {});
    expect(readFreshSessionArm(existingKey)).toBeUndefined();

    restorePersistedWebFreshSessionArms();
    expect(readFreshSessionArm(existingKey)).toBeDefined();
  });

  it("rebinds unprefixed mobile terminal and review-comment context IDs on web hydration", () => {
    const existingKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    const terminalUuid = ComposerContextId.make("11111111-2222-3333-4444-555555555555");
    const reviewUuid = ComposerContextId.make("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    applyRemoteComposerDraftRecordsToWebStore([
      {
        draftKey: existingThreadDraftKey(envLaptop, threadA),
        kind: "thread",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 5_000,
        originClientId: "mobile:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "thread",
          threadTarget: { environmentId: envLaptop, threadId: threadA },
          prompt: `Inspect [Terminal L1](t3-context://v1/terminal/${terminalUuid}) and [a.ts L4](t3-context://v1/review-comment/${reviewUuid})`,
          attachments: [],
          context: {
            version: 1,
            records: [
              {
                version: 1,
                kind: "terminal",
                contextId: terminalUuid,
                label: "Terminal L1",
                terminalId: "term-1",
                terminalLabel: "Terminal",
                lineStart: 1,
                lineEnd: 2,
                text: "error: boom",
              },
              {
                version: 1,
                kind: "review-comment",
                contextId: reviewUuid,
                label: "a.ts L4",
                sectionId: "file:a.ts",
                sectionTitle: "File comment",
                filePath: "src/a.ts",
                startIndex: 4,
                endIndex: 4,
                rangeLabel: "L4",
                text: "Check edge case",
                diff: "+const x = 1;",
              },
            ],
          },
        },
      },
    ]);

    const hydrated = useComposerDraftStore.getState().draftsByThreadKey[existingKey]!;
    const rebuilt = buildMessageContext({
      terminalContexts: hydrated.terminalContexts,
      reviewComments: hydrated.reviewComments,
      previewAnnotations: hydrated.previewAnnotations,
      threadContexts: hydrated.threadContexts,
      environmentContexts: hydrated.environmentContexts,
      replyTo: hydrated.replyTo,
    });
    const rebuiltIds = rebuilt?.records.map((r) => r.contextId) ?? [];
    expect(rebuiltIds).toEqual([`terminal_${terminalUuid}`, `review-comment_${reviewUuid}`]);
    expect(hydrated.prompt).toContain(`t3-context://v1/terminal/terminal_${terminalUuid}`);
    expect(hydrated.prompt).toContain(
      `t3-context://v1/review-comment/review-comment_${reviewUuid}`,
    );
  });

  it("clears losing local model and mode overrides when a winning remote snapshot omits them", () => {
    const existingKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    applyRemoteComposerDraftRecordsToWebStore([
      {
        draftKey: existingThreadDraftKey(envLaptop, threadA),
        kind: "thread",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 1_000,
        originClientId: "mobile:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "thread",
          threadTarget: { environmentId: envLaptop, threadId: threadA },
          prompt: "With overrides",
          attachments: [],
          modelSelection: { instanceId: "claudeAgent" as never, model: "claude-opus-4-6" },
          modelSelectionExplicit: true,
          runtimeMode: "approval-required",
          interactionMode: "plan",
        },
      },
    ]);

    applyRemoteComposerDraftRecordsToWebStore([
      {
        draftKey: existingThreadDraftKey(envLaptop, threadA),
        kind: "thread",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 2_000,
        originClientId: "mobile:2",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "thread",
          threadTarget: { environmentId: envLaptop, threadId: threadA },
          prompt: "Without overrides",
          attachments: [],
        },
      },
    ]);

    const hydrated = useComposerDraftStore.getState().draftsByThreadKey[existingKey]!;
    expect(hydrated.prompt).toBe("Without overrides");
    expect(hydrated.activeProvider).toBeNull();
    expect(hydrated.modelSelectionByProvider).toEqual({});
    expect(hydrated.runtimeMode).toBeNull();
    expect(hydrated.interactionMode).toBeNull();
  });

  it("removes stale logical-project mappings when a remote new draft moves projects", () => {
    const draftId = DraftId.make("draft-move-project");
    const projectB = ProjectId.make("proj-b");
    applyRemoteComposerDraftRecordsToWebStore([
      {
        draftKey: newThreadDraftKey(draftId),
        kind: "new",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 1_000,
        originClientId: "mobile:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "new",
          newTarget: {
            draftId,
            threadId: threadA,
            environmentId: envLaptop,
            projectId: projectA,
            logicalProjectKey: `${envLaptop}:${projectA}`,
            createdAt: "2026-12-20T00:00:00.000Z",
            envMode: "local",
            branch: null,
            worktreePath: null,
            startFromOrigin: false,
          },
          prompt: "Draft for project A",
          attachments: [],
        },
      },
    ]);

    expect(
      useComposerDraftStore.getState().logicalProjectDraftThreadKeyByLogicalProjectKey[
        `${envLaptop}:${projectA}`
      ],
    ).toBe(draftId);

    applyRemoteComposerDraftRecordsToWebStore([
      {
        draftKey: newThreadDraftKey(draftId),
        kind: "new",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 2_000,
        originClientId: "mobile:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "new",
          newTarget: {
            draftId,
            threadId: threadA,
            environmentId: envLaptop,
            projectId: projectB,
            logicalProjectKey: `${envLaptop}:${projectB}`,
            createdAt: "2026-12-20T00:00:00.000Z",
            envMode: "local",
            branch: null,
            worktreePath: null,
            startFromOrigin: false,
          },
          prompt: "Moved to project B",
          attachments: [],
        },
      },
    ]);

    const mappings =
      useComposerDraftStore.getState().logicalProjectDraftThreadKeyByLogicalProjectKey;
    expect(mappings[`${envLaptop}:${projectA}`]).toBeUndefined();
    expect(mappings[`${envLaptop}:${projectB}`]).toBe(draftId);
  });

  it("serializes effective session interactionMode and runtimeMode for new web drafts", () => {
    const planDraftId = DraftId.make("draft-plan-session");
    const defaultDraftId = DraftId.make("draft-default-session");
    const store = useComposerDraftStore.getState();
    store.setLogicalProjectDraftThreadId(
      `${envLaptop}:${projectA}`,
      { environmentId: envLaptop, projectId: projectA },
      planDraftId,
      {
        interactionMode: "plan",
        runtimeMode: "approval-required",
      },
    );
    store.setPrompt(planDraftId, "Plan the rollout");

    store.setLogicalProjectDraftThreadId(
      `${envLaptop}:${projectA}`,
      { environmentId: envLaptop, projectId: projectA },
      defaultDraftId,
      {
        interactionMode: "default",
        runtimeMode: "full-access",
      },
    );
    store.setPrompt(defaultDraftId, "Regular prompt");

    const snapshot = snapshotWebStoreDrafts();
    expect(snapshot.get(planDraftId)?.payload).toMatchObject({
      prompt: "Plan the rollout",
      interactionMode: "plan",
      runtimeMode: "approval-required",
    });
    expect(snapshot.get(defaultDraftId)?.payload.interactionMode).toBeUndefined();
    expect(snapshot.get(defaultDraftId)?.payload.runtimeMode).toBeUndefined();
  });

  it("includes uploaded image and file context records in synchronized web drafts", () => {
    const threadKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    const imageId = "img-ctx-1";
    const fileId = "file-ctx-1";
    const pendingFileId = "file-pending-1";
    useComposerDraftStore.setState((state) => ({
      ...state,
      draftsByThreadKey: {
        ...state.draftsByThreadKey,
        [threadKey]: {
          prompt: `Compare [shot.png](t3-context://v1/image/image_${imageId}) with [notes.txt](t3-context://v1/file/file_${fileId})`,
          images: [
            {
              type: "image",
              id: imageId,
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: 256,
              previewUrl: "",
              file: null,
              uploadedAttachmentId: "att-img-ctx-1",
              uploadEnvironmentId: envLaptop,
            },
          ],
          files: [
            {
              type: "file",
              id: fileId,
              name: "notes.txt",
              mimeType: "text/plain",
              sizeBytes: 128,
              file: null,
              uploadedAttachmentId: "att-file-ctx-1",
              uploadEnvironmentId: envLaptop,
            },
            {
              type: "file",
              id: pendingFileId,
              name: "local-only.txt",
              mimeType: "text/plain",
              sizeBytes: 64,
              file: new File(["local"], "local-only.txt", { type: "text/plain" }),
            },
          ],
          nonPersistedImageIds: [],
          persistedAttachments: [],
          terminalContexts: [],
          reviewComments: [],
          previewAnnotations: [],
          threadContexts: [],
          environmentContexts: [],
          replyTo: null,
          activeProvider: null,
          modelSelectionByProvider: {},
          modelSelectionExplicit: false,
          runtimeMode: null,
          interactionMode: null,
        },
      },
    }));

    const serialized = snapshotWebStoreDrafts().get(threadKey);
    expect(serialized?.payload.context?.records).toEqual([
      expect.objectContaining({
        kind: "image",
        contextId: `image_${imageId}`,
        attachmentId: "att-img-ctx-1",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 256,
      }),
      expect.objectContaining({
        kind: "file",
        contextId: `file_${fileId}`,
        attachmentId: "att-file-ctx-1",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 128,
      }),
    ]);
  });

  it("serializes inherited plan interactionMode for existing web thread drafts", () => {
    const planRef = scopeThreadRef(envLaptop, threadA);
    const planKey = scopedThreadKey(planRef);
    const defaultRef = scopeThreadRef(envLaptop, threadB);
    const defaultKey = scopedThreadKey(defaultRef);
    const readThreadShellSpy = vi.spyOn(entities, "readThreadShell").mockImplementation((ref) => {
      if (ref.environmentId === envLaptop && ref.threadId === threadA) {
        return { interactionMode: "plan" } as EnvironmentThreadShell;
      }
      if (ref.environmentId === envLaptop && ref.threadId === threadB) {
        return { interactionMode: "default" } as EnvironmentThreadShell;
      }
      return null;
    });
    try {
      const store = useComposerDraftStore.getState();
      store.setPrompt(planRef, "Draft in existing plan thread");
      store.setPrompt(defaultRef, "Draft in existing default thread");

      const snapshot = snapshotWebStoreDrafts();
      expect(snapshot.get(planKey)?.payload.interactionMode).toBe("plan");
      expect(snapshot.get(defaultKey)?.payload.interactionMode).toBeUndefined();

      // An explicit composer toggle to build mode overrides the thread's plan mode.
      store.setInteractionMode(planRef, "default");
      expect(snapshotWebStoreDrafts().get(planKey)?.payload.interactionMode).toBe("default");
    } finally {
      readThreadShellSpy.mockRestore();
    }
  });

  it("preserves element context records as preview annotations and rewrites references on web hydration", () => {
    const threadRef = scopeThreadRef(envLaptop, threadA);
    const threadKey = scopedThreadKey(threadRef);
    const elementContextId = ComposerContextId.make("element_el-42");
    const elementRef = formatComposerContextReference({
      kind: "element",
      contextId: elementContextId,
      label: "<button>",
    });
    const record: SyncedComposerDraftRecord = {
      draftKey: existingThreadDraftKey(envLaptop, threadA),
      kind: "thread",
      environmentId: envLaptop,
      threadId: threadA,
      updatedAtMs: 5_000,
      originClientId: "mobile:1",
      deletedAtMs: null,
      deletedReason: null,
      payload: {
        kind: "thread",
        threadTarget: { environmentId: envLaptop, threadId: threadA },
        prompt: `Inspect ${elementRef}`,
        attachments: [],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              label: "<button>",
              kind: "element",
              contextId: elementContextId,
              pageUrl: "http://localhost:3000",
              pageTitle: "Home",
              tagName: "button",
              selector: "button.cta",
              htmlPreview: "<button class='cta'>Save</button>",
              componentName: "SaveButton",
              source: null,
              styles: "color: red;",
            },
          ],
        },
      },
    };

    applyRemoteComposerDraftRecordsToWebStore([record]);

    const draft = useComposerDraftStore.getState().draftsByThreadKey[threadKey];
    expect(draft?.previewAnnotations).toHaveLength(1);
    expect(draft?.previewAnnotations[0]).toMatchObject({
      id: "el-42",
      pageUrl: "http://localhost:3000",
      elements: [
        expect.objectContaining({
          element: expect.objectContaining({
            tagName: "button",
            selector: "button.cta",
            componentName: "SaveButton",
          }),
        }),
      ],
    });
    expect(draft?.prompt).toContain("t3-context://v1/preview-annotation/preview-annotation_el-42");

    const serialized = snapshotWebStoreDrafts().get(threadKey);
    expect(serialized?.payload.context?.records).toEqual([
      expect.objectContaining({
        kind: "preview-annotation",
        pageUrl: "http://localhost:3000",
      }),
    ]);
  });

  it("revokes local blob preview URLs when a remote tombstone discards browser images", () => {
    const threadRef = scopeThreadRef(envLaptop, threadA);
    const threadKey = scopedThreadKey(threadRef);
    const blobUrl = "blob:https://app.t3.codes/remote-tombstone-preview";
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    try {
      useComposerDraftStore.getState().addImages(threadRef, [
        {
          type: "image",
          id: "img-local-blob",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 128,
          previewUrl: blobUrl,
          file: new File(["png"], "shot.png", { type: "image/png" }),
          uploadedAttachmentId: "att-1",
          uploadEnvironmentId: envLaptop,
        },
      ]);

      applyRemoteComposerDraftRecordsToWebStore([
        {
          draftKey: existingThreadDraftKey(envLaptop, threadA),
          kind: "thread",
          environmentId: envLaptop,
          threadId: threadA,
          updatedAtMs: 9_000,
          originClientId: "mobile:1",
          deletedAtMs: 9_000,
          deletedReason: "executed",
          payload: null,
        },
      ]);

      expect(useComposerDraftStore.getState().draftsByThreadKey[threadKey]).toBeUndefined();
      expect(revokeSpy).toHaveBeenCalledWith(blobUrl);
    } finally {
      revokeSpy.mockRestore();
    }
  });

  it("defers publishing new-draft promotion tombstones until launch commits", () => {
    const draftId = DraftId.make("draft-deferred-promo");
    const promotedRef = scopeThreadRef(envLaptop, threadA);
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    });
    const stop = startComposerDraftSync();
    try {
      useComposerDraftStore.setState({
        draftThreadsByThreadKey: {
          [draftId]: {
            threadId: threadA,
            environmentId: envLaptop,
            projectId: projectA,
            logicalProjectKey: `${envLaptop}:${projectA}`,
            createdAt: "2026-12-20T00:00:00.000Z",
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            envMode: "local",
            startFromOrigin: false,
            promotedTo: null,
          },
        },
      });
      useComposerDraftStore.getState().setPrompt(draftId, "Launch with attachment");

      const deferred = prepareDeferredComposerDraftExecution(draftId, promotedRef);
      expect(deferred?.consumedDraft.draftKey).toBe(newThreadDraftKey(draftId));

      // Marking the draft promoted and clearing local content before launch completes must NOT
      // emit a tombstone yet.
      markPromotedDraftThreadByRef(promotedRef);
      useComposerDraftStore.getState().setPrompt(draftId, "");
      expect(storage.get("t3code:composer-draft-pending-tombstones:v1")).toBeUndefined();

      // Once launch succeeds, committing publishes the executed tombstone with promotedTo.
      deferred?.commit();
      const persisted = JSON.parse(
        storage.get("t3code:composer-draft-pending-tombstones:v1") ?? "[]",
      ) as ReadonlyArray<SyncedComposerDraftRecord>;
      expect(persisted).toEqual([
        expect.objectContaining({
          draftKey: newThreadDraftKey(draftId),
          deletedReason: "executed",
          promotedTo: promotedRef,
        }),
      ]);
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  });

  it("advances local revision when a pending local attachment is added so older tombstones do not erase it", () => {
    const threadRef = scopeThreadRef(envLaptop, threadA);
    const threadKey = scopedThreadKey(threadRef);
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(100);
    const stop = startComposerDraftSync();
    try {
      useComposerDraftStore.getState().setPrompt(threadRef, "Existing draft");
      const initialRevision =
        useComposerDraftStore.getState().draftsByThreadKey[threadKey]?.syncUpdatedAtMs;
      expect(initialRevision).toBe(100);

      // Adding a local unuploaded attachment at t=300 must advance syncUpdatedAtMs even though
      // wire payload.attachments stays empty until upload finishes.
      nowSpy.mockReturnValue(300);
      useComposerDraftStore.getState().addImages(threadRef, [
        {
          type: "image",
          id: "pending-img-1",
          name: "uploading.png",
          mimeType: "image/png",
          sizeBytes: 256,
          previewUrl: "blob:uploading-preview",
          file: new File(["png"], "uploading.png", { type: "image/png" }),
        },
      ]);

      const afterPendingRevision =
        useComposerDraftStore.getState().draftsByThreadKey[threadKey]?.syncUpdatedAtMs;
      expect(afterPendingRevision).toBe(300);
      expect(snapshotWebStoreDrafts().get(threadKey)?.pendingAttachmentSignature).toBe(
        "image:pending-img-1",
      );
    } finally {
      stop();
      nowSpy.mockRestore();
    }
  });

  it("preserves a newer remote edit arriving mid-launch on a fresh threadId and skips tombstoning", () => {
    const draftId = DraftId.make("draft-superseded-mid-launch");
    const promotedRef = scopeThreadRef(envLaptop, threadA);
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    });
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(100);
    const stop = startComposerDraftSync();
    try {
      useComposerDraftStore.setState({
        draftThreadsByThreadKey: {
          [draftId]: {
            threadId: threadA,
            environmentId: envLaptop,
            projectId: projectA,
            logicalProjectKey: `${envLaptop}:${projectA}`,
            createdAt: "2026-12-20T00:00:00.000Z",
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            envMode: "local",
            startFromOrigin: false,
            promotedTo: null,
          },
        },
      });
      useComposerDraftStore.getState().setPrompt(draftId, "Original launch prompt");

      const deferred = prepareDeferredComposerDraftExecution(draftId, promotedRef);
      expect(deferred).toBeDefined();
      markPromotedDraftThreadByRef(promotedRef);
      useComposerDraftStore.getState().setPrompt(draftId, "");

      // Another device edits the same draft while uploads/launch are in flight.
      applyRemoteComposerDraftRecordsToWebStore([
        {
          draftKey: newThreadDraftKey(draftId),
          kind: "new",
          environmentId: envLaptop,
          threadId: threadA,
          updatedAtMs: 250,
          originClientId: "mobile:remote",
          deletedAtMs: null,
          deletedReason: null,
          payload: {
            kind: "new",
            prompt: "Newer prompt from mobile",
            attachments: [],
            newTarget: {
              draftId,
              threadId: threadA,
              environmentId: envLaptop,
              projectId: projectA,
              logicalProjectKey: `${envLaptop}:${projectA}`,
              createdAt: "2026-12-20T00:00:00.000Z",
              envMode: "local",
              branch: null,
              worktreePath: null,
              startFromOrigin: false,
            },
          },
        },
      ]);

      const survivingSession = useComposerDraftStore.getState().draftThreadsByThreadKey[draftId];
      expect(survivingSession).toBeDefined();
      expect(survivingSession?.promotedTo).toBeNull();
      expect(survivingSession?.threadId).not.toBe(threadA);
      expect(useComposerDraftStore.getState().draftsByThreadKey[draftId]?.prompt).toBe(
        "Newer prompt from mobile",
      );

      // Launch succeeds: commit must recognize supersession, return false, and NOT emit a tombstone.
      expect(deferred?.commit()).toBe(false);
      expect(storage.get("t3code:composer-draft-pending-tombstones:v1")).toBeUndefined();

      // Finalizing the launched threadRef must never delete an unpromoted surviving draft.
      finalizePromotedDraftThreadByRef(promotedRef);
      expect(useComposerDraftStore.getState().draftThreadsByThreadKey[draftId]).toBeDefined();
      expect(useComposerDraftStore.getState().draftsByThreadKey[draftId]?.prompt).toBe(
        "Newer prompt from mobile",
      );
    } finally {
      stop();
      nowSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("reports supersession on cancel when a remote delete arrives mid-launch, and treats own server executed tombstone as non-superseded on commit", () => {
    const draftIdA = DraftId.make("draft-remote-deleted-mid-launch");
    const draftIdB = DraftId.make("draft-server-tombstone-before-commit");
    const promotedRefA = scopeThreadRef(envLaptop, threadA);
    const promotedRefB = scopeThreadRef(envLaptop, threadB);
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(100);
    const stop = startComposerDraftSync();
    try {
      useComposerDraftStore.setState({
        draftThreadsByThreadKey: {
          [draftIdA]: {
            threadId: threadA,
            environmentId: envLaptop,
            projectId: projectA,
            logicalProjectKey: `${envLaptop}:${projectA}`,
            createdAt: "2026-12-20T00:00:00.000Z",
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            envMode: "local",
            startFromOrigin: false,
            promotedTo: null,
          },
          [draftIdB]: {
            threadId: threadB,
            environmentId: envLaptop,
            projectId: projectA,
            logicalProjectKey: `${envLaptop}:${projectA}`,
            createdAt: "2026-12-20T00:00:00.000Z",
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            envMode: "local",
            startFromOrigin: false,
            promotedTo: null,
          },
        },
      });
      useComposerDraftStore.getState().setPrompt(draftIdA, "Will be deleted remotely");
      useComposerDraftStore.getState().setPrompt(draftIdB, "Server tombstones before RPC returns");

      const deferredA = prepareDeferredComposerDraftExecution(draftIdA, promotedRefA);
      markPromotedDraftThreadByRef(promotedRefA);
      useComposerDraftStore.getState().setPrompt(draftIdA, "");
      applyRemoteComposerDraftRecordsToWebStore([
        {
          draftKey: newThreadDraftKey(draftIdA),
          kind: "new",
          environmentId: envLaptop,
          threadId: threadA,
          updatedAtMs: 250,
          originClientId: "mobile:remote",
          deletedAtMs: 250,
          deletedReason: "deleted",
          payload: null,
        },
      ]);
      expect(deferredA?.cancel()).toBe(true);

      const deferredB = prepareDeferredComposerDraftExecution(draftIdB, promotedRefB);
      markPromotedDraftThreadByRef(promotedRefB);
      useComposerDraftStore.getState().setPrompt(draftIdB, "");
      applyRemoteComposerDraftRecordsToWebStore([
        {
          draftKey: newThreadDraftKey(draftIdB),
          kind: "new",
          environmentId: envLaptop,
          threadId: threadB,
          updatedAtMs: 250,
          originClientId: `server:${envLaptop}`,
          deletedAtMs: 250,
          deletedReason: "executed",
          promotedTo: promotedRefB,
          payload: null,
        },
      ]);
      expect(deferredB?.commit()).toBe(true);
    } finally {
      stop();
      nowSpy.mockRestore();
    }
  });
});
