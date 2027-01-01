use std::{fs, path::Path, process::Command};

use canicode_server::{
    audit::{AuditError, AuditReport, audit_database},
    cli::SUPPORTED_LAUNCHER_PROTOCOL,
    execution_runs::schema,
    storage::{
        SI1_FROZEN_SCHEMA_FINGERPRINT, Storage, StorageConfig, converge_database,
        read_recorded_migrations, read_schema_snapshot,
    },
};
use rusqlite::Connection;
use tempfile::tempdir;

const INDEXES: [&str; 3] = [
    "CREATE INDEX IF NOT EXISTS scheduled_tasks_busy_idx ON scheduled_tasks(task_id)
     WHERE enabled = 1 OR last_run_status = 'running' OR pending_outcome_message_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_pending_handoff_idx
     ON orchestration_v2_projection_threads(thread_id) WHERE deleted_at IS NULL AND CASE WHEN json_valid(payload_json)
     THEN json_extract(payload_json, '$.handoff.state') IN ('pending', 'departing') ELSE 1 END",
    "CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_threads_invalid_json_idx
     ON orchestration_v2_projection_provider_threads(thread_id) WHERE NOT json_valid(payload_json)",
];

fn operator_140(path: &Path) -> Connection {
    let mut conn = Connection::open(path).unwrap();
    converge_database(&mut conn).unwrap();
    conn.execute_batch(
        "BEGIN;
         DROP TABLE canicode_execution_evidence;
         DROP TABLE canicode_invocations;
         DROP TABLE execution_run_revisions;
         DROP TABLE execution_run_inputs;
         DROP INDEX idx_execution_runs_prepared_plan;
         DROP TABLE android_share_revoked_approvals;
         DROP TABLE android_share_wait_queue;
         DELETE FROM effect_sql_migrations WHERE migration_id > 140;
         DROP TABLE composer_drafts;
         UPDATE effect_sql_migrations SET name = 'OperatorRequestAndShellIndex' WHERE migration_id = 138;
         COMMIT;",
    )
    .unwrap();
    conn
}

fn operator_138(path: &Path) -> Connection {
    let conn = operator_140(path);
    conn.execute_batch(
        "BEGIN;
         DROP TABLE execution_run_events;
         DROP TABLE execution_run_nodes;
         DROP TABLE execution_runs;
         DROP TABLE prepared_execution_plans;
         DROP TABLE execution_plan_role_defaults;
         DELETE FROM effect_sql_migrations WHERE migration_id > 138;
         COMMIT;",
    )
    .unwrap();
    conn
}

fn cli(path: &Path, args: &[&str], exit: i32) -> Vec<u8> {
    let output = Command::new(env!("CARGO_BIN_EXE_canicode"))
        .args(args)
        .arg(path)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(exit), "{output:?}");
    output.stdout
}

fn preflight(path: &Path, exit: i32) {
    let result = cli(
        path,
        &[
            "__service-preflight",
            "--launcher-protocol",
            &SUPPORTED_LAUNCHER_PROTOCOL.to_string(),
            "--database-path",
        ],
        exit,
    );
    let report: serde_json::Value = serde_json::from_slice(&result).unwrap();
    assert_eq!(report["status"], if exit == 0 { "ready" } else { "blocked" });
}

