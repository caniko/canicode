use std::collections::BTreeMap;
use std::path::Path;

use anyhow::bail;
use rusqlite::{Connection, OptionalExtension};
use tempfile::TempDir;

use canicode_upstream_watch::ledger::{
    GPUI_SEED_COMMIT, GPUI_WATCH_REPO, GpuiAdvanceOutcome, GpuiRangeUpdate, LEDGER_USER_VERSION,
    LedgerError, ScanInput, advance_gpui_range, ingest_scan, open_ledger, open_ledger_with_hook,
};
use canicode_upstream_watch::manifest::{
    Candidate, ForkMember, GhsaCursor, RefCursor, WatchManifest, read_manifest,
};
use canicode_upstream_watch::policy::{
    CanicodeBaseline, DEFAULT_UPSTREAM_COMMIT, DEFAULT_UPSTREAM_TAG,
};

fn create_legacy_db(path: &Path, user_version: i32) {
    let conn = Connection::open(path).unwrap();
    conn.execute_batch(&format!(
        "CREATE TABLE candidates (
           sha TEXT PRIMARY KEY,
           kind TEXT NOT NULL,
           canicode_merge_sha TEXT,
           paperclip_issue_id TEXT
         );
         CREATE TABLE integration_ports (
           source TEXT PRIMARY KEY,
           state TEXT NOT NULL,
           merged TEXT,
           pr INTEGER
         );
         CREATE TABLE commits (sha TEXT PRIMARY KEY);
         CREATE TABLE last_scan (singleton INTEGER PRIMARY KEY, watermark TEXT NOT NULL);
         INSERT INTO candidates VALUES ('{}', 'commit', '{}', 'SOF-10');
         INSERT INTO integration_ports VALUES ('{}', 'merged', '{}', 42);
         INSERT INTO last_scan VALUES (1, '2026-12-01T00:00:00.000Z');
         PRAGMA user_version = {user_version};",
        "1".repeat(40),
        "2".repeat(40),
        "3".repeat(40),
        "4".repeat(40),
    ))
    .unwrap();
}

