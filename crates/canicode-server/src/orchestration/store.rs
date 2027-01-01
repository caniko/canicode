#![forbid(unsafe_code)]

//! Event store (`orchestration_events`), durable command receipts (`orchestration_command_receipts`),
//! SQLite projection store & deterministic projection replay (`orchestration_v2_projection_*`),
//! and `CoreSinkTrait` implementation (`core_event`, `core_outbox`, `core_checkpoint`, `core_usage`).

use std::collections::BTreeMap;

use async_trait::async_trait;
use canicode_protocol::orchestration::{
    OrchestrationV2AppThread, OrchestrationV2DomainEvent, OrchestrationV2ForkedFrom,
    OrchestrationV2ProjectedTurnItem, OrchestrationV2ShellThreadStatus,
    OrchestrationV2ThreadProjection, OrchestrationV2ThreadShell, OrchestrationV2TurnItem,
    OrchestrationV2TurnItemStatus as ItemStatus, ProjectedTurnItemVisibility,
};
use canicode_protocol::primitives::{
    CheckpointId, CheckpointScopeId, CommandId, ContextHandoffId, EventId, ExtraFields, IsoDateTime,
    MessageId, ModelSelection, NodeId, ProviderDriverKind, ProviderInstanceId, ProviderSessionId,
    ProviderThreadId, ProviderTurnId, RawEventId, RunAttemptId, RunId, RuntimeRequestId, ThreadId,
    TurnItemId,
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;

use crate::orchestration::decider::{
    DeciderCheckpointState, DeciderRunState, DeciderRunStatus, DeciderRuntimeRequestState,
    ThreadDeciderState,
};
use crate::storage::{Storage, StorageError};
use crate::traits::{
    CoreCheckpointRecord, CoreEventEnvelope, CoreOutboxEntry, CoreSinkTrait, CoreUsageRecord,
    TraitError,
};

pub const PROJECTION_NAME_ORCHESTRATION_V2: &str = "thread-projections";
pub const PROJECTION_SCHEMA_VERSION: i64 = 2;
pub const EVENT_LOG_PRUNED_THROUGH: &str = "event-log-pruned-through";

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid data: {0}")]
    InvalidData(String),
    #[error("not found: {0}")]
    NotFound(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct StoredDomainEvent {
    pub sequence: u64,
    pub command_id: Option<CommandId>,
    pub event: OrchestrationV2DomainEvent,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommandReceiptStatus {
    Accepted,
    Rejected,
}

impl CommandReceiptStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Accepted => "accepted",
            Self::Rejected => "rejected",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, StoreError> {
        match raw {
            "accepted" => Ok(Self::Accepted),
            "rejected" => Ok(Self::Rejected),
            other => Err(StoreError::InvalidData(format!(
                "invalid command receipt status `{other}`"
            ))),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandReceipt {
    pub command_id: CommandId,
    pub aggregate_kind: String,
    pub aggregate_id: String,
    pub command_type: String,
    pub accepted_at: IsoDateTime,
    pub result_sequence: u64,
    pub status: CommandReceiptStatus,
    pub error: Option<String>,
}

/// Inserts a durable receipt into `orchestration_command_receipts` only if absent.
/// Returns `true` when this transaction claimed ownership of `command_id`.
pub fn insert_receipt_if_absent_in_tx(
    tx: &Transaction<'_>,
    receipt: &CommandReceipt,
) -> Result<bool, StoreError> {
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO orchestration_command_receipts (
            command_id,
            aggregate_kind,
            aggregate_id,
            accepted_at,
            result_sequence,
            status,
            error,
            command_type
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            receipt.command_id.as_str(),
            receipt.aggregate_kind,
            receipt.aggregate_id,
            receipt.accepted_at.as_str(),
            receipt.result_sequence as i64,
            receipt.status.as_str(),
            receipt.error,
            receipt.command_type,
        ],
    )?;
    Ok(inserted == 1)
}

pub fn upsert_receipt_in_tx(
    tx: &Transaction<'_>,
    receipt: &CommandReceipt,
) -> Result<(), StoreError> {
    tx.execute(
        "INSERT INTO orchestration_command_receipts (
            command_id,
            aggregate_kind,
            aggregate_id,
            accepted_at,
            result_sequence,
            status,
            error,
            command_type
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
        ON CONFLICT (command_id) DO UPDATE SET
            aggregate_kind = excluded.aggregate_kind,
            aggregate_id = excluded.aggregate_id,
            accepted_at = excluded.accepted_at,
            result_sequence = excluded.result_sequence,
            status = excluded.status,
            error = excluded.error,
            command_type = excluded.command_type",
        params![
            receipt.command_id.as_str(),
            receipt.aggregate_kind,
            receipt.aggregate_id,
            receipt.accepted_at.as_str(),
            receipt.result_sequence as i64,
            receipt.status.as_str(),
            receipt.error,
            receipt.command_type,
        ],
    )?;
    Ok(())
}

pub fn get_receipt_in_conn(
    conn: &Connection,
    command_id: &CommandId,
) -> Result<Option<CommandReceipt>, StoreError> {
    let row = conn
        .query_row(
            "SELECT command_id, aggregate_kind, aggregate_id, accepted_at,
                    result_sequence, status, error, command_type
             FROM orchestration_command_receipts
             WHERE command_id = ?1",
            params![command_id.as_str()],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, String>(7)?,
                ))
            },
        )
        .optional()?;
    let Some((cid, kind, agg_id, accepted_at, seq, status, error, cmd_type)) = row else {
        return Ok(None);
    };
    Ok(Some(CommandReceipt {
        command_id: CommandId::new(cid).map_err(|e| StoreError::InvalidData(e.to_string()))?,
        aggregate_kind: kind,
        aggregate_id: agg_id,
        command_type: cmd_type,
        accepted_at: IsoDateTime::new(accepted_at)
            .map_err(|e| StoreError::InvalidData(e.to_string()))?,
        result_sequence: u64::try_from(seq.max(0)).unwrap_or(0),
        status: CommandReceiptStatus::parse(&status)?,
        error,
    }))
}

fn event_metadata_json(event: &OrchestrationV2DomainEvent) -> Result<String, StoreError> {
    let mut map = serde_json::Map::new();
    if let Some(run_id) = &event.run_id {
        map.insert("runId".to_owned(), Value::String(run_id.as_str().to_owned()));
    }
    if let Some(node_id) = &event.node_id {
        map.insert(
            "nodeId".to_owned(),
            Value::String(node_id.as_str().to_owned()),
        );
    }
    if let Some(driver) = &event.driver {
        map.insert(
            "driver".to_owned(),
            Value::String(driver.as_str().to_owned()),
        );
    }
    if let Some(instance_id) = &event.provider_instance_id {
        map.insert(
            "providerInstanceId".to_owned(),
            Value::String(instance_id.as_str().to_owned()),
        );
    }
    if let Some(raw_event_id) = &event.raw_event_id {
        map.insert(
            "rawEventId".to_owned(),
            Value::String(raw_event_id.as_str().to_owned()),
        );
    }
    Ok(serde_json::to_string(&Value::Object(map))?)
}

pub(crate) fn encode_event_command_id(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[derive(Clone, Copy)]
pub(crate) enum ProjectChange {
    Create,
    Update,
    Delete,
}

impl ProjectChange {
    pub(crate) fn command_type(self) -> &'static str {
        match self {
            Self::Create => "project.create",
            Self::Update => "project.meta.update",
            Self::Delete => "project.delete",
        }
    }

    /// The projection, event and receipt commit together. Only notify after commit.
    pub(crate) fn append(
        self,
        tx: &Transaction<'_>,
        id: &str,
        command: &str,
        now: &str,
        payload: &Value,
    ) -> rusqlite::Result<u64> {
        let event_type = match self {
            Self::Create => "project.created",
            Self::Update => "project.meta-updated",
            Self::Delete => "project.deleted",
        };
        let event_id = format!(
            "event:command:{}:{}",
            encode_event_command_id(command),
            uuid::Uuid::new_v4()
        );
        let sequence: i64 = tx.query_row(
            "INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
                command_id, correlation_id, actor_kind, payload_json, metadata_json, application_event_version
             ) VALUES (?1, 'project', ?2,
                (SELECT COALESCE(MAX(stream_version) + 1, 0) FROM orchestration_events
                 WHERE aggregate_kind = 'project' AND stream_id = ?2),
                ?3, ?4, ?5, ?5, 'client', ?6, '{}', 2)
             RETURNING sequence",
            params![event_id, id, event_type, now, command, payload.to_string()],
            |r| r.get(0),
        )?;
        tx.execute(
            "INSERT INTO orchestration_command_receipts (
                command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type
             ) VALUES (?1, 'project', ?2, ?3, ?4, 'accepted', ?5)",
            params![command, id, now, sequence, self.command_type()],
        )?;
        Ok(sequence as u64)
    }
}

/// Appends V2 thread events into `orchestration_events` (`application_event_version = 2`)
/// inside an active transaction, assigning monotonic `sequence` and per-stream `stream_version`.
pub fn append_events_in_tx(
    tx: &Transaction<'_>,
    command_id: Option<&CommandId>,
    events: &[OrchestrationV2DomainEvent],
) -> Result<Vec<StoredDomainEvent>, StoreError> {
    let mut stored = Vec::with_capacity(events.len());
    let mut stmt = tx.prepare_cached(
        "INSERT INTO orchestration_events (
            event_id,
            aggregate_kind,
            stream_id,
            stream_version,
            event_type,
            occurred_at,
            command_id,
            causation_event_id,
            correlation_id,
            actor_kind,
            payload_json,
            metadata_json,
            application_event_version
        ) VALUES (
            ?1,
            'thread',
            ?2,
            COALESCE(
                (SELECT MAX(stream_version) + 1
                 FROM orchestration_events
                 WHERE aggregate_kind = 'thread' AND stream_id = ?2),
                0
            ),
            ?3,
            ?4,
            ?5,
            NULL,
            ?5,
            ?6,
            ?7,
            ?8,
            2
        ) RETURNING sequence",
    )?;
    for event in events {
        let payload_json = serde_json::to_string(&event.payload)?;
        let metadata_json = event_metadata_json(event)?;
        let actor_kind = if event.raw_event_id.is_some() {
            "provider"
        } else {
            "server"
        };
        let seq: i64 = stmt.query_row(
            params![
                event.id.as_str(),
                event.thread_id.as_str(),
                event.event_type,
                event.occurred_at.as_str(),
                command_id.map(CommandId::as_str),
                actor_kind,
                payload_json,
                metadata_json,
            ],
            |r| r.get(0),
        )?;
        stored.push(StoredDomainEvent {
            sequence: u64::try_from(seq.max(0)).unwrap_or(0),
            command_id: command_id.cloned(),
            event: event.clone(),
        });
    }
    Ok(stored)
}

