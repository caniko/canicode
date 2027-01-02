//! Read-only pre-startup database auditor (`canicode audit-db --db <path>`).
//!
//! Opens the target SQLite database strictly read-only (`mode=ro`, plus `immutable=1` when
//! checkpointed with no `-shm`/`-journal`), validates the exact SI 1 schema & migration ledger,
//! runs `PRAGMA quick_check` and `PRAGMA foreign_key_check`, streams every table from
//! `sqlite_schema` to type-decode all known JSON columns and row invariants, rebuilds an
//! in-memory scratch FTS5 reference from `indexedMessageCondition` + folded readable text +
//! exact message rowids, compares ordered `fts5vocab(..., instance)` postings `(term, doc, col, offset)`,
//! and emits redacted per-table totals without leaking row contents or secrets.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use canicode_protocol::auth::{AuthClientMetadata, AuthEnvironmentScope};
use canicode_protocol::composer_draft::SyncedComposerDraftPayload;
use canicode_protocol::environment::ScopedThreadRef;
use canicode_protocol::execution_plans::{CompiledExecutionPlan, CompiledRunPlan, ModelRolePin};
use canicode_protocol::execution_runs::{ExecutionRunNodeState, ExecutionRunsEventsResult};
use canicode_protocol::p5::{
    BoundTargetV1, ExecutionBinding, ExecutionOutcome, ExecutionRunStatus, ObservedTargetV1,
    RequestedTargetV1,
};
use canicode_protocol::primitives::ThreadId;
use rusqlite::{Connection, OpenFlags, params};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::storage::classifier::validated_runtime_indexes;
use crate::storage::{
    CANONICAL_MANIFEST, ClassificationResult, LATEST_MIGRATION_ID, MIGRATION_REJECT_EXIT_CODE,
    MIGRATION_SCHEMA_SQL, MigrationRow, MigrationSchemaRow, SI1_FROZEN_SCHEMA_FINGERPRINT,
    canonical_schema_object_names, classify_for_rust_startup, excluded_thread_sql,
    folded_readable_text_sql, migration_schema_fingerprint, non_placeholder_message_condition_sql,
    probe_sqlite_capabilities, readonly_sqlite_uri, verify_si1_option_b_parity,
};

const FTS_TABLE: &str = "orchestration_v2_message_search";
const FTS_SHADOW_TABLES: [&str; 4] = [
    "orchestration_v2_message_search_config",
    "orchestration_v2_message_search_data",
    "orchestration_v2_message_search_docsize",
    "orchestration_v2_message_search_idx",
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableAuditSummary {
    pub table: String,
    pub row_count: u64,
    pub json_columns_checked: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditReport {
    pub schema_fingerprint: String,
    pub object_count: usize,
    pub latest_migration_id: i64,
    pub quick_check_ok: bool,
    pub foreign_key_check_ok: bool,
    pub fts5_doc_count: u64,
    pub fts5_vocab_instances: u64,
    pub fts5_vocab_match: bool,
    pub tables: Vec<TableAuditSummary>,
}

/// Redacted audit failure — never includes raw row payloads, message text, or credentials.
#[derive(Debug, Error)]
pub enum AuditError {
    #[error("database does not exist: {0}")]
    MissingDatabase(PathBuf),
    #[error("read-only open rejected: {0}")]
    ReadOnlyOpen(String),
    #[error("unknown schema object `{name}` (type={object_type})")]
    UnknownObject { name: String, object_type: String },
    #[error("missing canonical schema object `{name}`")]
    MissingObject { name: String },
    #[error("schema or migration history mismatch: {0}")]
    SchemaMismatch(String),
    #[error("SQLite quick_check failed: {0}")]
    QuickCheckFailed(String),
    #[error("SQLite foreign_key_check failed ({violation_count} violations)")]
    ForeignKeyCheckFailed { violation_count: usize },
    #[error("malformed row in `{table}` (row #{row_ordinal}, column `{column}`): {reason}")]
    MalformedRow {
        table: String,
        row_ordinal: u64,
        column: String,
        reason: String,
    },
    #[error("FTS5 index mismatch: {0}")]
    FtsMismatch(String),
    #[error("SQLite error during {operation}: {source}")]
    Sqlite {
        operation: &'static str,
        #[source]
        source: rusqlite::Error,
    },
}

impl AuditError {
    pub const fn exit_code(&self) -> i32 {
        match self {
            Self::ReadOnlyOpen(_)
            | Self::UnknownObject { .. }
            | Self::MissingObject { .. }
            | Self::SchemaMismatch(_) => MIGRATION_REJECT_EXIT_CODE,
            _ => 1,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreparedPlanStoredPayload {
    #[allow(dead_code)]
    compiled: CompiledExecutionPlan,
    #[serde(default)]
    #[allow(dead_code)]
    source_thread_id: Option<ThreadId>,
}

// CoreSink.expire emits SELECT child_key,state ORDER BY child_key. Require maps:
// serde's derived struct decoder would also accept positional arrays.
struct DeadlineChild(String);

impl<'de> Deserialize<'de> for DeadlineChild {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ChildVisitor;

        impl<'de> serde::de::Visitor<'de> for ChildVisitor {
            type Value = DeadlineChild;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a deadline child record")
            }

            fn visit_map<M: serde::de::MapAccess<'de>>(
                self,
                map: M,
            ) -> Result<Self::Value, M::Error> {
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields)]
                struct Child {
                    child_key: String,
                    state: String,
                }

                let child = Child::deserialize(serde::de::value::MapAccessDeserializer::new(map))?;
                match child.state.as_str() {
                    "blocked" | "completed" | "cancelled" | "failed" => {
                        Ok(DeadlineChild(child.child_key))
                    }
                    _ => Err(serde::de::Error::custom("invalid deadline state")),
                }
            }
        }

        deserializer.deserialize_map(ChildVisitor)
    }
}

