// @effect-diagnostics nodeBuiltinImport:off - Hash the same bytes that are checked and snapshotted.
import * as NodeCrypto from "node:crypto";
import {
  type ImportedRunEvidence,
  type RunEvidenceArtifact,
  type RunEvidenceImportInput,
  RunEvidenceOutcome,
  RunEvidenceSha256,
} from "@t3tools/contracts";
import { isNetworkPath } from "@t3tools/shared/path";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { openMediaFile, readMediaFileHeader } from "../assets/MediaFile.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

export class RunEvidenceImportError extends Schema.TaggedError<
  RunEvidenceImportError,
  { readonly brand: unique symbol }
>()("RunEvidenceImportError", {
  reason: Schema.Literals([
    "unsafe_path",
    "invalid_report",
    "read_failed",
    "limit_exceeded",
    "missing_report",
    "checksum_mismatch",
  ]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "unsafe_path":
        return "Evidence references an unsafe path.";
      case "invalid_report":
        return "The evidence report is invalid or unsupported.";
      case "read_failed":
        return "An evidence file could not be read.";
      case "limit_exceeded":
        return "The evidence exceeds the import size limit.";
      case "missing_report":
        return "A required evidence report is missing.";
      case "checksum_mismatch":
        return "An evidence artifact does not match its declared checksum.";
    }
  }
}

const UInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const GitSha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
const FragpipeReport = Schema.Struct({
  run: UInt,
  status: Schema.Literals(["Pass", "Fail", "Timeout"]),
  label: Schema.String,
  duration_secs: UInt,
  peer_count: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});
const DeclaredArtifact = Schema.Struct({
  path: Schema.String,
  sha256: RunEvidenceSha256,
  bytes: UInt,
});
const RegicideManifest = Schema.Struct({
  schema_version: Schema.Literals([2, 3]),
  target: Schema.Literal("regicide/game"),
  revision: GitSha,
  dirty: Schema.Boolean,
  declared_cells: UInt,
  captures: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      image: DeclaredArtifact,
      metadata: Schema.optionalKey(Schema.Record(Schema.String, DeclaredArtifact)),
    }),
  ).check(Schema.isMinLength(1)),
  coverage_contract: Schema.optionalKey(Schema.NullOr(DeclaredArtifact)),
  coverage_report: Schema.optionalKey(Schema.NullOr(DeclaredArtifact)),
});
const RegicideReport = Schema.Struct({
  schema_version: Schema.Literal(3),
  git: Schema.Struct({ sha: Schema.NullOr(GitSha), dirty: Schema.Boolean }),
  summary: Schema.Struct({
    total_cells: UInt,
    passed_cells: UInt,
    failed_cells: UInt,
    worker_timeout: UInt,
  }),
  cells: Schema.Array(
    Schema.Struct({
      scenario: Schema.String,
      viewport_label: Schema.String,
      capture_required: Schema.Boolean,
    }),
  ),
});
const Frame = Schema.Struct({
  fixture: Schema.String,
  png: Schema.String,
  sha256: RunEvidenceSha256,
  fixture_mode: Schema.Literal("domain_b_port_fixture"),
  adapter: Schema.JsonObject,
  prepared_pages: Schema.Array(Schema.JsonObject),
  provenance: Schema.Json,
  render_phase: Schema.String,
  proof: Schema.Json,
});
const VeyrCaptureManifest = Schema.Struct({
  head: GitSha,
  fixture_mode: Schema.Literal("domain_b_port_fixture"),
  cargo_lock_sha256: RunEvidenceSha256,
  pack_manifest_sha256: RunEvidenceSha256,
  pixel_checks: Schema.Json,
  frames: Schema.Array(Frame).check(Schema.isMinLength(1)),
  derived: Schema.Array(
    Schema.Struct({ png: Schema.String, source: Schema.String, sha256: RunEvidenceSha256 }),
  ),
});
const veyrReplayInputNames = [
  "scenario.postcard",
  "members.postcard",
  "catalog_or_pin.bin",
  "frame.vyrg",
];
const VeyrReplayManifest = Schema.Struct({
  format: Schema.Literal("veyr-r1-01d-phase1-evidence-v1"),
  case: Schema.String,
  source_sha: Schema.Union([GitSha, Schema.Literal("standalone-fixture")]),
  inputs_sha256: Schema.Record(Schema.String, RunEvidenceSha256).check(
    Schema.makeFilter(
      (digests) => veyrReplayInputNames.every((name) => Object.hasOwn(digests, name)),
      { expected: "all four canonical Veyr input digests" },
    ),
  ),
  genesis_sha256: RunEvidenceSha256,
  trace_sha256: RunEvidenceSha256,
  checkpoints_sha256: RunEvidenceSha256,
  first_divergent_tick: Schema.optionalKey(Schema.NullOr(UInt)),
  route_cleared: Schema.Boolean,
  outcome: Schema.optionalKey(RunEvidenceOutcome),
});
const ProducerSignature = Schema.Struct({
  run: Schema.optionalKey(Schema.Json),
  captures: Schema.optionalKey(Schema.Json),
  frames: Schema.optionalKey(Schema.Json),
  format: Schema.optionalKey(Schema.Json),
});

