import { describe, expect, it, vi } from "vite-plus/test";
import { ComposerContextId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { DraftComposerAttachment } from "./composerImages";
import { composerImageGallery, composerPdfPreviewSource } from "./composerImageGallery";
import { contextFilePreviewSource, contextImageGallery } from "./contextImageGallery";
import { messageImageGallery } from "../features/threads/messageImageGallery";
import { filePreviewGallery, filePreviewKey } from "./filePreviewGallery";
import { composerVideoPreviewSource } from "./videoPreviewSource";
vi.mock("./uuid", () => ({}));

describe("image preview groups", () => {
  it.each([true])(
    "keeps one entry per image through upload and delivery (file: %s)",
    (fileBacked) => {
      const environmentId = EnvironmentId.make("test");
      const context = { environmentId, threadId: ThreadId.make("thread"), workspaceRoot: null };
      const attachments: DraftComposerAttachment[] = ["a", "b"].map((id) => ({
        id,
        type: "image",
        name: `${id}.png`,
        mimeType: "image/png",
        sizeBytes: 3,
        previewUri: `data:image/png;base64,${id}`,
        ...(fileBacked ? { fileUri: `file:///documents/${id}.png` } : {}),
      }));
      const delivered = (id: string) =>
        messageImageGallery(
          {
            text: "",
            attachments: [
              {
                type: "image",
                id: `uploaded-${id}`,
                name: `${id}.png`,
                mimeType: "image/png",
                sizeBytes: 3,
              },
            ],
          },
          context,
        )[0]!;
      const local = composerImageGallery(attachments, environmentId);
      const uploading = composerImageGallery(
        [{ ...attachments[0]!, uploadedAttachmentId: "uploaded-a" }, attachments[1]!],
        environmentId,
      );
      const uploaded = composerImageGallery(
        attachments.map((attachment) => ({
          ...attachment,
          uploadedAttachmentId: `uploaded-${attachment.id}`,
        })),
        environmentId,
      );
      for (const [selected, gallery] of [
        [local[0]!, local],
        [delivered("a"), uploading],
        [uploading[1]!, uploading],
        [delivered("a"), uploaded],
        [delivered("a"), [...uploaded, delivered("a"), delivered("b")]],
        [delivered("a"), [delivered("a"), delivered("b")]],
      ] as const) {
        const result = filePreviewGallery(selected, gallery);
        expect(result).toHaveLength(2);
        expect(result.map(filePreviewKey)).toEqual([...new Set(gallery.map(filePreviewKey))]);
      }
      expect(composerImageGallery(attachments)).toEqual(local);
    },
  );

  it("gives every remote image page its own media actions", () => {
    const environmentId = EnvironmentId.make("test");
    const ids = ["a", "b"];
    const galleries = [
      messageImageGallery(
        {
          text: "",
          attachments: ids.map((id) => ({
            type: "image" as const,
            id: `uploaded-${id}`,
            name: `${id}.png`,
            mimeType: "image/png",
            sizeBytes: 3,
          })),
        },
        { environmentId, threadId: ThreadId.make("thread"), workspaceRoot: null },
      ),
      composerImageGallery(
        ids.map((id) => ({
          id,
          type: "image",
          name: `${id}.png`,
          mimeType: "image/png",
          sizeBytes: 3,
          previewUri: `data:image/png;base64,${id}`,
          uploadedAttachmentId: `uploaded-${id}`,
        })),
        environmentId,
      ),
      contextImageGallery(
        ids.map((id) => ({
          version: 1,
          kind: "image",
          contextId: ComposerContextId.make(`context-${id}`),
          label: `Screenshot ${id}`,
          attachmentId: `uploaded-${id}`,
          name: `${id}.png`,
          mimeType: "image/png",
          sizeBytes: 3,
        })),
        [],
        environmentId,
      ),
    ];

    for (const gallery of galleries) {
      expect(filePreviewGallery(gallery[0]!, gallery)[1]?.actionsSource).toEqual({
        name: "b.png",
        mimeType: "image/png",
        environmentId,
        resource: {
          _tag: "attachment",
          attachmentId: "uploaded-b",
          fileName: "b.png",
          mimeType: "image/png",
        },
      });
    }
  });

  it("resolves synced remote-only PDFs, videos, and context files from uploaded references", () => {
    const environmentId = EnvironmentId.make("env-remote");
    const syncedPdf = {
      id: "draft-pdf-1",
      type: "file" as const,
      name: "spec.pdf",
      mimeType: "application/pdf",
      sizeBytes: 2048,
      fileUri: "",
      uploadedAttachmentId: "srv-pdf-1",
      uploadEnvironmentId: environmentId,
    };
    const syncedVideo = {
      id: "draft-vid-1",
      type: "file" as const,
      name: "demo.mp4",
      mimeType: "video/mp4",
      sizeBytes: 4096,
      fileUri: "",
      uploadedAttachmentId: "srv-vid-1",
      uploadEnvironmentId: environmentId,
    };

    expect(composerPdfPreviewSource(syncedPdf, environmentId, "draft-file:draft-pdf-1")).toEqual({
      kind: "pdf",
      name: "spec.pdf",
      mimeType: "application/pdf",
      environmentId,
      resource: {
        _tag: "attachment",
        attachmentId: "srv-pdf-1",
        fileName: "spec.pdf",
        mimeType: "application/pdf",
      },
      sourceIdentifier: "draft-file:draft-pdf-1",
      actionsSource: {
        name: "spec.pdf",
        mimeType: "application/pdf",
        environmentId,
        resource: {
          _tag: "attachment",
          attachmentId: "srv-pdf-1",
          fileName: "spec.pdf",
          mimeType: "application/pdf",
        },
        sourceIdentifier: "draft-file:draft-pdf-1",
      },
    });

    expect(composerVideoPreviewSource(syncedVideo, environmentId, "draft:draft-vid-1")).toEqual({
      type: "media",
      name: "demo.mp4",
      mimeType: "video/mp4",
      sourceIdentifier: "draft:draft-vid-1",
      environmentId,
      resource: {
        _tag: "attachment",
        attachmentId: "srv-vid-1",
        fileName: "demo.mp4",
        mimeType: "video/mp4",
      },
      actionsSource: {
        name: "demo.mp4",
        mimeType: "video/mp4",
        sourceIdentifier: "draft:draft-vid-1",
        environmentId,
        resource: {
          _tag: "attachment",
          attachmentId: "srv-vid-1",
          fileName: "demo.mp4",
          mimeType: "video/mp4",
        },
      },
    });

    const localPdf = { ...syncedPdf, fileUri: "file:///documents/spec.pdf" };
    expect(composerPdfPreviewSource(localPdf, environmentId, "draft-file:draft-pdf-1")).toEqual({
      kind: "pdf",
      name: "spec.pdf",
      mimeType: "application/pdf",
      attachment: localPdf,
      sourceIdentifier: "draft-file:draft-pdf-1",
    });
    const localVideo = { ...syncedVideo, fileUri: "file:///documents/demo.mp4" };
    expect(composerVideoPreviewSource(localVideo, environmentId, "draft:draft-vid-1")).toEqual({
      type: "local",
      attachment: localVideo,
      sourceIdentifier: "draft:draft-vid-1",
    });

    expect(
      contextFilePreviewSource(
        {
          version: 1,
          kind: "file",
          contextId: ComposerContextId.make("file_draft-pdf-1"),
          label: "spec.pdf",
          attachmentId: "draft-pdf-1",
          name: "spec.pdf",
          mimeType: "application/pdf",
          sizeBytes: 2048,
        },
        syncedPdf,
        environmentId,
      ),
    ).toEqual({
      kind: "pdf",
      name: "spec.pdf",
      environmentId,
      resource: {
        _tag: "attachment",
        attachmentId: "srv-pdf-1",
        fileName: "spec.pdf",
        mimeType: "application/pdf",
      },
      actionsSource: {
        name: "spec.pdf",
        mimeType: "application/pdf",
        environmentId,
        resource: {
          _tag: "attachment",
          attachmentId: "srv-pdf-1",
          fileName: "spec.pdf",
          mimeType: "application/pdf",
        },
      },
    });
  });
});
