#![forbid(unsafe_code)]

//! Immutable run inputs and revisioned SQLite state. Each successful CAS writes one
//! delta with the affected entries. Audit sequence numbers are independent of revisions.

#[cfg(test)]
#[path = "repository_tests.rs"]
mod tests;

use std::collections::{BTreeMap, BTreeSet};

use canicode_protocol::execution_plans::{
    CompiledExecutionPlan, CompiledRunPlan, DeclaredPhase, EXECUTION_PLANS_PAGE_LIMIT,
    ExternalGateSpec, PageLimit25, RepoAccessMode, RepositoryBinding,
};
use canicode_protocol::execution_runs::{
    self as wire, ApprovalReceipt, ExternalGateResolution, PhaseRuntimeState,
};
use canicode_protocol::p5::{
    ExecutionMaxConcurrency, ExecutionNodeStatus, ExecutionRun, ExecutionRunAuditEventRecord,
    ExecutionRunInputRecord, ExecutionRunNodeState, ExecutionRunStatus,
    ExecutionRunSummary, ExecutionRunsEventsResult, ExecutionRunsListResult, FixCyclesUsed,
};
use canicode_protocol::primitives::{
    CanonicalAbsPath, EnvironmentId, ExecutionRunId, GitCommitSha, GitRefName, IsoDateTime,
    PlanThreadId, ProjectId, TrimmedNonEmptyString,
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::de::DeserializeOwned;
use thiserror::Error;

use crate::storage::{Storage, StorageError};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExecutionRunConflictReason {
    RequestHash,
    RunId,
    Revision,
    PlanThreadId,
    Phase,
    Receipt,
    Gate,
}

#[derive(Debug, Error)]
pub enum ExecutionRunsRepoError {
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("decode error: {0}")]
    Decode(String),
    #[error("execution run conflict: {0:?}")]
    Conflict(ExecutionRunConflictReason),
    #[error("execution run not found: {0}")]
    NotFound(String),
    #[error("afterRevision {requested} is ahead of current revision {current}")]
    FutureRevision { requested: u64, current: u64 },
    #[error("missing revision delta(s) between afterRevision {requested} and current revision {current} (first missing: {missing})")]
    RevisionGap {
        requested: u64,
        current: u64,
        missing: u64,
    },
}

#[derive(Clone, Debug)]
pub struct CreateRunAtomicInput {
    pub project_id: ProjectId,
    pub run_id: ExecutionRunId,
    pub request_id: TrimmedNonEmptyString,
    pub request_hash: String,
    pub environment_id: EnvironmentId,
    pub prepared_plan_id: TrimmedNonEmptyString,
    pub base_branch_ref: GitRefName,
    pub max_concurrency: ExecutionMaxConcurrency,
    pub compiled: CompiledExecutionPlan,
    pub root_sha: GitCommitSha,
    pub workspace_root: CanonicalAbsPath,
    pub created_at: IsoDateTime,
}

#[derive(Clone, Debug, Default)]
pub struct RunBindings {
    pub repositories: Vec<RepositoryBinding>,
    pub root_shas: BTreeMap<String, GitCommitSha>,
    pub declared_phases: Vec<DeclaredPhase>,
    pub external_gates: Vec<ExternalGateSpec>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredRunInputs {
    pub record: wire::ExecutionRunInputRecord,
    pub root_shas: BTreeMap<String, GitCommitSha>,
}

#[derive(Clone, Debug)]
pub struct CreateRunAtomicOutput {
    pub run: ExecutionRun,
    pub created: bool,
}

#[derive(Clone, Debug)]
pub struct RevisionTransitionInput {
    pub project_id: ProjectId,
    pub run_id: ExecutionRunId,
    pub expected_revision: u64,
    pub next_status: ExecutionRunStatus,
    pub changed_nodes: Vec<ExecutionRunNodeState>,
    pub updated_at: IsoDateTime,
    pub completed_at: Option<IsoDateTime>,
    /// Optional independent audit log entries to append into `execution_run_events` in the same tx.
    pub audit_events: Vec<(String, serde_json::Value)>,
}

#[derive(Clone, Debug)]
pub struct RevisionTransitionOutput {
    pub run: ExecutionRun,
    pub delta: ExecutionRunsEventsResult,
}

#[derive(Clone, Debug)]
pub struct ReceiptInvalidation {
    pub receipt_id: String,
    pub reason: String,
}

#[derive(Clone, Debug)]
pub struct TransitionMutations {
    pub project_id: ProjectId,
    pub run_id: ExecutionRunId,
    pub next_status: ExecutionRunStatus,
    pub changed_nodes: Vec<wire::ExecutionRunNodeState>,
    pub phase_states: Vec<PhaseRuntimeState>,
    pub approval_receipts: Vec<ApprovalReceipt>,
    pub receipt_invalidations: Vec<ReceiptInvalidation>,
    pub external_gates: Vec<ExternalGateResolution>,
    pub updated_at: IsoDateTime,
    pub completed_at: Option<IsoDateTime>,
    pub audit_events: Vec<(String, serde_json::Value)>,
}

#[derive(Clone, Debug)]
pub enum ReplayResult {
    Deltas(Vec<wire::ExecutionRunsEventsResult>),
    SnapshotRequired {
        /// First retained delta, or the next revision if all deltas were pruned.
        earliest_available_revision: u64,
        current_revision: u64,
        full_snapshot: wire::ExecutionRun,
    },
}

#[derive(Clone, Debug)]
pub struct EventsReplayResult {
    pub current_revision: u64,
    pub events: Vec<ExecutionRunsEventsResult>,
}

pub fn pending_node_state(plan_thread_id: PlanThreadId) -> ExecutionRunNodeState {
    ExecutionRunNodeState {
        plan_thread_id,
        status: ExecutionNodeStatus::Pending,
        attempt: 0,
        fix_cycles_used: FixCyclesUsed::new(0).expect("0 <= 2"),
        runtime_thread_id: None,
        reviewer_thread_id: None,
        worktree_path: None,
        base_ref_sha: None,
        head_commit_sha: None,
        peak_tokens_observed: 0,
        handoffs: Vec::new(),
        diff_violations: Vec::new(),
        blocking_reason: None,
        started_at: None,
        completed_at: None,
    }
}

pub fn run_summary(run: &ExecutionRun) -> ExecutionRunSummary {
    ExecutionRunSummary {
        id: run.id.clone(),
        environment_id: run.environment_id.clone(),
        project_id: run.project_id.clone(),
        prepared_plan_id: run.prepared_plan_id.clone(),
        base_branch_ref: run.base_branch_ref.clone(),
        max_concurrency: run.max_concurrency,
        status: run.status,
        revision: run.revision,
        created_at: run.created_at.clone(),
        updated_at: run.updated_at.clone(),
        completed_at: run.completed_at.clone(),
        node_count: run.nodes.len() as u64,
    }
}

#[derive(Clone)]
pub struct ExecutionRunsRepository {
    storage: Storage,
}

impl ExecutionRunsRepository {
    pub fn new(storage: Storage) -> Self {
        Self { storage }
    }

