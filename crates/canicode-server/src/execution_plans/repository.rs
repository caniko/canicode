#![forbid(unsafe_code)]

//! SQLite persistence for `execution_plan_role_defaults` and `prepared_execution_plans`.

use canicode_protocol::execution_plans::{
    CompiledExecutionPlan, EXECUTION_PLANS_PAGE_LIMIT, ExecutionPlansListInput,
    ExecutionPlansListResult, ExecutionPlansSetDefaultsResult, ModelRolePins, PreparedPlan,
    PreparedPlanSummary,
};
use canicode_protocol::primitives::{
    EnvironmentId, IsoDateTime, PlanId, ProjectId, ThreadId, TrimmedNonEmptyString,
};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::storage::{Storage, StorageError};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExecutionPlanConflictReason {
    RolesRevision,
    RequestHash,
    Deleted,
    PlanId,
    ProjectId,
}

#[derive(Debug, Error)]
pub enum ExecutionPlansRepoError {
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("decode error: {0}")]
    Decode(String),
    #[error("execution plan conflict: {0:?}")]
    Conflict(ExecutionPlanConflictReason),
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredPayload {
    compiled: CompiledExecutionPlan,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_thread_id: Option<ThreadId>,
}

#[derive(Clone)]
pub struct ExecutionPlansRepository {
    storage: Storage,
}

impl ExecutionPlansRepository {
    pub fn new(storage: Storage) -> Self {
        Self { storage }
    }

    pub fn storage(&self) -> &Storage {
        &self.storage
    }

