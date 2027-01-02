//! Canonical `schema_142.sql` fresh installation, `138`–`142` convergence,
//! `069` known-no-FTS rebuild, and SQLite capability probing.

use std::path::Path;

use rusqlite::{Connection, OpenFlags, params};
use thiserror::Error;

use crate::storage::classifier::{
    AcceptedHistory, CANONICAL_MANIFEST, ClassificationResult, LATEST_MIGRATION_ID,
    MIGRATION_REJECT_EXIT_CODE, MIGRATION_SCHEMA_SQL, MigrationRejection, MigrationRow,
    MigrationSchemaRow, RejectionKind, SchemaHistory, classify_for_rust_startup,
    migration_schema_problem, verify_si1_option_b_parity,
};

/// Embedded canonical v142 schema DDL frozen against SI 1.
pub const SCHEMA_142_SQL: &str = include_str!("schema_142.sql");

/// Exact whitespace list matched by `isAttachmentOnlyBootstrapPrompt`'s `\s`.
pub const BOOTSTRAP_PREFIX_WHITESPACE: &str = "\t\n\x0b\x0c\r \u{00a0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

/// Exact placeholder prompt excluded from message search indexing.
pub const ATTACHMENT_ONLY_BOOTSTRAP_PROMPT: &str = "[User attached one or more files without additional text. Respond using the conversation context and the attached files.]";

#[derive(Debug, Error)]
pub enum MigrationError {
    #[error("{}: {} (exit code {})", .0.kind.as_str(), .0.message, .0.exit_code)]
    Rejected(MigrationRejection),
    #[error("SQLite capability check failed: {0}")]
    UnsupportedSqlite(String),
    #[error("SQLite error during {operation}: {source}")]
    Sqlite {
        operation: &'static str,
        #[source]
        source: rusqlite::Error,
    },
    #[error("I/O error during {operation}: {source}")]
    Io {
        operation: &'static str,
        #[source]
        source: std::io::Error,
    },
}

impl MigrationError {
    pub fn exit_code(&self) -> Option<i32> {
        match self {
            Self::Rejected(rej) => Some(rej.exit_code),
            _ => None,
        }
    }
}

/// Excluded thread SQL predicate matching `apps/server/src/orchestration-v2/messageSearchIndex.ts`.
pub fn excluded_thread_sql(alias: &str) -> String {
    format!(
        "\n  {alias}.deleted_at IS NOT NULL\n  OR {alias}.archived_at IS NOT NULL\n  OR (\n    json_valid({alias}.payload_json) IS 1\n    AND (\n      json_extract({alias}.payload_json, '$.lineage.relationshipToParent') IS 'subagent'\n      OR json_extract({alias}.payload_json, '$.lineage.sideChat') IS 1\n      OR json_extract({alias}.payload_json, '$.lineage.workflowStep') IS 1\n      OR json_type({alias}.payload_json, '$.delegatedFrom') IS 'object'\n      OR json_extract({alias}.payload_json, '$.handoff.state') IS 'departed'\n    )\n  )\n"
    )
}

/// Non-placeholder message SQL predicate matching `messageSearchIndex.ts`.
pub fn non_placeholder_message_condition_sql(row: &str) -> String {
    let escaped_prompt = ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.replace('\'', "''");
    format!(
        "\n  CASE\n    WHEN NOT json_valid({row}.payload_json) THEN NULL\n    WHEN substr(json_extract({row}.payload_json, '$.text'), 1, 11) = 'Ultrathink:' COLLATE NOCASE\n      THEN ltrim(substr(json_extract({row}.payload_json, '$.text'), 12), '{BOOTSTRAP_PREFIX_WHITESPACE}')\n    ELSE json_extract({row}.payload_json, '$.text')\n  END COLLATE BINARY <> '{escaped_prompt}'\n"
    )
}

/// Indexed message SQL predicate shared by FTS5 triggers, 069 rebuild, and `audit-db`.
pub fn indexed_message_condition_sql(row: &str) -> String {
    let excluded = excluded_thread_sql("excluded_threads");
    let non_placeholder = non_placeholder_message_condition_sql(row);
    format!(
        "\n  \n  {row}.streaming = 0\n  AND json_valid({row}.payload_json)\n  AND (\n    {row}.role = 'assistant'\n    OR (\n      {row}.role = 'user'\n      AND COALESCE(json_extract({row}.payload_json, '$.createdBy'), 'user') = 'user'\n    )\n  )\n  AND NOT EXISTS (\n    SELECT 1 FROM orchestration_v2_projection_threads AS excluded_threads\n    WHERE excluded_threads.thread_id = {row}.thread_id\n      AND ({excluded})\n  )\n\n  AND {non_placeholder}\n"
    )
}