    pub fn storage(&self) -> &Storage {
        &self.storage
    }

    /// Atomically creates `execution_runs` (`revision = 0`), `execution_run_nodes`,
    /// immutable `execution_run_inputs(run_id, compiled_json, root_sha, workspace_root)`,
    /// and a `run.started` audit event in `execution_run_events`.
    ///
    /// Replaying the same `(project_id, request_id, request_hash)` returns the existing run
    /// with `created = false`.
    pub async fn create_run_idempotent(
        &self,
        input: CreateRunAtomicInput,
    ) -> Result<CreateRunAtomicOutput, ExecutionRunsRepoError> {
        self.create_run_with_inputs(input, RunBindings::default()).await
    }

    pub async fn create_run_with_inputs(
        &self,
        input: CreateRunAtomicInput,
        bindings: RunBindings,
    ) -> Result<CreateRunAtomicOutput, ExecutionRunsRepoError> {
        let compiled = CompiledRunPlan {
            plan: input.compiled,
            repositories: bindings.repositories,
            declared_phases: bindings.declared_phases,
            phase_barrier_policy: Default::default(),
            external_gates: bindings.external_gates,
        };
        let mut nodes_map: BTreeMap<PlanThreadId, ExecutionRunNodeState> = BTreeMap::new();
        for thread in &compiled.plan.threads {
            if nodes_map.contains_key(&thread.id) {
                return Err(ExecutionRunsRepoError::Conflict(
                    ExecutionRunConflictReason::PlanThreadId,
                ));
            }
            nodes_map.insert(thread.id.clone(), pending_node_state(thread.id.clone()));
        }
        compiled.validate().map_err(decode_error)?;
        validate_roots(&compiled.repositories, &bindings.root_shas)?;
        let default_v1 = is_default_v1_single_workspace(
            &input.workspace_root,
            &input.root_sha,
            &compiled,
            &bindings.root_shas,
        );
        let compiled_json = if default_v1 {
            serde_json::to_string(&compiled.plan)?
        } else {
            serde_json::to_string(&compiled)?
        };
        let audit_payload = serde_json::json!({
            "rootSha": input.root_sha.as_str(),
            "preparedPlanId": input.prepared_plan_id.as_str(),
            "maxConcurrency": input.max_concurrency.get(),
        })
        .to_string();
        self.storage
            .write_tx(move |tx| {
                let inserted: Option<String> = tx
                    .query_row(
                        "INSERT INTO execution_runs (
                            project_id, run_id, request_id, request_hash, environment_id,
                            prepared_plan_id, base_branch_ref, max_concurrency, status, revision,
                            created_at, updated_at, completed_at
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'running', 0, ?9, ?9, NULL)
                         ON CONFLICT DO NOTHING
                         RETURNING run_id",
                        params![
                            input.project_id.as_str(),
                            input.run_id.as_str(),
                            input.request_id.as_str(),
                            input.request_hash,
                            input.environment_id.as_str(),
                            input.prepared_plan_id.as_str(),
                            input.base_branch_ref.as_str(),
                            i64::from(input.max_concurrency.get()),
                            input.created_at.as_str(),
                        ],
                        |r| r.get(0),
                    )
                    .optional()?;

                if inserted.is_none() {
                    let existing: Option<(String, String)> = tx
                        .query_row(
                            "SELECT run_id, request_hash
                             FROM execution_runs
                             WHERE project_id = ?1 AND request_id = ?2",
                            params![input.project_id.as_str(), input.request_id.as_str()],
                            |r| Ok((r.get(0)?, r.get(1)?)),
                        )
                        .optional()?;
                    let Some((existing_run_id, existing_hash)) = existing else {
                        return Err(ExecutionRunsRepoError::Conflict(
                            ExecutionRunConflictReason::RunId,
                        ));
                    };
                    if existing_hash != input.request_hash {
                        return Err(ExecutionRunsRepoError::Conflict(
                            ExecutionRunConflictReason::RequestHash,
                        ));
                    }
                    let run = load_run(tx, input.project_id.as_str(), &existing_run_id)?
                        .ok_or_else(|| ExecutionRunsRepoError::NotFound(existing_run_id))?;
                    return Ok(CreateRunAtomicOutput {
                        run,
                        created: false,
                    });
                }

                let rid = input.run_id.as_str();
                let root = input.root_sha.as_str();
                let workspace = input.workspace_root.as_str();
                tx.execute(
                    "INSERT INTO execution_run_inputs (run_id, compiled_json, root_sha, workspace_root)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![rid, compiled_json, root, workspace],
                )?;
                if !default_v1 && !compiled.repositories.is_empty() {
                    tx.execute(
                        "INSERT INTO run_ext_inputs (run_id, repo_bindings_json, root_shas_json)
                         VALUES (?1, ?2, ?3)",
                        params![
                            rid,
                            serde_json::to_string(&compiled.repositories)?,
                            serde_json::to_string(&bindings.root_shas)?,
                        ],
                    )?;
                }
                for phase in &compiled.declared_phases {
                    let ordinal = i64::try_from(phase.ordinal)
                        .map_err(|_| decode_error("phase ordinal exceeds SQLite integer range"))?;
                    let total = u32::try_from(phase.thread_ids.len())
                        .map_err(|_| decode_error("too many threads in phase"))?;
                    tx.execute(
                        "INSERT INTO run_ext_phase_states
                         (run_id, phase_id, ordinal, status, approved_threads, total_threads,
                          unconfirmed_stop_threads_json, updated_at)
                         VALUES (?1, ?2, ?3, 'pending', 0, ?4, '[]', ?5)",
                        params![rid, phase.phase_id, ordinal, total, input.created_at.as_str()],
                    )?;
                }
                for gate in &compiled.external_gates {
                    tx.execute(
                        "INSERT INTO run_ext_external_gates
                         (run_id, gate_id, label, kind, human_only, required_by_threads_json)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        params![
                            rid, gate.gate_id, gate.label, enum_name(gate.kind)?, gate.human_only,
                            serde_json::to_string(&gate.required_by_threads)?,
                        ],
                    )?;
                }

                for (tid, node) in &nodes_map {
                    let state_json = serde_json::to_string(node)?;
                    tx.execute(
                        "INSERT INTO execution_run_nodes (run_id, plan_thread_id, state_json)
                         VALUES (?1, ?2, ?3)",
                        params![input.run_id.as_str(), tid.as_str(), state_json],
                    )?;
                }

                // Independent append-only audit log entry.
                tx.execute(
                    "INSERT INTO execution_run_events (run_id, type, payload_json, created_at)
                     VALUES (?1, 'run.started', ?2, ?3)",
                    params![input.run_id.as_str(), audit_payload, input.created_at.as_str()],
                )?;

                let run = ExecutionRun {
                    id: input.run_id,
                    environment_id: input.environment_id,
                    project_id: input.project_id,
                    prepared_plan_id: input.prepared_plan_id,
                    base_branch_ref: input.base_branch_ref,
                    max_concurrency: input.max_concurrency,
                    status: ExecutionRunStatus::Running,
                    revision: 0,
                    created_at: input.created_at.clone(),
                    updated_at: input.created_at,
                    completed_at: None,
                    nodes: nodes_map,
                };

                Ok(CreateRunAtomicOutput { run, created: true })
            })
            .await
    }

