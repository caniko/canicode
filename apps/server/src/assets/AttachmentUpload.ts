// @effect-diagnostics nodeBuiltinImport:off -- exclusive copy and streaming hashes are filesystem boundaries missing from Effect's API.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import {
  ATTACHMENT_UPLOAD_URL_TTL_MS,
  type AttachmentCreateUploadUrlInput,
  AttachmentUploadSigningKeyError,
  ChatAttachmentId,
  type ChatImageAttachment,
  NORMALIZED_IMAGE_UPLOAD_MAX_BYTES,
} from "@t3tools/contracts";
import { isSvgAttachment } from "@t3tools/shared/image";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import {
  attachmentFileExtension,
  createPendingAttachmentId,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPathById,
  sweepStalePendingAttachments,
} from "../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../auth/utils.ts";
import * as AssetSigner from "./AssetSigner.ts";
import * as ServerConfig from "../config.ts";
import { inferImageExtension } from "../imageMime.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { normalizeJxl } from "./jxlNormalize.ts";
import * as ComposerDrafts from "../composerDrafts.ts";

export const ATTACHMENT_UPLOAD_ROUTE_PREFIX = "/api/attachments/upload";

const PENDING_ATTACHMENT_SWEEP_INTERVAL_MS = 15 * 60_000;
const lastPendingSweepByDirectory = new Map<string, number>();
const MAX_NORMALIZED_UPLOAD_STAGING_BYTES = 3 * NORMALIZED_IMAGE_UPLOAD_MAX_BYTES;
let normalizedUploadStagingBytes = 0;

const AttachmentUploadClaims = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("attachment-upload"),
  type: Schema.Literals(["image", "file", "normalized-image"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("image" as const)),
  ),
  attachmentId: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  expiresAt: Schema.Number,
});
export type AttachmentUploadClaims = typeof AttachmentUploadClaims.Type;

const attachmentUploadClaimsJson = Schema.fromJsonString(AttachmentUploadClaims);
const decodeAttachmentUploadClaims = Schema.decodeUnknownOption(attachmentUploadClaimsJson);
const encodeAttachmentUploadClaims = Schema.encodeSync(attachmentUploadClaimsJson);

function decodeClaims(encodedPayload: string): AttachmentUploadClaims | null {
  try {
    return Option.getOrNull(decodeAttachmentUploadClaims(base64UrlDecodeUtf8(encodedPayload)));
  } catch {
    return null;
  }
}

function normalizedPngName(name: string): string {
  const stem = name
    .replace(/\.jxl$/i, "")
    .slice(0, 251)
    .replace(/[\uD800-\uDBFF]$/u, "");
  return `${stem}.png`;
}

export const sweepExpiredPendingAttachments = Effect.fn(
  "AttachmentUpload.sweepExpiredPendingAttachments",
)(function* (options?: { readonly force?: boolean }) {
  const config = yield* ServerConfig.ServerConfig;
  const nowMs = yield* Clock.currentTimeMillis;
  const previousSweep = lastPendingSweepByDirectory.get(config.attachmentsDir);
  if (
    !options?.force &&
    previousSweep !== undefined &&
    nowMs - previousSweep < PENDING_ATTACHMENT_SWEEP_INTERVAL_MS
  ) {
    return { deleted: 0 };
  }
  const drafts = yield* Effect.serviceOption(ComposerDrafts.ComposerDraftsService);
  const protectedAttachmentIds = Option.isSome(drafts)
    ? yield* Effect.option(drafts.value.referencedAttachmentIds)
    : Option.some<ReadonlySet<string>>(new Set());
  // Skip sweeping if draft attachment references could not be read so active drafts stay intact.
  if (Option.isNone(protectedAttachmentIds)) {
    return { deleted: 0 };
  }
  lastPendingSweepByDirectory.set(config.attachmentsDir, nowMs);
  const swept = sweepStalePendingAttachments({
    attachmentsDir: config.attachmentsDir,
    nowMs,
    protectedAttachmentIds: protectedAttachmentIds.value,
  });
  if (swept.deleted > 0) {
    yield* Effect.logInfo("Removed expired attachment uploads.", { deleted: swept.deleted });
  }
  return swept;
});