fn decode_stored_event_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<StoredDomainEvent, String>> {
    let sequence: i64 = row.get(0)?;
    let event_id: String = row.get(1)?;
    let command_id: Option<String> = row.get(2)?;
    let thread_id: String = row.get(3)?;
    let event_type: String = row.get(4)?;
    let occurred_at: String = row.get(5)?;
    let payload_json: String = row.get(6)?;
    let metadata_json: String = row.get(7)?;

    let payload: Value = match serde_json::from_str(&payload_json) {
        Ok(v) => v,
        Err(e) => return Ok(Err(format!("invalid event payload JSON: {e}"))),
    };
    let meta: Value = serde_json::from_str(&metadata_json).unwrap_or_else(|_| json!({}));

    let run_id = meta
        .get("runId")
        .and_then(Value::as_str)
        .and_then(|s| RunId::new(s).ok());
    let node_id = meta
        .get("nodeId")
        .and_then(Value::as_str)
        .and_then(|s| NodeId::new(s).ok());
    let driver = meta
        .get("driver")
        .and_then(Value::as_str)
        .and_then(|s| ProviderDriverKind::new(s).ok());
    let provider_instance_id = meta
        .get("providerInstanceId")
        .and_then(Value::as_str)
        .and_then(|s| ProviderInstanceId::new(s).ok());
    let raw_event_id = meta
        .get("rawEventId")
        .and_then(Value::as_str)
        .and_then(|s| RawEventId::new(s).ok());

    let event_id = match EventId::new(event_id) {
        Ok(v) => v,
        Err(e) => return Ok(Err(e.to_string())),
    };
    let thread_id = match ThreadId::new(thread_id) {
        Ok(v) => v,
        Err(e) => return Ok(Err(e.to_string())),
    };
    let occurred_at = match IsoDateTime::new(occurred_at) {
        Ok(v) => v,
        Err(e) => return Ok(Err(e.to_string())),
    };
    let command_id = match command_id {
        Some(c) => match CommandId::new(c) {
            Ok(v) => Some(v),
            Err(e) => return Ok(Err(e.to_string())),
        },
        None => None,
    };

    Ok(Ok(StoredDomainEvent {
        sequence: u64::try_from(sequence.max(0)).unwrap_or(0),
        command_id,
        event: OrchestrationV2DomainEvent {
            id: event_id,
            event_type,
            thread_id,
            run_id,
            node_id,
            driver,
            provider_instance_id,
            raw_event_id,
            occurred_at,
            payload,
        },
    }))
}

pub fn read_events_by_command_in_conn(
    conn: &Connection,
    command_id: &CommandId,
) -> Result<Vec<StoredDomainEvent>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT sequence, event_id, command_id, stream_id, event_type,
                occurred_at, payload_json, metadata_json
         FROM orchestration_events
         WHERE application_event_version = 2
           AND aggregate_kind = 'thread'
           AND command_id = ?1
         ORDER BY sequence ASC",
    )?;
    let rows = stmt.query_map(params![command_id.as_str()], decode_stored_event_row)?;
    let mut out = Vec::new();
    for r in rows {
        match r? {
            Ok(ev) => out.push(ev),
            Err(e) => return Err(StoreError::InvalidData(e)),
        }
    }
    Ok(out)
}

pub fn latest_sequence_in_conn(
    conn: &Connection,
    thread_id: Option<&ThreadId>,
) -> Result<u64, StoreError> {
    let seq: Option<i64> = match thread_id {
        Some(tid) => conn.query_row(
            "SELECT MAX(sequence) FROM orchestration_events
             WHERE application_event_version = 2
               AND aggregate_kind = 'thread'
               AND stream_id = ?1",
            params![tid.as_str()],
            |r| r.get(0),
        )?,
        None => conn.query_row(
            "SELECT MAX(sequence) FROM orchestration_events
             WHERE application_event_version = 2
               AND aggregate_kind = 'thread'",
            [],
            |r| r.get(0),
        )?,
    };
    Ok(u64::try_from(seq.unwrap_or(0).max(0)).unwrap_or(0))
}

fn str_field<'a>(val: &'a Value, key: &str) -> Option<&'a str> {
    val.get(key).and_then(Value::as_str)
}

fn i64_field(val: &Value, key: &str) -> Option<i64> {
    val.get(key).and_then(Value::as_i64)
}

fn bool_field(val: &Value, key: &str) -> Option<bool> {
    val.get(key).and_then(Value::as_bool)
}

