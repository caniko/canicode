#![forbid(unsafe_code)]

//! Transactional effect outbox (`orchestration_v2_effect_outbox`) and `EffectWorker`.
//!
//! Invariants enforced here:
//! 1. Only Node-compatible Orchestration v2 effect types (11 replay-safe + 7 process-bound) may
//!    ever enter `orchestration_v2_effect_outbox`. P5-only leases/work are strictly rejected and
//!    isolated to `core_outbox` / P5 tables.
//! 2. `reconcile_after_process_loss` cancels process-bound effects (`pending` or `running`) and
//!    requeues ONLY `running` replay-safe effects — never re-running process-bound provider launches.
//! 3. Per-thread serialization matches `EffectOutbox.ts` (retry backoff blocks later effects on the
//!    same thread; title generations run in their own lane; conversation-only rollback does not wait
//!    on checkpoint capture; interrupt overtakes steer).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use canicode_protocol::orchestration::OrchestrationV2DomainEvent;
use canicode_protocol::primitives::{
    CheckpointId, CheckpointScopeId, CommandId, EventId, IsoDateTime, MessageId, ModelSelection,
    NodeId, ProviderApprovalDecision, ProviderInstanceId, ProviderSessionId, ProviderThreadId,
    ProviderTurnId, RunAttemptId, RunId, RuntimeRequestId, ThreadId,
};
use chrono::{DateTime, Utc};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use tokio::sync::{Mutex, Notify};
use tokio_util::sync::CancellationToken;

use crate::orchestration::store::{append_events_in_tx, apply_event_to_projections_in_tx};
use crate::storage::{Storage, StorageError};

/// Exact 11 Node-compatible V2 effect types safe to requeue after server process loss.
pub const REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS: [&str; 11] = [
    "provider-runtime.continue",
    "provider-session.detach",
    "provider-thread.rollback",
    "checkpoint.capture",
    "scheduled-tasks.cleanup",
    "terminal.cleanup",
    "preview.cleanup",
    "attachment.cleanup",
    "thread-content.purge",
    "thread-title.generate",
    "delegated-tasks.stop",
];

/// Exact 6 Node-compatible thread teardown effect types.
pub const THREAD_TEARDOWN_EFFECT_TYPES: [&str; 6] = [
    "provider-session.detach",
    "scheduled-tasks.cleanup",
    "terminal.cleanup",
    "preview.cleanup",
    "attachment.cleanup",
    "thread-content.purge",
];

/// Exact 7 Node-compatible process-bound effect types cancelled on server process loss.
pub const PROCESS_BOUND_EFFECT_TYPES: [&str; 7] = [
    "provider-session.apply-model-selection",
    "provider-session.apply-thread-title",
    "provider-turn.start",
    "provider-turn.interrupt",
    "provider-turn.steer",
    "provider-turn.restart",
    "runtime-request.respond",
];

/// Retention window for settled outbox rows (7 days, matching `SETTLED_EFFECT_RETENTION`).
pub const SETTLED_EFFECT_RETENTION_SECS: i64 = 7 * 24 * 60 * 60;

const PRUNE_BATCH_SIZE: i64 = 500;

#[derive(Debug, Error)]
pub enum OutboxError {
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("forbidden non-Node / P5-only effect type for orchestration_v2_effect_outbox: `{0}`")]
    ForbiddenOutboxEffectType(String),
    #[error("injected crash at outbox boundary: {0:?}")]
    InjectedCrash(CrashInjectionPoint),
    #[error("effect execution failed: {0}")]
    Execution(String),
}

/// Validates that a raw `effect_type` is strictly within the closed Node-compatible V2 vocabulary.
/// Rejects P5 leases/execution-run/capability work so it can NEVER pollute `orchestration_v2_effect_outbox`.
pub fn validate_node_compatible_effect_type(effect_type: &str) -> Result<(), OutboxError> {
    if REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS.contains(&effect_type)
        || PROCESS_BOUND_EFFECT_TYPES.contains(&effect_type)
    {
        Ok(())
    } else {
        Err(OutboxError::ForbiddenOutboxEffectType(
            effect_type.to_owned(),
        ))
    }
}

pub fn is_replay_safe_effect_type(effect_type: &str) -> bool {
    REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS.contains(&effect_type)
}

