import {
  CommandId,
  ComposerContextId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  upload: vi.fn(),
  write: vi.fn(),
  start: vi.fn(),
  discard: vi.fn(),
}));
vi.mock("../platform/native.ts", () => ({
  t3Platform: () => ({ readCacheFile: async () => undefined, writeCacheFile: harness.write }),
}));
vi.mock("./composerAttachments.ts", () => ({
  discardAttachmentFiles: harness.discard,
  uploadAttachmentsForSend: harness.upload,
}));
vi.mock("./environments.ts", async () => {
  const { Atom } = await import("effect/reactivity");
  const status = Atom.make("live");
  return { environmentShell: { statusAtom: () => status } };
});
vi.mock("./server.ts", async () => {
  const { Atom } = await import("effect/reactivity");
  const session = Atom.make(true);
  return { environmentSession: { sessionStateAtom: () => session }, sessionHasScope: () => true };
});
vi.mock("./threadList.ts", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    workspaceConnections: {
      environmentsAtom: Atom.make([{ environmentId: "host", connectionState: "connected" }]),
    },
  };
});
vi.mock("./threads.ts", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentThreadShells: { threadShellsAtom: Atom.make([]) },
    threadEnvironment: { startTurn: { run: harness.start } },
  };
});
vi.mock("./vcs.ts", () => ({ gitEnvironment: {} }));

import { appAtomRegistry } from "./registry.ts";
import { enqueueNewChat, threadOutboxAtom, type QueuedNewChat } from "./threadOutbox.ts";

it("hands a send back to the composer when the normalized attachment cannot be saved", async () => {
  const attachment = {
    id: "local",
    kind: "file",
    path: "composer/art.jxl",
    name: "art.jxl",
    mimeType: "image/jxl",
    sizeBytes: 11,
    width: 0,
    height: 0,
    thumbnailPath: "",
  } as const;
  const chat: QueuedNewChat = {
    environmentId: EnvironmentId.make("host"),
    threadId: ThreadId.make("thread"),
    messageId: MessageId.make("message"),
    commandId: CommandId.make("command"),
    projectId: ProjectId.make("project"),
    projectTitle: "Project",
    projectCwd: "/repo",
    title: "Describe the image",
    text: "Describe the image",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceMode: "local",
    branch: null,
    startFromOrigin: false,
    attachments: [attachment],
    createdAt: "2026-09-05T00:00:00.000Z",
  };
  const descriptor = {
    type: "image",
    id: "canonical",
    name: "art.png",
    mimeType: "image/png",
    sizeBytes: 400,
  };
  harness.upload.mockResolvedValueOnce({
    _tag: "Ready",
    references: [descriptor],
    draftAttachments: [
      { ...attachment, normalizedUpload: { descriptor, environmentId: chat.environmentId } },
    ],
  });
  const removed = Promise.withResolvers<string>();
  harness.write
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("Disk is full"))
    .mockImplementationOnce(async (_path, contents: string) => removed.resolve(contents));

  await expect(enqueueNewChat(chat)).resolves.toMatchObject({ _tag: "Failed" });
  expect(await removed.promise).toBe('{"chats":[]}');
  expect(appAtomRegistry.get(threadOutboxAtom)).toEqual([]);
  expect(harness.start).not.toHaveBeenCalled();
  expect(harness.discard).not.toHaveBeenCalled();
});

it("rebinds attachment context records to uploaded references when delivering a queued new chat", async () => {
  const attachment = {
    id: "local-pdf",
    kind: "file",
    path: "",
    name: "spec.pdf",
    mimeType: "application/pdf",
    sizeBytes: 128,
    width: 0,
    height: 0,
    thumbnailPath: "",
    uploadedAttachmentId: "srv-pdf-1",
    uploadEnvironmentId: EnvironmentId.make("host"),
  } as const;
  const chat: QueuedNewChat = {
    environmentId: EnvironmentId.make("host"),
    threadId: ThreadId.make("thread-rebind"),
    messageId: MessageId.make("message-rebind"),
    commandId: CommandId.make("command-rebind"),
    projectId: ProjectId.make("project"),
    projectTitle: "Project",
    projectCwd: "/repo",
    title: "Inspect spec",
    text: "Inspect spec",
    context: {
      version: 1,
      records: [
        {
          version: 1,
          kind: "file",
          contextId: ComposerContextId.make("file_local-pdf"),
          label: "spec.pdf",
          attachmentId: "local-pdf",
          name: "spec.pdf",
          mimeType: "application/pdf",
          sizeBytes: 128,
        },
      ],
    },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceMode: "local",
    branch: null,
    startFromOrigin: false,
    attachments: [attachment],
    createdAt: "2026-09-05T00:00:00.000Z",
  };
  harness.upload.mockResolvedValueOnce({
    _tag: "Ready",
    references: [
      {
        type: "file",
        id: "srv-pdf-1",
        name: "spec.pdf",
        mimeType: "application/pdf",
        sizeBytes: 128,
      },
    ],
    draftAttachments: [attachment],
  });
  harness.write.mockResolvedValue(undefined);
  harness.start.mockReturnValueOnce(Effect.succeed({}));

  await expect(enqueueNewChat(chat)).resolves.toEqual({ _tag: "Delivered" });
  expect(harness.start).toHaveBeenCalledWith(
    appAtomRegistry,
    expect.objectContaining({
      input: expect.objectContaining({
        message: expect.objectContaining({
          context: {
            version: 1,
            records: [
              expect.objectContaining({
                kind: "file",
                attachmentId: "srv-pdf-1",
              }),
            ],
          },
        }),
      }),
    }),
  );
});