/// Runs the complete read-only database audit on `db_path`.
pub fn audit_database(db_path: &Path) -> Result<AuditReport, AuditError> {
    if !db_path.exists() {
        return Err(AuditError::MissingDatabase(db_path.to_path_buf()));
    }
    probe_sqlite_capabilities().map_err(|e| AuditError::ReadOnlyOpen(e.to_string()))?;

    let uri = readonly_sqlite_uri(db_path).map_err(|e| AuditError::ReadOnlyOpen(e.to_string()))?;

    // Open an in-memory scratch harness and ATTACH the target database strictly read-only.
    // SQLite's pager opens `audited` with mode=ro (+ immutable=1 when checkpointed), guaranteeing
    // zero bytes written to the audited DB or its directory while allowing scratch FTS5 + fts5vocab in `main`.
    let harness = Connection::open_with_flags(
        ":memory:",
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE | OpenFlags::SQLITE_OPEN_URI,
    )
    .map_err(|source| AuditError::Sqlite {
        operation: "open audit harness",
        source,
    })?;

    harness
        .execute("ATTACH DATABASE ?1 AS audited", params![uri])
        .map_err(|e| AuditError::ReadOnlyOpen(format!("failed to attach read-only DB: {e}")))?;

    // 1. Validate sqlite_schema objects, migration ledger, and exact SI 1 fingerprint.
    let (mut schema_rows, mut schema_objects) = read_audited_schema(&harness)?;
    let runtime_indexes = validated_runtime_indexes(&schema_rows)
        .map_err(|rej| AuditError::SchemaMismatch(rej.message))?;
    schema_rows.retain(|row| !runtime_indexes.contains(&row.name.as_str()));
    schema_objects.retain(|obj| {
        obj.object_type != "index" || !runtime_indexes.contains(&obj.name.as_str())
    });
    // Validate the bridge view, but still scan rows in every extension table below.
    crate::execution_runs::schema::verify_and_project_v142(&mut schema_rows)
        .map_err(|rej| AuditError::SchemaMismatch(rej.message))?;
    validate_schema_and_ledger(&harness, &schema_rows, &schema_objects)?;

    // 2. Run quick_check and foreign_key_check on `audited`.
    run_quick_check(&harness)?;
    run_foreign_key_check(&harness)?;

    // 3. Stream every user table from `audited.sqlite_schema` and type-decode all known JSON columns.
    let mut table_names: Vec<String> = schema_objects
        .iter()
        .filter(|obj| obj.object_type == "table" && !FTS_SHADOW_TABLES.contains(&obj.name.as_str()))
        .map(|obj| obj.name.clone())
        .collect();
    table_names.sort();

    let mut summaries = Vec::with_capacity(table_names.len());
    for table in &table_names {
        let summary = if table == FTS_TABLE {
            let count: i64 = harness
                .query_row(
                    "SELECT count(*) FROM audited.orchestration_v2_message_search",
                    [],
                    |r| r.get(0),
                )
                .map_err(|source| AuditError::Sqlite {
                    operation: "count FTS5 rows",
                    source,
                })?;
            TableAuditSummary {
                table: table.clone(),
                row_count: u64::try_from(count).unwrap_or(0),
                json_columns_checked: 0,
            }
        } else {
            audit_table_rows(&harness, table)?
        };
        summaries.push(summary);
    }

    // 4. Rebuild scratch FTS5 reference & compare ordered fts5vocab instances (term, doc, col, offset).
    let (fts5_doc_count, fts5_vocab_instances) = audit_fts5_vocab_parity(&harness)?;

    let fingerprint = migration_schema_fingerprint(&schema_rows);
    Ok(AuditReport {
        schema_fingerprint: fingerprint,
        object_count: schema_rows.len(),
        latest_migration_id: LATEST_MIGRATION_ID,
        quick_check_ok: true,
        foreign_key_check_ok: true,
        fts5_doc_count,
        fts5_vocab_instances,
        fts5_vocab_match: true,
        tables: summaries,
    })
}

/// CLI entrypoint for `canicode audit-db --db <path> [--json]`.
/// Returns `0` on success, `78` on schema/read-only rejection, or `1` on usage/audit failure.
pub fn run_audit_db_cli(args: &[String]) -> i32 {
    let mut db_path: Option<PathBuf> = None;
    let mut idx = 0;
    while idx < args.len() {
        match args[idx].as_str() {
            "--db" => {
                if let Some(val) = args.get(idx + 1) {
                    db_path = Some(PathBuf::from(val));
                    idx += 2;
                } else {
                    eprintln!("audit-db: missing value for --db");
                    return 2;
                }
            }
            "--json" => {
                idx += 1;
            }
            other if other.starts_with("--db=") => {
                db_path = Some(PathBuf::from(&other["--db=".len()..]));
                idx += 1;
            }
            unknown => {
                eprintln!("audit-db: unexpected argument `{unknown}`");
                return 2;
            }
        }
    }

    let Some(path) = db_path else {
        eprintln!("usage: canicode audit-db --db <path> [--json]");
        return 2;
    };

    match audit_database(&path) {
        Ok(report) => {
            if let Ok(serialized) = serde_json::to_string_pretty(&report) {
                println!("{serialized}");
            }
            0
        }
        Err(err) => {
            eprintln!("audit-db failed: {err}");
            err.exit_code()
        }
    }
}

struct AuditedSchemaObject {
    object_type: String,
    name: String,
}

fn read_audited_schema(
    harness: &Connection,
) -> Result<(Vec<MigrationSchemaRow>, Vec<AuditedSchemaObject>), AuditError> {
    let mut stmt = harness
        .prepare(
            "SELECT type, name, sql, tbl_name FROM audited.sqlite_schema \
             WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' \
             ORDER BY name",
        )
        .map_err(|source| AuditError::Sqlite {
            operation: "prepare audited sqlite_schema scan",
            source,
        })?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .map_err(|source| AuditError::Sqlite {
            operation: "query audited sqlite_schema",
            source,
        })?;

    let mut schema_rows = Vec::new();
    let mut objects = Vec::new();
    for entry in rows {
        let (object_type, name, sql, table_name) = entry.map_err(|source| AuditError::Sqlite {
            operation: "read audited sqlite_schema row",
            source,
        })?;
        schema_rows.push(MigrationSchemaRow {
            name: name.clone(),
            sql,
            table_name,
        });
        objects.push(AuditedSchemaObject { object_type, name });
    }
    Ok((schema_rows, objects))
}

fn validate_schema_and_ledger(
    harness: &Connection,
    schema_rows: &[MigrationSchemaRow],
    objects: &[AuditedSchemaObject],
) -> Result<(), AuditError> {
    let canonical_names = canonical_schema_object_names();
    let mut seen: HashSet<&str> = HashSet::with_capacity(objects.len());

    // Fail on any unknown object (including non-server tables, rogue triggers/indexes/views).
    for obj in objects {
        seen.insert(obj.name.as_str());
        if !canonical_names.contains(&obj.name)
            && !crate::execution_runs::schema::ADDED.contains(&obj.name.as_str())
        {
            return Err(AuditError::UnknownObject {
                name: obj.name.clone(),
                object_type: obj.object_type.clone(),
            });
        }
    }

    // Fail on any missing canonical table, trigger, index, or virtual table.
    let mut missing: Vec<&String> = canonical_names
        .iter()
        .filter(|name| !seen.contains(name.as_str()))
        .collect();
    missing.sort();
    if let Some(first_missing) = missing.first() {
        return Err(AuditError::MissingObject {
            name: (*first_missing).clone(),
        });
    }

    // Read recorded migrations from `audited.effect_sql_migrations`.
    let recorded = {
        let mut stmt = harness
            .prepare(
                "SELECT migration_id, name FROM audited.effect_sql_migrations ORDER BY migration_id",
            )
            .map_err(|source| AuditError::Sqlite {
                operation: "prepare audited ledger scan",
                source,
            })?;
        let mapped = stmt
            .query_map([], |row| {
                Ok(MigrationRow {
                    id: row.get(0)?,
                    name: row.get(1)?,
                })
            })
            .map_err(|source| AuditError::Sqlite {
                operation: "query audited ledger",
                source,
            })?;
        let mut out = Vec::new();
        for item in mapped {
            out.push(item.map_err(|source| AuditError::Sqlite {
                operation: "read audited ledger row",
                source,
            })?);
        }
        out
    };

    match classify_for_rust_startup(&recorded, schema_rows) {
        ClassificationResult::Rejected(rej) => {
            return Err(AuditError::SchemaMismatch(format!(
                "{}: {}",
                rej.kind.as_str(),
                rej.message
            )));
        }
        ClassificationResult::Accepted(accepted) => {
            if accepted.latest_id != LATEST_MIGRATION_ID {
                return Err(AuditError::SchemaMismatch(format!(
                    "expected converged v{LATEST_MIGRATION_ID} database, found migration {}",
                    accepted.latest_id
                )));
            }
        }
    }

    // Also confirm `MIGRATION_SCHEMA_SQL` on `audited` yields the exact SI 1 fingerprint.
    let _ = MIGRATION_SCHEMA_SQL;
    let _ = CANONICAL_MANIFEST;
    verify_si1_option_b_parity(schema_rows).map_err(|rej| {
        AuditError::SchemaMismatch(format!("{}: {}", rej.kind.as_str(), rej.message))
    })?;

    let fp = migration_schema_fingerprint(schema_rows);
    if fp != SI1_FROZEN_SCHEMA_FINGERPRINT {
        return Err(AuditError::SchemaMismatch(format!(
            "schema fingerprint drift: expected {SI1_FROZEN_SCHEMA_FINGERPRINT}, got {fp}"
        )));
    }
    Ok(())
}