/// Folded readable text SQL expression shared by FTS5 triggers, 069 rebuild, and `audit-db`.
pub fn folded_readable_text_sql(row: &str) -> String {
    format!(
        "replace(replace(COALESCE({row}.search_text, json_extract({row}.payload_json, '$.text')), '\u{2019}', ''''), '\u{2018}', '''')"
    )
}

/// Verifies bundled SQLite capabilities on a private `:memory:` scratch connection:
/// - `json_each`, `json_extract`, `json_object`, `json_valid`, `json_type` (never `ENABLE_JSON1`)
/// - FTS5 virtual table with `content='', contentless_delete=1, tokenize='trigram remove_diacritics 1'`
/// - `fts5vocab` in `instance` mode
pub fn probe_sqlite_capabilities() -> Result<(), MigrationError> {
    let conn = Connection::open_in_memory().map_err(|source| MigrationError::Sqlite {
        operation: "open capability scratch",
        source,
    })?;

    // Verify JSON functions functionally — never depend on obsolete ENABLE_JSON1 compile option.
    let json_ok: i64 = conn
        .query_row(
            "SELECT json_extract(json_object('a', (SELECT count(*) FROM json_each('[1,2,3]'))), '$.a')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| MigrationError::UnsupportedSqlite(format!("JSON functions unavailable: {e}")))?;
    if json_ok != 3 {
        return Err(MigrationError::UnsupportedSqlite(format!(
            "unexpected json probe result: {json_ok}"
        )));
    }

    // Verify FTS5 contentless_delete=1 + trigram remove_diacritics 1 + integrity-check + fts5vocab.
    conn.execute_batch(
        "CREATE VIRTUAL TABLE _cap_fts USING fts5(
            text,
            content = '',
            contentless_delete = 1,
            tokenize = 'trigram remove_diacritics 1'
        );
        INSERT INTO _cap_fts (rowid, text) VALUES (42, 'résumé needle');
        INSERT INTO _cap_fts (_cap_fts) VALUES ('integrity-check');
        CREATE VIRTUAL TABLE _cap_vocab USING fts5vocab(_cap_fts, instance);",
    )
    .map_err(|e| {
        MigrationError::UnsupportedSqlite(format!(
            "FTS5 contentless_delete/trigram/vocab unavailable: {e}"
        ))
    })?;

    let vocab_count: i64 = conn
        .query_row("SELECT count(*) FROM _cap_vocab WHERE doc = 42", [], |r| {
            r.get(0)
        })
        .map_err(|e| {
            MigrationError::UnsupportedSqlite(format!("FTS5 vocab query failed: {e}"))
        })?;
    if vocab_count == 0 {
        return Err(MigrationError::UnsupportedSqlite(
            "FTS5 trigram vocab returned zero postings for test document".to_string(),
        ));
    }

    conn.execute("DELETE FROM _cap_fts WHERE rowid = 42", [])
        .map_err(|e| {
            MigrationError::UnsupportedSqlite(format!("FTS5 contentless_delete failed: {e}"))
        })?;

    Ok(())
}

/// Reads the sorted `sqlite_schema` snapshot matching `migrationSchemaSql`.
pub fn read_schema_snapshot(conn: &Connection) -> Result<Vec<MigrationSchemaRow>, MigrationError> {
    let mut stmt = conn
        .prepare(MIGRATION_SCHEMA_SQL)
        .map_err(|source| MigrationError::Sqlite {
            operation: "prepare schema snapshot",
            source,
        })?;
    let rows = stmt
        .query_map([], |row| {
            Ok(MigrationSchemaRow {
                name: row.get(0)?,
                sql: row.get(1)?,
                table_name: row.get(2)?,
            })
        })
        .map_err(|source| MigrationError::Sqlite {
            operation: "query schema snapshot",
            source,
        })?;
    let mut result = Vec::new();
    for row in rows {
        result.push(row.map_err(|source| MigrationError::Sqlite {
            operation: "read schema snapshot row",
            source,
        })?);
    }
    Ok(result)
}

