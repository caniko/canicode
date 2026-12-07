import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ComposerAttachmentUploadState } from "./composerAttachmentUploadQueue";

const files = new Map<
  string,
  { base64: string; deleted: boolean; text?: string; mimeType?: string; size?: number }
>();

const manipulator = vi.hoisted(() => {
  const state = { sourceSize: { width: 0, height: 0 }, renderedBase64: "cmVuZGVyZWQ=" };
  const manipulate = vi.fn((source: string | { width: number; height: number }) => {
    let size = typeof source === "string" ? state.sourceSize : source;
    const context = {
      resize: vi.fn((next: { width: number; height: number }) => {
        size = next;
        return context;
      }),
      renderAsync: vi.fn(async () => ({
        ...size,
        release: vi.fn(),
        saveAsync: vi.fn(async (options: { format: string }) => {
          const uri = `file:///cache/rendered.${options.format}`;
          files.set(uri, { base64: state.renderedBase64, deleted: false });
          return { uri, base64: state.renderedBase64 };
        }),
      })),
    };
    return context;
  });
  return { state, manipulate };
});

const jxl = vi.hoisted(() => ({ platform: { OS: "ios" }, normalizeJpegXL: vi.fn() }));
vi.mock("react-native", () => ({ Platform: jxl.platform }));
vi.mock("expo", () => ({ requireNativeModule: () => ({ normalizeJpegXL: jxl.normalizeJpegXL }) }));

vi.mock("expo-image-manipulator", () => ({
  ImageManipulator: { manipulate: manipulator.manipulate },
  SaveFormat: { JPEG: "jpeg", PNG: "png" },
}));

vi.mock("expo-file-system", () => ({
  File: class {
    readonly uri: string;
    readonly name: string;
    readonly parentDirectory: { readonly uri: string };

    constructor(parent: string | { readonly uri: string }, name?: string) {
      const parentUri = typeof parent === "string" ? parent : parent.uri;
      this.uri = name ? `${parentUri}/${name}` : parentUri;
      this.name = name ?? this.uri.split("/").at(-1) ?? "file";
      this.parentDirectory = { uri: this.uri.slice(0, -(this.name.length + 1)) };
    }

    get exists(): boolean {
      return files.has(this.uri) && files.get(this.uri)?.deleted === false;
    }

    get type(): string {
      return files.get(this.uri)?.mimeType ?? "";
    }

    get size(): number | null {
      const entry = files.get(this.uri);
      if (!entry || entry.deleted) return null;
      return entry.size ?? Math.floor((entry.base64.replace(/=+$/, "").length * 3) / 4);
    }

    open() {
      const uri = this.uri;
      return {
        async readBytes(count: number): Promise<Uint8Array> {
          const entry = files.get(uri);
          if (!entry || entry.deleted) throw new Error("missing file");
          const decoded = Uint8Array.from(atob(entry.base64), (byte) => byte.charCodeAt(0));
          return decoded.subarray(0, count);
        },
        close() {},
      };
    }

    async copy(destination: { readonly uri: string }): Promise<void> {
      const entry = files.get(this.uri);
      if (!entry) throw new Error("missing file");
      files.set(destination.uri, { ...entry });
    }

    async base64(): Promise<string> {
      const entry = files.get(this.uri);
      if (!entry || entry.deleted) {
        throw new Error("missing file");
      }
      return entry.base64;
    }

    delete(): void {
      const entry = files.get(this.uri);
      if (entry) {
        entry.deleted = true;
      }
    }

    create(): void {
      files.set(this.uri, { base64: "", deleted: false });
    }

    write(text: string): void {
      files.set(this.uri, { base64: "", deleted: false, text });
    }

    moveSync(destination: { readonly uri: string }): void {
      const entry = files.get(this.uri);
      if (!entry) throw new Error("missing staged file");
      files.set(destination.uri, entry);
      files.delete(this.uri);
    }
  },
  Directory: class {
    readonly uri: string;

    constructor(parent: string, name: string) {
      this.uri = `${parent}/${name}`;
    }

    create(): void {}
  },
  FileMode: { ReadOnly: "r", WriteOnly: "w" },
  Paths: { document: "file:///documents" },
}));

vi.mock("expo-image-picker", () => ({
  UIImagePickerPreferredAssetRepresentationMode: { Current: "current" },
  launchImageLibraryAsync: vi.fn(),
}));

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digestStringAsync: async (_algorithm: string, data: string) => `sha256:${data}`,
}));

vi.mock("./uuid", () => ({
  uuidv4: () => "attachment-id",
}));

import { convertPastedImagesToAttachments } from "./composerImages";

const STORED = "file:///documents/t3-composer-attachments/attachment-id";