fn run_quick_check(harness: &Connection) -> Result<(), AuditError> {
    let mut stmt = harness
        .prepare("PRAGMA audited.quick_check")
        .map_err(|source| AuditError::Sqlite {
            operation: "prepare quick_check",
            source,
        })?;
    let mut rows = stmt.query([]).map_err(|source| AuditError::Sqlite {
        operation: "execute quick_check",
        source,
    })?;
    let mut messages = Vec::new();
    while let Some(row) = rows.next().map_err(|source| AuditError::Sqlite {
        operation: "read quick_check row",
        source,
    })? {
        let msg: String = row.get(0).map_err(|source| AuditError::Sqlite {
            operation: "decode quick_check row",
            source,
        })?;
        messages.push(msg);
    }
    if messages.len() == 1 && messages[0].eq_ignore_ascii_case("ok") {
        Ok(())
    } else {
        Err(AuditError::QuickCheckFailed(format!(
            "{} issue(s) reported",
            messages.len()
        )))
    }
}

fn run_foreign_key_check(harness: &Connection) -> Result<(), AuditError> {
    let mut stmt = harness
        .prepare("PRAGMA audited.foreign_key_check")
        .map_err(|source| AuditError::Sqlite {
            operation: "prepare foreign_key_check",
            source,
        })?;
    let mut rows = stmt.query([]).map_err(|source| AuditError::Sqlite {
        operation: "execute foreign_key_check",
        source,
    })?;
    let mut violations = 0usize;
    while rows
        .next()
        .map_err(|source| AuditError::Sqlite {
            operation: "read foreign_key_check row",
            source,
        })?
        .is_some()
    {
        violations += 1;
    }
    if violations > 0 {
        return Err(AuditError::ForeignKeyCheckFailed {
            violation_count: violations,
        });
    }
    Ok(())
}

/// Expected JSON shape for generic `*_json` columns across all tables.
#[derive(Clone, Copy)]
enum JsonKind {
    Any,
    Object,
    Array,
    ObjectOrArray,
}

fn validate_generic_json(
    raw: &str,
    expected: JsonKind,
    table: &str,
    row_ordinal: u64,
    column: &str,
) -> Result<(), AuditError> {
    let val: serde_json::Value =
        serde_json::from_str(raw).map_err(|_| AuditError::MalformedRow {
            table: table.to_string(),
            row_ordinal,
            column: column.to_string(),
            reason: "invalid JSON syntax".to_string(),
        })?;
    let ok = match expected {
        JsonKind::Any => true,
        JsonKind::Object => val.is_object(),
        JsonKind::Array => val.is_array(),
        JsonKind::ObjectOrArray => val.is_object() || val.is_array(),
    };
    if !ok {
        return Err(AuditError::MalformedRow {
            table: table.to_string(),
            row_ordinal,
            column: column.to_string(),
            reason: "unexpected JSON value type".to_string(),
        });
    }
    Ok(())
}

fn decode_typed_json<T: serde::de::DeserializeOwned>(
    raw: &str,
    table: &str,
    row_ordinal: u64,
    column: &str,
    type_label: &str,
) -> Result<T, AuditError> {
    serde_json::from_str::<T>(raw).map_err(|_| AuditError::MalformedRow {
        table: table.to_string(),
        row_ordinal,
        column: column.to_string(),
        reason: format!("failed to decode {type_label}"),
    })
}

fn get_required_text(
    row: &rusqlite::Row<'_>,
    idx: usize,
    table: &str,
    row_ordinal: u64,
    column: &str,
) -> Result<String, AuditError> {
    row.get::<_, String>(idx).map_err(|_| AuditError::MalformedRow {
        table: table.to_string(),
        row_ordinal,
        column: column.to_string(),
        reason: "expected non-null TEXT".to_string(),
    })
}

fn get_optional_text(
    row: &rusqlite::Row<'_>,
    idx: usize,
    table: &str,
    row_ordinal: u64,
    column: &str,
) -> Result<Option<String>, AuditError> {
    row.get::<_, Option<String>>(idx)
        .map_err(|_| AuditError::MalformedRow {
            table: table.to_string(),
            row_ordinal,
            column: column.to_string(),
            reason: "expected nullable TEXT".to_string(),
        })
}

fn get_required_i64(
    row: &rusqlite::Row<'_>,
    idx: usize,
    table: &str,
    row_ordinal: u64,
    column: &str,
) -> Result<i64, AuditError> {
    row.get::<_, i64>(idx).map_err(|_| AuditError::MalformedRow {
        table: table.to_string(),
        row_ordinal,
        column: column.to_string(),
        reason: "expected non-null INTEGER".to_string(),
    })
}

fn get_optional_i64(
    row: &rusqlite::Row<'_>,
    idx: usize,
    table: &str,
    row_ordinal: u64,
    column: &str,
) -> Result<Option<i64>, AuditError> {
    row.get::<_, Option<i64>>(idx)
        .map_err(|_| AuditError::MalformedRow {
            table: table.to_string(),
            row_ordinal,
            column: column.to_string(),
            reason: "expected nullable INTEGER".to_string(),
        })
}

fn quote_ident(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

/// Streams every row of `table` from `audited` and runs table-specific typed decoding
/// plus generic JSON validation for every known JSON column.
fn audit_table_rows(harness: &Connection, table: &str) -> Result<TableAuditSummary, AuditError> {
    // Inspect columns via PRAGMA table_info so we know exact column indices.
    let col_names: Vec<String> = {
        let mut stmt = harness
            .prepare(&format!("PRAGMA audited.table_info({})", quote_ident(table)))
            .map_err(|source| AuditError::Sqlite {
                operation: "prepare table_info",
                source,
            })?;
        let mapped = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|source| AuditError::Sqlite {
                operation: "query table_info",
                source,
            })?;
        let mut cols = Vec::new();
        for c in mapped {
            cols.push(c.map_err(|source| AuditError::Sqlite {
                operation: "read column name",
                source,
            })?);
        }
        cols
    };
    let col_idx: BTreeMap<&str, usize> = col_names
        .iter()
        .enumerate()
        .map(|(i, c)| (c.as_str(), i))
        .collect();

    let select_list = col_names
        .iter()
        .map(|c| quote_ident(c))
        .collect::<Vec<_>>()
        .join(", ");
    let query = format!("SELECT {select_list} FROM audited.{}", quote_ident(table));
    let mut stmt = harness
        .prepare(&query)
        .map_err(|source| AuditError::Sqlite {
            operation: "prepare table stream",
            source,
        })?;
    let mut rows = stmt.query([]).map_err(|source| AuditError::Sqlite {
        operation: "execute table stream",
        source,
    })?;

    let mut row_count = 0u64;
    let mut json_columns_checked = 0u64;

    while let Some(row) = rows.next().map_err(|source| AuditError::Sqlite {
        operation: "stream table row",
        source,
    })? {
        row_count += 1;
        json_columns_checked += audit_single_row(table, row_count, row, &col_names, &col_idx)?;
    }

    Ok(TableAuditSummary {
        table: table.to_string(),
        row_count,
        json_columns_checked,
    })
}