/// Creates a pure old-v2 database matching archived `scripts/upstream/ledger.ts` (NO gpui tables).
fn create_archived_v2_db(path: &Path) {
    let conn = Connection::open(path).unwrap();
    conn.execute_batch(
        "CREATE TABLE legacy_v1_archive_meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), summary TEXT NOT NULL);
         CREATE TABLE legacy_landed_ports (source TEXT NOT NULL PRIMARY KEY, merged TEXT NOT NULL, pr INTEGER, landed TEXT);
         CREATE TABLE ingested_runs (run_key TEXT PRIMARY KEY, run_id INTEGER, attempt INTEGER,
           artifact_created_at TEXT, generated_at TEXT, head_sha TEXT, ingested_at TEXT);
         CREATE TABLE last_scan (singleton INTEGER PRIMARY KEY CHECK(singleton=1), watermark TEXT NOT NULL,
           canicode_head TEXT NOT NULL, commits_behind_main INTEGER NOT NULL);
         CREATE TABLE missing_artifacts (artifact_key TEXT PRIMARY KEY, run_id INTEGER NOT NULL,
           attempt INTEGER NOT NULL, artifact_id INTEGER NOT NULL, first_seen_at TEXT NOT NULL);
         CREATE TABLE run_history_gap (singleton INTEGER PRIMARY KEY CHECK(singleton=1), anchor TEXT);
         CREATE TABLE recovered_artifacts (artifact_key TEXT PRIMARY KEY,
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
         INSERT INTO fork_cursors VALUES ('MiaAI-Lab/m3code', 1, 'b04a1049af3a1d33ac37f7da6d01d90894575278', 'b04a1049af3a1d33ac37f7da6d01d90894575278', NULL);
         INSERT INTO fork_cursors VALUES ('zt-hky/k-code', 2, '6f8e65aabe9b04aa3ba354dd9b6f0b1cf648d302', '6f8e65aabe9b04aa3ba354dd9b6f0b1cf648d302', NULL);
         INSERT INTO fork_cursors VALUES ('shuv1337/s2code', 3, '07f100a40db03faf381d68427fb757b922be4b72', '07f100a40db03faf381d68427fb757b922be4b72', NULL);
         INSERT INTO last_scan VALUES (1, '2026-12-20T00:00:00.000Z', 'c0eed7328db2609e5a535be704e90638aef1c111', 2);
         PRAGMA user_version = 2;",
    )
    .unwrap();
}

fn sample_manifest(generated_at: &str, m3_tip: &str, candidate_sha: &str, patch_id: &str) -> WatchManifest {
    let mut ref_cursors = BTreeMap::new();
    let mut m3_refs = BTreeMap::new();
    m3_refs.insert(
        "refs/heads/main".to_string(),
        RefCursor {
            tip: m3_tip.to_string(),
            status: "active".to_string(),
        },
    );
    ref_cursors.insert("MiaAI-Lab/m3code".to_string(), m3_refs);

    let mut ghsa_cursors = BTreeMap::new();
    ghsa_cursors.insert(
        "pingdotgg/t3code".to_string(),
        GhsaCursor {
            latest_updated_at: None,
            seen_ids: Vec::new(),
            history_complete: false,
        },
    );

    WatchManifest {
        schema_version: 1,
        policy_version: 2,
        generated_at: generated_at.to_string(),
        scan_complete: true,
        errors: Vec::new(),
        canicode_head: "a".repeat(40),
        commits_behind_main: 3,
        wave: None,
        references: Vec::new(),
        canicode_baseline: CanicodeBaseline {
            upstream_tag: DEFAULT_UPSTREAM_TAG.to_string(),
            upstream_commit: DEFAULT_UPSTREAM_COMMIT.to_string(),
            effect_version: "4.2.0".to_string(),
        },
        ref_cursors,
        ghsa_cursors,
        candidates: vec![Candidate::Commit {
            candidate_id: format!("v2:MiaAI-Lab/m3code:commit:{candidate_sha}"),
            repo: "MiaAI-Lab/m3code".to_string(),
            title: "Fix mobile reconnect".to_string(),
            policy_version: 2,
            sha: candidate_sha.to_string(),
            members: vec![ForkMember {
                sha: candidate_sha.to_string(),
                patch_id: patch_id.to_string(),
                title: "Fix mobile reconnect".to_string(),
                severity: "P1".to_string(),
                refs: vec!["refs/heads/main".to_string()],
                relevant_paths: vec!["apps/mobile/src/reconnect.ts".to_string()],
                excluded_paths: Vec::new(),
                exclusion_rules: Vec::new(),
                security_review_required: false,
                platform_review_required: false,
            }],
            also_seen_in: Vec::new(),
        }],
    }
}

#[test]
fn unversioned_and_v1_migrate_v2_copy_rehearsal_leaves_source_untouched() {
    for legacy_version in [0, 1] {
        let tmp = TempDir::new().unwrap();
        let db_path = tmp.path().join("state.sqlite");
        create_legacy_db(&db_path, legacy_version);

        // Opening without --migrate-v2 must refuse.
        let err = open_ledger(&db_path, false, false).err().expect("must fail without migrate_v2");
        assert!(matches!(err, LedgerError::RequiresMigrationV2));

        // Dry-run copy rehearsal migrates in a temp SQLite backup copy.
        let rehearsed = open_ledger(&db_path, true, true).expect("dry-run migrate-v2 rehearsal");
        assert_eq!(rehearsed.user_version().unwrap(), LEDGER_USER_VERSION);
        assert_eq!(rehearsed.gpui_checkpoint().unwrap().seed_commit, GPUI_SEED_COMMIT);
        let summary: serde_json::Value =
            serde_json::from_str(&rehearsed.migration_summary().unwrap()).unwrap();
        assert_eq!(summary["policyVersion"], 2);
        assert_eq!(summary["archived"]["candidates"], 1);
        assert_eq!(summary["archived"]["integration_ports"], 1);
        assert_eq!(summary["landed"].as_array().unwrap().len(), 2);
        drop(rehearsed);

        // Source DB must remain completely unmodified after dry-run copy rehearsal.
        let orig = Connection::open(&db_path).unwrap();
        let uv: i32 = orig.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(uv, legacy_version);
        let still_has_candidates: Option<i64> = orig
            .query_row(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='candidates'",
                [],
                |r| r.get(0),
            )
            .optional()
            .unwrap();
        assert!(still_has_candidates.is_some());
        drop(orig);

        // Real migration succeeds and preserves PRAGMA user_version = 2 + GPUI seed.
        let migrated = open_ledger(&db_path, false, true).expect("real migrate-v2");
        assert_eq!(migrated.user_version().unwrap(), LEDGER_USER_VERSION);
        assert_eq!(migrated.gpui_checkpoint().unwrap().cursor_commit, GPUI_SEED_COMMIT);
    }
}

#[test]
fn old_v2_to_rust_to_old_v2_to_rust_reopen_preserves_compatibility_and_checkpoints() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("state.sqlite");
    create_archived_v2_db(&db_path);

    // Step 1: Rust opens archived old-v2 DB -> keeps PRAGMA user_version = 2, seeds GPUI once at 00b70cc7.
    let rust1 = open_ledger(&db_path, false, false).expect("rust opens old v2");
    assert_eq!(rust1.user_version().unwrap(), 2);
    let cp1 = rust1.gpui_checkpoint().unwrap();
    assert_eq!(cp1.seed_commit, GPUI_SEED_COMMIT);
    assert_eq!(cp1.cursor_commit, GPUI_SEED_COMMIT);

    // Advance GPUI range while verifying T3 last_scan and fork_cursors are untouched.
    let gpui_next = "1".repeat(40);
    let outcome = advance_gpui_range(
        &rust1,
        &GpuiRangeUpdate {
            repo: GPUI_WATCH_REPO.to_string(),
            base_commit: GPUI_SEED_COMMIT.to_string(),
            head_commit: gpui_next.clone(),
            is_ancestor: true,
            scan_complete: true,
            delivery_confirmed: true,
            delivery_receipt: Some("paperclip:gpui-1".to_string()),
            commit_count: 4,
            payload_json: r#"{"commits":4}"#.to_string(),
        },
    )
    .unwrap();
    assert_eq!(outcome, GpuiAdvanceOutcome::Advanced);
    let t3_wm_after_gpui: String = rust1
        .conn()
        .query_row("SELECT watermark FROM last_scan WHERE singleton = 1", [], |r| r.get(0))
        .unwrap();
    assert_eq!(t3_wm_after_gpui, "2026-12-20T00:00:00.000Z");
    drop(rust1);

    // Step 2: Archived old-v2 watcher reopens DB (checks PRAGMA user_version == 2, updates T3 tables).
    let old_v2 = Connection::open(&db_path).unwrap();
    let uv: i32 = old_v2.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
    assert_eq!(uv, 2, "old v2 watcher requires PRAGMA user_version = 2");
    let new_m3_tip = "e".repeat(40);
    old_v2
        .execute(
            "UPDATE last_scan SET watermark = '2026-12-22T00:00:00.000Z', commits_behind_main = 5 WHERE singleton = 1",
            [],
        )
        .unwrap();
    old_v2
        .execute(
            "UPDATE fork_cursors SET observed_tip = ?1 WHERE repo = 'MiaAI-Lab/m3code'",
            [&new_m3_tip],
        )
        .unwrap();
    drop(old_v2);

    // Step 3: Rust reopens DB -> sees old-v2 T3 updates AND keeps GPUI cursor (does NOT re-seed to 00b70cc7).
    let rust2 = open_ledger(&db_path, false, false).expect("rust reopens after old v2");
    assert_eq!(rust2.user_version().unwrap(), 2);
    let wm: String = rust2
        .conn()
        .query_row("SELECT watermark FROM last_scan WHERE singleton = 1", [], |r| r.get(0))
        .unwrap();
    assert_eq!(wm, "2026-12-22T00:00:00.000Z");
    let tip: String = rust2
        .conn()
        .query_row(
            "SELECT observed_tip FROM fork_cursors WHERE repo = 'MiaAI-Lab/m3code'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(tip, new_m3_tip);
    let cp2 = rust2.gpui_checkpoint().unwrap();
    assert_eq!(cp2.seed_commit, GPUI_SEED_COMMIT);
    assert_eq!(cp2.cursor_commit, gpui_next);
}

#[test]
fn independent_t3_and_gpui_range_advancement() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("state.sqlite");
    let ledger = open_ledger(&db_path, false, false).unwrap();

    // Advance T3 via manifest ingest.
    let m3_tip = "f".repeat(40);
    let cand_sha = "c".repeat(40);
    let patch_id = "d".repeat(40);
    let manifest = sample_manifest("2026-12-25T12:00:00.000Z", &m3_tip, &cand_sha, &patch_id);
    let summary = ingest_scan(
        &ledger,
        &ScanInput {
            key: "local:scan-1".to_string(),
            manifest: Some(manifest),
            hosted: None,
            recover: None,
        },
    )
    .unwrap();
    assert!(summary.contains("ingest 1 observations"));

    // GPUI checkpoint must still be at seed 00b70cc7.
    assert_eq!(ledger.gpui_checkpoint().unwrap().cursor_commit, GPUI_SEED_COMMIT);

    // Advance GPUI range twice.
    let head1 = "a1".repeat(20);
    let head2 = "b2".repeat(20);
    assert_eq!(
        advance_gpui_range(
            &ledger,
            &GpuiRangeUpdate {
                repo: GPUI_WATCH_REPO.to_string(),
                base_commit: GPUI_SEED_COMMIT.to_string(),
                head_commit: head1.clone(),
                is_ancestor: true,
                scan_complete: true,
                delivery_confirmed: true,
                delivery_receipt: Some("receipt-1".to_string()),
                commit_count: 2,
                payload_json: "{}".to_string(),
            },
        )
        .unwrap(),
        GpuiAdvanceOutcome::Advanced
    );
    assert_eq!(
        advance_gpui_range(
            &ledger,
            &GpuiRangeUpdate {
                repo: GPUI_WATCH_REPO.to_string(),
                base_commit: head1.clone(),
                head_commit: head2.clone(),
                is_ancestor: true,
                scan_complete: true,
                delivery_confirmed: true,
                delivery_receipt: Some("receipt-2".to_string()),
                commit_count: 3,
                payload_json: "{}".to_string(),
            },
        )
        .unwrap(),
        GpuiAdvanceOutcome::Advanced
    );

    // T3 watermark and fork_cursors must be completely untouched by GPUI advancements.
    let (wm, observed_tip): (String, String) = (
        ledger
            .conn()
            .query_row("SELECT watermark FROM last_scan WHERE singleton = 1", [], |r| r.get(0))
            .unwrap(),
        ledger
            .conn()
            .query_row(
                "SELECT observed_tip FROM fork_cursors WHERE repo = 'MiaAI-Lab/m3code'",
                [],
                |r| r.get(0),
            )
            .unwrap(),
    );
    assert_eq!(wm, "2026-12-25T12:00:00.000Z");
    assert_eq!(observed_tip, m3_tip);
    assert_eq!(ledger.gpui_checkpoint().unwrap().cursor_commit, head2);
}