/// Reads recorded migrations from `effect_sql_migrations` if present.
pub fn read_recorded_migrations(
    conn: &Connection,
    schema: &[MigrationSchemaRow],
) -> Result<Vec<MigrationRow>, MigrationError> {
    if !schema.iter().any(|r| r.name == "effect_sql_migrations") {
        return Ok(Vec::new());
    }
    let mut stmt = conn
        .prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id")
        .map_err(|source| MigrationError::Sqlite {
            operation: "prepare ledger read",
            source,
        })?;
    let rows = stmt
        .query_map([], |row| {
            Ok(MigrationRow {
                id: row.get(0)?,
                name: row.get(1)?,
            })
        })
        .map_err(|source| MigrationError::Sqlite {
            operation: "query ledger",
            source,
        })?;
    let mut result = Vec::new();
    for row in rows {
        result.push(row.map_err(|source| MigrationError::Sqlite {
            operation: "read ledger row",
            source,
        })?);
    }
    Ok(result)
}

/// Builds a strictly read-only SQLite URI for `path`, matching `servicePreflight.ts`:
/// - Fails with exit 78 if a non-empty `-wal` exists without a `-shm` index (so SQLite never creates `-shm`).
/// - Uses `immutable=1` when neither `-shm` nor `-journal` exists (zero sidecars created).
pub fn readonly_sqlite_uri(path: &Path) -> Result<String, MigrationError> {
    let path_str = path.to_str().ok_or_else(|| {
        MigrationError::Rejected(MigrationRejection::new(
            RejectionKind::RejectedUnknown,
            "Database path is not valid UTF-8.",
        ))
    })?;
    let wal_path = format!("{path_str}-wal");
    let shm_path = format!("{path_str}-shm");
    let journal_path = format!("{path_str}-journal");

    let wal_size = std::fs::metadata(&wal_path).ok().map(|m| m.len());
    let has_shm = std::fs::metadata(&shm_path).is_ok();
    let has_journal = std::fs::metadata(&journal_path).is_ok();

    if wal_size.is_some_and(|len| len > 0) && !has_shm {
        return Err(MigrationError::Rejected(MigrationRejection::new(
            RejectionKind::RejectedUnknown,
            "Cannot verify the database without rebuilding its missing WAL index.",
        )));
    }

    let mut encoded = String::with_capacity(path_str.len() + 32);
    encoded.push_str("file:");
    for b in path_str.bytes() {
        match b {
            b'?' => encoded.push_str("%3F"),
            b'#' => encoded.push_str("%23"),
            b'%' => encoded.push_str("%25"),
            _ => encoded.push(b as char),
        }
    }
    encoded.push_str("?mode=ro");
    if !has_shm && !has_journal {
        encoded.push_str("&immutable=1");
    }
    Ok(encoded)
}

/// Strictly read-only preflight check before any writable database handle is opened.
/// Mirrors `apps/server/src/cloud/servicePreflight.ts::checkDatabaseHistory`.
pub fn check_database_history_readonly(path: &Path) -> Result<AcceptedHistory, MigrationError> {
    if !path.exists() {
        return match classify_for_rust_startup(&[], &[]) {
            ClassificationResult::Accepted(accepted) => Ok(accepted),
            ClassificationResult::Rejected(rej) => Err(MigrationError::Rejected(rej)),
        };
    }

    let uri = readonly_sqlite_uri(path)?;
    let conn = Connection::open_with_flags(
        &uri,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| {
        MigrationError::Rejected(MigrationRejection::new(
            RejectionKind::RejectedUnknown,
            "Could not read the database to confirm its migration history.",
        ))
    })?;

    let (recorded, schema) = startup_history(&conn)?;

    match classify_for_rust_startup(&recorded, &schema) {
        ClassificationResult::Accepted(accepted) => Ok(accepted),
        ClassificationResult::Rejected(rej) => Err(MigrationError::Rejected(rej)),
    }
}

fn read_bridge_schema(conn: &Connection) -> Result<Vec<MigrationSchemaRow>, MigrationError> {
    let mut schema = read_schema_snapshot(conn)?;
    crate::execution_runs::schema::verify_and_project_v142(&mut schema)
        .map_err(MigrationError::Rejected)?;
    Ok(schema)
}