fn audit_single_row(
    table: &str,
    row_ordinal: u64,
    row: &rusqlite::Row<'_>,
    col_names: &[String],
    col_idx: &BTreeMap<&str, usize>,
) -> Result<u64, AuditError> {
    let mut checked = 0u64;

    match table {
        "auth_sessions" => {
            let scopes_raw = get_required_text(row, col_idx["scopes"], table, row_ordinal, "scopes")?;
            let _scopes: Vec<AuthEnvironmentScope> = decode_typed_json(
                &scopes_raw,
                table,
                row_ordinal,
                "scopes",
                "Vec<AuthEnvironmentScope>",
            )?;
            checked += 1;
        }
        "auth_pairing_links" => {
            let scopes_raw = get_required_text(row, col_idx["scopes"], table, row_ordinal, "scopes")?;
            let _scopes: Vec<AuthEnvironmentScope> = decode_typed_json(
                &scopes_raw,
                table,
                row_ordinal,
                "scopes",
                "Vec<AuthEnvironmentScope>",
            )?;
            checked += 1;
            if let Some(client_raw) = get_optional_text(
                row,
                col_idx["requested_client_json"],
                table,
                row_ordinal,
                "requested_client_json",
            )? {
                let _client: AuthClientMetadata = decode_typed_json(
                    &client_raw,
                    table,
                    row_ordinal,
                    "requested_client_json",
                    "AuthClientMetadata",
                )?;
                checked += 1;
            }
        }
        "auth_connect_devices" => {
            if let Some(client_raw) =
                get_optional_text(row, col_idx["client_json"], table, row_ordinal, "client_json")?
            {
                let _client: AuthClientMetadata = decode_typed_json(
                    &client_raw,
                    table,
                    row_ordinal,
                    "client_json",
                    "AuthClientMetadata",
                )?;
                checked += 1;
            }
        }
        "composer_drafts" => {
            let kind = get_required_text(row, col_idx["kind"], table, row_ordinal, "kind")?;
            if kind != "thread" && kind != "new" {
                return Err(AuditError::MalformedRow {
                    table: table.to_string(),
                    row_ordinal,
                    column: "kind".to_string(),
                    reason: "invalid draft kind".to_string(),
                });
            }
            if let Some(promoted_raw) = get_optional_text(
                row,
                col_idx["promoted_to_json"],
                table,
                row_ordinal,
                "promoted_to_json",
            )? {
                let _promoted: ScopedThreadRef = decode_typed_json(
                    &promoted_raw,
                    table,
                    row_ordinal,
                    "promoted_to_json",
                    "ScopedThreadRef",
                )?;
                checked += 1;
            }
            if let Some(payload_raw) =
                get_optional_text(row, col_idx["payload_json"], table, row_ordinal, "payload_json")?
            {
                let _payload: SyncedComposerDraftPayload = decode_typed_json(
                    &payload_raw,
                    table,
                    row_ordinal,
                    "payload_json",
                    "SyncedComposerDraftPayload",
                )?;
                checked += 1;
            }
            let att_raw = get_required_text(
                row,
                col_idx["attachment_ids_json"],
                table,
                row_ordinal,
                "attachment_ids_json",
            )?;
            let _atts: Vec<String> = decode_typed_json(
                &att_raw,
                table,
                row_ordinal,
                "attachment_ids_json",
                "Vec<String>",
            )?;
            checked += 1;
        }
        "execution_plan_role_defaults" => {
            let roles_raw =
                get_required_text(row, col_idx["roles_json"], table, row_ordinal, "roles_json")?;
            let _roles: Vec<ModelRolePin> = decode_typed_json(
                &roles_raw,
                table,
                row_ordinal,
                "roles_json",
                "Vec<ModelRolePin>",
            )?;
            checked += 1;
        }
        "prepared_execution_plans" => {
            let compiled_raw = get_required_text(
                row,
                col_idx["compiled_json"],
                table,
                row_ordinal,
                "compiled_json",
            )?;
            let _payload: PreparedPlanStoredPayload = decode_typed_json(
                &compiled_raw,
                table,
                row_ordinal,
                "compiled_json",
                "PreparedPlanStoredPayload",
            )?;
            checked += 1;
        }
        "execution_runs" => {
            let status_raw =
                get_required_text(row, col_idx["status"], table, row_ordinal, "status")?;
            let _status: ExecutionRunStatus = serde_json::from_value(serde_json::Value::String(
                status_raw,
            ))
            .map_err(|_| AuditError::MalformedRow {
                table: table.to_string(),
                row_ordinal,
                column: "status".to_string(),
                reason: "invalid ExecutionRunStatus".to_string(),
            })?;
            let max_c = get_required_i64(
                row,
                col_idx["max_concurrency"],
                table,
                row_ordinal,
                "max_concurrency",
            )?;
            if !(1..=16).contains(&max_c) {
                return Err(AuditError::MalformedRow {
                    table: table.to_string(),
                    row_ordinal,
                    column: "max_concurrency".to_string(),
                    reason: "max_concurrency out of 1..=16 range".to_string(),
                });
            }
            let rev = get_required_i64(row, col_idx["revision"], table, row_ordinal, "revision")?;
            if rev < 0 {
                return Err(AuditError::MalformedRow {
                    table: table.to_string(),
                    row_ordinal,
                    column: "revision".to_string(),
                    reason: "negative revision".to_string(),
                });
            }
        }
        "execution_run_nodes" => {
            let thread_id = get_required_text(
                row,
                col_idx["plan_thread_id"],
                table,
                row_ordinal,
                "plan_thread_id",
            )?;
            let state_raw =
                get_required_text(row, col_idx["state_json"], table, row_ordinal, "state_json")?;
            let state: ExecutionRunNodeState = decode_typed_json(
                &state_raw,
                table,
                row_ordinal,
                "state_json",
                "ExecutionRunNodeState",
            )?;
            if state.node.plan_thread_id.as_str() != thread_id {
                return Err(AuditError::MalformedRow {
                    table: table.to_string(),
                    row_ordinal,
                    column: "state_json".to_string(),
                    reason: "state_json.planThreadId does not match row plan_thread_id".to_string(),
                });
            }
            checked += 1;
        }
        "execution_run_events" => {
            let ev_type = get_required_text(row, col_idx["type"], table, row_ordinal, "type")?;
            if ev_type.trim().is_empty() {
                return Err(AuditError::MalformedRow {
                    table: table.to_string(),
                    row_ordinal,
                    column: "type".to_string(),
                    reason: "empty event type".to_string(),
                });
            }
            let payload_raw = get_required_text(
                row,
                col_idx["payload_json"],
                table,
                row_ordinal,
                "payload_json",
            )?;
            validate_generic_json(&payload_raw, JsonKind::Any, table, row_ordinal, "payload_json")?;
            checked += 1;
        }
        "execution_run_inputs" => {
            let compiled_raw = get_required_text(
                row,
                col_idx["compiled_json"],
                table,
                row_ordinal,
                "compiled_json",
            )?;
            let _compiled: CompiledRunPlan = decode_typed_json(
                &compiled_raw,
                table,
                row_ordinal,
                "compiled_json",
                "CompiledRunPlan",
            )?;
            checked += 1;
        }
        "run_ext_inputs" => {
            for (name, kind) in [
                ("repo_bindings_json", JsonKind::Array),
                ("root_shas_json", JsonKind::Object),
            ] {
                let raw = get_required_text(row, col_idx[name], table, row_ordinal, name)?;
                validate_generic_json(&raw, kind, table, row_ordinal, name)?;
                checked += 1;
            }
        }
        "execution_run_revisions" => {
            let run_id = get_required_text(row, col_idx["run_id"], table, row_ordinal, "run_id")?;
            let revision =
                get_required_i64(row, col_idx["revision"], table, row_ordinal, "revision")?;
            let delta_raw =
                get_required_text(row, col_idx["delta_json"], table, row_ordinal, "delta_json")?;
            let delta: ExecutionRunsEventsResult = decode_typed_json(
                &delta_raw,
                table,
                row_ordinal,
                "delta_json",
                "ExecutionRunsEventsResult",
            )?;
            if delta.run.id.as_str() != run_id || i64::try_from(delta.run.revision) != Ok(revision) {
                return Err(AuditError::MalformedRow {
                    table: table.to_string(),
                    row_ordinal,
                    column: "delta_json".to_string(),
                    reason: "delta_json run id or revision mismatches key columns".to_string(),
                });
            }
            checked += 1;
        }
        "canicode_invocations" => {
            let target_raw = get_required_text(
                row,
                col_idx["requested_target_json"],
                table,
                row_ordinal,
                "requested_target_json",
            )?;
            let _target: RequestedTargetV1 = decode_typed_json(
                &target_raw,
                table,
                row_ordinal,
                "requested_target_json",
                "RequestedTargetV1",
            )?;
            checked += 1;
        }
        "canicode_execution_evidence" => {
            if let Some(binding_raw) =
                get_optional_text(row, col_idx["binding_json"], table, row_ordinal, "binding_json")?
            {
                let _binding: ExecutionBinding = decode_typed_json(
                    &binding_raw,
                    table,
                    row_ordinal,
                    "binding_json",
                    "ExecutionBinding",
                )?;
                checked += 1;
            }
            if let Some(bound_raw) = get_optional_text(
                row,
                col_idx["bound_target_json"],
                table,
                row_ordinal,
                "bound_target_json",
            )? {
                let _bound: BoundTargetV1 = decode_typed_json(
                    &bound_raw,
                    table,
                    row_ordinal,
                    "bound_target_json",
                    "BoundTargetV1",
                )?;
                checked += 1;
            }
            if let Some(obs_raw) = get_optional_text(
                row,
                col_idx["observed_target_json"],
                table,
                row_ordinal,
                "observed_target_json",
            )? {
                let _obs: ObservedTargetV1 = decode_typed_json(
                    &obs_raw,
                    table,
                    row_ordinal,
                    "observed_target_json",
                    "ObservedTargetV1",
                )?;
                checked += 1;
            }
            if let Some(outcome_raw) =
                get_optional_text(row, col_idx["outcome"], table, row_ordinal, "outcome")?
            {
                let _outcome: ExecutionOutcome =
                    serde_json::from_value(serde_json::Value::String(outcome_raw)).map_err(
                        |_| AuditError::MalformedRow {
                            table: table.to_string(),
                            row_ordinal,
                            column: "outcome".to_string(),
                            reason: "invalid ExecutionOutcome".to_string(),
                        },
                    )?;
            }
        }
        "android_share_wait_queue" => {
            let status = get_required_text(row, col_idx["status"], table, row_ordinal, "status")?;
            let entry_id =
                get_required_text(row, col_idx["entry_id"], table, row_ordinal, "entry_id")?;
            let device_id =
                get_required_text(row, col_idx["device_id"], table, row_ordinal, "device_id")?;
            let thread_id =
                get_required_text(row, col_idx["thread_id"], table, row_ordinal, "thread_id")?;
            if entry_id.is_empty() || device_id.is_empty() || thread_id.is_empty() {
                return Err(AuditError::MalformedRow {
                    table: table.to_string(),
                    row_ordinal,
                    column: "entry_id".to_string(),
                    reason: "empty identifier in android_share_wait_queue".to_string(),
                });
            }
            let created_at =
                get_required_i64(row, col_idx["created_at"], table, row_ordinal, "created_at")?;
            let reservation_id = get_optional_text(
                row,
                col_idx["reservation_id"],
                table,
                row_ordinal,
                "reservation_id",
            )?;
            let approval_id =
                get_optional_text(row, col_idx["approval_id"], table, row_ordinal, "approval_id")?;
            let session_expires_at = get_optional_i64(
                row,
                col_idx["session_expires_at"],
                table,
                row_ordinal,
                "session_expires_at",
            )?;
            let claim_expires_at = get_optional_i64(
                row,
                col_idx["claim_expires_at"],
                table,
                row_ordinal,
                "claim_expires_at",
            )?;
            let claimed_at =
                get_optional_i64(row, col_idx["claimed_at"], table, row_ordinal, "claimed_at")?;

            let valid = match status.as_str() {
                "waiting" => {
                    reservation_id.is_none()
                        && approval_id.is_none()
                        && session_expires_at.is_none()
                        && claim_expires_at.is_none()
                        && claimed_at.is_none()
                }
                "claiming" => {
                    reservation_id.is_some()
                        && approval_id.is_some()
                        && claimed_at.is_none()
                        && matches!(
                            (claim_expires_at, session_expires_at),
                            (Some(ce), Some(se)) if ce > created_at && ce <= se
                        )
                }
                "claimed" => {
                    reservation_id.is_some()
                        && approval_id.is_some()
                        && claim_expires_at.is_none()
                        && matches!(
                            (claimed_at, session_expires_at),
                            (Some(ca), Some(se)) if ca < se
                        )
                }
                _ => false,
            };
            if !valid {
                return Err(AuditError::MalformedRow {
                    table: table.to_string(),
                    row_ordinal,
                    column: "status".to_string(),
                    reason: "android_share_wait_queue state invariant violated".to_string(),
                });
            }
        }
        "android_share_revoked_approvals" => {
            let device_id =
                get_required_text(row, col_idx["device_id"], table, row_ordinal, "device_id")?;
            let approval_id =
                get_required_text(row, col_idx["approval_id"], table, row_ordinal, "approval_id")?;
            let expires_at =
                get_required_i64(row, col_idx["expires_at"], table, row_ordinal, "expires_at")?;
            if device_id.is_empty() || approval_id.is_empty() || expires_at < 0 {
                return Err(AuditError::MalformedRow {
                    table: table.to_string(),
                    row_ordinal,
                    column: "approval_id".to_string(),
                    reason: "invalid revoked approval entry".to_string(),
                });
            }
        }
        "orchestration_command_receipts" | "orchestration_v2_command_receipts" => {
            let command_id =
                get_required_text(row, col_idx["command_id"], table, row_ordinal, "command_id")?;
            let status = get_required_text(row, col_idx["status"], table, row_ordinal, "status")?;
            let _seq = get_required_i64(
                row,
                col_idx["result_sequence"],
                table,
                row_ordinal,
                "result_sequence",
            )?;
            if command_id.is_empty() || status.is_empty() {
                return Err(AuditError::MalformedRow {
                    table: table.to_string(),
                    row_ordinal,
                    column: "command_id".to_string(),
                    reason: "empty command receipt identifier or status".to_string(),
                });
            }
        }
        "policy_outcome" => {
            let outcome = get_required_text(row, col_idx["outcome"], table, row_ordinal, "outcome")?;
            const VALID_OUTCOMES: [&str; 7] = [
                "ok",
                "capability_fail",
                "infra_fail",
                "thrash",
                "regressed",
                "cancelled",
                "blocked",
            ];
            if !VALID_OUTCOMES.contains(&outcome.as_str()) {
                return Err(AuditError::MalformedRow {
                    table: table.to_string(),
                    row_ordinal,
                    column: "outcome".to_string(),
                    reason: "invalid policy_outcome value".to_string(),
                });
            }
            let cost_kind =
                get_required_text(row, col_idx["cost_kind"], table, row_ordinal, "cost_kind")?;
            let cost = get_optional_i64(
                row,
                col_idx["total_cost_usd_micros"],
                table,
                row_ordinal,
                "total_cost_usd_micros",
            )?;
            let valid_cost = match cost_kind.as_str() {
                "unknown" => cost.is_none(),
                "billed_actual" | "computed_from_usage" | "estimated" => {
                    cost.is_some_and(|v| v >= 0)
                }
                _ => false,
            };
            if !valid_cost {
                return Err(AuditError::MalformedRow {
                    table: table.to_string(),
                    row_ordinal,
                    column: "cost_kind".to_string(),
                    reason: "policy_outcome cost_kind/total_cost_usd_micros invariant violated"
                        .to_string(),
                });
            }
        }
        "core_objective" => {
            if let Some(raw) = get_optional_text(
                row,
                col_idx["quota_budget_json"],
                table,
                row_ordinal,
                "quota_budget_json",
            )? {
                validate_generic_json(&raw, JsonKind::Object, table, row_ordinal, "quota_budget_json")?;
                checked += 1;
            }
        }
        "core_work_item" => {
            let raw = get_required_text(
                row,
                col_idx["write_scope_json"],
                table,
                row_ordinal,
                "write_scope_json",
            )?;
            validate_generic_json(
                &raw,
                JsonKind::ObjectOrArray,
                table,
                row_ordinal,
                "write_scope_json",
            )?;
            checked += 1;
        }
        "core_event" | "core_outbox" => {
            let raw = get_required_text(
                row,
                col_idx["payload_json"],
                table,
                row_ordinal,
                "payload_json",
            )?;
            if table == "core_event"
                && get_required_text(row, col_idx["event_type"], table, row_ordinal, "event_type")?
                    == "group.blocked"
            {
                let children: Vec<DeadlineChild> =
                    decode_typed_json(&raw, table, row_ordinal, "payload_json", "deadline bundle")?;
                if !children.is_sorted_by(|a, b| a.0 < b.0) {
                    return Err(AuditError::MalformedRow {
                        table: table.to_string(),
                        row_ordinal,
                        column: "payload_json".to_string(),
                        reason: "deadline child keys not strictly increasing".to_string(),
                    });
                }
            } else {
                validate_generic_json(&raw, JsonKind::Object, table, row_ordinal, "payload_json")?;
            }
            checked += 1;
        }
        "core_usage" => {
            if let Some(raw) = get_optional_text(
                row,
                col_idx["telemetry_json"],
                table,
                row_ordinal,
                "telemetry_json",
            )? {
                validate_generic_json(&raw, JsonKind::Object, table, row_ordinal, "telemetry_json")?;
                checked += 1;
            }
        }
        _ => {
            // Stream-validate every `*_json` column across all other tables (orchestration_*,
            // projection_*, provider_session_runtime, scheduled_task*, workflow_*, autopilot_shift, etc.).
            for (idx, col) in col_names.iter().enumerate() {
                if !col.ends_with("_json") {
                    continue;
                }
                if let Some(raw) = get_optional_text(row, idx, table, row_ordinal, col)? {
                    let kind = expected_json_kind(table, col);
                    validate_generic_json(&raw, kind, table, row_ordinal, col)?;
                    checked += 1;
                }
            }
        }
    }

    Ok(checked)
}

