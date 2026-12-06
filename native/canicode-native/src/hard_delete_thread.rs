use anyhow::Result;
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Statement, ToSql, TransactionBehavior,
    config::DbConfig, params_from_iter,
};
use serde::{Deserialize, Deserializer, Serialize};
use std::{path::PathBuf, sync::LazyLock, time::Duration};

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
    enable_secure_search: RecipeStatement,
    before_bindings: Vec<RecipeStatement>,
    remove_bindings: RecipeStatement,
    after_bindings: Vec<RecipeStatement>,
    optimize_search: RecipeStatement,
}

static RECIPE: LazyLock<serde_json::Result<Recipe>> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../apps/server/src/persistence/Services/hard-delete-thread.json"
    ))
});

pub(crate) fn hard_delete(input: HardDeleteThread) -> Result<HardDeleteResult> {
    let recipe = RECIPE.as_ref().map_err(|error| anyhow::anyhow!("{error}"))?;
    let mut connection =
        Connection::open_with_flags(input.db_path.canonicalize()?, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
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
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?))
        })
        .optional()?;
    let Some((ids, live, malformed)) = closure else {
        return Ok(HardDeleteResult::default());
    };
    if live > 0 {
        return Ok(HardDeleteResult::default());
    }
    if malformed > 0 {
        return Ok(HardDeleteResult {
            removed: 0,
            invalid_ownership: true,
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

    recipe.enable_secure_delete.execute(&transaction, &bindings)?;
    let has_search = recipe.search_exists.prepare(&transaction)?.exists([])?;
    if has_search {
        recipe.enable_secure_search.execute(&transaction, &bindings)?;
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
    if has_search {
        recipe.optimize_search.execute(&transaction, &bindings)?;
    }
    transaction.commit()?;
    Ok(HardDeleteResult {
        removed,
        invalid_ownership: false,
    })
}
