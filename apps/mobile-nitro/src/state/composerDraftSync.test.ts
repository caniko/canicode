import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ServerConfig,
  type SyncedComposerDraftRecord,
  ThreadId,
  existingThreadDraftKey,
  newThreadDraftKey,
} from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { Atom } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mockNitroState = vi.hoisted(() => ({
  serverConfigAtom: null as unknown as Atom.Writable<ServerConfig | null>,
}));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
vi.mock("nitro-core", () => ({}));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({}),
  savePreferences: async () => {},
}));
vi.mock("app-t3uikit", () => ({ T3UIKit: vi.fn() }));
vi.mock("../ui/uikit.ts", () => ({ showAlert: vi.fn() }));
vi.mock("../connection/runtime.ts", () => ({ connectionAtomRuntime: {} }));
vi.mock("./assets.ts", () => ({ assetEnvironment: {} }));
vi.mock("./threads.ts", async () => {
  const { Atom } = await import("effect/reactivity");
  const { appAtomRegistry } = await import("./registry.ts");
  const family = Atom.family((_key: string) =>
    Atom.make<Record<string, unknown>>({}).pipe(Atom.keepAlive),
  );
  const revisionAtom = Atom.make(0).pipe(Atom.keepAlive);
  const composerSettingsAtom = (ref: { environmentId: string; threadId: string }) =>
    family(`${ref.environmentId}:${ref.threadId}`);
  return {
    composerSettingsAtom,
    composerSettingsRevisionAtom: revisionAtom,
    applyRemoteComposerSettings: (
      ref: { environmentId: string; threadId: string },
      settings: Record<string, unknown>,
    ) => {
      appAtomRegistry.set(composerSettingsAtom(ref), settings);
    },
    environmentProjects: {},
  };
});
vi.mock("./threadOutbox.ts", () => ({ enqueueNewChat: vi.fn() }));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  armLiveActivityForLocalWork: vi.fn(),
}));
vi.mock("../features/modelPicker/modelOptions.ts", () => ({ buildModelOptions: () => [] }));

vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "nitro-uuid",
  t3Platform: () => ({
    readCacheFile: async () => undefined,
    writeCacheFile: async () => undefined,
  }),
}));
vi.mock("./environmentCatalog.ts", () => ({ environmentCatalog: {} }));
vi.mock("./server.ts", async () => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  mockNitroState.serverConfigAtom = ReactivityAtom.make<ServerConfig | null>(null).pipe(
    ReactivityAtom.keepAlive,
  );
  return {
    environmentSession: {},
    serverEnvironment: {
      configValueAtom: () => mockNitroState.serverConfigAtom,
    },
    sessionHasScope: () => false,
  };
});
vi.mock("./threadList.ts", () => ({ environmentServerConfigsAtom: {} }));

import { composerDraftAttachmentsAtom } from "./composerAttachments.ts";
import {
  clearComposerDraft,
  composerDraftsAtom,
  isNitroComposerDraftSyncSuppressed,
  onRemoteComposerDraftApplied,
  queuedEditDraftKey,
  setComposerDraftText,
} from "./composerDrafts.ts";
import {
  applyRemoteComposerDraftRecordsToNitroStore,
  hydratePersistedNitroSyncPayloads,
  openSyncedNewChatDraft,
  snapshotNitroDrafts,
  syncedNewChatDraftsAtom,
} from "./composerDraftSync.ts";
import { newChatDraftAtom } from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  addReviewComment,
  pendingReviewCommentsAtom,
  setRemoteReviewComments,
} from "./reviewComments.ts";
import { composerSettingsAtom } from "./threads.ts";
const envLaptop = EnvironmentId.make("env-laptop");
const projectA = ProjectId.make("proj-a");
const threadA = ThreadId.make("thread-a");

