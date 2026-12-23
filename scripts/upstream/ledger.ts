// @effect-diagnostics nodeBuiltinImport:off -- Native SQLite snapshots and immediate transactions preserve the existing watch ledger.
import * as NodeSqlite from "node:sqlite";
import * as DateTime from "effect/DateTime";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import policy from "../../docs/internals/upstream-watch.json" with { type: "json" };
import { forks, type Commit, type FastEvent, type Manifest } from "./manifest.ts";
import { attempt, failure, run, setting } from "./runtime.ts";

export type Ledger = NodeSqlite.DatabaseSync;
export const rows = <T>(db: Ledger, sql: string, ...args: NodeSqlite.SQLInputValue[]) =>
  db.prepare(sql).all(...args) as T[];
export const one = <T>(db: Ledger, sql: string, ...args: NodeSqlite.SQLInputValue[]) =>
  db.prepare(sql).get(...args) as T | undefined;
export const transaction = <T>(db: Ledger, body: () => T) =>
  attempt(() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      db.exec("COMMIT");
      return result;
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
    }
  }, "watch ledger transaction failed");

const database = (path: string, readOnly = false) =>
  Effect.acquireRelease(
    attempt(
      () => new NodeSqlite.DatabaseSync(path, { readOnly, timeout: 15_000 }),
      "cannot open watch ledger",
    ),
    (db) => Effect.sync(() => db.close()),
  );

interface Landed {
  source: string;
  merged: string;
  pr: number;
  landed: string;
}