#[test]
fn interrupted_migration_rolls_back_atomically_and_retries_cleanly() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("state.sqlite");
    create_legacy_db(&db_path, 1);

    let err = open_ledger_with_hook(
        &db_path,
        false,
        true,
        &[],
        Some(|_conn: &Connection| bail!("simulated crash mid-migration")),
    )
    .err()
    .expect("interrupted migration must fail");
    assert!(err.to_string().contains("simulated crash mid-migration"));

    // Verify full rollback: user_version still 1, legacy tables intact, no partial v2 tables.
    let inspect = Connection::open(&db_path).unwrap();
    let uv: i32 = inspect.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
    assert_eq!(uv, 1);
    let has_candidates: Option<i64> = inspect
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='candidates'",
            [],
            |r| r.get(0),
        )
        .optional()
        .unwrap();
    assert!(has_candidates.is_some());
    let has_gpui: Option<i64> = inspect
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='gpui_watch_checkpoint'",
            [],
            |r| r.get(0),
        )
        .optional()
        .unwrap();
    assert!(has_gpui.is_none());
    drop(inspect);

    // Retry succeeds cleanly.
    let retried = open_ledger(&db_path, false, true).expect("retry migration");
    assert_eq!(retried.user_version().unwrap(), 2);
    assert_eq!(retried.gpui_checkpoint().unwrap().seed_commit, GPUI_SEED_COMMIT);
}

