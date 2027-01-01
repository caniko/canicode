use std::collections::BTreeMap;
use std::fs::{self, DirBuilder};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use chrono::Utc;
use rusqlite::{Connection, OpenFlags, OptionalExtension, backup::Backup, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tempfile::TempDir;
use thiserror::Error;

use crate::manifest::{Candidate, WatchManifest, validate_manifest};
use crate::policy::{DEFAULT_FORK_INITIAL_CURSORS, DEFAULT_UPSTREAM_TAG, semver_after};

pub const LEDGER_USER_VERSION: i32 = 2;
pub const GPUI_WATCH_REPO: &str = "conao3/rust-t3code-gpui";
pub const GPUI_WATCH_BRANCH: &str = "main";
pub const GPUI_SEED_COMMIT: &str = "00b70cc7";

const V1_ARCHIVE_TABLES: &[&str] = &[
    "candidate_issues",
    "candidates",
    "commits",
    "integration_cycles",
    "integration_ports",
    "integration_requests",
    "last_scan",
    "missing_artifacts",
    "run_history_gap",
];

const V1_DETECTION_TABLES: &[&str] = &[
    "candidate_issues",
    "candidates",
    "commits",
    "integration_ports",
];

#[derive(Debug, Error)]
pub enum LedgerError {
    #[error("unsupported watch ledger version: {0}")]
    UnsupportedVersion(i32),
    #[error("v1 ledger requires --migrate-v2")]
    RequiresMigrationV2,
    #[error("GPUI history discontinuity: {0}")]
    HistoryDiscontinuity(String),
    #[error("GPUI scan is incomplete; refusing to advance checkpoint cursor")]
    IncompleteScan,
    #[error("GPUI delivery is unconfirmed; refusing to advance checkpoint cursor")]
    UncertainDelivery,
    #[error("recovery key must identify an outstanding artifact or attempt")]
    InvalidRecoveryKey,
    #[error("another integration is active")]
    PublisherLocked,
    #[error(transparent)]
    Other(#[from] anyhow::Error),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LandedPort {
    pub source: String,
    pub merged: String,
    pub pr: Option<i64>,
    pub landed: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GpuiCheckpoint {
    pub repo: String,
    pub branch: String,
    pub seed_commit: String,
    pub cursor_commit: String,
    pub observed_tip: String,
    pub last_scan_at: Option<String>,
    pub last_delivery_receipt: Option<String>,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GpuiRangeUpdate {
    pub repo: String,
    pub base_commit: String,
    pub head_commit: String,
    pub is_ancestor: bool,
    pub scan_complete: bool,
    pub delivery_confirmed: bool,
    pub delivery_receipt: Option<String>,
    pub commit_count: usize,
    pub payload_json: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GpuiAdvanceOutcome {
    Advanced,
    DuplicateSuppressed,
}

#[derive(Debug, Clone)]
pub struct HostedMeta {
    pub run: i64,
    pub attempt: i64,
    pub created: String,
    pub head: String,
    pub complete: bool,
}

#[derive(Debug, Clone)]
pub struct ScanInput {
    pub key: String,
    pub manifest: Option<WatchManifest>,
    pub hosted: Option<HostedMeta>,
    pub recover: Option<String>,
}

pub struct Ledger {
    conn: Connection,
    _temp_dir: Option<TempDir>,
    pub dry_run: bool,
}

impl Ledger {
    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    pub fn user_version(&self) -> Result<i32> {
        Ok(self
            .conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))?)
    }

    pub fn gpui_checkpoint(&self) -> Result<GpuiCheckpoint> {
        self.conn
            .query_row(
                "SELECT repo, branch, seed_commit, cursor_commit, observed_tip, last_scan_at, last_delivery_receipt, status
                 FROM gpui_watch_checkpoint WHERE singleton = 1",
                [],
                |row| {
                    Ok(GpuiCheckpoint {
                        repo: row.get(0)?,
                        branch: row.get(1)?,
                        seed_commit: row.get(2)?,
                        cursor_commit: row.get(3)?,
                        observed_tip: row.get(4)?,
                        last_scan_at: row.get(5)?,
                        last_delivery_receipt: row.get(6)?,
                        status: row.get(7)?,
                    })
                },
            )
            .context("failed to read gpui_watch_checkpoint")
    }

    pub fn migration_summary(&self) -> Result<String> {
        let summary: Option<String> = self
            .conn
            .query_row(
                "SELECT summary FROM legacy_v1_archive_meta WHERE singleton = 1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        Ok(summary.unwrap_or_else(|| r#"{"policyVersion":2,"archived":{},"landed":[]}"#.to_string()))
    }
}

pub fn default_state_dir() -> Result<PathBuf> {
    if let Ok(xdg) = std::env::var("XDG_STATE_HOME")
        && !xdg.trim().is_empty()
    {
        return Ok(PathBuf::from(xdg.trim()).join("canicode-watch"));
    }
    if let Ok(home) = std::env::var("HOME")
        && !home.trim().is_empty()
    {
        return Ok(PathBuf::from(home.trim())
            .join(".local")
            .join("state")
            .join("canicode-watch"));
    }
    let base = dirs::state_dir()
        .or_else(dirs::home_dir)
        .ok_or_else(|| anyhow::anyhow!("XDG_STATE_HOME or HOME is required"))?;
    Ok(base.join("canicode-watch"))
}

pub fn default_ledger_path() -> Result<PathBuf> {
    Ok(default_state_dir()?.join("state.sqlite"))
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
            [name],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

fn column_exists(conn: &Connection, table: &str, col: &str) -> Result<bool> {
    let sql = format!("SELECT 1 FROM pragma_table_info('{table}') WHERE name = ?1");
    let found: Option<i64> = conn.query_row(&sql, [col], |row| row.get(0)).optional()?;
    Ok(found.is_some())
}

/// Ensures additive GPUI tables exist and seeds `00b70cc7` exactly once WITHOUT changing
/// `PRAGMA user_version = 2` or altering any T3 tables.
fn ensure_gpui_tables(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS gpui_watch_checkpoint (
           singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
           repo TEXT NOT NULL,
           branch TEXT NOT NULL,
           seed_commit TEXT NOT NULL,
           cursor_commit TEXT NOT NULL,
           observed_tip TEXT NOT NULL,
           last_scan_at TEXT,
           last_delivery_receipt TEXT,
           status TEXT NOT NULL DEFAULT 'ok'
         );
         CREATE TABLE IF NOT EXISTS gpui_watch_ranges (
           range_key TEXT PRIMARY KEY,
           repo TEXT NOT NULL,
           base_commit TEXT NOT NULL,
           head_commit TEXT NOT NULL,
           scan_complete INTEGER NOT NULL,
           delivery_confirmed INTEGER NOT NULL DEFAULT 0,
           delivery_receipt TEXT,
           commit_count INTEGER NOT NULL DEFAULT 0,
           payload_json TEXT NOT NULL,
           recorded_at TEXT NOT NULL
         );",
    )?;
    conn.execute(
        "INSERT OR IGNORE INTO gpui_watch_checkpoint
         (singleton, repo, branch, seed_commit, cursor_commit, observed_tip, status)
         VALUES (1, ?1, ?2, ?3, ?3, ?3, 'ok')",
        params![GPUI_WATCH_REPO, GPUI_WATCH_BRANCH, GPUI_SEED_COMMIT],
    )?;
    Ok(())
}

fn create_v2_schema_and_seed_forks(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS ingested_runs (
           run_key TEXT PRIMARY KEY,
           run_id INTEGER,
           attempt INTEGER,
           artifact_created_at TEXT,
           generated_at TEXT,
           head_sha TEXT,
           ingested_at TEXT
         );
         CREATE TABLE last_scan (
           singleton INTEGER PRIMARY KEY CHECK(singleton=1),
           watermark TEXT NOT NULL,
           canicode_head TEXT NOT NULL,
           commits_behind_main INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS missing_artifacts (
           artifact_key TEXT PRIMARY KEY,
           run_id INTEGER NOT NULL,
           attempt INTEGER NOT NULL,
           artifact_id INTEGER NOT NULL,
           first_seen_at TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS run_history_gap (
           singleton INTEGER PRIMARY KEY CHECK(singleton=1),
           anchor TEXT
         );
         CREATE TABLE IF NOT EXISTS recovered_artifacts (
           artifact_key TEXT PRIMARY KEY,
           manifest_key TEXT NOT NULL REFERENCES ingested_runs(run_key),
           recovered_at TEXT NOT NULL
         );
         CREATE TABLE fork_cursors (
           repo TEXT PRIMARY KEY,
           stage INTEGER UNIQUE NOT NULL,
           cursor TEXT NOT NULL,
           observed_tip TEXT NOT NULL,
           canicode_merge_sha TEXT
         );
         CREATE TABLE cycle_runs (
           branch TEXT PRIMARY KEY,
           opened_at TEXT NOT NULL,
           state TEXT NOT NULL DEFAULT 'active',
           ranges TEXT NOT NULL,
           issue TEXT,
           pr INTEGER,
           head TEXT,
           base TEXT,
           authorized_head TEXT,
           canicode_merge_sha TEXT
         );
         CREATE UNIQUE INDEX one_cycle ON cycle_runs(state) WHERE state='active';
         CREATE TABLE fork_candidates (
           candidate_id TEXT PRIMARY KEY,
           repo TEXT NOT NULL REFERENCES fork_cursors(repo),
           sha TEXT NOT NULL,
           payload_json TEXT NOT NULL,
           also_seen_in TEXT NOT NULL,
           disposition TEXT NOT NULL DEFAULT 'pending',
           cycle TEXT REFERENCES cycle_runs(branch)
         );
         CREATE TABLE fork_members (
           sha TEXT NOT NULL PRIMARY KEY,
           patch_id TEXT UNIQUE NOT NULL,
           candidate_id TEXT NOT NULL REFERENCES fork_candidates(candidate_id)
         );
         CREATE TABLE range_receipts (
           branch TEXT NOT NULL,
           repo TEXT NOT NULL,
           cursor_before TEXT NOT NULL,
           cursor_after TEXT NOT NULL,
           canicode_merge_sha TEXT NOT NULL,
           PRIMARY KEY(branch, repo)
         );
         CREATE TABLE waves (
           branch TEXT PRIMARY KEY,
           base_tag TEXT NOT NULL,
           base_commit TEXT NOT NULL,
           target_tag TEXT UNIQUE NOT NULL,
           target_commit TEXT NOT NULL,
           state TEXT NOT NULL DEFAULT 'pending',
           issue TEXT,
           pr INTEGER,
           head TEXT,
           base TEXT,
           authorized_head TEXT,
           canicode_merge_sha TEXT
         );
         CREATE UNIQUE INDEX one_wave ON waves(state) WHERE state='active';
         CREATE TABLE wave_references (
           merge_sha TEXT PRIMARY KEY,
           payload_json TEXT NOT NULL
         );
         CREATE TABLE fast_lane_events (
           event_key TEXT PRIMARY KEY,
           kind TEXT NOT NULL,
           payload_json TEXT NOT NULL,
           updated_at TEXT NOT NULL,
           delivered_at TEXT,
           issue TEXT,
           acknowledged INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE pr_intakes (
           intake_key TEXT NOT NULL,
           company TEXT NOT NULL,
           pr INTEGER NOT NULL,
           head TEXT NOT NULL,
           issue TEXT NOT NULL,
           state TEXT NOT NULL,
           PRIMARY KEY(intake_key, company)
         );
         PRAGMA user_version = 2;",
    )?;

    for (index, (repo, pin)) in DEFAULT_FORK_INITIAL_CURSORS.iter().enumerate() {
        conn.execute(
            "INSERT INTO fork_cursors VALUES (?1, ?2, ?3, ?4, NULL)",
            params![repo, (index + 1) as i64, pin, pin],
        )?;
    }

    ensure_gpui_tables(conn)?;
    Ok(())
}

fn archive_v1_tables(conn: &Connection, ports: &[LandedPort]) -> Result<()> {
    for item in ports {
        conn.execute(
            "INSERT OR IGNORE INTO legacy_landed_ports VALUES (?1, ?2, ?3, ?4)",
            params![item.source, item.merged, item.pr, item.landed],
        )?;
    }
    if table_exists(conn, "integration_ports")? {
        conn.execute(
            "INSERT OR IGNORE INTO legacy_landed_ports(source, merged, pr)
             SELECT source, merged, pr FROM integration_ports
             WHERE state = 'merged' AND merged IS NOT NULL",
            [],
        )?;
    }
    if table_exists(conn, "candidates")? {
        conn.execute(
            "INSERT OR IGNORE INTO legacy_landed_ports(source, merged)
             SELECT sha, canicode_merge_sha FROM candidates
             WHERE kind = 'commit' AND canicode_merge_sha IS NOT NULL",
            [],
        )?;
    }

    let mut counts: BTreeMap<String, i64> = BTreeMap::new();
    if !table_exists(conn, "candidate_issues")?
        && table_exists(conn, "candidates")?
        && column_exists(conn, "candidates", "paperclip_issue_id")?
    {
        let n: i64 = conn.query_row(
            "SELECT count(paperclip_issue_id) FROM candidates",
            [],
            |row| row.get(0),
        )?;
        counts.insert("candidate_issues".to_string(), n);
    }

    for name in V1_ARCHIVE_TABLES {
        if !table_exists(conn, name)? {
            continue;
        }
        let n: i64 = conn.query_row(&format!("SELECT count(*) FROM {name}"), [], |row| row.get(0))?;
        counts.insert((*name).to_string(), n);
        conn.execute(&format!("ALTER TABLE {name} RENAME TO legacy_v1_{name}"), [])?;
    }

    let mut stmt = conn.prepare(
        "SELECT source, merged, pr, landed FROM legacy_landed_ports ORDER BY pr, source",
    )?;
    let landed: Vec<LandedPort> = stmt
        .query_map([], |row| {
            Ok(LandedPort {
                source: row.get(0)?,
                merged: row.get(1)?,
                pr: row.get(2)?,
                landed: row.get(3)?,
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;

    let summary = json!({
        "policyVersion": 2,
        "archived": counts,
        "landed": landed,
    });
    conn.execute(
        "INSERT INTO legacy_v1_archive_meta VALUES (1, ?1)",
        [summary.to_string()],
    )?;
    Ok(())
}

pub fn open_ledger(path: &Path, dry_run: bool, migrate_v2: bool) -> std::result::Result<Ledger, LedgerError> {
    open_ledger_with_hook(path, dry_run, migrate_v2, &[], None::<fn(&Connection) -> Result<()>>)
}

/// Opens (and optionally migrates) the watch ledger.
/// `before_commit_hook` lets tests simulate an interrupted migration right before `COMMIT`.
pub fn open_ledger_with_hook<F>(
    path: &Path,
    dry_run: bool,
    migrate_v2: bool,
    landed_ports: &[LandedPort],
    before_commit_hook: Option<F>,
) -> std::result::Result<Ledger, LedgerError>
where
    F: FnOnce(&Connection) -> Result<()>,
{
    let (conn, temp_dir) = if dry_run {
        if path.exists() {
            let src = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|e| LedgerError::Other(e.into()))?;
            src.busy_timeout(Duration::from_secs(15))
                .map_err(|e| LedgerError::Other(e.into()))?;
            let tmp = TempDir::new().map_err(|e| LedgerError::Other(e.into()))?;
            let snap_path = tmp.path().join("snapshot.sqlite");
            let mut dst = Connection::open(&snap_path).map_err(|e| LedgerError::Other(e.into()))?;
            {
                let backup = Backup::new(&src, &mut dst).map_err(|e| LedgerError::Other(e.into()))?;
                backup
                    .run_to_completion(100, Duration::from_millis(5), None)
                    .map_err(|e| LedgerError::Other(e.into()))?;
            }
            dst.busy_timeout(Duration::from_secs(15))
                .map_err(|e| LedgerError::Other(e.into()))?;
            (dst, Some(tmp))
        } else {
            let mem = Connection::open_in_memory().map_err(|e| LedgerError::Other(e.into()))?;
            (mem, None)
        }
    } else {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty())
            && !parent.exists()
        {
            DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(parent)
                .map_err(|e| LedgerError::Other(e.into()))?;
        }
        let conn = Connection::open(path).map_err(|e| LedgerError::Other(e.into()))?;
        conn.busy_timeout(Duration::from_secs(15))
            .map_err(|e| LedgerError::Other(e.into()))?;
        (conn, None)
    };

    let version: i32 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| LedgerError::Other(e.into()))?;

    if version > LEDGER_USER_VERSION {
        return Err(LedgerError::UnsupportedVersion(version));
    }

    if version == LEDGER_USER_VERSION {
        let gpui_ready = table_exists(&conn, "gpui_watch_checkpoint")
            .map_err(LedgerError::Other)?
            && table_exists(&conn, "gpui_watch_ranges").map_err(LedgerError::Other)?
            && conn
                .query_row(
                    "SELECT 1 FROM gpui_watch_checkpoint WHERE singleton = 1",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .optional()
                .map_err(|e| LedgerError::Other(e.into()))?
                .is_some();
        if !gpui_ready {
            // Reopening an existing v2 DB: add GPUI tables/seed without bumping user_version.
            conn.execute_batch("BEGIN IMMEDIATE")
                .map_err(|e| LedgerError::Other(e.into()))?;
            if let Err(e) = ensure_gpui_tables(&conn) {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(LedgerError::Other(e));
            }
            conn.execute_batch("COMMIT")
                .map_err(|e| LedgerError::Other(e.into()))?;
        }
        return Ok(Ledger {
            conn,
            _temp_dir: temp_dir,
            dry_run,
        });
    }

    let has_v1_tables = V1_DETECTION_TABLES
        .iter()
        .any(|t| table_exists(&conn, t).unwrap_or(false));
    if !migrate_v2 && (version == 1 || has_v1_tables) {
        return Err(LedgerError::RequiresMigrationV2);
    }

    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(|e| LedgerError::Other(e.into()))?;
    let tx_result: Result<()> = (|| {
        let recheck: i32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if recheck == LEDGER_USER_VERSION {
            ensure_gpui_tables(&conn)?;
            return Ok(());
        }
        conn.execute_batch(
            "CREATE TABLE legacy_v1_archive_meta (
               singleton INTEGER PRIMARY KEY CHECK(singleton=1),
               summary TEXT NOT NULL
             );
             CREATE TABLE legacy_landed_ports (
               source TEXT NOT NULL PRIMARY KEY,
               merged TEXT NOT NULL,
               pr INTEGER,
               landed TEXT
             );",
        )?;
        if migrate_v2 {
            archive_v1_tables(&conn, landed_ports)?;
        }
        create_v2_schema_and_seed_forks(&conn)?;
        if let Some(hook) = before_commit_hook {
            hook(&conn)?;
        }
        Ok(())
    })();

    match tx_result {
        Ok(()) => {
            conn.execute_batch("COMMIT")
                .map_err(|e| LedgerError::Other(e.into()))?;
            Ok(Ledger {
                conn,
                _temp_dir: temp_dir,
                dry_run,
            })
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(LedgerError::Other(e))
        }
    }
}

/// Exclusive publisher lock matching v2 (`<ledger>.publisher` with `PRAGMA busy_timeout=0; BEGIN EXCLUSIVE`).
pub struct PublisherLock {
    conn: Connection,
}

impl Drop for PublisherLock {
    fn drop(&mut self) {
        let _ = self.conn.execute_batch("ROLLBACK");
    }
}

pub fn lock_publisher(path: &Path) -> std::result::Result<PublisherLock, LedgerError> {
    let lock_path = PathBuf::from(format!("{}.publisher", path.display()));
    let conn = Connection::open(&lock_path).map_err(|e| LedgerError::Other(e.into()))?;
    conn.execute_batch("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE")
        .map_err(|_| LedgerError::PublisherLocked)?;
    Ok(PublisherLock { conn })
}

pub fn ingest_scan(ledger: &Ledger, scan: &ScanInput) -> std::result::Result<String, LedgerError> {
    if let Some(manifest) = &scan.manifest {
        if !manifest.scan_complete || !manifest.errors.is_empty() {
            return Err(LedgerError::IncompleteScan);
        }
        validate_manifest(manifest).map_err(LedgerError::Other)?;
    }
    let now = Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    let conn = ledger.conn();
    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(|e| LedgerError::Other(e.into()))?;
    let result: std::result::Result<String, LedgerError> = (|| {
        let mut summary = String::new();
        if let Some(recover) = &scan.recover {
            let removed = conn
                .execute(
                    "DELETE FROM missing_artifacts WHERE artifact_key = ?1",
                    [recover],
                )
                .map_err(|e| LedgerError::Other(e.into()))?;
            if removed == 0 {
                let already: Option<i64> = conn
                    .query_row(
                        "SELECT 1 FROM recovered_artifacts WHERE artifact_key = ?1 AND manifest_key = ?2",
                        params![recover, scan.key],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|e| LedgerError::Other(e.into()))?;
                if already.is_none() {
                    return Err(LedgerError::InvalidRecoveryKey);
                }
            }
        }

        let insert_receipt = |id: &str| -> Result<usize> {
            let generated_at = scan
                .manifest
                .as_ref()
                .map(|m| m.generated_at.as_str())
                .or_else(|| scan.hosted.as_ref().map(|h| h.created.as_str()))
                .unwrap_or(&now);
            Ok(conn.execute(
                "INSERT OR IGNORE INTO ingested_runs VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    id,
                    scan.hosted.as_ref().map(|h| h.run),
                    scan.hosted.as_ref().map(|h| h.attempt),
                    scan.hosted.as_ref().map(|h| h.created.as_str()),
                    generated_at,
                    scan.hosted.as_ref().map(|h| h.head.as_str()),
                    now,
                ],
            )?)
        };

        let inserted = insert_receipt(&scan.key).map_err(LedgerError::Other)?;
        if inserted > 0
            && let Some(manifest) = &scan.manifest
        {
            let detail = update_t3_evidence(conn, manifest).map_err(LedgerError::Other)?;
            summary = format!("{detail} from {}", scan.key);
        }

        if let Some(hosted) = &scan.hosted {
            conn.execute(
                "DELETE FROM missing_artifacts WHERE artifact_key = ?1",
                [&scan.key],
            )
            .map_err(|e| LedgerError::Other(e.into()))?;
            if hosted.complete {
                let attempt_id = format!("{}:{}", hosted.run, hosted.attempt);
                if attempt_id != scan.key {
                    insert_receipt(&attempt_id).map_err(LedgerError::Other)?;
                }
                conn.execute(
                    "DELETE FROM missing_artifacts WHERE artifact_key = ?1 AND artifact_id = 0",
                    [attempt_id],
                )
                .map_err(|e| LedgerError::Other(e.into()))?;
            }
        }

        if let Some(recover) = &scan.recover {
            conn.execute(
                "INSERT OR IGNORE INTO recovered_artifacts VALUES (?1, ?2, ?3)",
                params![recover, scan.key, now],
            )
            .map_err(|e| LedgerError::Other(e.into()))?;
            summary.push_str(&format!(" reconcile {recover} with {}", scan.key));
        }

        Ok(summary)
    })();

    match result {
        Ok(s) => {
            conn.execute_batch("COMMIT")
                .map_err(|e| LedgerError::Other(e.into()))?;
            Ok(s)
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

fn update_t3_evidence(conn: &Connection, manifest: &WatchManifest) -> Result<String> {
    for candidate in &manifest.candidates {
        match candidate {
            Candidate::Commit {
                candidate_id,
                repo,
                title,
                policy_version,
                sha,
                members,
                also_seen_in,
            } => {
                let mut kept = Vec::new();
                for m in members {
                    let landed: Option<i64> = conn
                        .query_row(
                            "SELECT 1 FROM legacy_landed_ports WHERE source = ?1",
                            [&m.sha],
                            |row| row.get(0),
                        )
                        .optional()?;
                    if landed.is_some() {
                        continue;
                    }
                    let existing: Option<String> = conn
                        .query_row(
                            "SELECT candidate_id FROM fork_members WHERE sha = ?1 OR patch_id = ?2",
                            params![m.sha, m.patch_id],
                            |row| row.get(0),
                        )
                        .optional()?;
                    if let Some(existing_id) = existing {
                        let mut seen_repos = vec![repo.clone()];
                        seen_repos.extend(also_seen_in.iter().cloned());
                        for seen_repo in seen_repos {
                            conn.execute(
                                "UPDATE fork_candidates
                                 SET also_seen_in = json_insert(also_seen_in, '$[#]', ?1)
                                 WHERE candidate_id = ?2 AND repo <> ?1
                                   AND ?1 NOT IN (SELECT value FROM json_each(also_seen_in))",
                                params![seen_repo, existing_id],
                            )?;
                        }
                    } else {
                        kept.push(m.clone());
                    }
                }
                if !kept.is_empty() {
                    let payload = json!({
                        "kind": "commit",
                        "candidateId": candidate_id,
                        "repo": repo,
                        "title": title,
                        "policyVersion": policy_version,
                        "sha": sha,
                        "members": kept,
                        "also_seen_in": also_seen_in,
                    });
                    conn.execute(
                        "INSERT INTO fork_candidates(candidate_id, repo, sha, payload_json, also_seen_in)
                         VALUES (?1, ?2, ?3, ?4, ?5)",
                        params![
                            candidate_id,
                            repo,
                            sha,
                            payload.to_string(),
                            serde_json::to_string(also_seen_in)?,
                        ],
                    )?;
                    for m in &kept {
                        conn.execute(
                            "INSERT INTO fork_members VALUES (?1, ?2, ?3)",
                            params![m.sha, m.patch_id, candidate_id],
                        )?;
                    }
                }
            }
            Candidate::Signature { sha, .. } => {
                let landed: Option<i64> = conn
                    .query_row(
                        "SELECT 1 FROM legacy_landed_ports WHERE source = ?1",
                        [sha],
                        |row| row.get(0),
                    )
                    .optional()?;
                if landed.is_some() {
                    continue;
                }
                let key = format!("fast_lane:signature:{sha}");
                conn.execute(
                    "INSERT INTO fast_lane_events(event_key, kind, payload_json, updated_at)
                     VALUES (?1, 'signature', ?2, ?3)
                     ON CONFLICT(event_key) DO NOTHING",
                    params![key, serde_json::to_string(candidate)?, manifest.generated_at],
                )?;
            }
            Candidate::SecurityAdvisory {
                advisory_id,
                updated_at,
                ..
            } => {
                let key = format!("fast_lane:security_advisory:{advisory_id}");
                conn.execute(
                    "INSERT INTO fast_lane_events(event_key, kind, payload_json, updated_at)
                     VALUES (?1, 'security_advisory', ?2, ?3)
                     ON CONFLICT(event_key) DO UPDATE SET
                       payload_json = excluded.payload_json,
                       updated_at = excluded.updated_at,
                       acknowledged = 0
                     WHERE excluded.updated_at > fast_lane_events.updated_at",
                    params![key, serde_json::to_string(candidate)?, updated_at],
                )?;
            }
            Candidate::RefRewritten {
                repo,
                git_ref,
                old_tip,
                new_tip,
                ..
            } => {
                let key = format!("fast_lane:ref_rewritten:{repo}:{git_ref}:{old_tip}:{new_tip}");
                conn.execute(
                    "INSERT INTO fast_lane_events(event_key, kind, payload_json, updated_at)
                     VALUES (?1, 'ref_rewritten', ?2, ?3)
                     ON CONFLICT(event_key) DO UPDATE SET
                       payload_json = excluded.payload_json,
                       updated_at = excluded.updated_at,
                       acknowledged = 0
                     WHERE excluded.updated_at > fast_lane_events.updated_at",
                    params![key, serde_json::to_string(candidate)?, manifest.generated_at],
                )?;
            }
        }
    }

    for reference in &manifest.references {
        conn.execute(
            "INSERT OR IGNORE INTO wave_references VALUES (?1, ?2)",
            params![reference.merge, serde_json::to_string(reference)?],
        )?;
    }

    let updated = conn.execute(
        "INSERT INTO last_scan VALUES (1, ?1, ?2, ?3)
         ON CONFLICT(singleton) DO UPDATE SET
           watermark = excluded.watermark,
           canicode_head = excluded.canicode_head,
           commits_behind_main = excluded.commits_behind_main
         WHERE excluded.watermark >= last_scan.watermark",
        params![
            manifest.generated_at,
            manifest.canicode_head,
            manifest.commits_behind_main as i64,
        ],
    )?;
    if updated == 0 {
        return Ok("backfilled fork evidence".to_string());
    }

    for (repo, _) in DEFAULT_FORK_INITIAL_CURSORS {
        if let Some(main) = manifest
            .ref_cursors
            .get(*repo)
            .and_then(|m| m.get("refs/heads/main"))
            && main.status != "deleted"
        {
            conn.execute(
                "UPDATE fork_cursors SET observed_tip = ?1 WHERE repo = ?2",
                params![main.tip, repo],
            )?;
        }
    }

    match &manifest.wave {
        None => {
            conn.execute("DELETE FROM waves WHERE state = 'pending'", [])?;
        }
        Some(wave) => {
            let already_merged: Option<i64> = conn
                .query_row(
                    "SELECT 1 FROM waves WHERE state = 'merged' AND target_tag = ?1",
                    [&wave.target_tag],
                    |row| row.get(0),
                )
                .optional()?;
            if already_merged.is_none() {
                conn.execute(
                    "DELETE FROM waves WHERE state = 'pending' AND target_tag <> ?1",
                    [&wave.target_tag],
                )?;
                conn.execute(
                    "INSERT INTO waves(branch, base_tag, base_commit, target_tag, target_commit)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(target_tag) DO UPDATE SET
                       target_commit = excluded.target_commit,
                       base_tag = excluded.base_tag,
                       base_commit = excluded.base_commit
                     WHERE waves.state = 'pending'",
                    params![
                        format!("sync/t3code-{}", wave.target_tag),
                        wave.base_tag,
                        wave.base_commit,
                        wave.target_tag,
                        wave.target_commit,
                    ],
                )?;
            }
        }
    }

    Ok(format!("ingest {} observations", manifest.candidates.len()))
}

/// Independently advances `gpui_watch_checkpoint` & `gpui_watch_ranges` without ever altering
/// T3 `last_scan` watermarks or `fork_cursors`.
///
/// Safety invariants enforced:
/// 1. Duplicate scans (matching an already-confirmed range or `head_commit == cursor_commit`)
///    are suppressed idempotently.
/// 2. Incomplete scans (`scan_complete == false`) never advance `cursor_commit`.
/// 3. History discontinuities (`base_commit != cursor_commit` or `!is_ancestor`) stop immediately
///    without advancing `cursor_commit`.
/// 4. Unconfirmed / missing delivery receipt stops immediately without advancing `cursor_commit`.
fn is_valid_git_commit_hex(rev: &str) -> bool {
    (7..=64).contains(&rev.len()) && rev.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn advance_gpui_range(
    ledger: &Ledger,
    update: &GpuiRangeUpdate,
) -> std::result::Result<GpuiAdvanceOutcome, LedgerError> {
    if !is_valid_git_commit_hex(&update.base_commit) || !is_valid_git_commit_hex(&update.head_commit)
    {
        return Err(LedgerError::HistoryDiscontinuity(format!(
            "invalid commit OID in GPUI range: {}..{}",
            update.base_commit, update.head_commit
        )));
    }
    let conn = ledger.conn();
    let now = Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    let range_key = format!(
        "{}:{}..{}",
        update.repo, update.base_commit, update.head_commit
    );

    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(|e| LedgerError::Other(e.into()))?;

    let result: std::result::Result<GpuiAdvanceOutcome, LedgerError> = (|| {
        let checkpoint = ledger.gpui_checkpoint().map_err(LedgerError::Other)?;
        if update.repo != checkpoint.repo {
            return Err(LedgerError::HistoryDiscontinuity(format!(
                "repo mismatch: expected {}, got {}",
                checkpoint.repo, update.repo
            )));
        }

        // Duplicate suppression: already confirmed this exact range or head is already at cursor.
        let already_confirmed: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM gpui_watch_ranges
                 WHERE range_key = ?1 AND scan_complete = 1 AND delivery_confirmed = 1",
                [&range_key],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| LedgerError::Other(e.into()))?;
        if already_confirmed.is_some()
            || (update.base_commit == checkpoint.cursor_commit
                && update.head_commit == checkpoint.cursor_commit)
        {
            return Ok(GpuiAdvanceOutcome::DuplicateSuppressed);
        }

        // Discontinuity guard: base must chain cleanly from cursor and be an ancestor of head.
        if update.base_commit != checkpoint.cursor_commit {
            return Err(LedgerError::HistoryDiscontinuity(format!(
                "expected base {}, got {}",
                checkpoint.cursor_commit, update.base_commit
            )));
        }
        if !update.is_ancestor {
            return Err(LedgerError::HistoryDiscontinuity(format!(
                "{} is not an ancestor of {}",
                update.base_commit, update.head_commit
            )));
        }

        // Never advance cursor on partial scan.
        if !update.scan_complete {
            return Err(LedgerError::IncompleteScan);
        }

        // Never advance cursor on uncertain delivery.
        let receipt = update
            .delivery_receipt
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if !update.delivery_confirmed || receipt.is_none() {
            return Err(LedgerError::UncertainDelivery);
        }

        conn.execute(
            "INSERT INTO gpui_watch_ranges
             (range_key, repo, base_commit, head_commit, scan_complete, delivery_confirmed,
              delivery_receipt, commit_count, payload_json, recorded_at)
             VALUES (?1, ?2, ?3, ?4, 1, 1, ?5, ?6, ?7, ?8)
             ON CONFLICT(range_key) DO UPDATE SET
               scan_complete = 1,
               delivery_confirmed = 1,
               delivery_receipt = excluded.delivery_receipt,
               commit_count = excluded.commit_count,
               payload_json = excluded.payload_json,
               recorded_at = excluded.recorded_at",
            params![
                range_key,
                update.repo,
                update.base_commit,
                update.head_commit,
                receipt,
                update.commit_count as i64,
                update.payload_json,
                now,
            ],
        )
        .map_err(|e| LedgerError::Other(e.into()))?;

        conn.execute(
            "UPDATE gpui_watch_checkpoint
             SET cursor_commit = ?1,
                 observed_tip = ?1,
                 last_scan_at = ?2,
                 last_delivery_receipt = ?3,
                 status = 'ok'
             WHERE singleton = 1",
            params![update.head_commit, now, receipt],
        )
        .map_err(|e| LedgerError::Other(e.into()))?;

        Ok(GpuiAdvanceOutcome::Advanced)
    })();

    match result {
        Ok(outcome) => {
            conn.execute_batch("COMMIT")
                .map_err(|e| LedgerError::Other(e.into()))?;
            Ok(outcome)
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

pub fn defer_candidate(ledger: &Ledger, candidate_id: &str, needs_tag: &str) -> Result<()> {
    let conn = ledger.conn();
    let mut stmt = conn.prepare(
        "SELECT base_tag AS tag FROM waves WHERE state IN ('pending', 'active')
         UNION ALL
         SELECT target_tag AS tag FROM waves WHERE state = 'merged'",
    )?;
    let tags: Vec<String> = stmt
        .query_map([], |row| row.get(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut baseline = DEFAULT_UPSTREAM_TAG.to_string();
    for tag in tags {
        if semver_after(&tag, &baseline) {
            baseline = tag;
        }
    }
    if !semver_after(needs_tag, &baseline) {
        bail!("deferred target tag must be newer than baseline {baseline}");
    }
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT repo, disposition FROM fork_candidates WHERE candidate_id = ?1",
            [candidate_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((repo, disposition)) = row else {
        bail!("candidate is not pending");
    };
    if disposition != "pending" {
        bail!("candidate is not pending");
    }
    if repo != "shuv1337/s2code" {
        bail!("only pending shuv1337/s2code candidates may be deferred to a t3code wave");
    }
    let updated = conn.execute(
        "UPDATE fork_candidates SET disposition = ?1
         WHERE candidate_id = ?2 AND repo = 'shuv1337/s2code' AND disposition = 'pending'",
        params![format!("deferred:needs-t3-{needs_tag}"), candidate_id],
    )?;
    if updated != 1 {
        bail!("candidate is not pending");
    }
    Ok(())
}

pub fn outstanding_missing_artifacts(ledger: &Ledger, limit: usize) -> Result<Vec<String>> {
    let mut stmt = ledger
        .conn()
        .prepare("SELECT artifact_key FROM missing_artifacts ORDER BY first_seen_at LIMIT ?1")?;
    let rows = stmt
        .query_map([limit as i64], |row| row.get(0))?
        .collect::<std::result::Result<Vec<String>, _>>()?;
    Ok(rows)
}

fn resolve_path_for_compare(path: &Path) -> Result<PathBuf> {
    if let Ok(canon) = fs::canonicalize(path) {
        return Ok(canon);
    }
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut normalized = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    if let Some(parent) = normalized.parent()
        && let Ok(canon_parent) = fs::canonicalize(parent)
        && let Some(file_name) = normalized.file_name()
    {
        return Ok(canon_parent.join(file_name));
    }
    Ok(normalized)
}

pub fn write_atomic_private(dest: &Path, ledger_path: &Path, content: &str) -> Result<()> {
    let dest_abs = resolve_path_for_compare(dest)?;
    let ledger_abs = resolve_path_for_compare(ledger_path)?;
    if dest_abs == ledger_abs {
        bail!("migration summary must not overwrite the ledger");
    }
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    if !parent.exists() {
        DirBuilder::new().recursive(true).mode(0o700).create(parent)?;
    }
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    use std::io::Write as _;
    tmp.write_all(content.as_bytes())?;
    tmp.as_file().sync_all()?;
    let _ = fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o600));
    tmp.persist(dest)
        .map_err(|e| anyhow::anyhow!("failed to persist {}: {}", dest.display(), e.error))?;
    Ok(())
}

pub fn parse_json_value(raw: &str) -> Result<Value> {
    Ok(serde_json::from_str(raw)?)
}