beforeEach(() => {
  appAtomRegistry.set(composerDraftsAtom, { drafts: {}, ready: true });
  appAtomRegistry.set(composerDraftAttachmentsAtom, {});
  appAtomRegistry.set(newChatDraftAtom, null);
  appAtomRegistry.set(syncedNewChatDraftsAtom, []);
  appAtomRegistry.set(mockNitroState.serverConfigAtom, null);
  setRemoteReviewComments({ environmentId: envLaptop, threadId: threadA }, []);
});
describe("mobile-nitro composer draft sync", () => {
  it("hydrates synced new-thread and existing-thread drafts, opens them, and deletes on tombstone", () => {
    const newRecord: SyncedComposerDraftRecord = {
      draftKey: newThreadDraftKey("draft-nitro-1"),
      kind: "new",
      environmentId: envLaptop,
      threadId: threadA,
      updatedAtMs: 1_000,
      originClientId: "web:1",
      deletedAtMs: null,
      deletedReason: null,
      payload: {
        kind: "new",
        newTarget: {
          draftId: "draft-nitro-1",
          threadId: threadA,
          environmentId: envLaptop,
          projectId: projectA,
          createdAt: "2026-12-19T00:00:00.000Z",
          envMode: "worktree",
          branch: "main",
          worktreePath: null,
          startFromOrigin: true,
        },
        prompt: "Draft from laptop",
        modelSelection: {
          instanceId: "claudeAgent" as never,
          model: "claude-sonnet-4-5",
        },
        runtimeMode: "approval-required",
        attachments: [
          {
            id: "img-1",
            type: "image",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 300,
            attachmentId: "pending-11111111-2222-3333-4444-555555555555",
            environmentId: envLaptop,
          },
        ],
      },
    };
    const threadRecord: SyncedComposerDraftRecord = {
      draftKey: existingThreadDraftKey(envLaptop, threadA),
      kind: "thread",
      environmentId: envLaptop,
      threadId: threadA,
      updatedAtMs: 1_500,
      originClientId: "web:1",
      deletedAtMs: null,
      deletedReason: null,
      payload: {
        kind: "thread",
        threadTarget: { environmentId: envLaptop, threadId: threadA },
        prompt: "Existing thread follow-up",
        attachments: [],
      },
    };

    applyRemoteComposerDraftRecordsToNitroStore([newRecord, threadRecord]);

    const synced = appAtomRegistry.get(syncedNewChatDraftsAtom);
    expect(synced).toHaveLength(1);
    expect(synced[0]?.prompt).toBe("Draft from laptop");

    const threadKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    expect(appAtomRegistry.get(composerDraftsAtom).drafts[threadKey]?.text).toBe(
      "Existing thread follow-up",
    );

    openSyncedNewChatDraft(synced[0]!);
    expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
      draftId: "draft-nitro-1",
      threadId: threadA,
      environmentId: envLaptop,
      projectId: projectA,
      workspaceMode: "worktree",
      baseBranch: "main",
    });
    expect(appAtomRegistry.get(composerDraftAttachmentsAtom)[threadKey]?.attachments).toEqual([
      expect.objectContaining({
        id: "img-1",
        uploadedAttachmentId: "pending-11111111-2222-3333-4444-555555555555",
        uploadEnvironmentId: envLaptop,
      }),
    ]);
    expect(
      appAtomRegistry.get(composerSettingsAtom({ environmentId: envLaptop, threadId: threadA })),
    ).toEqual({
      modelSelection: {
        instanceId: "claudeAgent",
        model: "claude-sonnet-4-5",
      },
      runtimeMode: "approval-required",
    });
    expect(appAtomRegistry.get(composerDraftsAtom).drafts[threadKey]?.newTarget?.draftId).toBe(
      "draft-nitro-1",
    );

    applyRemoteComposerDraftRecordsToNitroStore([
      {
        draftKey: newThreadDraftKey("draft-nitro-1"),
        kind: "new",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 2_000,
        originClientId: "web:2",
        deletedAtMs: 2_000,
        deletedReason: "deleted",
        payload: null,
      },
    ]);
    expect(appAtomRegistry.get(syncedNewChatDraftsAtom)).toHaveLength(0);
    expect(appAtomRegistry.get(composerDraftAttachmentsAtom)[threadKey]).toBeUndefined();
    expect(
      appAtomRegistry.get(composerSettingsAtom({ environmentId: envLaptop, threadId: threadA })),
    ).toEqual({});
    expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
      draftId: "nitro-uuid",
      threadId: ThreadId.make("nitro-uuid"),
      environmentId: envLaptop,
      projectId: projectA,
    });
  });
  it("notifies mounted editor listeners when remote edits or tombstones arrive", () => {
    const threadKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    const observed: Array<string | null> = [];
    const stop = onRemoteComposerDraftApplied((key, nextDraft) => {
      if (key === threadKey) observed.push(nextDraft?.text ?? null);
    });
    try {
      applyRemoteComposerDraftRecordsToNitroStore([
        {
          draftKey: existingThreadDraftKey(envLaptop, threadA),
          kind: "thread",
          environmentId: envLaptop,
          threadId: threadA,
          updatedAtMs: 2_000,
          originClientId: "web:2",
          deletedAtMs: null,
          deletedReason: null,
          payload: {
            kind: "thread",
            threadTarget: { environmentId: envLaptop, threadId: threadA },
            prompt: "Updated from web",
            attachments: [],
          },
        },
        {
          draftKey: existingThreadDraftKey(envLaptop, threadA),
          kind: "thread",
          environmentId: envLaptop,
          threadId: threadA,
          updatedAtMs: 3_000,
          originClientId: "web:2",
          deletedAtMs: 3_000,
          deletedReason: "executed",
          payload: null,
        },
      ]);
      expect(observed).toEqual(["Updated from web", null]);
    } finally {
      stop();
    }
  });

  it("keeps sync suppressed during remote attachment hydration and preserves local edits on reopen", () => {
    const threadKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    const suppressedStates: boolean[] = [];
    const unsub = appAtomRegistry.subscribe(composerDraftAttachmentsAtom, () => {
      suppressedStates.push(isNitroComposerDraftSyncSuppressed());
    });
    try {
      applyRemoteComposerDraftRecordsToNitroStore([
        {
          draftKey: existingThreadDraftKey(envLaptop, threadA),
          kind: "thread",
          environmentId: envLaptop,
          threadId: threadA,
          updatedAtMs: 900,
          originClientId: "web:1",
          deletedAtMs: null,
          deletedReason: null,
          payload: {
            kind: "thread",
            threadTarget: { environmentId: envLaptop, threadId: threadA },
            prompt: "Thread prompt with image",
            attachments: [
              {
                id: "img-thread-1",
                type: "image",
                name: "thread.png",
                mimeType: "image/png",
                sizeBytes: 200,
                attachmentId: "pending-thread-img",
                environmentId: envLaptop,
              },
            ],
          },
        },
        {
          draftKey: newThreadDraftKey("draft-nitro-reopen"),
          kind: "new",
          environmentId: envLaptop,
          threadId: threadA,
          updatedAtMs: 1_000,
          originClientId: "web:1",
          deletedAtMs: null,
          deletedReason: null,
          payload: {
            kind: "new",
            newTarget: {
              draftId: "draft-nitro-reopen",
              threadId: threadA,
              environmentId: envLaptop,
              projectId: projectA,
              createdAt: "2026-12-20T00:00:00.000Z",
              envMode: "local",
              branch: null,
              worktreePath: null,
              startFromOrigin: false,
            },
            prompt: "Initial remote prompt",
            attachments: [
              {
                id: "img-1",
                type: "image",
                name: "shot.png",
                mimeType: "image/png",
                sizeBytes: 300,
                attachmentId: "pending-reopen-img",
                environmentId: envLaptop,
              },
            ],
          },
        },
      ]);
      expect(suppressedStates).toEqual([true]);

      const synced = appAtomRegistry.get(syncedNewChatDraftsAtom)[0]!;
      openSyncedNewChatDraft(synced);
      expect(suppressedStates).toEqual([true, true]);

      // Edit locally, leave the screen, and reopen via the synced draft row.
      setComposerDraftText(threadKey, "Edited locally on Nitro");
      appAtomRegistry.set(newChatDraftAtom, null);
      openSyncedNewChatDraft(synced);
      expect(appAtomRegistry.get(composerDraftsAtom).drafts[threadKey]?.text).toBe(
        "Edited locally on Nitro",
      );

      // An in-flight local upload without uploadedAttachmentId survives remote text updates.
      appAtomRegistry.set(composerDraftAttachmentsAtom, {
        [threadKey]: {
          environmentId: envLaptop,
          attachments: [
            {
              id: "local-uploading-1",
              kind: "image",
              path: "composer-attachments/local.png",
              name: "local.png",
              mimeType: "image/png",
              sizeBytes: 512,
              width: 10,
              height: 10,
              thumbnailPath: "composer-attachments/local-thumb.png",
            },
          ],
        },
      });
      applyRemoteComposerDraftRecordsToNitroStore([
        {
          draftKey: newThreadDraftKey("draft-nitro-reopen"),
          kind: "new",
          environmentId: envLaptop,
          threadId: threadA,
          updatedAtMs: 2_000,
          originClientId: "web:2",
          deletedAtMs: null,
          deletedReason: null,
          payload: {
            kind: "new",
            newTarget: {
              draftId: "draft-nitro-reopen",
              threadId: threadA,
              environmentId: envLaptop,
              projectId: ProjectId.make("proj-b"),
              createdAt: "2026-12-20T00:00:00.000Z",
              envMode: "worktree",
              branch: "feat/remote-branch",
              worktreePath: null,
              startFromOrigin: true,
            },
            prompt: "Remote update while Nitro uploads",
            attachments: [],
          },
        },
      ]);
      expect(appAtomRegistry.get(composerDraftAttachmentsAtom)[threadKey]?.attachments).toEqual([
        expect.objectContaining({
          id: "local-uploading-1",
          path: "composer-attachments/local.png",
        }),
      ]);
      expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
        draftId: "draft-nitro-reopen",
        projectId: ProjectId.make("proj-b"),
        workspaceMode: "worktree",
        baseBranch: "feat/remote-branch",
        startFromOrigin: true,
      });
    } finally {
      unsub();
    }
  });

  it("drops stale local image path and thumbnail when a remote attachment revision changes", () => {
    const threadKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    appAtomRegistry.set(composerDraftAttachmentsAtom, {
      [threadKey]: {
        environmentId: envLaptop,
        attachments: [
          {
            id: "img-nitro-edit",
            kind: "image",
            path: "composer-attachments/old.png",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 200,
            width: 100,
            height: 80,
            thumbnailPath: "composer-attachments/old-thumb.png",
            uploadedAttachmentId: "att-v1",
            uploadEnvironmentId: envLaptop,
          },
        ],
      },
    });

    applyRemoteComposerDraftRecordsToNitroStore([
      {
        draftKey: existingThreadDraftKey(envLaptop, threadA),
        kind: "thread",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 2_500,
        originClientId: "web:2",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "thread",
          threadTarget: { environmentId: envLaptop, threadId: threadA },
          prompt: "Updated screenshot",
          attachments: [
            {
              id: "img-nitro-edit",
              type: "image",
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: 400,
              attachmentId: "att-v2",
              environmentId: envLaptop,
            },
          ],
        },
      },
    ]);

    expect(appAtomRegistry.get(composerDraftAttachmentsAtom)[threadKey]?.attachments).toEqual([
      expect.objectContaining({
        id: "img-nitro-edit",
        path: "",
        thumbnailPath: "",
        width: 0,
        height: 0,
        uploadedAttachmentId: "att-v2",
        uploadEnvironmentId: envLaptop,
      }),
    ]);
  });

  it("isolates queued-edit drafts from snapshotNitroDrafts and resolves inherited workspace defaults", () => {
    const threadRef = scopeThreadRef(envLaptop, threadA);
    const threadKey = scopedThreadKey(threadRef);
    const queuedKey = queuedEditDraftKey(threadRef);

    appAtomRegistry.set(mockNitroState.serverConfigAtom, {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultThreadEnvMode: "worktree",
        newWorktreesStartFromOrigin: true,
      },
    } as unknown as ServerConfig);

    const newThreadId = ThreadId.make("thread-new-default");
    const newKey = scopedThreadKey(scopeThreadRef(envLaptop, newThreadId));
    appAtomRegistry.set(newChatDraftAtom, {
      draftId: "draft-nitro-default",
      threadId: newThreadId,
      environmentId: envLaptop,
      projectId: projectA,
      workspaceMode: null,
      baseBranch: null,
      startFromOrigin: null,
      repositories: null,
    });
    appAtomRegistry.set(composerDraftsAtom, {
      drafts: {
        [threadKey]: { text: "Real unsent follow-up", records: [] },
        [queuedKey]: { text: "Editing already-queued prompt", records: [] },
        [newKey]: { text: "New task inheriting worktree", records: [] },
      },
      ready: true,
    });
    appAtomRegistry.set(composerSettingsAtom(threadRef), {
      modelSelection: {
        instanceId: "claudeAgent" as never,
        model: "claude-opus-4-6",
      },
    });

    const snapshot = snapshotNitroDrafts();
    expect(snapshot.size).toBe(2);
    const threadEntry = snapshot.get(existingThreadDraftKey(envLaptop, threadA));
    expect(threadEntry?.payload.prompt).toBe("Real unsent follow-up");
    expect(threadEntry?.payload.modelSelectionExplicit).toBe(true);
    const newEntry = snapshot.get(newThreadDraftKey("draft-nitro-default"));
    expect(newEntry?.payload.newTarget).toMatchObject({
      envMode: "worktree",
      startFromOrigin: true,
    });
    expect(newEntry?.payload.newTarget?.workspaceExplicit).toBeUndefined();
  });

  it("preserves existing worktreePath through Nitro hydration, open, and re-serialization", () => {
    const wtThreadId = ThreadId.make("thread-existing-wt");
    const wtKey = scopedThreadKey(scopeThreadRef(envLaptop, wtThreadId));
    applyRemoteComposerDraftRecordsToNitroStore([
      {
        draftKey: newThreadDraftKey("draft-existing-wt"),
        kind: "new",
        environmentId: envLaptop,
        threadId: wtThreadId,
        updatedAtMs: 4_000,
        originClientId: "web:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "new",
          newTarget: {
            draftId: "draft-existing-wt",
            threadId: wtThreadId,
            environmentId: envLaptop,
            projectId: projectA,
            createdAt: "2026-12-20T00:00:00.000Z",
            envMode: "worktree",
            branch: "feat/existing-wt",
            worktreePath: "/repo/.worktrees/feat-existing-wt",
            startFromOrigin: false,
            workspaceExplicit: true,
          },
          prompt: "Continue in existing worktree",
          attachments: [],
        },
      },
    ]);

    const synced = appAtomRegistry
      .get(syncedNewChatDraftsAtom)
      .find((entry) => entry.draftId === "draft-existing-wt")!;
    expect(synced.worktreePath).toBe("/repo/.worktrees/feat-existing-wt");
    openSyncedNewChatDraft(synced);
    expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
      draftId: "draft-existing-wt",
      worktreePath: "/repo/.worktrees/feat-existing-wt",
      baseBranch: "feat/existing-wt",
    });

    setComposerDraftText(wtKey, "Edited on Nitro in existing worktree");
    const snapshot = snapshotNitroDrafts();
    expect(snapshot.get(newThreadDraftKey("draft-existing-wt"))?.payload.newTarget).toMatchObject({
      envMode: "worktree",
      branch: "feat/existing-wt",
      worktreePath: "/repo/.worktrees/feat-existing-wt",
      workspaceExplicit: true,
    });
  });

  it("preserves plan mode and rehydrates persisted Nitro syncPayload settings across relaunch", () => {
    const threadRef = { environmentId: envLaptop, threadId: threadA };
    const threadKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    const fullPayload = {
      kind: "thread" as const,
      threadTarget: threadRef,
      prompt: "Plan the migration",
      attachments: [],
      modelSelection: { instanceId: "claudeAgent" as never, model: "claude-opus-4-6" },
      modelSelectionExplicit: true,
      runtimeMode: "approval-required" as const,
      interactionMode: "plan" as const,
      freshContext: true,
    };

    applyRemoteComposerDraftRecordsToNitroStore([
      {
        draftKey: existingThreadDraftKey(envLaptop, threadA),
        kind: "thread",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 5_000,
        originClientId: "web:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: fullPayload,
      },
    ]);

    expect(appAtomRegistry.get(composerSettingsAtom(threadRef))).toEqual({
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    const persisted = appAtomRegistry.get(composerDraftsAtom).drafts[threadKey]!;
    expect(persisted.syncPayload).toEqual(fullPayload);

    // Simulate Nitro relaunch: settings atom starts empty while composerDraftsAtom restores disk state.
    appAtomRegistry.set(composerSettingsAtom(threadRef), {});
    hydratePersistedNitroSyncPayloads();

    expect(appAtomRegistry.get(composerSettingsAtom(threadRef))).toEqual({
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    const snapshot = snapshotNitroDrafts().get(existingThreadDraftKey(envLaptop, threadA));
    expect(snapshot?.payload).toEqual(fullPayload);
    expect(snapshot?.syncPayload).toEqual(fullPayload);
  });

  it("preserves manual web machine selection through Nitro open and text edits", () => {
    const pinnedThreadId = ThreadId.make("thread-pinned-nitro");
    const pinnedKey = scopedThreadKey(scopeThreadRef(envLaptop, pinnedThreadId));
    applyRemoteComposerDraftRecordsToNitroStore([
      {
        draftKey: newThreadDraftKey("draft-pinned-nitro"),
        kind: "new",
        environmentId: envLaptop,
        threadId: pinnedThreadId,
        updatedAtMs: 6_000,
        originClientId: "web:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "new",
          newTarget: {
            draftId: "draft-pinned-nitro",
            threadId: pinnedThreadId,
            environmentId: envLaptop,
            projectId: projectA,
            logicalProjectKey: "logical:proj-a",
            repositoryKey: "repo:a",
            createdAt: "2026-12-20T00:00:00.000Z",
            environmentSelection: "manual",
            loadBalancedEnvironmentId: envLaptop,
            envMode: "local",
            branch: null,
            worktreePath: null,
            startFromOrigin: false,
          },
          prompt: "Pinned on web",
          attachments: [],
        },
      },
    ]);

    const synced = appAtomRegistry
      .get(syncedNewChatDraftsAtom)
      .find((entry) => entry.draftId === "draft-pinned-nitro")!;
    openSyncedNewChatDraft(synced);
    setComposerDraftText(pinnedKey, "Edited text on Nitro");

    const snapshot = snapshotNitroDrafts().get(newThreadDraftKey("draft-pinned-nitro"));
    expect(snapshot?.payload.newTarget).toMatchObject({
      logicalProjectKey: "logical:proj-a",
      repositoryKey: "repo:a",
      environmentSelection: "manual",
      loadBalancedEnvironmentId: envLaptop,
    });
  });

  it("preserves attachment source, clears attachment-only sync payloads, and syncs pending review comments", () => {
    const threadRef = { environmentId: envLaptop, threadId: threadA };
    const threadKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    const draftKey = existingThreadDraftKey(envLaptop, threadA);

    applyRemoteComposerDraftRecordsToNitroStore([
      {
        draftKey,
        kind: "thread",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 7_000,
        originClientId: "web:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "thread",
          threadTarget: threadRef,
          prompt: "",
          attachments: [
            {
              id: "paste-1",
              type: "file",
              name: "pasted-text.txt",
              mimeType: "text/plain;charset=utf-8",
              sizeBytes: 1024,
              attachmentId: "att-paste-1",
              environmentId: envLaptop,
              source: { _tag: "pasted-text" },
            },
          ],
        },
      },
    ]);

    expect(
      appAtomRegistry.get(composerDraftAttachmentsAtom)[threadKey]?.attachments[0]?.source,
    ).toEqual({
      _tag: "pasted-text",
    });
    expect(snapshotNitroDrafts().get(draftKey)?.payload.attachments[0]?.source).toEqual({
      _tag: "pasted-text",
    });

    // Clearing an attachment-only draft must also drop its persisted syncPayload.
    clearComposerDraft(threadKey);
    appAtomRegistry.set(composerDraftAttachmentsAtom, {});
    expect(appAtomRegistry.get(composerDraftsAtom).drafts[threadKey]?.syncPayload).toBeUndefined();
    hydratePersistedNitroSyncPayloads();
    expect(appAtomRegistry.get(composerDraftAttachmentsAtom)[threadKey]).toBeUndefined();

    // Pending Nitro review comments synchronize even without typed text.
    expect(
      addReviewComment(
        threadRef,
        {
          filePath: "src/app.ts",
          lines: [
            {
              change: "add",
              oldLineNumber: null,
              newLineNumber: 4,
              oldPosition: 4,
              newPosition: 4,
              content: "const x = 1;",
            },
          ],
          startIndex: 0,
          endIndex: 0,
          sectionId: "file:src/app.ts",
          sectionTitle: "File comment",
        },
        "Rename x",
      ),
    ).toBe(true);
    const withComment = snapshotNitroDrafts().get(draftKey);
    expect(withComment?.payload.prompt).toContain("t3-context://v1/review-comment/");
    expect(withComment?.payload.context?.records).toHaveLength(1);

    // A remote tombstone clears pending review comments as well.
    applyRemoteComposerDraftRecordsToNitroStore([
      {
        draftKey,
        kind: "thread",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 8_000,
        originClientId: "web:2",
        deletedAtMs: 8_000,
        deletedReason: "executed",
        payload: null,
      },
    ]);
    expect(appAtomRegistry.get(pendingReviewCommentsAtom(threadRef))).toEqual([]);
  });
});