fn expected_json_kind(table: &str, col: &str) -> JsonKind {
    match (table, col) {
        ("run_ext_approval_receipts", "verification_records_json")
        | ("run_ext_external_gates", "required_by_threads_json")
        | ("run_ext_phase_states", "unconfirmed_stop_threads_json")
        | (_, "attachment_ids_json")
        | (_, "fork_run_ids_json")
        | (_, "urls_json")
        | (_, "scripts_json")
        | (_, "tracked_folders_json")
        | (_, "attachments_json")
        | (_, "missing_fields_json")
        | (_, "delivery_ids_json")
        | (_, "repositories_json")
        | (_, "steps_json")
        | (_, "tags_json") => JsonKind::Array,
        ("workflow_mail", "value_json")
        | ("workflow_store", "value_json")
        | ("workflow_runs", "result_json" | "input_json")
        | ("workflow_steps", "result_json") => JsonKind::Any,
        _ => JsonKind::Object,
    }
}

/// Rebuilds a fresh scratch FTS5 reference in `:memory:` (`main.scratch_fts`) using the exact
/// `indexedMessageCondition` + folded readable text + exact message rowids, then compares:
/// 1. Ordered document rowid sets (`audited.orchestration_v2_message_search` vs `main.scratch_fts`)
/// 2. Ordered `fts5vocab(..., instance)` postings `(term, doc, col, offset)` row-by-row.
fn audit_fts5_vocab_parity(harness: &Connection) -> Result<(u64, u64), AuditError> {
    harness
        .execute_batch(
            "CREATE VIRTUAL TABLE main.scratch_fts USING fts5(
                text,
                content = '',
                contentless_delete = 1,
                tokenize = 'trigram remove_diacritics 1'
            );",
        )
        .map_err(|source| AuditError::Sqlite {
            operation: "create scratch_fts",
            source,
        })?;

    // Build exact indexedMessageCondition qualified against `audited.orchestration_v2_projection_threads`.
    let excluded = excluded_thread_sql("excluded_threads");
    let non_placeholder = non_placeholder_message_condition_sql("messages");
    let folded = folded_readable_text_sql("messages");

    let populate_sql = format!(
        "INSERT INTO main.scratch_fts (rowid, text)
         SELECT messages.rowid, {folded}
         FROM audited.orchestration_v2_projection_messages AS messages
         WHERE messages.streaming = 0
           AND json_valid(messages.payload_json)
           AND (
             messages.role = 'assistant'
             OR (
               messages.role = 'user'
               AND COALESCE(json_extract(messages.payload_json, '$.createdBy'), 'user') = 'user'
             )
           )
           AND NOT EXISTS (
             SELECT 1 FROM audited.orchestration_v2_projection_threads AS excluded_threads
             WHERE excluded_threads.thread_id = messages.thread_id
               AND ({excluded})
           )
           AND {non_placeholder}
           AND json_extract(messages.payload_json, '$.text') IS NOT NULL"
    );
    harness
        .execute(&populate_sql, [])
        .map_err(|source| AuditError::Sqlite {
            operation: "populate scratch_fts from audited messages",
            source,
        })?;

    // 1. Compare exact ordered document rowid stream (catches short <3-char docs with 0 trigrams).
    let doc_count = compare_ordered_rowids(harness)?;

    // 2. Compare ordered `fts5vocab(..., instance)` postings `(term, doc, col, offset)`.
    harness
        .execute_batch(
            "CREATE VIRTUAL TABLE temp.live_vocab USING fts5vocab(audited, orchestration_v2_message_search, instance);
             CREATE VIRTUAL TABLE main.scratch_vocab USING fts5vocab(scratch_fts, instance);",
        )
        .map_err(|source| AuditError::Sqlite {
            operation: "create fts5vocab instance tables",
            source,
        })?;

    let vocab_count = compare_ordered_vocab_instances(harness)?;
    Ok((doc_count, vocab_count))
}