fn startup_history(
    conn: &Connection,
) -> Result<(Vec<MigrationRow>, Vec<MigrationSchemaRow>), MigrationError> {
    let unreadable = |err| match err {
        MigrationError::Rejected(_) => err,
        _ => MigrationError::Rejected(MigrationRejection::new(
            RejectionKind::RejectedUnknown,
            "Could not read the database to confirm its migration history.",
        )),
    };
    let schema = read_bridge_schema(conn).map_err(unreadable)?;
    let recorded = read_recorded_migrations(conn, &schema).map_err(unreadable)?;
    Ok((recorded, schema))
}

/// Runs fresh-install (`schema_142.sql`) or recognized `138`–`142` convergence on `conn`,
/// returning the list of `(migration_id, name)` entries applied.
///
/// Guarantees:
/// - Unknown, corrupt, drifted, or pre-138 histories return `MigrationError::Rejected` (exit 78)
///   with **zero writes** (`total_changes() == 0`, `PRAGMA schema_version` unchanged).
/// - Post-convergence schema is asserted byte-equivalent to SI 1's frozen fingerprint.
pub fn converge_database(conn: &mut Connection) -> Result<Vec<(i64, String)>, MigrationError> {
    probe_sqlite_capabilities()?;

    let (recorded, schema) = startup_history(conn)?;

    let accepted = match classify_for_rust_startup(&recorded, &schema) {
        ClassificationResult::Accepted(ok) => ok,
        ClassificationResult::Rejected(rej) => return Err(MigrationError::Rejected(rej)),
    };

    if accepted.latest_id == 0 {
        install_fresh_schema_142(conn)?;
        let after = read_schema_snapshot(conn)?;
        verify_si1_option_b_parity(&after).map_err(MigrationError::Rejected)?;
        return Ok(CANONICAL_MANIFEST
            .iter()
            .map(|&(id, name)| (id, name.to_string()))
            .collect());
    }

    if accepted.latest_id == LATEST_MIGRATION_ID {
        // Already at 142: verify SI 1 parity without taking a write lock.
        verify_si1_option_b_parity(&schema).map_err(MigrationError::Rejected)?;
        return Ok(Vec::new());
    }

    // Recognized 138..=141 upgrade path: one transaction per migration matching Migrations.ts.
    let mut applied = Vec::new();
    for &(id, name) in CANONICAL_MANIFEST.iter().filter(|&&(id, _)| id > accepted.latest_id) {
        match id {
            139 => apply_migration_tx(conn, 139, name, apply_139_execution_plans)?,
            140 => apply_migration_tx(conn, 140, name, apply_140_execution_runs)?,
            141 => apply_migration_tx(conn, 141, name, apply_141_android_share)?,
            142 => apply_migration_tx(conn, 142, name, apply_142_canicode_compatibility)?,
            other => {
                return Err(MigrationError::Rejected(MigrationRejection::new(
                    RejectionKind::RejectedUnknown,
                    format!("Unsupported Rust migration step {other}_{name}."),
                )));
            }
        }
        applied.push((id, name.to_string()));
    }

    let final_schema = read_bridge_schema(conn)?;
    verify_si1_option_b_parity(&final_schema).map_err(MigrationError::Rejected)?;
    Ok(applied)
}

fn install_fresh_schema_142(conn: &mut Connection) -> Result<(), MigrationError> {
    let tx = conn
        .transaction()
        .map_err(|source| MigrationError::Sqlite {
            operation: "begin fresh schema_142 install",
            source,
        })?;
    tx.execute_batch(SCHEMA_142_SQL)
        .map_err(|source| MigrationError::Sqlite {
            operation: "execute schema_142.sql",
            source,
        })?;
    tx.execute(
        "INSERT INTO orchestration_v2_projection_metadata (
             projection_name,
             schema_version,
             last_sequence,
             updated_at
         ) VALUES (
             'thread-projections',
             1,
             0,
             strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         )",
        [],
    )
    .map_err(|source| MigrationError::Sqlite {
        operation: "seed orchestration_v2_projection_metadata",
        source,
    })?;
    {
        let mut insert = tx
            .prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?1, ?2)")
            .map_err(|source| MigrationError::Sqlite {
                operation: "prepare ledger seed",
                source,
            })?;
        for &(id, name) in &CANONICAL_MANIFEST {
            insert
                .execute(params![id, name])
                .map_err(|source| MigrationError::Sqlite {
                    operation: "seed effect_sql_migrations",
                    source,
                })?;
        }
    }
    tx.commit().map_err(|source| MigrationError::Sqlite {
        operation: "commit fresh schema_142 install",
        source,
    })
}