/// Applies one committed V2 domain event to `orchestration_v2_projection_*` tables inside `tx`.
pub fn apply_event_to_projections_in_tx(
    tx: &Transaction<'_>,
    stored: &StoredDomainEvent,
    explicit_fork_run_ids: Option<&[String]>,
) -> Result<(), StoreError> {
    let event = &stored.event;
    let payload = &event.payload;
    let payload_json = serde_json::to_string(payload)?;
    let occurred_at = event.occurred_at.as_str();

    match event.event_type.as_str() {
        "thread.created"
        | "thread.archived"
        | "thread.unarchived"
        | "thread.deleted"
        | "thread.settled"
        | "thread.unsettled"
        | "thread.snoozed"
        | "thread.unsnoozed"
        | "thread.pinned"
        | "thread.auto-settle-set"
        | "thread.unpinned"
        | "thread.pin-reordered"
        | "thread.active-reordered"
        | "thread.tags-updated"
        | "thread.group-updated"
        | "thread.tool-overrides-updated"
        | "thread.visited"
        | "thread.marked-unread"
        | "thread.metadata-updated"
        | "thread.pull-request-synced"
        | "thread.issue-synced"
        | "thread.runtime-mode-updated"
        | "thread.interaction-mode-updated"
        | "thread.model-selection-updated"
        | "thread.provider-switched"
        | "thread.guest-share-updated" => {
            let thread: OrchestrationV2AppThread = serde_json::from_value(payload.clone())?;
            tx.execute(
                "INSERT INTO orchestration_v2_projection_threads (
                    thread_id, project_id, title, default_provider, provider_instance_id,
                    runtime_mode, interaction_mode, active_provider_thread_id,
                    created_at, updated_at, archived_at, deleted_at, payload_json
                ) VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                ON CONFLICT(thread_id) DO UPDATE SET
                    project_id = excluded.project_id,
                    title = excluded.title,
                    default_provider = excluded.default_provider,
                    provider_instance_id = excluded.provider_instance_id,
                    runtime_mode = excluded.runtime_mode,
                    interaction_mode = excluded.interaction_mode,
                    active_provider_thread_id = excluded.active_provider_thread_id,
                    created_at = excluded.created_at,
                    updated_at = excluded.updated_at,
                    archived_at = excluded.archived_at,
                    deleted_at = excluded.deleted_at,
                    payload_json = excluded.payload_json",
                params![
                    thread.id.as_str(),
                    thread.project_id.as_str(),
                    thread.title.as_str(),
                    thread.provider_instance_id.as_str(),
                    serde_json::to_value(thread.runtime_mode)?
                        .as_str()
                        .unwrap_or("approval-required"),
                    serde_json::to_value(thread.interaction_mode)?
                        .as_str()
                        .unwrap_or("default"),
                    thread
                        .active_provider_thread_id
                        .as_ref()
                        .map(ProviderThreadId::as_str),
                    thread.created_at.as_str(),
                    thread.updated_at.as_str(),
                    thread.archived_at.as_ref().map(IsoDateTime::as_str),
                    thread.deleted_at.as_ref().map(IsoDateTime::as_str),
                    payload_json,
                ],
            )?;

            if event.event_type == "thread.created"
                && let Some(OrchestrationV2ForkedFrom::Run {
                    thread_id: source_thread_id,
                    run_id: source_run_id,
                }) = &thread.forked_from
            {
                if let Some(ids) = explicit_fork_run_ids {
                    let ids_json = serde_json::to_string(ids)?;
                    tx.execute(
                        "UPDATE orchestration_v2_projection_threads
                         SET fork_run_ids_json = ?1
                         WHERE thread_id = ?2 AND fork_run_ids_json IS NULL",
                        params![ids_json, thread.id.as_str()],
                    )?;
                } else {
                    tx.execute(
                        "UPDATE orchestration_v2_projection_threads
                         SET fork_run_ids_json = (
                             SELECT COALESCE(json_group_array(run_id), '[]')
                             FROM (
                                 SELECT run_id
                                 FROM orchestration_v2_projection_runs
                                 WHERE thread_id = ?1
                                   AND ordinal <= (
                                       SELECT ordinal FROM orchestration_v2_projection_runs
                                       WHERE thread_id = ?1 AND run_id = ?2
                                   )
                                   AND status <> 'rolled_back'
                                 ORDER BY ordinal ASC
                             )
                         )
                         WHERE thread_id = ?3 AND fork_run_ids_json IS NULL",
                        params![
                            source_thread_id.as_str(),
                            source_run_id.as_str(),
                            thread.id.as_str()
                        ],
                    )?;
                }
            }
        }

        "run.created" | "run.updated" => {
            let run_id = str_field(payload, "id")
                .ok_or_else(|| StoreError::InvalidData("run event missing id".to_owned()))?;
            let ordinal = i64_field(payload, "ordinal").unwrap_or(1);
            let provider_instance = str_field(payload, "providerInstanceId")
                .or_else(|| str_field(payload, "provider"))
                .unwrap_or("unknown");
            let provider_thread_id = str_field(payload, "providerThreadId");
            let status = str_field(payload, "status").unwrap_or("queued");
            let requested_at = str_field(payload, "requestedAt").unwrap_or(occurred_at);
            let completed_at = str_field(payload, "completedAt");
            tx.execute(
                "INSERT INTO orchestration_v2_projection_runs (
                    run_id, thread_id, ordinal, provider, provider_instance_id,
                    provider_thread_id, status, requested_at, completed_at, payload_json
                ) VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7, ?8, ?9)
                ON CONFLICT(run_id) DO UPDATE SET
                    thread_id = excluded.thread_id,
                    ordinal = excluded.ordinal,
                    provider = excluded.provider,
                    provider_instance_id = excluded.provider_instance_id,
                    provider_thread_id = excluded.provider_thread_id,
                    status = excluded.status,
                    requested_at = excluded.requested_at,
                    completed_at = excluded.completed_at,
                    payload_json = excluded.payload_json",
                params![
                    run_id,
                    event.thread_id.as_str(),
                    ordinal,
                    provider_instance,
                    provider_thread_id,
                    status,
                    requested_at,
                    completed_at,
                    payload_json,
                ],
            )?;
        }

        "run-attempt.created" | "run-attempt.updated" => {
            let attempt_id = str_field(payload, "id")
                .ok_or_else(|| StoreError::InvalidData("run-attempt missing id".to_owned()))?;
            let run_id = str_field(payload, "runId").unwrap_or("");
            let attempt_ordinal = i64_field(payload, "attemptOrdinal").unwrap_or(1);
            let root_node_id = str_field(payload, "rootNodeId").unwrap_or("");
            let provider = str_field(payload, "providerInstanceId")
                .or_else(|| str_field(payload, "provider"))
                .unwrap_or("unknown");
            let provider_thread_id = str_field(payload, "providerThreadId").unwrap_or("");
            let provider_turn_id = str_field(payload, "providerTurnId");
            let status = str_field(payload, "status").unwrap_or("starting");
            tx.execute(
                "INSERT INTO orchestration_v2_projection_run_attempts (
                    attempt_id, thread_id, run_id, attempt_ordinal, root_node_id,
                    provider, provider_instance_id, provider_thread_id,
                    provider_turn_id, status, payload_json
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?8, ?9, ?10)
                ON CONFLICT(attempt_id) DO UPDATE SET
                    status = excluded.status,
                    provider_turn_id = excluded.provider_turn_id,
                    payload_json = excluded.payload_json",
                params![
                    attempt_id,
                    event.thread_id.as_str(),
                    run_id,
                    attempt_ordinal,
                    root_node_id,
                    provider,
                    provider_thread_id,
                    provider_turn_id,
                    status,
                    payload_json,
                ],
            )?;
        }

        "node.updated" => {
            let node_id = str_field(payload, "id")
                .ok_or_else(|| StoreError::InvalidData("node.updated missing id".to_owned()))?;
            let run_id = str_field(payload, "runId");
            let parent_node_id = str_field(payload, "parentNodeId");
            let root_node_id = str_field(payload, "rootNodeId").unwrap_or(node_id);
            let kind = str_field(payload, "kind").unwrap_or("turn");
            let status = str_field(payload, "status").unwrap_or("running");
            tx.execute(
                "INSERT INTO orchestration_v2_projection_nodes (
                    node_id, thread_id, run_id, parent_node_id, root_node_id,
                    kind, status, provider_thread_id, provider_turn_id,
                    runtime_request_id, checkpoint_scope_id, started_at, completed_at, payload_json
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
                ON CONFLICT(node_id) DO UPDATE SET
                    status = excluded.status,
                    provider_turn_id = excluded.provider_turn_id,
                    runtime_request_id = excluded.runtime_request_id,
                    completed_at = excluded.completed_at,
                    payload_json = excluded.payload_json",
                params![
                    node_id,
                    event.thread_id.as_str(),
                    run_id,
                    parent_node_id,
                    root_node_id,
                    kind,
                    status,
                    str_field(payload, "providerThreadId"),
                    str_field(payload, "providerTurnId"),
                    str_field(payload, "runtimeRequestId"),
                    str_field(payload, "checkpointScopeId"),
                    str_field(payload, "startedAt"),
                    str_field(payload, "completedAt"),
                    payload_json,
                ],
            )?;
        }

        "message.updated" => {
            let message_id = str_field(payload, "id")
                .ok_or_else(|| StoreError::InvalidData("message.updated missing id".to_owned()))?;
            let run_id = str_field(payload, "runId");
            let node_id = str_field(payload, "nodeId");
            let role = str_field(payload, "role").unwrap_or("user");
            let streaming = i64::from(bool_field(payload, "streaming").unwrap_or(false));
            let created_at = str_field(payload, "createdAt").unwrap_or(occurred_at);
            let updated_at = str_field(payload, "updatedAt").unwrap_or(occurred_at);
            let text = str_field(payload, "text").unwrap_or("");
            tx.execute(
                "INSERT INTO orchestration_v2_projection_messages (
                    message_id, thread_id, run_id, node_id, role, streaming,
                    created_at, updated_at, payload_json, search_text
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                ON CONFLICT(message_id) DO UPDATE SET
                    streaming = excluded.streaming,
                    updated_at = excluded.updated_at,
                    payload_json = excluded.payload_json,
                    search_text = excluded.search_text",
                params![
                    message_id,
                    event.thread_id.as_str(),
                    run_id,
                    node_id,
                    role,
                    streaming,
                    created_at,
                    updated_at,
                    payload_json,
                    text,
                ],
            )?;
        }

        "turn-item.updated" => {
            let item: OrchestrationV2TurnItem = serde_json::from_value(payload.clone())?;
            let inline_work_output = i64::from(
                item.kind == "command_execution"
                    && item
                        .fields
                        .get("output")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty()),
            );
            tx.execute(
                "INSERT INTO orchestration_v2_projection_turn_items (
                    turn_item_id, thread_id, run_id, node_id, provider_thread_id,
                    provider_turn_id, parent_item_id, ordinal, type, status,
                    updated_at, payload_json, inline_work_output
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
                ON CONFLICT(turn_item_id) DO UPDATE SET
                    run_id = excluded.run_id,
                    node_id = excluded.node_id,
                    provider_thread_id = excluded.provider_thread_id,
                    provider_turn_id = excluded.provider_turn_id,
                    parent_item_id = excluded.parent_item_id,
                    ordinal = excluded.ordinal,
                    status = excluded.status,
                    updated_at = excluded.updated_at,
                    payload_json = excluded.payload_json,
                    inline_work_output = excluded.inline_work_output",
                params![
                    item.base.id.as_str(),
                    item.base.thread_id.as_str(),
                    item.base.run_id.as_ref().map(RunId::as_str),
                    item.base.node_id.as_ref().map(NodeId::as_str),
                    item.base
                        .provider_thread_id
                        .as_ref()
                        .map(ProviderThreadId::as_str),
                    item.base
                        .provider_turn_id
                        .as_ref()
                        .map(ProviderTurnId::as_str),
                    item.base.parent_item_id.as_ref().map(TurnItemId::as_str),
                    item.base.ordinal as i64,
                    item.kind,
                    serde_json::to_value(item.base.status)?
                        .as_str()
                        .unwrap_or("pending"),
                    item.base.updated_at.as_str(),
                    payload_json,
                    inline_work_output,
                ],
            )?;
            let existing_pos: Option<i64> = tx
                .query_row(
                    "SELECT ordinal FROM orchestration_v2_turn_item_positions
                     WHERE thread_id = ?1 AND turn_item_id = ?2",
                    params![item.base.thread_id.as_str(), item.base.id.as_str()],
                    |r| r.get(0),
                )
                .optional()?;
            if existing_pos.is_none() {
                let desired = item.base.ordinal as i64;
                let collision: bool = tx.query_row(
                    "SELECT EXISTS(
                        SELECT 1 FROM orchestration_v2_turn_item_positions
                        WHERE thread_id = ?1 AND ordinal = ?2
                    )",
                    params![item.base.thread_id.as_str(), desired],
                    |r| r.get(0),
                )?;
                let final_pos = if collision {
                    tx.query_row(
                        "SELECT COALESCE(MAX(ordinal) + 1, 0)
                         FROM orchestration_v2_turn_item_positions
                         WHERE thread_id = ?1",
                        params![item.base.thread_id.as_str()],
                        |r| r.get::<_, i64>(0),
                    )?
                } else {
                    desired
                };
                tx.execute(
                    "INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
                     VALUES (?1, ?2, ?3)",
                    params![item.base.thread_id.as_str(), item.base.id.as_str(), final_pos],
                )?;
            }
        }

        "runtime-request.updated" => {
            let req_id = str_field(payload, "id").ok_or_else(|| {
                StoreError::InvalidData("runtime-request.updated missing id".to_owned())
            })?;
            let node_id = str_field(payload, "nodeId").unwrap_or("");
            let provider_turn_id = str_field(payload, "providerTurnId");
            let kind = str_field(payload, "kind").unwrap_or("approval");
            let status = str_field(payload, "status").unwrap_or("pending");
            let created_at = str_field(payload, "createdAt").unwrap_or(occurred_at);
            let resolved_at = str_field(payload, "resolvedAt");
            tx.execute(
                "INSERT INTO orchestration_v2_projection_runtime_requests (
                    runtime_request_id, thread_id, node_id, provider_turn_id,
                    kind, status, created_at, resolved_at, payload_json
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                ON CONFLICT(runtime_request_id) DO UPDATE SET
                    status = excluded.status,
                    resolved_at = excluded.resolved_at,
                    payload_json = excluded.payload_json",
                params![
                    req_id,
                    event.thread_id.as_str(),
                    node_id,
                    provider_turn_id,
                    kind,
                    status,
                    created_at,
                    resolved_at,
                    payload_json,
                ],
            )?;
        }

        "plan.updated" => {
            let plan_id = str_field(payload, "id")
                .ok_or_else(|| StoreError::InvalidData("plan.updated missing id".to_owned()))?;
            tx.execute(
                "INSERT INTO orchestration_v2_projection_plans (
                    plan_id, thread_id, run_id, node_id, kind, status, payload_json
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                ON CONFLICT(plan_id) DO UPDATE SET
                    status = excluded.status,
                    payload_json = excluded.payload_json",
                params![
                    plan_id,
                    event.thread_id.as_str(),
                    str_field(payload, "runId"),
                    str_field(payload, "nodeId").unwrap_or(""),
                    str_field(payload, "kind").unwrap_or("proposed"),
                    str_field(payload, "status").unwrap_or("proposed"),
                    payload_json,
                ],
            )?;
        }

        "checkpoint-scope.created" => {
            let scope_id = str_field(payload, "id").ok_or_else(|| {
                StoreError::InvalidData("checkpoint-scope.created missing id".to_owned())
            })?;
            tx.execute(
                "INSERT INTO orchestration_v2_projection_checkpoint_scopes (
                    scope_id, thread_id, run_id, node_id, parent_scope_id,
                    provider_thread_id, kind, ordinal_within_parent,
                    advances_app_run_count, created_at, payload_json
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                ON CONFLICT(scope_id) DO UPDATE SET payload_json = excluded.payload_json",
                params![
                    scope_id,
                    event.thread_id.as_str(),
                    str_field(payload, "runId"),
                    str_field(payload, "nodeId").unwrap_or(""),
                    str_field(payload, "parentScopeId"),
                    str_field(payload, "providerThreadId"),
                    str_field(payload, "kind").unwrap_or("root"),
                    i64_field(payload, "ordinalWithinParent").unwrap_or(0),
                    i64::from(bool_field(payload, "advancesAppRunCount").unwrap_or(true)),
                    str_field(payload, "createdAt").unwrap_or(occurred_at),
                    payload_json,
                ],
            )?;
        }

        "checkpoint.captured" => {
            let cp_id = str_field(payload, "id").ok_or_else(|| {
                StoreError::InvalidData("checkpoint.captured missing id".to_owned())
            })?;
            tx.execute(
                "INSERT INTO orchestration_v2_projection_checkpoints (
                    checkpoint_id, thread_id, scope_id, run_id, node_id,
                    parent_checkpoint_id, ordinal_within_scope, app_run_ordinal,
                    status, captured_at, payload_json
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                ON CONFLICT(checkpoint_id) DO UPDATE SET
                    status = excluded.status,
                    payload_json = excluded.payload_json",
                params![
                    cp_id,
                    event.thread_id.as_str(),
                    str_field(payload, "scopeId").unwrap_or(""),
                    str_field(payload, "runId"),
                    str_field(payload, "nodeId").unwrap_or(""),
                    str_field(payload, "parentCheckpointId"),
                    i64_field(payload, "ordinalWithinScope").unwrap_or(0),
                    i64_field(payload, "appRunOrdinal"),
                    str_field(payload, "status").unwrap_or("ready"),
                    str_field(payload, "capturedAt").unwrap_or(occurred_at),
                    payload_json,
                ],
            )?;
        }

        "context-handoff.updated" => {
            let id = str_field(payload, "id").ok_or_else(|| {
                StoreError::InvalidData("context-handoff.updated missing id".to_owned())
            })?;
            tx.execute(
                "INSERT INTO orchestration_v2_projection_context_handoffs (
                    context_handoff_id, thread_id, target_run_id, to_provider_thread_id,
                    strategy, status, updated_at, payload_json
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                ON CONFLICT(context_handoff_id) DO UPDATE SET
                    status = excluded.status,
                    updated_at = excluded.updated_at,
                    payload_json = excluded.payload_json",
                params![
                    id,
                    event.thread_id.as_str(),
                    str_field(payload, "targetRunId").unwrap_or(""),
                    str_field(payload, "toProviderThreadId").unwrap_or(""),
                    str_field(payload, "strategy").unwrap_or("delta_since_target_last_seen"),
                    str_field(payload, "status").unwrap_or("ready"),
                    str_field(payload, "updatedAt").unwrap_or(occurred_at),
                    payload_json,
                ],
            )?;
        }

        "context-transfer.created" | "context-transfer.updated" => {
            let id = str_field(payload, "id").ok_or_else(|| {
                StoreError::InvalidData("context-transfer event missing id".to_owned())
            })?;
            tx.execute(
                "INSERT INTO orchestration_v2_projection_context_transfers (
                    context_transfer_id, source_thread_id, target_thread_id, target_run_id,
                    type, status, source_provider, target_provider, updated_at, payload_json,
                    source_provider_instance_id, target_provider_instance_id
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                ON CONFLICT(context_transfer_id) DO UPDATE SET
                    status = excluded.status,
                    updated_at = excluded.updated_at,
                    payload_json = excluded.payload_json",
                params![
                    id,
                    str_field(payload, "sourceThreadId").unwrap_or(event.thread_id.as_str()),
                    str_field(payload, "targetThreadId").unwrap_or(event.thread_id.as_str()),
                    str_field(payload, "targetRunId"),
                    str_field(payload, "type").unwrap_or("provider_handoff"),
                    str_field(payload, "status").unwrap_or("pending"),
                    str_field(payload, "sourceProvider"),
                    str_field(payload, "targetProvider"),
                    str_field(payload, "updatedAt").unwrap_or(occurred_at),
                    payload_json,
                    str_field(payload, "sourceProviderInstanceId"),
                    str_field(payload, "targetProviderInstanceId"),
                ],
            )?;
        }

        "provider-session.attached" | "provider-session.updated" | "provider-session.detached" => {
            if let Some(session_id) = str_field(payload, "id")
                .or_else(|| str_field(payload, "providerSessionId"))
            {
                let status = if event.event_type == "provider-session.detached" {
                    "detached"
                } else {
                    str_field(payload, "status").unwrap_or("active")
                };
                let provider = str_field(payload, "providerInstanceId")
                    .or_else(|| str_field(payload, "provider"))
                    .unwrap_or("unknown");
                tx.execute(
                    "INSERT INTO orchestration_v2_projection_provider_sessions (
                        provider_session_id, thread_id, provider, status, model,
                        updated_at, payload_json, driver, provider_instance_id
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                    ON CONFLICT(provider_session_id) DO UPDATE SET
                        status = excluded.status,
                        model = excluded.model,
                        updated_at = excluded.updated_at,
                        payload_json = excluded.payload_json",
                    params![
                        session_id,
                        event.thread_id.as_str(),
                        provider,
                        status,
                        str_field(payload, "model"),
                        str_field(payload, "updatedAt")
                            .or_else(|| str_field(payload, "detachedAt"))
                            .unwrap_or(occurred_at),
                        payload_json,
                        str_field(payload, "driver"),
                        str_field(payload, "providerInstanceId"),
                    ],
                )?;
                tx.execute(
                    "INSERT OR IGNORE INTO orchestration_v2_projection_provider_session_bindings
                        (provider_session_id, thread_id)
                     VALUES (?1, ?2)",
                    params![session_id, event.thread_id.as_str()],
                )?;
            }
        }

        "provider-thread.updated" => {
            if let Some(pt_id) = str_field(payload, "id") {
                let provider = str_field(payload, "providerInstanceId")
                    .or_else(|| str_field(payload, "provider"))
                    .unwrap_or("unknown");
                tx.execute(
                    "INSERT INTO orchestration_v2_projection_provider_threads (
                        provider_thread_id, thread_id, owner_node_id, provider,
                        provider_session_id, status, first_run_ordinal, last_run_ordinal,
                        updated_at, payload_json, driver, provider_instance_id
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                    ON CONFLICT(provider_thread_id) DO UPDATE SET
                        status = excluded.status,
                        provider_session_id = excluded.provider_session_id,
                        first_run_ordinal = excluded.first_run_ordinal,
                        last_run_ordinal = excluded.last_run_ordinal,
                        updated_at = excluded.updated_at,
                        payload_json = excluded.payload_json",
                    params![
                        pt_id,
                        event.thread_id.as_str(),
                        str_field(payload, "ownerNodeId"),
                        provider,
                        str_field(payload, "providerSessionId"),
                        str_field(payload, "status").unwrap_or("active"),
                        i64_field(payload, "firstRunOrdinal"),
                        i64_field(payload, "lastRunOrdinal"),
                        str_field(payload, "updatedAt").unwrap_or(occurred_at),
                        payload_json,
                        str_field(payload, "driver"),
                        str_field(payload, "providerInstanceId"),
                    ],
                )?;
            }
        }

        "provider-turn.updated" => {
            if let Some(turn_id) = str_field(payload, "id") {
                tx.execute(
                    "INSERT INTO orchestration_v2_projection_provider_turns (
                        provider_turn_id, thread_id, provider_thread_id, node_id,
                        run_attempt_id, ordinal, status, started_at, completed_at, payload_json
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                    ON CONFLICT(provider_turn_id) DO UPDATE SET
                        status = excluded.status,
                        completed_at = excluded.completed_at,
                        payload_json = excluded.payload_json",
                    params![
                        turn_id,
                        event.thread_id.as_str(),
                        str_field(payload, "providerThreadId").unwrap_or(""),
                        str_field(payload, "nodeId").unwrap_or(""),
                        str_field(payload, "runAttemptId"),
                        i64_field(payload, "ordinal").unwrap_or(0),
                        str_field(payload, "status").unwrap_or("running"),
                        str_field(payload, "startedAt"),
                        str_field(payload, "completedAt"),
                        payload_json,
                    ],
                )?;
            }
        }

        "subagent.updated" => {
            if let Some(sub_id) = str_field(payload, "id") {
                let provider = str_field(payload, "providerInstanceId")
                    .or_else(|| str_field(payload, "provider"))
                    .unwrap_or("unknown");
                tx.execute(
                    "INSERT INTO orchestration_v2_projection_subagents (
                        subagent_id, thread_id, run_id, parent_node_id, provider,
                        provider_thread_id, child_thread_id, origin, status,
                        started_at, completed_at, updated_at, payload_json,
                        driver, provider_instance_id, completion_delivery_state
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
                    ON CONFLICT(subagent_id) DO UPDATE SET
                        status = excluded.status,
                        completed_at = excluded.completed_at,
                        updated_at = excluded.updated_at,
                        payload_json = excluded.payload_json,
                        completion_delivery_state = excluded.completion_delivery_state",
                    params![
                        sub_id,
                        event.thread_id.as_str(),
                        str_field(payload, "runId"),
                        str_field(payload, "parentNodeId").unwrap_or(""),
                        provider,
                        str_field(payload, "providerThreadId"),
                        str_field(payload, "childThreadId"),
                        str_field(payload, "origin").unwrap_or("app_owned"),
                        str_field(payload, "status").unwrap_or("running"),
                        str_field(payload, "startedAt"),
                        str_field(payload, "completedAt"),
                        str_field(payload, "updatedAt").unwrap_or(occurred_at),
                        payload_json,
                        str_field(payload, "driver"),
                        str_field(payload, "providerInstanceId"),
                        str_field(payload, "completionDeliveryState"),
                    ],
                )?;
            }
        }

        // Remaining domain event types (e.g. `checkpoint.rollback-requested`, `thread.visit-recorded`,
        // `run.background-work-cancelled`, `run.output-submitted`) are recorded in the event log.
        _ => {}
    }

    tx.execute(
        "INSERT INTO orchestration_v2_projection_metadata (
            projection_name, schema_version, last_sequence, updated_at
        ) VALUES (?1, ?2, ?3, ?4)
        ON CONFLICT(projection_name) DO UPDATE SET
            schema_version = excluded.schema_version,
            last_sequence = MAX(orchestration_v2_projection_metadata.last_sequence, excluded.last_sequence),
            updated_at = excluded.updated_at",
        params![
            PROJECTION_NAME_ORCHESTRATION_V2,
            PROJECTION_SCHEMA_VERSION,
            stored.sequence as i64,
            occurred_at,
        ],
    )?;

    Ok(())
}