export const issueAttachmentUploadUrl = Effect.fn("AttachmentUpload.issueUrl")(function* (
  input: AttachmentCreateUploadUrlInput,
) {
  const nowMs = yield* Clock.currentTimeMillis;
  yield* sweepExpiredPendingAttachments();

  const attachmentType = input.type ?? "image";
  const name =
    attachmentType === "normalized-image"
      ? normalizedPngName(input.name)
      : attachmentType === "file" && isSvgAttachment(input) && !/\.svg$/i.test(input.name)
        ? `${input.name}.svg`
        : input.name;
  const attachmentId = createPendingAttachmentId(
    attachmentType === "file" ? attachmentFileExtension(name) : undefined,
  );
  const expiresAt = nowMs + ATTACHMENT_UPLOAD_URL_TTL_MS;
  const encodedPayload = base64UrlEncode(
    encodeAttachmentUploadClaims({
      version: 1,
      kind: "attachment-upload",
      type: attachmentType,
      attachmentId,
      name,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      expiresAt,
    }),
  );

  const signer = yield* AssetSigner.AssetSigner;
  const signature = yield* signer
    .sign(encodedPayload)
    .pipe(Effect.mapError((cause) => new AttachmentUploadSigningKeyError({ cause })));
  return {
    attachmentId,
    relativeUrl: `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/${encodedPayload}.${signature}`,
    expiresAt,
  };
});

export const validateAttachmentUploadToken = Effect.fn("AttachmentUpload.validateToken")(function* (
  token: string,
) {
  const [encodedPayload, signature, unexpectedSegment] = token.split(".");
  if (!encodedPayload || !signature || unexpectedSegment) {
    return null;
  }

  const signer = yield* AssetSigner.AssetSigner;
  const verified = yield* signer.verify(encodedPayload, signature).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Failed to load the attachment upload signing key.", { cause }),
    ),
    Effect.orElseSucceed(() => false),
  );
  if (!verified) {
    return null;
  }

  const claims = decodeClaims(encodedPayload);
  if (!claims || claims.expiresAt <= (yield* Clock.currentTimeMillis)) {
    return null;
  }
  return claims;
});

export type StoreAttachmentUploadResult =
  | { readonly ok: true; readonly attachment?: ChatImageAttachment }
  | { readonly ok: false; readonly status: number; readonly detail: string };

