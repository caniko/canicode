import {
  EnvironmentId,
  ProjectId,
  type SyncedComposerDraftRecord,
  ThreadId,
  existingThreadDraftKey,
  newThreadDraftKey,
} from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Schema from "effect/Schema";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  AppState: {
    addEventListener: () => ({ remove: () => {} }),
  },
}));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid-1" }));
vi.mock("../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("./server", () => ({ environmentServerConfigsAtom: {}, serverEnvironment: {} }));
vi.mock("./session", () => ({ environmentSession: {}, sessionHasScope: () => false }));
vi.mock("expo-file-system", () => ({
  Directory: vi.fn(),
  File: vi.fn(),
  Paths: { document: "" },
}));

import { DraftComposerAttachmentSchema } from "../lib/composer-image-schema";
import { appAtomRegistry } from "./atom-registry";
import { applyRemoteComposerDraftRecordsToMobileStore } from "./composer-draft-sync";
import { newTaskDraftKey } from "./new-task-draft-key";
import { composerDraftsAtom } from "./use-composer-drafts";

const envLaptop = EnvironmentId.make("env-laptop");
const projectA = ProjectId.make("proj-a");
const threadA = ThreadId.make("thread-a");
const decodeAttachment = Schema.decodeUnknownSync(DraftComposerAttachmentSchema);

beforeEach(() => {
  appAtomRegistry.set(composerDraftsAtom, {});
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
});