fn apply_migration_tx<F>(
    conn: &mut Connection,
    id: i64,
    name: &str,
    body: F,
) -> Result<(), MigrationError>
where
    F: FnOnce(&rusqlite::Transaction<'_>) -> Result<(), MigrationError>,
{
    let tx = conn
        .transaction()
        .map_err(|source| MigrationError::Sqlite {
            operation: "begin migration transaction",
            source,
        })?;
    tx.execute(
        "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?1, ?2)",
        params![id, name],
    )
    .map_err(|source| MigrationError::Sqlite {
        operation: "record migration ledger row",
        source,
    })?;
    body(&tx)?;
    tx.commit().map_err(|source| MigrationError::Sqlite {
        operation: "commit migration transaction",
        source,
    })
}

fn apply_138_composer_drafts(tx: &rusqlite::Transaction<'_>) -> Result<(), MigrationError> {
    tx.execute_batch(
        "CREATE TABLE composer_drafts (
      draft_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('thread', 'new')),
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      origin_client_id TEXT NOT NULL,
      deleted_at_ms INTEGER,
      deleted_reason TEXT CHECK (deleted_reason IS NULL OR deleted_reason IN ('executed', 'deleted')),
      promoted_to_json TEXT CHECK (promoted_to_json IS NULL OR json_valid(promoted_to_json)),
      payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
      attachment_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attachment_ids_json))
    );
    CREATE INDEX idx_composer_drafts_env_thread
      ON composer_drafts (environment_id, thread_id)
      WHERE deleted_at_ms IS NULL;
    CREATE INDEX idx_composer_drafts_deleted_at
      ON composer_drafts (deleted_at_ms)
      WHERE deleted_at_ms IS NOT NULL;",
    )
    .map_err(|source| MigrationError::Sqlite {
        operation: "apply 138_ComposerDrafts",
        source,
    })
}

fn install_operator_indexes(tx: &rusqlite::Transaction<'_>) -> Result<(), MigrationError> {
    tx.execute_batch(
        "CREATE INDEX orchestration_v2_projection_turn_items_operator_request_idx
    ON orchestration_v2_projection_turn_items(status, thread_id, updated_at DESC, turn_item_id DESC)
    WHERE type = 'operator_request';
    DROP INDEX orchestration_v2_projection_threads_active_shell_idx;
    CREATE INDEX orchestration_v2_projection_threads_active_shell_idx
    ON orchestration_v2_projection_threads(
      updated_at,
      thread_id,
      project_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.environmentId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.threadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.title') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinOrderKey') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END,
      CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL;",
    )
    .map_err(|source| MigrationError::Sqlite {
        operation: "install operator indexes",
        source,
    })
}