    /// Reads the immutable `execution_run_inputs` snapshot (`compiled_json`, `root_sha`,
    /// `workspace_root`) persisted at `start`.
    pub async fn get_run_inputs(
        &self,
        run_id: &ExecutionRunId,
    ) -> Result<Option<ExecutionRunInputRecord>, ExecutionRunsRepoError> {
        let rid = run_id.as_str().to_owned();
        self.storage
            .read(move |conn| {
                let row: Option<(String, String, String)> = conn
                    .query_row(
                        "SELECT compiled_json, root_sha, workspace_root
                         FROM execution_run_inputs
                         WHERE run_id = ?1",
                        params![rid],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()?;
                match row {
                    None => Ok(None),
                    Some((compiled_json, root_sha, workspace_root)) => {
                        let compiled: CompiledExecutionPlan =
                            serde_json::from_str(&compiled_json)?;
                        Ok(Some(ExecutionRunInputRecord {
                            run_id: ExecutionRunId::new(rid)
                                .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
                            compiled,
                            root_sha: GitCommitSha::new(root_sha)
                                .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
                            workspace_root: CanonicalAbsPath::new(workspace_root)
                                .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
                        }))
                    }
                }
            })
            .await
    }

    pub async fn get_stored_inputs(
        &self,
        run_id: &ExecutionRunId,
    ) -> Result<Option<StoredRunInputs>, ExecutionRunsRepoError> {
        let id = run_id.clone();
        self.storage.read(move |conn| load_inputs(conn, id)).await
    }

    pub async fn has_phase_states(
        &self,
        run_id: &ExecutionRunId,
    ) -> Result<bool, ExecutionRunsRepoError> {
        let rid = run_id.as_str().to_owned();
        self.storage
            .read(move |conn| {
                let exists: bool = conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM run_ext_phase_states WHERE run_id = ?1)",
                    params![rid],
                    |r| r.get(0),
                )?;
                Ok(exists)
            })
            .await
    }
    pub async fn get_run_snapshot(
        &self,
        project_id: &ProjectId,
        run_id: &ExecutionRunId,
    ) -> Result<Option<wire::ExecutionRun>, ExecutionRunsRepoError> {
        let pid = project_id.clone();
        let rid = run_id.clone();
        self.storage
            .read(move |conn| {
                let tx = conn.unchecked_transaction()?;
                load_summary(&tx, Some(pid.as_str()), rid.as_str())?
                    .map(|summary| load_snapshot(&tx, summary))
                    .transpose()
            })
            .await
    }

    pub async fn get_run(
        &self,
        project_id: &ProjectId,
        run_id: &ExecutionRunId,
    ) -> Result<Option<ExecutionRun>, ExecutionRunsRepoError> {
        let pid = project_id.as_str().to_owned();
        let rid = run_id.as_str().to_owned();
        self.storage
            .read(move |conn| {
                let tx = conn.unchecked_transaction()?;
                load_run(&tx, &pid, &rid)
            })
            .await
    }

    pub async fn list_runs(
        &self,
        project_id: &ProjectId,
        cursor: Option<TrimmedNonEmptyString>,
        limit: Option<PageLimit25>,
    ) -> Result<ExecutionRunsListResult, ExecutionRunsRepoError> {
        let size = limit
            .map(|l| l.get() as usize)
            .unwrap_or(EXECUTION_PLANS_PAGE_LIMIT)
            .clamp(1, EXECUTION_PLANS_PAGE_LIMIT);
        let pid = project_id.as_str().to_owned();
        let cursor_str = cursor.map(|c| c.as_str().to_owned());

        self.storage
            .read(move |conn| {
                let mut rows_out = Vec::new();
                if let Some(cur) = cursor_str {
                    let mut stmt = conn.prepare(
                        "SELECT run_id, project_id, environment_id, prepared_plan_id,
                                base_branch_ref, max_concurrency, status, revision,
                                created_at, updated_at, completed_at,
                                (SELECT COUNT(*) FROM execution_run_nodes WHERE run_id = execution_runs.run_id)
                         FROM execution_runs
                         WHERE project_id = ?1
                           AND (created_at, run_id) < (
                               SELECT created_at, run_id FROM execution_runs
                               WHERE project_id = ?1 AND run_id = ?2
                           )
                         ORDER BY created_at DESC, run_id DESC
                         LIMIT ?3",
                    )?;
                    let mut rows = stmt.query(params![pid, cur, (size + 1) as i64])?;
                    while let Some(r) = rows.next()? {
                        rows_out.push(decode_summary_row(r)?);
                    }
                } else {
                    let mut stmt = conn.prepare(
                        "SELECT run_id, project_id, environment_id, prepared_plan_id,
                                base_branch_ref, max_concurrency, status, revision,
                                created_at, updated_at, completed_at,
                                (SELECT COUNT(*) FROM execution_run_nodes WHERE run_id = execution_runs.run_id)
                         FROM execution_runs
                         WHERE project_id = ?1
                         ORDER BY created_at DESC, run_id DESC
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
                        .and_then(|r| TrimmedNonEmptyString::new(r.id.as_str()).ok())
                } else {
                    None
                };
                Ok(ExecutionRunsListResult {
                    runs: rows_out,
                    next_cursor,
                })
            })
            .await
    }

    pub async fn commit_transition(
        &self,
        expected_revision: u64,
        mutations: TransitionMutations,
    ) -> Result<wire::ExecutionRunsEventsResult, ExecutionRunsRepoError> {
        self.storage
            .write_tx(move |tx| commit_transition_tx(tx, expected_revision, mutations, NodeFormat::Extended))
            .await
    }

    pub async fn apply_revision_transition(
        &self,
        input: RevisionTransitionInput,
    ) -> Result<RevisionTransitionOutput, ExecutionRunsRepoError> {
        let mutations = TransitionMutations {
            project_id: input.project_id,
            run_id: input.run_id,
            next_status: input.next_status,
            changed_nodes: input
                .changed_nodes
                .into_iter()
                .map(|node| wire::ExecutionRunNodeState {
                    node,
                    repo_worktrees: BTreeMap::new(),
                    repo_candidate_shas: BTreeMap::new(),
                    verification_records: Vec::new(),
                })
                .collect(),
            phase_states: Vec::new(),
            approval_receipts: Vec::new(),
            receipt_invalidations: Vec::new(),
            external_gates: Vec::new(),
            updated_at: input.updated_at,
            completed_at: input.completed_at,
            audit_events: input.audit_events,
        };
        self.storage
            .write_tx(move |tx| {
                let delta = commit_transition_tx(tx, input.expected_revision, mutations, NodeFormat::P5)?;
                let run = load_legacy_run(tx, delta.run.clone())?;
                let delta = ExecutionRunsEventsResult {
                    run: delta.run,
                    changed_nodes: delta.changed_nodes.into_iter().map(|state| state.node).collect(),
                };
                Ok(RevisionTransitionOutput { run, delta })
            })
            .await
    }

    pub async fn read_revisions_since(
        &self,
        run_id: &ExecutionRunId,
        after_revision: u64,
    ) -> Result<ReplayResult, ExecutionRunsRepoError> {
        let id = run_id.clone();
        self.storage
            .read(move |conn| replay(conn, &id, after_revision))
            .await
    }

    /// Reads Option B revision events for `executionRuns.events`:
    /// - `after_revision == None`: returns one full snapshot (`changed_nodes` = all nodes at
    ///   current revision)
    /// - `after_revision == Some(r)`:
    ///   - if `r > current_revision` -> `FutureRevision` error
    ///   - if `r == current_revision` -> empty events slice
    ///   - if `r < current_revision` -> contiguous deltas `(r + 1)..=current_revision` from
    ///     `execution_run_revisions` (failing closed with `RevisionGap` if any revision is absent)
    ///
    /// NEVER uses `execution_run_events.seq` as `afterRevision`.
    pub async fn read_revision_events(
        &self,
        project_id: &ProjectId,
        run_id: &ExecutionRunId,
        after_revision: Option<u64>,
    ) -> Result<EventsReplayResult, ExecutionRunsRepoError> {
        let pid = project_id.as_str().to_owned();
        let rid = run_id.as_str().to_owned();
        self.storage
            .read(move |conn| {
                let tx = conn.unchecked_transaction()?;
                let summary = load_summary(&tx, Some(&pid), &rid)?
                    .ok_or_else(|| ExecutionRunsRepoError::NotFound(rid.clone()))?;
                let current_revision = summary.revision;

                let Some(cursor) = after_revision else {
                    let nodes = load_nodes(&tx, &rid, |state| state.node)?;
                    let snapshot = ExecutionRunsEventsResult {
                        run: summary,
                        changed_nodes: nodes.into_values().collect(),
                    };
                    snapshot
                        .validate()
                        .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?;
                    return Ok(EventsReplayResult {
                        current_revision,
                        events: vec![snapshot],
                    });
                };

                let events = read_deltas(&tx, &summary, cursor, |delta: &ExecutionRunsEventsResult| {
                    &delta.run
                })?;
                Ok(EventsReplayResult {
                    current_revision,
                    events,
                })
            })
            .await
    }

    /// Appends an independent audit log row into `execution_run_events` without altering
    /// `execution_runs.revision` or `execution_run_revisions`.
    pub async fn append_audit_event(
        &self,
        run_id: &ExecutionRunId,
        event_type: impl Into<String>,
        payload: serde_json::Value,
        created_at: &IsoDateTime,
    ) -> Result<i64, ExecutionRunsRepoError> {
        let rid = run_id.as_str().to_owned();
        let etype = event_type.into();
        let payload_json = serde_json::to_string(&payload)?;
        let ts = created_at.as_str().to_owned();
        self.storage
            .write_tx(move |tx| {
                let seq: i64 = tx.query_row(
                    "INSERT INTO execution_run_events (run_id, type, payload_json, created_at)
                     VALUES (?1, ?2, ?3, ?4)
                     RETURNING seq",
                    params![rid, etype, payload_json, ts],
                    |r| r.get(0),
                )?;
                Ok(seq)
            })
            .await
    }

    /// Reads the independent audit log (`execution_run_events`) strictly by audit `seq`.
    pub async fn list_audit_events(
        &self,
        run_id: &ExecutionRunId,
    ) -> Result<Vec<ExecutionRunAuditEventRecord>, ExecutionRunsRepoError> {
        let rid = run_id.as_str().to_owned();
        self.storage
            .read(move |conn| {
                let mut stmt = conn.prepare(
                    "SELECT seq, run_id, type, payload_json, created_at
                     FROM execution_run_events
                     WHERE run_id = ?1
                     ORDER BY seq ASC",
                )?;
                let mut rows = stmt.query(params![rid])?;
                let mut out = Vec::new();
                while let Some(r) = rows.next()? {
                    let seq: i64 = r.get(0)?;
                    let run_id: String = r.get(1)?;
                    let etype: String = r.get(2)?;
                    let payload_json: String = r.get(3)?;
                    let created_at: String = r.get(4)?;
                    out.push(ExecutionRunAuditEventRecord {
                        seq,
                        run_id: ExecutionRunId::new(run_id)
                            .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
                        event_type: TrimmedNonEmptyString::new(etype)
                            .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
                        payload: serde_json::from_str(&payload_json)?,
                        created_at: IsoDateTime::new(created_at)
                            .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
                    });
                }
                Ok(out)
            })
            .await
    }

    pub(super) async fn has_pending_stop(&self, run_id: &ExecutionRunId) -> Result<bool, ExecutionRunsRepoError> {
        let run_id = run_id.as_str().to_owned();
        self.storage.read(move |conn| {
            let tx = conn.unchecked_transaction()?;
            if tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM run_ext_phase_states
                               WHERE run_id = ?1 AND status = 'halted_unconfirmed_stop')",
                [&run_id], |row| row.get::<_, bool>(0),
            )? {
                return Ok(true);
            }
            Ok(tx.query_row(
                "SELECT (SELECT type FROM execution_run_events
                         WHERE run_id = ?1 AND type IN ('run.stop_pending', 'run.stop_confirmed')
                         ORDER BY seq DESC LIMIT 1) IS 'run.stop_pending'",
                [run_id], |row| row.get(0),
            )?)
        }).await
    }

    /// Returns all runs needing startup reconciliation (`running`, `paused`, unconfirmed cancel/stop).
    pub async fn list_runs_needing_recovery(
        &self,
    ) -> Result<Vec<(ProjectId, ExecutionRunId)>, ExecutionRunsRepoError> {
        self.storage
            .read(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT project_id, run_id
                     FROM execution_runs
                     WHERE status IN ('running', 'paused')
                        OR (status = 'cancelled' AND NOT EXISTS (
                            SELECT 1 FROM execution_run_events e
                            WHERE e.run_id = execution_runs.run_id AND e.type = 'run.stopped'
                        ))
                        OR (status = 'failed' AND (
                            SELECT type FROM execution_run_events e
                            WHERE e.run_id = execution_runs.run_id AND type IN ('run.stop_pending', 'run.stop_confirmed')
                            ORDER BY seq DESC LIMIT 1
                        ) = 'run.stop_pending')
                        OR EXISTS (SELECT 1 FROM run_ext_phase_states p
                                   WHERE p.run_id = execution_runs.run_id AND p.status = 'halted_unconfirmed_stop')
                     ORDER BY created_at ASC, run_id ASC"
                )?;
                let mut rows = stmt.query([])?;
                let mut out = Vec::new();
                while let Some(r) = rows.next()? {
                    let pid: String = r.get(0)?;
                    let rid: String = r.get(1)?;
                    out.push((
                        ProjectId::new(pid)
                            .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
                        ExecutionRunId::new(rid)
                            .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
                    ));
                }
                Ok(out)
            })
            .await
    }
}

