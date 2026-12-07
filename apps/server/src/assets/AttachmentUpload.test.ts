import * as AssetSigner from "./AssetSigner.ts";
import * as DocumentText from "../provider/DocumentText.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  NORMALIZED_IMAGE_UPLOAD_MAX_BYTES,
  NormalizedAttachmentUploadResponse,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { layerAttachmentUploadRoute } from "../http.ts";
import {
  claimPendingAttachments,
  releaseClaimedAttachments,
} from "../orchestration-v2/AttachmentClaims.ts";
import {
  ATTACHMENT_UPLOAD_ROUTE_PREFIX,
  deletePendingAttachment,
  issueAttachmentUploadUrl,
  storeAttachmentUpload,
  validateAttachmentUploadToken,
} from "./AttachmentUpload.ts";

const layerTest = AssetSigner.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-attachment-upload-" })),
  Layer.provideMerge(
    DocumentText.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

const uploadInput = {
  name: "screenshot.png",
  mimeType: "image/png",
  sizeBytes: 6,
} as const;

const opaqueJxl = "/woAcLASCAgQAGAASxKlQoUkloGNGwAMAA6eDwDKxT9jRswX";
const alphaJxl = "/woAcLASCAgQAGAASxKlQoUkloGNAwAGAIXHB0CV4Z85EYD6";
const decodeNormalizedUpload = Schema.decodeUnknownEffect(NormalizedAttachmentUploadResponse);

function box(type: string, ...parts: ReadonlyArray<Uint8Array>): Buffer<ArrayBuffer> {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + parts.reduce((size, part) => size + part.byteLength, 0));
  header.write(type, 4);
  return Buffer.concat([header, ...parts]);
}

function oversizedJxl(width: number, height: number) {
  // Large SizeHeader with independent 30-bit dimensions (least significant bit first).
  const bytes = Buffer.alloc(11);
  bytes.set([0xff, 0x0a]);
  const sizeHeader = 6n | (BigInt(height - 1) << 3n) | (3n << 36n) | (BigInt(width - 1) << 38n);
  bytes.writeBigUInt64LE(BigInt.asUintN(64, sizeHeader), 2);
  bytes[10] = Number(sizeHeader >> 64n);
  return bytes;
}

const prepareUploadRoute = Effect.fn("test.prepareUploadRoute")(function* () {
  const services = yield* Layer.build(layerTest);
  const { handler } = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        layerAttachmentUploadRoute.pipe(Layer.provide(Layer.succeedContext(services))),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  );
  return {
    services,
    post: (url: string, bytes: Uint8Array<ArrayBuffer>) =>
      Effect.promise(() =>
        handler(new Request(`http://localhost${url}`, { method: "POST", body: bytes }), services),
      ),
  };
});

