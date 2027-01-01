#![forbid(unsafe_code)]

//! Canonical core ledger persistence (`CoreLedger`, `CoreSink`) implementing [`CoreSinkTrait`],
//! deterministic JSON canonicalization/SHA-256 digest parity with `CoreLedger.ts`, durable
//! cancellation receipts with replay validation, and crash/process-loss recovery.

use std::collections::HashSet;

use async_trait::async_trait;
use chrono::Utc;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::storage::{Storage, StorageError};
use crate::traits::{
    CoreCheckpointRecord, CoreEventEnvelope, CoreOutboxEntry, CoreSinkTrait, CoreUsageRecord,
    TraitError,
};

pub const CORE_POLICY_VERSION: &str = "1.1";

/// Internal adapter error satisfying `Storage::write_tx` and `Storage::read` bounds
/// (`From<StorageError> + From<rusqlite::Error>`) without modifying frozen `traits.rs`.
pub(crate) struct LedgerTxError(pub TraitError);

impl LedgerTxError {
    pub(crate) fn into_trait_error(self) -> TraitError {
        self.0
    }
}

impl From<TraitError> for LedgerTxError {
    fn from(err: TraitError) -> Self {
        Self(err)
    }
}

impl From<StorageError> for LedgerTxError {
    fn from(err: StorageError) -> Self {
        Self(TraitError::Internal(format!("storage error: {err}")))
    }
}

impl From<rusqlite::Error> for LedgerTxError {
    fn from(err: rusqlite::Error) -> Self {
        Self(TraitError::Internal(format!("sqlite error: {err}")))
    }
}

// ---------------------------------------------------------------------------
// Canonical JSON ordering & SHA-256 digest (parity with CoreLedger.ts:digest)
// ---------------------------------------------------------------------------

/// Parses a canonical ECMA-262 array index key (`0..=4294967294`, no leading zeros except `"0"`).
fn parse_js_array_index(key: &str) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    if !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let parsed: u32 = key.parse().ok()?;
    (parsed < u32::MAX).then_some(parsed)
}

/// Compares two object keys in JavaScript `OrdinaryOwnPropertyKeys` + UTF-16 sort order,
/// matching `Object.fromEntries(Object.entries(v).sort(...))` in `CoreLedger.ts:digest`.
fn cmp_js_object_key(a: &str, b: &str) -> std::cmp::Ordering {
    match (parse_js_array_index(a), parse_js_array_index(b)) {
        (Some(ia), Some(ib)) => ia.cmp(&ib),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.encode_utf16().cmp(b.encode_utf16()),
    }
}

/// Formats a finite `f64` using ECMA-262 `Number::toString` rules (matching JS `JSON.stringify`).
fn format_js_f64(val: f64, out: &mut String) {
    if !val.is_finite() {
        out.push_str("null");
        return;
    }
    if val == 0.0 {
        out.push('0');
        return;
    }
    let abs = if val.is_sign_negative() {
        out.push('-');
        -val
    } else {
        val
    };
    // Rust's `{:e}` emits shortest round-trip decimal significand & exponent (Dragonbox).
    let sci = format!("{abs:e}");
    let (mantissa, exp_str) = sci.split_once('e').expect("scientific format contains e");
    let exp: i32 = exp_str.parse().expect("valid exponent");
    let digits: String = mantissa.chars().filter(|&c| c != '.').collect();
    let k = digits.len() as i32;
    let n = exp + 1; // value = digits * 10^(n - k)

    if k <= n && n <= 21 {
        out.push_str(&digits);
        for _ in 0..(n - k) {
            out.push('0');
        }
    } else if 0 < n && n <= 21 {
        let split = n as usize;
        out.push_str(&digits[..split]);
        out.push('.');
        out.push_str(&digits[split..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        out.push_str(&digits);
    } else {
        if k == 1 {
            out.push_str(&digits);
        } else {
            out.push_str(&digits[..1]);
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        let e_val = n - 1;
        if e_val >= 0 {
            out.push('+');
        }
        out.push_str(&e_val.to_string());
    }
}

fn write_canonical_json(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            if let Some(f) = n.as_f64() {
                format_js_f64(f, out);
            } else {
                out.push_str("null");
            }
        }
        Value::String(s) => {
            if let Ok(encoded) = serde_json::to_string(s) {
                out.push_str(&encoded);
            }
        }
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|(a, _), (b, _)| cmp_js_object_key(a, b));
            out.push('{');
            for (i, (k, v)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                if let Ok(encoded_key) = serde_json::to_string(k) {
                    out.push_str(&encoded_key);
                }
                out.push(':');
                write_canonical_json(v, out);
            }
            out.push('}');
        }
    }
}

