//! SQLite persistence layer for `canicode-server` (P4A).
//!
//! - Bundled `rusqlite` 0.39 with single-owner lock (`server-owner.sqlite`)
//! - Serialized OS writer thread off Tokio executors + `T3CODE_SQLITE_READERS` (`0..=16`) reader pool
//! - Canonical `schema_142.sql` fresh installs + `138`–`142` convergence + `069` known-no-FTS repair
//! - Exact schema-fingerprint enforcement against SI 1's frozen 7-table Option B bridge schema

pub mod bootstrap;
pub mod classifier;
mod defaults_data;
pub mod migrations;
pub mod pool;

pub use bootstrap::{
    BRIDGE_SERVER_VERSION, ServerRuntimeBootstrap, atomic_write_private, compile_keybindings_json,
    ensure_private_dir, find_executable_in_env, initialize_server_filesystem,
    omp_stop_extension_filename,
};
pub(crate) use defaults_data::DEFAULT_SERVER_SETTINGS_JSON;

pub use classifier::{
    AcceptedHistory, CANONICAL_MANIFEST, ClassificationResult, FORBIDDEN_OPTION_B_INDEX,
    LATEST_MIGRATION_ID, MIGRATION_REJECT_EXIT_CODE, MIGRATION_SCHEMA_SQL,
    MIN_RUST_UPGRADE_MIGRATION_ID, MigrationRejection, MigrationRow, MigrationSchemaRow,
    OPTION_B_P5_TABLES, RejectionKind, SI1_FROZEN_SCHEMA_FINGERPRINT,
    SI1_OPTION_B_SEVEN_TABLE_FINGERPRINT, SchemaHistory,
    canonical_schema_object_names, classify_for_rust_startup, classify_migration_history,
    migration_schema_fingerprint, migration_schema_problem, verify_si1_option_b_parity,
};
pub use migrations::{
    ATTACHMENT_ONLY_BOOTSTRAP_PROMPT, BOOTSTRAP_PREFIX_WHITESPACE, MigrationError, SCHEMA_142_SQL,
    check_database_history_readonly, converge_database, excluded_thread_sql,
    folded_readable_text_sql, indexed_message_condition_sql, non_placeholder_message_condition_sql,
    probe_sqlite_capabilities, read_recorded_migrations, read_schema_snapshot, readonly_sqlite_uri,
};
pub use pool::{
    DEFAULT_SQLITE_READERS, EXIT_CODE_STATE_DIR_OWNED, MAX_SQLITE_READERS, SQLITE_READERS_ENV,
    ServerOwnershipLock, Storage, StorageConfig, StorageError, WAL_SIZE_LIMIT_BYTES,
    parse_reader_count, reader_count_from_env,
};

