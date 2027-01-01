import {
  ComposerContextId,
  type ComposerDraftsSyncInput,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ServerConfig,
  type SyncedComposerDraftKey,
  type SyncedComposerDraftRecord,
  ThreadId,
  existingThreadDraftKey,
  newThreadDraftKey,
} from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentComposerDraftsState } from "@t3tools/client-runtime/state/composer-draft-sync";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mockState = vi.hoisted(() => ({
  serverConfigsAtom: null as unknown as Atom.Writable<ReadonlyMap<EnvironmentId, ServerConfig>>,
  catalogValueAtom: null as unknown as Atom.Writable<{
    readonly entries: ReadonlyMap<EnvironmentId, unknown>;
  }>,
  catalogStateAtom: null as unknown as Atom.Writable<
    AsyncResult.AsyncResult<{ readonly phase: string }, unknown>
  >,
  draftsLiveAtom: null as unknown as Atom.Writable<
    AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>
  >,
  sessionStateAtom: null as unknown as Atom.Writable<unknown>,
  syncCalls: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly input: ComposerDraftsSyncInput;
  }>,
  invalidateComposerAttachmentUpload: vi.fn(),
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
      mockState.syncCalls.push(args);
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
vi.mock("react-native", () => ({
  AppState: {
    addEventListener: () => ({ remove: () => {} }),
  },
}));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid-1" }));
vi.mock("../connection/catalog", async () => {
  const { AsyncResult: Result, Atom: ReactivityAtom } = await import("effect/reactivity");
  mockState.catalogValueAtom = ReactivityAtom.make<{
    readonly entries: ReadonlyMap<EnvironmentId, unknown>;
  }>({ entries: new Map() }).pipe(ReactivityAtom.keepAlive);
  mockState.catalogStateAtom = ReactivityAtom.make<
    AsyncResult.AsyncResult<{ readonly phase: string }, unknown>
  >(Result.success({ phase: "disconnected" })).pipe(ReactivityAtom.keepAlive);
  return {
    environmentCatalog: {
      catalogValueAtom: mockState.catalogValueAtom,
      stateAtom: () => mockState.catalogStateAtom,
    },
  };
});
vi.mock("./server", async () => {
  const { AsyncResult: Result, Atom: ReactivityAtom } = await import("effect/reactivity");
  mockState.serverConfigsAtom = ReactivityAtom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
    new Map(),
  ).pipe(ReactivityAtom.keepAlive);
  mockState.draftsLiveAtom = ReactivityAtom.make<
    AsyncResult.AsyncResult<EnvironmentComposerDraftsState, unknown>
  >(Result.success({ initialized: false, revision: 0, records: new Map() })).pipe(
    ReactivityAtom.keepAlive,
  );
  mockState.sessionStateAtom = ReactivityAtom.make<unknown>({}).pipe(ReactivityAtom.keepAlive);
  return {
    environmentServerConfigsAtom: mockState.serverConfigsAtom,
    serverEnvironment: {
      composerDraftsLive: () => mockState.draftsLiveAtom,
      syncComposerDrafts: {},
    },
  };
});
vi.mock("./projects", async () => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  const empty = ReactivityAtom.make(null).pipe(ReactivityAtom.keepAlive);
  return {
    environmentProjects: { projectAtom: () => empty },
  };
});
vi.mock("./project-has-threads", async () => {
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  const noThreads = ReactivityAtom.make(false).pipe(ReactivityAtom.keepAlive);
  return {
    projectHasThreadsAtom: () => () => noThreads,
  };
});
vi.mock("./composer-attachment-uploads", () => ({
  invalidateComposerAttachmentUpload: mockState.invalidateComposerAttachmentUpload,
}));
vi.mock("./session", () => ({
  environmentSession: {
    sessionStateAtom: () => mockState.sessionStateAtom,
  },
  sessionHasScope: () => true,
}));
vi.mock("expo-file-system", () => ({
  Directory: vi.fn(),
  File: vi.fn(),
  Paths: { document: "" },
}));

import { DraftComposerAttachmentSchema } from "../lib/composer-image-schema";
import { appAtomRegistry } from "./atom-registry";
import {
  applyRemoteComposerDraftRecordsToMobileStore,
  installComposerDraftSync,
  serializeMobileDraft,
} from "./composer-draft-sync";
import { newTaskDraftKey } from "./new-task-draft-key";
import {
  clearComposerDraftContent,
  composerDraftsAtom,
  notifyMobileDraftPendingSend,
  notifyMobileNewDraftExecuted,
  runWithMobileComposerDraftSyncSuppressed,
} from "./use-composer-drafts";

