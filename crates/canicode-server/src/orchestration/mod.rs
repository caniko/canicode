#![forbid(unsafe_code)]

//! Orchestration v2 runtime for `canicode-server` (P4B).
//!
//! Pure decider (`decider`) -> transactional `EventSink` (`sink`) -> SQLite event store,
//! durable command receipts, projection replay & `CoreLedgerSink` (`store`) -> Node-compatible
//! transactional `EffectOutbox` & `EffectWorker` (`outbox`) -> context handoffs (`handoff`),
//! checkpoints (`checkpoint`), idle compaction (`compaction`), `CommandOutputHub`
//! (`command_output`), and P3 `transferBudgetV2` server-side byte/row bounds (`transfer_budget`).

pub mod checkpoint;
pub mod command_output;
pub mod compaction;
pub mod decider;
pub mod handoff;
pub mod outbox;
pub mod sink;
pub mod store;
pub mod transfer_budget;

use std::sync::Arc;

use crate::storage::Storage;

pub use checkpoint::{
    CHECKPOINT_REFS_PREFIX, CapturedCheckpoint, CheckpointBackend, CheckpointError,
    CheckpointScopeDescriptor, CheckpointService, GitCheckpointBackend, RollbackSafetyCheck,
    checkpoint_ref_name, nested_scope_paths, validate_rollback_safety,
};
pub use command_output::{
    COMMAND_OUTPUT_FRAME_INTERVAL_MS, COMMAND_OUTPUT_MAX_APPEND_CHARS,
    COMMAND_OUTPUT_REPLACE_INTERVAL_MS, CommandOutputFrame, CommandOutputHub,
    CommandOutputSubscription, CommandOutputTarget, MAX_FINAL_SOURCE_CHARS, MAX_FINISHED_COMMANDS,
    MAX_LIVE_COMMANDS, TERMINAL_OUTPUT_TAIL_CHARS, TerminalOutputTail, persisted_command_output,
};
pub use compaction::{
    COMPACTION_LEAD_MS, CompactionLifecycleStatus, IdleCompactionInput, IdleCompactionWindow,
    MIN_CONTEXT_TOKENS, ProviderTurnUsage, context_boundary_ordinal, idle_compaction_window,
    is_listed_thread_lineage,
};
pub use decider::{
    DeciderCheckpointState, DeciderContext, DeciderError, DeciderOutput, DeciderRunState,
    DeciderRunStatus, DeciderRuntimeRequestState, DispatchMode, OrchestrationCommand,
    ThreadDeciderState, compute_fork_run_ids, decide, is_active_run_status,
    is_native_maintenance_command, is_slash_command,
};
pub use handoff::{
    ContextHandoffService, CoveredRunOrdinals, DEFAULT_HANDOFF_TOKEN_CAP, HANDOFF_BYTE_CAP,
    HANDOFF_COMMAND_OUTPUT_LIMIT, HandoffStrategy, MIN_HANDOFF_TOKEN_CAP, PreparedContextHandoff,
    clamped_handoff_byte_cap, render_bounded_handoff_history, visible_conversation_items,
    visible_delta_run_ordinals,
};
pub use outbox::{
    CancelUnsettledEffects, CrashInjectionPoint, EffectExecutionOutcome, EffectExecutor,
    EffectOutbox, EffectWorker, OrchestrationEffect, OrchestrationEffectRequest,
    OrchestrationEffectStatus, PROCESS_BOUND_EFFECT_TYPES, PendingOrchestrationEffect,
    ProcessLossReconciliation, REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS,
    RestartSessionTransition, SETTLED_EFFECT_RETENTION_SECS, SubagentInterruptTarget,
    THREAD_TEARDOWN_EFFECT_TYPES, ThreadTitleGenerateKind, is_process_bound_effect_type,
    is_replay_safe_effect_type, validate_node_compatible_effect_type,
};
pub use sink::{CommitCommandInput, CommitCommandResult, EventSink, SinkError};
pub use store::{
    CommandReceipt, CommandReceiptStatus, CoreLedgerSink, EVENT_LOG_PRUNED_THROUGH,
    OrchestrationStore, PROJECTION_NAME_ORCHESTRATION_V2, PROJECTION_SCHEMA_VERSION, StoreError,
    StoredDomainEvent,
};
pub use transfer_budget::{
    BoundedSnapshotOptions, COLD_OPEN_POLICY, JUMP_PAGE_POLICY, LIVE_STREAM_MAX_ITEMS,
    LIVE_STREAM_MAX_SERIALIZED_BYTES, LiveStreamBudget, OLDER_PAGE_POLICY, SelectedTimelinePage,
    THREAD_HISTORY_CURSOR_MAX_LENGTH, THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT,
    THREAD_SNAPSHOT_CHUNK_BYTES, ThreadHistoryCursor, ThreadHistoryPagePolicy, TransferBudgetError,
    build_bounded_thread_snapshot, build_thread_history_page, decode_history_cursor,
    encode_history_cursor, encode_snapshot_chunks, filter_shell_threads,
    is_conversation_history_item, select_timeline_page,
};

/// Top-level wiring bundle exported for `Subsystem Integration 3`.
#[derive(Clone)]
pub struct OrchestrationRuntime {
    pub store: OrchestrationStore,
    pub outbox: EffectOutbox,
    pub sink: EventSink,
    pub core_sink: CoreLedgerSink,
    pub command_output: CommandOutputHub,
    pub handoffs: ContextHandoffService,
    pub checkpoints: CheckpointService,
}

impl OrchestrationRuntime {
    pub fn new(storage: Storage, checkpoint_backend: Arc<dyn CheckpointBackend>) -> Self {
        let store = OrchestrationStore::new(storage.clone());
        let outbox = EffectOutbox::new(storage.clone());
        let sink = EventSink::new(store.clone(), outbox.clone());
        let core_sink = CoreLedgerSink::new(storage);
        Self {
            store,
            outbox,
            sink,
            core_sink,
            command_output: CommandOutputHub::new(),
            handoffs: ContextHandoffService::default(),
            checkpoints: CheckpointService::new(checkpoint_backend),
        }
    }

    pub fn with_git_checkpoints(storage: Storage) -> Self {
        Self::new(storage, Arc::new(GitCheckpointBackend))
    }