fn run_status_str(status: ExecutionRunStatus) -> &'static str {
    match status {
        ExecutionRunStatus::Running => "running",
        ExecutionRunStatus::Paused => "paused",
        ExecutionRunStatus::Completed => "completed",
        ExecutionRunStatus::Failed => "failed",
        ExecutionRunStatus::Cancelled => "cancelled",
    }
}

fn parse_run_status(raw: &str) -> Result<ExecutionRunStatus, ExecutionRunsRepoError> {
    match raw {
        "running" => Ok(ExecutionRunStatus::Running),
        "paused" => Ok(ExecutionRunStatus::Paused),
        "completed" => Ok(ExecutionRunStatus::Completed),
        "failed" => Ok(ExecutionRunStatus::Failed),
        "cancelled" => Ok(ExecutionRunStatus::Cancelled),
        other => Err(ExecutionRunsRepoError::Decode(format!(
            "unknown execution run status '{other}'"
        ))),
    }
}

fn decode_summary_row(row: &rusqlite::Row<'_>) -> Result<ExecutionRunSummary, ExecutionRunsRepoError> {
    let run_id: String = row.get(0)?;
    let project_id: String = row.get(1)?;
    let environment_id: String = row.get(2)?;
    let prepared_plan_id: String = row.get(3)?;
    let base_branch_ref: String = row.get(4)?;
    let max_concurrency: i64 = row.get(5)?;
    let status: String = row.get(6)?;
    let revision = u64::try_from(row.get::<_, i64>(7)?)
        .map_err(|_| decode_error("negative run revision"))?;
    let created_at: String = row.get(8)?;
    let updated_at: String = row.get(9)?;
    let completed_at: Option<String> = row.get(10)?;
    let node_count: i64 = row.get(11)?;

    Ok(ExecutionRunSummary {
        id: ExecutionRunId::new(run_id)
            .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
        environment_id: EnvironmentId::new(environment_id)
            .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
        project_id: ProjectId::new(project_id)
            .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
        prepared_plan_id: TrimmedNonEmptyString::new(prepared_plan_id)
            .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
        base_branch_ref: GitRefName::new(base_branch_ref)
            .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
        max_concurrency: ExecutionMaxConcurrency::new(max_concurrency as u8)
            .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
        status: parse_run_status(&status)?,
        revision,
        created_at: IsoDateTime::new(created_at)
            .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
        updated_at: IsoDateTime::new(updated_at)
            .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
        completed_at: completed_at
            .map(IsoDateTime::new)
            .transpose()
            .map_err(|e| ExecutionRunsRepoError::Decode(e.to_owned()))?,
        node_count: node_count.max(0) as u64,
    })
}