// v1 recorded the batch tip, not every port in a multi-commit merge.
const landedPorts = Effect.fn("Ledger.landedPorts")(function* () {
  const cwd = (yield* setting("CANICODE_CHECKOUT")) || ".";
  const log = (...args: string[]) =>
    run("git", ["--no-replace-objects", "log", ...args], { cwd }).pipe(
      Effect.map((data) => data.toString().trim().split("\n").filter(Boolean)),
    );
  const merges = yield* log(
    "--first-parent",
    "--merges",
    "--format=%H %P %s",
    "--grep=^Merge pull request .* from caniko/auto/canicode-",
    "origin/main",
  );
  const ports: Landed[] = [];
  for (const line of merges) {
    const [merged, base, head] = line.split(" ");
    const pr = Number(line.match(/Merge pull request #(\d+) /)?.[1]);
    if (!merged || !base || !head || !pr) return yield* failure("ambiguous v1 merge");
    const commits = yield* log(
      "--no-merges",
      "--format=%H %(trailers:key=Upstream,valueonly,separator=%x20)",
      `${base}..${head}`,
    );
    for (const commit of commits) {
      const [landed, ...ids] = commit.split(" ");
      for (const id of ids) {
        const source = /^v1:[\w.-]+\/[\w.-]+:commit:([a-f0-9]{40})$/.exec(id)?.[1];
        if (source && landed) ports.push({ source, merged, pr, landed });
      }
    }
  }
  return ports;
});

function table(db: Ledger, name: string) {
  return !!one(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name);
}

function archive(db: Ledger, ports: Landed[]) {
  const add = db.prepare("INSERT OR IGNORE INTO legacy_landed_ports VALUES (?,?,?,?)");
  for (const item of ports) add.run(item.source, item.merged, item.pr, item.landed);
  if (table(db, "integration_ports")) {
    db.exec(`INSERT OR IGNORE INTO legacy_landed_ports(source,merged,pr)
      SELECT source,merged,pr FROM integration_ports WHERE state='merged' AND merged IS NOT NULL`);
  }
  if (table(db, "candidates")) {
    db.exec(`INSERT OR IGNORE INTO legacy_landed_ports(source,merged)
      SELECT sha,canicode_merge_sha FROM candidates WHERE kind='commit' AND canicode_merge_sha IS NOT NULL`);
  }
  const counts: Record<string, number> = {};
  if (
    !table(db, "candidate_issues") &&
    one(db, "SELECT 1 FROM pragma_table_info('candidates') WHERE name='paperclip_issue_id'")
  ) {
    counts.candidate_issues = one<{ n: number }>(
      db,
      "SELECT count(paperclip_issue_id) AS n FROM candidates",
    )!.n;
  }
  for (const name of [
    "candidate_issues",
    "candidates",
    "commits",
    "integration_cycles",
    "integration_ports",
    "integration_requests",
    "last_scan",
    "missing_artifacts",
    "run_history_gap",
  ]) {
    if (!table(db, name)) continue;
    counts[name] = one<{ n: number }>(db, `SELECT count(*) AS n FROM ${name}`)!.n;
    db.exec(`ALTER TABLE ${name} RENAME TO legacy_v1_${name}`);
  }
  const summary = {
    policyVersion: 2,
    archived: counts,
    landed: rows<Landed>(db, "SELECT * FROM legacy_landed_ports ORDER BY pr,source"),
  };
  db.prepare("INSERT INTO legacy_v1_archive_meta VALUES (1,?)").run(JSON.stringify(summary));
}

export const openLedger = Effect.fn("Ledger.open")(function* (
  path: string,
  dry: boolean,
  migrate = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  if (dry) {
    if (yield* fs.exists(path)) {
      const source = yield* database(path, true);
      path = paths.join(yield* fs.makeTempDirectoryScoped(), "snapshot.sqlite");
      yield* Effect.tryPromise({
        try: () => NodeSqlite.backup(source, path),
        catch: () => failure("watch ledger snapshot failed"),
      });
    } else path = ":memory:";
  } else yield* fs.makeDirectory(paths.dirname(path), { recursive: true, mode: 0o700 });
  const db = yield* database(path);
  const version = one<{ user_version: number }>(db, "PRAGMA user_version")!.user_version;
  if (version === 2) return db;
  if (version > 2) return yield* failure("unsupported watch ledger version");
  if (
    !migrate &&
    (version === 1 ||
      ["candidate_issues", "candidates", "commits", "integration_ports"].some((name) =>
        table(db, name),
      ))
  ) {
    return yield* failure("v1 ledger requires --migrate-v2");
  }
  const ports = migrate ? yield* landedPorts() : [];
  yield* transaction(db, () => {
    if (one<{ user_version: number }>(db, "PRAGMA user_version")!.user_version === 2) return;
    db.exec(`
      CREATE TABLE legacy_v1_archive_meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), summary TEXT NOT NULL);
      CREATE TABLE legacy_landed_ports (source TEXT NOT NULL PRIMARY KEY, merged TEXT NOT NULL, pr INTEGER, landed TEXT);
    `);
    if (migrate) archive(db, ports);
    db.exec(`
      CREATE TABLE IF NOT EXISTS ingested_runs (run_key TEXT PRIMARY KEY, run_id INTEGER, attempt INTEGER,
        artifact_created_at TEXT, generated_at TEXT, head_sha TEXT, ingested_at TEXT);
      CREATE TABLE last_scan (singleton INTEGER PRIMARY KEY CHECK(singleton=1), watermark TEXT NOT NULL,
        canicode_head TEXT NOT NULL, commits_behind_main INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS missing_artifacts (artifact_key TEXT PRIMARY KEY, run_id INTEGER NOT NULL,
        attempt INTEGER NOT NULL, artifact_id INTEGER NOT NULL, first_seen_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS run_history_gap (singleton INTEGER PRIMARY KEY CHECK(singleton=1), anchor TEXT);
      CREATE TABLE IF NOT EXISTS recovered_artifacts (artifact_key TEXT PRIMARY KEY,
        manifest_key TEXT NOT NULL REFERENCES ingested_runs(run_key), recovered_at TEXT NOT NULL);
      CREATE TABLE fork_cursors (repo TEXT PRIMARY KEY, stage INTEGER UNIQUE NOT NULL, cursor TEXT NOT NULL,
        observed_tip TEXT NOT NULL, canicode_merge_sha TEXT);
      CREATE TABLE cycle_runs (branch TEXT PRIMARY KEY, opened_at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active',
        ranges TEXT NOT NULL, issue TEXT, pr INTEGER, head TEXT, base TEXT, authorized_head TEXT, canicode_merge_sha TEXT);
      CREATE UNIQUE INDEX one_cycle ON cycle_runs(state) WHERE state='active';
      CREATE TABLE fork_candidates (candidate_id TEXT PRIMARY KEY, repo TEXT NOT NULL REFERENCES fork_cursors(repo),
        sha TEXT NOT NULL, payload_json TEXT NOT NULL, also_seen_in TEXT NOT NULL,
        disposition TEXT NOT NULL DEFAULT 'pending', cycle TEXT REFERENCES cycle_runs(branch));
      CREATE TABLE fork_members (sha TEXT NOT NULL PRIMARY KEY, patch_id TEXT UNIQUE NOT NULL,
        candidate_id TEXT NOT NULL REFERENCES fork_candidates(candidate_id));
      CREATE TABLE range_receipts (branch TEXT NOT NULL, repo TEXT NOT NULL, cursor_before TEXT NOT NULL,
        cursor_after TEXT NOT NULL, canicode_merge_sha TEXT NOT NULL, PRIMARY KEY(branch,repo));
      CREATE TABLE waves (branch TEXT PRIMARY KEY, base_tag TEXT NOT NULL, base_commit TEXT NOT NULL,
        target_tag TEXT UNIQUE NOT NULL, target_commit TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
        issue TEXT, pr INTEGER, head TEXT, base TEXT, authorized_head TEXT, canicode_merge_sha TEXT);
      CREATE UNIQUE INDEX one_wave ON waves(state) WHERE state='active';
      CREATE TABLE wave_references (merge_sha TEXT PRIMARY KEY, payload_json TEXT NOT NULL);
      CREATE TABLE fast_lane_events (event_key TEXT PRIMARY KEY, kind TEXT NOT NULL, payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL, delivered_at TEXT, issue TEXT, acknowledged INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE pr_intakes (intake_key TEXT NOT NULL, company TEXT NOT NULL, pr INTEGER NOT NULL, head TEXT NOT NULL,
        issue TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(intake_key,company));
      PRAGMA user_version=2;
    `);
    // Sparse ports are not proof that the intervening fork range landed.
    for (const [index, repo] of forks.entries()) {
      const pin =
        policy.repositories[repo as keyof typeof policy.repositories].initialCursors[
          "refs/heads/main"
        ];
      db.prepare("INSERT INTO fork_cursors VALUES (?,?,?,?,NULL)").run(repo, index + 1, pin, pin);
    }
  });
  return db;
});

// Keep publisher exclusion independent of the short ingestion transactions.
export const lockPublisher = Effect.fn("Ledger.lockPublisher")(function* (path: string) {
  const lock = yield* database(`${path}.publisher`);
  yield* attempt(
    () => lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE"),
    "another integration is active",
  );
});

// A direct jump to a later stable tag also satisfies callers of the skipped versions.
export function waveDeferrals(db: Ledger, target: string) {
  const prefix = "deferred:needs-t3-";
  return rows<{ candidate_id: string; payload_json: string; disposition: string }>(
    db,
    "SELECT candidate_id,payload_json,disposition FROM fork_candidates WHERE disposition GLOB 'deferred:needs-t3-v*' ORDER BY rowid",
  ).filter(
    (r) => r.disposition.slice(prefix.length).localeCompare(target, "en", { numeric: true }) <= 0,
  );
}

function observeFork(db: Ledger, unit: Commit) {
  const owner = db.prepare("SELECT candidate_id FROM fork_members WHERE sha=? OR patch_id=?");
  const landed = db.prepare("SELECT 1 FROM legacy_landed_ports WHERE source=?");
  const members = unit.members.filter((m) => {
    if (landed.get(m.sha)) return false;
    const existing = owner.get(m.sha, m.patchId);
    if (!existing) return true;
    for (const repo of [unit.repo, ...unit.also_seen_in]) {
      db.prepare(`UPDATE fork_candidates SET also_seen_in=json_insert(also_seen_in,'$[#]',?)
        WHERE candidate_id=? AND repo<>? AND ? NOT IN (SELECT value FROM json_each(also_seen_in))`).run(
        repo,
        existing.candidate_id!,
        repo,
        repo,
      );
    }
    return false;
  });
  if (!members.length) return;
  db.prepare(
    `INSERT INTO fork_candidates(candidate_id,repo,sha,payload_json,also_seen_in) VALUES (?,?,?,?,?)`,
  ).run(
    unit.candidateId,
    unit.repo,
    unit.sha,
    JSON.stringify({ ...unit, members }),
    JSON.stringify(unit.also_seen_in),
  );
  const member = db.prepare("INSERT INTO fork_members VALUES (?,?,?)");
  for (const m of members) member.run(m.sha, m.patchId, unit.candidateId);
}

function observeEvent(db: Ledger, event: FastEvent, at: string) {
  const id =
    event.kind === "security_advisory"
      ? event.advisoryId
      : event.kind === "ref_rewritten"
        ? `${event.repo}:${event.ref}:${event.oldTip}:${event.newTip}`
        : event.sha;
  const key = `fast_lane:${event.kind}:${id}`;
  if (
    event.kind === "signature" &&
    one(db, "SELECT 1 FROM legacy_landed_ports WHERE source=?", event.sha)
  )
    return;
  db.prepare(`INSERT INTO fast_lane_events(event_key,kind,payload_json,updated_at) VALUES (?,?,?,?)
    ON CONFLICT(event_key) DO UPDATE SET payload_json=excluded.payload_json,updated_at=excluded.updated_at,acknowledged=0
    WHERE excluded.kind IN ('security_advisory','ref_rewritten') AND excluded.updated_at>fast_lane_events.updated_at`).run(
    key,
    event.kind,
    JSON.stringify(event),
    event.kind === "security_advisory" ? event.updatedAt : at,
  );
}

function updateEvidence(db: Ledger, manifest: Manifest) {
  for (const candidate of manifest.candidates) {
    if (candidate.kind === "commit") observeFork(db, candidate);
    else observeEvent(db, candidate, manifest.generatedAt);
  }
  for (const ref of manifest.references) {
    db.prepare("INSERT OR IGNORE INTO wave_references VALUES (?,?)").run(
      ref.merge,
      JSON.stringify(ref),
    );
  }
  const current = db
    .prepare(`INSERT INTO last_scan VALUES (1,?,?,?)
    ON CONFLICT(singleton) DO UPDATE SET watermark=excluded.watermark,canicode_head=excluded.canicode_head,
    commits_behind_main=excluded.commits_behind_main WHERE excluded.watermark>=last_scan.watermark`)
    .run(manifest.generatedAt, manifest.canicodeHead, manifest.commitsBehindMain);
  if (!current.changes) return "backfilled fork evidence";
  for (const repo of forks) {
    const main = manifest.refCursors[repo]?.["refs/heads/main"];
    if (main && main.status !== "deleted")
      db.prepare("UPDATE fork_cursors SET observed_tip=? WHERE repo=?").run(main.tip, repo);
  }
  const wave = manifest.wave;
  if (!wave) db.exec("DELETE FROM waves WHERE state='pending'");
  if (
    wave &&
    !one(db, "SELECT 1 FROM waves WHERE state='merged' AND target_tag=?", wave.targetTag)
  ) {
    db.prepare("DELETE FROM waves WHERE state='pending' AND target_tag<>?").run(wave.targetTag);
    db.prepare(`INSERT INTO waves(branch,base_tag,base_commit,target_tag,target_commit) VALUES (?,?,?,?,?)
      ON CONFLICT(target_tag) DO UPDATE SET target_commit=excluded.target_commit,base_tag=excluded.base_tag,
      base_commit=excluded.base_commit WHERE waves.state='pending'`).run(
      `sync/t3code-${wave.targetTag}`,
      wave.baseTag,
      wave.baseCommit,
      wave.targetTag,
      wave.targetCommit,
    );
  }
  return `ingest ${manifest.candidates.length} observations`;
}

export interface Hosted {
  run: number;
  attempt: number;
  created: string;
  head: string;
  complete: boolean;
}
export interface Scan {
  key: string;
  manifest?: Manifest;
  hosted?: Hosted;
  recover?: string | undefined;
}
export const ingest = Effect.fn("Ledger.ingest")(function* (db: Ledger, scan: Scan, dry: boolean) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const action = yield* transaction(db, () => {
    let summary = "";
    const { key, manifest, hosted, recover } = scan;
    if (recover) {
      const removed = db.prepare("DELETE FROM missing_artifacts WHERE artifact_key=?").run(recover);
      if (
        !removed.changes &&
        !one(
          db,
          "SELECT 1 FROM recovered_artifacts WHERE artifact_key=? AND manifest_key=?",
          recover,
          key,
        )
      ) {
        throw failure("recovery key must identify an outstanding artifact or attempt");
      }
    }
    const receipt = (id: string) =>
      db
        .prepare("INSERT OR IGNORE INTO ingested_runs VALUES (?,?,?,?,?,?,?)")
        .run(
          id,
          hosted?.run ?? null,
          hosted?.attempt ?? null,
          hosted?.created ?? null,
          manifest?.generatedAt ?? hosted!.created,
          hosted?.head ?? null,
          now,
        );
    if (receipt(key).changes && manifest) summary = `${updateEvidence(db, manifest)} from ${key}`;
    if (hosted) db.prepare("DELETE FROM missing_artifacts WHERE artifact_key=?").run(key);
    if (hosted?.complete) {
      const id = `${hosted.run}:${hosted.attempt}`;
      if (id !== key) receipt(id);
      db.prepare("DELETE FROM missing_artifacts WHERE artifact_key=? AND artifact_id=0").run(id);
    }
    if (recover) {
      db.prepare("INSERT OR IGNORE INTO recovered_artifacts VALUES (?,?,?)").run(recover, key, now);
      summary += ` reconcile ${recover} with ${key}`;
    }
    return summary;
  });
  if (action) yield* Console.log(dry ? "Would" : "Ledger:", action);
});