#[test]
fn operator_138_preserves_every_runtime_index_subset_and_ledger_on_upgrade_and_reopen() {
    for mask in 0..8 {
        let dir = tempdir().unwrap();
        let path = dir.path().join("statev2.sqlite");
        let conn = operator_138(&path);
        for (i, sql) in INDEXES.iter().enumerate() {
            if mask & (1 << i) != 0 {
                conn.execute_batch(sql).unwrap();
            }
        }
        let before = read_schema_snapshot(&conn).unwrap();
        let prefix = read_recorded_migrations(&conn, &before).unwrap();
        drop(conn);
        preflight(&path, 0);
        cli(&path, &["audit-db", "--db"], 78);

        let open = || Storage::open(StorageConfig::file(&path).with_reader_count(0)).unwrap();
        let storage = open();
        assert!(storage.applied_migrations().iter().map(|m| m.0).eq(139..=142));
        drop(storage);
        assert!(open().applied_migrations().is_empty());
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("PRAGMA journal_mode = DELETE").unwrap();
        let after = read_schema_snapshot(&conn).unwrap();
        assert!(before.iter().all(|row| after.contains(row)));
        let ledger = read_recorded_migrations(&conn, &after).unwrap();
        assert!(ledger.starts_with(&prefix));
        assert_eq!(ledger.len(), 142);
        drop(conn);

        let bytes = fs::read(&path).unwrap();
        preflight(&path, 0);
        let output = cli(&path, &["audit-db", "--db"], 0);
        let report: AuditReport = serde_json::from_slice(&output).unwrap();
        assert_eq!(report.schema_fingerprint, SI1_FROZEN_SCHEMA_FINGERPRINT);
        assert_eq!(report.object_count, 298);
        assert_eq!(report.tables.len(), 112);
        assert!(report.fts5_vocab_match);
        assert!(fs::read(&path).unwrap() == bytes);
    }
}

#[test]
fn operator_140_with_verified_extension_converges_through_both_142_snapshots() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("statev2.sqlite");
    let mut conn = operator_140(&path);
    schema::bootstrap(&mut conn).unwrap();
    conn.execute_batch(&INDEXES.join(";")).unwrap();
    preflight(&path, 0);
    let applied = converge_database(&mut conn).unwrap();
    assert!(applied.iter().map(|m| m.0).eq([141, 142]));
    assert!(converge_database(&mut conn).unwrap().is_empty());
    assert_eq!(audit_database(&path).unwrap().tables.len(), 112);
}

#[test]
fn indexed_138_rejects_reserved_names_and_ledger_drift_before_139() {
    for sql in [
        "CREATE TABLE COMPOSER_DRAFTS(id INTEGER)",
        "CREATE TABLE IDX_EXECUTION_RUNS_LIST(id INTEGER)",
        "CREATE TABLE RUN_EXT_INPUTS(id INTEGER)",
        "ALTER TABLE effect_sql_migrations ADD COLUMN unexpected TEXT",
    ] {
        let dir = tempdir().unwrap();
        let path = dir.path().join("statev2.sqlite");
        let mut conn = operator_138(&path);
        conn.execute_batch(&INDEXES.join(";")).unwrap();
        conn.execute_batch(sql).unwrap();
        let bytes = fs::read(&path).unwrap();
        preflight(&path, 78);
        assert_eq!(converge_database(&mut conn).unwrap_err().exit_code(), Some(78));
        assert!(fs::read(&path).unwrap() == bytes);
    }
}

#[test]
fn schema_collisions_are_rejected_before_writes() {
    for bad in [
        INDEXES[0].replace("'running'", "'RUNNING'"),
        INDEXES[0].replace("task_id", "enabled"),
        INDEXES[0].replace("CREATE INDEX", "CREATE UNIQUE INDEX"),
        INDEXES[1].replace("$.handoff.state", "$.handoff.State"),
        INDEXES[1].replace("ELSE 1", "ELSE 0"),
        INDEXES[2].replace("NOT json_valid", "json_valid"),
        INDEXES[2].replace("provider_threads(", "threads("),
        INDEXES[2].replace("invalid_json_idx", "unknown_idx"),
        "CREATE INDEX rogue ON effect_sql_migrations(name)".into(),
        "CREATE TABLE scheduled_tasks_busy_idx(id INTEGER)".into(),
        "CREATE TRIGGER scheduled_tasks_busy_idx AFTER DELETE ON scheduled_tasks BEGIN SELECT 1; END".into(),
        "ALTER TABLE scheduled_tasks ADD COLUMN unexpected TEXT".into(),
    ] {
        for upgrade in [true, false] {
            let dir = tempdir().unwrap();
            let path = dir.path().join("statev2.sqlite");
            let mut conn = operator_138(&path);
            if !upgrade {
                converge_database(&mut conn).unwrap();
            }
            conn.execute_batch(&bad).unwrap();
            let bytes = fs::read(&path).unwrap();
            preflight(&path, 78);
            assert_eq!(converge_database(&mut conn).unwrap_err().exit_code(), Some(78));
            cli(&path, &["audit-db", "--db"], 78);
            assert!(fs::read(&path).unwrap() == bytes);
        }
    }
}

