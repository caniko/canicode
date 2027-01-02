import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import policy from "../../docs/internals/upstream-watch.json" with { type: "json" };
import { attempt, failure } from "./runtime.ts";

export const archiveLimit = 8 * 1024 * 1024;
export const manifestLimit = 16 * 1024 * 1024;
export const timestamp = (s: string) =>
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) &&
  !s.startsWith("0000") &&
  Number.isFinite(Date.parse(s)) &&
  DateTime.formatIso(DateTime.makeUnsafe(s)) === s;
const instant = Schema.String.check(Schema.makeFilter(timestamp));
const text = Schema.String.check(Schema.isPattern(/\S/));
const oid = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const tag = Schema.String.check(
  Schema.isPattern(/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/),
);
const advisory = Schema.String.check(
  Schema.isPattern(/^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i),
);
const repository = Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/));
const ref = Schema.String.check(
  Schema.makeFilter((s) => s.length > 0 && !Array.from(s).some((c) => c < " " || c === "\x7f")),
);
const version = Schema.Literal(2);
const strings = Schema.Array(Schema.NonEmptyString);
const common = {
  candidateId: text,
  repo: repository,
  title: Schema.String,
  policyVersion: version,
};
const member = Schema.Struct({
  sha: oid,
  patchId: oid,
  title: Schema.String,
  severity: Schema.Literals(["P0", "P1"]),
  refs: Schema.Array(ref),
  relevantPaths: strings,
  excludedPaths: strings,
  exclusionRules: strings,
  securityReviewRequired: Schema.Boolean,
  platformReviewRequired: Schema.Boolean,
});
const commit = Schema.Struct({
  ...common,
  kind: Schema.Literal("commit"),
  sha: oid,
  members: Schema.NonEmptyArray(member),
  also_seen_in: Schema.Array(repository),
});
const candidate = Schema.Union([
  commit,
  Schema.Struct({
    ...common,
    kind: Schema.Literal("signature"),
    sha: oid,
    severity: Schema.Literal("P0"),
  }),
  Schema.Struct({
    ...common,
    kind: Schema.Literal("security_advisory"),
    advisoryId: advisory,
    updatedAt: instant,
    severity: Schema.Literal("P0"),
    securityReviewRequired: Schema.Literal(true),
  }),
  Schema.Struct({
    ...common,
    kind: Schema.Literal("ref_rewritten"),
    ref,
    oldTip: oid,
    newTip: oid,
    severity: Schema.Literal("P0"),
  }),
]);
const manifest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  policyVersion: version,
  generatedAt: instant,
  scanComplete: Schema.Literal(true),
  errors: Schema.Tuple([]),
  canicodeHead: oid,
  commitsBehindMain: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  wave: Schema.NullOr(
    Schema.Struct({ baseTag: tag, baseCommit: oid, targetTag: tag, targetCommit: oid }),
  ),
  references: Schema.Array(
    Schema.Struct({ repo: repository, merge: oid, commits: Schema.Array(oid), paths: strings }),
  ),
  canicodeBaseline: Schema.Struct({ upstreamTag: tag, upstreamCommit: oid, effectVersion: text }),
  refCursors: Schema.Record(
    Schema.String,
    Schema.Record(
      Schema.String,
      Schema.Struct({
        tip: oid,
        status: Schema.Literals(["active", "rewritten", "deleted"]),
      }),
    ),
  ),
  ghsaCursors: Schema.Record(
    Schema.String,
    Schema.Struct({
      latestUpdatedAt: Schema.NullOr(instant),
      seenIds: Schema.Array(advisory),
      historyComplete: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  candidates: Schema.Array(candidate),
});
export type Manifest = typeof manifest.Type;
export type Commit = typeof commit.Type;
export type Candidate = typeof candidate.Type;
export type FastEvent = Exclude<Candidate, Commit>;
export const forks = policy.collectionOrder.slice(0, -1);
export const isTag = Schema.is(tag);
const isManifest = Schema.is(manifest);
const isRepository = Schema.is(repository);
const isRef = Schema.is(ref);

export const readManifest = (raw: Uint8Array) =>
  attempt(() => {
    const data: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(raw),
      (key, value: unknown) => {
        if (!key.isWellFormed() || (typeof value === "string" && !value.isWellFormed()))
          throw failure("invalid UTF-8");
        return value;
      },
    );
    if (!isManifest(data)) throw failure("invalid or incomplete upstream manifest");
    for (const [name, cursors] of Object.entries(data.refCursors)) {
      if (!isRepository(name) || !Object.keys(cursors).every(isRef))
        throw failure("invalid ref cursor");
    }
    for (const [name, cursor] of Object.entries(data.ghsaCursors)) {
      if (!isRepository(name) || (!cursor.latestUpdatedAt && cursor.seenIds.length))
        throw failure("invalid GHSA cursor");
    }
    if (
      data.wave &&
      (data.wave.baseTag !== data.canicodeBaseline.upstreamTag ||
        data.wave.baseCommit !== data.canicodeBaseline.upstreamCommit ||
        data.wave.targetTag.localeCompare(data.wave.baseTag, "en", { numeric: true }) <= 0)
    )
      throw failure("invalid wave");
    const ids = new Set<string>();
    const patches = new Set<string>();
    const members = new Set<string>();
    let order = -1;
    for (const c of data.candidates) {
      const key =
        c.kind === "ref_rewritten"
          ? `${c.ref}:${c.oldTip}:${c.newTip}`
          : c.kind === "security_advisory"
            ? c.advisoryId
            : c.sha;
      if (
        c.kind === "signature" &&
        !policy.classificationRules.fastLaneP0.subjectPatterns.some((pattern) =>
          new RegExp(pattern, "i").test(c.title),
        )
      ) {
        throw failure("unrecognized fast-lane signature in upstream manifest");
      }
      if (c.kind === "commit") {
        const index = forks.indexOf(c.repo);
        if (
          index < 0 ||
          index < order ||
          c.also_seen_in.some((repo) => forks.indexOf(repo) <= index) ||
          c.members.some((item) => !item.relevantPaths.length || !item.refs.length)
        ) {
          throw failure("invalid fork candidate in upstream manifest");
        }
        order = index;
        for (const item of c.members) {
          if (members.has(item.sha) || patches.has(item.patchId))
            throw failure("duplicate patch in upstream manifest");
          members.add(item.sha);
          patches.add(item.patchId);
        }
      }
      if (
        !policy.collectionOrder.includes(c.repo) ||
        c.candidateId !== `v2:${c.repo}:${c.kind}:${key}` ||
        ids.has(c.candidateId)
      ) {
        throw failure("invalid or duplicate candidate in upstream manifest");
      }
      ids.add(c.candidateId);
    }
    return data;
  }, "invalid or incomplete upstream manifest");