/// Clears all `orchestration_v2_projection_*` tables and deterministically replays every
/// V2 thread event in `orchestration_events` in ascending sequence order.
pub fn rebuild_projections_in_tx(tx: &Transaction<'_>) -> Result<u64, StoreError> {
    tx.execute_batch(
        "DELETE FROM orchestration_v2_projection_subagents;
         DELETE FROM orchestration_v2_projection_context_transfers;
         DELETE FROM orchestration_v2_projection_context_handoffs;
         DELETE FROM orchestration_v2_projection_checkpoints;
         DELETE FROM orchestration_v2_projection_checkpoint_scopes;
         DELETE FROM orchestration_v2_turn_item_positions;
         DELETE FROM orchestration_v2_projection_turn_items;
         DELETE FROM orchestration_v2_projection_plans;
         DELETE FROM orchestration_v2_projection_messages;
         DELETE FROM orchestration_v2_projection_runtime_requests;
         DELETE FROM orchestration_v2_projection_provider_turns;
         DELETE FROM orchestration_v2_projection_provider_threads;
         DELETE FROM orchestration_v2_projection_provider_session_bindings;
         DELETE FROM orchestration_v2_projection_provider_sessions;
         DELETE FROM orchestration_v2_projection_nodes;
         DELETE FROM orchestration_v2_projection_run_attempts;
         DELETE FROM orchestration_v2_projection_runs;
         DELETE FROM orchestration_v2_projection_threads;
         DELETE FROM orchestration_v2_projection_turn_item_counts;
         DELETE FROM orchestration_v2_projection_thread_item_counts;
         DELETE FROM orchestration_v2_projection_metadata WHERE projection_name IN ('thread-projections', 'orchestration_v2');",
    )?;

    let events: Vec<StoredDomainEvent> = {
        let mut stmt = tx.prepare(
            "SELECT sequence, event_id, command_id, stream_id, event_type,
                    occurred_at, payload_json, metadata_json
             FROM orchestration_events
             WHERE application_event_version = 2
               AND aggregate_kind = 'thread'
             ORDER BY sequence ASC",
        )?;
        let rows = stmt.query_map([], decode_stored_event_row)?;
        let mut collected = Vec::new();
        for r in rows {
            match r? {
                Ok(ev) => collected.push(ev),
                Err(e) => return Err(StoreError::InvalidData(e)),
            }
        }
        collected
    };

    let mut last_seq = 0u64;
    for stored in &events {
        apply_event_to_projections_in_tx(tx, stored, None)?;
        last_seq = stored.sequence;
    }
    Ok(last_seq)
}

