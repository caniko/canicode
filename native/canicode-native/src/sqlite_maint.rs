use crate::hard_delete_thread::{HardDeleteResult, HardDeleteThread, hard_delete};
use anyhow::{Context as _, Result, bail};
use piying::{
    Actor,
    message::{Context, Message},
};
use rusqlite::{Connection, ErrorCode, OpenFlags, TransactionBehavior, config::DbConfig};
use serde::{Deserialize, Serialize};
use std::{io::ErrorKind, path::PathBuf, time::Duration};

#[derive(Actor, Default)]
pub struct SqliteMaintActor;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeDeleted {
    pub database: PathBuf,
    pub thread_ids: Option<Vec<String>>,
    #[serde(default = "default_pages")]
    pub vacuum_pages: u32,
    #[serde(default)]
    pub checkpoint: Checkpoint,
    pub max_wal_checkpoint_bytes: Option<u64>,
}

fn default_pages() -> u32 {
    256
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Checkpoint {
    #[default]
    Passive,
    Truncate,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeResult {
    #[serde(rename = "purgedThreadIds")]
    pub thread_ids: Vec<String>,
    pub deleted_rows: u64,
    pub deleted_events: usize,
    pub deleted_messages: usize,
    pub deleted_turn_items: usize,
    pub deleted_subagents: usize,
    pub deleted_threads: usize,
    pub checkpoint_deferred: bool,
    pub requires_offline_vacuum: bool,
    pub wal_checkpointed: bool,
    pub vacuumed: bool,
    pub checkpoint: Option<CheckpointResult>,
    pub maintenance_error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointResult {
    pub busy: bool,
    pub log_frames: i64,
    pub checkpointed_frames: i64,
}

impl Message<PurgeDeleted> for SqliteMaintActor {
    type Reply = Result<PurgeResult>;
    async fn handle(
        &mut self,
        msg: PurgeDeleted,
        _: &mut Context<Self, Self::Reply>,
    ) -> Self::Reply {
        tokio::task::spawn_blocking(move || purge(msg)).await?
    }
}

impl Message<HardDeleteThread> for SqliteMaintActor {
    type Reply = Result<HardDeleteResult>;

    async fn handle(
        &mut self,
        msg: HardDeleteThread,
        _: &mut Context<Self, Self::Reply>,
    ) -> Self::Reply {
        tokio::task::spawn_blocking(move || hard_delete(msg)).await?
    }
}

pub struct Vacuum(pub PathBuf);

impl Message<Vacuum> for SqliteMaintActor {
    type Reply = Result<()>;
    async fn handle(
        &mut self,
        msg: Vacuum,
        _: &mut Context<Self, Self::Reply>,
    ) -> Self::Reply {
        tokio::task::spawn_blocking(move || vacuum(msg.0)).await?
    }
}

fn vacuum(database: PathBuf) -> Result<()> {
    let conn = Connection::open_with_flags(database.canonicalize()?, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
    conn.pragma_update(None, "wal_autocheckpoint", 0)?;
    let mode: i64 = conn.pragma_query_value(None, "auto_vacuum", |row| row.get(0))?;
    if mode == 2 {
        let mut statement = conn.prepare("PRAGMA incremental_vacuum(256)")?;
        let mut rows = statement.query([])?;
        while rows.next()?.is_some() {}
    }
    Ok(())
}

const REQUIRED: &[&str] = &[
    "orchestration_v2_projection_messages",
    "orchestration_v2_projection_turn_items",
    "orchestration_v2_projection_threads",
];
const OPTIONAL: &[&str] = &[
    "orchestration_v2_turn_item_positions",
    "orchestration_v2_projection_runs",
    "orchestration_v2_projection_run_attempts",
    "orchestration_v2_projection_nodes",
    "orchestration_v2_projection_provider_sessions",
    "orchestration_v2_projection_provider_threads",
    "orchestration_v2_projection_provider_turns",
    "orchestration_v2_projection_provider_session_bindings",
    "orchestration_v2_projection_runtime_requests",
    "orchestration_v2_events",
    "orchestration_v2_projection_plans",
    "orchestration_v2_projection_checkpoint_scopes",
    "orchestration_v2_projection_checkpoints",
    "orchestration_v2_projection_context_handoffs",
    "orchestration_v2_command_receipts",
];
const THREAD_SET: &str = "(SELECT thread_id FROM temp.canicode_purge_threads)";
const DEFAULT_MAX_WAL_CHECKPOINT_BYTES: u64 = 64 * 1024 * 1024;
const CLEANABLE_EFFECTS: &str = "('succeeded', 'cancelled')";
const SETTLED_LAUNCHES: &str = "('completed', 'succeeded', 'cancelled')";

fn has_table(conn: &Connection, table: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        [table],
        |row| row.get(0),
    )
}

fn purge(input: PurgeDeleted) -> Result<PurgeResult> {
    let database = input.database.canonicalize()?;
    let mut conn = Connection::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.pragma_update(None, "foreign_keys", true)?;
    let auto_vacuum = conn.pragma_query_value(None, "auto_vacuum", |row| row.get::<_, i64>(0))?;
    let requires_offline_vacuum = auto_vacuum == 0
        && conn.pragma_query_value(None, "page_count", |row| row.get::<_, i64>(0))? > 0;
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
    conn.pragma_update(None, "wal_autocheckpoint", 0)?;
    let journal: String = conn.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
    if !journal.eq_ignore_ascii_case("wal") {
        bail!("SQLite database refused WAL mode ({journal})");
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TEMP TABLE canicode_purge_seed(thread_id TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID;
         CREATE TEMP TABLE canicode_purge_threads(thread_id TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID;",
    )?;
    if let Some(ids) = input.thread_ids {
        let mut insert = tx.prepare(
            "INSERT OR IGNORE INTO temp.canicode_purge_seed
             SELECT thread_id FROM orchestration_v2_projection_threads
             WHERE thread_id = ?1 AND deleted_at IS NOT NULL",
        )?;
        for id in ids {
            insert.execute([id])?;
        }
    } else {
        tx.execute("INSERT INTO temp.canicode_purge_seed SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL", [])?;
    }
    let has_fork_run_ids = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM pragma_table_info('orchestration_v2_projection_threads')
                        WHERE name = 'fork_run_ids_json')",
        [],
        |row| row.get::<_, bool>(0),
    )?;
    let run_references = if has_fork_run_ids {
        "UNION ALL
         SELECT fork.thread_id, run.thread_id
         FROM orchestration_v2_projection_threads fork
         JOIN json_each(CASE WHEN json_valid(fork.fork_run_ids_json)
                             THEN fork.fork_run_ids_json END) borrowed
         JOIN orchestration_v2_projection_runs run ON run.run_id = borrowed.value
         WHERE borrowed.type = 'text'"
    } else {
        ""
    };
    tx.execute_batch(&format!(
        "INSERT INTO temp.canicode_purge_threads
         WITH RECURSIVE
         threads AS MATERIALIZED (
           SELECT thread_id, deleted_at, CASE WHEN json_valid(payload_json) THEN payload_json END AS payload
           FROM orchestration_v2_projection_threads
         ),
         lineage AS MATERIALIZED (
           SELECT thread_id, json_extract(payload, '$.lineage.relationshipToParent') AS relationship,
                  json_extract(payload, '$.lineage.parentThreadId') AS parent,
                  json_extract(payload, '$.lineage.rootThreadId') AS root,
                  json_extract(payload, '$.forkedFrom.type') AS fork_type,
                  json_extract(payload, '$.forkedFrom.threadId') AS fork_source
           FROM threads
         ),
         dependencies(reader, source) AS (
           SELECT thread_id, fork_source FROM lineage WHERE fork_type = 'run'
           UNION ALL SELECT thread_id, parent FROM lineage WHERE relationship IS NOT 'subagent'
           UNION ALL SELECT thread_id, root FROM lineage WHERE relationship IS NOT 'subagent'
           UNION ALL
           SELECT target_thread_id, source_thread_id FROM orchestration_v2_projection_context_transfers
           WHERE type = 'merge_back' AND status = 'pending'
           UNION ALL
           SELECT thread_id, child_thread_id FROM orchestration_v2_projection_subagents
           WHERE status IN ('idle', 'pending', 'running', 'waiting')
           {run_references}
         ),
         protected(thread_id) AS (
           SELECT thread_id FROM threads WHERE deleted_at IS NULL
           UNION SELECT thread_id FROM orchestration_v2_effect_outbox WHERE status NOT IN {CLEANABLE_EFFECTS}
           UNION SELECT thread_id FROM orchestration_v2_thread_launch_workflows WHERE status NOT IN {SETTLED_LAUNCHES}
           UNION
           SELECT source FROM protected JOIN dependencies ON reader = protected.thread_id
           WHERE typeof(source) = 'text'
         ),
         ownership(parent, child) AS (
           SELECT thread_id, child_thread_id FROM orchestration_v2_projection_subagents
           WHERE child_thread_id IS NOT NULL
           UNION ALL SELECT parent, thread_id FROM lineage WHERE relationship = 'subagent'
         ),
         eligible(thread_id) AS (
           SELECT thread_id FROM threads WHERE deleted_at IS NOT NULL
           EXCEPT SELECT thread_id FROM protected
         ),
         descendants(thread_id) AS (
           SELECT eligible.thread_id FROM eligible JOIN temp.canicode_purge_seed USING (thread_id)
           UNION
           SELECT child FROM descendants JOIN ownership ON parent = descendants.thread_id
           JOIN eligible ON eligible.thread_id = child
         )
         SELECT thread_id FROM descendants;"
    ))?;
    let thread_ids = tx
        .prepare("SELECT thread_id FROM temp.canicode_purge_threads ORDER BY thread_id")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let mut deleted_events = tx.execute(&format!("DELETE FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id IN {THREAD_SET}"), [])?;
    let deleted_subagents = tx.execute(&format!("DELETE FROM orchestration_v2_projection_subagents WHERE thread_id IN {THREAD_SET} OR child_thread_id IN {THREAD_SET}"), [])?;
    let mut deleted_rows = deleted_events + deleted_subagents;
    for (table, settled) in [
        ("orchestration_v2_effect_outbox", CLEANABLE_EFFECTS),
        ("orchestration_v2_thread_launch_workflows", SETTLED_LAUNCHES),
    ] {
        deleted_rows += tx.execute(
            &format!("DELETE FROM {table} WHERE thread_id IN {THREAD_SET} AND status IN {settled}"),
            [],
        )?;
    }
    deleted_rows += tx.execute(
        &format!(
            "DELETE FROM orchestration_v2_projection_context_transfers
             WHERE source_thread_id IN {THREAD_SET} OR target_thread_id IN {THREAD_SET}"
        ),
        [],
    )?;
    let (mut deleted_messages, mut deleted_turn_items, mut deleted_threads) = (0, 0, 0);
    for &table in OPTIONAL.iter().chain(REQUIRED) {
        if OPTIONAL.contains(&table) && !has_table(&tx, table)? {
            continue;
        }
        let deleted = tx
            .execute(
                &format!("DELETE FROM {table} WHERE thread_id IN {THREAD_SET}"),
                [],
            )
            .with_context(|| format!("purging {table}"))?;
        deleted_rows += deleted;
        match table {
            "orchestration_v2_events" => deleted_events += deleted,
            "orchestration_v2_projection_messages" => deleted_messages = deleted,
            "orchestration_v2_projection_turn_items" => deleted_turn_items = deleted,
            "orchestration_v2_projection_threads" => deleted_threads = deleted,
            _ => {}
        }
    }
    tx.commit()?;

    let mut vacuumed = false;
    let maintenance = || -> Result<Option<CheckpointResult>> {
        let pages = input.vacuum_pages.min(4096);
        if pages > 0 && auto_vacuum == 2 {
            conn.execute_batch(&format!("PRAGMA incremental_vacuum({pages})"))?;
            vacuumed = true;
        }
        conn.busy_timeout(Duration::ZERO)?;
        checkpoint_bounded(
            &conn,
            database,
            input.max_wal_checkpoint_bytes.unwrap_or(DEFAULT_MAX_WAL_CHECKPOINT_BYTES),
            input.checkpoint,
        )
    };
    let (checkpoint, maintenance_error) = match maintenance() {
        Ok(result) => (result, None),
        Err(err) => (None, Some(err.to_string())),
    };
    let wal_checkpointed = checkpoint
        .as_ref()
        .is_some_and(|result| !result.busy && result.log_frames == result.checkpointed_frames);
    Ok(PurgeResult {
        thread_ids,
        deleted_rows: deleted_rows as u64,
        deleted_events,
        deleted_messages,
        deleted_turn_items,
        deleted_subagents,
        deleted_threads,
        checkpoint_deferred: checkpoint.is_none() && maintenance_error.is_none(),
        requires_offline_vacuum,
        wal_checkpointed,
        vacuumed,
        checkpoint,
        maintenance_error,
    })
}

fn checkpoint_bounded(
    conn: &Connection,
    database: PathBuf,
    cap: u64,
    mode: Checkpoint,
) -> Result<Option<CheckpointResult>> {
    // The purge already opened WAL in NORMAL mode. Entering EXCLUSIVE now retains
    // the database lock across transactions but still permits switching back.
    conn.pragma_update(Some("main"), "locking_mode", "EXCLUSIVE")?;
    let checkpoint = (|| -> Result<Option<CheckpointResult>> {
        match conn.execute_batch("BEGIN IMMEDIATE; COMMIT") {
            Ok(()) => {}
            Err(err) if err.sqlite_error_code() == Some(ErrorCode::DatabaseBusy) => return Ok(None),
            Err(err) => return Err(err.into()),
        }
        let mut wal = database.into_os_string();
        wal.push("-wal");
        let wal_size = match std::fs::metadata(wal) {
            Ok(metadata) => metadata.len(),
            Err(err) if err.kind() == ErrorKind::NotFound => 0,
            Err(err) => return Err(err).context("reading SQLite WAL size"),
        };
        if wal_size > cap {
            return Ok(None);
        }
        let mode = match mode {
            Checkpoint::Passive => "PASSIVE",
            Checkpoint::Truncate => "TRUNCATE",
        };
        Ok(Some(conn.query_row(&format!("PRAGMA main.wal_checkpoint({mode})"), [], |row| {
            Ok(CheckpointResult {
                busy: row.get::<_, i64>(0)? != 0,
                log_frames: row.get(1)?,
                checkpointed_frames: row.get(2)?,
            })
        })?))
    })();
    conn.pragma_update(Some("main"), "locking_mode", "NORMAL")?;
    if !conn.is_autocommit() {
        conn.execute_batch("ROLLBACK")?;
    }
    // NORMAL releases retained locks when the next database transaction ends.
    match conn.query_row("PRAGMA main.page_count", [], |_| Ok(())) {
        Ok(()) => {}
        Err(err) if err.sqlite_error_code() == Some(ErrorCode::DatabaseBusy) && matches!(checkpoint, Ok(None)) => {}
        Err(err) => return Err(err.into()),
    }
    checkpoint
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create_schema(db: &Connection) -> Result<Vec<&'static str>> {
        let migrations = [
            include_str!(
                "../../../apps/server/src/persistence/Migrations/001_OrchestrationEvents.ts"
            ),
            include_str!("../../../apps/server/src/persistence/Migrations/055_OrchestrationV2.ts"),
            include_str!(
                "../../../apps/server/src/persistence/Migrations/OrchestrationV2/Foundation.ts"
            ),
            include_str!(
                "../../../apps/server/src/persistence/Migrations/OrchestrationV2/Subagents.ts"
            ),
            include_str!(
                "../../../apps/server/src/persistence/Migrations/OrchestrationV2/ProviderSessionBindings.ts"
            ),
            include_str!(
                "../../../apps/server/src/persistence/Migrations/OrchestrationV2/ThreadLaunchWorkflows.ts"
            ),
        ];
        let tables = [
            REQUIRED,
            OPTIONAL,
            &[
                "orchestration_events",
                "orchestration_v2_projection_subagents",
                "orchestration_v2_effect_outbox",
                "orchestration_v2_thread_launch_workflows",
                "orchestration_v2_projection_context_transfers",
            ],
        ]
        .concat();
        for table in &tables {
            let schema = migrations
                .iter()
                .flat_map(|migration| migration.split('`'))
                .find(|sql| {
                    sql.trim_start()
                        .strip_prefix("CREATE TABLE ")
                        .is_some_and(|s| {
                            s.strip_prefix("IF NOT EXISTS ")
                                .unwrap_or(s)
                                .starts_with(&format!("{table} ("))
                        })
                })
                .with_context(|| format!("missing fixture schema {table}"))?;
            db.execute_batch(schema)?;
        }
        db.execute_batch("ALTER TABLE orchestration_v2_projection_threads ADD COLUMN fork_run_ids_json TEXT")?;
        Ok(tables)
    }

    #[test]
    fn purge_crosses_only_owned_edges_and_preserves_live_sibling() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let database = dir.path().join("state.sqlite");
        let db = Connection::open(&database)?;
        db.pragma_update(None, "auto_vacuum", "INCREMENTAL")?;
        let tables = create_schema(&db)?;
        let subagents = "orchestration_v2_projection_subagents";
        for table in tables.iter().filter(|table| {
            !matches!(**table, "orchestration_v2_effect_outbox" |
                "orchestration_v2_thread_launch_workflows" | "orchestration_v2_projection_context_transfers")
        }) {
            let mut columns = db.prepare(&format!("PRAGMA table_info({table})"))?;
            let columns = columns
                .query_map([], |row| {
                    Ok((row.get::<_, String>(1)?, row.get::<_, String>(2)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for id in ["parent", "child", "grandchild", "root-child", "live"] {
                let mut values = Vec::new();
                let mut names = Vec::new();
                for (column, ty) in &columns {
                    if column == "sequence" {
                        continue;
                    }
                    names.push(column.as_str());
                    let value = match column.as_str() {
                        "deleted_at" if id == "live" => rusqlite::types::Value::Null,
                        "child_thread_id" if id == "parent" => "child".to_owned().into(),
                        "child_thread_id" => rusqlite::types::Value::Null,
                        "aggregate_kind" => "thread".to_owned().into(),
                        "payload_json" if id == "grandchild" => {
                            r#"{"lineage":{"relationshipToParent":"subagent","parentThreadId":"child"}}"#.to_owned().into()
                        }
                        "payload_json" if id == "root-child" => {
                            r#"{"lineage":{"relationshipToParent":"subagent","parentThreadId":"fork","rootThreadId":"parent"}}"#.to_owned().into()
                        }
                        "payload_json" if id == "live" => "malformed".to_owned().into(),
                        "payload_json" => "{}".to_owned().into(),
                        _ if ty == "INTEGER" => 1.into(),
                        _ => id.to_owned().into(),
                    };
                    values.push(value);
                }
                let markers = vec!["?"; names.len()].join(",");
                db.execute(
                    &format!(
                        "INSERT INTO {table} ({}) VALUES ({markers})",
                        names.join(",")
                    ),
                    rusqlite::params_from_iter(values),
                )?;
            }
        }
        db.execute("INSERT INTO orchestration_events(event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json) VALUES ('other-kind', 'project', 'parent', 1, 'x', 'x', 'x', '{}', '{}')", [])?;
        db.execute(
            &format!(
                "UPDATE {subagents} SET child_thread_id = 'grandchild' WHERE thread_id = 'live'"
            ),
            [],
        )?;
        db.execute(&format!("INSERT INTO {subagents}(subagent_id,thread_id,parent_node_id,provider,origin,status,updated_at,payload_json) VALUES ('live-sibling','live','n','p','o','s','t','{{}}')"), [])?;
        let migration = include_str!(
            "../../../apps/server/src/persistence/Migrations/069_ThreadMessageSearch.ts"
        );
        let fts = migration
            .split_once("CREATE VIRTUAL TABLE")
            .unwrap()
            .1
            .split_once('`')
            .unwrap()
            .0;
        let index = include_str!("../../../apps/server/src/orchestration-v2/messageSearchIndex.ts");
        let delete_trigger = index
            .split_once("CREATE TRIGGER orchestration_v2_message_search_delete")
            .unwrap()
            .1
            .split_once('`')
            .unwrap()
            .0;
        db.execute_batch(&format!("CREATE VIRTUAL TABLE {fts}; CREATE TRIGGER orchestration_v2_message_search_delete{delete_trigger};"))?;
        db.execute_batch(
            "UPDATE orchestration_v2_projection_messages SET streaming = 0;
            INSERT INTO orchestration_v2_message_search(rowid, text)
            SELECT rowid, thread_id || ' sentinel' FROM orchestration_v2_projection_messages;",
        )?;
        let result = purge(PurgeDeleted {
            database,
            thread_ids: Some(vec!["parent".into(), "live".into(), "missing".into()]),
            vacuum_pages: 16,
            checkpoint: Checkpoint::Passive,
            max_wal_checkpoint_bytes: None,
        })?;
        assert_eq!(
            result.thread_ids,
            ["child", "grandchild", "parent"]
        );
        assert!(result.maintenance_error.is_none());
        assert!(!result.requires_offline_vacuum);
        assert!(result.wal_checkpointed);
        assert!(!result.checkpoint_deferred);
        for table in tables {
            let predicate = if table == "orchestration_events" {
                "aggregate_kind = 'thread' AND stream_id = 'live'"
            } else {
                "thread_id = 'live'"
            };
            if matches!(table, "orchestration_v2_effect_outbox" |
                "orchestration_v2_thread_launch_workflows" | "orchestration_v2_projection_context_transfers") {
                continue;
            }
            let counts = db.query_row(
                &format!("SELECT count(*), sum({predicate}) FROM {table}"),
                [],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            )?;
            assert_eq!(
                counts,
                (
                    if table == "orchestration_events" {
                        3
                    } else {
                        2
                    },
                    1
                ),
                "{table}"
            );
        }
        assert_eq!(db.query_row("SELECT count(*) FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH 'sentinel'", [], |row| row.get::<_, i64>(0))?, 2);
        assert_eq!(db.query_row("SELECT count(*) FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH 'live'", [], |row| row.get::<_, i64>(0))?, 1);
        Ok(())
    }

    #[test]
    fn purge_keeps_borrowed_history_and_unsettled_work_and_bounds_checkpoint() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let database = dir.path().join("state.sqlite");
        let db = Connection::open(&database)?;
        db.pragma_update(None, "auto_vacuum", "NONE")?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        create_schema(&db)?;
        db.execute_batch(
            r#"WITH fixture(id, deleted, payload, runs) AS (VALUES
              ('purge', 'deleted', '{}', NULL),
              ('independent', 'deleted', '{"lineage":{"relationshipToParent":"fork","parentThreadId":"purge"}}', NULL),
              ('fork-child', 'deleted', '{"lineage":{"relationshipToParent":"subagent","parentThreadId":"independent","rootThreadId":"purge"}}', NULL),
              ('untyped', 'deleted', '{"lineage":{"rootThreadId":"purge"}}', NULL),
              ('source', 'deleted', '{}', NULL),
              ('middle', 'deleted', '{"forkedFrom":{"type":"run","threadId":"source"}}', NULL),
              ('live-fork', NULL, '{"lineage":{"relationshipToParent":"fork","parentThreadId":"middle","rootThreadId":"root"}}', '["borrowed"]'),
              ('root', 'deleted', '{}', NULL),
              ('borrowed-owner', 'deleted', '{}', NULL),
              ('merge-source', 'deleted', '{}', NULL),
              ('live-target', NULL, '{}', NULL),
              ('active-child', 'deleted', '{}', NULL),
              ('active-effect', 'deleted', '{}', NULL),
              ('failed-effect', 'deleted', '{}', NULL),
              ('active-launch', 'deleted', '{}', NULL))
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
               created_at, updated_at, deleted_at, payload_json, fork_run_ids_json)
            SELECT id, 'project', id, 'provider', 'runtime', 'mode', 'now', 'now', deleted, payload, runs FROM fixture;
            INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
            VALUES ('borrowed', 'borrowed-owner', 1, 'provider', 'completed', 'now', '{}');
            INSERT INTO orchestration_v2_projection_subagents
              (subagent_id, thread_id, child_thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
            VALUES ('task', 'live-target', 'active-child', 'node', 'provider', 'origin', 'waiting', 'now', '{}');
            INSERT INTO orchestration_v2_projection_context_transfers
              (context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at, payload_json)
            VALUES ('pending-merge', 'merge-source', 'live-target', 'merge_back', 'pending', 'now', '{}'),
                   ('source-endpoint', 'purge', 'live-target', 'merge_back', 'completed', 'now', '{}'),
                   ('target-endpoint', 'live-target', 'purge', 'merge_back', 'pending', 'now', '{}');
            INSERT INTO orchestration_v2_effect_outbox
              (effect_id, command_id, thread_id, effect_type, payload_json, status, available_at, created_at, updated_at)
            VALUES ('waiting', 'cmd', 'active-effect', 'provider-turn.start', '{}', 'pending', 'later', 'now', 'now'),
                   ('running', 'cmd', 'active-effect', 'provider-turn.start', '{}', 'running', 'now', 'now', 'now'),
                   ('failed-cleanup', 'cmd', 'failed-effect', 'thread-delete.cleanup', '{}', 'failed', 'now', 'now', 'now'),
                   ('settled', 'cmd', 'purge', 'provider-turn.start', '{}', 'succeeded', 'now', 'now', 'now');
            INSERT INTO orchestration_v2_thread_launch_workflows
              (command_id, thread_id, project_id, status, title, created_at, updated_at)
            VALUES ('active', 'active-launch', 'project', 'running', 'active', 'now', 'now'),
                   ('settled', 'purge', 'project', 'completed', 'settled', 'now', 'now');"#,
        )?;
        db.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
        drop(db);
        let result = purge(PurgeDeleted {
            database: database.clone(),
            thread_ids: Some(
                ["purge", "source", "middle", "root", "borrowed-owner", "merge-source",
                 "live-target", "active-child", "active-effect", "failed-effect", "active-launch"]
                    .map(str::to_owned).into(),
            ),
            vacuum_pages: 16,
            checkpoint: Checkpoint::Truncate,
            max_wal_checkpoint_bytes: Some(0),
        })?;
        assert_eq!(result.thread_ids, ["purge"]);
        assert!(result.maintenance_error.is_none());
        assert!(result.requires_offline_vacuum);
        assert!(!result.vacuumed);
        assert!(result.checkpoint_deferred);
        assert!(!result.wal_checkpointed);
        assert!(result.checkpoint.is_none());
        assert!(std::fs::metadata(database.with_extension("sqlite-wal"))?.len() > 0);
        let db = Connection::open(database)?;
        for (table, remaining) in [
            ("orchestration_v2_effect_outbox", 3),
            ("orchestration_v2_thread_launch_workflows", 1),
            ("orchestration_v2_projection_context_transfers", 1),
        ] {
            let count: i64 = db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row.get(0))?;
            assert_eq!(count, remaining, "{table}");
        }
        assert_eq!(db.query_row(
            "SELECT status FROM orchestration_v2_effect_outbox JOIN orchestration_v2_projection_threads USING (thread_id) WHERE effect_id = 'failed-cleanup'",
            [],
            |row| row.get::<_, String>(0),
        )?, "failed");
        assert!(db.query_row(
            "SELECT EXISTS(SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = 'fork-child')",
            [],
            |row| row.get::<_, bool>(0),
        )?);
        Ok(())
    }

    #[test]
    fn only_populated_none_requires_offline_vacuum() -> Result<()> {
        let dir = tempfile::tempdir()?;
        for (mode, code, offline) in [("NONE", 0, true), ("FULL", 1, false)] {
            let database = dir.path().join(mode);
            let db = Connection::open(&database)?;
            db.pragma_update(None, "auto_vacuum", mode)?;
            create_schema(&db)?;
            let result = purge(PurgeDeleted {
                database,
                thread_ids: None,
                vacuum_pages: 16,
                checkpoint: Checkpoint::Passive,
                max_wal_checkpoint_bytes: None,
            })?;
            assert_eq!(result.requires_offline_vacuum, offline);
            assert!(!result.vacuumed);
            assert_eq!(db.pragma_query_value(None, "auto_vacuum", |row| row.get::<_, i64>(0))?, code);
        }
        Ok(())
    }

    #[test]
    fn checkpoint_defers_for_busy_writer_then_releases_lock_after_success() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let database = dir.path().join("checkpoint.sqlite");
        let db = Connection::open(&database)?;
        db.execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE test(value INTEGER)")?;
        db.busy_timeout(Duration::ZERO)?;
        let other = Connection::open(&database)?;
        other.busy_timeout(Duration::ZERO)?;
        other.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
        other.execute_batch("BEGIN IMMEDIATE; INSERT INTO test VALUES(1)")?;
        assert!(checkpoint_bounded(&db, database.clone(), u64::MAX, Checkpoint::Truncate)?.is_none());
        other.execute_batch("COMMIT")?;
        // A live WAL connection can still hold a shared database lock after COMMIT.
        drop(other);
        let result = checkpoint_bounded(&db, database.clone(), u64::MAX, Checkpoint::Truncate)?
            .context("checkpoint deferred without a writer")?;
        assert!(!result.busy);
        assert_eq!(std::fs::metadata(database.with_extension("sqlite-wal"))?.len(), 0);
        let other = Connection::open(database)?;
        other.busy_timeout(Duration::ZERO)?;
        other.execute("INSERT INTO test VALUES(2)", [])?;
        Ok(())
    }
}