fn load_summary(
    conn: &Connection,
    project_id: Option<&str>,
    run_id: &str,
) -> Result<Option<ExecutionRunSummary>, ExecutionRunsRepoError> {
    let mut meta_stmt = conn.prepare(
        "SELECT run_id, project_id, environment_id, prepared_plan_id,
                base_branch_ref, max_concurrency, status, revision,
                created_at, updated_at, completed_at,
                (SELECT COUNT(*) FROM execution_run_nodes WHERE run_id = execution_runs.run_id)
         FROM execution_runs
         WHERE (?1 IS NULL OR project_id = ?1) AND run_id = ?2",
    )?;
    let mut meta_rows = meta_stmt.query(params![project_id, run_id])?;
    let Some(meta_row) = meta_rows.next()? else {
        return Ok(None);
    };
    decode_summary_row(meta_row).map(Some)
}

fn load_run(
    conn: &Connection,
    project_id: &str,
    run_id: &str,
) -> Result<Option<ExecutionRun>, ExecutionRunsRepoError> {
    load_summary(conn, Some(project_id), run_id)?
        .map(|summary| load_legacy_run(conn, summary))
        .transpose()
}

fn load_nodes<T>(
    conn: &Connection,
    run_id: &str,
    project: fn(wire::ExecutionRunNodeState) -> T,
) -> Result<BTreeMap<PlanThreadId, T>, ExecutionRunsRepoError> {
    let mut stmt = conn.prepare(
        "SELECT plan_thread_id, state_json
         FROM execution_run_nodes
         WHERE run_id = ?1
         ORDER BY plan_thread_id ASC",
    )?;
    let mut rows = stmt.query(params![run_id])?;
    let mut nodes = BTreeMap::new();
    while let Some(r) = rows.next()? {
        let state: wire::ExecutionRunNodeState = json_column(r, 1)?;
        let key = &state.node.plan_thread_id;
        if text_column(r, 0)? != key.as_str() {
            return Err(ExecutionRunsRepoError::Decode(
                "execution_run_nodes plan_thread_id mismatch".to_owned(),
            ));
        }
        nodes.insert(key.clone(), project(state));
    }
    Ok(nodes)
}

fn load_legacy_run(
    conn: &Connection,
    summary: ExecutionRunSummary,
) -> Result<ExecutionRun, ExecutionRunsRepoError> {
    let nodes = load_nodes(conn, summary.id.as_str(), |state| state.node)?;
    Ok(ExecutionRun {
        id: summary.id,
        environment_id: summary.environment_id,
        project_id: summary.project_id,
        prepared_plan_id: summary.prepared_plan_id,
        base_branch_ref: summary.base_branch_ref,
        max_concurrency: summary.max_concurrency,
        status: summary.status,
        revision: summary.revision,
        created_at: summary.created_at,
        updated_at: summary.updated_at,
        completed_at: summary.completed_at,
        nodes,
    })
}

fn decode_error(message: &str) -> ExecutionRunsRepoError {
    ExecutionRunsRepoError::Decode(message.to_owned())
}

fn text_column<'a>(
    row: &'a rusqlite::Row<'_>,
    column: impl rusqlite::RowIndex,
) -> Result<&'a str, ExecutionRunsRepoError> {
    row.get_ref(column)?
        .as_str()
        .map_err(|e| ExecutionRunsRepoError::Decode(e.to_string()))
}

fn json_column<T: DeserializeOwned>(
    row: &rusqlite::Row<'_>,
    column: impl rusqlite::RowIndex,
) -> Result<T, ExecutionRunsRepoError> {
    Ok(serde_json::from_str(text_column(row, column)?)?)
}

fn enum_name(value: impl serde::Serialize) -> Result<String, ExecutionRunsRepoError> {
    match serde_json::to_value(value)? {
        serde_json::Value::String(name) => Ok(name),
        _ => Err(decode_error("expected a string enum")),
    }
}

fn enum_column<T: DeserializeOwned>(
    row: &rusqlite::Row<'_>,
    column: &str,
) -> Result<T, ExecutionRunsRepoError> {
    use serde::de::value::{Error, StrDeserializer};
    T::deserialize(StrDeserializer::<Error>::new(text_column(row, column)?))
        .map_err(|e| ExecutionRunsRepoError::Decode(e.to_string()))
}