#[test]
fn duplicate_scan_suppression_and_no_partial_discontinuity_or_uncertain_delivery_advance() {
    let tmp = TempDir::new().unwrap();
    let db_path = tmp.path().join("state.sqlite");

    // 1. T3 partial scan is rejected BEFORE creating the ledger.
    let mut partial = sample_manifest("2026-12-26T00:00:00.000Z", &"1".repeat(40), &"2".repeat(40), &"3".repeat(40));
    partial.scan_complete = false;
    let raw_partial = serde_json::to_vec(&partial).unwrap();
    assert!(read_manifest(&raw_partial).is_err());
    assert!(!db_path.exists());

    let ledger = open_ledger(&db_path, false, false).unwrap();


    // 1b. Calling ingest_scan directly with a partial manifest must ALSO fail without advancing state.
    let partial_err = ingest_scan(
        &ledger,
        &ScanInput {
            key: "local:partial-direct".to_string(),
            manifest: Some(partial),
            hosted: None,
            recover: None,
        },
    )
    .unwrap_err();
    assert!(matches!(partial_err, LedgerError::IncompleteScan));
    let ingested_count: i64 = ledger
        .conn()
        .query_row("SELECT count(*) FROM ingested_runs", [], |r| r.get(0))
        .unwrap();
    assert_eq!(ingested_count, 0);
    let last_scan_count: i64 = ledger
        .conn()
        .query_row("SELECT count(*) FROM last_scan", [], |r| r.get(0))
        .unwrap();
    assert_eq!(last_scan_count, 0);
    // 2. T3 duplicate scan suppression (same run_key and same patch_id).
    let valid = sample_manifest("2026-12-26T00:00:00.000Z", &"1".repeat(40), &"2".repeat(40), &"3".repeat(40));
    let first = ingest_scan(
        &ledger,
        &ScanInput {
            key: "local:dup-key".to_string(),
            manifest: Some(valid.clone()),
            hosted: None,
            recover: None,
        },
    )
    .unwrap();
    assert!(!first.is_empty());
    let second = ingest_scan(
        &ledger,
        &ScanInput {
            key: "local:dup-key".to_string(),
            manifest: Some(valid),
            hosted: None,
            recover: None,
        },
    )
    .unwrap();
    assert!(second.is_empty(), "duplicate run_key must be suppressed");
    let count: i64 = ledger
        .conn()
        .query_row("SELECT count(*) FROM fork_candidates", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 1);

    // 3. GPUI partial scan must NOT advance cursor.
    let head = "9".repeat(40);
    let err = advance_gpui_range(
        &ledger,
        &GpuiRangeUpdate {
            repo: GPUI_WATCH_REPO.to_string(),
            base_commit: GPUI_SEED_COMMIT.to_string(),
            head_commit: head.clone(),
            is_ancestor: true,
            scan_complete: false,
            delivery_confirmed: true,
            delivery_receipt: Some("r1".to_string()),
            commit_count: 1,
            payload_json: "{}".to_string(),
        },
    )
    .unwrap_err();
    assert!(matches!(err, LedgerError::IncompleteScan));
    assert_eq!(ledger.gpui_checkpoint().unwrap().cursor_commit, GPUI_SEED_COMMIT);

    // 4. GPUI uncertain delivery must NOT advance cursor.
    let err = advance_gpui_range(
        &ledger,
        &GpuiRangeUpdate {
            repo: GPUI_WATCH_REPO.to_string(),
            base_commit: GPUI_SEED_COMMIT.to_string(),
            head_commit: head.clone(),
            is_ancestor: true,
            scan_complete: true,
            delivery_confirmed: false,
            delivery_receipt: None,
            commit_count: 1,
            payload_json: "{}".to_string(),
        },
    )
    .unwrap_err();
    assert!(matches!(err, LedgerError::UncertainDelivery));
    assert_eq!(ledger.gpui_checkpoint().unwrap().cursor_commit, GPUI_SEED_COMMIT);

    // 5. GPUI history discontinuity (non-ancestor force push OR mismatched base) must stop without advancing.
    let err = advance_gpui_range(
        &ledger,
        &GpuiRangeUpdate {
            repo: GPUI_WATCH_REPO.to_string(),
            base_commit: GPUI_SEED_COMMIT.to_string(),
            head_commit: head.clone(),
            is_ancestor: false,
            scan_complete: true,
            delivery_confirmed: true,
            delivery_receipt: Some("r1".to_string()),
            commit_count: 1,
            payload_json: "{}".to_string(),
        },
    )
    .unwrap_err();
    assert!(matches!(err, LedgerError::HistoryDiscontinuity(_)));
    assert_eq!(ledger.gpui_checkpoint().unwrap().cursor_commit, GPUI_SEED_COMMIT);

    let err = advance_gpui_range(
        &ledger,
        &GpuiRangeUpdate {
            repo: GPUI_WATCH_REPO.to_string(),
            base_commit: "deadbeef".to_string(),
            head_commit: head.clone(),
            is_ancestor: true,
            scan_complete: true,
            delivery_confirmed: true,
            delivery_receipt: Some("r1".to_string()),
            commit_count: 1,
            payload_json: "{}".to_string(),
        },
    )
    .unwrap_err();
    assert!(matches!(err, LedgerError::HistoryDiscontinuity(_)));
    assert_eq!(ledger.gpui_checkpoint().unwrap().cursor_commit, GPUI_SEED_COMMIT);

    // 6. Valid GPUI advance succeeds, and duplicate submission is suppressed cleanly.
    let ok_update = GpuiRangeUpdate {
        repo: GPUI_WATCH_REPO.to_string(),
        base_commit: GPUI_SEED_COMMIT.to_string(),
        head_commit: head.clone(),
        is_ancestor: true,
        scan_complete: true,
        delivery_confirmed: true,
        delivery_receipt: Some("paperclip:confirmed-1".to_string()),
        commit_count: 2,
        payload_json: "{}".to_string(),
    };
    assert_eq!(
        advance_gpui_range(&ledger, &ok_update).unwrap(),
        GpuiAdvanceOutcome::Advanced
    );
    assert_eq!(
        advance_gpui_range(&ledger, &ok_update).unwrap(),
        GpuiAdvanceOutcome::DuplicateSuppressed
    );
    let range_count: i64 = ledger
        .conn()
        .query_row("SELECT count(*) FROM gpui_watch_ranges", [], |r| r.get(0))
        .unwrap();
    assert_eq!(range_count, 1);

    // 7. Non-hex commit strings like "nonexistent" must be rejected by advance_gpui_range.
    let bad_oid_err = advance_gpui_range(
        &ledger,
        &GpuiRangeUpdate {
            repo: GPUI_WATCH_REPO.to_string(),
            base_commit: head,
            head_commit: "nonexistent".to_string(),
            is_ancestor: true,
            scan_complete: true,
            delivery_confirmed: true,
            delivery_receipt: Some("r2".to_string()),
            commit_count: 1,
            payload_json: "{}".to_string(),
        },
    )
    .unwrap_err();
    assert!(matches!(bad_oid_err, LedgerError::HistoryDiscontinuity(_)));
}

