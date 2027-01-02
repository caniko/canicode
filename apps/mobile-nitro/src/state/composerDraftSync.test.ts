import {
  ComposerContextId,
  type ComposerDraftsSyncInput,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ServerConfig,
  type SyncedComposerDraftKey,
  type SyncedComposerDraftRecord,
  ThreadId,
  existingThreadDraftKey,
  newThreadDraftKey,
} from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentComposerDraftsState } from "@t3tools/client-runtime/state/composer-draft-sync";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AsyncResult, type Atom } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mockNitroState = vi.hoisted(() => ({
  serverConfigAtom: null as unknown as Atom.Writable<ServerConfig | null>,
  catalogValueAtom: null as unknown as Atom.Writable<{
    readonly entries: ReadonlyMap<EnvironmentId, unknown>;
  }>,
  catalogStateAtom: null as unknown as Atom.Writable<
    AsyncResult.AsyncResult<{ readonly phase: string }, unknown>
  >,
  serverConfigsAtom: null as unknown as Atom.Writable<ReadonlyMap<EnvironmentId, ServerConfig>>,
  draftsLiveAtom: null as unknown as Atom.Writable<
    AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>
  >,
  projectAtom: null as unknown as Atom.Writable<EnvironmentProject | null>,
  threadShellAtom: null as unknown as Atom.Writable<{
    readonly interactionMode?: "default" | "plan";
  } | null>,
  threadDetailAtom: null as unknown as Atom.Writable<{
    readonly projection: {
      readonly thread: { readonly interactionMode: "default" | "plan" };
    };
  } | null>,
  sessionStateAtom: null as unknown as Atom.Writable<unknown>,
  syncCalls: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly input: ComposerDraftsSyncInput;
  }>,
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>();
  return {
    ...actual,
    runAtomCommand: async (
      _registry: unknown,
      _command: unknown,
      args: { readonly environmentId: EnvironmentId; readonly input: ComposerDraftsSyncInput },
    ) => {
      mockNitroState.syncCalls.push(args);
      return {
        _tag: "Success" as const,
        value: {
          appliedKeys: args.input.records.map((record) => record.draftKey),
          records: args.input.records,
        },
      };
    },
  };
});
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
  mockNitroState.threadShellAtom = Atom.make<{
    readonly interactionMode?: "default" | "plan";
  } | null>(null).pipe(Atom.keepAlive);
  mockNitroState.threadDetailAtom = Atom.make<{
    readonly projection: {
      readonly thread: { readonly interactionMode: "default" | "plan" };
    };
  } | null>(null).pipe(Atom.keepAlive);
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
    environmentProjects: {
      projectAtom: () => mockNitroState.projectAtom,
    },
    environmentThreadShells: {
      threadShellAtom: () => mockNitroState.threadShellAtom,
    },
    environmentThreadDetails: {
      quietThreadAtom: () => mockNitroState.threadDetailAtom,
    },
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
    setAppStateListener: vi.fn(),
  }),
}));
vi.mock("./environmentCatalog.ts", async () => {
  const { AsyncResult: Result, Atom: ReactivityAtom } = await import("effect/reactivity");
  mockNitroState.catalogValueAtom = ReactivityAtom.make<{
    readonly entries: ReadonlyMap<EnvironmentId, unknown>;
  }>({ entries: new Map() }).pipe(ReactivityAtom.keepAlive);
  mockNitroState.catalogStateAtom = ReactivityAtom.make<
    AsyncResult.AsyncResult<{ readonly phase: string }, unknown>
  >(Result.success({ phase: "disconnected" })).pipe(ReactivityAtom.keepAlive);
  return {
    environmentCatalog: {
      catalogValueAtom: mockNitroState.catalogValueAtom,
      stateAtom: () => mockNitroState.catalogStateAtom,
    },
  };
});
vi.mock("./server.ts", async () => {
  const { AsyncResult: Result, Atom: ReactivityAtom } = await import("effect/reactivity");
  mockNitroState.serverConfigAtom = ReactivityAtom.make<ServerConfig | null>(null).pipe(
    ReactivityAtom.keepAlive,
  );
  mockNitroState.draftsLiveAtom = ReactivityAtom.make<
    AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>
  >(Result.success({ initialized: false, revision: 0, records: new Map() })).pipe(
    ReactivityAtom.keepAlive,
  );
  mockNitroState.sessionStateAtom = ReactivityAtom.make<unknown>({}).pipe(ReactivityAtom.keepAlive);
  mockNitroState.projectAtom = ReactivityAtom.make<EnvironmentProject | null>(null).pipe(
    ReactivityAtom.keepAlive,
  );
  return {
    environmentSession: {
      sessionStateAtom: () => mockNitroState.sessionStateAtom,
    },
    serverEnvironment: {
      configValueAtom: () => mockNitroState.serverConfigAtom,
      composerDraftsLive: () => mockNitroState.draftsLiveAtom,
      syncComposerDrafts: {},
    },
    sessionHasScope: () => true,
  };
});
vi.mock("./threadList.ts", async () => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  mockNitroState.serverConfigsAtom = ReactivityAtom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
    new Map(),
  ).pipe(ReactivityAtom.keepAlive);
  return { environmentServerConfigsAtom: mockNitroState.serverConfigsAtom };
});
import { composerDraftAttachmentsAtom } from "./composerAttachments.ts";
import {
  clearComposerDraft,
  clearComposerDraftsForEnvironment,
  composerDraftsAtom,
  hasNewerSyncedComposerDraftRevision,
  isNitroComposerDraftSyncSuppressed,
  onRemoteComposerDraftApplied,
  queuedEditDraftKey,
  runWithNitroComposerDraftSyncSuppressed,
  setComposerDraftText,
} from "./composerDrafts.ts";
import { rebindComposerContextAttachments } from "./composerContextRebind.ts";
import {
  applyRemoteComposerDraftRecordsToNitroStore,
  didNitroDraftChangeWhileUploading,
  hydratePersistedNitroSyncPayloads,
  openSyncedNewChatDraft,
  snapshotNitroDrafts,
  startComposerDraftSync,
  syncedNewChatDraftsAtom,
} from "./composerDraftSync.ts";
import { newChatDraftAtom, startNewChat } from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  addReviewComment,
  pendingReviewCommentsAtom,
  setRemoteReviewComments,
} from "./reviewComments.ts";
import { enqueueNewChat } from "./threadOutbox.ts";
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
  appAtomRegistry.set(mockNitroState.catalogValueAtom, { entries: new Map() });
  appAtomRegistry.set(
    mockNitroState.catalogStateAtom,
    AsyncResult.success({ phase: "disconnected" }),
  );
  appAtomRegistry.set(mockNitroState.serverConfigsAtom, new Map());
  appAtomRegistry.set(
    mockNitroState.draftsLiveAtom,
    AsyncResult.success({ initialized: false, revision: 0, records: new Map() }),
  );
  appAtomRegistry.set(mockNitroState.projectAtom, null);
  appAtomRegistry.set(mockNitroState.threadShellAtom, null);
  appAtomRegistry.set(mockNitroState.threadDetailAtom, null);
  mockNitroState.syncCalls.length = 0;
  vi.mocked(enqueueNewChat).mockReset();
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

  it("serializes normalized Android JXL uploads as image attachments and preserves local file metadata on round-trip", () => {
    const threadKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    const draftKey = existingThreadDraftKey(envLaptop, threadA);
    const normalizedDescriptor = {
      type: "image" as const,
      id: "att-normalized-png",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 9876,
    };
    appAtomRegistry.set(composerDraftAttachmentsAtom, {
      [threadKey]: {
        environmentId: envLaptop,
        attachments: [
          {
            id: "local-jxl-1",
            kind: "file",
            path: "/cache/photo.jxl",
            name: "photo.jxl",
            mimeType: "image/jxl",
            sizeBytes: 5120,
            width: 0,
            height: 0,
            thumbnailPath: "",
            uploadedAttachmentId: normalizedDescriptor.id,
            uploadEnvironmentId: envLaptop,
            normalizedUpload: {
              environmentId: envLaptop,
              descriptor: normalizedDescriptor,
            },
          },
        ],
      },
    });

    const serialized = snapshotNitroDrafts().get(draftKey)?.payload.attachments;
    expect(serialized).toEqual([
      {
        id: "local-jxl-1",
        type: "image",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 9876,
        attachmentId: "att-normalized-png",
        environmentId: envLaptop,
        uploadedDescriptor: normalizedDescriptor,
      },
    ]);

    // Round-tripping a remote text edit back to the originating Nitro device keeps the local JXL file intact.
    applyRemoteComposerDraftRecordsToNitroStore([
      {
        draftKey,
        kind: "thread",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 9_000,
        originClientId: "web:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "thread",
          threadTarget: { environmentId: envLaptop, threadId: threadA },
          prompt: "Edited on web",
          attachments: serialized!,
        },
      },
    ]);

    const retainedLocal = appAtomRegistry.get(composerDraftAttachmentsAtom)[threadKey]
      ?.attachments[0];
    expect(retainedLocal).toMatchObject({
      id: "local-jxl-1",
      kind: "file",
      path: "/cache/photo.jxl",
      name: "photo.jxl",
      mimeType: "image/jxl",
      sizeBytes: 5120,
      uploadedAttachmentId: "att-normalized-png",
      normalizedUpload: {
        environmentId: envLaptop,
        descriptor: normalizedDescriptor,
      },
    });

    // Hydrating the same record on another Nitro device without the local file yields a remote image attachment.
    appAtomRegistry.set(composerDraftAttachmentsAtom, {});
    applyRemoteComposerDraftRecordsToNitroStore([
      {
        draftKey,
        kind: "thread",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 9_001,
        originClientId: "web:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "thread",
          threadTarget: { environmentId: envLaptop, threadId: threadA },
          prompt: "Opened on second Nitro device",
          attachments: serialized!,
        },
      },
    ]);
    const hydratedRemote = appAtomRegistry.get(composerDraftAttachmentsAtom)[threadKey]
      ?.attachments[0];
    expect(hydratedRemote).toMatchObject({
      id: "local-jxl-1",
      kind: "image",
      path: "",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 9876,
      uploadedAttachmentId: "att-normalized-png",
      normalizedUpload: {
        environmentId: envLaptop,
        descriptor: normalizedDescriptor,
      },
    });
  });

  it("preserves newer synchronized new-chat revisions arriving while startNewChat awaits enqueueNewChat", async () => {
    const serverConfig = {
      environment: {
        environmentId: envLaptop,
        capabilities: { composerDraftSync: true },
      },
      settings: DEFAULT_SERVER_SETTINGS,
    } as unknown as ServerConfig;
    const project = {
      id: projectA,
      environmentId: envLaptop,
      title: "Project A",
      workspaceRoot: "/repo",
    } as unknown as EnvironmentProject;
    const draftId = "draft-race-1";
    const draftKey = newThreadDraftKey(draftId);
    const threadKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    const baseTarget = {
      draftId,
      threadId: threadA,
      environmentId: envLaptop,
      projectId: projectA,
      createdAt: "2026-12-20T00:00:00.000Z",
      envMode: "local" as const,
      branch: null,
      worktreePath: null,
      startFromOrigin: false,
    };
    const v1Record: SyncedComposerDraftRecord = {
      draftKey,
      kind: "new",
      environmentId: envLaptop,
      threadId: threadA,
      updatedAtMs: 1_000,
      originClientId: "web:1",
      deletedAtMs: null,
      deletedReason: null,
      payload: {
        kind: "new",
        newTarget: baseTarget,
        prompt: "Initial prompt",
        attachments: [],
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.3-codex" },
      },
    };
    const v2Record: SyncedComposerDraftRecord = {
      ...v1Record,
      updatedAtMs: 2_000,
      originClientId: "web:2",
      payload: {
        ...v1Record.payload!,
        prompt: "Newer prompt from web",
      },
    };

    appAtomRegistry.set(mockNitroState.serverConfigAtom, serverConfig);
    appAtomRegistry.set(mockNitroState.serverConfigsAtom, new Map([[envLaptop, serverConfig]]));
    appAtomRegistry.set(mockNitroState.catalogValueAtom, { entries: new Map([[envLaptop, {}]]) });
    appAtomRegistry.set(
      mockNitroState.catalogStateAtom,
      AsyncResult.success({ phase: "connected" }),
    );
    appAtomRegistry.set(mockNitroState.projectAtom, project);
    appAtomRegistry.set(
      mockNitroState.draftsLiveAtom,
      AsyncResult.success({
        initialized: true,
        revision: 1,
        records: new Map<SyncedComposerDraftKey, SyncedComposerDraftRecord>([[draftKey, v1Record]]),
      }),
    );

    const stop = startComposerDraftSync();
    try {
      await vi.waitFor(() => {
        expect(
          appAtomRegistry.get(syncedNewChatDraftsAtom).find((entry) => entry.draftId === draftId),
        ).toBeDefined();
      });
      const syncedV1 = appAtomRegistry
        .get(syncedNewChatDraftsAtom)
        .find((entry) => entry.draftId === draftId)!;
      openSyncedNewChatDraft(syncedV1);
      const activeDraft = appAtomRegistry.get(newChatDraftAtom)!;

      let resolveEnqueue!: (value: { readonly _tag: "Delivered" }) => void;
      vi.mocked(enqueueNewChat).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveEnqueue = resolve;
          }),
      );

      const sendPromise = startNewChat({
        draft: activeDraft,
        text: "Initial prompt",
        attachments: [],
        currentBranch: "main",
        isGitRepo: true,
        tracksGitRepositories: false,
        consumedDraft: { draftKey, maxUpdatedAtMs: 1_000 },
      });

      // Another device updates the draft while enqueueNewChat is in flight.
      appAtomRegistry.set(
        mockNitroState.draftsLiveAtom,
        AsyncResult.success({
          initialized: true,
          revision: 2,
          records: new Map<SyncedComposerDraftKey, SyncedComposerDraftRecord>([
            [draftKey, v2Record],
          ]),
        }),
      );

      resolveEnqueue({ _tag: "Delivered" });
      expect(await sendPromise).toEqual({ failure: null, queued: false });

      const preservedSynced = appAtomRegistry
        .get(syncedNewChatDraftsAtom)
        .find((entry) => entry.draftId === draftId);
      const reassignedThreadId = preservedSynced?.threadId;
      expect(reassignedThreadId).toBeDefined();
      expect(reassignedThreadId).not.toBe(threadA);
      expect(preservedSynced).toMatchObject({
        draftId,
        threadId: reassignedThreadId,
        prompt: "Newer prompt from web",
      });
      expect(preservedSynced?.syncUpdatedAtMs).toBeGreaterThan(2_000);
      expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
        draftId,
        threadId: reassignedThreadId,
      });
      const reassignedThreadKey = scopedThreadKey(scopeThreadRef(envLaptop, reassignedThreadId!));
      expect(appAtomRegistry.get(composerDraftsAtom).drafts[threadKey]).toBeUndefined();
      expect(appAtomRegistry.get(composerDraftsAtom).drafts[reassignedThreadKey]).toMatchObject({
        text: "Newer prompt from web",
        syncUpdatedAtMs: preservedSynced?.syncUpdatedAtMs,
      });
      const tombstonesSent = mockNitroState.syncCalls.flatMap((call) =>
        call.input.records.filter(
          (record) => record.draftKey === draftKey && record.deletedAtMs !== null,
        ),
      );
      expect(tombstonesSent).toHaveLength(0);
      const reassignedSyncRecords = mockNitroState.syncCalls.flatMap((call) =>
        call.input.records.filter(
          (record) =>
            record.draftKey === draftKey &&
            record.deletedAtMs === null &&
            record.threadId === reassignedThreadId &&
            record.payload?.newTarget?.threadId === reassignedThreadId,
        ),
      );
      expect(reassignedSyncRecords).toHaveLength(1);

      // Sending again at the latest revision uses the fresh threadId and consumes the draft.
      vi.mocked(enqueueNewChat).mockResolvedValueOnce({ _tag: "Delivered" });
      const latestDraft = appAtomRegistry.get(newChatDraftAtom)!;
      expect(latestDraft.threadId).toBe(reassignedThreadId);
      expect(
        await startNewChat({
          draft: latestDraft,
          text: "Newer prompt from web",
          attachments: [],
          currentBranch: "main",
          isGitRepo: true,
          tracksGitRepositories: false,
          consumedDraft: {
            draftKey,
            maxUpdatedAtMs: preservedSynced!.syncUpdatedAtMs!,
          },
        }),
      ).toEqual({ failure: null, queued: false });
      expect(vi.mocked(enqueueNewChat).mock.calls.at(-1)?.[0]).toMatchObject({
        threadId: reassignedThreadId,
        text: "Newer prompt from web",
      });

      expect(
        appAtomRegistry.get(syncedNewChatDraftsAtom).find((entry) => entry.draftId === draftId),
      ).toBeUndefined();
      expect(appAtomRegistry.get(newChatDraftAtom)?.draftId).not.toBe(draftId);
      await vi.waitFor(() => {
        const executedTombstones = mockNitroState.syncCalls.flatMap((call) =>
          call.input.records.filter(
            (record) => record.draftKey === draftKey && record.deletedReason === "executed",
          ),
        );
        expect(executedTombstones).toHaveLength(1);
        expect(executedTombstones[0]?.promotedTo).toEqual({
          environmentId: envLaptop,
          threadId: reassignedThreadId,
        });
      });
    } finally {
      stop();
    }
  });

  it("restores persisted pending review comments from syncPayload before snapshotting on offline relaunch", () => {
    const threadRef = { environmentId: envLaptop, threadId: threadA };
    const threadKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    const draftKey = existingThreadDraftKey(envLaptop, threadA);

    expect(
      addReviewComment(
        threadRef,
        {
          filePath: "src/index.ts",
          lines: [
            {
              change: "add",
              oldLineNumber: null,
              newLineNumber: 12,
              oldPosition: 12,
              newPosition: 12,
              content: "return ok;",
            },
          ],
          startIndex: 0,
          endIndex: 0,
          sectionId: "file:src/index.ts",
          sectionTitle: "Diff",
        },
        "Double-check error handling",
      ),
    ).toBe(true);
    setComposerDraftText(threadKey, "Please inspect");
    const beforeRelaunch = snapshotNitroDrafts().get(draftKey)!;
    expect(beforeRelaunch.payload.context?.records).toHaveLength(1);

    // Simulate offline relaunch: composerDraftsAtom has the persisted syncPayload,
    // while in-memory pendingReviewCommentsAtom starts empty.
    setRemoteReviewComments(threadRef, []);
    appAtomRegistry.set(composerDraftsAtom, {
      drafts: {
        [threadKey]: {
          text: "Please inspect",
          records: [],
          syncUpdatedAtMs: 5_000,
          syncOriginClientId: "mobile-nitro:old",
          syncPayload: beforeRelaunch.payload,
        },
      },
      ready: true,
    });

    hydratePersistedNitroSyncPayloads();

    expect(appAtomRegistry.get(pendingReviewCommentsAtom(threadRef))).toHaveLength(1);
    const restoredSnapshot = snapshotNitroDrafts().get(draftKey)!;
    expect(restoredSnapshot.payload).toEqual(beforeRelaunch.payload);

    // Editing the prompt offline keeps the restored review comment intact.
    setComposerDraftText(threadKey, "Please inspect closely");
    const editedSnapshot = snapshotNitroDrafts().get(draftKey)!;
    expect(editedSnapshot.payload.prompt).toContain("Please inspect closely");
    expect(editedSnapshot.payload.prompt).toContain("t3-context://v1/review-comment/");
    expect(editedSnapshot.payload.context?.records).toEqual(
      beforeRelaunch.payload.context?.records,
    );
  });

  it("migrates inactive persisted Nitro new drafts when their environment changes remotely", () => {
    const envAtlas = EnvironmentId.make("env-atlas");
    const draftId = "draft-move-env";
    const draftKey = newThreadDraftKey(draftId);
    const oldKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    const newKey = scopedThreadKey(scopeThreadRef(envAtlas, threadA));

    applyRemoteComposerDraftRecordsToNitroStore([
      {
        draftKey,
        kind: "new",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 100,
        originClientId: "web:1",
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
            envMode: "local",
            branch: null,
            worktreePath: null,
            startFromOrigin: false,
          },
          prompt: "Stale laptop prompt",
          attachments: [],
        },
      },
    ]);
    const synced = appAtomRegistry
      .get(syncedNewChatDraftsAtom)
      .find((entry) => entry.draftId === draftId)!;
    openSyncedNewChatDraft(synced);
    // Leave the draft so it is inactive in newChatDraftAtom, remaining persisted under oldKey.
    appAtomRegistry.set(newChatDraftAtom, null);
    expect(appAtomRegistry.get(composerDraftsAtom).drafts[oldKey]?.text).toBe(
      "Stale laptop prompt",
    );

    applyRemoteComposerDraftRecordsToNitroStore([
      {
        draftKey,
        kind: "new",
        environmentId: envAtlas,
        threadId: threadA,
        updatedAtMs: 200,
        originClientId: "web:2",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "new",
          newTarget: {
            draftId,
            threadId: threadA,
            environmentId: envAtlas,
            projectId: projectA,
            createdAt: "2026-12-20T00:00:00.000Z",
            envMode: "local",
            branch: null,
            worktreePath: null,
            startFromOrigin: false,
          },
          prompt: "Moved to atlas prompt",
          attachments: [],
        },
      },
    ]);

    expect(appAtomRegistry.get(composerDraftsAtom).drafts[oldKey]).toBeUndefined();
    expect(appAtomRegistry.get(composerDraftsAtom).drafts[newKey]).toMatchObject({
      text: "Moved to atlas prompt",
      syncUpdatedAtMs: 200,
      newTarget: {
        draftId,
        environmentId: envAtlas,
        threadId: threadA,
      },
    });
    const migrated = snapshotNitroDrafts().get(draftKey);
    expect(migrated).toMatchObject({
      environmentId: envAtlas,
      syncUpdatedAtMs: 200,
      payload: {
        prompt: "Moved to atlas prompt",
      },
    });
  });

  it("preserves newer synchronized new-chat revisions when delivery fails", async () => {
    const serverConfig = {
      environment: {
        environmentId: envLaptop,
        capabilities: { composerDraftSync: true },
      },
      settings: DEFAULT_SERVER_SETTINGS,
    } as unknown as ServerConfig;
    const project = {
      id: projectA,
      environmentId: envLaptop,
      title: "Project A",
      workspaceRoot: "/repo",
    } as unknown as EnvironmentProject;
    const draftId = "draft-fail-race";
    const draftKey = newThreadDraftKey(draftId);
    const threadRef = { environmentId: envLaptop, threadId: threadA };
    const threadKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    const v1Record: SyncedComposerDraftRecord = {
      draftKey,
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
          draftId,
          threadId: threadA,
          environmentId: envLaptop,
          projectId: projectA,
          createdAt: "2026-12-20T00:00:00.000Z",
          envMode: "local",
          branch: null,
          worktreePath: null,
          startFromOrigin: false,
        },
        prompt: "Original prompt",
        attachments: [],
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.3-codex" },
      },
    };

    appAtomRegistry.set(mockNitroState.serverConfigAtom, serverConfig);
    appAtomRegistry.set(mockNitroState.serverConfigsAtom, new Map([[envLaptop, serverConfig]]));
    appAtomRegistry.set(mockNitroState.catalogValueAtom, { entries: new Map([[envLaptop, {}]]) });
    appAtomRegistry.set(
      mockNitroState.catalogStateAtom,
      AsyncResult.success({ phase: "connected" }),
    );
    appAtomRegistry.set(mockNitroState.projectAtom, project);
    appAtomRegistry.set(
      mockNitroState.draftsLiveAtom,
      AsyncResult.success({
        initialized: true,
        revision: 1,
        records: new Map<SyncedComposerDraftKey, SyncedComposerDraftRecord>([[draftKey, v1Record]]),
      }),
    );

    const stop = startComposerDraftSync();
    try {
      await vi.waitFor(() => {
        expect(
          appAtomRegistry.get(syncedNewChatDraftsAtom).find((entry) => entry.draftId === draftId),
        ).toBeDefined();
      });
      const syncedV1 = appAtomRegistry
        .get(syncedNewChatDraftsAtom)
        .find((entry) => entry.draftId === draftId)!;
      openSyncedNewChatDraft(syncedV1);
      const activeDraft = appAtomRegistry.get(newChatDraftAtom)!;
      addReviewComment(
        threadRef,
        {
          filePath: "src/app.ts",
          lines: [
            {
              change: "add",
              oldLineNumber: null,
              newLineNumber: 1,
              oldPosition: 1,
              newPosition: 1,
              content: "const ok = true;",
            },
          ],
          startIndex: 0,
          endIndex: 0,
          sectionId: "file:src/app.ts",
          sectionTitle: "Diff",
        },
        "Old comment",
      );
      const submittedDraft = appAtomRegistry.get(composerDraftsAtom).drafts[threadKey]!;
      const submittedUpdatedAtMs = submittedDraft.syncUpdatedAtMs!;
      const submittedOrigin = submittedDraft.syncOriginClientId!;
      runWithNitroComposerDraftSyncSuppressed(() => {
        clearComposerDraft(threadKey);
      });

      // Before any remote update arrives, a normal failed send is allowed to restore.
      expect(
        hasNewerSyncedComposerDraftRevision({
          key: threadKey,
          submittedSyncUpdatedAtMs: submittedUpdatedAtMs,
          submittedSyncOriginClientId: submittedOrigin,
        }),
      ).toBe(false);

      let resolveEnqueue!: (value: { readonly _tag: "Failed"; readonly message: string }) => void;
      vi.mocked(enqueueNewChat).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveEnqueue = resolve;
          }),
      );

      const sendPromise = startNewChat({
        draft: activeDraft,
        text: "Original prompt",
        attachments: [],
        currentBranch: "main",
        isGitRepo: true,
        tracksGitRepositories: false,
        consumedDraft: { draftKey, maxUpdatedAtMs: submittedUpdatedAtMs },
      });

      const v2Record: SyncedComposerDraftRecord = {
        ...v1Record,
        updatedAtMs: submittedUpdatedAtMs + 1_000,
        originClientId: "web:2",
        payload: {
          ...v1Record.payload!,
          prompt: "Newer remote prompt",
        },
      };

      // Another device updates the draft while delivery is in flight, and delivery then fails.
      appAtomRegistry.set(
        mockNitroState.draftsLiveAtom,
        AsyncResult.success({
          initialized: true,
          revision: 2,
          records: new Map<SyncedComposerDraftKey, SyncedComposerDraftRecord>([
            [draftKey, v2Record],
          ]),
        }),
      );
      resolveEnqueue({ _tag: "Failed", message: "Workspace setup failed" });
      expect(await sendPromise).toEqual({ failure: "Workspace setup failed" });

      // Failed send must not restore stale review comments or overwrite the newer synchronized draft.
      expect(appAtomRegistry.get(pendingReviewCommentsAtom(threadRef))).toEqual([]);
      expect(
        hasNewerSyncedComposerDraftRevision({
          key: threadKey,
          submittedSyncUpdatedAtMs: submittedUpdatedAtMs,
          submittedSyncOriginClientId: submittedOrigin,
        }),
      ).toBe(true);
      expect(appAtomRegistry.get(composerDraftsAtom).drafts[threadKey]).toMatchObject({
        text: "Newer remote prompt",
        syncUpdatedAtMs: submittedUpdatedAtMs + 1_000,
      });
    } finally {
      stop();
    }
  });

  it("clears synced new-chat drafts and local drafts when an environment is removed", async () => {
    const envRemoved = EnvironmentId.make("env-removed");
    const envKept = EnvironmentId.make("env-kept");
    const projectA = ProjectId.make("proj-a");
    const removedThread = ThreadId.make("thread-removed");
    const keptThread = ThreadId.make("thread-kept");

    applyRemoteComposerDraftRecordsToNitroStore([
      {
        draftKey: newThreadDraftKey("draft-removed"),
        kind: "new",
        environmentId: envRemoved,
        threadId: removedThread,
        updatedAtMs: 1_000,
        originClientId: "web:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "new",
          newTarget: {
            draftId: "draft-removed",
            threadId: removedThread,
            environmentId: envRemoved,
            projectId: projectA,
            createdAt: "2026-12-20T00:00:00.000Z",
            envMode: "local",
            branch: null,
            worktreePath: null,
            startFromOrigin: false,
          },
          prompt: "Draft on removed environment",
          attachments: [],
        },
      },
      {
        draftKey: newThreadDraftKey("draft-kept"),
        kind: "new",
        environmentId: envKept,
        threadId: keptThread,
        updatedAtMs: 1_100,
        originClientId: "web:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "new",
          newTarget: {
            draftId: "draft-kept",
            threadId: keptThread,
            environmentId: envKept,
            projectId: projectA,
            createdAt: "2026-12-20T00:00:00.000Z",
            envMode: "local",
            branch: null,
            worktreePath: null,
            startFromOrigin: false,
          },
          prompt: "Draft on kept environment",
          attachments: [],
        },
      },
    ]);
    const removedSynced = appAtomRegistry
      .get(syncedNewChatDraftsAtom)
      .find((draft) => draft.draftId === "draft-removed");
    expect(removedSynced).toBeDefined();
    openSyncedNewChatDraft(removedSynced!);
    expect(appAtomRegistry.get(newChatDraftAtom)?.environmentId).toBe(envRemoved);

    await clearComposerDraftsForEnvironment(envRemoved);

    const remainingIds = appAtomRegistry.get(syncedNewChatDraftsAtom).map((draft) => draft.draftId);
    expect(remainingIds).not.toContain("draft-removed");
    expect(remainingIds).toContain("draft-kept");
    expect(appAtomRegistry.get(newChatDraftAtom)).toBeNull();
    expect(
      appAtomRegistry.get(composerDraftsAtom).drafts[
        scopedThreadKey(scopeThreadRef(envRemoved, removedThread))
      ],
    ).toBeUndefined();
    expect(mockNitroState.syncCalls).toEqual([]);
  });

  it("excludes local upload-completion revisions from the concurrent-edit guard while catching real edits", () => {
    const env = EnvironmentId.make("env-upload-guard");
    const thread = ThreadId.make("thread-upload-guard");
    const localOrigin = "mobile-nitro:local-client";
    const pendingAttachment = {
      id: "att-1",
      kind: "image" as const,
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 512,
      path: "composer/photo.png",
      width: 100,
      height: 100,
      thumbnailPath: "",
    };
    const uploadedAttachment = {
      ...pendingAttachment,
      uploadedAttachmentId: "pending-upload-1",
      uploadEnvironmentId: env,
    };
    const uploadedReference = {
      type: "image" as const,
      id: "pending-upload-1",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 512,
    };
    const basePayload = {
      kind: "thread" as const,
      threadTarget: { environmentId: env, threadId: thread },
      prompt: "Ship with screenshot",
      attachments: [],
    };
    const submittedDraft = {
      text: "Ship with screenshot",
      records: [],
      syncUpdatedAtMs: 1_000,
      syncOriginClientId: localOrigin,
      syncPayload: basePayload,
    };
    const afterUploadDraft = {
      text: "Ship with screenshot",
      records: [],
      syncUpdatedAtMs: 1_001,
      syncOriginClientId: localOrigin,
      syncPayload: {
        ...basePayload,
        attachments: [
          {
            id: "att-1",
            type: "image" as const,
            name: "photo.png",
            mimeType: "image/png",
            sizeBytes: 512,
            attachmentId: "pending-upload-1",
            environmentId: env,
          },
        ],
      },
    };

    // Local upload completion advances syncUpdatedAtMs but must NOT count as a concurrent edit.
    expect(
      didNitroDraftChangeWhileUploading({
        remoteDraftApplied: false,
        submittedText: "Ship with screenshot",
        submittedDraft,
        currentDraft: afterUploadDraft,
        submittedAttachments: [pendingAttachment],
        currentAttachments: [uploadedAttachment],
        uploadedReferences: [uploadedReference],
        environmentId: env,
        localOriginClientId: localOrigin,
      }),
    ).toBe(false);

    // Attachment-only draft (no prior syncPayload) completing its own upload is also allowed.
    expect(
      didNitroDraftChangeWhileUploading({
        remoteDraftApplied: false,
        submittedText: "",
        submittedDraft: { text: "", records: [] },
        currentDraft: {
          ...afterUploadDraft,
          text: "",
          syncPayload: { ...afterUploadDraft.syncPayload, prompt: "" },
        },
        submittedAttachments: [pendingAttachment],
        currentAttachments: [uploadedAttachment],
        uploadedReferences: [uploadedReference],
        environmentId: env,
        localOriginClientId: localOrigin,
      }),
    ).toBe(false);

    // Remote edit or non-attachment payload edit during upload IS flagged as a concurrent edit.
    expect(
      didNitroDraftChangeWhileUploading({
        remoteDraftApplied: true,
        submittedText: "Ship with screenshot",
        submittedDraft,
        currentDraft: { ...afterUploadDraft, syncOriginClientId: "web:other" },
        submittedAttachments: [pendingAttachment],
        currentAttachments: [uploadedAttachment],
        uploadedReferences: [uploadedReference],
        environmentId: env,
        localOriginClientId: localOrigin,
      }),
    ).toBe(true);
    expect(
      didNitroDraftChangeWhileUploading({
        remoteDraftApplied: false,
        submittedText: "Ship with screenshot",
        submittedDraft,
        currentDraft: {
          ...afterUploadDraft,
          syncPayload: { ...afterUploadDraft.syncPayload, freshContext: true },
        },
        submittedAttachments: [pendingAttachment],
        currentAttachments: [uploadedAttachment],
        uploadedReferences: [uploadedReference],
        environmentId: env,
        localOriginClientId: localOrigin,
      }),
    ).toBe(true);
  });

  it("serializes inherited plan interactionMode for existing Nitro thread drafts", () => {
    const threadRef = scopeThreadRef(envLaptop, threadA);
    const threadKey = scopedThreadKey(threadRef);
    const draftKey = existingThreadDraftKey(envLaptop, threadA);
    appAtomRegistry.set(mockNitroState.threadDetailAtom, {
      projection: { thread: { interactionMode: "plan" } },
    });
    setComposerDraftText(threadKey, "Continue planning this change");

    expect(snapshotNitroDrafts().get(draftKey)?.payload.interactionMode).toBe("plan");

    // Explicit composer override to default mode wins over inherited plan mode.
    appAtomRegistry.set(composerSettingsAtom(threadRef), { interactionMode: "default" });
    expect(snapshotNitroDrafts().get(draftKey)?.payload.interactionMode).toBe("default");

    // Threads already in default mode without an override omit interactionMode.
    appAtomRegistry.set(composerSettingsAtom(threadRef), {});
    appAtomRegistry.set(mockNitroState.threadDetailAtom, {
      projection: { thread: { interactionMode: "default" } },
    });
    expect(snapshotNitroDrafts().get(draftKey)?.payload.interactionMode).toBeUndefined();
  });

  it("rebinds synchronized attachment context records on Nitro hydration and before sending", () => {
    const threadKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    const threadDraftKey = existingThreadDraftKey(envLaptop, threadA);
    const newDraftId = "draft-rebind-new";
    const newDraftKey = newThreadDraftKey(newDraftId);
    const newThreadId = ThreadId.make(newDraftId);

    // Existing-thread draft synchronized with composer-local attachmentId (e.g. from RN)
    applyRemoteComposerDraftRecordsToNitroStore([
      {
        draftKey: threadDraftKey,
        kind: "thread",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 3_000,
        originClientId: "mobile:rn-1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "thread",
          threadTarget: { environmentId: envLaptop, threadId: threadA },
          prompt: "Inspect this file and screenshot",
          attachments: [
            {
              id: "rn-local-file-1",
              type: "file",
              name: "spec.pdf",
              mimeType: "application/pdf",
              sizeBytes: 2048,
              attachmentId: "srv-file-99",
              environmentId: envLaptop,
            },
            {
              id: "rn-local-jxl-1",
              type: "image",
              name: "shot.jxl",
              mimeType: "image/jxl",
              sizeBytes: 100,
              attachmentId: "srv-jxl-raw",
              environmentId: envLaptop,
              uploadedDescriptor: {
                type: "image",
                id: "srv-jxl-png",
                name: "shot.png",
                mimeType: "image/png",
                sizeBytes: 400,
              },
            },
          ],
          context: {
            version: 1,
            records: [
              {
                version: 1,
                kind: "file",
                contextId: ComposerContextId.make("file_rn-local-file-1"),
                label: "spec.pdf",
                attachmentId: "rn-local-file-1",
                name: "spec.pdf",
                mimeType: "application/pdf",
                sizeBytes: 2048,
              },
              {
                version: 1,
                kind: "image",
                contextId: ComposerContextId.make("image_rn-local-jxl-1"),
                label: "shot.jxl",
                attachmentId: "rn-local-jxl-1",
                name: "shot.jxl",
                mimeType: "image/jxl",
                sizeBytes: 100,
              },
            ],
          },
        },
      },
      {
        draftKey: newDraftKey,
        kind: "new",
        environmentId: envLaptop,
        threadId: newThreadId,
        updatedAtMs: 3_100,
        originClientId: "mobile:rn-1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "new",
          newTarget: {
            draftId: newDraftId,
            threadId: newThreadId,
            environmentId: envLaptop,
            projectId: projectA,
            createdAt: "2026-12-20T00:00:00.000Z",
            envMode: "local",
            branch: null,
            worktreePath: null,
            startFromOrigin: false,
          },
          prompt: "New chat with synced file",
          attachments: [
            {
              id: "rn-new-local-1",
              type: "file",
              name: "notes.txt",
              mimeType: "text/plain",
              sizeBytes: 42,
              attachmentId: "srv-new-file-7",
              environmentId: envLaptop,
            },
          ],
          context: {
            version: 1,
            records: [
              {
                version: 1,
                kind: "file",
                contextId: ComposerContextId.make("file_rn-new-local-1"),
                label: "notes.txt",
                attachmentId: "rn-new-local-1",
                name: "notes.txt",
                mimeType: "text/plain",
                sizeBytes: 42,
              },
            ],
          },
        },
      },
    ]);

    const hydratedThread = appAtomRegistry.get(composerDraftsAtom).drafts[threadKey];
    expect(hydratedThread?.records).toEqual([
      expect.objectContaining({ kind: "file", attachmentId: "srv-file-99" }),
      expect.objectContaining({
        kind: "image",
        attachmentId: "srv-jxl-png",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 400,
      }),
    ]);
    expect(hydratedThread?.syncPayload?.context?.records).toEqual(hydratedThread?.records);

    const hydratedNew = appAtomRegistry
      .get(syncedNewChatDraftsAtom)
      .find((entry) => entry.draftId === newDraftId);
    expect(hydratedNew?.records).toEqual([
      expect.objectContaining({ kind: "file", attachmentId: "srv-new-file-7" }),
    ]);

    // Send-time rebinding handles both composer-local ids and re-uploaded ids.
    const rebound = rebindComposerContextAttachments(
      {
        version: 1,
        records: [
          {
            version: 1,
            kind: "file",
            contextId: ComposerContextId.make("file_local"),
            label: "spec.pdf",
            attachmentId: "rn-local-file-1",
            name: "spec.pdf",
            mimeType: "application/pdf",
            sizeBytes: 2048,
          },
          {
            version: 1,
            kind: "image",
            contextId: ComposerContextId.make("image_reuploaded"),
            label: "shot.png",
            attachmentId: "srv-old-upload",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 400,
          },
        ],
      },
      [
        { id: "rn-local-file-1", uploadedAttachmentId: "srv-file-99" },
        { id: "local-img-2", uploadedAttachmentId: "srv-old-upload" },
      ],
      [
        {
          id: "srv-file-99",
          name: "spec.pdf",
          mimeType: "application/pdf",
          sizeBytes: 2048,
        },
        {
          id: "srv-fresh-upload",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 400,
        },
      ],
    );
    expect(rebound?.records).toEqual([
      expect.objectContaining({ kind: "file", attachmentId: "srv-file-99" }),
      expect.objectContaining({ kind: "image", attachmentId: "srv-fresh-upload" }),
    ]);
  });
});