    /// Runs startup process-loss reconciliation against `orchestration_v2_effect_outbox`.
    pub async fn startup_reconcile(&self) -> Result<ProcessLossReconciliation, outbox::OutboxError> {
        self.outbox.reconcile_after_process_loss().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use async_trait::async_trait;
    use canicode_protocol::orchestration::{
        OrchestrationV2Actor, OrchestrationV2AppThreadLineage, OrchestrationV2CreationSource,
        OrchestrationV2ProjectedTurnItem, OrchestrationV2TurnItem, OrchestrationV2TurnItemBase,
        OrchestrationV2TurnItemStatus, ProjectedTurnItemVisibility,
    };
    use canicode_protocol::primitives::{
        CheckpointId, CheckpointScopeId, CommandId, ExtraFields, IsoDateTime, MessageId,
        ModelSelection, NodeId, ProjectId, ProviderInstanceId, ProviderInteractionMode,
        ProviderSessionId, ProviderThreadId, ProviderTurnId, RunId, RuntimeMode, ThreadId,
        TrimmedNonEmptyString, TurnItemId,
    };
    use serde_json::{Value, json};
    use tokio_util::sync::CancellationToken;

    use crate::storage::{Storage, StorageConfig};
    use crate::traits::{CoreEventEnvelope, CoreOutboxEntry, CoreSinkTrait};

    fn ts(s: &str) -> IsoDateTime {
        IsoDateTime::new(s).unwrap()
    }

    fn test_storage() -> Storage {
        Storage::open(StorageConfig::in_memory()).expect("in-memory converged v142 storage")
    }

    fn test_model_selection() -> ModelSelection {
        ModelSelection {
            instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
            model: TrimmedNonEmptyString::new("antigravity/gemini-4-neon").unwrap(),
            options: None,
        }
    }

    fn create_thread_cmd(thread_id: &str) -> OrchestrationCommand {
        OrchestrationCommand::ThreadCreate {
            thread_id: ThreadId::new(thread_id).unwrap(),
            project_id: ProjectId::new("proj-1").unwrap(),
            title: TrimmedNonEmptyString::new("Test thread").unwrap(),
            provider_instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
            model_selection: test_model_selection(),
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: ProviderInteractionMode::Default,
            branch: None,
            worktree_path: None,
            created_by: OrchestrationV2Actor::User,
            creation_source: OrchestrationV2CreationSource::Web,
            lineage: OrchestrationV2AppThreadLineage {
                root_thread_id: ThreadId::new(thread_id).unwrap(),
                parent_thread_id: None,
                relationship_to_parent: None,
                side_chat: None,
                workflow_step: None,
            },
            forked_from: None,
        }
    }

    fn dispatch_msg_cmd(
        thread_id: &str,
        run_id: &str,
        msg_id: &str,
        item_id: &str,
        text: &str,
        mode: DispatchMode,
    ) -> OrchestrationCommand {
        OrchestrationCommand::MessageDispatch {
            thread_id: ThreadId::new(thread_id).unwrap(),
            run_id: RunId::new(run_id).unwrap(),
            message_id: MessageId::new(msg_id).unwrap(),
            turn_item_id: TurnItemId::new(item_id).unwrap(),
            text: text.to_owned(),
            attachments: Vec::new(),
            requested_mode: mode,
            generate_initial_title: false,
            created_by: OrchestrationV2Actor::User,
            creation_source: OrchestrationV2CreationSource::Web,
        }
    }

    struct CountingExecutor {
        provider_launches: AtomicUsize,
        replay_safe_runs: AtomicUsize,
    }

    impl CountingExecutor {
        fn new() -> Self {
            Self {
                provider_launches: AtomicUsize::new(0),
                replay_safe_runs: AtomicUsize::new(0),
            }
        }
    }

    #[async_trait]
    impl EffectExecutor for CountingExecutor {
        async fn execute(
            &self,
            effect: &OrchestrationEffect,
            _cancel: CancellationToken,
        ) -> EffectExecutionOutcome {
            match effect.request {
                OrchestrationEffectRequest::ProviderTurnStart { .. }
                | OrchestrationEffectRequest::ProviderTurnRestart { .. } => {
                    self.provider_launches.fetch_add(1, Ordering::SeqCst);
                }
                _ if effect.request.is_replay_safe() => {
                    self.replay_safe_runs.fetch_add(1, Ordering::SeqCst);
                }
                _ => {}
            }
            EffectExecutionOutcome::Succeeded
        }
    }

    #[tokio::test]
    async fn crash_injection_every_outbox_boundary_preserves_receipt_and_zero_duplicate_launches() {
        let storage = test_storage();
        let rt = OrchestrationRuntime::with_git_checkpoints(storage.clone());
        let tid = "th-crash";

        let c0 = DeciderContext::new(
            ts("2026-12-27T10:00:00Z"),
            CommandId::new("cmd-create").unwrap(),
        );
        let r0 = rt
            .sink
            .dispatch_command(&c0, &create_thread_cmd(tid), None)
            .await
            .unwrap();
        assert!(r0.committed);

        // 1. Crash BEFORE COMMIT: transaction rolls back cleanly; retry with same command_id
        // commits once and produces exactly one provider launch.
        let cmd_before = CommandId::new("cmd-before-commit").unwrap();
        let ctx_before = DeciderContext::new(ts("2026-12-27T10:01:00Z"), cmd_before.clone());
        let msg_before = dispatch_msg_cmd(
            tid,
            "run-1",
            "msg-1",
            "item-1",
            "hello 1",
            DispatchMode::StartNew,
        );
        let err = rt
            .sink
            .dispatch_command(
                &ctx_before,
                &msg_before,
                Some(CrashInjectionPoint::BeforeCommit),
            )
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            SinkError::InjectedCrash(CrashInjectionPoint::BeforeCommit)
        ));
        assert!(rt.store.get_receipt(&cmd_before).await.unwrap().is_none());
        assert!(
            rt.outbox
                .list_by_command_id(&cmd_before)
                .await
                .unwrap()
                .is_empty()
        );

        let committed_1 = rt
            .sink
            .dispatch_command(&ctx_before, &msg_before, None)
            .await
            .unwrap();
        assert!(committed_1.committed);

        // 2. Crash AFTER COMMIT BEFORE CLAIM: retrying same command_id returns identical receipt
        // with committed=false; reconciling cancels pending process-bound turn start.
        let exec = Arc::new(CountingExecutor::new());
        let worker_crash_pre_claim = EffectWorker::new("w1", rt.outbox.clone(), exec.clone())
            .with_crash_injection(CrashInjectionPoint::AfterCommitBeforeClaim);
        let step_err = worker_crash_pre_claim.step_once(false, None).await.unwrap_err();
        assert!(matches!(
            step_err,
            outbox::OutboxError::InjectedCrash(CrashInjectionPoint::AfterCommitBeforeClaim)
        ));
        let dup_1 = rt
            .sink
            .dispatch_command(&ctx_before, &msg_before, None)
            .await
            .unwrap();
        assert!(!dup_1.committed);
        assert_eq!(dup_1.receipt, committed_1.receipt);
        assert_eq!(exec.provider_launches.load(Ordering::SeqCst), 0);

