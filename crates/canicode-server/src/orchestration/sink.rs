#![forbid(unsafe_code)]

//! Transactional `EventSink` uniting the pure `decider`, `orchestration_events`,
//! `orchestration_command_receipts`, `orchestration_v2_projection_*`, and
//! `orchestration_v2_effect_outbox` in a single ACID SQLite transaction.
//!
//! Guarantees:
//! - Same `command_id` across crash before/after commit, claim, or completion yields the exact
//!   same durable receipt and ZERO duplicate events or outbox effects (thus ZERO duplicate
//!   provider launches).
//! - Events are published to live subscribers ONLY AFTER the SQLite transaction commits,
//!   serialized through a single publish lane so sequence numbers never reorder on the wire.

use std::sync::Arc;

use canicode_protocol::orchestration::OrchestrationV2DomainEvent;
use canicode_protocol::primitives::{CommandId, IsoDateTime, ThreadId};
use thiserror::Error;
use tokio::sync::{Mutex, broadcast};

use crate::orchestration::decider::{
    DeciderContext, DeciderError, OrchestrationCommand, decide,
};
use crate::orchestration::outbox::{
    CancelUnsettledEffects, CrashInjectionPoint, EffectOutbox, OutboxError,
    PendingOrchestrationEffect, cancel_unsettled_in_tx, enqueue_in_tx,
};
use crate::orchestration::store::{
    CommandReceipt, CommandReceiptStatus, OrchestrationStore, StoreError, StoredDomainEvent,
    append_events_in_tx, apply_event_to_projections_in_tx, get_receipt_in_conn,
    insert_receipt_if_absent_in_tx, latest_sequence_in_conn, load_decider_state_in_conn,
    read_events_by_command_in_conn, upsert_receipt_in_tx,
};
use crate::storage::StorageError;

#[derive(Debug, Error)]
pub enum SinkError {
    #[error("decider error: {0}")]
    Decider(#[from] DeciderError),
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("outbox error: {0}")]
    Outbox(#[from] OutboxError),
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("injected crash at sink boundary: {0:?}")]
    InjectedCrash(CrashInjectionPoint),
}

#[derive(Clone, Debug, PartialEq)]
pub struct CommitCommandInput {
    pub command_id: CommandId,
    pub thread_id: ThreadId,
    pub command_type: String,
    pub accepted_at: IsoDateTime,
    pub events: Vec<OrchestrationV2DomainEvent>,
    pub effects: Vec<PendingOrchestrationEffect>,
    pub cancel_unsettled: Option<CancelUnsettledEffects>,
    pub fork_run_ids: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CommitCommandResult {
    pub receipt: CommandReceipt,
    pub stored_events: Vec<StoredDomainEvent>,
    /// `true` if this call actually committed new state; `false` if deduplicated by existing receipt.
    pub committed: bool,
    pub cancelled_effect_count: usize,
}

#[derive(Clone)]
pub struct EventSink {
    store: OrchestrationStore,
    outbox: EffectOutbox,
    publish_lane: Arc<Mutex<()>>,
    live_tx: broadcast::Sender<StoredDomainEvent>,
}

impl EventSink {
    pub fn new(store: OrchestrationStore, outbox: EffectOutbox) -> Self {
        let (live_tx, _) = broadcast::channel(1_024);
        Self {
            store,
            outbox,
            publish_lane: Arc::new(Mutex::new(())),
            live_tx,
        }
    }

    pub fn store(&self) -> &OrchestrationStore {
        &self.store
    }

    pub fn outbox(&self) -> &EffectOutbox {
        &self.outbox
    }

    pub fn subscribe_live(&self) -> broadcast::Receiver<StoredDomainEvent> {
        self.live_tx.subscribe()
    }