pub(crate) fn default_v1_wave_phases(plan: &CompiledExecutionPlan) -> Vec<DeclaredPhase> {
    plan.waves
        .iter()
        .enumerate()
        .map(|(ordinal, ids)| DeclaredPhase {
            phase_id: format!("wave-{ordinal}"),
            label: format!("Wave {ordinal}"),
            ordinal,
            thread_ids: ids.iter().map(|id| id.as_str().to_owned()).collect(),
        })
        .collect()
}

fn is_default_v1_single_workspace(
    workspace_root: &CanonicalAbsPath,
    root_sha: &GitCommitSha,
    compiled: &CompiledRunPlan,
    root_shas: &BTreeMap<String, GitCommitSha>,
) -> bool {
    if !compiled.external_gates.is_empty() {
        return false;
    }
    let default_repo = compiled.repositories.is_empty()
        || (compiled.repositories.len() == 1
            && compiled.repositories[0]
                == RepositoryBinding {
                    repo_id: "workspace".into(),
                    workspace_root: workspace_root.as_str().to_owned(),
                    base_revision: None,
                    access: RepoAccessMode::ReadWrite,
                }
            && root_shas.len() == 1
            && root_shas.get("workspace") == Some(root_sha));
    if !default_repo {
        return false;
    }
    compiled.declared_phases.is_empty()
        || compiled.declared_phases == default_v1_wave_phases(&compiled.plan)
}

fn validate_roots(
    repositories: &[RepositoryBinding],
    roots: &BTreeMap<String, GitCommitSha>,
) -> Result<(), ExecutionRunsRepoError> {
    if roots.len() != repositories.len() || repositories.iter().any(|r| !roots.contains_key(&r.repo_id)) {
        return Err(decode_error("root SHAs must match the bound repositories"));
    }
    Ok(())
}

fn load_inputs(
    conn: &Connection,
    run_id: ExecutionRunId,
) -> Result<Option<StoredRunInputs>, ExecutionRunsRepoError> {
    let mut stmt = conn.prepare(
        "SELECT i.compiled_json, i.root_sha, i.workspace_root,
                COALESCE(x.repo_bindings_json, '[]'), COALESCE(x.root_shas_json, '{}')
         FROM execution_run_inputs i
         LEFT JOIN run_ext_inputs x ON x.run_id = i.run_id
         WHERE i.run_id = ?1",
    )?;
    let mut rows = stmt.query([run_id.as_str()])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    let compiled: CompiledRunPlan = json_column(row, 0)?;
    if compiled.repositories != json_column::<Vec<RepositoryBinding>>(row, 3)? {
        return Err(decode_error("repository bindings disagree with the compiled plan"));
    }
    let root_shas = json_column(row, 4)?;
    validate_roots(&compiled.repositories, &root_shas)?;
    Ok(Some(StoredRunInputs {
        record: wire::ExecutionRunInputRecord {
            run_id,
            compiled,
            root_sha: GitCommitSha::new(text_column(row, 1)?).map_err(decode_error)?,
            workspace_root: CanonicalAbsPath::new(text_column(row, 2)?).map_err(decode_error)?,
        },
        root_shas,
    }))
}

fn decode_phase(row: &rusqlite::Row<'_>) -> Result<PhaseRuntimeState, ExecutionRunsRepoError> {
    Ok(PhaseRuntimeState {
        phase_id: row.get("phase_id")?,
        ordinal: usize::try_from(row.get::<_, i64>("ordinal")?)
            .map_err(|_| decode_error("invalid phase ordinal"))?,
        status: enum_column(row, "status")?,
        approved_threads: row.get("approved_threads")?,
        total_threads: row.get("total_threads")?,
        halted_by_thread: row.get("halted_by_thread")?,
        halt_reason: row.get("halt_reason")?,
        unconfirmed_stop_threads: json_column(row, "unconfirmed_stop_threads_json")?,
    })
}

fn decode_receipt(row: &rusqlite::Row<'_>) -> Result<ApprovalReceipt, ExecutionRunsRepoError> {
    Ok(ApprovalReceipt {
        receipt_id: row.get("receipt_id")?,
        thread_id: row.get("thread_id")?,
        plan_revision: row.get("plan_revision")?,
        worker_attempt: row.get("worker_attempt")?,
        review_cycle: row.get("review_cycle")?,
        repo_candidate_shas: json_column(row, "repo_candidate_shas_json")?,
        diff_digest: row.get("diff_digest")?,
        verification_records: json_column(row, "verification_records_json")?,
        reviewer_identity: row.get("reviewer_identity")?,
        reviewer_model: row.get("reviewer_model")?,
        reasoning_effort: row.get("reasoning_effort")?,
        verdict: enum_column(row, "verdict")?,
        issued_at: row.get("issued_at")?,
        valid: row.get("valid")?,
        invalidated_reason: row.get("invalidated_reason")?,
    })
}

fn decode_gate(row: &rusqlite::Row<'_>) -> Result<ExternalGateResolution, ExecutionRunsRepoError> {
    Ok(ExternalGateResolution {
        gate_id: row.get("gate_id")?,
        status: enum_column(row, "status")?,
        resolved_by: row.get("resolved_by")?,
        actor_kind: row.get("actor_kind")?,
        evidence_ref: row.get("evidence_ref")?,
        note: row.get("note")?,
        resolved_at: row.get("resolved_at")?,
    })
}

fn load_snapshot(
    conn: &Connection,
    summary: ExecutionRunSummary,
) -> Result<wire::ExecutionRun, ExecutionRunsRepoError> {
    let rid = summary.id.as_str();
    let nodes = load_nodes(conn, rid, std::convert::identity)?;
    let mut inputs = conn.prepare(
        "SELECT COALESCE(x.repo_bindings_json, '[]')
         FROM execution_run_inputs i
         LEFT JOIN run_ext_inputs x ON x.run_id = i.run_id
         WHERE i.run_id = ?1",
    )?;
    let mut rows = inputs.query([rid])?;
    let repositories = json_column(rows.next()?.ok_or_else(|| decode_error("missing run inputs"))?, 0)?;
    let phase_states = conn
        .prepare("SELECT * FROM run_ext_phase_states WHERE run_id = ?1 ORDER BY ordinal")?
        .query([rid])?
        .and_then(decode_phase)
        .collect::<Result<_, _>>()?;
    let approval_receipts = conn
        .prepare("SELECT * FROM run_ext_approval_receipts WHERE run_id = ?1 ORDER BY issued_at, receipt_id")?
        .query([rid])?
        .and_then(decode_receipt)
        .collect::<Result<_, _>>()?;
    // Pending gates have a declaration, but no authenticated responder or resolution yet.
    let external_gates = conn
        .prepare("SELECT * FROM run_ext_external_gates WHERE run_id = ?1 AND status != 'pending' ORDER BY gate_id")?
        .query([rid])?
        .and_then(decode_gate)
        .collect::<Result<_, _>>()?;
    Ok(wire::ExecutionRun {
        id: summary.id,
        environment_id: summary.environment_id,
        project_id: summary.project_id,
        prepared_plan_id: summary.prepared_plan_id,
        base_branch_ref: summary.base_branch_ref,
        max_concurrency: summary.max_concurrency,
        status: summary.status,
        revision: summary.revision,
        created_at: summary.created_at,
        updated_at: summary.updated_at,
        completed_at: summary.completed_at,
        nodes,
        repositories,
        phase_states,
        approval_receipts,
        external_gates,
    })
}

