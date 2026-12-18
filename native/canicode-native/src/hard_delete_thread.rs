use anyhow::Result;
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Statement, ToSql, TransactionBehavior,
    config::DbConfig, params_from_iter,
};
use serde::{Deserialize, Deserializer, Serialize};
use std::{
    path::PathBuf,
    sync::LazyLock,
    thread,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HardDeleteThread {
    pub(crate) db_path: PathBuf,
    pub(crate) thread_id: String,
    pub(crate) prune_projection: String,
    pub(crate) schema_version: u32,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HardDeleteResult {
    removed: usize,
    invalid_ownership: bool,
    search_needs_scrub: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScrubSearch {
    pub(crate) db_path: PathBuf,
    #[serde(default)]
    pub(crate) allow_new_round: bool,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScrubSearchResult {
    pub(crate) done: bool,
    pub(crate) started_round: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Parameter {
    ThreadId,
    ThreadIds,
    ProviderSessionIds,
    PruneProjection,
    SchemaVersion,
}

struct Bindings<'a> {
    input: &'a HardDeleteThread,
    thread_ids: String,
    provider_session_ids: String,
}

#[derive(Deserialize)]
struct RecipeStatement {
    #[serde(deserialize_with = "sql_lines")]
    sql: String,
    #[serde(default)]
    params: Vec<Parameter>,
    #[serde(default)]
    counted: bool,
}

fn sql_lines<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    Ok(Vec::<String>::deserialize(deserializer)?.join("\n"))
}

impl RecipeStatement {
    fn params<'a>(&'a self, bindings: &'a Bindings<'a>) -> impl rusqlite::Params + 'a {
        params_from_iter(self.params.iter().map(|parameter| -> &dyn ToSql {
            match parameter {
                Parameter::ThreadId => &bindings.input.thread_id,
                Parameter::ThreadIds => &bindings.thread_ids,
                Parameter::ProviderSessionIds => &bindings.provider_session_ids,
                Parameter::PruneProjection => &bindings.input.prune_projection,
                Parameter::SchemaVersion => &bindings.input.schema_version,
            }
        }))
    }

    fn prepare<'a>(&self, connection: &'a Connection) -> rusqlite::Result<Statement<'a>> {
        connection.prepare(&self.sql)
    }

    fn execute(&self, connection: &Connection, bindings: &Bindings) -> rusqlite::Result<usize> {
        let mut statement = self.prepare(connection)?;
        let mut rows = statement.query(self.params(bindings))?;
        while rows.next()?.is_some() {}
        Ok(if self.counted {
            connection.changes() as usize
        } else {
            0
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Recipe {
    closure: RecipeStatement,
    retained: RecipeStatement,
    enable_secure_delete: RecipeStatement,
    search_exists: RecipeStatement,
    search_has_indexed_messages: RecipeStatement,
    search_has_pending_deletes: RecipeStatement,
    enable_secure_search: RecipeStatement,
    before_bindings: Vec<RecipeStatement>,
    remove_bindings: RecipeStatement,
    after_bindings: Vec<RecipeStatement>,
    merge_search_start: RecipeStatement,
    merge_search_continue: RecipeStatement,
}

static RECIPE: LazyLock<serde_json::Result<Recipe>> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../apps/server/src/persistence/Services/hard-delete-thread.json"
    ))
});

pub(crate) fn hard_delete(input: HardDeleteThread) -> Result<HardDeleteResult> {
    let recipe = RECIPE
        .as_ref()
        .map_err(|error| anyhow::anyhow!("{error}"))?;
    let mut connection = Connection::open_with_flags(
        input.db_path.canonicalize()?,
        OpenFlags::SQLITE_OPEN_READ_WRITE,
    )?;
    connection.busy_timeout(Duration::from_secs(5))?;
    connection.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
    connection.pragma_update(None, "wal_autocheckpoint", 0)?;
    connection.pragma_update(None, "foreign_keys", true)?;
    connection.pragma_update(None, "synchronous", "NORMAL")?;
    connection.pragma_update(None, "temp_store", "MEMORY")?;
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut bindings = Bindings {
        input: &input,
        thread_ids: String::new(),
        provider_session_ids: String::new(),
    };
    let closure = recipe
        .closure
        .prepare(&transaction)?
        .query_row(recipe.closure.params(&bindings), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, bool>(3)?,
            ))
        })
        .optional()?;
    let Some((ids, live, malformed, unsettled_launch)) = closure else {
        return Ok(HardDeleteResult::default());
    };
    if live > 0 || unsettled_launch {
        return Ok(HardDeleteResult::default());
    }
    if malformed > 0 {
        return Ok(HardDeleteResult {
            removed: 0,
            invalid_ownership: true,
            search_needs_scrub: false,
        });
    }
    bindings.thread_ids = ids;
    if recipe
        .retained
        .prepare(&transaction)?
        .exists(recipe.retained.params(&bindings))?
    {
        return Ok(HardDeleteResult::default());
    }

    recipe
        .enable_secure_delete
        .execute(&transaction, &bindings)?;
    let has_search = recipe.search_exists.prepare(&transaction)?.exists([])?;
    let search_needs_scrub = has_search
        && recipe
            .search_has_indexed_messages
            .prepare(&transaction)?
            .exists(recipe.search_has_indexed_messages.params(&bindings))?;
    if search_needs_scrub {
        recipe
            .enable_secure_search
            .execute(&transaction, &bindings)?;
    }
    let mut removed = 0;
    for statement in &recipe.before_bindings {
        removed += statement.execute(&transaction, &bindings)?;
    }
    let affected: Vec<String> = recipe
        .remove_bindings
        .prepare(&transaction)?
        .query_map(recipe.remove_bindings.params(&bindings), |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    removed += affected.len();
    bindings.provider_session_ids = serde_json::to_string(&affected)?;
    for statement in &recipe.after_bindings {
        removed += statement.execute(&transaction, &bindings)?;
    }
    transaction.commit()?;
    Ok(HardDeleteResult {
        removed,
        invalid_ownership: false,
        search_needs_scrub,
    })
}