    /// Evaluates a pure command against live projection state and commits events, projections,
    /// receipt, and outbox effects in one atomic transaction.
    ///
    /// If `command_id` already has a durable receipt (accepted or rejected), returns that exact
    /// receipt without mutating state or enqueueing any outbox effect.
    pub async fn dispatch_command(
        &self,
        ctx: &DeciderContext,
        command: &OrchestrationCommand,
        crash_point: Option<CrashInjectionPoint>,
    ) -> Result<CommitCommandResult, SinkError> {
        let thread_id = command.thread_id().clone();
        let fork_source = match command {
            OrchestrationCommand::ThreadFork {
                source_thread_id, ..
            } => Some(source_thread_id.clone()),
            _ => None,
        };

        // Hold the serialized publish lane across commit + publish so live subscribers
        // strictly observe monotonically ordered sequences.
        let _lane_guard = self.publish_lane.lock().await;

        let ctx_owned = ctx.clone();
        let cmd_owned = command.clone();
        let tid_owned = thread_id.clone();

        let (result, cancelled_ids, enqueued_count) = self
            .store
            .storage()
            .write_tx(move |tx| -> Result<(CommitCommandResult, Vec<String>, usize), SinkError> {
                // Fast idempotency check inside the write transaction BEFORE deciding or mutating.
                if let Some(existing) = get_receipt_in_conn(tx, &ctx_owned.command_id)? {
                    let stored_events =
                        read_events_by_command_in_conn(tx, &ctx_owned.command_id)?;
                    return Ok((
                        CommitCommandResult {
                            receipt: existing,
                            stored_events,
                            committed: false,
                            cancelled_effect_count: 0,
                        },
                        Vec::new(),
                        0,
                    ));
                }

                let state = load_decider_state_in_conn(tx, &tid_owned, fork_source.as_ref())?;
                let decision = match decide(&state, &ctx_owned, &cmd_owned) {
                    Ok(out) => out,
                    Err(err) => {
                        let seq = latest_sequence_in_conn(tx, Some(&tid_owned))?;
                        let rejected = CommandReceipt {
                            command_id: ctx_owned.command_id.clone(),
                            aggregate_kind: "thread".to_owned(),
                            aggregate_id: tid_owned.as_str().to_owned(),
                            command_type: cmd_owned.command_type().to_owned(),
                            accepted_at: ctx_owned.now.clone(),
                            result_sequence: seq,
                            status: CommandReceiptStatus::Rejected,
                            error: Some(err.to_string()),
                        };
                        let inserted = insert_receipt_if_absent_in_tx(tx, &rejected)?;
                        let receipt = if inserted {
                            rejected
                        } else {
                            get_receipt_in_conn(tx, &ctx_owned.command_id)?.unwrap_or(rejected)
                        };
                        return Ok((
                            CommitCommandResult {
                                receipt,
                                stored_events: Vec::new(),
                                committed: inserted,
                                cancelled_effect_count: 0,
                            },
                            Vec::new(),
                            0,
                        ));
                    }
                };

                let reserved = CommandReceipt {
                    command_id: ctx_owned.command_id.clone(),
                    aggregate_kind: "thread".to_owned(),
                    aggregate_id: tid_owned.as_str().to_owned(),
                    command_type: cmd_owned.command_type().to_owned(),
                    accepted_at: ctx_owned.now.clone(),
                    result_sequence: 0,
                    status: CommandReceiptStatus::Accepted,
                    error: None,
                };
                if !insert_receipt_if_absent_in_tx(tx, &reserved)? {
                    let existing = get_receipt_in_conn(tx, &ctx_owned.command_id)?
                        .expect("receipt present after conflict");
                    let stored_events =
                        read_events_by_command_in_conn(tx, &ctx_owned.command_id)?;
                    return Ok((
                        CommitCommandResult {
                            receipt: existing,
                            stored_events,
                            committed: false,
                            cancelled_effect_count: 0,
                        },
                        Vec::new(),
                        0,
                    ));
                }

                let stored_events =
                    append_events_in_tx(tx, Some(&ctx_owned.command_id), &decision.events)?;
                for ev in &stored_events {
                    apply_event_to_projections_in_tx(
                        tx,
                        ev,
                        decision.fork_run_ids.as_deref(),
                    )?;
                }

                let mut cancelled_ids = Vec::new();
                if let Some(cancel) = &decision.cancel_unsettled {
                    cancelled_ids.extend(cancel_unsettled_in_tx(
                        tx,
                        &tid_owned,
                        cancel,
                        ctx_owned.now.as_str(),
                    )?);
                }

                let effect_count = decision.effects.len();
                enqueue_in_tx(tx, &decision.effects, ctx_owned.now.as_str())?;

                let result_sequence = stored_events
                    .last()
                    .map(|e| e.sequence)
                    .unwrap_or(latest_sequence_in_conn(tx, Some(&tid_owned))?);

                let final_receipt = CommandReceipt {
                    result_sequence,
                    ..reserved
                };
                upsert_receipt_in_tx(tx, &final_receipt)?;

                // Crash before commit rolls back the ENTIRE transaction atomically (events +
                // projections + outbox + receipt), so retry with same command_id commits cleanly once.
                if crash_point == Some(CrashInjectionPoint::BeforeCommit) {
                    return Err(SinkError::InjectedCrash(CrashInjectionPoint::BeforeCommit));
                }

                Ok((
                    CommitCommandResult {
                        receipt: final_receipt,
                        stored_events,
                        committed: true,
                        cancelled_effect_count: cancelled_ids.len(),
                    },
                    cancelled_ids,
                    effect_count,
                ))
            })
            .await?;

        self.outbox.signal_cancellations(&cancelled_ids).await;
        if result.committed && enqueued_count > 0 {
            self.outbox.notify_available();
        }
        if result.committed {
            for ev in &result.stored_events {
                let _ = self.live_tx.send(ev.clone());
            }
        }
        Ok(result)
    }