fn load_json_rows(
    conn: &Connection,
    sql: &str,
    thread_id: &str,
) -> Result<Vec<Value>, StoreError> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(params![thread_id], |r| r.get::<_, String>(0))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(serde_json::from_str(&row?)?);
    }
    Ok(out)
}

/// Loads the complete `OrchestrationV2ThreadProjection` including inherited fork turn items
/// resolved via `fork_run_ids_json` (preserving fork membership across ordinal gaps).
pub fn load_thread_projection_in_conn(
    conn: &Connection,
    thread_id: &ThreadId,
) -> Result<Option<OrchestrationV2ThreadProjection>, StoreError> {
    let tid = thread_id.as_str();
    let row: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT payload_json, fork_run_ids_json
             FROM orchestration_v2_projection_threads
             WHERE thread_id = ?1",
            params![tid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((thread_json, fork_run_ids_json)) = row else {
        return Ok(None);
    };
    let thread: OrchestrationV2AppThread = serde_json::from_str(&thread_json)?;
    let runs = load_json_rows(
        conn,
        "SELECT payload_json FROM orchestration_v2_projection_runs WHERE thread_id = ?1 ORDER BY ordinal ASC",
        tid,
    )?;
    let attempts = load_json_rows(
        conn,
        "SELECT payload_json FROM orchestration_v2_projection_run_attempts WHERE thread_id = ?1 ORDER BY attempt_ordinal ASC",
        tid,
    )?;
    let nodes = load_json_rows(
        conn,
        "SELECT payload_json FROM orchestration_v2_projection_nodes WHERE thread_id = ?1 ORDER BY rowid ASC",
        tid,
    )?;
    let subagents = load_json_rows(
        conn,
        "SELECT payload_json FROM orchestration_v2_projection_subagents WHERE thread_id = ?1 ORDER BY started_at ASC, subagent_id ASC",
        tid,
    )?;
    let provider_sessions = load_json_rows(
        conn,
        "SELECT payload_json FROM orchestration_v2_projection_provider_sessions WHERE thread_id = ?1 ORDER BY updated_at ASC",
        tid,
    )?;
    let provider_threads = load_json_rows(
        conn,
        "SELECT payload_json FROM orchestration_v2_projection_provider_threads WHERE thread_id = ?1 ORDER BY updated_at ASC",
        tid,
    )?;
    let provider_turns = load_json_rows(
        conn,
        "SELECT payload_json FROM orchestration_v2_projection_provider_turns WHERE thread_id = ?1 ORDER BY ordinal ASC",
        tid,
    )?;
    let runtime_requests = load_json_rows(
        conn,
        "SELECT payload_json FROM orchestration_v2_projection_runtime_requests WHERE thread_id = ?1 ORDER BY created_at ASC",
        tid,
    )?;
    let messages = load_json_rows(
        conn,
        "SELECT payload_json FROM orchestration_v2_projection_messages WHERE thread_id = ?1 ORDER BY created_at ASC, message_id ASC",
        tid,
    )?;
    let plans = load_json_rows(
        conn,
        "SELECT payload_json FROM orchestration_v2_projection_plans WHERE thread_id = ?1 ORDER BY rowid ASC",
        tid,
    )?;
    let checkpoint_scopes = load_json_rows(
        conn,
        "SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes WHERE thread_id = ?1 ORDER BY ordinal_within_parent ASC",
        tid,
    )?;
    let checkpoints = load_json_rows(
        conn,
        "SELECT payload_json FROM orchestration_v2_projection_checkpoints WHERE thread_id = ?1 ORDER BY ordinal_within_scope ASC",
        tid,
    )?;
    let context_handoffs = load_json_rows(
        conn,
        "SELECT payload_json FROM orchestration_v2_projection_context_handoffs WHERE thread_id = ?1 ORDER BY updated_at ASC",
        tid,
    )?;
    let context_transfers = load_json_rows(
        conn,
        "SELECT payload_json FROM orchestration_v2_projection_context_transfers WHERE target_thread_id = ?1 OR source_thread_id = ?1 ORDER BY updated_at ASC",
        tid,
    )?;

    let turn_items: Vec<OrchestrationV2TurnItem> = {
        let mut stmt = conn.prepare(
            "SELECT ti.payload_json
             FROM orchestration_v2_projection_turn_items AS ti
             LEFT JOIN orchestration_v2_turn_item_positions AS pos
               ON pos.thread_id = ti.thread_id AND pos.turn_item_id = ti.turn_item_id
             WHERE ti.thread_id = ?1
             ORDER BY COALESCE(pos.ordinal, ti.ordinal) ASC, ti.turn_item_id ASC",
        )?;
        let rows = stmt.query_map(params![tid], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(serde_json::from_str(&r?)?);
        }
        out
    };

    let mut visible_turn_items = Vec::new();

    // Inherit turn items from fork parent runs recorded in `fork_run_ids_json`.
    if let (
        Some(OrchestrationV2ForkedFrom::Run {
            thread_id: source_thread_id,
            ..
        }),
        Some(fork_ids_json),
    ) = (&thread.forked_from, fork_run_ids_json.as_deref())
    {
        let mut stmt = conn.prepare(
            "SELECT ti.payload_json
             FROM orchestration_v2_projection_turn_items AS ti
             WHERE ti.thread_id = ?1
               AND ti.run_id IN (SELECT value FROM json_each(?2))
             ORDER BY ti.ordinal ASC, ti.turn_item_id ASC",
        )?;
        let rows = stmt.query_map(params![source_thread_id.as_str(), fork_ids_json], |r| {
            r.get::<_, String>(0)
        })?;
        for r in rows {
            let item: OrchestrationV2TurnItem = serde_json::from_str(&r?)?;
            let pos = visible_turn_items.len() as u64;
            visible_turn_items.push(OrchestrationV2ProjectedTurnItem {
                position: pos,
                visibility: ProjectedTurnItemVisibility::Inherited,
                source_thread_id: source_thread_id.clone(),
                source_item_id: item.base.id.clone(),
                item,
            });
        }
    }

    for item in &turn_items {
        let pos = visible_turn_items.len() as u64;
        visible_turn_items.push(OrchestrationV2ProjectedTurnItem {
            position: pos,
            visibility: ProjectedTurnItemVisibility::Local,
            source_thread_id: thread.id.clone(),
            source_item_id: item.base.id.clone(),
            item: item.clone(),
        });
    }

    let updated_at = thread.updated_at.clone();
    Ok(Some(OrchestrationV2ThreadProjection {
        thread,
        runs,
        attempts,
        nodes,
        subagents,
        provider_sessions,
        provider_threads,
        provider_turns,
        runtime_requests,
        messages,
        plans,
        turn_items,
        checkpoint_scopes,
        checkpoints,
        context_handoffs,
        context_transfers,
        visible_turn_items,
        updated_at,
    }))
}

/// Loads `ThreadDeciderState` for pure command evaluation.
pub fn load_decider_state_in_conn(
    conn: &Connection,
    thread_id: &ThreadId,
    fork_source_thread_id: Option<&ThreadId>,
) -> Result<ThreadDeciderState, StoreError> {
    let mut state = ThreadDeciderState::default();
    if let Some(proj) = load_thread_projection_in_conn(conn, thread_id)? {
        state.next_turn_item_ordinal = proj
            .turn_items
            .iter()
            .map(|i| i.base.ordinal.saturating_add(1))
            .max()
            .unwrap_or(0);
        state.runs = parse_decider_runs(&proj.runs);
        for msg in &proj.messages {
            if let (Some(id), Some(text)) = (str_field(msg, "id"), str_field(msg, "text")) {
                state.messages.insert(id.to_owned(), text.to_owned());
            }
        }
        for req in &proj.runtime_requests {
            if let (Some(id), Some(node_id), Some(kind), Some(status)) = (
                str_field(req, "id").and_then(|s| RuntimeRequestId::new(s).ok()),
                str_field(req, "nodeId").and_then(|s| NodeId::new(s).ok()),
                str_field(req, "kind"),
                str_field(req, "status"),
            ) {
                let provider_session_id = str_field(req, "providerSessionId")
                    .and_then(|s| ProviderSessionId::new(s).ok())
                    .unwrap_or_else(|| {
                        ProviderSessionId::new("session-unknown").expect("valid fallback")
                    });
                let provider_turn_id = str_field(req, "providerTurnId")
                    .and_then(|s| ProviderTurnId::new(s).ok());
                state.runtime_requests.push(DeciderRuntimeRequestState {
                    id,
                    thread_id: thread_id.clone(),
                    node_id,
                    provider_session_id,
                    provider_turn_id,
                    kind: kind.to_owned(),
                    status: status.to_owned(),
                });
            }
        }
        for cp in &proj.checkpoints {
            if let (Some(id), Some(scope_id), Some(node_id)) = (
                str_field(cp, "id").and_then(|s| CheckpointId::new(s).ok()),
                str_field(cp, "scopeId").and_then(|s| CheckpointScopeId::new(s).ok()),
                str_field(cp, "nodeId").and_then(|s| NodeId::new(s).ok()),
            ) {
                state.checkpoints.push(DeciderCheckpointState {
                    id,
                    scope_id,
                    run_id: str_field(cp, "runId").and_then(|s| RunId::new(s).ok()),
                    node_id,
                    ordinal_within_scope: i64_field(cp, "ordinalWithinScope")
                        .unwrap_or(0)
                        .max(0) as u64,
                    app_run_ordinal: i64_field(cp, "appRunOrdinal").map(|v| v.max(0) as u64),
                    status: str_field(cp, "status").unwrap_or("ready").to_owned(),
                });
            }
        }
        state.active_provider_session_id = proj
            .provider_sessions
            .iter()
            .rev()
            .find(|s| str_field(s, "status") != Some("detached"))
            .and_then(|s| str_field(s, "id").or_else(|| str_field(s, "providerSessionId")))
            .and_then(|s| ProviderSessionId::new(s).ok());
        state.active_provider_turn_id = proj
            .provider_turns
            .iter()
            .rev()
            .find(|t| matches!(str_field(t, "status"), Some("starting" | "running" | "waiting")))
            .and_then(|t| str_field(t, "id"))
            .and_then(|s| ProviderTurnId::new(s).ok());
        state.has_pending_merge_back = proj.context_transfers.iter().any(|t| {
            str_field(t, "type") == Some("merge_back")
                && str_field(t, "targetThreadId") == Some(thread_id.as_str())
                && str_field(t, "status") == Some("pending")
        });
        state.thread = Some(proj.thread);
    }

    if let Some(src_tid) = fork_source_thread_id {
        let src_runs = load_json_rows(
            conn,
            "SELECT payload_json FROM orchestration_v2_projection_runs WHERE thread_id = ?1 ORDER BY ordinal ASC",
            src_tid.as_str(),
        )?;
        state.fork_source_runs = parse_decider_runs(&src_runs);
    }
    Ok(state)
}

fn parse_decider_runs(runs: &[Value]) -> Vec<DeciderRunState> {
    let mut out = Vec::with_capacity(runs.len());
    for r in runs {
        let (Some(id), Some(thread_id), Some(provider_instance_id), Some(requested_at)) = (
            str_field(r, "id").and_then(|s| RunId::new(s).ok()),
            str_field(r, "threadId").and_then(|s| ThreadId::new(s).ok()),
            str_field(r, "providerInstanceId")
                .or_else(|| str_field(r, "provider"))
                .and_then(|s| ProviderInstanceId::new(s).ok()),
            str_field(r, "requestedAt").and_then(|s| IsoDateTime::new(s).ok()),
        ) else {
            continue;
        };
        let status: DeciderRunStatus = r
            .get("status")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or(DeciderRunStatus::Queued);
        let model_selection: ModelSelection = r
            .get("modelSelection")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_else(|| ModelSelection {
                instance_id: provider_instance_id.clone(),
                model: canicode_protocol::primitives::TrimmedNonEmptyString::new("default")
                    .expect("non-empty"),
                options: None,
            });
        out.push(DeciderRunState {
            id,
            thread_id,
            ordinal: i64_field(r, "ordinal").unwrap_or(0).max(0) as u64,
            provider_instance_id,
            provider_thread_id: str_field(r, "providerThreadId")
                .and_then(|s| ProviderThreadId::new(s).ok()),
            active_attempt_id: str_field(r, "activeAttemptId")
                .and_then(|s| RunAttemptId::new(s).ok()),
            root_node_id: str_field(r, "rootNodeId").and_then(|s| NodeId::new(s).ok()),
            user_message_id: str_field(r, "userMessageId").and_then(|s| MessageId::new(s).ok()),
            checkpoint_id: str_field(r, "checkpointId").and_then(|s| CheckpointId::new(s).ok()),
            context_handoff_id: str_field(r, "contextHandoffId")
                .and_then(|s| ContextHandoffId::new(s).ok()),
            status,
            requested_at,
            started_at: str_field(r, "startedAt").and_then(|s| IsoDateTime::new(s).ok()),
            completed_at: str_field(r, "completedAt").and_then(|s| IsoDateTime::new(s).ok()),
            model_selection,
        });
    }
    out
}

fn blocked_on_thread_wait(run: &DeciderRunState, items: &[OrchestrationV2TurnItem]) -> bool {
    if run.status != DeciderRunStatus::Running {
        return false;
    }
    let mut waiting = false;
    for item in items {
        if item.base.run_id.as_ref() != Some(&run.id)
            || !matches!(item.base.status, ItemStatus::Running | ItemStatus::Waiting)
        {
            continue;
        }
        match item.kind.as_str() {
            "dynamic_tool" => {
                let name = item
                    .fields
                    .get("toolName")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let tool = name.rsplit("__").next().unwrap_or(name);
                if tool != "t3_thread_wait"
                    && !(tool == "delegate_task"
                        && item
                            .fields
                            .get("input")
                            .is_some_and(|input| input["mode"] == "wait"))
                {
                    return false;
                }
                waiting = true;
            }
            "subagent" if item.fields.get("origin").is_some_and(|o| o == "app_owned") => {}
            "command_execution" | "subagent" | "file_change" | "file_search" | "web_search"
            | "compaction" => return false,
            _ => {}
        }
    }
    waiting
}

fn idle_compaction(message: &Value) -> bool {
    message["role"] == "user"
        && (!message["idleCompaction"].is_null()
            || (message["createdBy"] == "agent" && message["creationSource"] == "server"))
        && message["attachments"].as_array().is_none_or(Vec::is_empty)
        && str_field(message, "text").is_some_and(|text| {
            text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
                .eq_ignore_ascii_case("/compact")
        })
}

fn shell_runs(proj: &OrchestrationV2ThreadProjection) -> Vec<DeciderRunState> {
    let mut runs = parse_decider_runs(&proj.runs);
    let silent: std::collections::HashSet<_> = proj
        .messages
        .iter()
        .filter(|m| idle_compaction(m))
        .filter_map(|m| str_field(m, "id"))
        .collect();
    if !silent.is_empty() {
        runs.retain(|run| {
            run.status == DeciderRunStatus::Failed
                || run
                    .user_message_id
                    .as_ref()
                    .is_none_or(|id| !silent.contains(id.as_str()))
                || proj.turn_items.iter().any(|item| {
                    item.kind == "compaction"
                        && item.base.status == ItemStatus::Failed
                        && item.base.run_id.as_ref() == Some(&run.id)
                })
        });
    }
    runs
}

fn root_failure<'a>(
    run: &DeciderRunState,
    items: &'a [OrchestrationV2TurnItem],
    session_error: Option<&str>,
) -> Option<&'a Value> {
    if run.status != DeciderRunStatus::Failed {
        return None;
    }
    let failure = items
        .iter()
        .filter(|item| {
            item.kind == "error"
                && item.base.status == ItemStatus::Failed
                && item.base.run_id.as_ref() == Some(&run.id)
                && item.base.node_id == run.root_node_id
        })
        .max_by_key(|item| {
            (
                item.base.updated_at.utc_ms(),
                item.base.ordinal,
                item.base.id.as_str(),
            )
        })?
        .fields
        .get("failure")?;
    // A different session error supersedes this failure, including its limit metadata.
    session_error
        .is_none_or(|e| failure["message"] == e)
        .then_some(failure)
}