    pub async fn get_role_defaults(
        &self,
        project_id: &ProjectId,
    ) -> Result<ExecutionPlansSetDefaultsResult, ExecutionPlansRepoError> {
        let pid = project_id.as_str().to_owned();
        self.storage
            .read(move |conn| {
                let row: Option<(i64, String)> = conn
                    .query_row(
                        "SELECT revision, roles_json FROM execution_plan_role_defaults WHERE project_id = ?1",
                        params![pid],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                match row {
                    None => Ok(ExecutionPlansSetDefaultsResult {
                        roles_revision: 0,
                        defaults: ModelRolePins::default(),
                    }),
                    Some((revision, roles_json)) => {
                        let defaults: ModelRolePins = serde_json::from_str(&roles_json)?;
                        Ok(ExecutionPlansSetDefaultsResult {
                            roles_revision: revision as u64,
                            defaults,
                        })
                    }
                }
            })
            .await
    }

    pub async fn set_role_defaults_cas(
        &self,
        project_id: &ProjectId,
        expected_revision: u64,
        defaults: ModelRolePins,
        updated_at: &IsoDateTime,
    ) -> Result<ExecutionPlansSetDefaultsResult, ExecutionPlansRepoError> {
        let pid = project_id.as_str().to_owned();
        let roles_json = serde_json::to_string(&defaults)?;
        let ts = updated_at.as_str().to_owned();
        self.storage
            .write_tx(move |tx| {
                let rev: Option<i64> = if expected_revision == 0 {
                    tx.query_row(
                        "INSERT INTO execution_plan_role_defaults (project_id, revision, roles_json, updated_at)
                         VALUES (?1, 1, ?2, ?3)
                         ON CONFLICT (project_id) DO NOTHING
                         RETURNING revision",
                        params![pid, roles_json, ts],
                        |r| r.get(0),
                    )
                    .optional()?
                } else {
                    tx.query_row(
                        "UPDATE execution_plan_role_defaults
                         SET revision = revision + 1, roles_json = ?1, updated_at = ?2
                         WHERE project_id = ?3 AND revision = ?4
                         RETURNING revision",
                        params![roles_json, ts, pid, expected_revision as i64],
                        |r| r.get(0),
                    )
                    .optional()?
                };
                let Some(new_rev) = rev else {
                    return Err(ExecutionPlansRepoError::Conflict(
                        ExecutionPlanConflictReason::RolesRevision,
                    ));
                };
                Ok(ExecutionPlansSetDefaultsResult {
                    roles_revision: new_rev as u64,
                    defaults,
                })
            })
            .await
    }

    pub async fn get_prepared(
        &self,
        project_id: &ProjectId,
        plan_id: &PlanId,
    ) -> Result<Option<PreparedPlan>, ExecutionPlansRepoError> {
        let pid = project_id.as_str().to_owned();
        let plid = plan_id.as_str().to_owned();
        self.storage
            .read(move |conn| load_prepared(conn, &pid, &plid))
            .await
    }

    pub async fn find_by_request_id(
        &self,
        project_id: &ProjectId,
        request_id: &str,
    ) -> Result<Option<(PlanId, String, Option<String>)>, ExecutionPlansRepoError> {
        let pid = project_id.as_str().to_owned();
        let rid = request_id.to_owned();
        self.storage
            .read(move |conn| {
                let row: Option<(String, String, Option<String>)> = conn
                    .query_row(
                        "SELECT plan_id, request_hash, deleted_at
                         FROM prepared_execution_plans
                         WHERE project_id = ?1 AND request_id = ?2",
                        params![pid, rid],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()?;
                match row {
                    None => Ok(None),
                    Some((plan_id, request_hash, deleted_at)) => {
                        let plan_id = PlanId::new(plan_id)
                            .map_err(|e| ExecutionPlansRepoError::Decode(e.to_owned()))?;
                        Ok(Some((plan_id, request_hash, deleted_at)))
                    }
                }
            })
            .await
    }

    pub async fn insert_prepared_idempotent(
        &self,
        project_id: ProjectId,
        request_id: String,
        request_hash: String,
        expected_roles_revision: u64,
        plan: PreparedPlan,
    ) -> Result<PreparedPlan, ExecutionPlansRepoError> {
        let payload = serde_json::to_string(&StoredPayload {
            compiled: plan.compiled.clone(),
            source_thread_id: plan.source_thread_id.clone(),
        })?;
        self.storage
            .write_tx(move |tx| {
                let inserted: Option<String> = tx
                    .query_row(
                        "INSERT INTO prepared_execution_plans (
                            project_id, plan_id, request_id, request_hash, format_version, title,
                            source, compiled_json, prepared_at
                         )
                         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
                         WHERE ?10 = ?1
                           AND ?11 = ?12
                           AND COALESCE(
                               (SELECT revision FROM execution_plan_role_defaults WHERE project_id = ?1),
                               0
                           ) = ?12
                         ON CONFLICT DO NOTHING
                         RETURNING plan_id",
                        params![
                            project_id.as_str(),
                            plan.plan_id.as_str(),
                            request_id,
                            request_hash,
                            plan.compiled.version as i64,
                            plan.compiled.title.as_str(),
                            plan.source,
                            payload,
                            plan.created_at.as_str(),
                            plan.compiled.project_id.as_str(),
                            plan.compiled.roles_revision as i64,
                            expected_roles_revision as i64,
                        ],
                        |r| r.get(0),
                    )
                    .optional()?;
                if inserted.is_some() {
                    return Ok(plan);
                }

                let existing: Option<(String, String, String, String, String, Option<String>)> = tx
                    .query_row(
                        "SELECT plan_id, prepared_at, source, compiled_json, request_hash, deleted_at
                         FROM prepared_execution_plans
                         WHERE project_id = ?1 AND request_id = ?2",
                        params![project_id.as_str(), request_id],
                        |r| {
                            Ok((
                                r.get(0)?,
                                r.get(1)?,
                                r.get(2)?,
                                r.get(3)?,
                                r.get(4)?,
                                r.get(5)?,
                            ))
                        },
                    )
                    .optional()?;
                if let Some((plan_id, created_at, source, compiled_json, existing_hash, deleted_at)) =
                    existing
                {
                    if deleted_at.is_some() {
                        return Err(ExecutionPlansRepoError::Conflict(
                            ExecutionPlanConflictReason::Deleted,
                        ));
                    }
                    if existing_hash != request_hash {
                        return Err(ExecutionPlansRepoError::Conflict(
                            ExecutionPlanConflictReason::RequestHash,
                        ));
                    }
                    return decode_prepared(plan_id, created_at, source, compiled_json);
                }
                if plan.compiled.project_id != project_id {
                    return Err(ExecutionPlansRepoError::Conflict(
                        ExecutionPlanConflictReason::ProjectId,
                    ));
                }
                let collision: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM prepared_execution_plans WHERE project_id = ?1 AND plan_id = ?2",
                        params![project_id.as_str(), plan.plan_id.as_str()],
                        |r| r.get(0),
                    )
                    .optional()?;
                Err(ExecutionPlansRepoError::Conflict(if collision.is_some() {
                    ExecutionPlanConflictReason::PlanId
                } else {
                    ExecutionPlanConflictReason::RolesRevision
                }))
            })
            .await
    }