    /// Commits pre-decided events and effects atomically with receipt deduplication.
    pub async fn commit_command(
        &self,
        input: CommitCommandInput,
        crash_point: Option<CrashInjectionPoint>,
    ) -> Result<CommitCommandResult, SinkError> {
        let _lane_guard = self.publish_lane.lock().await;
        let (result, cancelled_ids, enqueued_count) = self
            .store
            .storage()
            .write_tx(move |tx| -> Result<(CommitCommandResult, Vec<String>, usize), SinkError> {
                let reserved = CommandReceipt {
                    command_id: input.command_id.clone(),
                    aggregate_kind: "thread".to_owned(),
                    aggregate_id: input.thread_id.as_str().to_owned(),
                    command_type: input.command_type.clone(),
                    accepted_at: input.accepted_at.clone(),
                    result_sequence: 0,
                    status: CommandReceiptStatus::Accepted,
                    error: None,
                };
                if !insert_receipt_if_absent_in_tx(tx, &reserved)? {
                    let existing = get_receipt_in_conn(tx, &input.command_id)?
                        .expect("receipt exists after insert conflict");
                    let stored_events = read_events_by_command_in_conn(tx, &input.command_id)?;
                    return Ok((
                        CommitCommandResult {
                            receipt: existing,
                            stored_events,
                            committed: false,
                            cancelled_effect_count: 0,
                        },
                        Vec::new(),
                        0,
                    ));
                }

                if input.events.first().is_some_and(|event| event.event_type == "thread.created")
                    && tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ?1)",
                        [input.thread_id.as_str()],
                        |row| row.get::<_, bool>(0),
                    )?
                {
                    return Err(DeciderError::ThreadAlreadyExists(input.thread_id.as_str().into()).into());
                }

                let stored_events =
                    append_events_in_tx(tx, Some(&input.command_id), &input.events)?;
                for ev in &stored_events {
                    apply_event_to_projections_in_tx(tx, ev, input.fork_run_ids.as_deref())?;
                }
                let mut cancelled_ids = Vec::new();
                if let Some(cancel) = &input.cancel_unsettled {
                    cancelled_ids.extend(cancel_unsettled_in_tx(
                        tx,
                        &input.thread_id,
                        cancel,
                        input.accepted_at.as_str(),
                    )?);
                }

                let effect_count = input.effects.len();
                enqueue_in_tx(tx, &input.effects, input.accepted_at.as_str())?;

                let result_sequence = stored_events
                    .last()
                    .map(|e| e.sequence)
                    .unwrap_or(latest_sequence_in_conn(tx, Some(&input.thread_id))?);
                let final_receipt = CommandReceipt {
                    result_sequence,
                    ..reserved
                };
                upsert_receipt_in_tx(tx, &final_receipt)?;

                if crash_point == Some(CrashInjectionPoint::BeforeCommit) {
                    return Err(SinkError::InjectedCrash(CrashInjectionPoint::BeforeCommit));
                }

                Ok((
                    CommitCommandResult {
                        receipt: final_receipt,
                        stored_events,
                        committed: true,
                        cancelled_effect_count: cancelled_ids.len(),
                    },
                    cancelled_ids,
                    effect_count,
                ))
            })
            .await?;

        self.outbox.signal_cancellations(&cancelled_ids).await;
        if result.committed && enqueued_count > 0 {
            self.outbox.notify_available();
        }
        if result.committed {
            for ev in &result.stored_events {
                let _ = self.live_tx.send(ev.clone());
            }
        }
        Ok(result)
    }

    /// Commits non-command events (e.g., provider stream events, checkpoint capture results)
    /// atomically with projection updates and optional follow-up effects.
    pub async fn write_events_with_effects(
        &self,
        events: Vec<OrchestrationV2DomainEvent>,
        effects: Vec<PendingOrchestrationEffect>,
        now: IsoDateTime,
    ) -> Result<Vec<StoredDomainEvent>, SinkError> {
        let _lane_guard = self.publish_lane.lock().await;
        let effect_count = effects.len();
        let stored_events = self
            .store
            .storage()
            .write_tx(move |tx| -> Result<Vec<StoredDomainEvent>, SinkError> {
                let stored = append_events_in_tx(tx, None, &events)?;
                for ev in &stored {
                    apply_event_to_projections_in_tx(tx, ev, None)?;
                }
                enqueue_in_tx(tx, &effects, now.as_str())?;
                Ok(stored)
            })
            .await?;

        if effect_count > 0 {
            self.outbox.notify_available();
        }
        for ev in &stored_events {
            let _ = self.live_tx.send(ev.clone());
        }
        Ok(stored_events)
    }
}