fn apply_139_execution_plans(tx: &rusqlite::Transaction<'_>) -> Result<(), MigrationError> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS execution_plan_role_defaults (
      project_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      roles_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS prepared_execution_plans (
      project_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      format_version INTEGER NOT NULL,
      title TEXT NOT NULL,
      source TEXT NOT NULL,
      compiled_json TEXT NOT NULL,
      prepared_at TEXT NOT NULL,
      deleted_at TEXT,
      PRIMARY KEY (project_id, plan_id),
      UNIQUE (project_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS idx_prepared_execution_plans_list
    ON prepared_execution_plans (project_id, prepared_at DESC, plan_id DESC);",
    )
    .map_err(|source| MigrationError::Sqlite {
        operation: "apply 139_ExecutionPlans",
        source,
    })
}

fn apply_140_execution_runs(tx: &rusqlite::Transaction<'_>) -> Result<(), MigrationError> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS execution_runs (
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL UNIQUE,
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      prepared_plan_id TEXT NOT NULL,
      base_branch_ref TEXT NOT NULL,
      max_concurrency INTEGER NOT NULL,
      status TEXT NOT NULL,
      revision INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      PRIMARY KEY (project_id, run_id),
      UNIQUE (project_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS idx_execution_runs_list
    ON execution_runs (project_id, created_at DESC, run_id DESC);
    CREATE TABLE IF NOT EXISTS execution_run_nodes (
      run_id TEXT NOT NULL REFERENCES execution_runs (run_id) ON DELETE CASCADE,
      plan_thread_id TEXT NOT NULL,
      state_json TEXT NOT NULL,
      PRIMARY KEY (run_id, plan_thread_id)
    );
    CREATE TABLE IF NOT EXISTS execution_run_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES execution_runs (run_id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_execution_run_events_replay
    ON execution_run_events (run_id, seq);",
    )
    .map_err(|source| MigrationError::Sqlite {
        operation: "apply 140_ExecutionRuns",
        source,
    })
}

fn apply_141_android_share(tx: &rusqlite::Transaction<'_>) -> Result<(), MigrationError> {
    tx.execute_batch(
        "CREATE TABLE android_share_wait_queue (
      fifo_order INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT NOT NULL UNIQUE,
      device_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      project_root TEXT NOT NULL,
      reason TEXT,
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'claiming', 'claimed')),
      reservation_id TEXT UNIQUE,
      approval_id TEXT,
      session_expires_at INTEGER,
      claim_expires_at INTEGER,
      claimed_at INTEGER,
      UNIQUE (device_id, thread_id),
      CHECK (
        (status = 'waiting' AND reservation_id IS NULL AND approval_id IS NULL
          AND session_expires_at IS NULL AND claim_expires_at IS NULL AND claimed_at IS NULL)
        OR
        (status <> 'waiting' AND reservation_id IS NOT NULL AND approval_id IS NOT NULL
          AND session_expires_at IS NOT NULL AND (
            (status = 'claiming' AND claimed_at IS NULL AND claim_expires_at IS NOT NULL
              AND claim_expires_at > created_at AND claim_expires_at <= session_expires_at)
            OR
            (status = 'claimed' AND claimed_at IS NOT NULL AND claim_expires_at IS NULL
              AND claimed_at < session_expires_at)
          ))
      )
    );
    CREATE INDEX idx_android_share_fifo
      ON android_share_wait_queue (device_id, created_at, fifo_order);
    CREATE UNIQUE INDEX idx_android_share_exclusive
      ON android_share_wait_queue (device_id) WHERE status <> 'waiting';
    CREATE TABLE android_share_revoked_approvals (
      device_id TEXT NOT NULL,
      approval_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (device_id, approval_id)
    ) WITHOUT ROWID;",
    )
    .map_err(|source| MigrationError::Sqlite {
        operation: "apply 141_android_share_wait_queue",
        source,
    })
}