describe("native pasted image cleanup", () => {
  beforeEach(() => {
    files.clear();
    manipulator.state.renderedBase64 = "cmVuZGVyZWQ=";
  });

  it("preserves the reported image type of extensionless Android content URIs", async () => {
    const uri = "content://media/external/images/media/42";
    files.set(uri, { base64: "aGVsbG8=", deleted: false, mimeType: "image/jpeg" });

    const { attachments } = await convertPastedImagesToAttachments({
      uris: [uri],
      existingCount: 0,
    });

    expect(attachments).toEqual([
      expect.objectContaining({
        name: "pasted-image.jpeg",
        mimeType: "image/jpeg",
        fileUri: `${STORED}-pasted-image.jpeg`,
        previewUri: `${STORED}-pasted-image.jpeg`,
        contentDigest: "sha256:aGVsbG8=",
      }),
    ]);
    expect(attachments[0]).not.toHaveProperty("dataUrl");
    expect(files.get(`${STORED}-pasted-image.jpeg`)?.base64).toBe("aGVsbG8=");
    expect(files.get(uri)?.deleted).toBe(false);
  });

  it("renders unsupported images to JPEG and removes the cache file after attaching", async () => {
    const uri = "content://media/external/images/media/43";
    files.set(uri, { base64: "b3JpZ2luYWw=", deleted: false, mimeType: "image/heic" });
    manipulator.state.sourceSize = { width: 100, height: 100 };

    const { attachments } = await convertPastedImagesToAttachments({
      uris: [uri],
      existingCount: 0,
    });

    expect(attachments).toEqual([
      expect.objectContaining({
        name: "pasted-image.jpeg",
        mimeType: "image/jpeg",
        fileUri: `${STORED}-pasted-image.jpeg`,
      }),
    ]);
    expect(files.get(`${STORED}-pasted-image.jpeg`)?.base64).toBe("cmVuZGVyZWQ=");
    expect(files.get("file:///cache/rendered.jpeg")?.deleted).toBe(true);
    expect(files.get(uri)?.deleted).toBe(false);
  });

  it.each(["ios", "android"])("preserves JPEG XL paste metadata on %s", async (platform) => {
    jxl.platform.OS = platform;
    jxl.normalizeJpegXL.mockReset();
    const uri = "file:///tmp/t3-composer-paste/asset.JXL";
    const output = "file:///cache/normalized.jpg";
    files.set(uri, { base64: "/wpBQkM=", deleted: false, mimeType: "application/octet-stream" });
    files.set(output, { base64: "/9j/2Q==", deleted: false });
    jxl.normalizeJpegXL.mockResolvedValue(output);

    const result = await convertPastedImagesToAttachments({
      uris: [uri],
      previewNames: ["paste.JXL"],
    });
    if (platform === "ios") {
      expect(result).toEqual({
        attachments: [
          expect.objectContaining({
            name: "paste.jpg",
            mimeType: "image/jpeg",
            sizeBytes: 4,
            contentDigest: "sha256:/9j/2Q==",
          }),
        ],
        error: null,
      });
      expect(files.get(`${STORED}-paste.jpg`)?.base64).toBe("/9j/2Q==");
      expect(files.get(output)?.deleted).toBe(true);
    } else {
      expect(result).toEqual({ attachments: [], error: "Could not read a pasted image." });
      expect(jxl.normalizeJpegXL).not.toHaveBeenCalled();
    }
    expect(files.get(uri)?.deleted).toBe(true);
  });

  it("stages raw Android JPEG XL only within the server limit", async () => {
    jxl.platform.OS = "android";
    jxl.normalizeJpegXL.mockClear();
    const uri = "file:///cache/copy.jxl";
    files.set(uri, { base64: "/wpBQkM=", deleted: false, size: 12 * 1024 * 1024 });
    const result = await convertPastedImagesToAttachments({
      uris: [uri],
      maxNormalizedJxlBytes: 12 * 1024 * 1024,
    });
    expect(result).toEqual({
      attachments: [
        expect.objectContaining({
          type: "image",
          name: "pasted-image.jxl",
          mimeType: "image/jxl",
          sizeBytes: 12 * 1024 * 1024,
          previewUri: "",
          fileUri: `${STORED}-pasted-image.jxl`,
        }),
      ],
      error: null,
    });
    expect(files.get(`${STORED}-pasted-image.jxl`)?.base64).toBe("/wpBQkM=");
    expect(jxl.normalizeJpegXL).not.toHaveBeenCalled();
    expect(
      await convertPastedImagesToAttachments({ uris: [uri], maxNormalizedJxlBytes: 8 }),
    ).toEqual({ attachments: [], error: "Could not read a pasted image." });
  });

  it.each([
    ["ios", 4],
    ["ios", 12 * 1024 * 1024],
    ["android", 4],
    ["android", 12 * 1024 * 1024],
  ])(
    "detects JXL bytes even when the photo picker labels them image/jpeg (%s, %i bytes)",
    async (platform, size) => {
      jxl.platform.OS = platform;
      jxl.normalizeJpegXL.mockReset();
      manipulator.manipulate.mockClear();
      const { launchImageLibraryAsync } = await import("expo-image-picker");
      const { pickComposerMedia } = await import("./composerImages");
      const uri = "file:///cache/IMG_0001.jpg";
      const output = "file:///cache/normalized.jpg";
      files.set(uri, { base64: "/wpBQkM=", deleted: false, mimeType: "image/jpeg", size });
      files.set(output, { base64: "/9j/2Q==", deleted: false });
      jxl.normalizeJpegXL.mockResolvedValue(output);
      vi.mocked(launchImageLibraryAsync).mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri, type: "image", mimeType: "image/jpeg", fileName: "IMG_0001.jpg" } as never],
      });

      const result = await pickComposerMedia({ existingCount: 0 });

      expect(manipulator.manipulate).not.toHaveBeenCalled();
      if (platform === "ios") {
        expect(jxl.normalizeJpegXL).toHaveBeenCalledWith(
          uri,
          expect.any(Number),
          expect.any(Number),
        );
        expect(result).toEqual({
          attachments: [
            expect.objectContaining({
              type: "image",
              name: "IMG_0001.jpg",
              mimeType: "image/jpeg",
              sizeBytes: 4,
            }),
          ],
          error: null,
        });
      } else {
        expect(jxl.normalizeJpegXL).not.toHaveBeenCalled();
        expect(result).toEqual({ attachments: [], error: "Failed to read 'IMG_0001.jpg'." });
      }
    },
  );

  it("stores owned pastes in an attachment file and deletes the source", async () => {
    const uri =
      "file:///private/var/mobile/Containers/Data/Application/app/tmp/t3-composer-paste/id.png";
    const gif =
      "file:///private/var/mobile/Containers/Data/Application/app/tmp/t3-composer-paste/anim.gif";
    files.set(uri, { base64: "aGVsbG8=", deleted: false });
    files.set(gif, { base64: "R0lGODlh", deleted: false });

    const { attachments } = await convertPastedImagesToAttachments({
      uris: [uri, gif],
      existingCount: 0,
    });

    expect(attachments).toEqual([
      expect.objectContaining({
        fileUri: `${STORED}-pasted-image.png`,
        previewUri: `${STORED}-pasted-image.png`,
      }),
      expect.objectContaining({ mimeType: "image/gif", fileUri: `${STORED}-pasted-image.gif` }),
    ]);
    expect(files.get(`${STORED}-pasted-image.png`)?.base64).toBe("aGVsbG8=");
    expect(files.get(`${STORED}-pasted-image.gif`)?.base64).toBe("R0lGODlh");
    expect(files.get(uri)?.deleted).toBe(true);
    expect(files.get(gif)?.deleted).toBe(true);
  });
});