#[test]
fn runtime_indexes_do_not_mask_extension_drift_or_ambiguous_names() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("statev2.sqlite");
    drop(Storage::open(StorageConfig::file(&path).with_reader_count(0)).unwrap());
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch(INDEXES[0]).unwrap();
    conn.execute_batch("ALTER TABLE run_ext_inputs ADD COLUMN extra TEXT").unwrap();
    preflight(&path, 78);
    cli(&path, &["audit-db", "--db"], 78);
    conn.execute_batch("ALTER TABLE run_ext_inputs DROP COLUMN extra").unwrap();
    preflight(&path, 0);
    conn.execute_batch(
        "CREATE TRIGGER scheduled_tasks_busy_idx AFTER DELETE ON scheduled_tasks BEGIN SELECT 1; END",
    )
    .unwrap();
    preflight(&path, 78);
    cli(&path, &["audit-db", "--db"], 78);
}

#[test]
fn only_group_blocked_accepts_exact_ordered_deadline_bundles() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("statev2.sqlite");
    let mut conn = Connection::open(&path).unwrap();
    converge_database(&mut conn).unwrap();
    conn.execute_batch(
        "INSERT INTO core_objective(objective_id, requirements_version, current_revision_id, status)
         VALUES ('obj', '1', 'rev', 'blocked');
         INSERT INTO core_event(event_id, aggregate_id, aggregate_sequence, event_type, objective_id,
             occurred_at, actor_id, actor_type, correlation_id, policy_version, payload_json)
         VALUES ('ev', 'obj', 1, 'group.blocked', 'obj', 'now', 'server', 'core', 'ev', '1.1', '[]');",
    )
    .unwrap();
    let set = |event: &str, payload: &str| {
        conn.execute("UPDATE core_event SET event_type=?1, payload_json=?2", (event, payload)).unwrap();
    };
    for (event, payload) in [
        ("group.blocked", "[]"),
        ("group.blocked", r#"[{"child_key":"A","state":"blocked"},{"state":"completed","child_key":"a"},{"child_key":"b","state":"failed"},{"child_key":"c","state":"cancelled"}]"#),
        ("group.completed", "{}"),
    ] {
        set(event, payload);
        let report = audit_database(&path).unwrap();
        let events = report.tables.iter().find(|t| t.table == "core_event").unwrap();
        assert_eq!((events.row_count, events.json_columns_checked), (1, 1));
    }
    for payload in [
        "[", "null", "{}", "[42]", r#"[["a","blocked"]]"#,
        r#"[{"childKey":"a","state":"blocked"}]"#,
        r#"[{"child_key":"a"}]"#,
        r#"[{"child_key":"a","state":"blocked","extra":1}]"#,
        r#"[{"child_key":"a","child_key":"b","state":"blocked"}]"#,
        r#"[{"child_key":42,"state":"completed"}]"#,
        r#"[{"child_key":"a","state":"running"}]"#,
        r#"[{"child_key":"a","state":{"blocked":null}}]"#,
        r#"[{"child_key":"a","state":"blocked"},{"child_key":"a","state":"failed"}]"#,
        r#"[{"child_key":"b","state":"failed"},{"child_key":"a","state":"blocked"}]"#,
    ] {
        set("group.blocked", payload);
        let err = audit_database(&path).unwrap_err();
        assert_eq!(err.exit_code(), 1);
        assert!(matches!(err, AuditError::MalformedRow {table, row_ordinal: 1, column, ..}
            if table == "core_event" && column == "payload_json"));
    }
    for payload in ["[]", "42"] {
        set("group.blocked.other", payload);
        cli(&path, &["audit-db", "--db"], 1);
    }
    set("group.blocked", "[]");
    conn.execute_batch("INSERT INTO core_outbox(action_key,event_id,action_kind,payload_json,state,available_at)
        VALUES ('a','ev','group.blocked','[]','pending','now')").unwrap();
    assert!(matches!(audit_database(&path), Err(AuditError::MalformedRow {table, ..}) if table == "core_outbox"));
}
