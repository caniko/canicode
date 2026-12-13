import * as Schema from "effect/Schema";

export const RunEvidenceProducer = Schema.Literals([
  "fragpipe",
  "regicide-visual",
  "veyr-visual-capture",
  "veyr-cross-arch-replay",
]);
export type RunEvidenceProducer = typeof RunEvidenceProducer.Type;

export const RunEvidenceOutcome = Schema.Literals([
  "pass",
  "fail",
  "timeout",
  "blocked",
  "cancelled",
  "not_evaluated",
]);

export const RunEvidenceCompleteness = Schema.Literals(["complete", "incomplete"]);

export const RunEvidenceSha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const RunEvidenceArtifact = Schema.Struct({
  relativePath: Schema.String,
  kind: Schema.Literals(["image", "report", "log", "metadata", "data"]),
  mimeType: Schema.String,
  sizeBytes: NonNegativeInt,
  sha256: RunEvidenceSha256,
  assetUrl: Schema.optionalKey(Schema.String),
});
export type RunEvidenceArtifact = typeof RunEvidenceArtifact.Type;

export const ImportedRunEvidence = Schema.Struct({
  id: Schema.String,
  producer: RunEvidenceProducer,
  schemaVersion: Schema.NullOr(Schema.Union([Schema.Int, Schema.String])),
  command: Schema.String,
  gitRevision: Schema.NullOr(Schema.String),
  dirty: Schema.NullOr(Schema.Boolean),
  fixture: Schema.NullOr(Schema.String),
  target: Schema.Struct({
    kind: Schema.String,
    appId: Schema.optionalKey(Schema.String),
    activity: Schema.optionalKey(Schema.String),
  }),
  runnerOutcome: RunEvidenceOutcome,
  evidenceCompleteness: RunEvidenceCompleteness,
  missingArtifacts: Schema.Array(Schema.String),
  rendererOnly: Schema.Boolean,
  visualCapture: Schema.optionalKey(
    Schema.Struct({
      pixelChecks: Schema.Json,
      frames: Schema.Array(
        Schema.Struct({
          fixture: Schema.String,
          adapter: Schema.Json,
          renderPhase: Schema.String,
          preparedPages: Schema.Json,
          provenance: Schema.Json,
          pixelProof: Schema.Json,
        }),
      ),
    }),
  ),
  replayDigests: Schema.optionalKey(
    Schema.Struct({
      genesisSha256: RunEvidenceSha256,
      traceSha256: RunEvidenceSha256,
      checkpointsSha256: RunEvidenceSha256,
      firstDivergentTick: Schema.NullOr(NonNegativeInt),
    }),
  ),
  artifacts: Schema.Array(RunEvidenceArtifact),
  rawReportPath: Schema.String,
  importedAt: Schema.String,
});
export type ImportedRunEvidence = typeof ImportedRunEvidence.Type;

export const RunEvidenceImportInput = Schema.Struct({
  root: Schema.NonEmptyString.annotate({
    description: "Absolute directory on the server that contains the evidence.",
  }),
  reportPath: Schema.NonEmptyString.annotate({
    description: "Path to the producer report or manifest, relative to root.",
  }),
  producer: Schema.optionalKey(RunEvidenceProducer),
  runReportPath: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        "Regicide run report relative to root. Defaults to run_report.json beside the capture manifest.",
    }),
  ),
  fragpipeMode: Schema.optionalKey(
    Schema.Literals(["direct-1v1", "android-1v1", "android-ui", "tournament"]).annotate({
      description: "Override Fragpipe mode detection for relocated run directories.",
    }),
  ),
  expectedPeerCount: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(0)).annotate({
      description: "Expected Fragpipe tournament peer count from the run configuration.",
    }),
  ),
});
export type RunEvidenceImportInput = typeof RunEvidenceImportInput.Type;
