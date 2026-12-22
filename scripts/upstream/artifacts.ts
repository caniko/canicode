import * as DateTime from "effect/DateTime";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import { type Ledger, type Hosted, ingest, one, rows, transaction } from "./ledger.ts";
import { archiveLimit, manifestLimit, readManifest } from "./manifest.ts";
import { ensure, gh, github, parse, repo, root, run } from "./runtime.ts";

const actions = `${root}/actions`;
const artifactName = "canicode-upstream-watch-candidates";
// The attempt key protects an unfinished listing. Zero means the listing
// itself showed a retention gap; positive IDs protect individual downloads.
const awaitingListing = -1;
interface Run {
  id: number;
  run_attempt: number;
  status: string;
  conclusion: string;
  event: string;
  head_repository: { full_name: string } | null;
  run_started_at?: string;
  created_at?: string;
  updated_at: string;
  head_sha: string;
}
interface Artifact {
  id: number;
  name: string;
  created_at: string;
  expired: boolean;
  size_in_bytes?: number;
}
interface RunPage {
  workflow_runs: Run[];
  total_count: number;
}
interface ArtifactPage {
  artifacts: Artifact[];
  total_count: number;
}
interface Download {
  hosted: Hosted;
  artifact: Artifact;
  key: string;
  attempt: string;
}
interface Gap {
  key: string;
  run: number;
  attempt: number;
  artifact: number;
}
interface History {
  runs: Run[];
  truncated: boolean;
  completed: boolean;
}

export const history = Effect.fn("Artifacts.history")(function* () {
  const data = yield* gh([
    "--paginate",
    "--slurp",
    "-X",
    "GET",
    `${actions}/workflows/upstream-watch.yml/runs`,
    "-f",
    "branch=main",
    "-F",
    "per_page=100",
  ]);
  const pages = yield* parse<RunPage[]>(data);
  const all = pages.flatMap((page) => page.workflow_runs);
  const truncated = all.length >= 1000 || pages.some((page) => page.total_count > all.length);
  const runs = all.filter(
    (r) =>
      ["schedule", "workflow_dispatch"].includes(r.event) && r.head_repository?.full_name === repo,
  );
  return { runs, truncated, completed: runs.some((r) => r.status === "completed") };
});
const download = Effect.fn("Artifacts.download")(function* (artifact: Artifact) {
  yield* ensure(
    (artifact.size_in_bytes ?? 0) <= archiveLimit,
    `compressed GitHub artifact exceeds ${archiveLimit} bytes`,
  );
  const zip = yield* gh([`${actions}/artifacts/${artifact.id}/zip`], { limit: archiveLimit });
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const file = paths.join(yield* fs.makeTempDirectoryScoped(), "artifact.zip");
  yield* fs.writeFile(file, zip, { mode: 0o600 });
  // Stream only the fixed member. unzip verifies the CRC; the child scope also
  // bounds actual output for archives with misleading directory entries.
  const data = yield* run("unzip", ["-p", file, "upstream-watch-candidates.json"], {
    limit: manifestLimit,
  });
  const result = yield* Effect.result(readManifest(data));
  if (Result.isSuccess(result)) return result.success;
  // Retained v1 runs still occur in the Actions listing after migration.
  // Record their delivery, but never import their raw commits or advance v2 cursors.
  const archive = yield* parse<{
    schemaVersion: number;
    policyVersion: number;
    scanComplete: boolean;
  }>(data);
  if (archive?.schemaVersion === 1 && archive.policyVersion === 1 && archive.scanComplete === true)
    return;
  return yield* result.failure;
}, Effect.scoped);