const envLaptop = EnvironmentId.make("env-laptop");
const projectA = ProjectId.make("proj-a");
const threadA = ThreadId.make("thread-a");
const decodeAttachment = Schema.decodeUnknownSync(DraftComposerAttachmentSchema);

beforeEach(() => {
  appAtomRegistry.set(composerDraftsAtom, {});
  appAtomRegistry.set(mockState.serverConfigsAtom, new Map());
  appAtomRegistry.set(mockState.catalogValueAtom, { entries: new Map() });
  appAtomRegistry.set(mockState.catalogStateAtom, AsyncResult.success({ phase: "disconnected" }));
  appAtomRegistry.set(
    mockState.draftsLiveAtom,
    AsyncResult.success({ initialized: false, revision: 0, records: new Map() }),
  );
  mockState.syncCalls.length = 0;
  mockState.invalidateComposerAttachmentUpload.mockReset();
});

describe("mobile composer draft sync", () => {
  it("decodes remote-synced image and file attachments without local files", () => {
    const remoteImage = decodeAttachment({
      id: "img-1",
      type: "image",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 256,
      previewUri: "",
      uploadedAttachmentId: "pending-11111111-2222-3333-4444-555555555555",
      uploadEnvironmentId: envLaptop,
    });
    expect(remoteImage.uploadedAttachmentId).toBe("pending-11111111-2222-3333-4444-555555555555");

    const remoteFile = decodeAttachment({
      id: "file-1",
      type: "file",
      name: "notes.md",
      mimeType: "text/markdown",
      sizeBytes: 128,
      fileUri: "",
      uploadedAttachmentId: "pending-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-md",
      uploadEnvironmentId: envLaptop,
    });
    expect(remoteFile.uploadedAttachmentId).toBe("pending-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-md");
  });

  it("applies remote new-thread and existing-thread drafts and removes them on tombstone", () => {
    const newRecord: SyncedComposerDraftRecord = {
      draftKey: newThreadDraftKey("draft-1"),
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
          draftId: "draft-1",
          threadId: threadA,
          environmentId: envLaptop,
          projectId: projectA,
          createdAt: "2026-12-19T00:00:00.000Z",
          envMode: "worktree",
          branch: "main",
          worktreePath: null,
          startFromOrigin: true,
        },
        prompt: "Draft written on desktop",
        attachments: [],
      },
    };
    const threadRecord: SyncedComposerDraftRecord = {
      draftKey: existingThreadDraftKey(envLaptop, threadA),
      kind: "thread",
      environmentId: envLaptop,
      threadId: threadA,
      updatedAtMs: 1_200,
      originClientId: "web:1",
      deletedAtMs: null,
      deletedReason: null,
      payload: {
        kind: "thread",
        threadTarget: { environmentId: envLaptop, threadId: threadA },
        prompt: "Reply from desktop",
        attachments: [],
      },
    };

    applyRemoteComposerDraftRecordsToMobileStore([newRecord, threadRecord]);

    const drafts = appAtomRegistry.get(composerDraftsAtom);
    expect(drafts[newTaskDraftKey("draft-1")]?.text).toBe("Draft written on desktop");
    expect(drafts[newTaskDraftKey("draft-1")]?.project).toEqual({
      environmentId: envLaptop,
      projectId: projectA,
      createdAt: "2026-12-19T00:00:00.000Z",
    });
    const threadKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    expect(drafts[threadKey]?.text).toBe("Reply from desktop");

    applyRemoteComposerDraftRecordsToMobileStore([
      {
        draftKey: newThreadDraftKey("draft-1"),
        kind: "new",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 2_000,
        originClientId: "web:2",
        deletedAtMs: 2_000,
        deletedReason: "executed",
        payload: null,
      },
    ]);
    expect(appAtomRegistry.get(composerDraftsAtom)[newTaskDraftKey("draft-1")]).toBeUndefined();
  });

  it("drops stale local image data and invalidates upload cache when remote upload ID changes", () => {
    const threadKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    appAtomRegistry.set(composerDraftsAtom, {
      [threadKey]: {
        text: "Original image",
        attachments: [
          {
            type: "image",
            id: "img-edited",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 256,
            previewUri: "file:///old-preview.png",
            fileUri: "file:///old.png",
            dataUrl: "data:image/png;base64,old",
            contentDigest: "digest-old",
            uploadedAttachmentId: "att-v1",
            uploadEnvironmentId: envLaptop,
          },
        ],
      },
    });

    applyRemoteComposerDraftRecordsToMobileStore([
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
          prompt: "Edited image",
          attachments: [
            {
              id: "img-edited",
              type: "image",
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: 512,
              attachmentId: "att-v2",
              environmentId: envLaptop,
            },
          ],
        },
      },
    ]);

    const updated = appAtomRegistry.get(composerDraftsAtom)[threadKey];
    expect(updated?.attachments).toEqual([
      {
        type: "image",
        id: "img-edited",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 512,
        previewUri: "",
        uploadedAttachmentId: "att-v2",
        uploadEnvironmentId: envLaptop,
      },
    ]);
    expect(mockState.invalidateComposerAttachmentUpload).toHaveBeenCalledWith(
      envLaptop,
      "img-edited",
    );
  });

  it("resolves project workspace defaults when serializing a new-task draft without workspaceSelection", () => {
    appAtomRegistry.set(
      mockState.serverConfigsAtom,
      new Map([
        [
          envLaptop,
          {
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              defaultThreadEnvMode: "worktree",
              newWorktreesStartFromOrigin: true,
            },
          } as unknown as ServerConfig,
        ],
      ]),
    );

    const serialized = serializeMobileDraft(newTaskDraftKey("draft-inherited"), {
      text: "Run in default worktree",
      attachments: [],
      project: {
        environmentId: envLaptop,
        projectId: projectA,
        createdAt: "2026-12-20T00:00:00.000Z",
      },
    });

    expect(serialized?.payload.newTarget).toMatchObject({
      envMode: "worktree",
      startFromOrigin: true,
    });
    expect(serialized?.payload.newTarget?.workspaceExplicit).toBeUndefined();

    const threadSerialized = serializeMobileDraft(
      scopedThreadKey(scopeThreadRef(envLaptop, threadA)),
      {
        text: "Switch model on started thread",
        attachments: [],
        modelSelection: {
          instanceId: "claudeAgent" as never,
          model: "claude-opus-4-6",
        },
      },
    );
    expect(threadSerialized?.payload.modelSelection).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus-4-6",
    });
    expect(threadSerialized?.payload.modelSelectionExplicit).toBe(true);
  });

  it("normalizes existing worktrees to React Native reuse mode and preserves plan mode round-trip", () => {
    const draftKey = newThreadDraftKey("draft-existing-wt");
    const mobileKey = newTaskDraftKey("draft-existing-wt");
    applyRemoteComposerDraftRecordsToMobileStore([
      {
        draftKey,
        kind: "new",
        environmentId: envLaptop,
        threadId: ThreadId.make("draft-existing-wt"),
        updatedAtMs: 3_000,
        originClientId: "web:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "new",
          newTarget: {
            draftId: "draft-existing-wt",
            threadId: ThreadId.make("draft-existing-wt"),
            environmentId: envLaptop,
            projectId: projectA,
            createdAt: "2026-12-20T00:00:00.000Z",
            envMode: "worktree",
            branch: "feat/existing-wt",
            worktreePath: "/repo/.worktrees/feat-existing-wt",
            startFromOrigin: false,
            workspaceExplicit: true,
          },
          prompt: "Draft a plan in existing worktree",
          attachments: [],
          interactionMode: "plan",
        },
      },
    ]);

    const hydrated = appAtomRegistry.get(composerDraftsAtom)[mobileKey]!;
    expect(hydrated.workspaceSelection).toMatchObject({
      mode: "local",
      branch: "feat/existing-wt",
      worktreePath: "/repo/.worktrees/feat-existing-wt",
    });
    expect(hydrated.interactionMode).toBe("plan");

    const roundTripped = serializeMobileDraft(mobileKey, hydrated);
    expect(roundTripped?.payload.newTarget).toMatchObject({
      envMode: "worktree",
      branch: "feat/existing-wt",
      worktreePath: "/repo/.worktrees/feat-existing-wt",
    });
    expect(roundTripped?.payload.interactionMode).toBe("plan");

    const switchedToNewWorktree = serializeMobileDraft(mobileKey, {
      ...hydrated,
      workspaceSelection: {
        ...hydrated.workspaceSelection!,
        mode: "worktree",
      },
    });
    expect(switchedToNewWorktree?.payload.newTarget).toMatchObject({
      envMode: "worktree",
      worktreePath: null,
    });
  });

  it("preserves web routing metadata and clears omitted overrides on winning remote updates", () => {
    const draftKey = newThreadDraftKey("draft-pinned-web");
    const mobileKey = newTaskDraftKey("draft-pinned-web");
    applyRemoteComposerDraftRecordsToMobileStore([
      {
        draftKey,
        kind: "new",
        environmentId: envLaptop,
        threadId: ThreadId.make("draft-pinned-web"),
        updatedAtMs: 1_000,
        originClientId: "web:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "new",
          newTarget: {
            draftId: "draft-pinned-web",
            threadId: ThreadId.make("draft-pinned-web"),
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
          prompt: "Pinned prompt",
          attachments: [],
          modelSelection: { instanceId: "claudeAgent" as never, model: "claude-opus-4-6" },
          runtimeMode: "approval-required",
          interactionMode: "plan",
        },
      },
    ]);

    const hydrated = appAtomRegistry.get(composerDraftsAtom)[mobileKey]!;
    const serialized = serializeMobileDraft(mobileKey, { ...hydrated, text: "Edited on mobile" });
    expect(serialized?.payload.newTarget).toMatchObject({
      logicalProjectKey: "logical:proj-a",
      repositoryKey: "repo:a",
      environmentSelection: "manual",
      loadBalancedEnvironmentId: envLaptop,
    });

    // Newer remote snapshot omits model/runtime/interaction overrides; local overrides must clear.
    applyRemoteComposerDraftRecordsToMobileStore([
      {
        draftKey,
        kind: "new",
        environmentId: envLaptop,
        threadId: ThreadId.make("draft-pinned-web"),
        updatedAtMs: 2_000,
        originClientId: "web:2",
        deletedAtMs: null,
        deletedReason: null,
        payload: {
          kind: "new",
          newTarget: {
            draftId: "draft-pinned-web",
            threadId: ThreadId.make("draft-pinned-web"),
            environmentId: envLaptop,
            projectId: projectA,
            createdAt: "2026-12-20T00:00:00.000Z",
            envMode: "local",
            branch: null,
            worktreePath: null,
            startFromOrigin: false,
          },
          prompt: "Plain remote edit",
          attachments: [],
        },
      },
    ]);

    const cleared = appAtomRegistry.get(composerDraftsAtom)[mobileKey]!;
    expect(cleared.text).toBe("Plain remote edit");
    expect(cleared.modelSelection).toBeUndefined();
    expect(cleared.runtimeMode).toBeUndefined();
    expect(cleared.interactionMode).toBeUndefined();
  });

  it("publishes an executed tombstone with promotedTo on React Native new-task delivery and preserves newer revisions", async () => {
    const serverConfig = {
      environment: {
        environmentId: envLaptop,
        capabilities: { composerDraftSync: true },
      },
      settings: DEFAULT_SERVER_SETTINGS,
    } as unknown as ServerConfig;
    const draftId = "draft-rn-promote";
    const draftKey = newThreadDraftKey(draftId);
    const mobileKey = newTaskDraftKey(draftId);
    const launchedThreadId = ThreadId.make("thread-launched-from-rn");
    const v1Record: SyncedComposerDraftRecord = {
      draftKey,
      kind: "new",
      environmentId: envLaptop,
      threadId: ThreadId.make(draftId),
      updatedAtMs: 1_000,
      originClientId: "web:1",
      deletedAtMs: null,
      deletedReason: null,
      payload: {
        kind: "new",
        newTarget: {
          draftId,
          threadId: ThreadId.make(draftId),
          environmentId: envLaptop,
          projectId: projectA,
          createdAt: "2026-12-20T00:00:00.000Z",
          envMode: "local",
          branch: null,
          worktreePath: null,
          startFromOrigin: false,
        },
        prompt: "Draft created on web",
        attachments: [],
      },
    };

    appAtomRegistry.set(mockState.serverConfigsAtom, new Map([[envLaptop, serverConfig]]));
    appAtomRegistry.set(mockState.catalogValueAtom, { entries: new Map([[envLaptop, {}]]) });
    appAtomRegistry.set(mockState.catalogStateAtom, AsyncResult.success({ phase: "connected" }));
    appAtomRegistry.set(
      mockState.draftsLiveAtom,
      AsyncResult.success({
        initialized: true,
        revision: 1,
        records: new Map<SyncedComposerDraftKey, SyncedComposerDraftRecord>([[draftKey, v1Record]]),
      }),
    );

    const stop = installComposerDraftSync();
    try {
      await vi.waitFor(() => {
        expect(appAtomRegistry.get(composerDraftsAtom)[mobileKey]?.text).toBe(
          "Draft created on web",
        );
      });

      // Queueing clears the local draft without publishing an unpromoted "deleted" tombstone.
      runWithMobileComposerDraftSyncSuppressed(() => {
        notifyMobileDraftPendingSend(mobileKey);
        clearComposerDraftContent(mobileKey, {
          clearModelSelection: true,
          clearWorkspaceSelection: true,
          deferAttachmentCleanup: true,
        });
      });
      expect(
        mockState.syncCalls.flatMap((call) =>
          call.input.records.filter(
            (record) => record.draftKey === draftKey && record.deletedAtMs !== null,
          ),
        ),
      ).toHaveLength(0);

      // Completing launch publishes an "executed" tombstone carrying the actual launched threadId.
      notifyMobileNewDraftExecuted({
        draftKey,
        environmentId: envLaptop,
        threadId: launchedThreadId,
        expectedMaxUpdatedAtMs: 1_000,
      });

      const executedTombstones = mockState.syncCalls.flatMap((call) =>
        call.input.records.filter(
          (record) => record.draftKey === draftKey && record.deletedReason === "executed",
        ),
      );
      expect(executedTombstones).toHaveLength(1);
      expect(executedTombstones[0]?.promotedTo).toEqual({
        environmentId: envLaptop,
        threadId: launchedThreadId,
      });

      // A stale execution notification must not tombstone a newer synchronized revision.
      const v2Record: SyncedComposerDraftRecord = {
        ...v1Record,
        updatedAtMs: 2_000,
        originClientId: "web:2",
        payload: {
          ...v1Record.payload!,
          prompt: "Updated after submit",
        },
      };
      appAtomRegistry.set(
        mockState.draftsLiveAtom,
        AsyncResult.success({
          initialized: true,
          revision: 2,
          records: new Map<SyncedComposerDraftKey, SyncedComposerDraftRecord>([
            [draftKey, v2Record],
          ]),
        }),
      );
      mockState.syncCalls.length = 0;
      notifyMobileNewDraftExecuted({
        draftKey,
        environmentId: envLaptop,
        threadId: launchedThreadId,
        expectedMaxUpdatedAtMs: 1_000,
      });
      expect(
        mockState.syncCalls.flatMap((call) =>
          call.input.records.filter(
            (record) => record.draftKey === draftKey && record.deletedAtMs !== null,
          ),
        ),
      ).toHaveLength(0);
    } finally {
      stop();
    }
  });

  it("rebinds inline attachment context records between composer-local and uploaded ids across sync", () => {
    const threadKey = scopedThreadKey(scopeThreadRef(envLaptop, threadA));
    const draftKey = existingThreadDraftKey(envLaptop, threadA);
    const serialized = serializeMobileDraft(threadKey, {
      text: "Check attached file",
      attachments: [
        {
          type: "file",
          id: "local-pdf-1",
          name: "spec.pdf",
          mimeType: "application/pdf",
          sizeBytes: 1024,
          fileUri: "file:///documents/spec.pdf",
          uploadedAttachmentId: "uploaded-pdf-1",
          uploadEnvironmentId: envLaptop,
        },
      ],
      context: {
        version: 1,
        records: [
          {
            version: 1,
            kind: "file",
            contextId: ComposerContextId.make("file_local-pdf-1"),
            label: "spec.pdf",
            attachmentId: "local-pdf-1",
            name: "spec.pdf",
            mimeType: "application/pdf",
            sizeBytes: 1024,
          },
        ],
      },
    });

    expect(serialized?.payload.context?.records).toEqual([
      expect.objectContaining({
        kind: "file",
        attachmentId: "uploaded-pdf-1",
      }),
    ]);

    applyRemoteComposerDraftRecordsToMobileStore([
      {
        draftKey,
        kind: "thread",
        environmentId: envLaptop,
        threadId: threadA,
        updatedAtMs: 5_000,
        originClientId: "web:1",
        deletedAtMs: null,
        deletedReason: null,
        payload: serialized!.payload,
      },
    ]);

    const hydrated = appAtomRegistry.get(composerDraftsAtom)[threadKey];
    expect(hydrated?.context?.records).toEqual([
      expect.objectContaining({
        kind: "file",
        attachmentId: "local-pdf-1",
      }),
    ]);
  });
});