// Keep the bridge migration ledger at v142. Install server extensions only on
// the owner connection, after base convergence and before starting any workers.
fn initialize_schema(conn: &mut rusqlite::Connection) -> Result<Vec<(i64, String)>, StorageError> {
    let applied = converge_database(conn)?;
    crate::execution_runs::schema::bootstrap(conn)?;
    Ok(applied)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::{Connection, params};
    use tempfile::TempDir;

    /// Builds a realistic pre-convergence database at `target_id` (`138..=141`, or pre-138)
    /// by rolling back only the tail objects from canonical `schema_142.sql`, ensuring exact
    /// structural equivalence with a real historical database at that migration ID.
    fn seed_historical_db(
        conn: &mut Connection,
        latest_id: i64,
        operator_138: bool,
        gap_missing: &[i64],
        drop_fts_069: bool,
    ) {
        conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
        conn.execute_batch(SCHEMA_142_SQL).unwrap();

        // Remove migration 142 objects.
        conn.execute_batch(
            "DROP INDEX IF EXISTS idx_canicode_evidence_pending;
             DROP INDEX IF EXISTS idx_canicode_evidence_child;
             DROP INDEX IF EXISTS idx_canicode_evidence_run;
             DROP TABLE IF EXISTS canicode_execution_evidence;
             DROP INDEX IF EXISTS idx_canicode_invocation_project;
             DROP INDEX IF EXISTS idx_canicode_invocation_parent;
             DROP TABLE IF EXISTS canicode_invocations;
             DROP TABLE IF EXISTS execution_run_revisions;
             DROP TRIGGER IF EXISTS execution_run_inputs_insert_once;
             DROP TRIGGER IF EXISTS execution_run_inputs_immutable;
             DROP TABLE IF EXISTS execution_run_inputs;
             DROP INDEX IF EXISTS idx_execution_runs_prepared_plan;",
        )
        .unwrap();

        if latest_id < 141 {
            conn.execute_batch(
                "DROP TABLE IF EXISTS android_share_revoked_approvals;
                 DROP INDEX IF EXISTS idx_android_share_exclusive;
                 DROP INDEX IF EXISTS idx_android_share_fifo;
                 DROP TABLE IF EXISTS android_share_wait_queue;",
            )
            .unwrap();
        }
        if latest_id < 140 || gap_missing.contains(&140) {
            conn.execute_batch(
                "DROP INDEX IF EXISTS idx_execution_run_events_replay;
                 DROP TABLE IF EXISTS execution_run_events;
                 DROP TABLE IF EXISTS execution_run_nodes;
                 DROP INDEX IF EXISTS idx_execution_runs_list;
                 DROP TABLE IF EXISTS execution_runs;",
            )
            .unwrap();
        }
        if latest_id < 139 || gap_missing.contains(&139) {
            conn.execute_batch(
                "DROP INDEX IF EXISTS idx_prepared_execution_plans_list;
                 DROP TABLE IF EXISTS prepared_execution_plans;
                 DROP TABLE IF EXISTS execution_plan_role_defaults;",
            )
            .unwrap();
        }

        if operator_138 {
            // OperatorRequestAndShellIndex branch has operator indexes, NOT composer_drafts.
            conn.execute_batch(
                "DROP INDEX IF EXISTS idx_composer_drafts_deleted_at;
                 DROP INDEX IF EXISTS idx_composer_drafts_env_thread;
                 DROP TABLE IF EXISTS composer_drafts;",
            )
            .unwrap();
        } else {
            // ComposerDrafts branch (or pre-138) has original 098 shell index, NOT operator_request_idx.
            conn.execute_batch(
                "DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_operator_request_idx;
                 DROP INDEX IF EXISTS orchestration_v2_projection_threads_active_shell_idx;
                 CREATE INDEX orchestration_v2_projection_threads_active_shell_idx
                 ON orchestration_v2_projection_threads(
                   updated_at,
                   thread_id,
                   project_id,
                   CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
                   CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
                   CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
                   CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
                   CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
                   CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END,
                   CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END,
                   CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinOrderKey') END,
                   CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END,
                   CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END
                 )
                 WHERE deleted_at IS NULL AND archived_at IS NULL;",
            )
            .unwrap();
            if latest_id < 138 {
                conn.execute_batch(
                    "DROP INDEX IF EXISTS idx_composer_drafts_deleted_at;
                     DROP INDEX IF EXISTS idx_composer_drafts_env_thread;
                     DROP TABLE IF EXISTS composer_drafts;",
                )
                .unwrap();
            }
        }

        if drop_fts_069 {
            conn.execute_batch(
                "DROP TRIGGER IF EXISTS orchestration_v2_message_search_insert;
                 DROP TRIGGER IF EXISTS orchestration_v2_message_search_update;
                 DROP TRIGGER IF EXISTS orchestration_v2_message_search_delete;
                 DROP TRIGGER IF EXISTS orchestration_v2_message_search_thread_exclude;
                 DROP TRIGGER IF EXISTS orchestration_v2_message_search_thread_include;
                 DROP TABLE IF EXISTS orchestration_v2_message_search;",
            )
            .unwrap();
        }

        conn.execute_batch("DELETE FROM effect_sql_migrations;")
            .unwrap();
        for &(id, name) in CANONICAL_MANIFEST.iter().filter(|&&(id, _)| id <= latest_id) {
            if gap_missing.contains(&id) {
                continue;
            }
            let effective_name = if id == 138 && operator_138 {
                "OperatorRequestAndShellIndex"
            } else {
                name
            };
            conn.execute(
                "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?1, ?2)",
                params![id, effective_name],
            )
            .unwrap();
        }
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
    }

    #[test]
    fn execution_runs_upgrade_reopens_and_rejects_partial_extension_before_writes() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("statev2.sqlite");
        let mut conn = Connection::open(&path).unwrap();
        seed_historical_db(&mut conn, 141, false, &[140], false);
        drop(conn);

        let open = || Storage::open(StorageConfig::file(&path).with_reader_count(0));
        drop(open().unwrap());
        let version = |conn: &Connection| {
            conn.query_row("PRAGMA schema_version", [], |row| row.get::<_, i64>(0))
                .unwrap()
        };
        let conn = Connection::open(&path).unwrap();
        let upgraded = version(&conn);
        let mut schema = read_schema_snapshot(&conn).unwrap();
        assert!(schema.iter().any(|r| r.name == "run_ext_phase_states"));
        crate::execution_runs::schema::verify_and_project_v142(&mut schema).unwrap();
        assert_eq!(migration_schema_fingerprint(&schema), SI1_FROZEN_SCHEMA_FINGERPRINT);
        drop(conn);
        drop(open().unwrap());

        let conn = Connection::open(&path).unwrap();
        assert_eq!(version(&conn), upgraded);
        conn.execute("DROP INDEX idx_run_ext_receipts_run", []).unwrap();
        drop(conn);
        let before = std::fs::read(&path).unwrap();
        assert_eq!(open().err().unwrap().exit_code(), Some(78));
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    #[test]
    fn sqlite_capabilities_probe_passes_without_enable_json1() {
        probe_sqlite_capabilities().expect("bundled rusqlite 0.39 must pass capability probe");
    }

    #[test]
    fn fresh_schema_142_matches_frozen_si1_fingerprint_and_ledger() {
        let mut conn = Connection::open_in_memory().unwrap();
        let applied = converge_database(&mut conn).expect("fresh schema_142 install");
        assert_eq!(applied.len(), 142);

        let schema = read_schema_snapshot(&conn).unwrap();
        assert_eq!(schema.len(), 298);
        assert_eq!(
            migration_schema_fingerprint(&schema),
            SI1_FROZEN_SCHEMA_FINGERPRINT
        );
        verify_si1_option_b_parity(&schema).expect("SI 1 parity");
        assert!(
            !schema
                .iter()
                .any(|row| row.name == FORBIDDEN_OPTION_B_INDEX)
        );
        for table in OPTION_B_P5_TABLES {
            assert!(
                schema.iter().any(|row| row.name == table),
                "missing {table}"
            );
        }

        // Re-running on an already-142 DB is a read-only no-op.
        conn.execute_batch("PRAGMA query_only = ON;").unwrap();
        let again = converge_database(&mut conn).expect("recheck at 142 under query_only");
        assert!(again.is_empty());
    }

    #[test]
    fn converges_all_138_to_141_branches_preserving_prefix() {
        for operator_138 in [false, true] {
            for start_id in 138..=141 {
                let mut conn = Connection::open_in_memory().unwrap();
                seed_historical_db(&mut conn, start_id, operator_138, &[], false);

                let before_prefix = read_recorded_migrations(&conn, &read_schema_snapshot(&conn).unwrap()).unwrap();
                let applied = converge_database(&mut conn).unwrap_or_else(|e| {
                    panic!("failed upgrade from {start_id} (operator={operator_138}): {e}")
                });
                let expected_ids: Vec<i64> = ((start_id + 1)..=142).collect();
                let actual_ids: Vec<i64> = applied.iter().map(|(id, _)| *id).collect();
                assert_eq!(actual_ids, expected_ids);

                let after_schema = read_schema_snapshot(&conn).unwrap();
                assert_eq!(
                    migration_schema_fingerprint(&after_schema),
                    SI1_FROZEN_SCHEMA_FINGERPRINT
                );
                let after_ledger = read_recorded_migrations(&conn, &after_schema).unwrap();
                assert_eq!(&after_ledger[..before_prefix.len()], before_prefix.as_slice());
                assert_eq!(
                    after_ledger[137].name,
                    if operator_138 {
                        "OperatorRequestAndShellIndex"
                    } else {
                        "ComposerDrafts"
                    }
                );
            }
        }
    }

    #[test]
    fn converges_both_141_gapped_tails_without_ledger_backfill() {
        for (label, gaps) in [("138->141", &[139i64, 140i64][..]), ("139->141", &[140i64][..])] {
            let mut conn = Connection::open_in_memory().unwrap();
            seed_historical_db(&mut conn, 141, false, gaps, false);
            conn.execute(
                "INSERT INTO android_share_revoked_approvals VALUES ('dev-1', 'app-1', 999999)",
                [],
            )
            .unwrap();

            let before_ledger =
                read_recorded_migrations(&conn, &read_schema_snapshot(&conn).unwrap()).unwrap();
            let applied = converge_database(&mut conn)
                .unwrap_or_else(|e| panic!("failed {label} gapped upgrade: {e}"));
            assert_eq!(applied, vec![(142, "CanicodeCompatibility".to_string())]);

            let after_schema = read_schema_snapshot(&conn).unwrap();
            assert_eq!(
                migration_schema_fingerprint(&after_schema),
                SI1_FROZEN_SCHEMA_FINGERPRINT
            );
            let after_ledger = read_recorded_migrations(&conn, &after_schema).unwrap();
            assert_eq!(after_ledger.len(), before_ledger.len() + 1);
            assert_eq!(&after_ledger[..before_ledger.len()], before_ledger.as_slice());

            let kept: String = conn
                .query_row(
                    "SELECT approval_id FROM android_share_revoked_approvals",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(kept, "app-1");
        }
    }

    #[test]
    fn rebuilds_069_known_no_fts_variant_with_exact_rowids_and_live_triggers() {
        let mut conn = Connection::open_in_memory().unwrap();
        seed_historical_db(&mut conn, 141, false, &[], true);

        conn.execute_batch(
            "INSERT INTO orchestration_v2_projection_messages
               (rowid, message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text)
             VALUES
               (5, 'a', 't', 'user', 0, 'now', 'now', '{\"text\":\"encoded\"}', 'readable needle'),
               (7, 'b', 't', 'assistant', 1, 'now', 'now', '{\"text\":\"needle\"}', NULL),
               (9, 'c', 't', 'assistant', 0, 'now', 'now', '{\"text\":\"needle\"}', NULL);",
        )
        .unwrap();

        converge_database(&mut conn).expect("069 no-FTS convergence must succeed");
        let schema = read_schema_snapshot(&conn).unwrap();
        assert_eq!(
            migration_schema_fingerprint(&schema),
            SI1_FROZEN_SCHEMA_FINGERPRINT
        );

        let query_rowids = |c: &Connection| -> Vec<i64> {
            let mut stmt = c
                .prepare("SELECT rowid FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH 'needle' ORDER BY rowid")
                .unwrap();
            stmt.query_map([], |r| r.get(0))
                .unwrap()
                .map(|r| r.unwrap())
                .collect()
        };

        assert_eq!(query_rowids(&conn), vec![5, 9]);
        conn.execute(
            "UPDATE orchestration_v2_projection_messages SET streaming = 0 WHERE message_id = 'b'",
            [],
        )
        .unwrap();
        conn.execute(
            "DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'c'",
            [],
        )
        .unwrap();
        assert_eq!(query_rowids(&conn), vec![5, 7]);
    }

    #[test]
    fn rejects_pre_138_unknown_and_drifted_histories_with_exit_78_and_zero_mutation() {
        // 1. Pre-138 history (137) -> exit 78, zero writes.
        {
            let mut conn = Connection::open_in_memory().unwrap();
            seed_historical_db(&mut conn, 137, false, &[], false);
            let before_changes = conn.total_changes();
            let before_ver: i64 = conn
                .query_row("PRAGMA schema_version", [], |r| r.get(0))
                .unwrap();
            let err = converge_database(&mut conn).unwrap_err();
            assert_eq!(err.exit_code(), Some(78));
            assert_eq!(conn.total_changes(), before_changes);
            let after_ver: i64 = conn
                .query_row("PRAGMA schema_version", [], |r| r.get(0))
                .unwrap();
            assert_eq!(after_ver, before_ver);
        }

        // 2. Hole at 139 with 140 recorded -> exit 78, zero writes.
        {
            let mut conn = Connection::open_in_memory().unwrap();
            seed_historical_db(&mut conn, 141, false, &[], false);
            conn.execute("DELETE FROM effect_sql_migrations WHERE migration_id = 139", [])
                .unwrap();
            let before_changes = conn.total_changes();
            let err = converge_database(&mut conn).unwrap_err();
            assert_eq!(err.exit_code(), Some(78));
            assert_eq!(conn.total_changes(), before_changes);
        }

        // 3. Future migration 143 -> exit 78, zero writes.
        {
            let mut conn = Connection::open_in_memory().unwrap();
            converge_database(&mut conn).unwrap();
            conn.execute(
                "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (143, 'Future')",
                [],
            )
            .unwrap();
            let before_changes = conn.total_changes();
            let err = converge_database(&mut conn).unwrap_err();
            assert_eq!(err.exit_code(), Some(78));
            assert_eq!(conn.total_changes(), before_changes);
        }

        // 4. Schema drift in 142 constraint -> exit 78, zero writes.
        {
            let mut conn = Connection::open_in_memory().unwrap();
            converge_database(&mut conn).unwrap();
            conn.execute_batch(
                "DROP TABLE execution_run_revisions;
                 CREATE TABLE execution_run_revisions (run_id TEXT NOT NULL, revision INTEGER NOT NULL, delta_json TEXT NOT NULL, PRIMARY KEY(run_id, revision));",
            )
            .unwrap();
            let before_changes = conn.total_changes();
            let err = converge_database(&mut conn).unwrap_err();
            assert_eq!(err.exit_code(), Some(78));
            assert_eq!(conn.total_changes(), before_changes);
        }

        // 5. Corrupt / non-SQLite file -> exit 78, file bytes untouched.
        {
            let dir = TempDir::new().unwrap();
            let db_path = dir.path().join("statev2.sqlite");
            let garbage = b"not a valid sqlite database file at all";
            std::fs::write(&db_path, garbage).unwrap();
            let err = Storage::open(StorageConfig::file(&db_path)).err().unwrap();
            assert_eq!(err.exit_code(), Some(78));
            assert_eq!(std::fs::read(&db_path).unwrap(), garbage);
            assert!(!dir.path().join("statev2.sqlite-wal").exists());
            assert!(!dir.path().join("statev2.sqlite-shm").exists());
        }
    }

    #[tokio::test]
    async fn serialized_writer_off_tokio_reader_pool_ryw_and_owner_lock() {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("statev2.sqlite");
        let storage = Storage::open(StorageConfig::file(&db_path).with_reader_count(4)).unwrap();
        assert_eq!(storage.reader_count(), 4);

        // Second owner attempt against same state_dir fails with exit 78.
        let second = Storage::open(StorageConfig::file(&db_path));
        assert_eq!(second.err().unwrap().exit_code(), Some(78));
        assert!(ServerOwnershipLock::is_held(dir.path()));

        // Verify writer runs outside Tokio executor threads.
        let tokio_tid = std::thread::current().id();
        let writer_tid = storage
            .write(|_conn| Ok::<_, StorageError>(std::thread::current().id()))
            .await
            .unwrap();
        assert_ne!(tokio_tid, writer_tid);
        assert_eq!(writer_tid, storage.writer_thread_id());

        // Verify WAL & pragmas on writer.
        let (journal_mode, fk, busy, sync_mode, auto_vac): (String, i64, i64, i64, i64) = storage
            .write(|conn| {
                let jm: String = conn.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
                let fk: i64 = conn.query_row("PRAGMA foreign_keys", [], |r| r.get(0))?;
                let bt: i64 = conn.query_row("PRAGMA busy_timeout", [], |r| r.get(0))?;
                let sm: i64 = conn.query_row("PRAGMA synchronous", [], |r| r.get(0))?;
                let av: i64 = conn.query_row("PRAGMA auto_vacuum", [], |r| r.get(0))?;
                Ok::<_, StorageError>((jm, fk, bt, sm, av))
            })
            .await
            .unwrap();
        assert_eq!(journal_mode.to_lowercase(), "wal");
        assert_eq!(fk, 1);
        assert_eq!(busy, 5000);
        assert_eq!(sync_mode, 1); // NORMAL
        assert_eq!(auto_vac, 2); // INCREMENTAL (fresh DB)

        // Read-your-own-writes stress across 4 WAL reader threads.
        for i in 0..32i64 {
            let dev = format!("dev-{i}");
            let app = format!("app-{i}");
            storage
                .write_tx({
                    let dev = dev.clone();
                    let app = app.clone();
                    move |tx| {
                        tx.execute(
                            "INSERT INTO android_share_revoked_approvals (device_id, approval_id, expires_at) VALUES (?1, ?2, ?3)",
                            params![dev, app, i + 1000],
                        )?;
                        Ok::<_, StorageError>(())
                    }
                })
                .await
                .unwrap();

            // Immediately query across all reader workers.
            for _ in 0..4 {
                let dev_q = dev.clone();
                let got: i64 = storage
                    .read(move |conn| {
                        let v: i64 = conn.query_row(
                            "SELECT expires_at FROM android_share_revoked_approvals WHERE device_id = ?1",
                            params![dev_q],
                            |r| r.get(0),
                        )?;
                        Ok::<_, StorageError>(v)
                    })
                    .await
                    .unwrap();
                assert_eq!(got, i + 1000);
            }
        }

        // Online backup enforces journal_mode=DELETE and zero sidecars.
        let backup_path = dir.path().join("backup.sqlite");
        storage.online_backup(backup_path.clone()).await.unwrap();
        assert!(backup_path.exists());
        assert!(!dir.path().join("backup.sqlite-wal").exists());
        assert!(!dir.path().join("backup.sqlite-shm").exists());

        // Dropping the last Storage handle closes readers before writer so SQLite removes -wal/-shm.
        drop(storage);
        assert!(!dir.path().join("statev2.sqlite-wal").exists());
        assert!(!dir.path().join("statev2.sqlite-shm").exists());
    }

    #[test]
    fn parse_reader_count_clamps_0_to_16() {
        assert_eq!(parse_reader_count(None), DEFAULT_SQLITE_READERS);
        assert_eq!(parse_reader_count(Some("0")), 0);
        assert_eq!(parse_reader_count(Some("8")), 8);
        assert_eq!(parse_reader_count(Some("16")), 16);
        assert_eq!(parse_reader_count(Some("99")), 16);
        assert_eq!(parse_reader_count(Some("-1")), DEFAULT_SQLITE_READERS);
        assert_eq!(parse_reader_count(Some("abc")), DEFAULT_SQLITE_READERS);
    }
}
