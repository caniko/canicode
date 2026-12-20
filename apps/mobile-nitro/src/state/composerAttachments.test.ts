import { EnvironmentId } from "@t3tools/contracts";
import type * as SharedAttachments from "@t3tools/client-runtime/state/attachments";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  mint: vi.fn(),
  verify: vi.fn(),
  upload: vi.fn(),
  uploadWithResponse: vi.fn(),
  pickDocuments: vi.fn(),
  pickMedia: vi.fn(),
  importAttachmentFiles: vi.fn(),
  previewCacheFiles: vi.fn(),
  openCacheFile: vi.fn(),
}));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "android" } }));
vi.mock("app-t3uikit", () => ({
  T3UIKit: class {
    pickDocuments = native.pickDocuments;
    pickMedia = native.pickMedia;
    importAttachmentFiles = native.importAttachmentFiles;
    previewCacheFiles = native.previewCacheFiles;
    openCacheFile = native.openCacheFile;
  },
}));
vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "local-jxl",
  t3Platform: () => ({
    uploadCacheFile: native.upload,
    uploadCacheFileWithResponse: native.uploadWithResponse,
    cancelUpload: vi.fn(),
    removeCacheFiles: async () => {},
  }),
}));
vi.mock("../connection/runtime.ts", () => ({ connectionAtomRuntime: {} }));
vi.mock("../ui/uikit.ts", () => ({ showAlert: vi.fn() }));
vi.mock("./assets.ts", () => ({ assetEnvironment: {} }));
vi.mock("@t3tools/client-runtime/state/attachments", async (load) => {
  const shared = await load<typeof SharedAttachments>();
  return {
    ...shared,
    createAttachmentEnvironmentAtoms: () => ({ createUploadUrl: { run: native.mint } }),
    verifyPersistedAttachmentUpload: native.verify,
  };
});
vi.mock("./server.ts", () => {
  const connection = Atom.make(Option.some({ httpBaseUrl: "https://server.example" }));
  return {
    environmentSession: {
      preparedConnectionValueAtom: () => connection,
      sessionStateAtom: () => connection,
    },
    sessionHasScope: () => true,
    readEnvironmentScope: () => true,
    serverEnvironment: { configValueAtom: (id: EnvironmentId) => configs(id) },
  };
});

import {
  addPastedImages,
  clearDraftAttachments,
  pickDraftAttachments,
  previewDraftAttachments,
  readDraftAttachments,
  restoreDraftAttachments,
  takeDraftAttachments,
  uploadAttachmentsForSend,
  type DraftAttachment,
} from "./composerAttachments.ts";
import { appAtomRegistry } from "./registry.ts";

const configs = Atom.family((_id: EnvironmentId) => Atom.make<object | null>(null));
const first = EnvironmentId.make("first");
const second = EnvironmentId.make("second");
const source = {
  id: "local-jxl",
  kind: "file",
  name: "art.JXL",
  path: "composer/art.JXL",
  thumbnailPath: "",
  mimeType: "application/octet-stream",
  sizeBytes: 11,
  width: 0,
  height: 0,
} satisfies DraftAttachment;

function png(id: string) {
  return { type: "image", id, name: "art.png", mimeType: "image/png", sizeBytes: 400 } as const;
}