const MAX_REPORT_BYTES = 4 * 1024 * 1024;
const MAX_ARTIFACT_BYTES = 32 * 1024 * 1024;
const MAX_RUN_BYTES = 256 * 1024 * 1024;
const MAX_ARTIFACTS = 512;
const component = /^[\w.$@+() -]+$/;

// Artifact names are portable across hosts and never absolute, drive-qualified, or ADS paths.
const safeSegments = (value: string) => {
  const segments = value.split(/[\\/]/);
  return value.length <= 1024 &&
    segments.every(
      (part) => component.test(part) && part !== "." && part !== ".." && !/[. ]$/.test(part),
    )
    ? segments
    : null;
};

const artifactType = (name: string): Pick<RunEvidenceArtifact, "kind" | "mimeType"> => {
  if (/\.png$/i.test(name)) return { kind: "image", mimeType: "image/png" };
  if (/\.json$/i.test(name)) return { kind: "report", mimeType: "application/json" };
  if (/\.log$/i.test(name)) return { kind: "log", mimeType: "text/plain" };
  if (/\.(txt|sha256)$/i.test(name)) return { kind: "metadata", mimeType: "text/plain" };
  return { kind: "data", mimeType: "application/octet-stream" };
};

const decodeReport = <A>(schema: Schema.Decoder<A>, text: string) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(
    Effect.mapError((cause) => new RunEvidenceImportError({ reason: "invalid_report", cause })),
  );

// Veyr commits the postcard Vec<GhostCheckpoint>, not the text export it writes to disk.
function veyrCheckpointDigest(text: string): string | null {
  if (text !== "" && !text.endsWith("\n")) return null;
  const rows = text === "" ? [] : text.slice(0, -1).split("\n");
  const hash = NodeCrypto.createHash("sha256");
  const buffer = Buffer.alloc(10);
  const writeVarint = (value: bigint) => {
    let length = 0;
    while (value >= 128n) {
      buffer[length++] = Number(value & 127n) | 128;
      value >>= 7n;
    }
    buffer[length++] = Number(value);
    hash.update(buffer.subarray(0, length));
  };
  writeVarint(BigInt(rows.length));
  for (const row of rows) {
    const fields =
      /^(0|[1-9]\d{0,19}) (0|[1-9]\d{0,9}) ([a-f0-9]{64}) ([a-f0-9]{64}) ([a-f0-9]{64})$/.exec(row);
    if (!fields) return null;
    const [, sequence, tick, state, action, commitment] = fields;
    if (
      sequence === undefined ||
      tick === undefined ||
      state === undefined ||
      action === undefined ||
      commitment === undefined
    )
      return null;
    const seq = BigInt(sequence);
    const at = BigInt(tick);
    if (seq > 0xffff_ffff_ffff_ffffn || at > 0xffff_ffffn) return null;
    writeVarint(seq);
    writeVarint(at);
    hash.update(state, "hex").update(action, "hex").update(commitment, "hex");
  }
  return hash.digest("hex");
}