fn compare_ordered_rowids(harness: &Connection) -> Result<u64, AuditError> {
    let mut live_stmt = harness
        .prepare("SELECT rowid FROM audited.orchestration_v2_message_search ORDER BY rowid")
        .map_err(|source| AuditError::Sqlite {
            operation: "prepare live FTS5 rowids",
            source,
        })?;
    let mut scratch_stmt = harness
        .prepare("SELECT rowid FROM main.scratch_fts ORDER BY rowid")
        .map_err(|source| AuditError::Sqlite {
            operation: "prepare scratch FTS5 rowids",
            source,
        })?;

    let mut live_rows = live_stmt.query([]).map_err(|source| AuditError::Sqlite {
        operation: "query live FTS5 rowids",
        source,
    })?;
    let mut scratch_rows = scratch_stmt
        .query([])
        .map_err(|source| AuditError::Sqlite {
            operation: "query scratch FTS5 rowids",
            source,
        })?;

    let mut count = 0u64;
    loop {
        let live = live_rows
            .next()
            .map_err(|source| AuditError::Sqlite {
                operation: "step live FTS5 rowid",
                source,
            })?
            .map(|r| r.get::<_, i64>(0))
            .transpose()
            .map_err(|source| AuditError::Sqlite {
                operation: "decode live FTS5 rowid",
                source,
            })?;
        let scratch = scratch_rows
            .next()
            .map_err(|source| AuditError::Sqlite {
                operation: "step scratch FTS5 rowid",
                source,
            })?
            .map(|r| r.get::<_, i64>(0))
            .transpose()
            .map_err(|source| AuditError::Sqlite {
                operation: "decode scratch FTS5 rowid",
                source,
            })?;
        match (live, scratch) {
            (None, None) => break,
            (Some(a), Some(b)) if a == b => {
                count += 1;
            }
            (a, b) => {
                return Err(AuditError::FtsMismatch(format!(
                    "document rowid mismatch at ordinal {count}: live={a:?}, expected={b:?}"
                )));
            }
        }
    }
    Ok(count)
}