fn latest_shell_run<'a>(
    runs: &'a [DeciderRunState],
    proj: &OrchestrationV2ThreadProjection,
    session_error: Option<&str>,
) -> Option<&'a DeciderRunState> {
    use DeciderRunStatus::{Cancelled, Queued};
    let executed = runs
        .iter()
        .filter(|r| r.status != Queued && !(r.status == Cancelled && r.started_at.is_none()))
        .max_by_key(|r| {
            (
                r.completed_at
                    .as_ref()
                    .map_or(i128::MAX, IsoDateTime::utc_ms),
                r.ordinal,
            )
        });
    if let Some(run) = executed
        && runs.last().is_some_and(|last| last.ordinal > run.ordinal)
        && root_failure(run, &proj.turn_items, session_error)
            .is_some_and(|f| f["class"] == "usage_limit")
    {
        return Some(run);
    }
    // Projection rows are read in ordinal order. A queued prompt cancelled by
    // steering belongs to the earlier run that continued working past it.
    runs.iter().rev().find(|r| {
        if r.status == Queued {
            return !proj
                .runs
                .iter()
                .any(|raw| raw["queueHeld"] == true && raw["id"] == r.id.as_str());
        }
        if r.status == Cancelled
            && r.started_at.is_none()
            && let Some(end) = &r.completed_at
        {
            return !runs.iter().any(|prior| {
                prior.ordinal < r.ordinal
                    && prior.status != Queued
                    && prior
                        .completed_at
                        .as_ref()
                        .is_none_or(|time| time.utc_ms() >= end.utc_ms())
            });
        }
        true
    })
}

fn shell_fields(
    proj: &OrchestrationV2ThreadProjection,
    latest: Option<&DeciderRunState>,
    activity: Option<&DeciderRunState>,
    session_error: Option<&str>,
) -> ExtraFields {
    let thread = &proj.thread;
    let pending_guests = thread
        .extra
        .get("guestShare")
        .and_then(|share| share["messages"].as_array())
        .map_or(0, |messages| {
            messages.iter().filter(|m| m["status"] == "pending").count()
        });
    let stop_requested = latest.is_some_and(|run| {
        proj.turn_items.iter().any(|item| {
            item.base.run_id.as_ref() == Some(&run.id)
                && item.kind == "run_interrupt_request"
                && item.base.status != ItemStatus::Cancelled
        })
    });
    let background_wake = latest.is_some_and(|run| {
        let Some(id) = &run.user_message_id else {
            return false;
        };
        proj.messages.iter().any(|m| {
            m["id"] == id.as_str()
                && m.get("delegatedCompletion").is_none()
                && m["notification"]["outcome"] == "updated"
                && matches!(
                    m["notification"]["source"]["kind"].as_str(),
                    Some("background_task" | "command" | "monitor")
                )
        }) && !proj
            .messages
            .iter()
            .any(|m| m["runId"] == run.id.as_str() && m["createdBy"] == "user")
    });
    let activity_start = activity.map(|run| {
        proj.runs
            .iter()
            .find(|r| r["id"] == run.id.as_str())
            .and_then(|r| str_field(r, "workStartedAt"))
            .unwrap_or_else(|| {
                run.started_at
                    .as_ref()
                    .unwrap_or(&run.requested_at)
                    .as_str()
            })
    });
    let goal = thread.active_provider_thread_id.as_ref().and_then(|id| {
        proj.provider_threads
            .iter()
            .find(|t| t["id"] == id.as_str())?
            .get("goal")
    });
    let failure = latest.and_then(|run| root_failure(run, &proj.turn_items, session_error));
    let authored_at = proj
        .messages
        .iter()
        .filter(|m| {
            m["role"] == "user" && m["createdBy"] == "user"
                && m.get("scheduledTaskId").is_none() && !idle_compaction(m)
        })
        .filter_map(|m| str_field(m, "updatedAt"))
        .max();
    let mut fields = ExtraFields::from([
        (
            "latestRunRequestedAt".into(),
            json!(latest.map(|r| &r.requested_at)),
        ),
        (
            "latestRunStartedAt".into(),
            json!(latest.and_then(|r| r.started_at.as_ref())),
        ),
        (
            "latestRunCompletedAt".into(),
            json!(latest.and_then(|r| r.completed_at.as_ref())),
        ),
        ("latestRunStopRequested".into(), json!(stop_requested)),
        ("latestRunBackgroundWake".into(), json!(background_wake)),
        (
            "activityRunStatus".into(),
            json!(activity.map(|r| r.status)),
        ),
        ("activityRunStartedAt".into(), json!(activity_start)),
        (
            "blockedOnThreadWait".into(),
            json!(activity.is_some_and(|r| blocked_on_thread_wait(r, &proj.turn_items))),
        ),
        ("pendingGuestMessageCount".into(), json!(pending_guests)),
        ("latestUserAuthoredMessageAt".into(), json!(authored_at)),
        ("goal".into(), json!(goal)),
        ("unsettledAt".into(), json!(thread.unsettled_at)),
        ("snoozedUntil".into(), json!(thread.snoozed_until)),
        ("pinnedAt".into(), json!(thread.pinned_at)),
        ("lastVisitedAt".into(), json!(thread.last_visited_at)),
        ("deletedAt".into(), json!(thread.deleted_at)),
    ]);
    fields.insert(
        "lastError".into(),
        json!(session_error.or_else(|| failure.and_then(|f| str_field(f, "message")))),
    );
    fields.insert(
        "lastErrorClass".into(),
        json!(failure.and_then(|f| f.get("class"))),
    );
    fields.insert(
        "lastErrorCode".into(),
        json!(failure.and_then(|f| f.get("code"))),
    );
    fields.insert(
        "usageLimitResetAt".into(),
        json!(
            failure
                .filter(|f| f["class"] == "usage_limit")
                .and_then(|f| f.get("resetAt"))
        ),
    );
    // Whitelist shell metadata: never forward the thread's entire extension map.
    for key in [
        "snoozedAt",
        "limitRecovery",
        "autoSettleDisabledAt",
        "pinOrderKey",
        "group",
        "opens",
        "titleRegeneration",
        "lastTitleRegeneration",
    ] {
        fields.insert(key.into(), json!(thread.extra.get(key)));
    }
    for key in [
        "pullRequests",
        "linkedPullRequest",
        "branchPullRequest",
        "issues",
        "activeOrderKey",
        "handoff",
        "toolOverrides",
        "tags",
    ] {
        if let Some(value) = thread.extra.get(key) {
            fields.insert(key.into(), value.clone());
        }
    }
    for (key, value) in [
        ("threadKind", json!(thread.thread_kind)),
        ("historyOrigin", json!(thread.history_origin)),
        ("linkOrigin", json!(thread.link_origin)),
        ("paperclipPolicy", json!(thread.paperclip_policy)),
        ("delegatedFrom", json!(thread.delegated_from)),
        ("workflowRun", json!(thread.workflow_run)),
    ] {
        if !value.is_null() {
            fields.insert(key.into(), value);
        }
    }
    fields
}