export const collect = Effect.fn("Artifacts.collect")(function* (
  db: Ledger,
  window: History,
  dry: boolean,
) {
  const seen = new Map<string, string>();
  const known = new Map<string, Set<number>>();
  const recovered = new Set<string>();
  const recoveredAttempts = new Set<string>();
  let oldest = "";
  let watermark = "";
  for (const r of rows<{ run_key: string; artifact_created_at: string }>(
    db,
    "SELECT run_key,artifact_created_at FROM ingested_runs WHERE run_id IS NOT NULL",
  )) {
    seen.set(r.run_key, r.artifact_created_at);
    if (!oldest || r.artifact_created_at < oldest) oldest = r.artifact_created_at;
    if (r.artifact_created_at > watermark) watermark = r.artifact_created_at;
  }
  for (const r of rows<{ artifact_id: number; run_id: number; attempt: number }>(
    db,
    "SELECT * FROM missing_artifacts",
  )) {
    if (r.artifact_id === awaitingListing) continue;
    const id = `${r.run_id}:${r.attempt}`;
    const gaps = known.get(id) ?? new Set<number>();
    gaps.add(r.artifact_id);
    known.set(id, gaps);
  }
  for (const { artifact_key: key } of rows<{ artifact_key: string }>(
    db,
    "SELECT artifact_key FROM recovered_artifacts",
  )) {
    recovered.add(key);
    recoveredAttempts.add(key.split(":", 2).join(":"));
  }
  // A disconnected window must never prove its own coverage on the next poll.
  const prior = one<{ anchor: string | null }>(db, "SELECT anchor FROM run_history_gap");
  const overlap = window.runs.some((run) => {
    for (let n = run.run_attempt; n >= 1; n--) {
      const id = `${run.id}:${n}`;
      if (prior ? prior.anchor === id : seen.has(id)) return true;
    }
    return false;
  });
  const disconnected =
    prior?.anchor === null
      ? window.truncated || !window.runs.length
      : (prior !== undefined || window.truncated) && !overlap;
  if (disconnected) {
    db.exec(`INSERT OR IGNORE INTO run_history_gap VALUES (1, (SELECT run_key FROM ingested_runs
      WHERE run_key=run_id||':'||attempt ORDER BY run_id DESC,attempt DESC LIMIT 1))`);
    yield* Console.error(
      "GitHub run listing is truncated or disconnected. Integration blocked until the listing reaches the last covered run, or returns in full on first import.",
    );
  } else if (window.truncated)
    yield* Console.error(
      "GitHub run listing is truncated. Previously ingested history overlaps this window.",
    );
  const at = DateTime.formatIso(yield* DateTime.now);
  const insert = db.prepare(`INSERT OR IGNORE INTO missing_artifacts SELECT ?,?,?,?,?
    WHERE NOT EXISTS (SELECT 1 FROM ingested_runs WHERE run_key=?) AND NOT EXISTS (SELECT 1 FROM recovered_artifacts WHERE artifact_key=?)`);
  const listings: string[] = [];
  function reserve(run: number, attempt: number) {
    const id = `${run}:${attempt}`;
    if (seen.has(id) || known.has(id) || recovered.has(id)) return;
    insert.run(id, run, attempt, awaitingListing, at, id, id);
    listings.push(id);
  }
  // A failure on the first request must not hide other known successes.
  yield* transaction(db, () => {
    for (const run of window.runs) {
      if (run.conclusion === "success") reserve(run.id, run.run_attempt);
    }
  });
  const gaps: Gap[] = [];
  const selected: Download[] = [];
  const complete: Hosted[] = [];
  const remaining = new Map<string, number>();
  const missing = new Map<string, string>();
  let successful = false;
  let completed = window.completed;
  for (const run of window.runs) {
    let artifacts: Artifact[] | undefined;
    let full = true;
    const path = `${actions}/runs/${run.id}`;
    for (let n = run.run_attempt; n > 0; n--) {
      const id = `${run.id}:${n}`;
      const outstanding = known.get(id);
      if (seen.has(id) && !outstanding) {
        successful = true;
        continue;
      }
      const detail = n === run.run_attempt ? run : yield* github<Run>(`${path}/attempts/${n}`);
      completed ||= detail.status === "completed";
      if (detail.conclusion !== "success") continue;
      successful = true;
      if (n !== run.run_attempt) reserve(run.id, n);
      if (!artifacts) {
        const pages = yield* parse<ArtifactPage[]>(
          yield* gh(["--paginate", "--slurp", `${path}/artifacts?per_page=100`]),
        );
        artifacts = pages.flatMap((page) => page.artifacts);
        full = artifacts.length < 1000 && !pages.some((p) => p.total_count > artifacts!.length);
        if (!full)
          yield* Console.error(
            `Retention gap: GitHub artifact listing is truncated for run ${run.id}. Retry with a complete listing.`,
          );
      }
      const start = detail.run_started_at || detail.created_at;
      const matches = artifacts.filter(
        (a) =>
          a.name === `${artifactName}-attempt-${n}` ||
          (a.name === artifactName &&
            start &&
            start <= a.created_at &&
            a.created_at <= detail.updated_at),
      );
      const meta = { run: run.id, attempt: n, head: detail.head_sha };
      let expired = false;
      let live = false;
      let latest = "";
      let unseen = 0;
      for (const artifact of matches) {
        const key = `${id}:${artifact.id}`;
        if (artifact.expired === false) {
          live = true;
          outstanding?.delete(artifact.id);
          if (full) outstanding?.delete(0);
          if (seen.has(key) && artifact.created_at > latest) latest = artifact.created_at;
        }
        if (seen.has(key) || recovered.has(key)) continue;
        gaps.push({ ...meta, key, artifact: artifact.id });
        if (artifact.expired !== false) expired = true;
        else {
          unseen++;
          selected.push({
            key,
            attempt: id,
            artifact,
            hosted: { ...meta, created: artifact.created_at, complete: false },
          });
        }
      }
      if (outstanding && !outstanding.size) known.delete(id);
      if (outstanding?.size || (expired && detail.updated_at >= oldest))
        missing.set(id, detail.updated_at);
      if (
        !full ||
        (!matches.length &&
          !outstanding?.size &&
          detail.updated_at >= oldest &&
          !recoveredAttempts.has(id))
      ) {
        gaps.push({ ...meta, key: id, artifact: 0 });
        if (full) missing.set(id, detail.updated_at);
      }
      if (live && full && !expired && !outstanding?.size) {
        if (unseen) remaining.set(id, unseen);
        else if (latest) complete.push({ ...meta, created: latest, complete: true });
      }
    }
  }
  // Atomically trade provisional barriers for the gaps the listings revealed.
  yield* transaction(db, () => {
    if (prior && !disconnected) db.exec("DELETE FROM run_history_gap");
    const listed = db.prepare(
      "DELETE FROM missing_artifacts WHERE artifact_key=? AND artifact_id=?",
    );
    for (const id of listings) listed.run(id, awaitingListing);
    for (const g of gaps) insert.run(g.key, g.run, g.attempt, g.artifact, at, g.key, g.key);
  });
  for (const hosted of complete)
    yield* ingest(db, { key: `${hosted.run}:${hosted.attempt}`, hosted }, dry);
  const reported = new Set(known.keys());
  let atTip = !watermark && known.size > 0;
  for (const [id, updated] of missing) {
    if (selected.length || updated >= watermark) reported.add(id);
    if (updated >= watermark) atTip = true;
  }
  if (reported.size)
    yield* Console.error(
      `Retention gap: ${reported.size} successful attempt(s) lack a retained artifact (${[...reported].sort().slice(0, 10).join(", ")}).`,
    );
  yield* ensure(
    selected.length || !atTip,
    "retention gap leaves no newer retained artifact to ingest",
  );
  yield* ensure(successful || !completed, "no successful upstream watch attempt");
  if (!successful) yield* Console.log("No completed Canicode upstream watch runs yet");
  let failed = 0;
  selected.sort(
    (a, b) =>
      a.hosted.created.localeCompare(b.hosted.created) ||
      a.hosted.run - b.hosted.run ||
      a.hosted.attempt - b.hosted.attempt ||
      a.artifact.id - b.artifact.id,
  );
  for (const { key, attempt, hosted, artifact } of selected) {
    const result = yield* Effect.result(download(artifact));
    if (Result.isFailure(result)) {
      failed++;
      yield* Console.error(`GitHub artifact for ${key}: ${result.failure.message}`);
      continue;
    }
    const count = remaining.get(attempt);
    if (count) {
      remaining.set(attempt, count - 1);
      hosted.complete = count === 1;
    }
    yield* ingest(
      db,
      { key, hosted, ...(result.success ? { manifest: result.success } : {}) },
      dry,
    );
  }
  yield* ensure(!failed, `${failed} GitHub artifact(s) failed validation or download`);
});
