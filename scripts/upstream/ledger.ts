// @effect-diagnostics nodeBuiltinImport:off -- Native SQLite snapshots and immediate transactions preserve the existing watch ledger.
import * as NodeSqlite from "node:sqlite";
import * as DateTime from "effect/DateTime";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { type Candidate, type Manifest, seeds } from "./manifest.ts";
import { attempt, failure, sha256 } from "./runtime.ts";

export type Ledger = NodeSqlite.DatabaseSync;
export const rows = <T>(db: Ledger, sql: string, ...args: NodeSqlite.SQLInputValue[]) => db.prepare(sql).all(...args) as T[];
export const one = <T>(db: Ledger, sql: string, ...args: NodeSqlite.SQLInputValue[]) => db.prepare(sql).get(...args) as T | undefined;
export const transaction = <T>(db: Ledger, body: () => T) => attempt(() => {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = body();
    db.exec("COMMIT");
    return result;
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}, "watch ledger transaction failed");

const database = (path: string, readOnly = false) => Effect.acquireRelease(
  attempt(() => new NodeSqlite.DatabaseSync(path, { readOnly, timeout: 15_000 }), "cannot open watch ledger"),
  (db) => Effect.sync(() => db.close()),
);

export const openLedger = Effect.fn("Ledger.open")(function* (path: string, dry: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  if (dry) {
    if (yield* fs.exists(path)) {
      const source = yield* database(path, true);
      path = paths.join(yield* fs.makeTempDirectoryScoped(), "snapshot.sqlite");
      yield* Effect.tryPromise({ try: () => NodeSqlite.backup(source, path), catch: () => failure("watch ledger snapshot failed") });
    } else path = ":memory:";
  } else yield* fs.makeDirectory(paths.dirname(path), { recursive: true, mode: 0o700 });
  const db = yield* database(path);
  yield* transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ingested_runs (run_key TEXT PRIMARY KEY, run_id INTEGER, attempt INTEGER,
        artifact_created_at TEXT, generated_at TEXT, head_sha TEXT, ingested_at TEXT);
      CREATE TABLE IF NOT EXISTS last_scan (singleton INTEGER PRIMARY KEY CHECK(singleton=1), digest TEXT, watermark TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS missing_artifacts (artifact_key TEXT PRIMARY KEY, run_id INTEGER NOT NULL,
        attempt INTEGER NOT NULL, artifact_id INTEGER NOT NULL, first_seen_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS run_history_gap (singleton INTEGER PRIMARY KEY CHECK(singleton=1), anchor TEXT);
      CREATE TABLE IF NOT EXISTS recovered_artifacts (artifact_key TEXT PRIMARY KEY,
        manifest_key TEXT NOT NULL REFERENCES ingested_runs(run_key), recovered_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS candidates (
        candidate_id TEXT PRIMARY KEY, policy_version INTEGER, severity TEXT, repo TEXT, kind TEXT, ref TEXT,
        sha TEXT, tag TEXT, advisory_id TEXT, patch_id_hint TEXT, first_seen_at TEXT, last_seen_at TEXT,
        disposition TEXT NOT NULL DEFAULT 'pending', exclusion_rule TEXT, paperclip_issue_id TEXT,
        canicode_merge_sha TEXT, payload_json TEXT NOT NULL, decision_detail TEXT, last_delivered_updated_at TEXT);
      CREATE TABLE IF NOT EXISTS integration_cycles (cycle INTEGER PRIMARY KEY, cutoff TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS integration_ports (source TEXT PRIMARY KEY, base TEXT NOT NULL, tree TEXT NOT NULL,
        branch TEXT NOT NULL, candidates TEXT NOT NULL, head TEXT, pr INTEGER, state TEXT NOT NULL, detail TEXT, merged TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_port ON integration_ports(state) WHERE state='active';
      CREATE TABLE IF NOT EXISTS integration_requests (request_key TEXT PRIMARY KEY, issue TEXT NOT NULL);
    `);
    const columns = rows<{ name: string }>(db, "PRAGMA table_info(candidates)");
    for (const column of ["decision_detail", "last_delivered_updated_at"]) {
      if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE candidates ADD COLUMN ${column} TEXT`);
    }
    db.exec(`UPDATE candidates SET last_delivered_updated_at=json_extract(payload_json,'$.updatedAt')
      WHERE kind='security_advisory' AND paperclip_issue_id IS NOT NULL AND last_delivered_updated_at IS NULL`);
  });
  return db;
});

// Keep publisher exclusion independent of the short ingestion transactions.
export const lockPublisher = Effect.fn("Ledger.lockPublisher")(function* (path: string) {
  const lock = yield* database(`${path}.publisher`);
  yield* attempt(() => lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE"), "another integration is active");
});

const observe = (db: Ledger, c: Candidate, at: string) => {
  const seed = c.kind === "operational_gap";
  const fields = [c.policyVersion, c.severity, c.repo, c.kind, seed ? null : c.ref ?? (c.refs?.length === 1 ? c.refs[0]! : null),
    seed ? null : c.sha ?? c.newTip ?? null, seed ? null : c.tag ?? null, seed ? null : c.advisoryId ?? null,
    seed ? null : c.patchIdHint ?? null];
  const payload = JSON.stringify(c);
  const inserted = db.prepare(`INSERT OR IGNORE INTO candidates (candidate_id, policy_version, severity, repo, kind, ref,
    sha, tag, advisory_id, patch_id_hint, first_seen_at, last_seen_at, payload_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(c.candidateId, ...fields, at, at, payload);
  if (inserted.changes || seed) return;
  db.prepare(`UPDATE candidates SET first_seen_at=min(first_seen_at,?), last_seen_at=max(last_seen_at,?) WHERE candidate_id=?`)
    .run(at, at, c.candidateId);
  if (c.kind === "security_advisory") {
    db.prepare(`UPDATE candidates SET payload_json=?, policy_version=CASE WHEN disposition='pending' THEN ? ELSE policy_version END
      WHERE candidate_id=? AND json_extract(payload_json,'$.updatedAt')<?`).run(payload, c.policyVersion, c.candidateId, c.updatedAt);
  } else {
    db.prepare(`UPDATE candidates SET policy_version=?,severity=?,repo=?,kind=?,ref=?,sha=?,tag=?,advisory_id=?,patch_id_hint=?,payload_json=?
      WHERE candidate_id=? AND disposition='pending' AND last_seen_at<=?`).run(...fields, payload, c.candidateId, at);
  }
};

function updateEvidence(db: Ledger, manifest: Manifest) {
  const { generatedAt: at, ...evidence } = manifest;
  // Match the sorted, ASCII JSON representation used by the original ledger.
  const digest = sha256(JSON.stringify(evidence, (_, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value,
  ).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
  const last = one<{ digest: string | null; watermark: string }>(db, "SELECT * FROM last_scan");
  const watermark = last?.watermark ?? one<{ at: string }>(db, "SELECT coalesce(max(last_seen_at),'') AS at FROM candidates")!.at;
  const backfill = at < watermark;
  db.prepare("INSERT OR REPLACE INTO last_scan VALUES (1,?,?)").run(backfill ? null : digest, backfill ? watermark : at);
  if (backfill || digest !== last?.digest) {
    for (const c of manifest.candidates) observe(db, c, at);
    return `ingest ${manifest.candidates.length} candidates`;
  }
  const touch = db.prepare(`UPDATE candidates SET first_seen_at=min(first_seen_at,?), last_seen_at=max(last_seen_at,?) WHERE candidate_id=?`);
  for (const c of manifest.candidates) touch.run(at, at, c.candidateId);
  return "unchanged upstream evidence";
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
export const ingest = Effect.fn("Ledger.ingest")(function* (db: Ledger, scan: Scan | undefined, seed: boolean, dry: boolean) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const action = yield* transaction(db, () => {
    let summary = "";
    if (scan) {
      const { key, manifest, hosted, recover } = scan;
      if (recover) {
        const removed = db.prepare("DELETE FROM missing_artifacts WHERE artifact_key=?").run(recover);
        if (!removed.changes && !one(db, "SELECT 1 FROM recovered_artifacts WHERE artifact_key=? AND manifest_key=?", recover, key)) {
          throw failure("recovery key must identify an outstanding artifact or attempt");
        }
      }
      const receipt = (id: string) => db.prepare("INSERT OR IGNORE INTO ingested_runs VALUES (?,?,?,?,?,?,?)").run(
        id, hosted?.run ?? null, hosted?.attempt ?? null, hosted?.created ?? null,
        manifest?.generatedAt ?? hosted!.created, hosted?.head ?? null, now,
      );
      if (manifest && receipt(key).changes) {
        summary = `${updateEvidence(db, manifest)} from ${key}`;
        if (hosted) db.prepare("DELETE FROM missing_artifacts WHERE artifact_key=?").run(key);
      }
      if (hosted?.complete) {
        const id = `${hosted.run}:${hosted.attempt}`;
        receipt(id);
        db.prepare("DELETE FROM missing_artifacts WHERE artifact_key=? AND artifact_id=0").run(id);
      }
      if (recover) {
        db.prepare("INSERT OR IGNORE INTO recovered_artifacts VALUES (?,?,?)").run(recover, key, now);
        summary += ` reconcile ${recover} with ${key}`;
      }
    }
    if (seed) {
      for (const candidate of seeds) observe(db, candidate, now);
      summary += " seed operational backlog";
    }
    return summary;
  });
  if (action) yield* Console.log(dry ? "Would" : "Ledger:", action);
});