fn cancel_receipt_action_key(thread_id: &str, run_id: &str) -> String {
    let encoded = serde_json::to_string(&[thread_id, run_id]).expect("valid string tuple");
    format!("cancel_receipt:{}", hex::encode(Sha256::digest(encoded.as_bytes())))
}

fn cancel_receipt_event_id(thread_id: &str, run_id: &str, cancel_request_id: &str) -> String {
    let encoded = serde_json::to_string(&[thread_id, run_id, cancel_request_id])
        .expect("valid string tuple");
    format!("cancel:{}", hex::encode(Sha256::digest(encoded.as_bytes())))
}

/// Serializes any JSON value with recursively sorted object keys and compact formatting.
pub fn canonical_json(value: &Value) -> String {
    let mut out = String::new();
    write_canonical_json(value, &mut out);
    out
}

/// Computes the lowercase hex SHA-256 digest of [`canonical_json`], matching `CoreLedger.ts:digest`.
pub fn canonical_digest(value: &Value) -> String {
    let canonical = canonical_json(value);
    hex::encode(Sha256::digest(canonical.as_bytes()))
}

// ---------------------------------------------------------------------------
// Write-scope helpers (parity with CoreLedger.ts)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LedgerWriteIsolation {
    ReadOnly,
    SharedWorkspace,
    Worktree,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerWriteScope {
    pub isolation: LedgerWriteIsolation,
    pub paths: Vec<String>,
}

/// Exact parity with `CoreLedger.ts:isUnrestrictedWriteScope`.
pub fn is_unrestricted_write_scope(scope: &LedgerWriteScope) -> bool {
    if scope.isolation == LedgerWriteIsolation::ReadOnly {
        return false;
    }
    if scope.paths.is_empty() {
        return scope.isolation == LedgerWriteIsolation::Worktree;
    }
    scope.paths.len() == 1 && scope.paths[0] == "."
}