/// Installs the FTS5 message search table, its 5 canonical triggers, and backfills
/// from `orchestration_v2_projection_messages` preserving exact message rowids.
fn install_message_search(tx: &rusqlite::Transaction<'_>) -> Result<(), MigrationError> {
    tx.execute_batch(
        "CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'trigram remove_diacritics 1'
    );",
    )
    .map_err(|source| MigrationError::Sqlite {
        operation: "create FTS5 message search table",
        source,
    })?;

    let cond_new = indexed_message_condition_sql("new");
    let cond_messages = indexed_message_condition_sql("messages");
    let text_new = folded_readable_text_sql("new");
    let text_old = folded_readable_text_sql("old");
    let text_messages = folded_readable_text_sql("messages");
    let excl_old = excluded_thread_sql("old");
    let excl_new = excluded_thread_sql("new");

    let triggers_sql = format!(
        "DROP TRIGGER IF EXISTS orchestration_v2_message_search_insert;
DROP TRIGGER IF EXISTS orchestration_v2_message_search_update;
DROP TRIGGER IF EXISTS orchestration_v2_message_search_delete;
DROP TRIGGER IF EXISTS orchestration_v2_message_search_thread_exclude;
DROP TRIGGER IF EXISTS orchestration_v2_message_search_thread_include;

CREATE TRIGGER orchestration_v2_message_search_insert
      AFTER INSERT ON orchestration_v2_projection_messages
      WHEN {cond_new}
      BEGIN
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT new.rowid, {text_new}
        WHERE json_extract(new.payload_json, '$.text') IS NOT NULL;
      END;

CREATE TRIGGER orchestration_v2_message_search_update
      AFTER UPDATE ON orchestration_v2_projection_messages
      WHEN (old.streaming = 0 OR new.streaming = 0)
        AND (
          old.streaming IS NOT new.streaming
          OR old.role IS NOT new.role
          OR NOT (json_valid(old.payload_json) AND json_valid(new.payload_json))
          OR {text_old} IS NOT {text_new}
          OR json_extract(old.payload_json, '$.createdBy')
            IS NOT json_extract(new.payload_json, '$.createdBy')
        )
      BEGIN
        DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid AND old.streaming = 0;
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT new.rowid, {text_new}
        WHERE {cond_new}
          AND json_extract(new.payload_json, '$.text') IS NOT NULL;
      END;

CREATE TRIGGER orchestration_v2_message_search_delete
      AFTER DELETE ON orchestration_v2_projection_messages
      WHEN old.streaming = 0
      BEGIN
        DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid;
      END;

CREATE TRIGGER orchestration_v2_message_search_thread_exclude
      AFTER UPDATE ON orchestration_v2_projection_threads
      WHEN NOT ({excl_old})
        AND ({excl_new})
      BEGIN
        DELETE FROM orchestration_v2_message_search
        WHERE rowid IN (
          SELECT messages.rowid
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = new.thread_id
            AND messages.streaming = 0
        );
      END;

CREATE TRIGGER orchestration_v2_message_search_thread_include
      AFTER UPDATE ON orchestration_v2_projection_threads
      WHEN ({excl_old})
        AND NOT ({excl_new})
      BEGIN
        DELETE FROM orchestration_v2_message_search
        WHERE rowid IN (
          SELECT messages.rowid
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = new.thread_id
            AND messages.streaming = 0
        );
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT messages.rowid, {text_messages}
        FROM orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = new.thread_id
          AND {cond_messages}
          AND json_extract(messages.payload_json, '$.text') IS NOT NULL;
      END;"
    );

    tx.execute_batch(&triggers_sql)
        .map_err(|source| MigrationError::Sqlite {
            operation: "create FTS5 message search triggers",
            source,
        })?;

    // Rebuild index from messages preserving exact message rowids.
    let rebuild_sql = format!(
        "INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search)
         VALUES ('delete-all');
         INSERT INTO orchestration_v2_message_search (rowid, text)
         SELECT messages.rowid, {text_messages}
         FROM orchestration_v2_projection_messages AS messages
         WHERE {cond_messages}
           AND json_extract(messages.payload_json, '$.text') IS NOT NULL;
         INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search)
         VALUES ('integrity-check');"
    );
    tx.execute_batch(&rebuild_sql)
        .map_err(|source| MigrationError::Sqlite {
            operation: "rebuild and verify FTS5 message search",
            source,
        })?;

    let mismatch_sql = format!(
        "SELECT count(*) FROM orchestration_v2_projection_messages AS messages
         LEFT JOIN orchestration_v2_message_search AS search ON search.rowid = messages.rowid
         WHERE {cond_messages} AND json_extract(messages.payload_json, '$.text') IS NOT NULL
         HAVING count(*) <> count(search.rowid)
           OR count(*) <> (SELECT count(*) FROM orchestration_v2_message_search)"
    );
    let mut stmt = tx
        .prepare(&mismatch_sql)
        .map_err(|source| MigrationError::Sqlite {
            operation: "prepare FTS5 rowid match check",
            source,
        })?;
    let mut rows = stmt.query([]).map_err(|source| MigrationError::Sqlite {
        operation: "query FTS5 rowid match check",
        source,
    })?;
    if rows
        .next()
        .map_err(|source| MigrationError::Sqlite {
            operation: "read FTS5 rowid match check",
            source,
        })?
        .is_some()
    {
        return Err(MigrationError::Rejected(MigrationRejection::new(
            RejectionKind::RejectedConflict,
            "Message search rowids do not match indexable messages.",
        )));
    }
    Ok(())
}