/// Builds a concise `OrchestrationV2ThreadShell` summary from a thread's stored projection.
pub fn load_thread_shell_in_conn(
    conn: &Connection,
    thread_id: &ThreadId,
) -> Result<Option<OrchestrationV2ThreadShell>, StoreError> {
    let Some(proj) = load_thread_projection_in_conn(conn, thread_id)? else {
        return Ok(None);
    };
    Ok(Some(thread_shell_from_projection(proj)))
}

fn thread_shell_from_projection(
    proj: OrchestrationV2ThreadProjection,
) -> OrchestrationV2ThreadShell {
    let session_error = proj
        .provider_sessions
        .iter()
        .rev()
        .find(|s| s["providerInstanceId"] == proj.thread.provider_instance_id.as_str())
        .and_then(|s| str_field(s, "lastError"));
    let decider_runs = shell_runs(&proj);
    let latest_run = latest_shell_run(&decider_runs, &proj, session_error);
    let activity = decider_runs.iter().rev().find(|r| {
        matches!(
            r.status,
            DeciderRunStatus::Preparing
                | DeciderRunStatus::Starting
                | DeciderRunStatus::Running
                | DeciderRunStatus::Waiting
        )
    });
    let active_run = decider_runs.iter().rev().find(|r| {
        matches!(
            r.status,
            DeciderRunStatus::Preparing | DeciderRunStatus::Starting | DeciderRunStatus::Running
        )
    });
    let pending_req = proj
        .runtime_requests
        .iter()
        .find(|r| str_field(r, "status") == Some("pending"))
        .cloned();
    use OrchestrationV2ShellThreadStatus as Status;
    let status = match latest_run.map(|r| r.status) {
        Some(DeciderRunStatus::Queued) => Status::Queued,
        Some(DeciderRunStatus::Preparing) => Status::Preparing,
        Some(DeciderRunStatus::Starting) => Status::Starting,
        Some(DeciderRunStatus::Running) => Status::Running,
        Some(DeciderRunStatus::Waiting) => Status::Waiting,
        Some(DeciderRunStatus::Interrupting) => Status::Interrupting,
        Some(DeciderRunStatus::Completed) => Status::Completed,
        Some(DeciderRunStatus::Interrupted) => Status::Interrupted,
        Some(DeciderRunStatus::Failed) => Status::Failed,
        Some(DeciderRunStatus::Cancelled) => Status::Cancelled,
        Some(DeciderRunStatus::RolledBack) | None => Status::Idle,
    };
    let latest_user_message_at = proj
        .messages
        .iter()
        .filter(|m| str_field(m, "role") == Some("user") && !idle_compaction(m))
        .filter_map(|m| str_field(m, "updatedAt").or_else(|| str_field(m, "createdAt")))
        .max()
        .and_then(|s| IsoDateTime::new(s).ok());
    let extra = shell_fields(&proj, latest_run, activity, session_error);
    let has_actionable_proposed_plan = proj
        .plans
        .iter()
        .any(|p| str_field(p, "status") == Some("proposed"));

    OrchestrationV2ThreadShell {
        created_by: proj.thread.created_by,
        creation_source: proj.thread.creation_source,
        id: proj.thread.id,
        project_id: proj.thread.project_id,
        title: proj.thread.title.into_inner(),
        provider_instance_id: proj.thread.provider_instance_id,
        model_selection: proj.thread.model_selection,
        runtime_mode: proj.thread.runtime_mode,
        interaction_mode: proj.thread.interaction_mode,
        branch: proj.thread.branch,
        worktree_path: proj.thread.worktree_path,
        lineage: proj.thread.lineage,
        forked_from: proj.thread.forked_from,
        active_provider_thread_id: proj.thread.active_provider_thread_id,
        latest_run_id: latest_run.map(|r| r.id.clone()),
        active_run_id: active_run.map(|r| r.id.clone()),
        status,
        pending_runtime_request: pending_req,
        // Shell subscribers receive metadata, never transcript bodies.
        latest_visible_message: None,
        latest_user_message_at,
        has_actionable_proposed_plan,
        pending_background_tasks: Vec::new(),
        provider_instance_history: Vec::new(),
        item_count: proj.turn_items.len() as u64,
        visible_item_count: proj.visible_turn_items.len() as u64,
        created_at: proj.thread.created_at,
        updated_at: proj.thread.updated_at,
        archived_at: proj.thread.archived_at,
        settled_override: proj.thread.settled_override,
        settled_at: proj.thread.settled_at,
        extra,
    }
}

#[derive(Clone)]
pub struct OrchestrationStore {
    storage: Storage,
}

impl OrchestrationStore {
    pub fn new(storage: Storage) -> Self {
        Self { storage }
    }

    pub fn storage(&self) -> &Storage {
        &self.storage
    }

    pub async fn get_receipt(
        &self,
        command_id: &CommandId,
    ) -> Result<Option<CommandReceipt>, StoreError> {
        let cid = command_id.clone();
        self.storage
            .read(move |conn| get_receipt_in_conn(conn, &cid))
            .await
    }

    pub async fn read_events(
        &self,
        thread_id: Option<ThreadId>,
        after_sequence: u64,
        through_sequence: Option<u64>,
        limit: usize,
    ) -> Result<Vec<StoredDomainEvent>, StoreError> {
        let through = through_sequence.unwrap_or(i64::MAX as u64) as i64;
        let after = after_sequence as i64;
        let lim = limit.max(1) as i64;
        self.storage
            .read(move |conn| -> Result<Vec<StoredDomainEvent>, StoreError> {
                let mut out = Vec::new();
                if let Some(tid) = thread_id {
                    let mut stmt = conn.prepare(
                        "SELECT sequence, event_id, command_id, stream_id, event_type,
                                occurred_at, payload_json, metadata_json
                         FROM orchestration_events
                         WHERE application_event_version = 2
                           AND aggregate_kind = 'thread'
                           AND stream_id = ?1
                           AND sequence > ?2
                           AND sequence <= ?3
                         ORDER BY sequence ASC
                         LIMIT ?4",
                    )?;
                    let rows = stmt.query_map(
                        params![tid.as_str(), after, through, lim],
                        decode_stored_event_row,
                    )?;
                    for r in rows {
                        match r? {
                            Ok(ev) => out.push(ev),
                            Err(e) => return Err(StoreError::InvalidData(e)),
                        }
                    }
                } else {
                    let mut stmt = conn.prepare(
                        "SELECT sequence, event_id, command_id, stream_id, event_type,
                                occurred_at, payload_json, metadata_json
                         FROM orchestration_events
                         WHERE application_event_version = 2
                           AND aggregate_kind = 'thread'
                           AND sequence > ?1
                           AND sequence <= ?2
                         ORDER BY sequence ASC
                         LIMIT ?3",
                    )?;
                    let rows = stmt.query_map(params![after, through, lim], decode_stored_event_row)?;
                    for r in rows {
                        match r? {
                            Ok(ev) => out.push(ev),
                            Err(e) => return Err(StoreError::InvalidData(e)),
                        }
                    }
                }
                Ok(out)
            })
            .await
    }

    pub async fn latest_sequence(&self, thread_id: Option<ThreadId>) -> Result<u64, StoreError> {
        self.storage
            .read(move |conn| latest_sequence_in_conn(conn, thread_id.as_ref()))
            .await
    }

    pub(crate) async fn thread_snapshot(
        &self,
        thread_id: ThreadId,
    ) -> Result<Option<(OrchestrationV2ThreadProjection, u64)>, StoreError> {
        self.storage
            .read(move |conn| {
                // A pooled WAL reader alone does not pin the snapshot across SELECTs.
                let tx = conn.unchecked_transaction()?;
                let Some(projection) = load_thread_projection_in_conn(&tx, &thread_id)? else {
                    return Ok(None);
                };
                let sequence = latest_sequence_in_conn(&tx, Some(&thread_id))?;
                tx.commit()?;
                Ok(Some((projection, sequence)))
            })
            .await
    }

    pub async fn load_thread_projection(
        &self,
        thread_id: &ThreadId,
    ) -> Result<Option<OrchestrationV2ThreadProjection>, StoreError> {
        let tid = thread_id.clone();
        self.storage
            .read(move |conn| load_thread_projection_in_conn(conn, &tid))
            .await
    }

    pub async fn load_thread_shell(
        &self,
        thread_id: &ThreadId,
    ) -> Result<Option<OrchestrationV2ThreadShell>, StoreError> {
        let tid = thread_id.clone();
        self.storage
            .read(move |conn| load_thread_shell_in_conn(conn, &tid))
            .await
    }

    pub async fn load_decider_state(
        &self,
        thread_id: &ThreadId,
        fork_source_thread_id: Option<ThreadId>,
    ) -> Result<ThreadDeciderState, StoreError> {
        let tid = thread_id.clone();
        self.storage
            .read(move |conn| load_decider_state_in_conn(conn, &tid, fork_source_thread_id.as_ref()))
            .await
    }

    /// Rebuilds all `orchestration_v2_projection_*` tables by replaying `orchestration_events`.
    pub async fn rebuild_projections(&self) -> Result<u64, StoreError> {
        self.storage.write_tx(rebuild_projections_in_tx).await
    }