fn unique_ids<'a>(
    ids: impl Iterator<Item = &'a str>,
    reason: ExecutionRunConflictReason,
) -> Result<(), ExecutionRunsRepoError> {
    let mut seen = BTreeSet::new();
    for id in ids {
        if !seen.insert(id) {
            return Err(ExecutionRunsRepoError::Conflict(reason));
        }
    }
    Ok(())
}

enum NodeFormat {
    P5,
    Extended,
}

fn write_nodes(
    tx: &Transaction<'_>,
    rid: &str,
    nodes: Vec<wire::ExecutionRunNodeState>,
    format: NodeFormat,
) -> Result<Vec<wire::ExecutionRunNodeState>, ExecutionRunsRepoError> {
    let reason = ExecutionRunConflictReason::PlanThreadId;
    unique_ids(nodes.iter().map(|n| n.node.plan_thread_id.as_str()), reason)?;
    let mut changed = Vec::new();
    for state in nodes {
        state.node.validate().map_err(decode_error)?;
        let tid = state.node.plan_thread_id.as_str();
        let mut stmt = tx.prepare_cached(
            "SELECT state_json FROM execution_run_nodes WHERE run_id = ?1 AND plan_thread_id = ?2",
        )?;
        let mut rows = stmt.query([rid, tid])?;
        let row = rows.next()?.ok_or(ExecutionRunsRepoError::Conflict(reason))?;
        let previous: wire::ExecutionRunNodeState = json_column(row, 0)?;
        if previous.node.plan_thread_id != state.node.plan_thread_id {
            return Err(decode_error("execution_run_nodes plan_thread_id mismatch"));
        }
        // A P5 writer cannot distinguish missing evidence from a request to clear it.
        if matches!(format, NodeFormat::P5)
            && (!previous.repo_worktrees.is_empty()
                || !previous.repo_candidate_shas.is_empty()
                || !previous.verification_records.is_empty())
        {
            return Err(decode_error("cannot replace an extended node with a P5 update"));
        }
        if previous == state {
            continue;
        }
        tx.execute(
            "UPDATE execution_run_nodes SET state_json = ?1 WHERE run_id = ?2 AND plan_thread_id = ?3",
            params![serde_json::to_string(&state)?, rid, tid],
        )?;
        changed.push(state);
    }
    Ok(changed)
}

fn write_phases(
    tx: &Transaction<'_>,
    rid: &str,
    phases: Vec<PhaseRuntimeState>,
    timestamp: &str,
) -> Result<Vec<PhaseRuntimeState>, ExecutionRunsRepoError> {
    let reason = ExecutionRunConflictReason::Phase;
    unique_ids(phases.iter().map(|p| p.phase_id.as_str()), reason)?;
    let mut changed = Vec::new();
    for phase in phases {
        let mut stmt = tx.prepare_cached(
            "SELECT * FROM run_ext_phase_states WHERE run_id = ?1 AND phase_id = ?2",
        )?;
        let mut rows = stmt.query([rid, &phase.phase_id])?;
        let old = decode_phase(rows.next()?.ok_or(ExecutionRunsRepoError::Conflict(reason))?)?;
        if old.ordinal != phase.ordinal || old.total_threads != phase.total_threads {
            return Err(ExecutionRunsRepoError::Conflict(reason));
        }
        if old == phase {
            continue;
        }
        tx.execute(
            "UPDATE run_ext_phase_states
             SET status = ?3, approved_threads = ?4, halted_by_thread = ?5, halt_reason = ?6,
                 unconfirmed_stop_threads_json = ?7, updated_at = ?8
             WHERE run_id = ?1 AND phase_id = ?2",
            params![rid, phase.phase_id, enum_name(phase.status)?, phase.approved_threads,
                phase.halted_by_thread, phase.halt_reason,
                serde_json::to_string(&phase.unconfirmed_stop_threads)?, timestamp],
        )?;
        changed.push(phase);
    }
    Ok(changed)
}

fn write_receipts(
    tx: &Transaction<'_>,
    rid: &str,
    mut receipts: Vec<ApprovalReceipt>,
    invalidations: Vec<ReceiptInvalidation>,
    timestamp: &str,
) -> Result<Vec<ApprovalReceipt>, ExecutionRunsRepoError> {
    let reason = ExecutionRunConflictReason::Receipt;
    unique_ids(
        receipts.iter().map(|r| r.receipt_id.as_str())
            .chain(invalidations.iter().map(|r| r.receipt_id.as_str())),
        reason,
    )?;
    for r in &receipts {
        if !r.valid || r.invalidated_reason.is_some() {
            return Err(ExecutionRunsRepoError::Conflict(reason));
        }
        let inserted = tx.execute(
            "INSERT INTO run_ext_approval_receipts
             (receipt_id, run_id, thread_id, plan_revision, worker_attempt, review_cycle,
              repo_candidate_shas_json, diff_digest, verification_records_json, reviewer_identity,
              reviewer_model, reasoning_effort, verdict, issued_at, valid)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 1)
             ON CONFLICT(receipt_id) DO NOTHING",
            params![r.receipt_id, rid, r.thread_id, r.plan_revision, r.worker_attempt, r.review_cycle,
                serde_json::to_string(&r.repo_candidate_shas)?, r.diff_digest,
                serde_json::to_string(&r.verification_records)?, r.reviewer_identity,
                r.reviewer_model, r.reasoning_effort, enum_name(r.verdict)?, r.issued_at],
        )?;
        if inserted != 1 {
            return Err(ExecutionRunsRepoError::Conflict(reason));
        }
    }
    for invalidation in invalidations {
        if invalidation.reason.trim().is_empty() {
            return Err(ExecutionRunsRepoError::Conflict(reason));
        }
        // Return the original evidence, not a caller-supplied replacement for it.
        let mut stmt = tx.prepare_cached(
            "UPDATE run_ext_approval_receipts
             SET valid = 0, invalidated_reason = ?3, invalidated_at = ?4
             WHERE run_id = ?1 AND receipt_id = ?2 AND valid = 1 RETURNING *",
        )?;
        let mut rows = stmt.query(params![rid, invalidation.receipt_id, invalidation.reason, timestamp])?;
        let row = rows.next()?.ok_or(ExecutionRunsRepoError::Conflict(reason))?;
        receipts.push(decode_receipt(row)?);
    }
    Ok(receipts)
}