        // Process loss reconciliation cancels pending process-bound turn start AND terminalizes
        // the stranded `starting` run-1 to `interrupted` so the thread is immediately unblocked!
        let rec_1 = rt.startup_reconcile().await.unwrap();
        assert_eq!(rec_1.cancelled, 1);
        assert_eq!(rec_1.requeued, 0);
        assert_eq!(rec_1.terminalized_runs, 1);

        // 3. Crash AFTER CLAIM BEFORE LAUNCH: without ANY manual RunComplete, dispatching run-2
        // MUST start directly (NOT queue behind stranded run-1!).
        let cmd_claim = CommandId::new("cmd-after-claim").unwrap();
        let ctx_claim = DeciderContext::new(ts("2026-12-27T10:02:00Z"), cmd_claim.clone());
        let msg_claim = dispatch_msg_cmd(
            tid,
            "run-2",
            "msg-2",
            "item-2",
            "hello 2",
            DispatchMode::StartNew,
        );
        let res_2 = rt
            .sink
            .dispatch_command(&ctx_claim, &msg_claim, None)
            .await
            .unwrap();
        assert!(res_2.committed);
        // Verify run-2 started directly (status == starting, not queued) and enqueued provider-turn.start.
        assert_eq!(
            rt.outbox.list_by_command_id(&cmd_claim).await.unwrap().len(),
            1
        );

        // Queue run-2q while run-2 is active, then crash after claim on run-2.
        let ctx_q = DeciderContext::new(
            ts("2026-12-27T10:02:10Z"),
            CommandId::new("cmd-queued-behind-2").unwrap(),
        );
        let msg_q = dispatch_msg_cmd(
            tid,
            "run-2q",
            "msg-2q",
            "item-2q",
            "queued follow-up",
            DispatchMode::QueueAfterActive,
        );
        assert!(rt.sink.dispatch_command(&ctx_q, &msg_q, None).await.unwrap().committed);

        let worker_claim_crash = EffectWorker::new("w2", rt.outbox.clone(), exec.clone())
            .with_crash_injection(CrashInjectionPoint::AfterClaimBeforeLaunch);
        assert!(matches!(
            worker_claim_crash.step_once(false, None).await.unwrap_err(),
            outbox::OutboxError::InjectedCrash(CrashInjectionPoint::AfterClaimBeforeLaunch)
        ));
        let rec_2 = rt.startup_reconcile().await.unwrap();
        assert_eq!(rec_2.cancelled, 1);
        assert_eq!(rec_2.requeued, 0);
        assert_eq!(rec_2.terminalized_runs, 1);
        let dup_2 = rt
            .sink
            .dispatch_command(&ctx_claim, &msg_claim, None)
            .await
            .unwrap();
        assert!(!dup_2.committed);
        assert_eq!(dup_2.receipt, res_2.receipt);
        assert_eq!(exec.provider_launches.load(Ordering::SeqCst), 0);