fn apply_142_canicode_compatibility(tx: &rusqlite::Transaction<'_>) -> Result<(), MigrationError> {
    let tail: Vec<(i64, String)> = {
        let mut stmt = tx
            .prepare("SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id BETWEEN 138 AND 141")
            .map_err(|source| MigrationError::Sqlite {
                operation: "read 138..141 tail",
                source,
            })?;
        let mapped = stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
            .map_err(|source| MigrationError::Sqlite {
                operation: "query 138..141 tail",
                source,
            })?;
        let mut out = Vec::new();
        for item in mapped {
            out.push(item.map_err(|source| MigrationError::Sqlite {
                operation: "read tail row",
                source,
            })?);
        }
        out
    };

    let incoming = SchemaHistory {
        latest_id: 141,
        operator: tail
            .iter()
            .any(|(id, name)| *id == 138 && name == "OperatorRequestAndShellIndex"),
        has_plans: tail.iter().any(|(id, _)| *id == 139),
        has_runs: tail.iter().any(|(id, _)| *id == 140),
    };

    let schema = read_bridge_schema(tx)?;
    if let Some(problem) = migration_schema_problem(&schema, &incoming) {
        return Err(MigrationError::Rejected(problem));
    }

    if incoming.operator {
        apply_138_composer_drafts(tx)?;
    } else {
        install_operator_indexes(tx)?;
    }
    if !incoming.has_plans {
        apply_139_execution_plans(tx)?;
    }
    if !incoming.has_runs {
        apply_140_execution_runs(tx)?;
    }
    if !schema
        .iter()
        .any(|row| row.name == "orchestration_v2_message_search")
    {
        install_message_search(tx)?;
    }

    tx.execute_batch(
        "CREATE INDEX idx_execution_runs_prepared_plan ON execution_runs(project_id, prepared_plan_id);
    CREATE TABLE execution_run_inputs (
      run_id TEXT PRIMARY KEY REFERENCES execution_runs(run_id) ON DELETE CASCADE,
      compiled_json TEXT NOT NULL,
      root_sha TEXT NOT NULL,
      workspace_root TEXT NOT NULL
    );
    CREATE TRIGGER execution_run_inputs_immutable BEFORE UPDATE ON execution_run_inputs
    BEGIN SELECT RAISE(ABORT, 'Execution run inputs are immutable'); END;
    CREATE TRIGGER execution_run_inputs_insert_once BEFORE INSERT ON execution_run_inputs
    WHEN new.run_id IS NULL OR EXISTS (SELECT 1 FROM execution_run_inputs WHERE run_id = new.run_id)
    BEGIN SELECT RAISE(ABORT, 'Expected a new execution run input'); END;
    CREATE TABLE execution_run_revisions (
      run_id TEXT NOT NULL REFERENCES execution_runs(run_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      delta_json TEXT NOT NULL,
      PRIMARY KEY(run_id, revision)
    );
    CREATE TABLE canicode_invocations (
      invocation_id TEXT PRIMARY KEY NOT NULL,
      version INTEGER NOT NULL,
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('thread', 'run_node')),
      scope_id TEXT NOT NULL CHECK (length(scope_id) > 0),
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      requested_target_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (environment_id, project_id, scope_kind, scope_id, request_id)
    );
    CREATE INDEX idx_canicode_invocation_parent
    ON canicode_invocations(scope_id, created_at, invocation_id) WHERE scope_kind = 'thread';
    CREATE INDEX idx_canicode_invocation_project ON canicode_invocations(project_id);
    CREATE TABLE canicode_execution_evidence (
      invocation_id TEXT NOT NULL REFERENCES canicode_invocations(invocation_id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL CHECK (attempt >= 1),
      version INTEGER NOT NULL,
      run_id TEXT,
      plan_thread_id TEXT,
      child_thread_id TEXT,
      binding_json TEXT,
      bound_target_json TEXT,
      observed_target_json TEXT,
      packet_sha256 TEXT,
      state TEXT NOT NULL,
      outcome TEXT,
      reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      PRIMARY KEY (invocation_id, attempt),
      FOREIGN KEY (run_id, plan_thread_id) REFERENCES execution_run_nodes(run_id, plan_thread_id),
      CHECK ((run_id IS NULL) = (plan_thread_id IS NULL)),
      CHECK ((outcome IS NULL) = (completed_at IS NULL))
    );
    CREATE INDEX idx_canicode_evidence_run
    ON canicode_execution_evidence(run_id, plan_thread_id);
    CREATE INDEX idx_canicode_evidence_child ON canicode_execution_evidence(child_thread_id)
    WHERE child_thread_id IS NOT NULL;
    CREATE INDEX idx_canicode_evidence_pending
    ON canicode_execution_evidence(state, updated_at) WHERE outcome IS NULL;",
    )
    .map_err(|source| MigrationError::Sqlite {
        operation: "apply 142_CanicodeCompatibility",
        source,
    })?;

    let after_schema = read_bridge_schema(tx)?;
    let after_history = SchemaHistory {
        latest_id: 142,
        ..incoming
    };
    if let Some(problem) = migration_schema_problem(&after_schema, &after_history) {
        return Err(MigrationError::Rejected(problem));
    }
    if let Err(rej) = verify_si1_option_b_parity(&after_schema) {
        return Err(MigrationError::Rejected(rej));
    }
    Ok(())
}

/// Ensures exit code 78 is returned uniformly for all rejected histories.
pub const fn exit_code_for_rejection() -> i32 {
    MIGRATION_REJECT_EXIT_CODE
}