describe("Android composer JPEG XL uploads", () => {
  it("keeps the canonical PNG across failed send, replaces it on expiry, and falls back on a different host", async () => {
    const config = (normalized: boolean) => ({
      environment: {
        capabilities: {
          ...(!normalized ? { fileAttachments: { maxUploadBytes: 11 } } : {}),
          ...(normalized
            ? { normalizedImageUploads: { mimeTypes: ["image/jxl"], maxUploadBytes: 11 } }
            : {}),
        },
      },
    });
    appAtomRegistry.set(configs(first), config(true));
    appAtomRegistry.set(configs(second), config(false));
    let next = 0;
    native.mint.mockImplementation(() => {
      const attachmentId = `pending-${++next}`;
      return Effect.succeed({
        attachmentId,
        relativeUrl: `/api/attachments/upload/${attachmentId}`,
        expiresAt: 1,
      });
    });
    native.verify.mockReturnValue(Effect.succeed({ status: "verified" }));
    native.uploadWithResponse.mockImplementation(async (_id: string, url: string) => ({
      status: 200,
      body: JSON.stringify({ attachment: png(url.split("/").at(-1)!) }),
    }));
    native.upload.mockResolvedValue(204);

    native.pickDocuments.mockResolvedValue({
      failedNames: [],
      attachments: [
        source,
        {
          ...source,
          name: "unrelated.txt",
          path: "composer/unrelated.txt",
          mimeType: "text/plain",
        },
      ],
    });
    await pickDraftAttachments({ key: "draft", environmentId: first, source: "files" });
    expect(readDraftAttachments("draft")).toEqual([expect.objectContaining({ name: source.name })]);
    const release = takeDraftAttachments("draft", first, [source]);
    try {
      expect(await uploadAttachmentsForSend(first, [source])).toMatchObject({
        _tag: "Ready",
        references: [png("pending-1")],
      });
      restoreDraftAttachments("draft", first, [source]);
    } finally {
      release();
    }
    const restored = readDraftAttachments("draft");
    expect(restored).toEqual([
      { ...source, normalizedUpload: { environmentId: first, descriptor: png("pending-1") } },
    ]);
    expect(await uploadAttachmentsForSend(first, restored)).toMatchObject({
      _tag: "Ready",
      references: [png("pending-1")],
    });
    expect(native.uploadWithResponse).toHaveBeenCalledTimes(1);

    native.verify.mockReturnValue(Effect.succeed({ status: "missing" }));
    expect(await uploadAttachmentsForSend(first, restored)).toMatchObject({
      _tag: "Ready",
      references: [png("pending-2")],
    });
    const reuploaded = readDraftAttachments("draft");
    expect(reuploaded[0]?.normalizedUpload?.descriptor).toEqual(png("pending-2"));
    restoreDraftAttachments("draft", second, reuploaded);
    expect(readDraftAttachments("draft")).toEqual([source]);
    expect(await uploadAttachmentsForSend(second, readDraftAttachments("draft"))).toMatchObject({
      _tag: "Ready",
      references: [{ type: "file", id: "pending-3", name: source.name, mimeType: source.mimeType }],
    });
    expect(native.uploadWithResponse).toHaveBeenCalledTimes(2);
    expect(native.upload).toHaveBeenCalledTimes(1);
    clearDraftAttachments("draft", second);
  });

  it("admits raw JPEG XL from paste and photos only on a normalization-capable host, independently of video intake", async () => {
    const normalized = EnvironmentId.make("normalized-images-only");
    const filesOnly = EnvironmentId.make("files-only");
    appAtomRegistry.set(configs(normalized), {
      environment: {
        capabilities: { normalizedImageUploads: { mimeTypes: ["image/jxl"], maxUploadBytes: 11 } },
      },
    });
    appAtomRegistry.set(configs(filesOnly), {
      environment: { capabilities: { fileAttachments: { maxUploadBytes: 11 } } },
    });
    const { id: _id, ...jxl } = { ...source, mimeType: "image/jxl" };
    const importJxl = ({ allowRawJxl }: { allowRawJxl: boolean }) =>
      allowRawJxl
        ? { attachments: [jxl], failedNames: [] }
        : { attachments: [], failedNames: [jxl.name] };
    native.mint.mockReturnValue(
      Effect.succeed({ attachmentId: "intake", relativeUrl: "/upload/intake", expiresAt: 1 }),
    );
    native.uploadWithResponse.mockResolvedValue({
      status: 200,
      body: JSON.stringify({ attachment: png("intake") }),
    });
    native.importAttachmentFiles.mockImplementation(async (_files, options) => importJxl(options));
    native.pickMedia.mockImplementation(async (options) => importJxl(options));

    await addPastedImages({ key: "paste-jxl", environmentId: normalized, fileURLs: [jxl.path] });
    await pickDraftAttachments({ key: "photo-jxl", environmentId: normalized, source: "media" });
    await addPastedImages({
      key: "paste-unsupported",
      environmentId: filesOnly,
      fileURLs: [jxl.path],
    });
    await pickDraftAttachments({
      key: "photo-unsupported",
      environmentId: filesOnly,
      source: "media",
    });

    expect(native.importAttachmentFiles).toHaveBeenNthCalledWith(
      1,
      [jxl.path],
      expect.objectContaining({ maxFileBytes: 0, maxNormalizedImageBytes: 11 }),
    );
    expect(native.pickMedia).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ maxFileBytes: 11, maxNormalizedImageBytes: 0 }),
    );
    expect(readDraftAttachments("paste-jxl")).toMatchObject([{ ...jxl, id: source.id }]);
    expect(readDraftAttachments("photo-jxl")).toMatchObject([{ ...jxl, id: source.id }]);
    expect(readDraftAttachments("paste-unsupported")).toEqual([]);
    expect(readDraftAttachments("photo-unsupported")).toEqual([]);
    clearDraftAttachments("paste-jxl", normalized);
    clearDraftAttachments("photo-jxl", normalized);
  });

  it("keeps raw JPEG XL out of Android's local Next/Previous gallery", () => {
    const localPng = {
      ...source,
      ...png("local-png"),
      kind: "image",
      path: "composer/one.png",
    } as const;
    const nextPng = { ...localPng, id: "next-png", name: "next.png", path: "composer/next.png" };
    const canonical = png("canonical");
    const jxl = { ...source, normalizedUpload: { environmentId: first, descriptor: canonical } };
    const draft = [localPng, jxl, nextPng];
    const openUploaded = vi.fn();

    previewDraftAttachments(draft, localPng.id, first, openUploaded);
    expect(native.previewCacheFiles).toHaveBeenCalledExactlyOnceWith(
      [localPng.path, nextPng.path],
      [localPng.name, nextPng.name],
      0,
    );
    previewDraftAttachments(draft, jxl.id, first, openUploaded);
    expect(openUploaded).toHaveBeenCalledExactlyOnceWith(canonical, [canonical]);
    previewDraftAttachments(draft, jxl.id, second, openUploaded);
    expect(native.openCacheFile).toHaveBeenCalledExactlyOnceWith(jxl.path, jxl.name);
    expect(native.previewCacheFiles).toHaveBeenCalledTimes(1);

    const syncedPng = {
      ...localPng,
      id: "synced-png",
      path: "",
      thumbnailPath: "",
      uploadedAttachmentId: "pending-synced-png",
      uploadEnvironmentId: first,
    };
    const openSynced = vi.fn();
    previewDraftAttachments([syncedPng], syncedPng.id, first, openSynced);
    expect(openSynced).toHaveBeenCalledExactlyOnceWith(
      {
        type: "image",
        id: "pending-synced-png",
        name: syncedPng.name,
        mimeType: syncedPng.mimeType,
        sizeBytes: syncedPng.sizeBytes,
      },
      [
        {
          type: "image",
          id: "pending-synced-png",
          name: syncedPng.name,
          mimeType: syncedPng.mimeType,
          sizeBytes: syncedPng.sizeBytes,
        },
      ],
    );

    const syncedPdf = {
      ...localPng,
      id: "synced-pdf",
      kind: "file" as const,
      name: "spec.pdf",
      mimeType: "application/pdf",
      path: "",
      thumbnailPath: "",
      uploadedAttachmentId: "pending-synced-pdf",
      uploadEnvironmentId: first,
    };
    const openSyncedPdf = vi.fn();
    previewDraftAttachments([syncedPdf], syncedPdf.id, first, openSyncedPdf);
    expect(openSyncedPdf).toHaveBeenCalledExactlyOnceWith(
      {
        type: "file",
        id: "pending-synced-pdf",
        name: "spec.pdf",
        mimeType: "application/pdf",
        sizeBytes: syncedPdf.sizeBytes,
      },
      [
        {
          type: "file",
          id: "pending-synced-pdf",
          name: "spec.pdf",
          mimeType: "application/pdf",
          sizeBytes: syncedPdf.sizeBytes,
        },
      ],
    );
    expect(native.previewCacheFiles).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["JPEG XL", 2],
    ["PNG", 3],
  ] as const)("limits three simultaneous %s uploads to %i", async (format, limit) => {
    const normalized = format === "JPEG XL";
    const environmentId = EnvironmentId.make(`concurrency-${format}`);
    const key = `draft-${format}`;
    appAtomRegistry.set(configs(environmentId), {
      environment: {
        capabilities: { normalizedImageUploads: { mimeTypes: ["image/jxl"], maxUploadBytes: 11 } },
      },
    });
    const attachments: DraftAttachment[] = Array.from({ length: 3 }, (_, index) =>
      normalized
        ? { ...source, id: `source-${index}` }
        : { ...source, ...png(`source-${index}`), kind: "image", path: `composer/${index}.png` },
    );
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;
    let minted = 0;
    const track = async () => {
      peak = Math.max(peak, ++active);
      if (active >= limit) started.resolve();
      await finish.promise;
      active--;
    };
    native.mint.mockImplementation(() => {
      const attachmentId = `concurrency-${++minted}`;
      return Effect.succeed({ attachmentId, relativeUrl: `/upload/${attachmentId}`, expiresAt: 1 });
    });
    native.verify.mockReturnValue(Effect.succeed({ status: "verified" }));
    native.upload.mockImplementation(async () => {
      await track();
      return 204;
    });
    native.uploadWithResponse.mockImplementation(async (_id: string, url: string) => {
      await track();
      return { status: 200, body: JSON.stringify({ attachment: png(url.split("/").at(-1)!) }) };
    });

    restoreDraftAttachments(key, environmentId, attachments);
    const send = uploadAttachmentsForSend(environmentId, attachments);
    try {
      await started.promise;
      expect(minted).toBe(limit);
      finish.resolve();
      expect(await send).toMatchObject({
        _tag: "Ready",
        references: ["concurrency-1", "concurrency-2", "concurrency-3"].map((id) => ({ id })),
      });
      expect(peak).toBe(limit);
    } finally {
      finish.resolve();
      await send;
      clearDraftAttachments(key, environmentId);
    }
  });

  it("preserves a newer remote replacement attachment sharing the same id when taking send ownership", () => {
    const key = "thread:first:replace-race";
    const submitted: DraftAttachment = {
      ...source,
      id: "shared-img-1",
      kind: "image",
      path: "",
      name: "v1.png",
      mimeType: "image/png",
      sizeBytes: 100,
      uploadedAttachmentId: "att-v1",
      uploadEnvironmentId: first,
    };
    const replacement: DraftAttachment = {
      ...submitted,
      name: "v2.png",
      sizeBytes: 200,
      uploadedAttachmentId: "att-v2",
    };
    const unchanged: DraftAttachment = {
      ...submitted,
      id: "unchanged-img-2",
      uploadedAttachmentId: "att-unchanged",
    };

    restoreDraftAttachments(key, first, [replacement, unchanged]);
    const release = takeDraftAttachments(
      key,
      first,
      [submitted, unchanged],
      new Map([
        [submitted.id, "att-v1"],
        [unchanged.id, "att-unchanged"],
      ]),
    );
    try {
      expect(readDraftAttachments(key)).toEqual([replacement]);
    } finally {
      release();
      clearDraftAttachments(key, first);
    }
  });
});