        // After startup_reconcile settled run-2, queued run-2q MUST promote cleanly!
        let ctx_promote = DeciderContext::new(
            ts("2026-12-27T10:02:20Z"),
            CommandId::new("cmd-promote-2q").unwrap(),
        );
        let promoted = rt
            .sink
            .dispatch_command(
                &ctx_promote,
                &OrchestrationCommand::RunPromoteQueued {
                    thread_id: ThreadId::new(tid).unwrap(),
                    run_id: RunId::new("run-2q").unwrap(),
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(promoted.receipt.status, CommandReceiptStatus::Accepted);
        // Complete run-2q cleanly (with its turn start settled by startup_reconcile? No, cancel via reconcile below or run).
        let rec_2q = rt.startup_reconcile().await.unwrap();
        assert_eq!(rec_2q.cancelled, 1);
        assert_eq!(rec_2q.terminalized_runs, 1);

        // Projection rebuild MUST reproduce the reconciled `interrupted` state for stranded runs.
        let rebuilt_seq = rt.store.rebuild_projections().await.unwrap();
        assert!(rebuilt_seq > 0);
        let proj_after_rebuild = rt
            .store
            .load_thread_projection(&ThreadId::new(tid).unwrap())
            .await
            .unwrap()
            .unwrap();
        assert!(proj_after_rebuild.runs.iter().all(|r| r.get("status") == Some(&json!("interrupted"))));
        for run in &proj_after_rebuild.runs {
            for key in ["rootNodeId", "activeAttemptId", "checkpointId", "contextHandoffId"] {
                assert_eq!(run.get(key), Some(&Value::Null), "missing nullable {key}");
            }
        }
        // 4. Crash AFTER LAUNCH BEFORE COMPLETE: provider launched ONCE, crashed before `succeed()`;
        // restart calls `reconcile_after_process_loss` which cancels the running process-bound
        // launch (preventing a duplicate second launch!), and retrying the command returns identical receipt.
        let cmd_launch = CommandId::new("cmd-after-launch").unwrap();
        let ctx_launch = DeciderContext::new(ts("2026-12-27T10:03:00Z"), cmd_launch.clone());
        let msg_launch = dispatch_msg_cmd(
            tid,
            "run-3",
            "msg-3",
            "item-3",
            "hello 3",
            DispatchMode::StartNew,
        );
        let res_3 = rt
            .sink
            .dispatch_command(&ctx_launch, &msg_launch, None)
            .await
            .unwrap();
        let worker_launch_crash = EffectWorker::new("w3", rt.outbox.clone(), exec.clone())
            .with_crash_injection(CrashInjectionPoint::AfterLaunchBeforeComplete);
        assert!(matches!(
            worker_launch_crash.step_once(false, None).await.unwrap_err(),
            outbox::OutboxError::InjectedCrash(CrashInjectionPoint::AfterLaunchBeforeComplete)
        ));
        assert_eq!(exec.provider_launches.load(Ordering::SeqCst), 1);
        let rec_3 = rt.startup_reconcile().await.unwrap();
        assert_eq!(rec_3.cancelled, 1);
        assert_eq!(rec_3.requeued, 0);
        assert_eq!(rec_3.terminalized_runs, 1);

        let clean_worker = EffectWorker::new("w4", rt.outbox.clone(), exec.clone());
        assert_eq!(clean_worker.drain_available().await.unwrap(), 0);
        // STILL exactly 1 launch — ZERO duplicates!
        assert_eq!(exec.provider_launches.load(Ordering::SeqCst), 1);

        let dup_3 = rt
            .sink
            .dispatch_command(&ctx_launch, &msg_launch, None)
            .await
            .unwrap();
        assert!(!dup_3.committed);
        assert_eq!(dup_3.receipt, res_3.receipt);

        // 5. Crash AFTER COMPLETE on a replay-safe effect AND mid-flight crash on replay-safe effect:
        // Dispatch run-4 cleanly, complete it with checkpoint capture, crash while `checkpoint.capture`
        // is `running`, verify `startup_reconcile` requeues it, and verify `AfterComplete` is never re-executed.
        let ctx_r4 = DeciderContext::new(
            ts("2026-12-27T10:03:20Z"),
            CommandId::new("cmd-run-4").unwrap(),
        );
        rt.sink
            .dispatch_command(
                &ctx_r4,
                &dispatch_msg_cmd(tid, "run-4", "msg-4", "item-4", "hello 4", DispatchMode::StartNew),
                None,
            )
            .await
            .unwrap();
        assert_eq!(clean_worker.drain_available().await.unwrap(), 1);
        assert_eq!(exec.provider_launches.load(Ordering::SeqCst), 2);
        let c_done_4 = DeciderContext::new(
            ts("2026-12-27T10:03:30Z"),
            CommandId::new("cmd-done-4").unwrap(),
        );
        let res_cp = rt
            .sink
            .dispatch_command(
                &c_done_4,
                &OrchestrationCommand::RunComplete {
                    thread_id: ThreadId::new(tid).unwrap(),
                    run_id: RunId::new("run-4").unwrap(),
                    checkpoint_scope_id: Some(CheckpointScopeId::new("scope-root").unwrap()),
                },
                None,
            )
            .await
            .unwrap();
        assert!(res_cp.committed);
        assert_eq!(res_cp.receipt.status, CommandReceiptStatus::Accepted);
        let worker_cp_crash = EffectWorker::new("w5", rt.outbox.clone(), exec.clone())
            .with_crash_injection(CrashInjectionPoint::AfterClaimBeforeLaunch);
        assert!(worker_cp_crash.step_once(false, None).await.is_err());
        let rec_4 = rt.startup_reconcile().await.unwrap();
        assert_eq!(rec_4.requeued, 1);
        assert_eq!(rec_4.cancelled, 0);

        let worker_after_complete = EffectWorker::new("w6", rt.outbox.clone(), exec.clone())
            .with_crash_injection(CrashInjectionPoint::AfterComplete);
        assert!(matches!(
            worker_after_complete.step_once(false, None).await.unwrap_err(),
            outbox::OutboxError::InjectedCrash(CrashInjectionPoint::AfterComplete)
        ));
        assert_eq!(exec.replay_safe_runs.load(Ordering::SeqCst), 1);
        let rec_5 = rt.startup_reconcile().await.unwrap();
        assert_eq!(rec_5.requeued, 0);
        assert_eq!(clean_worker.drain_available().await.unwrap(), 0);
        assert_eq!(exec.replay_safe_runs.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn outbox_rejects_p5_only_effects_while_core_ledger_isolates_them() {
        let storage = test_storage();
        let rt = OrchestrationRuntime::with_git_checkpoints(storage.clone());

        // Attempting to enqueue a P5 lease / execution_run effect into orchestration_v2_effect_outbox fails closed.
        let p5_err = storage
            .write_tx(|tx| {
                outbox::enqueue_raw_checked_in_tx(
                    tx,
                    "eff-p5-1",
                    &CommandId::new("cmd-p5").unwrap(),
                    &ThreadId::new("th-1").unwrap(),
                    "execution_run.lease.acquire",
                    &json!({ "type": "execution_run.lease.acquire", "runId": "er-1" }),
                    &ts("2026-12-27T10:00:00Z"),
                    "2026-12-27T10:00:00Z",
                )
            })
            .await
            .unwrap_err();
        assert!(matches!(
            p5_err,
            outbox::OutboxError::ForbiddenOutboxEffectType(ref s) if s == "execution_run.lease.acquire"
        ));

        // Seed parent `core_objective` so FK on `core_event` -> `core_outbox` succeeds cleanly.
        storage
            .write(|conn| -> Result<(), crate::storage::StorageError> {
                conn.execute(
                    "INSERT INTO core_objective (objective_id, requirements_version, current_revision_id, status, budget_usd_micros)
                     VALUES ('obj-1', '1.0', 'rev-1', 'open', 1000000)",
                    [],
                )?;
                Ok(())
            })
            .await
            .unwrap();

        rt.core_sink
            .append_event(CoreEventEnvelope {
                event_id: "ce-1".to_owned(),
                aggregate_id: "obj-1".to_owned(),
                aggregate_sequence: 1,
                event_type: "p5.lease.requested".to_owned(),
                objective_id: "obj-1".to_owned(),
                occurred_at: "2026-12-27T10:00:00Z".to_owned(),
                actor_id: "core".to_owned(),
                actor_type: "core".to_owned(),
                causation_id: None,
                correlation_id: "corr-1".to_owned(),
                policy_version: "1.0".to_owned(),
                payload: json!({"lease": "p5-run"}),
            })
            .await
            .unwrap();
        rt.core_sink
            .record_outbox(CoreOutboxEntry {
                action_key: "p5-action-1".to_owned(),
                event_id: "ce-1".to_owned(),
                action_kind: "execution_run.lease".to_owned(),
                payload: json!({"runId": "er-1"}),
                available_at: "2026-12-27T10:00:00Z".to_owned(),
            })
            .await
            .unwrap();

        // Confirm orchestration_v2_effect_outbox has ZERO P5 rows.
        let v2_count: i64 = storage
            .read(|conn| -> Result<i64, crate::storage::StorageError> {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM orchestration_v2_effect_outbox",
                    [],
                    |r| r.get(0),
                )?)
            })
            .await
            .unwrap();
        assert_eq!(v2_count, 0);
    }

    #[tokio::test]
    async fn settling_the_active_run_starts_each_queued_dispatch_exactly_once_in_order() {
        let tid = ThreadId::new("thread").unwrap();
        let run = |id: &str| RunId::new(id).unwrap();
        let ctx =
            |id: &str| DeciderContext::new(ts("2025-01-01T00:00:00Z"), CommandId::new(id).unwrap());
        let complete = |id: &str| OrchestrationCommand::RunComplete {
            thread_id: tid.clone(),
            run_id: run(id),
            checkpoint_scope_id: None,
        };
        for (status, settle) in [
            ("completed", complete("first")),
            (
                "failed",
                OrchestrationCommand::RunFail {
                    thread_id: tid.clone(),
                    run_id: run("first"),
                    error: "provider failed".into(),
                },
            ),
            (
                "cancelled",
                OrchestrationCommand::RunCancel {
                    thread_id: tid.clone(),
                    run_id: run("first"),
                },
            ),
            (
                "interrupted",
                OrchestrationCommand::RunInterrupt {
                    thread_id: tid.clone(),
                    run_id: Some(run("first")),
                    reason: None,
                },
            ),
        ] {
            let rt = OrchestrationRuntime::with_git_checkpoints(test_storage());
            let exec = Arc::new(CountingExecutor::new());
            let worker = EffectWorker::new("worker", rt.outbox.clone(), exec.clone());
            let dispatch = async |id: &str, cmd: OrchestrationCommand| {
                rt.sink
                    .dispatch_command(&ctx(id), &cmd, None)
                    .await
                    .unwrap()
            };
            dispatch("create", create_thread_cmd(tid.as_str())).await;
            for id in ["first", "second", "third"] {
                let result = dispatch(
                    id,
                    dispatch_msg_cmd(tid.as_str(), id, id, id, id, DispatchMode::StartNew),
                )
                .await;
                let expected = if id == "first" { "starting" } else { "queued" };
                assert_eq!(result.stored_events[0].event.payload["status"], expected);
                worker.drain_available().await.unwrap();
                assert_eq!(exec.provider_launches.load(Ordering::SeqCst), 1);
            }

            let settled = dispatch("settle", settle.clone()).await;
            assert_eq!(settled.receipt.status, CommandReceiptStatus::Accepted);
            assert_eq!(settled.stored_events.len(), 2);
            assert_eq!(settled.stored_events[0].event.payload["status"], status);
            assert_eq!(settled.stored_events[1].event.payload["id"], "second");
            assert_eq!(settled.stored_events[1].event.payload["status"], "starting");
            let duplicate = dispatch("settle", settle).await;
            assert!(!duplicate.committed);
            assert_eq!(duplicate.receipt, settled.receipt);
            assert_eq!(duplicate.stored_events, settled.stored_events);
            let late = dispatch("late", complete("first")).await;
            assert_eq!(late.receipt.status, CommandReceiptStatus::Rejected);
            assert!(late.stored_events.is_empty());

            for (id, count) in [("second", 2), ("third", 3)] {
                worker.drain_available().await.unwrap();
                assert_eq!(exec.provider_launches.load(Ordering::SeqCst), count);
                let projection = rt
                    .store
                    .load_thread_projection(&tid)
                    .await
                    .unwrap()
                    .unwrap();
                let active: Vec<_> = projection
                    .runs
                    .iter()
                    .filter(|r| r["status"] == "starting")
                    .map(|r| r["id"].as_str().unwrap())
                    .collect();
                assert_eq!(active, [id]);
                let result = dispatch(&format!("complete-{id}"), complete(id)).await;
                assert_eq!(result.receipt.status, CommandReceiptStatus::Accepted);
            }
            assert_eq!(worker.drain_available().await.unwrap(), 0);
            rt.store.rebuild_projections().await.unwrap();
            let projection = rt
                .store
                .load_thread_projection(&tid)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(projection.runs[1]["status"], "completed");
            assert_eq!(projection.runs[2]["status"], "completed");
        }
    }

    #[tokio::test]
    async fn fork_ordinal_gaps_and_projection_replay_match_exactly() {
        let storage = test_storage();
        let rt = OrchestrationRuntime::with_git_checkpoints(storage);
        let src = "th-parent";

        // Create parent thread and runs 1 (active), 2 (queued), 3 (completed ahead -> ordinal gap on promotion).
        rt.sink
            .dispatch_command(
                &DeciderContext::new(ts("2026-12-27T10:00:00Z"), CommandId::new("c1").unwrap()),
                &create_thread_cmd(src),
                None,
            )
            .await
            .unwrap();
        rt.sink
            .dispatch_command(
                &DeciderContext::new(ts("2026-12-27T10:01:00Z"), CommandId::new("c2").unwrap()),
                &dispatch_msg_cmd(src, "r1", "m1", "i1", "first", DispatchMode::StartNew),
                None,
            )
            .await
            .unwrap();
        rt.sink
            .dispatch_command(
                &DeciderContext::new(ts("2026-12-27T10:01:10Z"), CommandId::new("c3").unwrap()),
                &dispatch_msg_cmd(
                    src,
                    "r2",
                    "m2",
                    "i2",
                    "queued second",
                    DispatchMode::QueueAfterActive,
                ),
                None,
            )
            .await
            .unwrap();
        // Process loss interrupts r1 without consuming r2. A new run can then start
        // ahead of the backlog; its settlement must move r2 past ordinal 3.
        assert_eq!(rt.startup_reconcile().await.unwrap().terminalized_runs, 1);
        rt.sink
            .dispatch_command(
                &DeciderContext::new(ts("2026-12-27T10:01:30Z"), CommandId::new("c5").unwrap()),
                &dispatch_msg_cmd(src, "r3", "m3", "i3", "third", DispatchMode::StartNew),
                None,
            )
            .await
            .unwrap();
        rt.sink
            .dispatch_command(
                &DeciderContext::new(ts("2026-12-27T10:01:40Z"), CommandId::new("c6").unwrap()),
                &OrchestrationCommand::RunComplete {
                    thread_id: ThreadId::new(src).unwrap(),
                    run_id: RunId::new("r3").unwrap(),
                    checkpoint_scope_id: None,
                },
                None,
            )
            .await
            .unwrap();
        rt.sink
            .dispatch_command(
                &DeciderContext::new(ts("2026-12-27T10:02:00Z"), CommandId::new("c8").unwrap()),
                &OrchestrationCommand::RunComplete {
                    thread_id: ThreadId::new(src).unwrap(),
                    run_id: RunId::new("r2").unwrap(),
                    checkpoint_scope_id: None,
                },
                None,
            )
            .await
            .unwrap();

        // Fork at r2 (ordinal 4); inherited runs are [r1 (1), r3 (3), r2 (4)] — ordinal 2 gap preserved cleanly.
        let fork_cmd = OrchestrationCommand::ThreadFork {
            new_thread_id: ThreadId::new("th-fork").unwrap(),
            source_thread_id: ThreadId::new(src).unwrap(),
            source_run_id: RunId::new("r2").unwrap(),
            project_id: ProjectId::new("proj-1").unwrap(),
            title: TrimmedNonEmptyString::new("Forked").unwrap(),
            provider_instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
            model_selection: test_model_selection(),
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: ProviderInteractionMode::Default,
            branch: None,
            worktree_path: None,
            side_chat: false,
        };
        let fork_res = rt
            .sink
            .dispatch_command(
                &DeciderContext::new(ts("2026-12-27T10:03:00Z"), CommandId::new("c9").unwrap()),
                &fork_cmd,
                None,
            )
            .await
            .unwrap();
        assert!(fork_res.committed);

        let fork_tid = ThreadId::new("th-fork").unwrap();
        let before_replay = rt
            .store
            .load_thread_projection(&fork_tid)
            .await
            .unwrap()
            .unwrap();
        let fork_ids_before = rt.store.get_fork_run_ids(&fork_tid).await.unwrap().unwrap();
        assert_eq!(fork_ids_before, vec!["r1", "r3", "r2"]);
        assert_eq!(before_replay.visible_turn_items.len(), 3);

        // Wipe and rebuild all projections purely from orchestration_events.
        let replayed_seq = rt.store.rebuild_projections().await.unwrap();
        assert!(replayed_seq > 0);

        let after_replay = rt
            .store
            .load_thread_projection(&fork_tid)
            .await
            .unwrap()
            .unwrap();
        let fork_ids_after = rt.store.get_fork_run_ids(&fork_tid).await.unwrap().unwrap();
        assert_eq!(fork_ids_after, fork_ids_before);
        assert_eq!(after_replay, before_replay);
    }

    #[test]
    fn transfer_budget_truncation_and_cursor_paging_enforce_bounds() {
        let tid = ThreadId::new("th-budget").unwrap();
        let mut rows = Vec::new();
        for idx in 0..200u64 {
            let is_user = idx % 20 == 0;
            let mut fields = ExtraFields::default();
            if is_user {
                fields.insert("messageId".into(), json!(format!("msg-{idx}")));
                fields.insert("inputIntent".into(), json!("turn_start"));
                fields.insert("text".into(), json!(format!("User prompt {idx}: {}", "x".repeat(400))));
                fields.insert("attachments".into(), json!([]));
            } else {
                fields.insert("command".into(), json!("cargo test"));
                fields.insert("output".into(), json!("y".repeat(600)));
            }
            let item = OrchestrationV2TurnItem {
                kind: if is_user { "user_message" } else { "command_execution" }.to_owned(),
                base: OrchestrationV2TurnItemBase {
                    id: TurnItemId::new(format!("ti-{idx}")).unwrap(),
                    thread_id: tid.clone(),
                    run_id: Some(RunId::new(format!("run-{}", idx / 20)).unwrap()),
                    node_id: None,
                    provider_thread_id: None,
                    provider_turn_id: None,
                    native_item_ref: None,
                    parent_item_id: None,
                    ordinal: idx,
                    status: OrchestrationV2TurnItemStatus::Completed,
                    title: None,
                    started_at: None,
                    completed_at: None,
                    updated_at: ts("2026-12-27T10:00:00Z"),
                },
                fields,
            };
            rows.push(OrchestrationV2ProjectedTurnItem {
                position: idx,
                visibility: ProjectedTurnItemVisibility::Local,
                source_thread_id: tid.clone(),
                source_item_id: item.base.id.clone(),
                item,
            });
        }

        // Strict byte budget caps page size cleanly and emits a valid base64url cursor.
        let tight_policy = ThreadHistoryPagePolicy {
            max_user_turns: Some(10),
            max_items: 25,
            max_turn_items: 40,
            max_encoded_bytes: 16_384,
            trim_unmatched_turn: true,
        };
        let page1 = select_timeline_page(&rows, 42, tid.as_str(), tight_policy, None, true).unwrap();
        assert!(page1.has_more_history);
        assert!(page1.estimated_bytes <= tight_policy.max_encoded_bytes);
        assert!(page1.items.len() <= tight_policy.max_turn_items);
        let cursor_str = page1.next_cursor.as_ref().unwrap().as_str();
        let decoded = decode_history_cursor(cursor_str).unwrap();
        assert_eq!(decoded.seq, 42);

        let page2 = build_thread_history_page(
            &rows,
            42,
            tid.as_str(),
            Some(cursor_str),
            tight_policy,
            true,
            false,
        )
        .unwrap();
        assert!(!page2.items.is_empty());
        assert!(
            page2.items.last().unwrap().item.base.ordinal
                < page1.items.first().unwrap().item.base.ordinal
        );

        // LiveStreamBudget enforces both item and serialized byte caps fail-closed.
        let mut live_budget = LiveStreamBudget::new(3, 1_024);
        let t1 = live_budget.retain_bytes(500).unwrap();
        let _t2 = live_budget.retain_bytes(500).unwrap();
        assert_eq!(
            live_budget.retain_bytes(100),
            Err(TransferBudgetError::LiveStreamBufferFull)
        );
        live_budget.release(t1);
        assert!(live_budget.is_overflowed());
        assert_eq!(
            live_budget.retain_bytes(10),
            Err(TransferBudgetError::LiveStreamBufferFull)
        );
    }

    #[test]
    fn command_output_hub_coalesces_overflows_to_replace_and_truncates_tail() {
        let hub = CommandOutputHub::with_limits(512, 128, 2, 2);
        let t1 = CommandOutputTarget::new("th-1", "cmd-1");
        let mut sub = hub.subscribe(t1.clone());

        hub.append(&t1, "hello ");
        assert_eq!(
            sub.try_next_frame(),
            Some(CommandOutputFrame::Replace {
                text: "hello ".to_owned(),
                truncated: false,
                is_final: false,
            })
        );

        hub.append(&t1, "world\n");
        assert_eq!(
            sub.try_next_frame(),
            Some(CommandOutputFrame::Append {
                chunk: "world\n".to_owned(),
            })
        );

        // Exceed max_append_chars (128) and tail_cap (512) -> promotes to truncated Replace frame.
        let big_chunk = "line-payload-0123456789\n".repeat(40);
        hub.append(&t1, &big_chunk);
        match sub.try_next_frame().unwrap() {
            CommandOutputFrame::Replace {
                text,
                truncated,
                is_final,
            } => {
                assert!(truncated);
                assert!(!is_final);
                assert!(text.len() <= 512);
            }
            other => panic!("expected Replace on overflow, got {other:?}"),
        }

        // Finish delivers final persisted frame and closes subscription.
        hub.finish(&t1, Some("final persisted output\n"));
        assert_eq!(
            sub.try_next_frame(),
            Some(CommandOutputFrame::Replace {
                text: "final persisted output\n".to_owned(),
                truncated: false,
                is_final: true,
            })
        );
        assert_eq!(sub.try_next_frame(), None);
    }

    #[test]
    fn handoff_checkpoint_and_compaction_invariants_hold() {
        let runs = vec![
            DeciderRunState {
                id: RunId::new("r1").unwrap(),
                thread_id: ThreadId::new("th-1").unwrap(),
                ordinal: 1,
                provider_instance_id: ProviderInstanceId::new("claude").unwrap(),
                provider_thread_id: Some(ProviderThreadId::new("pt-1").unwrap()),
                active_attempt_id: None,
                root_node_id: None,
                user_message_id: Some(MessageId::new("m1").unwrap()),
                checkpoint_id: None,
                context_handoff_id: None,
                status: DeciderRunStatus::Completed,
                requested_at: ts("2026-12-27T10:00:00Z"),
                started_at: Some(ts("2026-12-27T10:00:01Z")),
                completed_at: Some(ts("2026-12-27T10:01:00Z")),
                model_selection: test_model_selection(),
            },
            DeciderRunState {
                id: RunId::new("r2").unwrap(),
                thread_id: ThreadId::new("th-1").unwrap(),
                ordinal: 5, // ordinal gap
                provider_instance_id: ProviderInstanceId::new("claude").unwrap(),
                provider_thread_id: Some(ProviderThreadId::new("pt-1").unwrap()),
                active_attempt_id: None,
                root_node_id: None,
                user_message_id: Some(MessageId::new("m2").unwrap()),
                checkpoint_id: None,
                context_handoff_id: None,
                status: DeciderRunStatus::RolledBack,
                requested_at: ts("2026-12-27T10:02:00Z"),
                started_at: Some(ts("2026-12-27T10:02:01Z")),
                completed_at: Some(ts("2026-12-27T10:03:00Z")),
                model_selection: test_model_selection(),
            },
        ];

        // Idle compaction schedules 2m before cache expiration for claudeAgent >= 100k tokens.
        let mut thread = match create_thread_cmd("th-1") {
            OrchestrationCommand::ThreadCreate { .. } => {
                let out = decide(
                    &ThreadDeciderState::default(),
                    &DeciderContext::new(ts("2026-12-27T10:00:00Z"), CommandId::new("c0").unwrap()),
                    &create_thread_cmd("th-1"),
                )
                .unwrap();
                let mut t: canicode_protocol::orchestration::OrchestrationV2AppThread =
                    serde_json::from_value(out.events[0].payload.clone()).unwrap();
                t.provider_instance_id = ProviderInstanceId::new("claude").unwrap();
                t.active_provider_thread_id = Some(ProviderThreadId::new("pt-1").unwrap());
                t
            }
            _ => unreachable!(),
        };
        let now_ms = 1_700_000_000_000i64;
        let expires_ms = now_ms + 300_000;
        let usages = vec![ProviderTurnUsage {
            provider_thread_id: "pt-1".to_owned(),
            used_tokens: MIN_CONTEXT_TOKENS + 500,
            updated_at_ms: now_ms - 10_000,
            prompt_cache_expires_at_ms: Some(expires_ms),
        }];
        // Rolled-back run r2 has ordinal 5; filter to completed run r1 for idle compaction check.
        let completed_runs = vec![runs[0].clone()];
        let win = idle_compaction_window(
            &IdleCompactionInput {
                thread: &thread,
                runs: &completed_runs,
                latest_run_message_text: Some("summarize the repo"),
                active_provider_driver: Some("claudeAgent"),
                active_provider_thread_id: Some("pt-1"),
                active_provider_instance_id: Some("claude"),
                provider_turn_usages: &usages,
                has_pending_runtime_request: false,
                has_pending_merge_back: false,
                has_pending_background_work: false,
            },
            now_ms,
        )
        .expect("compaction window expected");
        assert_eq!(win.start_ms, expires_ms - COMPACTION_LEAD_MS);
        assert_eq!(win.end_ms, expires_ms);

        // Already-compacted thread skips compaction.
        assert!(
            idle_compaction_window(
                &IdleCompactionInput {
                    thread: &thread,
                    runs: &completed_runs,
                    latest_run_message_text: Some("/compact"),
                    active_provider_driver: Some("claudeAgent"),
                    active_provider_thread_id: Some("pt-1"),
                    active_provider_instance_id: Some("claude"),
                    provider_turn_usages: &usages,
                    has_pending_runtime_request: false,
                    has_pending_merge_back: false,
                    has_pending_background_work: false,
                },
                now_ms,
            )
            .is_none()
        );

        // Settled thread skips compaction.
        thread.settled_at = Some(ts("2026-12-27T10:05:00Z"));
        assert!(
            idle_compaction_window(
                &IdleCompactionInput {
                    thread: &thread,
                    runs: &completed_runs,
                    latest_run_message_text: Some("hello"),
                    active_provider_driver: Some("claudeAgent"),
                    active_provider_thread_id: Some("pt-1"),
                    active_provider_instance_id: Some("claude"),
                    provider_turn_usages: &usages,
                    has_pending_runtime_request: false,
                    has_pending_merge_back: false,
                    has_pending_background_work: false,
                },
                now_ms,
            )
            .is_none()
        );

        // Rollback safety blocks dirty workspace unless force=true or restore_files=false.
        assert!(
            validate_rollback_safety(&RollbackSafetyCheck {
                restore_files: true,
                has_unsettled_capture: false,
                has_dirty_workspace: true,
                force: false,
            })
            .is_err()
        );
        assert!(
            validate_rollback_safety(&RollbackSafetyCheck {
                restore_files: false,
                has_unsettled_capture: true,
                has_dirty_workspace: true,
                force: false,
            })
            .is_ok()
        );

        // Ensure unused Duration import warning does not occur.
        let _ = Duration::from_millis(1);
        let _ = Value::Null;
        let _ = CheckpointId::new("cp-1").unwrap();
        let _ = NodeId::new("node-1").unwrap();
    }

    #[tokio::test]
    async fn outbox_serialization_lanes_overrides_and_iso_normalization() {
        let storage = test_storage();
        let outbox = EffectOutbox::new(storage.clone());
        let tid = ThreadId::new("t-serial").unwrap();
        let cid = CommandId::new("cmd-serial").unwrap();
        let now_whole_sec = IsoDateTime::new(
            chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        )
        .unwrap();
        let future_ts = IsoDateTime::new(
            (chrono::Utc::now() + chrono::Duration::seconds(60))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        )
        .unwrap();

        // 1. Whole-second `available_at` (`...SSZ`) normalizes to `...SS.000Z` so it claims
        //    immediately even within the same second as `...SS.nnnZ`.
        storage
            .write_tx({
                let tid = tid.clone();
                let cid = cid.clone();
                let ts = now_whole_sec.clone();
                move |tx| -> Result<(), outbox::OutboxError> {
                    outbox::enqueue_in_tx(
                        tx,
                        &[
                            PendingOrchestrationEffect {
                                id: "eff-capture".to_owned(),
                                command_id: cid.clone(),
                                thread_id: tid.clone(),
                                request: OrchestrationEffectRequest::CheckpointCapture {
                                    run_id: RunId::new("r1").unwrap(),
                                    scope_id: CheckpointScopeId::new("s1").unwrap(),
                                },
                                available_at: ts.clone(),
                            },
                            PendingOrchestrationEffect {
                                id: "eff-title".to_owned(),
                                command_id: cid.clone(),
                                thread_id: tid.clone(),
                                request: OrchestrationEffectRequest::ThreadTitleGenerate {
                                    kind: ThreadTitleGenerateKind::Initial {
                                        message_id: MessageId::new("m1").unwrap(),
                                    },
                                },
                                available_at: ts.clone(),
                            },
                            PendingOrchestrationEffect {
                                id: "eff-rollback-convo".to_owned(),
                                command_id: cid,
                                thread_id: tid,
                                request: OrchestrationEffectRequest::ProviderThreadRollback {
                                    restore_files: Some(false),
                                    provider_thread_id: ProviderThreadId::new("pt-1").unwrap(),
                                    checkpoint_id: CheckpointId::new("cp-1").unwrap(),
                                    scope_id: CheckpointScopeId::new("s1").unwrap(),
                                },
                                available_at: ts.clone(),
                            },
                        ],
                        ts.as_str(),
                    )
                }
            })
            .await
            .unwrap();

        // Claim checkpoint.capture first (running).
        let c1 = outbox.claim_next("w1", false, Some(2)).await.unwrap().unwrap();
        assert_eq!(c1.id, "eff-capture");

        // Both `thread-title.generate` (independent lane) and conversation-only rollback
        // (`restoreFiles: false`) MUST claim while `checkpoint.capture` is running.
        let c2 = outbox.claim_next("w1", false, Some(2)).await.unwrap().unwrap();
        let c3 = outbox.claim_next("w1", false, Some(2)).await.unwrap().unwrap();
        let claimed_ids: std::collections::BTreeSet<String> =
            [c2.id.clone(), c3.id.clone()].into_iter().collect();
        assert!(claimed_ids.contains("eff-title"));
        assert!(claimed_ids.contains("eff-rollback-convo"));
        outbox.succeed(&c1.id, "w1").await.unwrap();
        outbox.succeed(&c2.id, "w1").await.unwrap();
        outbox.succeed(&c3.id, "w1").await.unwrap();

        // 2. Retry backoff on steer blocks a later normal effect, EXCEPT `provider-turn.interrupt`
        //    which is allowed to overtake `provider-turn.steer`.
        let cid2 = CommandId::new("cmd-serial-2").unwrap();
        storage
            .write_tx({
                let tid = tid.clone();
                let cid2 = cid2.clone();
                let future_ts = future_ts.clone();
                let now_ts = now_whole_sec.clone();
                move |tx| -> Result<(), outbox::OutboxError> {
                    outbox::enqueue_in_tx(
                        tx,
                        &[
                            PendingOrchestrationEffect {
                                id: "eff-steer-backoff".to_owned(),
                                command_id: cid2.clone(),
                                thread_id: tid.clone(),
                                request: OrchestrationEffectRequest::ProviderTurnSteer {
                                    provider_session_id: ProviderSessionId::new("ps-1").unwrap(),
                                    provider_thread_id: ProviderThreadId::new("pt-1").unwrap(),
                                    provider_turn_id: ProviderTurnId::new("turn-1").unwrap(),
                                    message_id: MessageId::new("m2").unwrap(),
                                    model_selection: None,
                                    steer_follow_up_after_run_ordinal: Some(1),
                                },
                                available_at: future_ts,
                            },
                            PendingOrchestrationEffect {
                                id: "eff-interrupt".to_owned(),
                                command_id: cid2.clone(),
                                thread_id: tid.clone(),
                                request: OrchestrationEffectRequest::ProviderTurnInterrupt {
                                    provider_session_id: ProviderSessionId::new("ps-1").unwrap(),
                                    provider_thread_id: ProviderThreadId::new("pt-1").unwrap(),
                                    provider_turn_id: ProviderTurnId::new("turn-1").unwrap(),
                                    expected_run_id: Some(RunId::new("r1").unwrap()),
                                    subagent: None,
                                },
                                available_at: now_ts.clone(),
                            },
                            PendingOrchestrationEffect {
                                id: "eff-blocked-start".to_owned(),
                                command_id: cid2,
                                thread_id: tid,
                                request: OrchestrationEffectRequest::ProviderTurnStart {
                                    run_id: RunId::new("r2").unwrap(),
                                },
                                available_at: now_ts.clone(),
                            },
                        ],
                        now_ts.as_str(),
                    )
                }
            })
            .await
            .unwrap();

        // `eff-blocked-start` is blocked behind `eff-steer-backoff`, so `eff-interrupt` claims first!
        let next = outbox.claim_next("w1", false, None).await.unwrap().unwrap();
        assert_eq!(next.id, "eff-interrupt");
        outbox.succeed(&next.id, "w1").await.unwrap();

        // Nothing else is claimable because `eff-blocked-start` stays blocked behind `eff-steer-backoff`.
        assert!(outbox.claim_next("w1", false, None).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn cancellation_between_claim_and_execute_never_launches_effect() {
        let storage = test_storage();
        let rt = OrchestrationRuntime::with_git_checkpoints(storage.clone());
        let tid = "t-cancel-race";

        let ctx_create = DeciderContext::new(
            ts("2026-12-27T12:00:00Z"),
            CommandId::new("cmd-cr-create").unwrap(),
        );
        rt.sink
            .dispatch_command(&ctx_create, &create_thread_cmd(tid), None)
            .await
            .unwrap();
        let ctx_msg = DeciderContext::new(
            ts("2026-12-27T12:00:01Z"),
            CommandId::new("cmd-cr-msg").unwrap(),
        );
        rt.sink
            .dispatch_command(
                &ctx_msg,
                &dispatch_msg_cmd(
                    tid,
                    "run-cr-1",
                    "msg-cr-1",
                    "item-cr-1",
                    "do work",
                    DispatchMode::StartNew,
                ),
                None,
            )
            .await
            .unwrap();

        // Simulate an external interrupt cancelling the row directly in SQLite (WITHOUT calling
        // `signal_cancellations`, modeling the exact race window before token registration).
        let claimed = rt.outbox.claim_next("w-race", false, None).await.unwrap().unwrap();
        assert!(rt.outbox.is_running_owned(&claimed.id, "w-race").await.unwrap());
        let thread_id = ThreadId::new(tid).unwrap();
        storage
            .write_tx({
                let thread_id = thread_id.clone();
                move |tx| -> Result<(), outbox::OutboxError> {
                    let _ = outbox::cancel_unsettled_in_tx(
                        tx,
                        &thread_id,
                        &CancelUnsettledEffects {
                            effect_types: vec!["provider-turn.start"],
                            reason: "Interrupted before launch".to_owned(),
                            run_id: Some(RunId::new("run-cr-1").unwrap()),
                        },
                        "2026-12-27T12:00:02Z",
                    )?;
                    Ok(())
                }
            })
            .await
            .unwrap();

        // Even without `signal_cancellations`, `is_running_owned` immediately observes cancellation.
        assert!(!rt.outbox.is_running_owned(&claimed.id, "w-race").await.unwrap());

        // And an EffectWorker stepping after cancellation sees nothing to execute (0 launches).
        let exec = Arc::new(CountingExecutor::new());
        let worker = EffectWorker::new("w-race", rt.outbox.clone(), exec.clone());
        assert_eq!(worker.drain_available().await.unwrap(), 0);
        assert_eq!(exec.provider_launches.load(Ordering::SeqCst), 0);
    }
}