type Summary = Omit<
  ImportedRunEvidence,
  | "id"
  | "producer"
  | "artifacts"
  | "evidenceCompleteness"
  | "missingArtifacts"
  | "rawReportPath"
  | "importedAt"
>;

export class RunEvidenceImporter extends Context.Service<
  RunEvidenceImporter,
  {
    readonly inspect: <E = never>(
      input: RunEvidenceImportInput,
      snapshot?: (index: number, bytes: Uint8Array) => Effect.Effect<void, E>,
    ) => Effect.Effect<ImportedRunEvidence, RunEvidenceImportError | E>;
  }
>()("t3/evidence/RunEvidenceImporter") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const inspect = Effect.fn("RunEvidenceImporter.inspect")(function* <E>(
    input: RunEvidenceImportInput,
    snapshot?: (index: number, bytes: Uint8Array) => Effect.Effect<void, E>,
  ) {
    if (!path.isAbsolute(input.root) || isNetworkPath(input.root)) {
      return yield* new RunEvidenceImportError({ reason: "unsafe_path" });
    }
    const root = yield* fs
      .realPath(path.resolve(input.root))
      .pipe(
        Effect.mapError((cause) => new RunEvidenceImportError({ reason: "read_failed", cause })),
      );
    if (isNetworkPath(root)) return yield* new RunEvidenceImportError({ reason: "unsafe_path" });
    const reportSegments = safeSegments(input.reportPath);
    if (!reportSegments) return yield* new RunEvidenceImportError({ reason: "unsafe_path" });
    const rawReportPath = reportSegments.join("/");
    const reportDirectory = reportSegments.slice(0, -1).join("/");
    const besideReport = (name: string) => (reportDirectory ? `${reportDirectory}/${name}` : name);
    const artifacts = new Map<string, RunEvidenceArtifact>();
    const missing = new Set<string>();
    let totalBytes = 0;

    const resolve = Effect.fn("RunEvidenceImporter.resolveArtifact")(function* (
      segments: readonly string[],
    ) {
      let candidate = root;
      for (const segment of segments) {
        candidate = path.join(candidate, segment);
        const canonical = yield* fs.realPath(candidate).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed(null),
          ),
          Effect.mapError((cause) => new RunEvidenceImportError({ reason: "read_failed", cause })),
        );
        if (canonical === null) {
          const link = yield* fs.readLink(candidate).pipe(Effect.option);
          if (link._tag === "Some")
            return yield* new RunEvidenceImportError({ reason: "unsafe_path" });
          return null;
        }
        if (!isWithinRoot(path, canonical, root)) {
          return yield* new RunEvidenceImportError({ reason: "unsafe_path" });
        }
        candidate = canonical;
      }
      return candidate;
    });

    const read = Effect.fn("RunEvidenceImporter.readArtifact")(function* (
      filePath: string,
      limit: number,
    ) {
      const file = yield* openMediaFile(filePath).pipe(
        Effect.mapError((cause) => new RunEvidenceImportError({ reason: "read_failed", cause })),
      );
      if (!file) return yield* new RunEvidenceImportError({ reason: "unsafe_path" });
      if (file.info.size > BigInt(limit))
        return yield* new RunEvidenceImportError({ reason: "limit_exceeded" });
      const bytes = yield* readMediaFileHeader(filePath, file, Number(file.info.size) + 1).pipe(
        Effect.mapError((cause) => new RunEvidenceImportError({ reason: "read_failed", cause })),
      );
      if (BigInt(bytes.byteLength) !== file.info.size) {
        return yield* new RunEvidenceImportError({ reason: "read_failed" });
      }
      return bytes;
    }, Effect.scoped);

    const bind = Effect.fn("RunEvidenceImporter.bindArtifact")(function* (
      name: string,
      options?: {
        readonly sha256?: string;
        readonly bytes?: number;
        readonly text?: true;
        readonly optional?: true;
      },
    ) {
      const segments = safeSegments(name);
      if (!segments) return yield* new RunEvidenceImportError({ reason: "unsafe_path" });
      const relativePath = segments.join("/");
      const prior = artifacts.get(relativePath);
      if (prior && !options?.text) {
        if (
          (options?.sha256 !== undefined && options.sha256 !== prior.sha256) ||
          (options?.bytes !== undefined && options.bytes !== prior.sizeBytes)
        ) {
          return yield* new RunEvidenceImportError({ reason: "checksum_mismatch" });
        }
        return { text: undefined };
      }
      if (artifacts.size >= MAX_ARTIFACTS)
        return yield* new RunEvidenceImportError({ reason: "limit_exceeded" });
      const filePath = yield* resolve(segments);
      if (filePath === null) {
        if (!options?.optional) missing.add(relativePath);
        return null;
      }
      const bytes = yield* read(
        filePath,
        Math.min(options?.text ? MAX_REPORT_BYTES : MAX_ARTIFACT_BYTES, MAX_RUN_BYTES - totalBytes),
      );
      const sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
      if (
        (options?.sha256 !== undefined && options.sha256 !== sha256) ||
        (options?.bytes !== undefined && options.bytes !== bytes.byteLength) ||
        (prior !== undefined && prior.sha256 !== sha256)
      ) {
        return yield* new RunEvidenceImportError({ reason: "checksum_mismatch" });
      }
      if (!prior) {
        if (snapshot) yield* snapshot(artifacts.size, bytes);
        totalBytes += bytes.byteLength;
        artifacts.set(relativePath, {
          relativePath,
          ...artifactType(relativePath),
          sizeBytes: bytes.byteLength,
          sha256,
        });
        missing.delete(relativePath);
      }
      return { sha256, text: options?.text ? new TextDecoder().decode(bytes) : undefined };
    });

    const reportArtifact = yield* bind(rawReportPath, { text: true });
    if (reportArtifact?.text === undefined)
      return yield* new RunEvidenceImportError({ reason: "missing_report" });
    const raw = reportArtifact.text;
    const signature = yield* decodeReport(ProducerSignature, raw);
    const producer =
      input.producer ??
      (signature.captures !== undefined
        ? "regicide-visual"
        : signature.frames !== undefined
          ? "veyr-visual-capture"
          : signature.format !== undefined
            ? "veyr-cross-arch-replay"
            : signature.run !== undefined
              ? "fragpipe"
              : undefined);
    if (!producer) return yield* new RunEvidenceImportError({ reason: "invalid_report" });
    let summary: Summary;
    switch (producer) {
      case "fragpipe": {
        const report = yield* decodeReport(FragpipeReport, raw);
        if (
          input.expectedPeerCount !== undefined &&
          report.peer_count !== undefined &&
          input.expectedPeerCount !== report.peer_count
        )
          return yield* new RunEvidenceImportError({ reason: "invalid_report" });
        const count = input.expectedPeerCount ?? report.peer_count;
        const target = yield* bind(besideReport("target.txt"), { text: true, optional: true });
        const directory = path.dirname(path.join(root, ...reportSegments));
        const directoryParts = directory.split(/[\\/]/);
        const declaredMode =
          input.fragpipeMode ??
          (directoryParts.some((part) => /(?:^|_)android-1v1$/.test(part)) ||
          (yield* resolve([...reportSegments.slice(0, -1), "desktop-listening-peer.log"])) !== null
            ? "android-1v1"
            : target !== null ||
                report.label.startsWith("LANDSCAPE_SCREENSHOT:") ||
                directoryParts.some((part) => /(?:^|_)android-ui$/.test(part))
              ? "android-ui"
              : undefined);
        const peerLogs =
          declaredMode === undefined || declaredMode === "tournament"
            ? (yield* fs
                .readDirectory(directory)
                .pipe(
                  Effect.mapError(
                    (cause) => new RunEvidenceImportError({ reason: "read_failed", cause }),
                  ),
                ))
                .filter((name) => /^peer-(?:0|[1-9]\d*)\.log$/.test(name))
                .sort()
            : [];
        const mode =
          declaredMode ??
          (peerLogs.length > 0 || count !== undefined ? "tournament" : "direct-1v1");
        const android = mode === "android-ui" || mode === "android-1v1";
        const fields = target?.text ?? "";
        const serial = /^adb_serial=Some\("([^"\r\n]*)"\)\r?$/m.exec(fields)?.[1];
        const appId = /^package=([\w.]+)\r?$/m.exec(fields)?.[1];
        const activity = /^activity=([\w.$/]+)\r?$/m.exec(fields)?.[1];
        const kind = android
          ? (/^target=(Emulator|Device)\r?$/m.exec(fields)?.[1]?.toLowerCase() ?? "android")
          : "lan";
        if (mode === "tournament") {
          if (count !== undefined && count >= MAX_ARTIFACTS)
            return yield* new RunEvidenceImportError({ reason: "limit_exceeded" });
          for (const name of peerLogs) yield* bind(besideReport(name));
          if (count === undefined || peerLogs.some((name) => Number(name.slice(5, -4)) >= count)) {
            missing.add("fragpipe:peer-count");
          }
          if (count !== undefined) {
            for (let peer = 0; peer < count; peer++) {
              const name = besideReport(`peer-${peer}.log`);
              if (!artifacts.has(name)) missing.add(name);
            }
          }
        } else {
          const files =
            mode === "android-ui"
              ? ["target.txt", "android-logcat.log", "screenshot.png"]
              : mode === "android-1v1"
                ? ["target.txt", "android-logcat.log", "desktop-listening-peer.log"]
                : ["listener.log", "remote.log"];
          for (const name of files) yield* bind(besideReport(name));
        }
        const fixture = /^LANDSCAPE_SCREENSHOT:([\w.-]+)$/.exec(report.label)?.[1];
        summary = {
          schemaVersion: null,
          command: `fragpipe ${mode}`,
          gitRevision: null,
          dirty: null,
          fixture: fixture && (!serial || !fixture.includes(serial)) ? fixture : null,
          target: {
            kind,
            ...(appId && (!serial || !appId.includes(serial)) ? { appId } : {}),
            ...(activity && (!serial || !activity.includes(serial)) ? { activity } : {}),
          },
          runnerOutcome:
            report.status === "Pass" ? "pass" : report.status === "Timeout" ? "timeout" : "fail",
          rendererOnly: false,
        };
        break;
      }
      case "regicide-visual": {
        const manifest = yield* decodeReport(RegicideManifest, raw);
        const reportFile = yield* bind(input.runReportPath ?? besideReport("run_report.json"), {
          text: true,
        });
        const report =
          reportFile?.text === undefined
            ? null
            : yield* decodeReport(RegicideReport, reportFile.text);
        const captured = new Set(manifest.captures.map(({ id }) => id));
        if (
          captured.size !== manifest.declared_cells ||
          manifest.captures.length !== captured.size ||
          (report && (report.git.sha !== manifest.revision || report.git.dirty !== manifest.dirty))
        ) {
          return yield* new RunEvidenceImportError({ reason: "invalid_report" });
        }
        for (const cell of manifest.captures) {
          yield* bind(cell.image.path, cell.image);
          for (const entry of Object.values(cell.metadata ?? {})) yield* bind(entry.path, entry);
        }
        if (manifest.coverage_contract)
          yield* bind(manifest.coverage_contract.path, manifest.coverage_contract);
        else if (manifest.schema_version === 3) missing.add("regicide:coverage_contract");
        if (manifest.coverage_report)
          yield* bind(manifest.coverage_report.path, manifest.coverage_report);
        else if (manifest.schema_version === 3) missing.add("regicide:coverage_report");
        for (const cell of report?.cells ?? []) {
          const id = `${cell.scenario}/${cell.viewport_label}`;
          if (cell.capture_required && !captured.has(id)) missing.add(`capture:${id}`);
        }
        const counts = report?.summary;
        summary = {
          schemaVersion: manifest.schema_version,
          command: "visual-test",
          gitRevision: manifest.revision,
          dirty: manifest.dirty,
          fixture: null,
          target: { kind: "visual", appId: manifest.target },
          runnerOutcome:
            !counts || counts.total_cells === 0
              ? "not_evaluated"
              : counts.failed_cells > 0
                ? counts.failed_cells === counts.worker_timeout
                  ? "timeout"
                  : "fail"
                : counts.passed_cells === counts.total_cells
                  ? "pass"
                  : "not_evaluated",
          rendererOnly: false,
        };
        break;
      }
      case "veyr-visual-capture": {
        const manifest = yield* decodeReport(VeyrCaptureManifest, raw);
        for (const frame of manifest.frames) {
          const image = besideReport(frame.png);
          yield* bind(image, frame);
          if (!frame.png.endsWith(".png"))
            return yield* new RunEvidenceImportError({ reason: "invalid_report" });
          const fixtureFile = yield* bind(`${image.slice(0, -4)}.json`, { text: true });
          if (fixtureFile?.text !== undefined) {
            const fixture = yield* decodeReport(Frame, fixtureFile.text);
            if (!Schema.toEquivalence(Frame)(fixture, frame)) {
              return yield* new RunEvidenceImportError({ reason: "checksum_mismatch" });
            }
          }
        }
        for (const derived of manifest.derived) {
          yield* bind(besideReport(derived.png), derived);
          yield* bind(besideReport(derived.source));
        }
        summary = {
          schemaVersion: null,
          command: "visual_capture_worker",
          gitRevision: manifest.head,
          dirty: false,
          fixture: manifest.fixture_mode,
          target: { kind: "renderer", appId: "veyr" },
          runnerOutcome: "pass",
          rendererOnly: true,
          visualCapture: {
            pixelChecks: manifest.pixel_checks,
            frames: manifest.frames.map((frame) => ({
              fixture: frame.fixture,
              adapter: frame.adapter,
              renderPhase: frame.render_phase,
              preparedPages: frame.prepared_pages,
              provenance: frame.provenance,
              pixelProof: frame.proof,
            })),
          },
        };
        break;
      }
      case "veyr-cross-arch-replay": {
        const report = yield* decodeReport(VeyrReplayManifest, raw);
        for (const [file, sha256] of Object.entries(report.inputs_sha256))
          yield* bind(besideReport(file), { sha256 });
        const split = reportSegments.at(-3) === "bundles";
        const outputDirectory = split
          ? [...reportSegments.slice(0, -3), reportSegments.at(-2)].join("/")
          : reportDirectory;
        const outputPath = (name: string) =>
          outputDirectory ? `${outputDirectory}/${name}` : name;
        const hasOutput = (name: string) => resolve(outputPath(name).split("/"));
        const w1 = report.case.startsWith("w1-");
        const recorder =
          (yield* hasOutput("aarch64.trace")) !== null ||
          (yield* hasOutput("aarch64.checkpoints")) !== null ||
          (split &&
            ((yield* hasOutput("aarch64.sha256")) !== null ||
              (yield* hasOutput("aarch64.manifest.sha256")) !== null)) ||
          (w1 && (yield* hasOutput("aarch64.genesis_raw_120")) !== null)
            ? "aarch64"
            : (yield* hasOutput("local-recorder.trace")) !== null ||
                (yield* hasOutput("local-recorder.checkpoints")) !== null ||
                (split &&
                  ((yield* hasOutput("local-recorder.sha256")) !== null ||
                    (yield* hasOutput("local-recorder.manifest.sha256")) !== null)) ||
                (w1 && (yield* hasOutput("local-recorder.genesis_raw_120")) !== null)
              ? "local-recorder"
              : "aarch64";
        const prefixes = split ? ["x86_64.", `${recorder}.`] : ["x86_64.", `${recorder}.`, ""];
        for (const prefix of prefixes) {
          const options = {
            text: true,
            ...(prefix === "" ? { optional: true as const } : {}),
          } as const;
          const trace = yield* bind(outputPath(`${prefix}trace`), {
            sha256: report.trace_sha256,
            ...options,
          });
          const checkpoints = yield* bind(outputPath(`${prefix}checkpoints`), options);
          if (
            checkpoints?.text !== undefined &&
            veyrCheckpointDigest(checkpoints.text) !== report.checkpoints_sha256
          ) {
            return yield* new RunEvidenceImportError({ reason: "checksum_mismatch" });
          }
          if (w1) {
            const genesisHex = (yield* bind(
              outputPath(`${prefix}genesis_raw_120`),
              options,
            ))?.text?.trim();
            if (
              genesisHex !== undefined &&
              (!/^[0-9a-f]{240}$/.test(genesisHex) ||
                NodeCrypto.createHash("sha256").update(genesisHex, "hex").digest("hex") !==
                  report.genesis_sha256)
            ) {
              return yield* new RunEvidenceImportError({ reason: "checksum_mismatch" });
            }
          } else if (trace?.text !== undefined) {
            const genesisHex = /^genesis_raw_121 (\S+)\n/.exec(trace.text)?.[1];
            if (
              genesisHex === undefined ||
              !/^[0-9a-f]{242}$/.test(genesisHex) ||
              NodeCrypto.createHash("sha256").update(genesisHex, "hex").digest("hex") !==
                report.genesis_sha256
            ) {
              return yield* new RunEvidenceImportError({ reason: "checksum_mismatch" });
            }
          }
          if (split) {
            // The producer names the frame.vyrg receipt <role>.sha256; each trace is checked above.
            const frameReceipt = yield* bind(outputPath(`${prefix}sha256`), { text: true });
            const manifestReceipt = yield* bind(outputPath(`${prefix}manifest.sha256`), {
              text: true,
            });
            if (
              (frameReceipt?.text !== undefined &&
                frameReceipt.text.trim() !== report.inputs_sha256["frame.vyrg"]) ||
              (manifestReceipt?.text !== undefined &&
                manifestReceipt.text.trim() !== reportArtifact.sha256)
            )
              return yield* new RunEvidenceImportError({ reason: "checksum_mismatch" });
          }
        }
        const standalone = report.source_sha === "standalone-fixture";
        summary = {
          schemaVersion: report.format,
          command: "cross_arch_v2",
          gitRevision: standalone ? null : report.source_sha,
          dirty: null,
          fixture: report.case,
          target: { kind: "cross-arch-replay", appId: "veyr" },
          runnerOutcome:
            report.first_divergent_tick != null ? "fail" : (report.outcome ?? "not_evaluated"),
          rendererOnly: false,
          replayDigests: {
            genesisSha256: report.genesis_sha256,
            traceSha256: report.trace_sha256,
            checkpointsSha256: report.checkpoints_sha256,
            firstDivergentTick: report.first_divergent_tick ?? null,
          },
        };
        break;
      }
    }
    const now = yield* DateTime.now;
    return {
      ...summary,
      producer,
      rawReportPath,
      id: `${String(DateTime.toEpochMillis(now)).padStart(13, "0")}-${NodeCrypto.randomUUID()}`,
      evidenceCompleteness: missing.size ? ("incomplete" as const) : ("complete" as const),
      missingArtifacts: [...missing],
      artifacts: [...artifacts.values()],
      importedAt: DateTime.formatIso(now),
    };
  });

  return RunEvidenceImporter.of({ inspect });
});

export const layer = Layer.effect(RunEvidenceImporter, make);