fn compare_ordered_vocab_instances(harness: &Connection) -> Result<u64, AuditError> {
    let mut live_stmt = harness
        .prepare("SELECT term, doc, col, offset FROM temp.live_vocab ORDER BY term, doc, col, offset")
        .map_err(|source| AuditError::Sqlite {
            operation: "prepare live fts5vocab query",
            source,
        })?;
    let mut scratch_stmt = harness
        .prepare(
            "SELECT term, doc, col, offset FROM main.scratch_vocab ORDER BY term, doc, col, offset",
        )
        .map_err(|source| AuditError::Sqlite {
            operation: "prepare scratch fts5vocab query",
            source,
        })?;

    let mut live_rows = live_stmt.query([]).map_err(|source| AuditError::Sqlite {
        operation: "query live fts5vocab",
        source,
    })?;
    let mut scratch_rows = scratch_stmt
        .query([])
        .map_err(|source| AuditError::Sqlite {
            operation: "query scratch fts5vocab",
            source,
        })?;

    let mut count = 0u64;
    loop {
        let live = live_rows
            .next()
            .map_err(|source| AuditError::Sqlite {
                operation: "step live fts5vocab",
                source,
            })?
            .map(|r| -> rusqlite::Result<(String, i64, String, i64)> {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .transpose()
            .map_err(|source| AuditError::Sqlite {
                operation: "decode live fts5vocab",
                source,
            })?;
        let scratch = scratch_rows
            .next()
            .map_err(|source| AuditError::Sqlite {
                operation: "step scratch fts5vocab",
                source,
            })?
            .map(|r| -> rusqlite::Result<(String, i64, String, i64)> {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .transpose()
            .map_err(|source| AuditError::Sqlite {
                operation: "decode scratch fts5vocab",
                source,
            })?;
        match (live, scratch) {
            (None, None) => break,
            (Some(a), Some(b)) if a == b => {
                count += 1;
            }
            (Some((_lt, ld, _lc, lo)), Some((_st, sd, _sc, so))) => {
                // Redact term text in error output: report only doc/offset coordinates.
                return Err(AuditError::FtsMismatch(format!(
                    "fts5vocab instance mismatch at ordinal {count}: live(doc={ld}, offset={lo}) != expected(doc={sd}, offset={so})"
                )));
            }
            (live_opt, scratch_opt) => {
                return Err(AuditError::FtsMismatch(format!(
                    "fts5vocab instance stream length mismatch at ordinal {count}: live_present={}, expected_present={}",
                    live_opt.is_some(),
                    scratch_opt.is_some()
                )));
            }
        }
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::{Storage, StorageConfig};
    use tempfile::TempDir;

    fn open_clean_db() -> (TempDir, PathBuf) {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("statev2.sqlite");
        {
            let storage = Storage::open(StorageConfig::file(&db_path).with_reader_count(0)).unwrap();
            // Checkpoint & switch to DELETE mode so we can verify zero sidecars on read-only open.
            storage
                .write_blocking(|conn| {
                    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;")?;
                    Ok::<_, crate::storage::StorageError>(())
                })
                .unwrap();
        }
        (dir, db_path)
    }

    #[test]
    fn audit_db_passes_clean_db_strictly_readonly_with_redacted_totals() {
        let (dir, db_path) = open_clean_db();

        // Populate realistic rows across messages (with curly apostrophes & search_text),
        // core_*, policy_outcome, composer_drafts, receipts, android share queue/revocations,
        // and P5 execution tables.
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
            conn.execute_batch(
                "INSERT INTO orchestration_v2_projection_threads
                   (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
                 VALUES
                   ('th-1', 'proj-1', 'T1', 'codex', 'full-access', 'default', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z', '{}'),
                   ('th-archived', 'proj-1', 'T2', 'codex', 'full-access', 'default', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z', '{}');
                 UPDATE orchestration_v2_projection_threads SET archived_at = '2026-12-27T00:01:00Z' WHERE thread_id = 'th-archived';
                 INSERT INTO orchestration_v2_projection_messages
                   (rowid, message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text)
                 VALUES
                   (10, 'm-1', 'th-1', 'user', 0, '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z', '{\"text\":\"secret user prompt won’t leak\"}', NULL),
                   (20, 'm-2', 'th-1', 'assistant', 0, '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z', '{\"text\":\"encoded\"}', 'readable résumé text'),
                   (30, 'm-3', 'th-archived', 'assistant', 0, '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z', '{\"text\":\"excluded archived\"}', NULL);
                 INSERT INTO core_objective (objective_id, requirements_version, current_revision_id, status, quota_budget_json)
                 VALUES ('obj-1', 'v1', 'rev-1', 'open', '{\"maxTokens\":1000}');
                 INSERT INTO core_work_item (work_item_id, objective_id, child_key, state, write_scope_json)
                 VALUES ('wi-1', 'obj-1', 'child-1', 'running', '{\"paths\":[\"src/\"]}');
                 INSERT INTO core_task (
                   task_id, work_item_id, role, model_route, effort_level, tier_class,
                   execution_profile_ref, state, lease_epoch, policy_pack_id, policy_version,
                   capability_snapshot_ref, permission_snapshot_ref
                 ) VALUES (
                   'task-1', 'wi-1', 'leaf', 'openai/astra', 'high', 'standard',
                   'prof-1', 'running', 1, 'pack-1', '1.0.0', 'cap-1', 'perm-1'
                 );
                 INSERT INTO policy_outcome (
                   outcome_id, task_id, objective_id, work_item_id, pack_id, pack_version,
                   model_route, outcome, evidence_ref, total_cost_usd_micros, cost_kind, created_at
                 ) VALUES (
                   'out-1', 'task-1', 'obj-1', 'wi-1', 'pack-1', '1.0.0',
                   'openai/astra', 'ok', 'ev-1', 4200, 'estimated', '2026-12-27T00:00:00Z'
                 );
                 INSERT INTO android_share_revoked_approvals (device_id, approval_id, expires_at)
                 VALUES ('dev-1', 'appr-1', 2000000);
                 INSERT INTO android_share_wait_queue (entry_id, device_id, thread_id, project_root, created_at, status)
                 VALUES ('ent-1', 'dev-1', 'th-1', '/repo', 1000, 'waiting');
                 INSERT INTO orchestration_v2_command_receipts
                   (command_id, thread_id, command_type, accepted_at, result_sequence, status)
                 VALUES ('cmd-1', 'th-1', 'thread.send', '2026-12-27T00:00:00Z', 1, 'accepted');
                 INSERT INTO composer_drafts (
                   draft_key, kind, environment_id, thread_id, updated_at_ms, origin_client_id, attachment_ids_json
                 ) VALUES ('thread:env-1:th-1', 'thread', 'env-1', 'th-1', 1000, 'cli-1', '[]');",
            )
            .unwrap();
        }

        let before_bytes = std::fs::read(&db_path).unwrap();
        let report = audit_database(&db_path).expect("clean DB audit must succeed");
        let after_bytes = std::fs::read(&db_path).unwrap();

        // Strictly read-only: file bytes identical and zero sidecars created.
        assert_eq!(before_bytes, after_bytes);
        assert!(!dir.path().join("statev2.sqlite-wal").exists());
        assert!(!dir.path().join("statev2.sqlite-shm").exists());

        assert_eq!(report.schema_fingerprint, SI1_FROZEN_SCHEMA_FINGERPRINT);
        assert_eq!(report.object_count, 298);
        assert!(report.quick_check_ok);
        assert!(report.foreign_key_check_ok);
        assert!(report.fts5_vocab_match);
        assert_eq!(report.fts5_doc_count, 2);
        assert!(report.fts5_vocab_instances > 10);

        // Redaction check: serialized report contains no message content or secret text.
        let json = serde_json::to_string(&report).unwrap();
        assert!(!json.contains("secret user prompt"));
        assert!(!json.contains("readable"));
    }

    #[test]
    fn audit_db_detects_fts5_position_drift_even_when_match_succeeds() {
        let (_dir, db_path) = open_clean_db();
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "INSERT INTO orchestration_v2_projection_threads
                   (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
                 VALUES ('th-1', 'proj-1', 'T1', 'codex', 'full-access', 'default', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z', '{}');
                 INSERT INTO orchestration_v2_projection_messages
                   (rowid, message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
                 VALUES (10, 'm-1', 'th-1', 'assistant', 0, '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z', '{\"text\":\"alpha needle omega\"}');",
            )
            .unwrap();
            // Tamper FTS5 directly so MATCH 'needle' still returns rowid 10, but at a different offset!
            conn.execute_batch(
                "DELETE FROM orchestration_v2_message_search WHERE rowid = 10;
                 INSERT INTO orchestration_v2_message_search (rowid, text) VALUES (10, 'needle alpha omega');",
            )
            .unwrap();
        }

        let err = audit_database(&db_path).unwrap_err();
        assert!(
            matches!(err, AuditError::FtsMismatch(_)),
            "expected FtsMismatch, got {err:?}"
        );
    }

    #[test]
    fn audit_db_fails_on_unknown_object_missing_trigger_malformed_json_and_fk_violation() {
        // 1. Unknown table.
        {
            let (_dir, db_path) = open_clean_db();
            let conn = Connection::open(&db_path).unwrap();
            conn.execute("CREATE TABLE rogue_table (id INTEGER PRIMARY KEY)", [])
                .unwrap();
            let err = audit_database(&db_path).unwrap_err();
            assert!(matches!(err, AuditError::UnknownObject { .. }));
            assert_eq!(err.exit_code(), 78);
        }

        // 2. Missing trigger.
        {
            let (_dir, db_path) = open_clean_db();
            let conn = Connection::open(&db_path).unwrap();
            conn.execute("DROP TRIGGER execution_run_inputs_immutable", [])
                .unwrap();
            let err = audit_database(&db_path).unwrap_err();
            assert!(matches!(err, AuditError::MissingObject { .. }));
            assert_eq!(err.exit_code(), 78);
        }

        // 3. Malformed JSON in execution_run_inputs.compiled_json & execution_run_revisions.delta_json.
        {
            let (_dir, db_path) = open_clean_db();
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "INSERT INTO execution_runs (
                   project_id, run_id, request_id, request_hash, environment_id, prepared_plan_id,
                   base_branch_ref, max_concurrency, status, revision, created_at, updated_at
                 ) VALUES (
                   'proj-1', 'run-1', 'req-1', 'hash', 'env-1', 'plan-1',
                   'main', 2, 'running', 1, '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z'
                 );
                 INSERT INTO execution_run_inputs (run_id, compiled_json, root_sha, workspace_root)
                 VALUES ('run-1', '{\"not\":\"a compiled plan\"}', 'abc', '/repo');",
            )
            .unwrap();
            let err = audit_database(&db_path).unwrap_err();
            assert!(
                matches!(err, AuditError::MalformedRow { ref table, ref column, .. } if table == "execution_run_inputs" && column == "compiled_json"),
                "unexpected err: {err:?}"
            );
        }

        // 4. Foreign key violation (inserted with PRAGMA foreign_keys = OFF).
        {
            let (_dir, db_path) = open_clean_db();
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA foreign_keys = OFF;
                 INSERT INTO execution_run_revisions (run_id, revision, delta_json)
                 VALUES ('dangling-run', 1, '{}');",
            )
            .unwrap();
            let err = audit_database(&db_path).unwrap_err();
            assert!(matches!(
                err,
                AuditError::ForeignKeyCheckFailed { violation_count: 1 }
            ));
        }

        // 5. CLI helper returns 0 on clean DB.
        {
            let (_dir, db_path) = open_clean_db();
            let code = run_audit_db_cli(&[
                "--db".to_string(),
                db_path.to_string_lossy().into_owned(),
                "--json".to_string(),
            ]);
            assert_eq!(code, 0);
        }
    }
}