    pub async fn get_fork_run_ids(
        &self,
        thread_id: &ThreadId,
    ) -> Result<Option<Vec<String>>, StoreError> {
        let tid = thread_id.as_str().to_owned();
        self.storage
            .read(move |conn| -> Result<Option<Vec<String>>, StoreError> {
                let raw: Option<Option<String>> = conn
                    .query_row(
                        "SELECT fork_run_ids_json FROM orchestration_v2_projection_threads WHERE thread_id = ?1",
                        params![tid],
                        |r| r.get(0),
                    )
                    .optional()?;
                match raw.flatten() {
                    Some(json_str) => Ok(Some(serde_json::from_str(&json_str)?)),
                    None => Ok(None),
                }
            })
            .await
    }
}

/// Implements frozen `traits::CoreSinkTrait` against `core_event`, `core_outbox`,
/// `core_checkpoint`, and `core_usage` (kept strictly separate from Node's
/// `orchestration_v2_effect_outbox`).
#[derive(Clone)]
pub struct CoreLedgerSink {
    storage: Storage,
}

impl CoreLedgerSink {
    pub fn new(storage: Storage) -> Self {
        Self { storage }
    }
}

fn map_storage_err(err: StorageError) -> TraitError {
    TraitError::Internal(err.to_string())
}

#[async_trait]
impl CoreSinkTrait for CoreLedgerSink {
    async fn append_event(&self, event: CoreEventEnvelope) -> Result<i64, TraitError> {
        let payload_json =
            serde_json::to_string(&event.payload).map_err(|e| TraitError::InvalidArgument(e.to_string()))?;
        let seq = event.aggregate_sequence;
        self.storage
            .write(move |conn| -> Result<i64, StorageError> {
                conn.execute(
                    "INSERT INTO core_event (
                        event_id, aggregate_id, aggregate_sequence, event_type,
                        objective_id, occurred_at, actor_id, actor_type,
                        causation_id, correlation_id, policy_version, payload_json
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                    params![
                        event.event_id,
                        event.aggregate_id,
                        event.aggregate_sequence,
                        event.event_type,
                        event.objective_id,
                        event.occurred_at,
                        event.actor_id,
                        event.actor_type,
                        event.causation_id,
                        event.correlation_id,
                        event.policy_version,
                        payload_json,
                    ],
                )?;
                Ok(seq)
            })
            .await
            .map_err(map_storage_err)
    }

    async fn record_outbox(&self, entry: CoreOutboxEntry) -> Result<(), TraitError> {
        let payload_json =
            serde_json::to_string(&entry.payload).map_err(|e| TraitError::InvalidArgument(e.to_string()))?;
        self.storage
            .write(move |conn| -> Result<(), StorageError> {
                conn.execute(
                    "INSERT OR IGNORE INTO core_outbox (
                        action_key, event_id, action_kind, payload_json,
                        state, delivery_attempts, receipt_ref, available_at
                    ) VALUES (?1, ?2, ?3, ?4, 'pending', 0, NULL, ?5)",
                    params![
                        entry.action_key,
                        entry.event_id,
                        entry.action_kind,
                        payload_json,
                        entry.available_at,
                    ],
                )?;
                Ok(())
            })
            .await
            .map_err(map_storage_err)
    }

    async fn record_checkpoint(&self, cp: CoreCheckpointRecord) -> Result<(), TraitError> {
        self.storage
            .write(move |conn| -> Result<(), StorageError> {
                conn.execute(
                    "INSERT INTO core_checkpoint (
                        checkpoint_id, task_id, session_generation, revision_id,
                        manifest_ref, semantic_ref, state, persistent_run_id,
                        absolute_authorization_expiry, policy_version, created_at
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, NULL, ?8, ?9)
                    ON CONFLICT(checkpoint_id) DO UPDATE SET
                        state = excluded.state,
                        manifest_ref = excluded.manifest_ref,
                        semantic_ref = excluded.semantic_ref",
                    params![
                        cp.checkpoint_id,
                        cp.task_id,
                        cp.session_generation,
                        cp.revision_id,
                        cp.manifest_ref,
                        cp.semantic_ref,
                        cp.state,
                        cp.policy_version,
                        cp.created_at,
                    ],
                )?;
                Ok(())
            })
            .await
            .map_err(map_storage_err)
    }

    async fn record_usage(&self, usage: CoreUsageRecord) -> Result<(), TraitError> {
        let telemetry_json = usage
            .telemetry
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|e| TraitError::InvalidArgument(e.to_string()))?;
        self.storage
            .write(move |conn| -> Result<(), StorageError> {
                conn.execute(
                    "INSERT OR IGNORE INTO core_usage (
                        usage_id, route_instance_id, provider_request_id, task_id,
                        objective_id, telemetry_json, input_tokens, cached_input_tokens,
                        output_tokens, cost_usd_micros, cost_kind, rate_card_ref,
                        raw_usage_ref, active_ms, queue_ms
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, NULL, NULL, NULL)",
                    params![
                        usage.usage_id,
                        usage.route_instance_id,
                        usage.provider_request_id,
                        usage.task_id,
                        usage.objective_id,
                        telemetry_json,
                        usage.input_tokens,
                        usage.cached_input_tokens,
                        usage.output_tokens,
                        usage.cost_usd_micros,
                        usage.cost_kind,
                        usage.rate_card_ref,
                    ],
                )?;
                Ok(())
            })
            .await
            .map_err(map_storage_err)
    }
}

/// Helper to read all rows from `orchestration_v2_projection_metadata`.
pub fn load_projection_watermarks_in_conn(
    conn: &Connection,
) -> Result<BTreeMap<String, u64>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT projection_name, last_sequence FROM orchestration_v2_projection_metadata",
    )?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
    let mut out = BTreeMap::new();
    for row in rows {
        let (name, seq) = row?;
        out.insert(name, u64::try_from(seq.max(0)).unwrap_or(0));
    }
    Ok(out)
}

#[cfg(test)]
mod shell_tests {
    use super::*;

    const NOW: &str = "2026-12-29T10:00:00.000Z";

    fn projection() -> OrchestrationV2ThreadProjection {
        serde_json::from_value(json!({
            "thread": {
                "id":"t", "projectId":"p", "title":"Test", "createdBy":"user", "creationSource":"web",
                "providerInstanceId":"codex", "modelSelection":{"instanceId":"codex","model":"test"},
                "interactionMode":"default", "runtimeMode":"full-access", "activeProviderThreadId":null,
                "lineage":{"parentThreadId":null, "relationshipToParent":null, "rootThreadId":"t"},
                "branch":null, "worktreePath":null, "forkedFrom":null, "settledOverride":null,
                "settledAt":null, "deletedAt":null, "archivedAt":null, "lastVisitedAt":null,
                "createdAt":NOW, "updatedAt":NOW
            },
            "runs":[{"id":"run","threadId":"t","rootNodeId":"root","ordinal":1,"status":"running",
                     "userMessageId":"prompt","providerInstanceId":"codex","requestedAt":NOW}],
            "messages":[], "attempts":[], "nodes":[], "subagents":[], "providerSessions":[],
            "providerThreads":[], "providerTurns":[], "runtimeRequests":[], "plans":[], "turnItems":[],
            "checkpointScopes":[], "checkpoints":[], "contextHandoffs":[], "contextTransfers":[],
            "visibleTurnItems":[], "updatedAt":NOW
        })).unwrap()
    }

    #[test]
    fn idle_compaction_does_not_replace_user_activity_but_typed_compact_does() {
        for (actor, source, on_return, silent) in [
            ("agent", "server", false, true),
            ("user", "web", true, true),
            ("user", "mobile", false, false),
        ] {
            let mut proj = projection();
            let mut msg = json!({
                "id":"prompt", "role":"user", "createdBy":actor, "creationSource":source,
                "text":" /compact ", "attachments":[], "updatedAt":NOW
            });
            if on_return {
                msg["idleCompaction"] = json!("onReturn");
            }
            proj.messages.push(msg);
            let shell = thread_shell_from_projection(proj.clone());
            assert_eq!(shell.latest_run_id.is_none(), silent);
            assert_eq!(shell.active_run_id.is_none(), silent);
            assert_eq!(shell.extra["activityRunStatus"].is_null(), silent);
            assert_eq!(shell.latest_user_message_at.is_none(), silent);
            assert_eq!(shell.extra["latestUserAuthoredMessageAt"].is_null(), silent);
            proj.runs[0]["status"] = json!("failed");
            let failed = thread_shell_from_projection(proj);
            assert_eq!(failed.status, OrchestrationV2ShellThreadStatus::Failed);
            assert_eq!(failed.latest_run_id.unwrap().as_str(), "run");
        }
    }

    #[test]
    fn latest_failed_root_turn_supplies_limit_unless_session_error_supersedes_it() {
        let mut proj = projection();
        proj.runs[0]["status"] = json!("failed");
        proj.runs[0]["completedAt"] = json!(NOW);
        let item = |node: &str, ordinal: u64, message: &str| {
            serde_json::from_value(json!({
                "id":format!("error-{ordinal}"), "type":"error","threadId":"t","runId":"run",
                "nodeId":node,"ordinal":ordinal,"status":"failed","title":"Usage limit reached",
                "providerThreadId":null,"providerTurnId":null,"nativeItemRef":null,"parentItemId":null,
                "startedAt":NOW,"completedAt":NOW,"updatedAt":NOW,
                "failure":{"message":message,"class":"usage_limit","code":"usageLimitExceeded",
                    "resetAt":"2099-01-01T00:00:00.000Z","retryable":null}
            })).unwrap()
        };
        proj.turn_items = vec![
            item("root", 1, "Previous error"),
            item("root", 2, "Plan limit reached."),
            item("child", 3, "Child failure"),
        ];
        let shell = thread_shell_from_projection(proj.clone());
        assert_eq!(shell.extra["lastError"], "Plan limit reached.");
        assert_eq!(shell.extra["lastErrorClass"], "usage_limit");
        assert_eq!(shell.extra["lastErrorCode"], "usageLimitExceeded");
        assert_eq!(shell.extra["usageLimitResetAt"], "2099-01-01T00:00:00.000Z");
        proj.runs.push(
            json!({"id":"next","threadId":"t","providerInstanceId":"codex",
            "requestedAt":NOW,"ordinal":2,"status":"queued"}),
        );
        let queued = thread_shell_from_projection(proj.clone());
        assert_eq!(queued.latest_run_id.unwrap().as_str(), "run");
        assert_eq!(queued.extra["lastErrorClass"], "usage_limit");
        proj.runs.pop();
        proj.provider_sessions
            .push(json!({"providerInstanceId":"codex","lastError":"Disconnected"}));
        let replaced = thread_shell_from_projection(proj);
        assert_eq!(replaced.extra["lastError"], "Disconnected");
        for key in ["lastErrorClass", "lastErrorCode", "usageLimitResetAt"] {
            assert_eq!(replaced.extra[key], Value::Null);
        }
    }
}