// ---------------------------------------------------------------------------
// Durable cancellation receipts & process-loss recovery
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancellationReceiptRequest {
    pub objective_id: String,
    pub thread_id: String,
    pub run_id: String,
    pub cancel_request_id: String,
    pub actor_id: String,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_evidence: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DurableCancellationReceipt {
    pub receipt_id: String,
    pub objective_id: String,
    pub thread_id: String,
    pub run_id: String,
    pub cancel_request_id: String,
    pub actor_id: String,
    pub reason: String,
    pub payload_sha256: String,
    pub recorded_at: String,
    pub replayed: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessLossRecoveryReport {
    pub uncertain_outbox_keys: Vec<String>,
    pub uncertain_operation_ids: Vec<String>,
    pub uncertain_attempt_ids: Vec<String>,
    pub preserved_cancelled_runs: Vec<String>,
    pub recovered_at: String,
}

// ---------------------------------------------------------------------------
// CoreLedger & CoreSink (implements CoreSinkTrait)
// ---------------------------------------------------------------------------

pub(crate) struct PendingCoreEvent {
    pub event_id: String,
    pub aggregate_id: String,
    pub event_type: String,
    pub objective_id: String,
    pub occurred_at: String,
    pub actor_id: String,
    pub actor_type: String,
    pub causation_id: Option<String>,
    pub correlation_id: String,
    pub policy_version: String,
    pub payload: Value,
}

enum Sequence {
    Explicit(i64),
    Chained,
}

#[derive(Clone)]
pub struct CoreLedger {
    storage: Storage,
}

impl CoreLedger {
    pub fn new(storage: Storage) -> Self {
        Self { storage }
    }

    pub fn storage(&self) -> &Storage {
        &self.storage
    }

    /// Seeds a root objective, work item, and main task idempotently (parity with `CoreLedger.ts:root`).
    pub async fn ensure_root_task(
        &self,
        id: &str,
        revision_id: &str,
        model_route: &str,
    ) -> Result<String, TraitError> {
        let id = id.to_string();
        let revision_id = revision_id.to_string();
        let model_route = model_route.to_string();
        self.storage
            .write_tx(move |tx| -> Result<String, LedgerTxError> {
                let existing: Option<String> = tx
                    .query_row(
                        "SELECT w.objective_id FROM core_task t JOIN core_work_item w USING(work_item_id) \
                         WHERE t.task_id = ?1 AND w.active_task_id = t.task_id AND w.lease_epoch = t.lease_epoch",
                        params![id],
                        |r| r.get(0),
                    )
                    .optional()?;
                if let Some(obj) = existing {
                    return Ok(obj);
                }

                tx.execute(
                    "INSERT INTO core_objective(objective_id, requirements_version, current_revision_id, status) \
                     VALUES(?1, ?2, ?3, 'open') ON CONFLICT(objective_id) DO NOTHING",
                    params![id, CORE_POLICY_VERSION, revision_id],
                )?;
                tx.execute(
                    "INSERT INTO core_work_item(work_item_id, objective_id, child_key, state, active_task_id, write_scope_json) \
                     VALUES(?1, ?1, ?1, 'running', ?1, '[]') ON CONFLICT(work_item_id) DO NOTHING",
                    params![id],
                )?;
                tx.execute(
                    "INSERT INTO core_task(task_id, work_item_id, role, model_route, effort_level, tier_class, \
                     execution_profile_ref, state, lease_epoch, policy_pack_id, policy_version, \
                     capability_snapshot_ref, permission_snapshot_ref) \
                     VALUES(?1, ?1, 'main', ?2, 'medium', 'standard', ?1, 'running', 0, 'core', ?3, ?2, ?1) \
                     ON CONFLICT(task_id) DO NOTHING",
                    params![id, model_route, CORE_POLICY_VERSION],
                )?;
                Ok(id)
            })
            .await
            .map_err(LedgerTxError::into_trait_error)
    }

    /// Persists a durable cancellation receipt into `core_event` and `core_outbox` and fences any
    /// active attempts/tasks for that run. Identical replays return `replayed = true`; mutated
    /// replays fail closed with [`TraitError::Conflict`].
    pub async fn record_cancellation_receipt(
        &self,
        req: CancellationReceiptRequest,
    ) -> Result<DurableCancellationReceipt, TraitError> {
        if req.objective_id.trim().is_empty()
            || req.thread_id.trim().is_empty()
            || req.run_id.trim().is_empty()
            || req.cancel_request_id.trim().is_empty()
        {
            return Err(TraitError::InvalidArgument(
                "cancellation receipt requires non-empty objectiveId, threadId, runId, and cancelRequestId"
                    .to_string(),
            ));
        }

        let payload_val = json!({
            "objectiveId": req.objective_id,
            "threadId": req.thread_id,
            "runId": req.run_id,
            "cancelRequestId": req.cancel_request_id,
            "actorId": req.actor_id,
            "reason": req.reason,
            "stopEvidence": req.stop_evidence,
        });
        let payload_body = canonical_json(&payload_val);
        let payload_sha256 = canonical_digest(&payload_val);
        let receipt_id = cancel_receipt_event_id(&req.thread_id, &req.run_id, &req.cancel_request_id);
        let action_key = cancel_receipt_action_key(&req.thread_id, &req.run_id);
        let now_iso = Utc::now().to_rfc3339();

        self.storage
            .write_tx(move |tx| -> Result<DurableCancellationReceipt, LedgerTxError> {
                tx.execute(
                    "INSERT INTO core_objective(objective_id, requirements_version, current_revision_id, status) \
                     VALUES(?1, ?2, ?1, 'open') ON CONFLICT(objective_id) DO NOTHING",
                    params![req.objective_id, CORE_POLICY_VERSION],
                )?;

                // Check for replay or conflicting mutation on the same receipt_id.
                let existing_event: Option<(String, String, String, String, String, String)> = tx
                    .query_row(
                        "SELECT aggregate_id, objective_id, event_type, actor_id, payload_json, occurred_at \
                         FROM core_event WHERE event_id = ?1",
                        params![receipt_id],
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

                if let Some((agg, obj, ev_type, actor, saved_body, occurred_at)) = existing_event {
                    if agg != req.objective_id
                        || obj != req.objective_id
                        || ev_type != "run.cancelled"
                        || actor != req.actor_id
                        || saved_body != payload_body
                    {
                        return Err(TraitError::Conflict(
                            "IDEMPOTENCY_CONFLICT: cancellation receipt mutated on replay"
                                .to_string(),
                        )
                        .into());
                    }
                    return Ok(DurableCancellationReceipt {
                        receipt_id,
                        objective_id: req.objective_id,
                        thread_id: req.thread_id,
                        run_id: req.run_id,
                        cancel_request_id: req.cancel_request_id,
                        actor_id: req.actor_id,
                        reason: req.reason,
                        payload_sha256,
                        recorded_at: occurred_at,
                        replayed: true,
                    });
                }

                // Guard against a second distinct cancel_request_id or mutated payload for the
                // same (thread_id, run_id) action_key: any divergence fails closed with Conflict.
                let existing_outbox: Option<(String, String, String)> = tx
                    .query_row(
                        "SELECT event_id, payload_json, available_at FROM core_outbox WHERE action_key = ?1",
                        params![action_key],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()?;

                if let Some((existing_event_id, existing_payload, available_at)) = existing_outbox {
                    if existing_event_id != receipt_id || existing_payload != payload_body {
                        return Err(TraitError::Conflict(
                            "IDEMPOTENCY_CONFLICT: run already has a conflicting cancellation receipt"
                                .to_string(),
                        )
                        .into());
                    }
                    return Ok(DurableCancellationReceipt {
                        receipt_id: existing_event_id,
                        objective_id: req.objective_id,
                        thread_id: req.thread_id,
                        run_id: req.run_id,
                        cancel_request_id: req.cancel_request_id,
                        actor_id: req.actor_id,
                        reason: req.reason,
                        payload_sha256,
                        recorded_at: available_at,
                        replayed: true,
                    });
                }

                let next_seq: i64 = tx.query_row(
                    "SELECT COALESCE(MAX(aggregate_sequence), -1) + 1 FROM core_event WHERE aggregate_id = ?1",
                    params![req.objective_id],
                    |r| r.get(0),
                )?;

                tx.execute(
                    "INSERT INTO core_event(event_id, aggregate_id, aggregate_sequence, event_type, objective_id, \
                     occurred_at, actor_id, actor_type, causation_id, correlation_id, policy_version, payload_json) \
                     VALUES(?1, ?2, ?3, 'run.cancelled', ?2, ?4, ?5, 'policy', NULL, ?1, ?6, ?7)",
                    params![
                        receipt_id,
                        req.objective_id,
                        next_seq,
                        now_iso,
                        req.actor_id,
                        CORE_POLICY_VERSION,
                        payload_body
                    ],
                )?;

                tx.execute(
                    "INSERT INTO core_outbox(action_key, event_id, action_kind, payload_json, state, receipt_ref, available_at) \
                     VALUES(?1, ?2, 'paperclip.cancel_receipt', ?3, 'acknowledged', ?4, ?5)",
                    params![action_key, receipt_id, payload_body, payload_sha256, now_iso],
                )?;

                // Fence any running task/attempts matching this run_id so late execution cannot proceed.
                tx.execute(
                    "UPDATE core_task SET state = 'cancelled' \
                     WHERE task_id = ?1 AND state IN ('reserved','launching','running','verifying','cancelling')",
                    params![req.run_id],
                )?;
                tx.execute(
                    "UPDATE core_attempt SET state = 'cancelled', receipt_ref = ?2 \
                     WHERE task_id = ?1 AND state IN ('reserved','sent','uncertain')",
                    params![req.run_id, receipt_id],
                )?;

                Ok(DurableCancellationReceipt {
                    receipt_id,
                    objective_id: req.objective_id,
                    thread_id: req.thread_id,
                    run_id: req.run_id,
                    cancel_request_id: req.cancel_request_id,
                    actor_id: req.actor_id,
                    reason: req.reason,
                    payload_sha256,
                    recorded_at: now_iso,
                    replayed: false,
                })
            })
            .await
            .map_err(LedgerTxError::into_trait_error)
    }

    /// Checks whether a durable cancellation receipt exists for `(thread_id, run_id)`.
    pub async fn is_run_cancelled(
        &self,
        thread_id: &str,
        run_id: &str,
    ) -> Result<bool, TraitError> {
        let action_key = cancel_receipt_action_key(thread_id, run_id);
        self.storage
            .read(move |conn| -> Result<bool, LedgerTxError> {
                let found: Option<i64> = conn
                    .query_row(
                        "SELECT 1 FROM core_outbox WHERE action_key = ?1 AND action_kind = 'paperclip.cancel_receipt'",
                        params![action_key],
                        |r| r.get(0),
                    )
                    .optional()?;
                Ok(found.is_some())
            })
            .await
            .map_err(LedgerTxError::into_trait_error)
    }

    /// Reconciles durable ledger state after abrupt process loss:
    /// - Moves any `in_flight` outbox actions and operations to `uncertain` (never silently replaying
    ///   uncertain side effects without verified-no-effect evidence).
    /// - Moves `sent` attempts to `uncertain`.
    /// - Preserves all committed durable cancellation receipts so cancelled runs can never restart.
    pub async fn recover_after_process_loss(&self) -> Result<ProcessLossRecoveryReport, TraitError> {
        let now_iso = Utc::now().to_rfc3339();
        self.storage
            .write_tx(move |tx| -> Result<ProcessLossRecoveryReport, LedgerTxError> {
                let mut uncertain_outbox_keys = Vec::new();
                {
                    let mut stmt = tx.prepare(
                        "SELECT action_key FROM core_outbox WHERE state = 'in_flight' ORDER BY action_key",
                    )?;
                    let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                    for row in rows {
                        uncertain_outbox_keys.push(row?);
                    }
                }
                if !uncertain_outbox_keys.is_empty() {
                    tx.execute(
                        "UPDATE core_outbox SET state = 'uncertain' WHERE state = 'in_flight'",
                        [],
                    )?;
                }

                let mut uncertain_operation_ids = Vec::new();
                {
                    let mut stmt = tx.prepare(
                        "SELECT logical_operation_id FROM core_operation WHERE effect_state = 'in_flight' ORDER BY logical_operation_id",
                    )?;
                    let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                    for row in rows {
                        uncertain_operation_ids.push(row?);
                    }
                }
                if !uncertain_operation_ids.is_empty() {
                    tx.execute(
                        "UPDATE core_operation SET effect_state = 'uncertain', version = version + 1 WHERE effect_state = 'in_flight'",
                        [],
                    )?;
                }

                let mut uncertain_attempt_ids = Vec::new();
                {
                    let mut stmt = tx.prepare(
                        "SELECT attempt_id FROM core_attempt WHERE state = 'sent' ORDER BY attempt_id",
                    )?;
                    let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                    for row in rows {
                        uncertain_attempt_ids.push(row?);
                    }
                }
                if !uncertain_attempt_ids.is_empty() {
                    tx.execute(
                        "UPDATE core_attempt SET state = 'uncertain' WHERE state = 'sent'",
                        [],
                    )?;
                }

                // Collect preserved durable cancellation receipts and enforce cancelled task state.
                let mut preserved_cancelled_runs = Vec::new();
                let mut seen = HashSet::new();
                {
                    let mut stmt = tx.prepare(
                        "SELECT payload_json FROM core_outbox WHERE action_kind = 'paperclip.cancel_receipt' ORDER BY action_key",
                    )?;
                    let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                    for row in rows {
                        let raw = row?;
                        if let Ok(val) = serde_json::from_str::<Value>(&raw)
                            && let Some(run_id) = val.get("runId").and_then(Value::as_str)
                            && seen.insert(run_id.to_string())
                        {
                            preserved_cancelled_runs.push(run_id.to_string());
                        }
                    }
                }
                for run_id in &preserved_cancelled_runs {
                    tx.execute(
                        "UPDATE core_task SET state = 'cancelled' \
                         WHERE task_id = ?1 AND state IN ('reserved','launching','running','verifying','cancelling')",
                        params![run_id],
                    )?;
                }

                Ok(ProcessLossRecoveryReport {
                    uncertain_outbox_keys,
                    uncertain_operation_ids,
                    uncertain_attempt_ids,
                    preserved_cancelled_runs,
                    recovered_at: now_iso,
                })
            })
            .await
            .map_err(LedgerTxError::into_trait_error)
    }
}

/// Concrete [`CoreSinkTrait`] implementation backed by [`CoreLedger`].
#[derive(Clone)]
pub struct CoreSink {
    ledger: CoreLedger,
}

impl CoreSink {
    pub fn new(ledger: CoreLedger) -> Self {
        Self { ledger }
    }

    pub fn from_storage(storage: Storage) -> Self {
        Self::new(CoreLedger::new(storage))
    }

    pub fn ledger(&self) -> &CoreLedger {
        &self.ledger
    }
}

impl CoreLedger {
    pub(crate) async fn append_chained_event(
        &self,
        event: PendingCoreEvent,
    ) -> Result<i64, TraitError> {
        if !event.payload.is_object() || event.payload.get("previousDigest").is_some() {
            return Err(TraitError::InvalidArgument(
                "expected an unlinked core event object".into(),
            ));
        }
        self.append(event, Sequence::Chained).await
    }

    async fn append(&self, mut event: PendingCoreEvent, sequence: Sequence) -> Result<i64, TraitError> {
        if event.event_id.trim().is_empty()
            || event.aggregate_id.trim().is_empty()
            || event.objective_id.trim().is_empty()
        {
            return Err(TraitError::InvalidArgument(
                "CoreEventEnvelope requires non-empty eventId, aggregateId, and objectiveId"
                    .to_string(),
            ));
        }
        if !matches!(
            event.actor_type.as_str(),
            "user" | "core" | "adapter" | "policy"
        ) {
            return Err(TraitError::InvalidArgument(format!(
                "invalid actor_type '{}'",
                event.actor_type
            )));
        }

        self.storage
            .write_tx(move |tx| -> Result<i64, LedgerTxError> {
                tx.execute(
                    "INSERT INTO core_objective(objective_id, requirements_version, current_revision_id, status) \
                     VALUES(?1, ?2, ?1, 'open') ON CONFLICT(objective_id) DO NOTHING",
                    params![event.objective_id, event.policy_version],
                )?;

                let existing: Option<(i64, bool, String)> = tx
                    .query_row(
                        "SELECT aggregate_sequence, \
                         aggregate_id = ?2 AND event_type = ?3 AND objective_id = ?4 AND occurred_at = ?5 \
                         AND actor_id = ?6 AND actor_type = ?7 AND causation_id IS ?8 \
                         AND correlation_id = ?9 AND policy_version = ?10, payload_json \
                         FROM core_event WHERE event_id = ?1",
                        params![
                            event.event_id, event.aggregate_id, event.event_type, event.objective_id,
                            event.occurred_at, event.actor_id, event.actor_type, event.causation_id,
                            event.correlation_id, event.policy_version,
                        ],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()?;

                if matches!(sequence, Sequence::Chained) {
                    // A replay links to its original predecessor, not today's aggregate head.
                    let through = existing.as_ref().map_or(i64::MAX, |(seq, _, _)| seq - 1);
                    let prior: Option<String> = tx
                        .query_row(
                            "SELECT payload_json FROM core_event WHERE aggregate_id = ?1 \
                             AND aggregate_sequence <= ?2 \
                             ORDER BY aggregate_sequence DESC LIMIT 1",
                            params![event.aggregate_id, through],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if let Some(body) = prior {
                        // Node's encode() need not store object keys in digest order.
                        let payload = serde_json::from_str(&body)
                            .map_err(|e| TraitError::Internal(format!("invalid core event payload: {e}")))?;
                        event.payload["previousDigest"] = Value::String(canonical_digest(&payload));
                    }
                }
                let payload_json = canonical_json(&event.payload);
                if let Some((seq, same_event, body)) = existing {
                    if !same_event
                        || matches!(sequence, Sequence::Explicit(n) if n != seq)
                        || body != payload_json
                    {
                        return Err(TraitError::Conflict("IDEMPOTENCY_CONFLICT".to_string()).into());
                    }
                    return Ok(seq);
                }
                // Pre-numbered envelopes can start above the local high-water mark.
                // Review events always take the next sequence from the writer.
                let floor = match sequence {
                    Sequence::Explicit(n) => n,
                    Sequence::Chained => -1,
                };
                let seq = tx.query_row(
                    "INSERT INTO core_event(event_id, aggregate_id, aggregate_sequence, event_type, objective_id, \
                     occurred_at, actor_id, actor_type, causation_id, correlation_id, policy_version, payload_json) \
                     SELECT ?1, ?2, MAX(?12, COALESCE(MAX(aggregate_sequence), -1) + 1), \
                            ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11 \
                     FROM core_event WHERE aggregate_id = ?2 RETURNING aggregate_sequence",
                    params![
                        event.event_id,
                        event.aggregate_id,
                        event.event_type,
                        event.objective_id,
                        event.occurred_at,
                        event.actor_id,
                        event.actor_type,
                        event.causation_id,
                        event.correlation_id,
                        event.policy_version,
                        payload_json,
                        floor,
                    ],
                    |r| r.get(0),
                )?;
                Ok(seq)
            })
            .await
            .map_err(LedgerTxError::into_trait_error)
    }
}

#[async_trait]
impl CoreSinkTrait for CoreSink {
    async fn append_event(&self, event: CoreEventEnvelope) -> Result<i64, TraitError> {
        self.ledger
            .append(
                PendingCoreEvent {
                    event_id: event.event_id,
                    aggregate_id: event.aggregate_id,
                    event_type: event.event_type,
                    objective_id: event.objective_id,
                    occurred_at: event.occurred_at,
                    actor_id: event.actor_id,
                    actor_type: event.actor_type,
                    causation_id: event.causation_id,
                    correlation_id: event.correlation_id,
                    policy_version: event.policy_version,
                    payload: event.payload,
                },
                Sequence::Explicit(event.aggregate_sequence),
            )
            .await
    }

    async fn record_outbox(&self, entry: CoreOutboxEntry) -> Result<(), TraitError> {
        let payload_json = canonical_json(&entry.payload);
        self.ledger
            .storage
            .write_tx(move |tx| -> Result<(), LedgerTxError> {
                tx.execute(
                    "INSERT INTO core_outbox(action_key, event_id, action_kind, payload_json, state, available_at) \
                     VALUES(?1, ?2, ?3, ?4, 'pending', ?5) ON CONFLICT(action_key) DO NOTHING",
                    params![
                        entry.action_key,
                        entry.event_id,
                        entry.action_kind,
                        payload_json,
                        entry.available_at
                    ],
                )?;

                let matched: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM core_outbox \
                         WHERE action_key = ?1 AND event_id = ?2 AND action_kind = ?3 \
                           AND payload_json = ?4 AND available_at = ?5",
                        params![
                            entry.action_key,
                            entry.event_id,
                            entry.action_kind,
                            payload_json,
                            entry.available_at
                        ],
                        |r| r.get(0),
                    )
                    .optional()?;
                if matched.is_none() {
                    return Err(TraitError::Conflict("IDEMPOTENCY_CONFLICT".to_string()).into());
                }
                Ok(())
            })
            .await
            .map_err(LedgerTxError::into_trait_error)
    }

    async fn record_checkpoint(&self, cp: CoreCheckpointRecord) -> Result<(), TraitError> {
        if !matches!(cp.state.as_str(), "preparing" | "committed" | "invalid") {
            return Err(TraitError::InvalidArgument(format!(
                "invalid checkpoint state '{}'",
                cp.state
            )));
        }
        self.ledger
            .storage
            .write_tx(move |tx| -> Result<(), LedgerTxError> {
                let existing: Option<(
                    String,
                    i64,
                    String,
                    String,
                    String,
                    String,
                    String,
                )> = tx
                    .query_row(
                        "SELECT task_id, session_generation, revision_id, manifest_ref, semantic_ref, \
                         policy_version, created_at FROM core_checkpoint WHERE checkpoint_id = ?1",
                        params![cp.checkpoint_id],
                        |r| {
                            Ok((
                                r.get(0)?,
                                r.get(1)?,
                                r.get(2)?,
                                r.get(3)?,
                                r.get(4)?,
                                r.get(5)?,
                                r.get(6)?,
                            ))
                        },
                    )
                    .optional()?;
                if let Some((tid, gen_id, rev, manifest, semantic, pol_ver, created_at)) = existing {
                    if tid != cp.task_id
                        || gen_id != cp.session_generation
                        || rev != cp.revision_id
                        || manifest != cp.manifest_ref
                        || semantic != cp.semantic_ref
                        || pol_ver != cp.policy_version
                        || created_at != cp.created_at
                    {
                        return Err(TraitError::Conflict("IDEMPOTENCY_CONFLICT".to_string()).into());
                    }
                    tx.execute(
                        "UPDATE core_checkpoint SET state = ?2 WHERE checkpoint_id = ?1",
                        params![cp.checkpoint_id, cp.state],
                    )?;
                    return Ok(());
                }
                tx.execute(
                    "INSERT INTO core_checkpoint(checkpoint_id, task_id, session_generation, revision_id, \
                     manifest_ref, semantic_ref, state, policy_version, created_at) \
                     VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![
                        cp.checkpoint_id,
                        cp.task_id,
                        cp.session_generation,
                        cp.revision_id,
                        cp.manifest_ref,
                        cp.semantic_ref,
                        cp.state,
                        cp.policy_version,
                        cp.created_at
                    ],
                )?;
                Ok(())
            })
            .await
            .map_err(LedgerTxError::into_trait_error)
    }

    async fn record_usage(&self, usage: CoreUsageRecord) -> Result<(), TraitError> {
        match usage.cost_kind.as_str() {
            "unknown" => {
                if usage.cost_usd_micros.is_some() {
                    return Err(TraitError::InvalidArgument(
                        "cost_kind 'unknown' requires cost_usd_micros = None".to_string(),
                    ));
                }
            }
            "billed_actual" | "computed_from_usage" | "estimated" => {
                if usage.cost_usd_micros.is_none() {
                    return Err(TraitError::InvalidArgument(format!(
                        "cost_kind '{}' requires cost_usd_micros",
                        usage.cost_kind
                    )));
                }
                if usage.cost_kind == "computed_from_usage" && usage.rate_card_ref.is_none() {
                    return Err(TraitError::InvalidArgument(
                        "cost_kind 'computed_from_usage' requires rate_card_ref".to_string(),
                    ));
                }
            }
            other => {
                return Err(TraitError::InvalidArgument(format!(
                    "invalid cost_kind '{other}'"
                )));
            }
        }
        if let (Some(inp), Some(cached)) = (usage.input_tokens, usage.cached_input_tokens)
            && cached > inp
        {
            return Err(TraitError::InvalidArgument(
                "cached_input_tokens cannot exceed input_tokens".to_string(),
            ));
        }

        let telemetry_json = usage.telemetry.as_ref().map(canonical_json);
        self.ledger
            .storage
            .write_tx(move |tx| -> Result<(), LedgerTxError> {
                let existing_by_req: Option<(
                    String,
                    String,
                    String,
                    Option<String>,
                    Option<i64>,
                    Option<i64>,
                    Option<i64>,
                    Option<i64>,
                    String,
                    Option<String>,
                )> = tx
                    .query_row(
                        "SELECT usage_id, task_id, objective_id, telemetry_json, input_tokens, \
                         cached_input_tokens, output_tokens, cost_usd_micros, cost_kind, rate_card_ref \
                         FROM core_usage WHERE route_instance_id = ?1 AND provider_request_id = ?2",
                        params![usage.route_instance_id, usage.provider_request_id],
                        |r| {
                            Ok((
                                r.get(0)?,
                                r.get(1)?,
                                r.get(2)?,
                                r.get(3)?,
                                r.get(4)?,
                                r.get(5)?,
                                r.get(6)?,
                                r.get(7)?,
                                r.get(8)?,
                                r.get(9)?,
                            ))
                        },
                    )
                    .optional()?;
                if let Some((
                    uid,
                    tid,
                    oid,
                    tel,
                    inp,
                    cached,
                    out_tok,
                    cost,
                    kind,
                    rate_card,
                )) = existing_by_req
                {
                    if uid != usage.usage_id
                        || tid != usage.task_id
                        || oid != usage.objective_id
                        || tel != telemetry_json
                        || inp != usage.input_tokens
                        || cached != usage.cached_input_tokens
                        || out_tok != usage.output_tokens
                        || cost != usage.cost_usd_micros
                        || kind != usage.cost_kind
                        || rate_card != usage.rate_card_ref
                    {
                        return Err(TraitError::Conflict("IDEMPOTENCY_CONFLICT".to_string()).into());
                    }
                    return Ok(());
                }
                let existing_by_id: Option<(String, String)> = tx
                    .query_row(
                        "SELECT route_instance_id, provider_request_id FROM core_usage WHERE usage_id = ?1",
                        params![usage.usage_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                if existing_by_id.is_some() {
                    return Err(TraitError::Conflict("IDEMPOTENCY_CONFLICT".to_string()).into());
                }
                tx.execute(
                    "INSERT INTO core_usage(usage_id, route_instance_id, provider_request_id, task_id, objective_id, \
                     telemetry_json, input_tokens, cached_input_tokens, output_tokens, cost_usd_micros, cost_kind, rate_card_ref) \
                     VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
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
                        usage.rate_card_ref
                    ],
                )?;
                Ok(())
            })
            .await
            .map_err(LedgerTxError::into_trait_error)
    }
}
