// @effect-diagnostics nodeBuiltinImport:off - A fixed-width directory name keeps thread IDs out of filesystem paths.
import * as NodeCrypto from "node:crypto";
import {
  ImportedRunEvidence,
  type RunEvidenceImportInput,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { issueRunEvidenceAssetUrl } from "../assets/AssetAccess.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import { openMediaFile } from "../assets/MediaFile.ts";
import { RUN_EVIDENCE_DIRECTORY } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as RunEvidenceImporter from "./RunEvidenceImporter.ts";

class RunEvidenceStoreError extends Schema.TaggedError<
  RunEvidenceStoreError,
  { readonly brand: unique symbol }
>()("RunEvidenceStoreError", {
  operation: Schema.Literals(["save", "list", "sign"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to ${this.operation} run evidence.`;
  }
}

const StoredSnapshot = Schema.Struct({
  device: Schema.String,
  inode: Schema.String,
});
type StoredSnapshot = typeof StoredSnapshot.Type;

const StoredRunRecord = Schema.Struct({
  run: ImportedRunEvidence,
  snapshots: Schema.Array(StoredSnapshot),
});

const record = Schema.fromJsonString(StoredRunRecord);
const storedId = /^\d{13}-[0-9a-f-]{36}$/;
const threadKeyFor = (threadId: ThreadId) =>
  NodeCrypto.createHash("sha256").update(threadId).digest("hex");

export class RunEvidenceStore extends Context.Service<
  RunEvidenceStore,
  {
    readonly importRun: (
      threadId: ThreadId,
      input: RunEvidenceImportInput,
    ) => Effect.Effect<
      ImportedRunEvidence,
      RunEvidenceImporter.RunEvidenceImportError | RunEvidenceStoreError
    >;
    readonly list: (
      threadId: ThreadId,
      before?: string,
    ) => Effect.Effect<
      { readonly runs: readonly ImportedRunEvidence[]; readonly nextBefore?: string },
      RunEvidenceStoreError
    >;
  }
>()("t3/evidence/RunEvidenceStore") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const importer = yield* RunEvidenceImporter.RunEvidenceImporter;
  const signer = yield* AssetSigner.AssetSigner;
  const captureSnapshots = Effect.fn("RunEvidenceStore.captureSnapshots")(function* (
    stageDir: string,
    count: number,
  ) {
    const saveError = (cause: unknown) => new RunEvidenceStoreError({ operation: "save", cause });
    const canonicalStage = yield* fs.realPath(stageDir).pipe(Effect.mapError(saveError));
    return yield* Effect.forEach(
      Array.from({ length: count }, (_, index) => index),
      (index) =>
        Effect.gen(function* () {
          const file = yield* openMediaFile(path.join(canonicalStage, String(index))).pipe(
            Effect.mapError(saveError),
          );
          if (file === null) return yield* saveError("Invalid snapshot file");
          return {
            device: file.info.dev.toString(),
            inode: file.info.ino.toString(),
          };
        }).pipe(Effect.scoped),
    );
  });
  const addAssetUrls = Effect.fn("RunEvidenceStore.addAssetUrls")(function* (
    threadKey: string,
    run: ImportedRunEvidence,
    snapshots: ReadonlyArray<StoredSnapshot>,
  ) {
    const signError = (cause: unknown) => new RunEvidenceStoreError({ operation: "sign", cause });
    const artifacts = yield* Effect.forEach(run.artifacts, (artifact, index) => {
      const snapshot = snapshots[index];
      if (!snapshot) return Effect.succeed(artifact);
      return issueRunEvidenceAssetUrl({
        threadKey,
        runId: run.id,
        index,
        fileName: artifact.relativePath.split("/").at(-1) ?? "artifact",
        mimeType: artifact.mimeType,
        device: snapshot.device,
        inode: snapshot.inode,
      }).pipe(
        Effect.provideService(AssetSigner.AssetSigner, signer),
        Effect.mapError(signError),
        Effect.map((assetUrl) => ({ ...artifact, assetUrl })),
      );
    });
    return { ...run, artifacts };
  });
  const root = path.join(config.stateDir, RUN_EVIDENCE_DIRECTORY);
  const admission = yield* Semaphore.make(2);

  const importRun = Effect.fn("RunEvidenceStore.importRun")(
    function* (threadId: ThreadId, input: RunEvidenceImportInput) {
      const threadKey = threadKeyFor(threadId);
      const threadDir = path.join(root, threadKey);
      yield* fs
        .makeDirectory(threadDir, { recursive: true, mode: 0o700 })
        .pipe(Effect.mapError((cause) => new RunEvidenceStoreError({ operation: "save", cause })));
      const stage = yield* fs
        .makeTempDirectoryScoped({ directory: threadDir, prefix: ".stage-" })
        .pipe(Effect.mapError((cause) => new RunEvidenceStoreError({ operation: "save", cause })));
      const run = yield* importer.inspect(input, (index, bytes) =>
        fs
          .writeFile(path.join(stage, String(index)), bytes, { mode: 0o600 })
          .pipe(
            Effect.mapError((cause) => new RunEvidenceStoreError({ operation: "save", cause })),
          ),
      );
      const snapshots = yield* captureSnapshots(stage, run.artifacts.length);
      const withUrls = yield* addAssetUrls(threadKey, run, snapshots);
      yield* Schema.encodeEffect(record)({ run, snapshots }).pipe(
        Effect.flatMap((data) =>
          fs.writeFileString(path.join(stage, "summary.json"), data, { mode: 0o600 }),
        ),
        Effect.andThen(fs.rename(stage, path.join(threadDir, run.id))),
        Effect.mapError((cause) => new RunEvidenceStoreError({ operation: "save", cause })),
      );
      return withUrls;
    },
    Effect.scoped,
    admission.withPermits(1),
  );

  const list = Effect.fn("RunEvidenceStore.list")(function* (threadId: ThreadId, before?: string) {
    const threadKey = threadKeyFor(threadId);
    const threadDir = path.join(root, threadKey);
    const entries = yield* fs.readDirectory(threadDir).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([]),
      ),
      Effect.mapError((cause) => new RunEvidenceStoreError({ operation: "list", cause })),
    );
    const ids = entries
      .filter((id) => storedId.test(id) && (before === undefined || id < before))
      .sort()
      .reverse()
      .slice(0, 11);
    const runs = yield* Effect.forEach(ids.slice(0, 10), (id) =>
      fs.readFileString(path.join(threadDir, id, "summary.json")).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(record)),
        Effect.mapError((cause) => new RunEvidenceStoreError({ operation: "list", cause })),
        Effect.flatMap(({ run, snapshots }) => addAssetUrls(threadKey, run, snapshots)),
      ),
    );
    const nextBefore = ids.length > 10 ? ids[9] : undefined;
    return { runs, ...(nextBefore === undefined ? {} : { nextBefore }) };
  });

  return RunEvidenceStore.of({ importRun, list });
});

export const layer = Layer.effect(RunEvidenceStore, make).pipe(
  Layer.provide(RunEvidenceImporter.layer),
);