    pub async fn list_prepared(
        &self,
        input: ExecutionPlansListInput,
    ) -> Result<ExecutionPlansListResult, ExecutionPlansRepoError> {
        let size = input
            .limit
            .map(|l| l.get() as usize)
            .unwrap_or(EXECUTION_PLANS_PAGE_LIMIT)
            .clamp(1, EXECUTION_PLANS_PAGE_LIMIT);
        let pid = input.project_id.as_str().to_owned();
        let cursor = input.cursor.map(|c| c.as_str().to_owned());

        self.storage
            .read(move |conn| {
                let mut rows_out = Vec::new();
                if let Some(cur) = cursor {
                    let mut stmt = conn.prepare(
                        "SELECT plan_id, prepared_at, project_id, title,
                                json_extract(compiled_json, '$.compiled.environmentId'),
                                json_extract(compiled_json, '$.sourceThreadId'),
                                json_array_length(compiled_json, '$.compiled.threads')
                         FROM prepared_execution_plans
                         WHERE project_id = ?1 AND deleted_at IS NULL
                           AND (prepared_at, plan_id) < (
                               SELECT prepared_at, plan_id FROM prepared_execution_plans
                               WHERE project_id = ?1 AND plan_id = ?2
                           )
                         ORDER BY prepared_at DESC, plan_id DESC
                         LIMIT ?3",
                    )?;
                    let mut rows = stmt.query(params![pid, cur, (size + 1) as i64])?;
                    while let Some(r) = rows.next()? {
                        rows_out.push(decode_summary_row(r)?);
                    }
                } else {
                    let mut stmt = conn.prepare(
                        "SELECT plan_id, prepared_at, project_id, title,
                                json_extract(compiled_json, '$.compiled.environmentId'),
                                json_extract(compiled_json, '$.sourceThreadId'),
                                json_array_length(compiled_json, '$.compiled.threads')
                         FROM prepared_execution_plans
                         WHERE project_id = ?1 AND deleted_at IS NULL
                         ORDER BY prepared_at DESC, plan_id DESC
                         LIMIT ?2",
                    )?;
                    let mut rows = stmt.query(params![pid, (size + 1) as i64])?;
                    while let Some(r) = rows.next()? {
                        rows_out.push(decode_summary_row(r)?);
                    }
                }
                let has_more = rows_out.len() > size;
                rows_out.truncate(size);
                let next_cursor = if has_more {
                    rows_out
                        .last()
                        .and_then(|p| TrimmedNonEmptyString::new(p.plan_id.as_str()).ok())
                } else {
                    None
                };
                Ok(ExecutionPlansListResult {
                    plans: rows_out,
                    next_cursor,
                })
            })
            .await
    }