describe("composerStripAttachments", () => {
  const image = {
    id: "img-1",
    type: "image" as const,
    name: "shot.jpg",
    mimeType: "image/jpeg",
    sizeBytes: 10,
    dataUrl: "",
  };
  const video = {
    id: "vid-1",
    type: "file" as const,
    name: "clip.mp4",
    mimeType: "video/mp4",
    sizeBytes: 20,
    fileUri: "file:///clip.mp4",
  };
  const doc = {
    id: "doc-1",
    type: "file" as const,
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 5,
    fileUri: "file:///notes.txt",
  };

  it("keeps media beside a document rather than dropping the whole strip", async () => {
    const { composerStripAttachments } = await import("./composerImages");
    expect(
      composerStripAttachments([doc, image, video] as never, () => ({
        status: "uploading",
        progress: 0.5,
      })).map((a) => a.id),
    ).toEqual(["img-1", "vid-1"]);
  });

  it("shows a document whose upload failed until its retry finishes", async () => {
    const { composerStripAttachments } = await import("./composerImages");
    const strip = (upload: ComposerAttachmentUploadState) =>
      composerStripAttachments([doc, image] as never, (a) =>
        a.id === "doc-1" ? upload : undefined,
      ).map((a) => a.id);
    expect(strip({ status: "failed", reason: "Service unavailable" })).toEqual(["doc-1", "img-1"]);
    expect(strip({ status: "uploading", progress: 0.4, retrying: true })).toEqual([
      "doc-1",
      "img-1",
    ]);
    expect(strip({ status: "ready" })).toEqual(["img-1"]);
  });
});