pub fn is_process_bound_effect_type(effect_type: &str) -> bool {
    PROCESS_BOUND_EFFECT_TYPES.contains(&effect_type)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ThreadTitleGenerateKind {
    Initial {
        #[serde(rename = "messageId")]
        message_id: MessageId,
    },
    Regenerate,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentInterruptTarget {
    pub id: NodeId,
    pub native_task_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum RestartSessionTransition {
    Replace {
        #[serde(rename = "replacementProviderSessionId")]
        replacement_provider_session_id: ProviderSessionId,
    },
    Detach,
}

/// Closed Node-compatible Orchestration v2 effect request union (18 variants).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum OrchestrationEffectRequest {
    #[serde(rename = "provider-runtime.continue", rename_all = "camelCase")]
    ProviderRuntimeContinue {
        source_run_id: RunId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        process_loss_count: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cause: Option<String>,
    },
    #[serde(rename = "provider-session.detach", rename_all = "camelCase")]
    ProviderSessionDetach {
        provider_session_id: ProviderSessionId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        revoke_mcp_credential: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        handoff_provider_thread: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        handoff_run_id: Option<RunId>,
    },
    #[serde(
        rename = "provider-session.apply-model-selection",
        rename_all = "camelCase"
    )]
    ProviderSessionApplyModelSelection {
        provider_session_id: ProviderSessionId,
        provider_thread_id: ProviderThreadId,
        model_selection: ModelSelection,
    },
    #[serde(
        rename = "provider-session.apply-thread-title",
        rename_all = "camelCase"
    )]
    ProviderSessionApplyThreadTitle { title: String },
    #[serde(rename = "provider-turn.start", rename_all = "camelCase")]
    ProviderTurnStart { run_id: RunId },
    #[serde(rename = "provider-turn.interrupt", rename_all = "camelCase")]
    ProviderTurnInterrupt {
        provider_session_id: ProviderSessionId,
        provider_thread_id: ProviderThreadId,
        provider_turn_id: ProviderTurnId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_run_id: Option<RunId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subagent: Option<SubagentInterruptTarget>,
    },
    #[serde(rename = "provider-turn.steer", rename_all = "camelCase")]
    ProviderTurnSteer {
        provider_session_id: ProviderSessionId,
        provider_thread_id: ProviderThreadId,
        provider_turn_id: ProviderTurnId,
        message_id: MessageId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model_selection: Option<ModelSelection>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        steer_follow_up_after_run_ordinal: Option<u64>,
    },
    #[serde(rename = "provider-turn.restart", rename_all = "camelCase")]
    ProviderTurnRestart {
        provider_session_id: ProviderSessionId,
        provider_thread_id: ProviderThreadId,
        provider_turn_id: ProviderTurnId,
        interrupted_attempt_id: RunAttemptId,
        run_id: RunId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_transition: Option<RestartSessionTransition>,
    },
    #[serde(rename = "runtime-request.respond", rename_all = "camelCase")]
    RuntimeRequestRespond {
        provider_session_id: ProviderSessionId,
        request_id: RuntimeRequestId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        decision: Option<ProviderApprovalDecision>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        feedback: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        answers: Option<std::collections::BTreeMap<String, Value>>,
    },
    #[serde(rename = "provider-thread.rollback", rename_all = "camelCase")]
    ProviderThreadRollback {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        restore_files: Option<bool>,
        provider_thread_id: ProviderThreadId,
        checkpoint_id: CheckpointId,
        scope_id: CheckpointScopeId,
    },
    #[serde(rename = "checkpoint.capture", rename_all = "camelCase")]
    CheckpointCapture {
        run_id: RunId,
        scope_id: CheckpointScopeId,
    },
    #[serde(rename = "scheduled-tasks.cleanup")]
    ScheduledTasksCleanup,
    #[serde(rename = "terminal.cleanup")]
    TerminalCleanup,
    #[serde(rename = "preview.cleanup")]
    PreviewCleanup,
    #[serde(rename = "attachment.cleanup", rename_all = "camelCase")]
    AttachmentCleanup {
        attachment_ids: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        skip_referenced: Option<bool>,
    },
    #[serde(rename = "thread-content.purge")]
    ThreadContentPurge,
    #[serde(rename = "thread-title.generate", rename_all = "camelCase")]
    ThreadTitleGenerate { kind: ThreadTitleGenerateKind },
    #[serde(rename = "delegated-tasks.stop", rename_all = "camelCase")]
    DelegatedTasksStop {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_run_id: Option<RunId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

impl OrchestrationEffectRequest {
    pub const fn effect_type(&self) -> &'static str {
        match self {
            Self::ProviderRuntimeContinue { .. } => "provider-runtime.continue",
            Self::ProviderSessionDetach { .. } => "provider-session.detach",
            Self::ProviderSessionApplyModelSelection { .. } => {
                "provider-session.apply-model-selection"
            }
            Self::ProviderSessionApplyThreadTitle { .. } => "provider-session.apply-thread-title",
            Self::ProviderTurnStart { .. } => "provider-turn.start",
            Self::ProviderTurnInterrupt { .. } => "provider-turn.interrupt",
            Self::ProviderTurnSteer { .. } => "provider-turn.steer",
            Self::ProviderTurnRestart { .. } => "provider-turn.restart",
            Self::RuntimeRequestRespond { .. } => "runtime-request.respond",
            Self::ProviderThreadRollback { .. } => "provider-thread.rollback",
            Self::CheckpointCapture { .. } => "checkpoint.capture",
            Self::ScheduledTasksCleanup => "scheduled-tasks.cleanup",
            Self::TerminalCleanup => "terminal.cleanup",
            Self::PreviewCleanup => "preview.cleanup",
            Self::AttachmentCleanup { .. } => "attachment.cleanup",
            Self::ThreadContentPurge => "thread-content.purge",
            Self::ThreadTitleGenerate { .. } => "thread-title.generate",
            Self::DelegatedTasksStop { .. } => "delegated-tasks.stop",
        }
    }

    pub const fn is_replay_safe(&self) -> bool {
        matches!(
            self,
            Self::ProviderRuntimeContinue { .. }
                | Self::ProviderSessionDetach { .. }
                | Self::ProviderThreadRollback { .. }
                | Self::CheckpointCapture { .. }
                | Self::ScheduledTasksCleanup
                | Self::TerminalCleanup
                | Self::PreviewCleanup
                | Self::AttachmentCleanup { .. }
                | Self::ThreadContentPurge
                | Self::ThreadTitleGenerate { .. }
                | Self::DelegatedTasksStop { .. }
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OrchestrationEffectStatus {
    Pending,
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

impl OrchestrationEffectStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, OutboxError> {
        match raw {
            "pending" => Ok(Self::Pending),
            "running" => Ok(Self::Running),
            "succeeded" => Ok(Self::Succeeded),
            "failed" => Ok(Self::Failed),
            "cancelled" => Ok(Self::Cancelled),
            other => Err(OutboxError::Execution(format!(
                "invalid orchestration effect status `{other}`"
            ))),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct PendingOrchestrationEffect {
    pub id: String,
    pub command_id: CommandId,
    pub thread_id: ThreadId,
    pub request: OrchestrationEffectRequest,
    pub available_at: IsoDateTime,
}

#[derive(Clone, Debug, PartialEq)]
pub struct OrchestrationEffect {
    pub id: String,
    pub command_id: CommandId,
    pub thread_id: ThreadId,
    pub request: OrchestrationEffectRequest,
    pub status: OrchestrationEffectStatus,
    pub attempt_count: u32,
    pub available_at: String,
    pub lease_owner: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub completed_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CancelUnsettledEffects {
    pub effect_types: Vec<&'static str>,
    pub reason: String,
    pub run_id: Option<RunId>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ProcessLossReconciliation {
    pub requeued: usize,
    pub cancelled: usize,
    pub terminalized_runs: usize,
    pub closed_requests: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CrashInjectionPoint {
    BeforeCommit,
    AfterCommitBeforeClaim,
    AfterClaimBeforeLaunch,
    AfterLaunchBeforeComplete,
    AfterComplete,
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn normalize_iso_millis(raw: &str) -> String {
    DateTime::parse_from_rfc3339(raw)
        .map(|dt| {
            dt.with_timezone(&Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        })
        .unwrap_or_else(|_| raw.to_owned())
}

fn decode_effect_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<OrchestrationEffect, String>> {
    let effect_id: String = row.get("effect_id")?;
    let command_id: String = row.get("command_id")?;
    let thread_id: String = row.get("thread_id")?;
    let effect_type: String = row.get("effect_type")?;
    let payload_json: String = row.get("payload_json")?;
    let status_str: String = row.get("status")?;
    let attempt_count: i64 = row.get("attempt_count")?;
    let available_at: String = row.get("available_at")?;
    let lease_owner: Option<String> = row.get("lease_owner")?;
    let created_at: String = row.get("created_at")?;
    let updated_at: String = row.get("updated_at")?;
    let completed_at: Option<String> = row.get("completed_at")?;
    let last_error: Option<String> = row.get("last_error")?;

    if validate_node_compatible_effect_type(&effect_type).is_err() {
        return Ok(Err(format!(
            "unsupported or non-Node effect_type `{effect_type}` in orchestration_v2_effect_outbox"
        )));
    }
    let request: OrchestrationEffectRequest = match serde_json::from_str(&payload_json) {
        Ok(req) => req,
        Err(err) => return Ok(Err(format!("cannot decode {effect_type}: {err}"))),
    };
    if request.effect_type() != effect_type {
        return Ok(Err(format!(
            "effect_type mismatch: column `{effect_type}` vs payload `{}`",
            request.effect_type()
        )));
    }
    let status = match OrchestrationEffectStatus::parse(&status_str) {
        Ok(s) => s,
        Err(err) => return Ok(Err(err.to_string())),
    };
    let command_id = match CommandId::new(command_id) {
        Ok(id) => id,
        Err(err) => return Ok(Err(err.to_string())),
    };
    let thread_id = match ThreadId::new(thread_id) {
        Ok(id) => id,
        Err(err) => return Ok(Err(err.to_string())),
    };

    Ok(Ok(OrchestrationEffect {
        id: effect_id,
        command_id,
        thread_id,
        request,
        status,
        attempt_count: u32::try_from(attempt_count.max(0)).unwrap_or(u32::MAX),
        available_at,
        lease_owner,
        created_at,
        updated_at,
        completed_at,
        last_error,
    }))
}

/// Inserts Node-compatible effects inside an active SQLite transaction (never commits on its own).
pub fn enqueue_in_tx(
    tx: &Transaction<'_>,
    effects: &[PendingOrchestrationEffect],
    now: &str,
) -> Result<(), OutboxError> {
    let mut stmt = tx.prepare_cached(
        "INSERT OR IGNORE INTO orchestration_v2_effect_outbox (
            effect_id,
            command_id,
            thread_id,
            effect_type,
            payload_json,
            status,
            attempt_count,
            available_at,
            lease_owner,
            lease_expires_at,
            created_at,
            updated_at,
            completed_at,
            last_error
        ) VALUES (?1, ?2, ?3, ?4, ?5, 'pending', 0, ?6, NULL, NULL, ?7, ?7, NULL, NULL)",
    )?;
    let now_norm = normalize_iso_millis(now);
    for effect in effects {
        let effect_type = effect.request.effect_type();
        validate_node_compatible_effect_type(effect_type)?;
        let payload_json = serde_json::to_string(&effect.request)?;
        let available_at_norm = normalize_iso_millis(effect.available_at.as_str());
        stmt.execute(params![
            effect.id,
            effect.command_id.as_str(),
            effect.thread_id.as_str(),
            effect_type,
            payload_json,
            available_at_norm,
            now_norm,
        ])?;
    }
    Ok(())
}

/// Explicitly rejects raw/P5-only effect types from being enqueued into `orchestration_v2_effect_outbox`.
pub fn enqueue_raw_checked_in_tx(
    tx: &Transaction<'_>,
    effect_id: &str,
    command_id: &CommandId,
    thread_id: &ThreadId,
    effect_type: &str,
    payload: &Value,
    available_at: &IsoDateTime,
    now: &str,
) -> Result<(), OutboxError> {
    validate_node_compatible_effect_type(effect_type)?;
    let request: OrchestrationEffectRequest = serde_json::from_value(payload.clone())?;
    if request.effect_type() != effect_type {
        return Err(OutboxError::ForbiddenOutboxEffectType(
            effect_type.to_owned(),
        ));
    }
    enqueue_in_tx(
        tx,
        &[PendingOrchestrationEffect {
            id: effect_id.to_owned(),
            command_id: command_id.clone(),
            thread_id: thread_id.clone(),
            request,
            available_at: available_at.clone(),
        }],
        now,
    )
}

/// Cancels unsettled (`pending` or `running`) outbox rows matching the filter inside an active transaction.
pub fn cancel_unsettled_in_tx(
    tx: &Transaction<'_>,
    thread_id: &ThreadId,
    filter: &CancelUnsettledEffects,
    now: &str,
) -> Result<Vec<String>, OutboxError> {
    if filter.effect_types.is_empty() {
        return Ok(Vec::new());
    }
    for et in &filter.effect_types {
        validate_node_compatible_effect_type(et)?;
    }
    let placeholders = (0..filter.effect_types.len())
        .map(|i| format!("?{}", i + 5))
        .collect::<Vec<_>>()
        .join(", ");
    let run_clause = if filter.run_id.is_some() {
        let idx = filter.effect_types.len() + 5;
        format!(
            " AND (json_extract(payload_json, '$.runId') = ?{idx} OR (effect_type = 'provider-turn.steer' AND json_extract(payload_json, '$.runId') IS NULL))"
        )
    } else {
        String::new()
    };
    let sql = format!(
        "UPDATE orchestration_v2_effect_outbox
         SET status = 'cancelled',
             lease_owner = NULL,
             lease_expires_at = NULL,
             completed_at = ?1,
             updated_at = ?2,
             last_error = ?3
         WHERE thread_id = ?4
           AND status IN ('pending', 'running')
           AND effect_type IN ({placeholders}){run_clause}
         RETURNING effect_id"
    );
    let now_norm = normalize_iso_millis(now);
    let mut bind_vals: Vec<rusqlite::types::Value> = Vec::with_capacity(filter.effect_types.len() + 5);
    bind_vals.push(rusqlite::types::Value::Text(now_norm.clone()));
    bind_vals.push(rusqlite::types::Value::Text(now_norm));
    bind_vals.push(rusqlite::types::Value::Text(filter.reason.clone()));
    bind_vals.push(rusqlite::types::Value::Text(thread_id.as_str().to_owned()));
    for et in &filter.effect_types {
        bind_vals.push(rusqlite::types::Value::Text((*et).to_owned()));
    }
    if let Some(run_id) = &filter.run_id {
        bind_vals.push(rusqlite::types::Value::Text(run_id.as_str().to_owned()));
    }
    let mut stmt = tx.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(bind_vals), |r| r.get::<_, String>(0))?;
    let mut ids = Vec::new();
    for id in rows {
        ids.push(id?);
    }
    Ok(ids)
}

#[derive(Clone)]
pub struct EffectOutbox {
    storage: Storage,
    available: Arc<Notify>,
    cancellations: Arc<Mutex<HashMap<String, CancellationToken>>>,
}

impl EffectOutbox {
    pub fn new(storage: Storage) -> Self {
        Self {
            storage,
            available: Arc::new(Notify::new()),
            cancellations: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn notify_available(&self) {
        self.available.notify_waiters();
    }

    pub async fn wait_available(&self, timeout: Duration) {
        let _ = tokio::time::timeout(timeout, self.available.notified()).await;
    }

    pub async fn signal_cancellations(&self, effect_ids: &[String]) {
        if effect_ids.is_empty() {
            return;
        }
        let guard = self.cancellations.lock().await;
        for id in effect_ids {
            if let Some(token) = guard.get(id) {
                token.cancel();
            }
        }
        drop(guard);
        self.notify_available();
    }

    pub async fn cancellation_token(&self, effect_id: &str) -> CancellationToken {
        let mut guard = self.cancellations.lock().await;
        guard
            .entry(effect_id.to_owned())
            .or_insert_with(CancellationToken::new)
            .clone()
    }

    pub async fn clear_cancellation(&self, effect_id: &str) {
        self.cancellations.lock().await.remove(effect_id);
    }

    /// Verifies in SQLite that `effect_id` is still `running` and leased to `worker_id`.
    pub async fn is_running_owned(
        &self,
        effect_id: &str,
        worker_id: &str,
    ) -> Result<bool, OutboxError> {
        let eid = effect_id.to_owned();
        let wid = worker_id.to_owned();
        self.storage
            .read(move |conn| -> Result<bool, OutboxError> {
                let owned: bool = conn.query_row(
                    "SELECT EXISTS(
                        SELECT 1 FROM orchestration_v2_effect_outbox
                        WHERE effect_id = ?1
                          AND status = 'running'
                          AND lease_owner = ?2
                    )",
                    params![eid, wid],
                    |r| r.get(0),
                )?;
                Ok(owned)
            })
            .await
    }

    /// Reconciles `orchestration_v2_effect_outbox` and stranded live projections after process loss.
    ///
    /// Atomically in one SQLite transaction:
    /// - Cancels ALL `pending` and `running` process-bound effects (`PROCESS_BOUND_EFFECT_TYPES`).
    /// - Requeues ONLY `running` replay-safe effects (`REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS`).
    /// - Terminalizes stranded active runs (`preparing`/`starting`/`running`/`waiting`/`interrupting`)
    ///   to `interrupted` via durable `run.updated` events so subsequent messages and queued-run
    ///   promotions are never wedged and projection replay reproduces the exact state.
    /// - Closes pending runtime requests to `cancelled` via durable `runtime-request.updated` events.
    /// - Leaves any unexpected/non-Node outbox rows untouched (and they remain blocked on enqueue).
    pub async fn reconcile_after_process_loss(&self) -> Result<ProcessLossReconciliation, OutboxError> {
        let now = now_iso();
        let now_dt = IsoDateTime::new(&now)
            .map_err(|e| OutboxError::Execution(format!("invalid reconcile timestamp: {e}")))?;
        let rec = self
            .storage
            .write_tx(move |tx| -> Result<ProcessLossReconciliation, OutboxError> {
                let pb_in = PROCESS_BOUND_EFFECT_TYPES
                    .iter()
                    .map(|s| format!("'{s}'"))
                    .collect::<Vec<_>>()
                    .join(", ");
                let cancel_sql = format!(
                    "UPDATE orchestration_v2_effect_outbox
                     SET status = 'cancelled',
                         lease_owner = NULL,
                         lease_expires_at = NULL,
                         completed_at = ?1,
                         updated_at = ?1,
                         last_error = 'Cancelled because the server process ended before the effect completed.'
                     WHERE status IN ('pending', 'running')
                       AND effect_type IN ({pb_in})"
                );
                let cancelled = tx.execute(&cancel_sql, params![now])?;

                let rs_in = REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS
                    .iter()
                    .map(|s| format!("'{s}'"))
                    .collect::<Vec<_>>()
                    .join(", ");
                let requeue_sql = format!(
                    "UPDATE orchestration_v2_effect_outbox
                     SET status = 'pending',
                         lease_owner = NULL,
                         lease_expires_at = NULL,
                         available_at = ?1,
                         updated_at = ?1,
                         last_error = 'Requeued after the previous server process ended.'
                     WHERE status = 'running'
                       AND effect_type IN ({rs_in})"
                );
                let requeued = tx.execute(&requeue_sql, params![now])?;

                // Terminalize stranded active runs via durable `run.updated` domain events.
                let stranded_runs: Vec<(String, String, String)> = {
                    let mut stmt = tx.prepare(
                        "SELECT run_id, thread_id, payload_json
                         FROM orchestration_v2_projection_runs
                         WHERE status IN ('preparing', 'starting', 'running', 'waiting', 'interrupting')
                         ORDER BY thread_id ASC, ordinal ASC, run_id ASC",
                    )?;
                    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
                    let mut out = Vec::new();
                    for r in rows {
                        out.push(r?);
                    }
                    out
                };

                let mut events_to_append: Vec<OrchestrationV2DomainEvent> = Vec::new();
                let mut terminalized_runs = 0usize;
                for (idx, (run_id_str, thread_id_str, payload_json)) in
                    stranded_runs.into_iter().enumerate()
                {
                    let mut payload: Value = serde_json::from_str(&payload_json)?;
                    if let Some(obj) = payload.as_object_mut() {
                        obj.insert("status".to_owned(), Value::String("interrupted".to_owned()));
                        obj.insert("completedAt".to_owned(), Value::String(now.clone()));
                        obj.insert(
                            "error".to_owned(),
                            Value::String(
                                "Interrupted because the server process ended before the run completed."
                                    .to_owned(),
                            ),
                        );
                    }
                    let provider_instance_id = payload
                        .get("providerInstanceId")
                        .and_then(Value::as_str)
                        .and_then(|s| ProviderInstanceId::new(s).ok());
                    let thread_id = ThreadId::new(&thread_id_str)
                        .map_err(|e| OutboxError::Execution(format!("invalid thread_id: {e}")))?;
                    let run_id = RunId::new(&run_id_str)
                        .map_err(|e| OutboxError::Execution(format!("invalid run_id: {e}")))?;
                    let event_id = EventId::new(format!(
                        "evt:process-loss:run:{run_id_str}:{now}:{idx}"
                    ))
                    .map_err(|e| OutboxError::Execution(format!("invalid event_id: {e}")))?;
                    events_to_append.push(OrchestrationV2DomainEvent {
                        id: event_id,
                        event_type: "run.updated".to_owned(),
                        thread_id,
                        run_id: Some(run_id),
                        node_id: None,
                        driver: None,
                        provider_instance_id,
                        raw_event_id: None,
                        occurred_at: now_dt.clone(),
                        payload,
                    });
                    terminalized_runs += 1;
                }

                // Close any stranded pending runtime requests via durable `runtime-request.updated`.
                let stranded_reqs: Vec<(String, String, String)> = {
                    let mut stmt = tx.prepare(
                        "SELECT runtime_request_id, thread_id, payload_json
                         FROM orchestration_v2_projection_runtime_requests
                         WHERE status = 'pending'
                         ORDER BY thread_id ASC, created_at ASC, runtime_request_id ASC",
                    )?;
                    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
                    let mut out = Vec::new();
                    for r in rows {
                        out.push(r?);
                    }
                    out
                };
                let mut closed_requests = 0usize;
                for (idx, (req_id_str, thread_id_str, payload_json)) in
                    stranded_reqs.into_iter().enumerate()
                {
                    let mut payload: Value = serde_json::from_str(&payload_json)?;
                    if let Some(obj) = payload.as_object_mut() {
                        obj.insert("status".to_owned(), Value::String("cancelled".to_owned()));
                        obj.insert("resolvedAt".to_owned(), Value::String(now.clone()));
                    }
                    let thread_id = ThreadId::new(&thread_id_str)
                        .map_err(|e| OutboxError::Execution(format!("invalid thread_id: {e}")))?;
                    let event_id = EventId::new(format!(
                        "evt:process-loss:req:{req_id_str}:{now}:{idx}"
                    ))
                    .map_err(|e| OutboxError::Execution(format!("invalid event_id: {e}")))?;
                    events_to_append.push(OrchestrationV2DomainEvent {
                        id: event_id,
                        event_type: "runtime-request.updated".to_owned(),
                        thread_id,
                        run_id: None,
                        node_id: None,
                        driver: None,
                        provider_instance_id: None,
                        raw_event_id: None,
                        occurred_at: now_dt.clone(),
                        payload,
                    });
                    closed_requests += 1;
                }

                if !events_to_append.is_empty() {
                    let stored = append_events_in_tx(tx, None, &events_to_append)
                        .map_err(|e| OutboxError::Execution(format!("append process-loss events: {e}")))?;
                    for ev in &stored {
                        apply_event_to_projections_in_tx(tx, ev, None)
                            .map_err(|e| OutboxError::Execution(format!("apply process-loss projection: {e}")))?;
                    }
                }

                Ok(ProcessLossReconciliation {
                    requeued,
                    cancelled,
                    terminalized_runs,
                    closed_requests,
                })
            })
            .await?;

        // Cancel any stale in-memory tokens left over from an in-process simulated restart.
        {
            let mut guard = self.cancellations.lock().await;
            for token in guard.values() {
                token.cancel();
            }
            guard.clear();
        }

        if rec.requeued > 0 {
            self.notify_available();
        }
        Ok(rec)
    }

    /// Claims the next eligible effect honoring per-thread serialization, backoff ordering,
    /// title-generation concurrency limits, conversation-only rollback exemption, and
    /// interrupt-over-steer precedence.
    pub async fn claim_next(
        &self,
        worker_id: &str,
        exclude_restart_continuations: bool,
        max_running_title_generations: Option<u32>,
    ) -> Result<Option<OrchestrationEffect>, OutboxError> {
        let worker_id_owned = worker_id.to_owned();
        loop {
            let now = now_iso();
            let w_id = worker_id_owned.clone();
            let claimed = self
                .storage
                .write_tx(move |tx| -> Result<Option<(String, String, Result<OrchestrationEffect, String>)>, OutboxError> {
                    let exclude_active = if exclude_restart_continuations {
                        "active.effect_type != 'provider-runtime.continue'"
                    } else {
                        "1 = 1"
                    };
                    let exclude_candidate = if exclude_restart_continuations {
                        "candidate.effect_type != 'provider-runtime.continue'"
                    } else {
                        "1 = 1"
                    };
                    let title_cap = match max_running_title_generations {
                        Some(cap) => format!(
                            "(candidate.effect_type != 'thread-title.generate' OR (
                                SELECT COUNT(*) FROM orchestration_v2_effect_outbox AS running_title
                                WHERE running_title.status = 'running'
                                  AND running_title.effect_type = 'thread-title.generate'
                            ) < {cap})"
                        ),
                        None => "1 = 1".to_owned(),
                    };

                    let sql = format!(
                        "UPDATE orchestration_v2_effect_outbox
                         SET status = 'running',
                             attempt_count = attempt_count + 1,
                             lease_owner = ?1,
                             updated_at = ?2,
                             last_error = NULL
                         WHERE effect_id = (
                             SELECT candidate.effect_id
                             FROM orchestration_v2_effect_outbox AS candidate
                             WHERE candidate.available_at <= ?2
                               AND candidate.status = 'pending'
                               AND {exclude_candidate}
                               AND NOT EXISTS (
                                   SELECT 1
                                   FROM orchestration_v2_effect_outbox AS active
                                   WHERE active.thread_id = candidate.thread_id
                                     AND (
                                         active.status = 'running'
                                         OR (
                                             active.status = 'pending'
                                             AND active.rowid < candidate.rowid
                                             AND {exclude_active}
                                         )
                                     )
                                     AND (
                                         (candidate.effect_type = 'thread-title.generate'
                                          AND active.effect_type = 'thread-title.generate')
                                         OR
                                         (candidate.effect_type != 'thread-title.generate'
                                          AND active.effect_type != 'thread-title.generate')
                                     )
                                     AND NOT (
                                         candidate.effect_type = 'provider-thread.rollback'
                                         AND COALESCE(json_extract(candidate.payload_json, '$.restoreFiles'), 1) = 0
                                         AND active.effect_type = 'checkpoint.capture'
                                     )
                                     AND NOT (
                                         candidate.effect_type = 'provider-turn.interrupt'
                                         AND active.effect_type = 'provider-turn.steer'
                                     )
                               )
                               AND {title_cap}
                             ORDER BY candidate.available_at ASC, candidate.created_at ASC, candidate.effect_id ASC
                             LIMIT 1
                         )
                         RETURNING effect_id, command_id, thread_id, effect_type, payload_json,
                                   status, attempt_count, available_at, lease_owner,
                                   created_at, updated_at, completed_at, last_error"
                    );
                    let mut stmt = tx.prepare(&sql)?;
                    let row = stmt
                        .query_row(params![w_id, now], |r| {
                            let id: String = r.get("effect_id")?;
                            let et: String = r.get("effect_type")?;
                            let decoded = decode_effect_row(r)?;
                            Ok((id, et, decoded))
                        })
                        .optional()?;
                    Ok(row)
                })
                .await?;

            let Some((effect_id, effect_type, decoded)) = claimed else {
                return Ok(None);
            };
            match decoded {
                Ok(effect) => {
                    // Register cancellation token BEFORE re-checking SQLite ownership so any
                    // concurrent cancel commits either before our check (caught here) or after
                    // token registration (caught by `signal_cancellations`).
                    let token = self.cancellation_token(&effect.id).await;
                    if !self.is_running_owned(&effect.id, &worker_id_owned).await? {
                        token.cancel();
                        self.clear_cancellation(&effect.id).await;
                        continue;
                    }
                    return Ok(Some(effect));
                }
                Err(reason) => {
                    // Unreadable or non-Node row must not stay running and wedge its thread.
                    let _ = self
                        .fail(
                            &effect_id,
                            &worker_id_owned,
                            &format!("This server build cannot decode `{effect_type}`: {reason}"),
                        )
                        .await?;
                }
            }
        }
    }

    pub async fn succeed(&self, effect_id: &str, worker_id: &str) -> Result<bool, OutboxError> {
        let now = now_iso();
        let eid = effect_id.to_owned();
        let wid = worker_id.to_owned();
        let updated = self
            .storage
            .write(move |conn| -> Result<usize, OutboxError> {
                Ok(conn.execute(
                    "UPDATE orchestration_v2_effect_outbox
                     SET status = 'succeeded',
                         lease_owner = NULL,
                         lease_expires_at = NULL,
                         completed_at = ?1,
                         updated_at = ?1,
                         last_error = NULL
                     WHERE effect_id = ?2
                       AND status = 'running'
                       AND lease_owner = ?3",
                    params![now, eid, wid],
                )?)
            })
            .await?;
        self.clear_cancellation(effect_id).await;
        if updated > 0 {
            self.notify_available();
        }
        Ok(updated > 0)
    }

    pub async fn retry(
        &self,
        effect_id: &str,
        worker_id: &str,
        error: &str,
        delay: Duration,
    ) -> Result<bool, OutboxError> {
        let now_dt = Utc::now();
        let now = now_dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let available_at = (now_dt
            + chrono::Duration::from_std(delay).unwrap_or_else(|_| chrono::Duration::seconds(1)))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let eid = effect_id.to_owned();
        let wid = worker_id.to_owned();
        let err_str = error.to_owned();
        let updated = self
            .storage
            .write(move |conn| -> Result<usize, OutboxError> {
                Ok(conn.execute(
                    "UPDATE orchestration_v2_effect_outbox
                     SET status = 'pending',
                         lease_owner = NULL,
                         lease_expires_at = NULL,
                         available_at = ?1,
                         updated_at = ?2,
                         last_error = ?3
                     WHERE effect_id = ?4
                       AND status = 'running'
                       AND lease_owner = ?5",
                    params![available_at, now, err_str, eid, wid],
                )?)
            })
            .await?;
        self.clear_cancellation(effect_id).await;
        if updated > 0 {
            self.notify_available();
        }
        Ok(updated > 0)
    }

    pub async fn fail(
        &self,
        effect_id: &str,
        worker_id: &str,
        error: &str,
    ) -> Result<bool, OutboxError> {
        let now = now_iso();
        let eid = effect_id.to_owned();
        let wid = worker_id.to_owned();
        let err_str = error.to_owned();
        let updated = self
            .storage
            .write(move |conn| -> Result<usize, OutboxError> {
                Ok(conn.execute(
                    "UPDATE orchestration_v2_effect_outbox
                     SET status = 'failed',
                         lease_owner = NULL,
                         lease_expires_at = NULL,
                         completed_at = ?1,
                         updated_at = ?1,
                         last_error = ?2
                     WHERE effect_id = ?3
                       AND status = 'running'
                       AND lease_owner = ?4",
                    params![now, err_str, eid, wid],
                )?)
            })
            .await?;
        self.clear_cancellation(effect_id).await;
        if updated > 0 {
            self.notify_available();
        }
        Ok(updated > 0)
    }

    pub async fn get(&self, effect_id: &str) -> Result<Option<OrchestrationEffect>, OutboxError> {
        let eid = effect_id.to_owned();
        self.storage
            .read(move |conn| -> Result<Option<OrchestrationEffect>, OutboxError> {
                let mut stmt = conn.prepare(
                    "SELECT effect_id, command_id, thread_id, effect_type, payload_json,
                            status, attempt_count, available_at, lease_owner,
                            created_at, updated_at, completed_at, last_error
                     FROM orchestration_v2_effect_outbox
                     WHERE effect_id = ?1",
                )?;
                let row = stmt.query_row(params![eid], decode_effect_row).optional()?;
                match row {
                    None => Ok(None),
                    Some(Ok(effect)) => Ok(Some(effect)),
                    Some(Err(err)) => Err(OutboxError::Execution(err)),
                }
            })
            .await
    }

    pub async fn list_by_command_id(
        &self,
        command_id: &CommandId,
    ) -> Result<Vec<OrchestrationEffect>, OutboxError> {
        let cid = command_id.as_str().to_owned();
        self.storage
            .read(move |conn| -> Result<Vec<OrchestrationEffect>, OutboxError> {
                let mut stmt = conn.prepare(
                    "SELECT effect_id, command_id, thread_id, effect_type, payload_json,
                            status, attempt_count, available_at, lease_owner,
                            created_at, updated_at, completed_at, last_error
                     FROM orchestration_v2_effect_outbox
                     WHERE command_id = ?1
                     ORDER BY rowid ASC",
                )?;
                let rows = stmt.query_map(params![cid], decode_effect_row)?;
                let mut out = Vec::new();
                for row in rows {
                    match row? {
                        Ok(effect) => out.push(effect),
                        Err(err) => return Err(OutboxError::Execution(err)),
                    }
                }
                Ok(out)
            })
            .await
    }

    pub async fn has_unsettled_checkpoint_capture(
        &self,
        thread_id: &ThreadId,
    ) -> Result<bool, OutboxError> {
        let tid = thread_id.as_str().to_owned();
        self.storage
            .read(move |conn| -> Result<bool, OutboxError> {
                let exists: bool = conn.query_row(
                    "SELECT EXISTS(
                        SELECT 1 FROM orchestration_v2_effect_outbox
                        WHERE thread_id = ?1
                          AND effect_type = 'checkpoint.capture'
                          AND status IN ('pending', 'running')
                    )",
                    params![tid],
                    |r| r.get(0),
                )?;
                Ok(exists)
            })
            .await
    }

    /// Prunes succeeded/cancelled effects older than `SETTLED_EFFECT_RETENTION_SECS` (retains failed).
    pub async fn prune_settled(&self, now: DateTime<Utc>) -> Result<usize, OutboxError> {
        let cutoff = (now - chrono::Duration::seconds(SETTLED_EFFECT_RETENTION_SECS))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        self.storage
            .write(move |conn| -> Result<usize, OutboxError> {
                let mut total = 0usize;
                loop {
                    let deleted = conn.execute(
                        "DELETE FROM orchestration_v2_effect_outbox
                         WHERE effect_id IN (
                             SELECT effect_id FROM orchestration_v2_effect_outbox
                             WHERE status IN ('succeeded', 'cancelled')
                               AND completed_at IS NOT NULL
                               AND completed_at < ?1
                             LIMIT ?2
                         )",
                        params![cutoff, PRUNE_BATCH_SIZE],
                    )?;
                    total += deleted;
                    if (deleted as i64) < PRUNE_BATCH_SIZE {
                        break;
                    }
                }
                Ok(total)
            })
            .await
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EffectExecutionOutcome {
    Succeeded,
    Retry { error: String, delay: Duration },
    Failed { error: String },
}

#[async_trait]
pub trait EffectExecutor: Send + Sync {
    async fn execute(
        &self,
        effect: &OrchestrationEffect,
        cancel: CancellationToken,
    ) -> EffectExecutionOutcome;
}

/// Processes outbox rows with optional deterministic crash-injection points for testing.
pub struct EffectWorker {
    worker_id: String,
    outbox: EffectOutbox,
    executor: Arc<dyn EffectExecutor>,
    max_attempts: u32,
    crash_point: Option<CrashInjectionPoint>,
}

impl EffectWorker {
    pub fn new(
        worker_id: impl Into<String>,
        outbox: EffectOutbox,
        executor: Arc<dyn EffectExecutor>,
    ) -> Self {
        Self {
            worker_id: worker_id.into(),
            outbox,
            executor,
            max_attempts: 3,
            crash_point: None,
        }
    }

    pub fn with_max_attempts(mut self, max_attempts: u32) -> Self {
        self.max_attempts = max_attempts.max(1);
        self
    }

    pub fn with_crash_injection(mut self, point: CrashInjectionPoint) -> Self {
        self.crash_point = Some(point);
        self
    }

    /// Runs a single claim-execute-settle cycle. Returns `Ok(true)` if an effect was processed.
    pub async fn step_once(
        &self,
        exclude_restart_continuations: bool,
        max_running_title_generations: Option<u32>,
    ) -> Result<bool, OutboxError> {
        if self.crash_point == Some(CrashInjectionPoint::AfterCommitBeforeClaim) {
            return Err(OutboxError::InjectedCrash(
                CrashInjectionPoint::AfterCommitBeforeClaim,
            ));
        }

        loop {
            let Some(effect) = self
                .outbox
                .claim_next(
                    &self.worker_id,
                    exclude_restart_continuations,
                    max_running_title_generations,
                )
                .await?
            else {
                return Ok(false);
            };

            if self.crash_point == Some(CrashInjectionPoint::AfterClaimBeforeLaunch) {
                return Err(OutboxError::InjectedCrash(
                    CrashInjectionPoint::AfterClaimBeforeLaunch,
                ));
            }

            let cancel = self.outbox.cancellation_token(&effect.id).await;
            if cancel.is_cancelled()
                || !self.outbox.is_running_owned(&effect.id, &self.worker_id).await?
            {
                cancel.cancel();
                self.outbox.clear_cancellation(&effect.id).await;
                continue;
            }
            let outcome = self.executor.execute(&effect, cancel).await;

            if self.crash_point == Some(CrashInjectionPoint::AfterLaunchBeforeComplete) {
                return Err(OutboxError::InjectedCrash(
                    CrashInjectionPoint::AfterLaunchBeforeComplete,
                ));
            }

            match outcome {
                EffectExecutionOutcome::Succeeded => {
                    let _ = self.outbox.succeed(&effect.id, &self.worker_id).await?;
                }
                EffectExecutionOutcome::Retry { error, delay } => {
                    if effect.attempt_count >= self.max_attempts {
                        let _ = self.outbox.fail(&effect.id, &self.worker_id, &error).await?;
                    } else {
                        let _ = self
                            .outbox
                            .retry(&effect.id, &self.worker_id, &error, delay)
                            .await?;
                    }
                }
                EffectExecutionOutcome::Failed { error } => {
                    let _ = self.outbox.fail(&effect.id, &self.worker_id, &error).await?;
                }
            }

            if self.crash_point == Some(CrashInjectionPoint::AfterComplete) {
                return Err(OutboxError::InjectedCrash(CrashInjectionPoint::AfterComplete));
            }

            return Ok(true);
        }
    }

    /// Drains all currently claimable effects until idle.
    pub async fn drain_available(&self) -> Result<usize, OutboxError> {
        let mut processed = 0usize;
        while self.step_once(false, None).await? {
            processed += 1;
        }
        Ok(processed)
    }
}
