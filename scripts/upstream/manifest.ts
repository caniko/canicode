import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { attempt, failure, repo } from "./runtime.ts";

export const archiveLimit = 8 * 1024 * 1024;
export const manifestLimit = 16 * 1024 * 1024;
export const timestamp = (s: string) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) &&
  !s.startsWith("0000") && Number.isFinite(Date.parse(s)) && DateTime.formatIso(DateTime.makeUnsafe(s)) === s;
const instant = Schema.String.check(Schema.makeFilter(timestamp));
const text = Schema.String.check(Schema.isPattern(/\S/));
const oid = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const tag = Schema.String.check(Schema.isPattern(/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/));
const advisory = Schema.String.check(Schema.isPattern(/^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i));
const repository = Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/));
const ref = Schema.String.check(Schema.makeFilter((s) => s.length > 0 && !Array.from(s).some((c) => c < " " || c === "\x7f")));
const version = Schema.Int.check(Schema.isGreaterThan(0));
const optionalText = Schema.optionalKey(Schema.NullOr(text));
const strings = Schema.Array(Schema.NonEmptyString);
const common = {
  candidateId: text, repo: repository, title: Schema.String, policyVersion: version,
  securityReviewRequired: Schema.optionalKey(Schema.Boolean), platformReviewRequired: Schema.optionalKey(Schema.Boolean),
  ref: optionalText, url: optionalText, patchIdHint: optionalText, sha: optionalText, tag: optionalText,
  advisoryId: optionalText, oldTip: optionalText, newTip: optionalText, updatedAt: optionalText,
  paths: Schema.optionalKey(strings), refs: Schema.optionalKey(strings), relevantPaths: Schema.optionalKey(strings),
  excludedPaths: Schema.optionalKey(strings), exclusionRules: Schema.optionalKey(strings),
};
const commit = Schema.Struct({
  ...common, kind: Schema.Literal("commit"), sha: oid, severity: Schema.Literals(["P0", "P1", "P2"]),
  refs: Schema.Array(ref), relevantPaths: strings, excludedPaths: strings, exclusionRules: strings,
  inUpstreamMain: Schema.Boolean, inCanicodeStable: Schema.Boolean, isMergeCommit: Schema.Boolean,
  hasMergeConflictHunks: Schema.Boolean, securityReviewRequired: Schema.Boolean, platformReviewRequired: Schema.Boolean,
});
const candidate = Schema.Union([
  commit,
  Schema.Struct({ ...common, kind: Schema.Literal("release_tag"), tag, sha: oid,
    severity: Schema.Literal("P1"), platformReviewRequired: Schema.Literal(true) }),
  Schema.Struct({ ...common, kind: Schema.Literal("security_advisory"), advisoryId: advisory, updatedAt: instant,
    severity: Schema.Literal("P0"), securityReviewRequired: Schema.Literal(true) }),
  Schema.Struct({ ...common, kind: Schema.Literal("ref_rewritten"), ref, oldTip: oid, newTip: oid, severity: Schema.Literal("P0") }),
]);
const manifest = Schema.Struct({
  schemaVersion: Schema.Literal(1), policyVersion: version, generatedAt: instant,
  scanComplete: Schema.Literal(true), errors: Schema.Tuple([]),
  canicodeBaseline: Schema.Struct({ upstreamTag: tag, upstreamCommit: oid, effectVersion: text }),
  refCursors: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Struct({
    tip: oid, status: Schema.Literals(["active", "rewritten", "deleted"]),
  }))),
  ghsaCursors: Schema.Record(Schema.String, Schema.Struct({
    latestUpdatedAt: Schema.NullOr(instant), seenIds: Schema.Array(advisory),
  })),
  candidates: Schema.Array(candidate),
});
export type Manifest = typeof manifest.Type;
export type Commit = typeof commit.Type;
type Seed = { candidateId: string; repo: string; kind: "operational_gap"; title: string; scope: string;
  policyVersion: number; severity: "P1"; securityReviewRequired: boolean; platformReviewRequired: boolean };
export type Candidate = typeof candidate.Type | Seed;
const isManifest = Schema.is(manifest);
const isRepository = Schema.is(repository);
const isRef = Schema.is(ref);

export const readManifest = (raw: Uint8Array) => attempt(() => {
  const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw), (key, value: unknown) => {
    if (!key.isWellFormed() || (typeof value === "string" && !value.isWellFormed())) throw failure("invalid UTF-8");
    return value;
  });
  if (!isManifest(data)) throw failure("invalid or incomplete upstream manifest");
  for (const [name, cursors] of Object.entries(data.refCursors)) {
    if (!isRepository(name) || !Object.keys(cursors).every(isRef)) throw failure("invalid ref cursor");
  }
  for (const [name, cursor] of Object.entries(data.ghsaCursors)) {
    if (!isRepository(name) || (!cursor.latestUpdatedAt && cursor.seenIds.length)) throw failure("invalid GHSA cursor");
  }
  const ids = new Set<string>();
  for (const c of data.candidates) {
    const key = c.kind === "commit" ? c.sha : c.kind === "security_advisory" ? c.advisoryId :
      c.kind === "release_tag" ? c.tag : `${c.ref}:${c.oldTip}:${c.newTip}`;
    if (c.candidateId !== `v1:${c.repo}:${c.kind}:${key}` || c.policyVersion !== data.policyVersion || ids.has(c.candidateId)) {
      throw failure("invalid or duplicate candidate in upstream manifest");
    }
    ids.add(c.candidateId);
  }
  return data;
}, "invalid or incomplete upstream manifest");

const seed = (slug: string, title: string, scope: string, security = false, platform = false): Seed => ({
  candidateId: `seed:v1:${slug}`, repo, kind: "operational_gap", title, scope, policyVersion: 1, severity: "P1",
  securityReviewRequired: security, platformReviewRequired: platform,
});
export const seeds = [
  seed("android-release-race-signing", "Qualify Android release races and signing",
    "Trace concurrent Android release jobs, verify upload ordering and APK signing, and attach reproducible release receipts.", true, true),
  seed("cli-npm-distribution", "Qualify Canicode CLI npm distribution",
    "Verify @canicode/cli publish and install, platform archive selection, and launching the standalone binary without a source checkout.", false, true),
  seed("s2code-delta-07f100a4-e8f49e90", "Review the S2Code foundation delta",
    "Inventory relevant changes from 07f100a4 to e8f49e90 against Canicode main; retain the existing scope exclusions and record per-change decisions."),
  seed("omp-branches-and-parity", "Qualify OMP branches and client parity",
    "Review feature-branch drift and qualify OMP transcripts, subagent cards, and related behavior across Canicode clients."),
  seed("device-qualification-receipts", "Collect Canicode device qualification receipts",
    "Record exact tested revisions, device and client versions, pairing and connection results, and remaining gaps. Do not mark untested paths as passing."),
];