const SCRUB_MAX_STEPS_PER_CALL: usize = 32;
const SCRUB_BUDGET_PER_CALL: Duration = Duration::from_millis(400);
const SCRUB_PAUSE_BETWEEN_STEPS: Duration = Duration::from_millis(2);

pub(crate) fn scrub_search(mut input: ScrubSearch) -> Result<ScrubSearchResult> {
    let recipe = RECIPE
        .as_ref()
        .map_err(|error| anyhow::anyhow!("{error}"))?;
    let mut connection = Connection::open_with_flags(
        input.db_path.canonicalize()?,
        OpenFlags::SQLITE_OPEN_READ_WRITE,
    )?;
    connection.busy_timeout(Duration::from_secs(5))?;
    connection.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
    connection.pragma_update(None, "wal_autocheckpoint", 0)?;
    connection.pragma_update(None, "synchronous", "NORMAL")?;
    connection.pragma_update(None, "temp_store", "MEMORY")?;
    connection.pragma_update(None, "secure_delete", true)?;
    if !recipe.search_exists.prepare(&connection)?.exists([])? {
        return Ok(ScrubSearchResult {
            done: true,
            started_round: false,
        });
    }
    let dummy = HardDeleteThread {
        db_path: PathBuf::new(),
        thread_id: String::new(),
        prune_projection: String::new(),
        schema_version: 0,
    };
    let empty_bindings = Bindings {
        input: &dummy,
        thread_ids: String::new(),
        provider_session_ids: String::new(),
    };
    let started_at = Instant::now();
    let mut started_round = false;
    let mut ensured_secure_search = false;
    for step in 0..SCRUB_MAX_STEPS_PER_CALL {
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !ensured_secure_search {
            recipe
                .enable_secure_search
                .execute(&transaction, &empty_bindings)?;
            ensured_secure_search = true;
        }
        let before = transaction.total_changes();
        recipe
            .merge_search_continue
            .execute(&transaction, &empty_bindings)?;
        let progressed = transaction.total_changes().saturating_sub(before) > 1;
        if progressed {
            transaction.commit()?;
        } else {
            let has_pending = recipe
                .search_has_pending_deletes
                .prepare(&transaction)?
                .exists([])?;
            if !has_pending {
                transaction.commit()?;
                return Ok(ScrubSearchResult {
                    done: true,
                    started_round,
                });
            }
            if !input.allow_new_round {
                transaction.commit()?;
                return Ok(ScrubSearchResult {
                    done: !started_round,
                    started_round,
                });
            }
            let before_start = transaction.total_changes();
            recipe
                .merge_search_start
                .execute(&transaction, &empty_bindings)?;
            let started = transaction.total_changes().saturating_sub(before_start) > 1;
            transaction.commit()?;
            if !started {
                return Ok(ScrubSearchResult {
                    done: true,
                    started_round,
                });
            }
            started_round = true;
            input.allow_new_round = false;
        }
        if step + 1 >= SCRUB_MAX_STEPS_PER_CALL || started_at.elapsed() >= SCRUB_BUDGET_PER_CALL {
            break;
        }
        thread::sleep(SCRUB_PAUSE_BETWEEN_STEPS);
    }
    Ok(ScrubSearchResult {
        done: false,
        started_round,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unsettled_descendant_launch_retains_parent_and_history() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let db_path = directory.path().join("state.sqlite");
        let db = Connection::open(&db_path)?;
        db.execute_batch(
            r#"CREATE TABLE orchestration_v2_projection_threads (
                thread_id TEXT PRIMARY KEY, deleted_at TEXT, payload_json TEXT, fork_run_ids_json TEXT
            );
            CREATE TABLE orchestration_v2_projection_subagents (thread_id TEXT, child_thread_id TEXT);
            CREATE TABLE orchestration_v2_thread_launch_workflows (thread_id TEXT, status TEXT);
            CREATE TABLE orchestration_events (stream_id TEXT);
            INSERT INTO orchestration_v2_projection_threads VALUES
                ('parent', 'deleted', '{}', NULL),
                ('child', 'deleted', '{"lineage":{"relationshipToParent":"subagent","parentThreadId":"parent"}}', NULL);
            INSERT INTO orchestration_v2_thread_launch_workflows VALUES ('child', 'running');
            INSERT INTO orchestration_events VALUES ('parent'), ('child');"#,
        )?;
        let result = hard_delete(HardDeleteThread {
            db_path,
            thread_id: "parent".into(),
            prune_projection: "event-log-pruned-through".into(),
            schema_version: 1,
        })?;
        assert_eq!(result.removed, 0);
        let history: i64 =
            db.query_row("SELECT count(*) FROM orchestration_events", [], |row| {
                row.get(0)
            })?;
        let threads: i64 = db.query_row(
            "SELECT count(*) FROM orchestration_v2_projection_threads",
            [],
            |row| row.get(0),
        )?;
        let launch: String = db.query_row(
            "SELECT status FROM orchestration_v2_thread_launch_workflows",
            [],
            |row| row.get(0),
        )?;
        assert_eq!((history, threads, launch.as_str()), (2, 2, "running"));
        Ok(())
    }
}