#[test]
fn migration_summary_refuses_to_overwrite_ledger_and_existing_dir_mode_is_preserved() {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::process::Command;

    let tmp = TempDir::new().unwrap();
    let shared_dir = tmp.path().join("shared-dir");
    fs::create_dir(&shared_dir).unwrap();
    fs::set_permissions(&shared_dir, fs::Permissions::from_mode(0o755)).unwrap();

    let db_path = shared_dir.join("state.sqlite");
    create_legacy_db(&db_path, 1);

    // Passing relative `--db state.sqlite --out ./state.sqlite` must fail WITHOUT overwriting state.sqlite.
    let out = Command::new(env!("CARGO_BIN_EXE_canicode-upstream-watch"))
        .current_dir(&shared_dir)
        .args(["--migrate-v2", "--db", "state.sqlite", "--out", "./state.sqlite"])
        .output()
        .unwrap();
    assert!(
        !out.status.success(),
        "must refuse to overwrite ledger with migration summary"
    );
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("must not overwrite the ledger"),
        "stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );

    // SQLite DB must still be valid SQLite (not overwritten by JSON) AND shared_dir must still be 0755.
    let conn = Connection::open(&db_path).unwrap();
    let uv: i32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
    assert_eq!(uv, 2);
    let mode = fs::metadata(&shared_dir).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o755, "existing directory permissions must not be narrowed to 0700");

    // Newly created directory gets 0700.
    let nested_db = tmp.path().join("fresh-state-dir").join("state.sqlite");
    let _nested = open_ledger(&nested_db, false, false).unwrap();
    let nested_mode = fs::metadata(nested_db.parent().unwrap())
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(nested_mode, 0o700);
}