fn write_gates(
    tx: &Transaction<'_>,
    rid: &str,
    gates: Vec<ExternalGateResolution>,
) -> Result<Vec<ExternalGateResolution>, ExecutionRunsRepoError> {
    let reason = ExecutionRunConflictReason::Gate;
    unique_ids(gates.iter().map(|g| g.gate_id.as_str()), reason)?;
    let mut changed = Vec::new();
    for gate in gates {
        let mut stmt = tx.prepare_cached(
            "SELECT * FROM run_ext_external_gates WHERE run_id = ?1 AND gate_id = ?2",
        )?;
        let mut rows = stmt.query([rid, &gate.gate_id])?;
        let row = rows.next()?.ok_or(ExecutionRunsRepoError::Conflict(reason))?;
        if gate.status == wire::ExternalGateStatus::Pending
            || gate.resolved_by.trim().is_empty()
            || gate.resolved_at.trim().is_empty()
            || gate.actor_kind.trim().is_empty()
            || (row.get::<_, bool>("human_only")? && gate.actor_kind != "human")
        {
            return Err(ExecutionRunsRepoError::Conflict(reason));
        }
        if text_column(row, "status")? != "pending" && decode_gate(row)? == gate {
            continue;
        }
        tx.execute(
            "UPDATE run_ext_external_gates
             SET status = ?3, resolved_by = ?4, actor_kind = ?5, evidence_ref = ?6, note = ?7, resolved_at = ?8
             WHERE run_id = ?1 AND gate_id = ?2",
            params![rid, gate.gate_id, enum_name(gate.status)?, gate.resolved_by,
                gate.actor_kind, gate.evidence_ref, gate.note, gate.resolved_at],
        )?;
        changed.push(gate);
    }
    Ok(changed)
}

fn commit_transition_tx(
    tx: &Transaction<'_>,
    expected_revision: u64,
    input: TransitionMutations,
    format: NodeFormat,
) -> Result<wire::ExecutionRunsEventsResult, ExecutionRunsRepoError> {
    let rid = input.run_id.as_str();
    let pid = input.project_id.as_str();
    let timestamp = input.updated_at.as_str();
    let conflict = ExecutionRunsRepoError::Conflict(ExecutionRunConflictReason::Revision);
    let Ok(expected) = i64::try_from(expected_revision) else {
        return Err(conflict);
    };
    // Take the writer lock with the CAS itself, before reading any state to mutate.
    let updated = tx.execute(
        "UPDATE execution_runs SET status = ?1, revision = revision + 1, updated_at = ?2, completed_at = ?3
         WHERE project_id = ?4 AND run_id = ?5 AND revision = ?6",
        params![
            run_status_str(input.next_status),
            timestamp,
            input.completed_at.as_ref().map(|t| t.as_str()),
            pid, rid, expected,
        ],
    )?;
    let run = load_summary(tx, Some(pid), rid)?
        .ok_or_else(|| ExecutionRunsRepoError::NotFound(rid.to_owned()))?;
    if updated != 1 {
        return Err(conflict);
    }
    // Retire open attempts in the same revision that releases the stop barrier.
    let confirmed_halt = input.next_status == ExecutionRunStatus::Failed
        && input.audit_events.iter().any(|(kind, _)| kind == "run.stop_confirmed");
    if input.next_status == ExecutionRunStatus::Cancelled || confirmed_halt {
        tx.execute(
            "UPDATE canicode_execution_evidence
             SET state = 'terminal', outcome = 'cancelled', reason = ?3,
                 updated_at = ?1, completed_at = ?1
             WHERE run_id = ?2 AND state IN ('pending', 'starting', 'running')",
            params![timestamp, rid, if confirmed_halt { "phase halted" } else { "run cancelled" }],
        )?;
    }
    let delta = wire::ExecutionRunsEventsResult {
        run,
        changed_nodes: write_nodes(tx, rid, input.changed_nodes, format)?,
        phase_states: write_phases(tx, rid, input.phase_states, timestamp)?,
        approval_receipts: write_receipts(
            tx, rid, input.approval_receipts, input.receipt_invalidations, timestamp,
        )?,
        external_gates: write_gates(tx, rid, input.external_gates)?,
        earliest_available_revision: None,
        resync_required: false,
    };
    tx.execute(
        "INSERT INTO execution_run_revisions (run_id, revision, delta_json) VALUES (?1, ?2, ?3)",
        params![rid, delta.run.revision as i64, serde_json::to_string(&delta)?],
    )?;
    for (event_type, payload) in input.audit_events {
        tx.execute(
            "INSERT INTO execution_run_events (run_id, type, payload_json, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![rid, event_type, serde_json::to_string(&payload)?, timestamp],
        )?;
    }
    Ok(delta)
}

fn read_deltas<T: DeserializeOwned>(
    conn: &Connection,
    summary: &ExecutionRunSummary,
    cursor: u64,
    header: fn(&T) -> &ExecutionRunSummary,
) -> Result<Vec<T>, ExecutionRunsRepoError> {
    let current = summary.revision;
    if cursor > current {
        return Err(ExecutionRunsRepoError::FutureRevision { requested: cursor, current });
    }
    if cursor == current {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare(
        "SELECT revision, delta_json FROM execution_run_revisions
         WHERE run_id = ?1 AND revision > ?2 AND revision <= ?3 ORDER BY revision",
    )?;
    // Both bounds fit SQLite INTEGER: current came from that column and cursor < current.
    let mut rows = stmt.query(params![summary.id.as_str(), cursor as i64, current as i64])?;
    let mut events = Vec::new();
    for expected in cursor + 1..=current {
        let gap = || ExecutionRunsRepoError::RevisionGap {
            requested: cursor,
            current,
            missing: expected,
        };
        let row = rows.next()?.ok_or_else(gap)?;
        if row.get::<_, i64>(0)? != expected as i64 {
            return Err(gap());
        }
        let delta = json_column(row, 1)?;
        let run = header(&delta);
        if run.revision != expected || run.id != summary.id || run.project_id != summary.project_id {
            return Err(decode_error("revision delta header mismatch"));
        }
        events.push(delta);
    }
    Ok(events)
}

fn replay(
    conn: &Connection,
    id: &ExecutionRunId,
    cursor: u64,
) -> Result<ReplayResult, ExecutionRunsRepoError> {
    // Pin the head, retention boundary and snapshot to the same WAL read version.
    let tx = conn.unchecked_transaction()?;
    let summary = load_summary(&tx, None, id.as_str())?
        .ok_or_else(|| ExecutionRunsRepoError::NotFound(id.as_str().to_owned()))?;
    match read_deltas(&tx, &summary, cursor, |delta: &wire::ExecutionRunsEventsResult| &delta.run) {
        Ok(deltas) => Ok(ReplayResult::Deltas(deltas)),
        Err(ExecutionRunsRepoError::RevisionGap { .. }) => {
            let first: Option<i64> = tx.query_row(
                "SELECT MIN(revision) FROM execution_run_revisions WHERE run_id = ?1 AND revision > 0",
                [id.as_str()],
                |row| row.get(0),
            )?;
            Ok(ReplayResult::SnapshotRequired {
                earliest_available_revision: first.map_or(summary.revision + 1, |r| r as u64),
                current_revision: summary.revision,
                full_snapshot: load_snapshot(&tx, summary)?,
            })
        }
        Err(error) => Err(error),
    }
}