    /// Tombstones a prepared plan ONLY when no `execution_runs` row references `(project_id, plan_id)`.
    pub async fn delete_prepared(
        &self,
        project_id: &ProjectId,
        plan_id: &PlanId,
        deleted_at: &IsoDateTime,
    ) -> Result<bool, ExecutionPlansRepoError> {
        let pid = project_id.as_str().to_owned();
        let plid = plan_id.as_str().to_owned();
        let ts = deleted_at.as_str().to_owned();
        self.storage
            .write_tx(move |tx| {
                let deleted: Option<String> = tx
                    .query_row(
                        "UPDATE prepared_execution_plans
                         SET title = '', source = '', compiled_json = '', deleted_at = ?1
                         WHERE project_id = ?2 AND plan_id = ?3 AND deleted_at IS NULL
                           AND NOT EXISTS (
                               SELECT 1 FROM execution_runs
                               WHERE project_id = ?2 AND prepared_plan_id = ?3
                           )
                         RETURNING plan_id",
                        params![ts, pid, plid],
                        |r| r.get(0),
                    )
                    .optional()?;
                Ok(deleted.is_some())
            })
            .await
    }
}

fn load_prepared(
    conn: &rusqlite::Connection,
    project_id: &str,
    plan_id: &str,
) -> Result<Option<PreparedPlan>, ExecutionPlansRepoError> {
    let row: Option<(String, String, String, String)> = conn
        .query_row(
            "SELECT plan_id, prepared_at, source, compiled_json
             FROM prepared_execution_plans
             WHERE project_id = ?1 AND plan_id = ?2 AND deleted_at IS NULL",
            params![project_id, plan_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    match row {
        None => Ok(None),
        Some((plan_id, created_at, source, compiled_json)) => {
            Ok(Some(decode_prepared(plan_id, created_at, source, compiled_json)?))
        }
    }
}

fn decode_prepared(
    plan_id: String,
    created_at: String,
    source: String,
    compiled_json: String,
) -> Result<PreparedPlan, ExecutionPlansRepoError> {
    let stored: StoredPayload = serde_json::from_str(&compiled_json)?;
    Ok(PreparedPlan {
        plan_id: PlanId::new(plan_id)
            .map_err(|e| ExecutionPlansRepoError::Decode(e.to_owned()))?,
        created_at: IsoDateTime::new(created_at)
            .map_err(|e| ExecutionPlansRepoError::Decode(e.to_owned()))?,
        source_thread_id: stored.source_thread_id,
        source,
        compiled: stored.compiled,
    })
}

fn decode_summary_row(
    row: &rusqlite::Row<'_>,
) -> Result<PreparedPlanSummary, ExecutionPlansRepoError> {
    let plan_id: String = row.get(0)?;
    let created_at: String = row.get(1)?;
    let project_id: String = row.get(2)?;
    let title: String = row.get(3)?;
    let environment_id: String = row.get(4)?;
    let source_thread_id: Option<String> = row.get(5)?;
    let thread_count: i64 = row.get(6)?;

    Ok(PreparedPlanSummary {
        plan_id: PlanId::new(plan_id)
            .map_err(|e| ExecutionPlansRepoError::Decode(e.to_owned()))?,
        created_at: IsoDateTime::new(created_at)
            .map_err(|e| ExecutionPlansRepoError::Decode(e.to_owned()))?,
        source_thread_id: source_thread_id
            .map(ThreadId::new)
            .transpose()
            .map_err(|e| ExecutionPlansRepoError::Decode(e.to_owned()))?,
        environment_id: EnvironmentId::new(environment_id)
            .map_err(|e| ExecutionPlansRepoError::Decode(e.to_owned()))?,
        project_id: ProjectId::new(project_id)
            .map_err(|e| ExecutionPlansRepoError::Decode(e.to_owned()))?,
        title: TrimmedNonEmptyString::new(title)
            .map_err(|e| ExecutionPlansRepoError::Decode(e.to_owned()))?,
        thread_count: thread_count.max(0) as u64,
    })
}