describe("AttachmentUpload", () => {
  it.live("returns canonical PNG on upload and retry, without replacing an earlier upload", () =>
    Effect.gen(function* () {
      const { services, post } = yield* prepareUploadRoute();
      const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(services));
      const filesystem = yield* FileSystem.FileSystem.pipe(Effect.provide(services));
      const raw = Buffer.from(opaqueJxl, "base64");
      const containerSignature = box("JXL ", Uint8Array.of(0x0d, 0x0a, 0x87, 0x0a));
      const multipart = (bytes: Buffer) =>
        Buffer.concat([
          containerSignature,
          box("jxlp", Uint8Array.of(0, 0, 0, 0), bytes.subarray(0, 1)),
          box("jxlp", Uint8Array.of(0x80, 0, 0, 1), bytes.subarray(1)),
        ]);
      const original = multipart(raw);
      const { attachmentId, relativeUrl } = yield* issueAttachmentUploadUrl({
        type: "normalized-image",
        mimeType: "image/jxl",
        name: "photo.JXL",
        sizeBytes: original.byteLength,
      }).pipe(Effect.provide(services));
      const response = yield* post(relativeUrl, original);
      expect(response.status).toBe(200);
      const result = yield* decodeNormalizedUpload(yield* Effect.promise(() => response.json()));
      const stored = yield* filesystem.readFile(
        NodePath.join(config.attachmentsDir, `${attachmentId}.png`),
      );
      expect(result.attachment).toEqual({
        type: "image",
        id: attachmentId,
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: stored.byteLength,
      });
      expect(Buffer.from(stored.subarray(0, 8)).toString("hex")).toBe("89504e470d0a1a0a");

      // Same pixels and upload size, different container layout: compare the PNG, not raw JXL.
      const alternate = Buffer.concat([
        containerSignature,
        box("free", Buffer.alloc(8)),
        box("jxlc", raw),
      ]);
      const retry = yield* post(relativeUrl, alternate);
      expect(retry.status).toBe(200);
      expect(yield* Effect.promise(() => retry.json())).toEqual(result);
      expect((yield* post(relativeUrl, multipart(Buffer.from(alphaJxl, "base64")))).status).toBe(
        409,
      );
      expect(yield* filesystem.readDirectory(config.attachmentsDir)).toEqual([
        `${attachmentId}.png`,
      ]);

      const claimed = yield* claimPendingAttachments({
        threadId: "image-thread",
        attachments: [result.attachment],
      }).pipe(Effect.provide(services));
      expect(claimed.attachments).toEqual([
        { ...result.attachment, id: expect.stringMatching(/^image-thread-/) },
      ]);
      expect(yield* filesystem.readFile(claimed.claimedPaths[0]!)).toEqual(stored);

      const legacy = yield* issueAttachmentUploadUrl(uploadInput).pipe(Effect.provide(services));
      const legacyResponse = yield* post(legacy.relativeUrl, new Uint8Array(uploadInput.sizeBytes));
      expect(legacyResponse.status).toBe(204);
      expect(yield* Effect.promise(() => legacyResponse.text())).toBe("");
    }).pipe(Effect.scoped),
  );

  it.live("rejects malformed, truncated and oversized uploads without publishing any files", () =>
    Effect.gen(function* () {
      const { services, post } = yield* prepareUploadRoute();
      const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(services));
      const filesystem = yield* FileSystem.FileSystem.pipe(Effect.provide(services));
      const raw = Buffer.from(opaqueJxl, "base64");
      for (const [body, declaredSize, status] of [
        [Buffer.from("not jpeg xl"), 11, 400],
        [raw.subarray(0, -1), raw.byteLength - 1, 400],
        [raw, raw.byteLength + 1, 400],
        [oversizedJxl(16_385, 1), 11, 413],
        [oversizedJxl(4_000, 3_126), 11, 413],
      ] as const) {
        const { relativeUrl } = yield* issueAttachmentUploadUrl({
          type: "normalized-image",
          mimeType: "image/jxl",
          name: "image.jxl",
          sizeBytes: declaredSize,
        }).pipe(Effect.provide(services));
        expect((yield* post(relativeUrl, body)).status).toBe(status);
        expect(yield* filesystem.readDirectory(config.attachmentsDir)).toEqual([]);
      }
    }).pipe(Effect.scoped),
  );

  it.live("rejects normalized uploads without queuing when both decoder slots are occupied", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const entered = yield* Queue.unbounded<void>();
      const release = yield* Deferred.make<void>();
      const bytes = Buffer.from(opaqueJxl, "base64");
      const upload = yield* issueAttachmentUploadUrl({
        type: "normalized-image",
        mimeType: "image/jxl",
        name: "image.jxl",
        sizeBytes: bytes.byteLength,
      });
      const claims = yield* validateAttachmentUploadToken(upload.relativeUrl.split("/").at(-1)!);
      if (!claims) return yield* Effect.die("Expected signed upload claims");
      const store = storeAttachmentUpload(claims, bytes);
      const holdDecoder = store.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readFile: (path) =>
            Queue.offer(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(fileSystem.readFile(path)),
            ),
        }),
        Effect.forkScoped,
      );
      const first = yield* holdDecoder;
      const second = yield* holdDecoder;
      yield* Queue.take(entered);
      yield* Queue.take(entered);

      expect(yield* store).toMatchObject({ ok: false, status: 503 });
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(first)).toMatchObject({ ok: true });
      expect(yield* Fiber.join(second)).toMatchObject({ ok: true });
      expect(yield* store).toMatchObject({ ok: true });
      expect(yield* fileSystem.readDirectory(config.attachmentsDir)).toEqual([
        `${upload.attachmentId}.png`,
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("rejects normalized uploads before staging when the byte budget is occupied", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const entered = yield* Queue.unbounded<void>();
      const finish = yield* Deferred.make<void>();
      const uploadInput = {
        type: "normalized-image",
        mimeType: "image/jxl",
        name: "image.jxl",
        sizeBytes: NORMALIZED_IMAGE_UPLOAD_MAX_BYTES,
      } as const;
      const issue = (sizeBytes: number) =>
        issueAttachmentUploadUrl({ ...uploadInput, sizeBytes }).pipe(
          Effect.flatMap((upload) =>
            validateAttachmentUploadToken(upload.relativeUrl.split("/").at(-1)!),
          ),
        );
      const claims = yield* issue(uploadInput.sizeBytes);
      const bytes = Buffer.from(opaqueJxl, "base64");
      const small = yield* issue(bytes.byteLength);
      if (!claims || !small) return yield* Effect.die("Expected signed upload claims");

      const staged: string[] = [];
      const stagingFileSystem = {
        ...fileSystem,
        sink: (path: string) => {
          staged.push(path);
          return fileSystem.sink(path);
        },
      };
      const holdUpload = (end: Effect.Effect<void>) =>
        storeAttachmentUpload(
          claims,
          Stream.fromEffect(
            Queue.offer(entered, undefined).pipe(Effect.andThen(end), Effect.as(new Uint8Array(0))),
          ),
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, stagingFileSystem),
          Effect.forkScoped,
          Effect.tap(() => Queue.take(entered)),
        );
      const first = yield* holdUpload(Deferred.await(finish));
      const second = yield* holdUpload(Effect.never);
      const third = yield* holdUpload(Effect.never);
      const rejectWhenFull = storeAttachmentUpload(small, bytes).pipe(
        Effect.provideService(FileSystem.FileSystem, stagingFileSystem),
      );
      expect(yield* rejectWhenFull).toMatchObject({ ok: false, status: 503 });
      expect(staged).toHaveLength(3);

      yield* Deferred.succeed(finish, undefined);
      expect(yield* Fiber.join(first)).toMatchObject({ ok: false, status: 400 });
      expect(yield* rejectWhenFull).toMatchObject({ ok: true });

      const replacement = yield* holdUpload(Effect.never);
      expect(yield* rejectWhenFull).toMatchObject({ ok: false, status: 503 });
      expect(staged).toHaveLength(5);

      yield* Fiber.interrupt(replacement);
      const afterInterrupt = yield* holdUpload(Effect.never);
      yield* Fiber.interrupt(afterInterrupt);
      yield* Fiber.interrupt(third);
      yield* Fiber.interrupt(second);
      expect(yield* fileSystem.readDirectory(config.attachmentsDir)).toEqual([
        `${small.attachmentId}.png`,
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "persists and replays immutable uploads (hard links unsupported: %s)",
    (unsupported) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const store = (claims: Parameters<typeof storeAttachmentUpload>[0], bytes: Uint8Array) =>
          storeAttachmentUpload(claims, bytes).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              unsupported
                ? {
                    ...fileSystem,
                    link: () =>
                      Effect.fail(
                        PlatformError.systemError({
                          _tag: "Unknown",
                          module: "FileSystem",
                          method: "link",
                        }),
                      ),
                  }
                : fileSystem,
            ),
          );
        const bytes = new TextEncoder().encode(
          JSON.stringify({
            cells: [{ cell_type: "markdown", source: ["# Cargo\n", "Violet crates: 19"] }],
          }),
        );
        const issued = yield* issueAttachmentUploadUrl({
          type: "file",
          name: "cargo.ipynb",
          mimeType: "application/x-ipynb+json",
          sizeBytes: bytes.length,
        });
        const claims = yield* validateAttachmentUploadToken(
          issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
        );
        if (!claims) throw new Error("Expected upload claims");
        expect(yield* store(claims, bytes)).toEqual({ ok: true });
        expect(yield* store(claims, bytes)).toEqual({ ok: true });
        const path = NodePath.join(config.attachmentsDir, `${issued.attachmentId}.ipynb`);
        expect(NodeFS.readFileSync(`${path}.txt`, "utf8")).toContain("Violet crates: 19");
        const replacement = new TextEncoder().encode(
          new TextDecoder().decode(bytes).replace("Violet crates: 19", "Violet crates: 28"),
        );
        expect(yield* store(claims, replacement)).toMatchObject({
          ok: false,
          status: 409,
        });
        expect(NodeFS.readFileSync(path)).toEqual(Buffer.from(bytes));
        expect(NodeFS.readFileSync(`${path}.txt`, "utf8")).toContain("Violet crates: 19");
        const claimed = yield* claimPendingAttachments({
          threadId: "document-thread",
          attachments: [
            {
              type: "file",
              id: ChatAttachmentId.make(issued.attachmentId),
              name: claims.name,
              mimeType: claims.mimeType,
              sizeBytes: bytes.length,
            },
          ],
        });
        expect(claimed.claimedPaths).toHaveLength(2);
        expect(NodeFS.readFileSync(claimed.claimedPaths[1]!, "utf8")).toContain(
          "Violet crates: 19",
        );
        yield* deletePendingAttachment(issued.attachmentId);
        expect(NodeFS.existsSync(path)).toBe(false);
        expect(NodeFS.existsSync(`${path}.txt`)).toBe(false);
        expect(NodeFS.existsSync(claimed.claimedPaths[1]!)).toBe(true);
        yield* releaseClaimedAttachments(claimed.claimedPaths);
        expect(NodeFS.existsSync(claimed.claimedPaths[1]!)).toBe(false);
      }).pipe(Effect.provide(layerTest)),
  );
  it.effect("rejects tampered and malformed upload tokens", () =>
    Effect.gen(function* () {
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const [payload, signature] = token.split(".");

      expect(yield* validateAttachmentUploadToken(`${payload}x.${signature}`)).toBeNull();
      expect(yield* validateAttachmentUploadToken(`${token}.extra`)).toBeNull();
      expect(yield* validateAttachmentUploadToken("garbage")).toBeNull();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stores the expected bytes without leaving temporary files", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      expect(yield* storeAttachmentUpload(claims, new Uint8Array([1, 2, 3]))).toMatchObject({
        ok: false,
        status: 400,
      });
      expect(yield* storeAttachmentUpload(claims, new Uint8Array(6))).toEqual({ ok: true });
      expect(
        NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${issued.attachmentId}.png`)),
      ).toBe(true);
      expect(
        NodeFS.readdirSync(config.attachmentsDir).filter((entry) => entry.endsWith(".part")),
      ).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("streams generic files to a path with their original extension", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const issued = yield* issueAttachmentUploadUrl({
        type: "file",
        name: "report.PDF",
        mimeType: "application/pdf",
        sizeBytes: 6,
      });
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      expect(
        yield* storeAttachmentUpload(
          claims,
          Stream.make(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])),
        ),
      ).toEqual({ ok: true });
      expect(issued.attachmentId).toMatch(/-pdf$/);
      expect(
        NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${issued.attachmentId}.pdf`)),
      ).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));

      yield* deletePendingAttachment(issued.attachmentId);
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("removes partial streamed uploads that exceed their signed size", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      expect(yield* storeAttachmentUpload(claims, Stream.make(new Uint8Array(7)))).toMatchObject({
        ok: false,
        status: 400,
      });
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("deletes pending uploads without deleting thread-owned copies", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const uuid = "00000000-0000-4000-8000-0000000000dd";
      const pendingPath = NodePath.join(config.attachmentsDir, `pending-${uuid}.png`);
      const claimedPath = NodePath.join(config.attachmentsDir, `thread-1-${uuid}.png`);
      NodeFS.writeFileSync(pendingPath, Buffer.from("pixels"));
      NodeFS.writeFileSync(claimedPath, Buffer.from("pixels"));

      yield* deletePendingAttachment(`pending-${uuid}`);
      yield* deletePendingAttachment(`pending-${uuid}`);
      yield* deletePendingAttachment(`thread-1-${uuid}`);

      expect(NodeFS.existsSync(pendingPath)).toBe(false);
      expect(NodeFS.existsSync(claimedPath)).toBe(true);
    }).pipe(Effect.provide(layerTest)),
  );
});
