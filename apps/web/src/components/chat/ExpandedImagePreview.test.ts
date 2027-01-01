import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ComposerImageAttachment } from "../../composerDraftStore";
import { buildExpandedImagePreview, expandedImageKey } from "./ExpandedImagePreview";

const envId = EnvironmentId.make("env-remote");

function makeImage(overrides: Partial<ComposerImageAttachment> = {}): ComposerImageAttachment {
  return {
    type: "image",
    id: "synced-img-1",
    name: "screenshot.png",
    mimeType: "image/png",
    sizeBytes: 2048,
    previewUrl: "",
    file: null,
    ...overrides,
  };
}
describe("buildExpandedImagePreview", () => {
  it("builds a remote asset preview for synchronized web images without local bytes", () => {
    const remote = makeImage({
      uploadedAttachmentId: "srv-img-1",
      uploadEnvironmentId: envId,
    });
    const preview = buildExpandedImagePreview([remote], remote.id);
    expect(preview).toEqual({
      index: 0,
      images: [
        {
          src: null,
          name: "screenshot.png",
          mimeType: "image/png",
          actionsSource: {
            kind: "image",
            name: "screenshot.png",
            src: null,
            asset: {
              environmentId: envId,
              resource: {
                _tag: "attachment",
                attachmentId: "srv-img-1",
                fileName: "screenshot.png",
                mimeType: "image/png",
              },
            },
          },
        },
      ],
    });
    expect(expandedImageKey(preview!)).toContain("srv-img-1");
  });
  it("includes both local and synchronized images in the expanded gallery and skips unuploaded placeholders", () => {
    const local = makeImage({
      id: "local-img",
      name: "local.png",
      previewUrl: "blob:local-preview",
    });
    const remote = makeImage({
      id: "remote-img",
      name: "remote.png",
      uploadedAttachmentId: "srv-remote-img",
      uploadEnvironmentId: envId,
    });
    const missing = makeImage({
      id: "missing-img",
      name: "missing.png",
      previewUrl: "",
    });

    const preview = buildExpandedImagePreview([local, missing, remote], remote.id);
    expect(preview?.index).toBe(1);
    expect(preview?.images.map((item) => item.name)).toEqual(["local.png", "remote.png"]);
    expect(preview?.images[0]?.src).toBe("blob:local-preview");
    expect(preview?.images[1]?.src).toBeNull();
    expect(preview?.images[1]?.actionsSource?.asset?.resource).toEqual({
      _tag: "attachment",
      attachmentId: "srv-remote-img",
      fileName: "remote.png",
      mimeType: "image/png",
    });
    expect(buildExpandedImagePreview([missing], missing.id)).toBeNull();
  });
});