export const storeAttachmentUpload = Effect.fn("AttachmentUpload.store")(function* (
  claims: AttachmentUploadClaims,
  body: Uint8Array | HttpServerRequest.HttpServerRequest["stream"],
) {
  if (body instanceof Uint8Array && body.byteLength !== claims.sizeBytes) {
    return {
      ok: false,
      status: 400,
      detail: `Body was ${body.byteLength} bytes, expected ${claims.sizeBytes}.`,
    } satisfies StoreAttachmentUploadResult;
  }

  const config = yield* ServerConfig.ServerConfig;
  const extension =
    claims.type === "normalized-image"
      ? ".png"
      : claims.type === "file"
        ? attachmentFileExtension(claims.name)
        : inferImageExtension({ mimeType: claims.mimeType, fileName: claims.name });
  const relativePath = `${claims.attachmentId}${extension}`;
  const finalPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath,
  });
  const random = yield* SecureRandom.SecureRandom;
  const partId = yield* random.uuidV4();
  const partPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath:
      claims.type === "normalized-image"
        ? `${claims.attachmentId}.${partId}.png.part`
        : `${relativePath}.${partId}.part`,
  });
  if (!finalPath || !partPath) {
    return { ok: false, status: 500, detail: "Failed to resolve attachment path." };
  }

  const uploadPath =
    claims.type === "normalized-image" ? `${finalPath.slice(0, -4)}.${partId}.jxl.part` : partPath;

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let receivedBytes = 0;
  const bodyStream = body instanceof Uint8Array ? Stream.make(body) : body;
  const store = Effect.gen(function* () {
    yield* fileSystem.makeDirectory(path.dirname(finalPath), { recursive: true });
    yield* Stream.run(
      bodyStream.pipe(
        Stream.takeWhile((chunk) => {
          receivedBytes += chunk.byteLength;
          return receivedBytes <= claims.sizeBytes;
        }),
      ),
      fileSystem.sink(uploadPath),
    );
    if (receivedBytes !== claims.sizeBytes) {
      return {
        ok: false,
        status: 400,
        detail: `Body was ${receivedBytes} bytes, expected ${claims.sizeBytes}.`,
      } satisfies StoreAttachmentUploadResult;
    }
    let attachment: ChatImageAttachment | undefined;
    if (claims.type === "normalized-image") {
      const normalized = yield* normalizeJxl(uploadPath);
      if ("error" in normalized) {
        switch (normalized.error) {
          case "busy":
            return { ok: false, status: 503, detail: "JPEG XL decoder is busy. Try again." };
          case "invalid":
            return { ok: false, status: 400, detail: "Invalid or incomplete JPEG XL image." };
          case "dimensions":
            return {
              ok: false,
              status: 413,
              detail: "JPEG XL dimensions exceed the decoder limits.",
            };
          case "output":
            return {
              ok: false,
              status: 413,
              detail: "Normalized PNG exceeds the 10 MiB attachment limit.",
            };
        }
      }
      yield* fileSystem.writeFile(partPath, normalized.png);
      attachment = {
        type: "image",
        id: ChatAttachmentId.make(claims.attachmentId),
        name: claims.name,
        mimeType: "image/png",
        sizeBytes: normalized.png.byteLength,
      };
    }
    // Publishing without replacement keeps an upload and its cached text immutable.
    const published = yield* fileSystem.link(partPath, finalPath).pipe(
      Effect.as(true),
      Effect.catch((error) => {
        if (error.reason._tag === "AlreadyExists") return Effect.succeed(false);
        return Effect.tryPromise({
          try: () => NodeFSP.copyFile(partPath, finalPath, NodeFSP.constants.COPYFILE_EXCL),
          catch: (cause) =>
            PlatformError.systemError({
              _tag:
                cause instanceof Error && "code" in cause && cause.code === "EEXIST"
                  ? "AlreadyExists"
                  : "Unknown",
              module: "FileSystem",
              method: "copyFile",
              pathOrDescriptor: finalPath,
              cause,
            }),
        }).pipe(
          Effect.as(true),
          Effect.catchIf(
            (error) => error.reason._tag === "AlreadyExists",
            () => Effect.succeed(false),
          ),
        );
      }),
    );
    if (!published) {
      if (
        Number((yield* fileSystem.stat(finalPath)).size) !==
        (attachment?.sizeBytes ?? receivedBytes)
      ) {
        return { ok: false, status: 409, detail: "Attachment already uploaded." };
      }
      const hashes = yield* Effect.forEach([partPath, finalPath], (file) =>
        fileSystem.stream(file).pipe(
          Stream.runFold(
            () => NodeCrypto.createHash("sha256"),
            (hash, chunk) => hash.update(chunk),
          ),
          Effect.map((hash) => hash.digest("hex")),
        ),
      );
      if (hashes[0] !== hashes[1]) {
        return { ok: false, status: 409, detail: "Attachment already uploaded." };
      }
    }
    if (attachment) return { ok: true, attachment } satisfies StoreAttachmentUploadResult;
    const documents = yield* DocumentText.DocumentText;
    yield* documents.ensure(finalPath);
    return { ok: true } satisfies StoreAttachmentUploadResult;
  }).pipe(
    Effect.catch((cause) =>
      Effect.logError("Failed to persist attachment upload.", {
        attachmentId: claims.attachmentId,
        cause,
      }).pipe(
        Effect.as({
          ok: false,
          status: 500,
          detail: "Failed to persist upload.",
        } satisfies StoreAttachmentUploadResult),
      ),
    ),
    Effect.ensuring(
      Effect.forEach(
        uploadPath === partPath ? [partPath] : [uploadPath, partPath],
        (file) => fileSystem.remove(file, { force: true }).pipe(Effect.ignore),
        { discard: true },
      ),
    ),
  );
  if (claims.type !== "normalized-image") return yield* store;
  return yield* Effect.uninterruptibleMask((restore) => {
    const { sizeBytes } = claims;
    if (normalizedUploadStagingBytes + sizeBytes > MAX_NORMALIZED_UPLOAD_STAGING_BYTES) {
      return Effect.succeed({
        ok: false,
        status: 503,
        detail: "JPEG XL upload staging is busy. Try again.",
      } satisfies StoreAttachmentUploadResult);
    }
    normalizedUploadStagingBytes += sizeBytes;
    return restore(store).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          normalizedUploadStagingBytes -= sizeBytes;
        }),
      ),
    );
  });
});

export const deletePendingAttachment = Effect.fn("AttachmentUpload.deletePending")(function* (
  attachmentId: string,
) {
  if (parseThreadSegmentFromAttachmentId(attachmentId) !== PENDING_ATTACHMENT_THREAD_SEGMENT) {
    return;
  }

  const config = yield* ServerConfig.ServerConfig;
  const attachmentPath = resolveAttachmentPathById({
    attachmentsDir: config.attachmentsDir,
    attachmentId,
  });
  if (!attachmentPath) {
    return;
  }

  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.remove(attachmentPath, { force: true }).pipe(Effect.orElseSucceed(() => {}));
  yield* fileSystem.remove(`${attachmentPath}.txt`, { force: true }).pipe(Effect.ignore);
});
