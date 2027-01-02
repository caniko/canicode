#![forbid(unsafe_code)]

//! Pure Orchestration v2 decider — strictly ZERO I/O, zero async, zero ambient clocks/RNG.
//!
//! Every transition takes an immutable snapshot (`ThreadDeciderState`), an explicit
//! `DeciderContext` (caller-supplied timestamp + deterministic ID allocator seed/prefix),
//! and an `OrchestrationCommand`, returning deterministic domain events and outbox effects.

use std::collections::{BTreeMap, BTreeSet};

use canicode_protocol::composer_draft::ChatAttachment;
use canicode_protocol::orchestration::{
    OrchestrationV2Actor, OrchestrationV2AppThread, OrchestrationV2AppThreadLineage,
    OrchestrationV2CreationSource, OrchestrationV2DomainEvent, OrchestrationV2ForkedFrom,
    OrchestrationV2RunStatus, OrchestrationV2TurnItem, OrchestrationV2TurnItemBase,
    OrchestrationV2TurnItemStatus, OrchestrationV2UserMessageInputIntent, ThreadRelationshipToParent,
    ThreadSettledOverride,
};
use canicode_protocol::primitives::{
    CheckpointId, CheckpointScopeId, CommandId, ContextHandoffId, ContextTransferId, EventId,
    ExtraFields, GitRefName, IsoDateTime, MessageId, ModelSelection, NodeId, OptionalNullable,
    ProjectId, ProviderApprovalDecision, ProviderDriverKind, ProviderInstanceId,
    ProviderInteractionMode, ProviderSessionId, ProviderThreadId, ProviderTurnId, RunAttemptId,
    RunId, RuntimeMode, RuntimeRequestId, ThreadId, TrimmedNonEmptyString, TurnItemId,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;

use crate::orchestration::outbox::{
    CancelUnsettledEffects, OrchestrationEffectRequest, PendingOrchestrationEffect,
    THREAD_TEARDOWN_EFFECT_TYPES, ThreadTitleGenerateKind,
};

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum DeciderError {
    #[error("thread already exists: {0}")]
    ThreadAlreadyExists(String),
    #[error("thread not found: {0}")]
    ThreadNotFound(String),
    #[error("thread is deleted: {0}")]
    ThreadDeleted(String),
    #[error("run not found: {0}")]
    RunNotFound(String),
    #[error("checkpoint not found: {0}")]
    CheckpointNotFound(String),
    #[error("runtime request not found or already resolved: {0}")]
    RuntimeRequestNotFound(String),
    #[error("invalid transition: {0}")]
    InvalidTransition(String),
    #[error("invalid argument: {0}")]
    InvalidArgument(String),
}

/// Caller-supplied deterministic context so the decider performs zero ambient I/O.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeciderContext {
    pub now: IsoDateTime,
    pub command_id: CommandId,
    pub id_prefix: String,
}

impl DeciderContext {
    pub fn new(now: IsoDateTime, command_id: CommandId) -> Self {
        let id_prefix = format!("evt:{}", command_id.as_str());
        Self {
            now,
            command_id,
            id_prefix,
        }
    }

    fn event_id(&self, index: usize) -> Result<EventId, DeciderError> {
        EventId::new(format!("{}:{index}", self.id_prefix))
            .map_err(|e| DeciderError::InvalidArgument(e.to_string()))
    }

    fn effect_id(&self, suffix: &str) -> String {
        format!("effect:{}:{suffix}", self.command_id.as_str())
    }
}

/// Persisted Orchestration v2 run lifecycle status (matching Node's SQLite status vocabulary,
/// including `rolled_back` for checkpoint rollback & fork membership queries).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeciderRunStatus {
    Queued,
    Preparing,
    Starting,
    Running,
    Waiting,
    Interrupting,
    Completed,
    Interrupted,
    Failed,
    Cancelled,
    RolledBack,
}

impl From<OrchestrationV2RunStatus> for DeciderRunStatus {
    fn from(s: OrchestrationV2RunStatus) -> Self {
        match s {
            OrchestrationV2RunStatus::Queued => Self::Queued,
            OrchestrationV2RunStatus::Preparing => Self::Preparing,
            OrchestrationV2RunStatus::Starting => Self::Starting,
            OrchestrationV2RunStatus::Running => Self::Running,
            OrchestrationV2RunStatus::Waiting => Self::Waiting,
            OrchestrationV2RunStatus::Interrupting => Self::Interrupting,
            OrchestrationV2RunStatus::Completed => Self::Completed,
            OrchestrationV2RunStatus::Interrupted => Self::Interrupted,
            OrchestrationV2RunStatus::Failed => Self::Failed,
            OrchestrationV2RunStatus::Cancelled => Self::Cancelled,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeciderRunState {
    pub id: RunId,
    pub thread_id: ThreadId,
    pub ordinal: u64,
    pub provider_instance_id: ProviderInstanceId,
    pub provider_thread_id: Option<ProviderThreadId>,
    pub active_attempt_id: Option<RunAttemptId>,
    pub root_node_id: Option<NodeId>,
    pub user_message_id: Option<MessageId>,
    pub checkpoint_id: Option<CheckpointId>,
    pub context_handoff_id: Option<ContextHandoffId>,
    pub status: DeciderRunStatus,
    pub requested_at: IsoDateTime,
    pub started_at: Option<IsoDateTime>,
    pub completed_at: Option<IsoDateTime>,
    pub model_selection: ModelSelection,
}

impl DeciderRunState {
    fn transition(&self, status: DeciderRunStatus, completed_at: Option<&IsoDateTime>) -> Value {
        let mut payload = json!(self);
        payload["status"] = json!(status);
        payload["completedAt"] = json!(completed_at);
        payload
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeciderRuntimeRequestState {
    pub id: RuntimeRequestId,
    pub thread_id: ThreadId,
    pub node_id: NodeId,
    pub provider_session_id: ProviderSessionId,
    pub provider_turn_id: Option<ProviderTurnId>,
    pub kind: String,
    pub status: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeciderCheckpointState {
    pub id: CheckpointId,
    pub scope_id: CheckpointScopeId,
    pub run_id: Option<RunId>,
    pub node_id: NodeId,
    pub ordinal_within_scope: u64,
    pub app_run_ordinal: Option<u64>,
    pub status: String,
}

/// Pure in-memory aggregate view of one thread for deterministic command decisions.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ThreadDeciderState {
    pub thread: Option<OrchestrationV2AppThread>,
    pub runs: Vec<DeciderRunState>,
    pub messages: BTreeMap<String, String>,
    pub runtime_requests: Vec<DeciderRuntimeRequestState>,
    pub checkpoints: Vec<DeciderCheckpointState>,
    pub active_provider_session_id: Option<ProviderSessionId>,
    pub active_provider_turn_id: Option<ProviderTurnId>,
    pub next_turn_item_ordinal: u64,
    pub supports_active_steering: bool,
    pub supports_interrupt_restart: bool,
    pub pending_background_work: bool,
    pub has_pending_merge_back: bool,
    pub fork_source_runs: Vec<DeciderRunState>,
}

impl ThreadDeciderState {
    /// Run ordinals can intentionally skip values (ordinal gaps) when a queued run is promoted
    /// ahead of/after newer runs or when rolled-back runs leave gaps. Always allocate `max + 1`.
    pub fn next_run_ordinal(&self) -> u64 {
        self.runs
            .iter()
            .map(|r| r.ordinal)
            .max()
            .unwrap_or(0)
            .saturating_add(1)
    }

    pub fn active_run(&self) -> Option<&DeciderRunState> {
        self.runs.iter().rev().find(|run| is_active_run_status(run.status))
    }

    pub fn latest_executed_run(&self) -> Option<&DeciderRunState> {
        self.runs
            .iter()
            .filter(|run| run.status != DeciderRunStatus::Cancelled || run.started_at.is_some())
            .max_by_key(|run| run.ordinal)
    }
}

pub fn is_active_run_status(status: DeciderRunStatus) -> bool {
    matches!(
        status,
        DeciderRunStatus::Preparing
            | DeciderRunStatus::Starting
            | DeciderRunStatus::Running
            | DeciderRunStatus::Waiting
    )
}

pub fn is_native_maintenance_command(text: &str, attachments: &[ChatAttachment]) -> bool {
    if !attachments.is_empty() {
        return false;
    }
    matches!(text.trim().to_ascii_lowercase().as_str(), "/compact" | "/logout")
}

pub fn is_slash_command(text: &str, attachments: &[ChatAttachment]) -> bool {
    attachments.is_empty() && text.trim_start().starts_with('/')
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DispatchMode {
    StartNew,
    QueueAfterActive,
    SteerActive,
    InterruptRestart,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum OrchestrationCommand {
    ThreadCreate {
        thread_id: ThreadId,
        project_id: ProjectId,
        title: TrimmedNonEmptyString,
        provider_instance_id: ProviderInstanceId,
        model_selection: ModelSelection,
        runtime_mode: RuntimeMode,
        interaction_mode: ProviderInteractionMode,
        branch: Option<GitRefName>,
        worktree_path: Option<TrimmedNonEmptyString>,
        created_by: OrchestrationV2Actor,
        creation_source: OrchestrationV2CreationSource,
        lineage: OrchestrationV2AppThreadLineage,
        forked_from: Option<OrchestrationV2ForkedFrom>,
    },
    ThreadFork {
        new_thread_id: ThreadId,
        source_thread_id: ThreadId,
        source_run_id: RunId,
        project_id: ProjectId,
        title: TrimmedNonEmptyString,
        provider_instance_id: ProviderInstanceId,
        model_selection: ModelSelection,
        runtime_mode: RuntimeMode,
        interaction_mode: ProviderInteractionMode,
        branch: Option<GitRefName>,
        worktree_path: Option<TrimmedNonEmptyString>,
        side_chat: bool,
    },
    ThreadArchive {
        thread_id: ThreadId,
    },
    ThreadUnarchive {
        thread_id: ThreadId,
    },
    ThreadSettle {
        thread_id: ThreadId,
        settled_override: ThreadSettledOverride,
    },
    ThreadUnsettle {
        thread_id: ThreadId,
    },
    ThreadSnooze {
        thread_id: ThreadId,
        snoozed_until: IsoDateTime,
    },
    ThreadUnsnooze {
        thread_id: ThreadId,
    },
    ThreadDelete {
        thread_id: ThreadId,
        attachment_ids: Vec<String>,
    },
    ThreadUpdateModelSelection {
        thread_id: ThreadId,
        model_selection: ModelSelection,
    },
    ThreadUpdateRuntimeMode {
        thread_id: ThreadId,
        runtime_mode: RuntimeMode,
    },
    ThreadUpdateInteractionMode {
        thread_id: ThreadId,
        interaction_mode: ProviderInteractionMode,
    },
    ThreadSwitchProvider {
        thread_id: ThreadId,
        target_provider_instance_id: ProviderInstanceId,
        target_model_selection: ModelSelection,
        to_provider_thread_id: ProviderThreadId,
        handoff_id: ContextHandoffId,
        transfer_id: ContextTransferId,
        target_run_id: RunId,
        handoff_summary: String,
        covered_from_ordinal: u64,
        covered_to_ordinal: u64,
    },
    MessageDispatch {
        thread_id: ThreadId,
        run_id: RunId,
        message_id: MessageId,
        turn_item_id: TurnItemId,
        text: String,
        attachments: Vec<ChatAttachment>,
        requested_mode: DispatchMode,
        generate_initial_title: bool,
        created_by: OrchestrationV2Actor,
        creation_source: OrchestrationV2CreationSource,
    },
    RunPromoteQueued {
        thread_id: ThreadId,
        run_id: RunId,
    },
    RunInterrupt {
        thread_id: ThreadId,
        run_id: Option<RunId>,
        reason: Option<String>,
    },
    RunCancel {
        thread_id: ThreadId,
        run_id: RunId,
    },
    RunComplete {
        thread_id: ThreadId,
        run_id: RunId,
        checkpoint_scope_id: Option<CheckpointScopeId>,
    },
    RunFail {
        thread_id: ThreadId,
        run_id: RunId,
        error: String,
    },
    RuntimeRequestRespond {
        thread_id: ThreadId,
        request_id: RuntimeRequestId,
        decision: Option<ProviderApprovalDecision>,
        feedback: Option<String>,
        answers: Option<BTreeMap<String, Value>>,
    },
    CheckpointRollback {
        thread_id: ThreadId,
        checkpoint_id: CheckpointId,
        provider_thread_id: ProviderThreadId,
        restore_files: bool,
    },
    CompactionRequest {
        thread_id: ThreadId,
        run_id: RunId,
        message_id: MessageId,
        turn_item_id: TurnItemId,
    },
    MergeBackCreate {
        source_thread_id: ThreadId,
        target_thread_id: ThreadId,
        source_run_id: RunId,
        transfer_id: ContextTransferId,
        summary: String,
    },
}

impl OrchestrationCommand {
    pub fn command_type(&self) -> &'static str {
        match self {
            Self::ThreadCreate { .. } => "thread.create",
            Self::ThreadFork { .. } => "thread.fork",
            Self::ThreadArchive { .. } => "thread.archive",
            Self::ThreadUnarchive { .. } => "thread.unarchive",
            Self::ThreadSettle { .. } => "thread.settle",
            Self::ThreadUnsettle { .. } => "thread.unsettle",
            Self::ThreadSnooze { .. } => "thread.snooze",
            Self::ThreadUnsnooze { .. } => "thread.unsnooze",
            Self::ThreadDelete { .. } => "thread.delete",
            Self::ThreadUpdateModelSelection { .. } => "thread.model-selection.update",
            Self::ThreadUpdateRuntimeMode { .. } => "thread.runtime-mode.update",
            Self::ThreadUpdateInteractionMode { .. } => "thread.interaction-mode.update",
            Self::ThreadSwitchProvider { .. } => "thread.provider.switch",
            Self::MessageDispatch { .. } => "message.dispatch",
            Self::RunPromoteQueued { .. } => "run.promote-queued",
            Self::RunInterrupt { .. } => "run.interrupt",
            Self::RunCancel { .. } => "run.cancel",
            Self::RunComplete { .. } => "run.complete",
            Self::RunFail { .. } => "run.fail",
            Self::RuntimeRequestRespond { .. } => "runtime-request.respond",
            Self::CheckpointRollback { .. } => "checkpoint.rollback",
            Self::CompactionRequest { .. } => "thread.compaction.request",
            Self::MergeBackCreate { .. } => "thread.merge_back",
        }
    }

    pub fn thread_id(&self) -> &ThreadId {
        match self {
            Self::ThreadCreate { thread_id, .. }
            | Self::ThreadArchive { thread_id }
            | Self::ThreadUnarchive { thread_id }
            | Self::ThreadSettle { thread_id, .. }
            | Self::ThreadUnsettle { thread_id }
            | Self::ThreadSnooze { thread_id, .. }
            | Self::ThreadUnsnooze { thread_id }
            | Self::ThreadDelete { thread_id, .. }
            | Self::ThreadUpdateModelSelection { thread_id, .. }
            | Self::ThreadUpdateRuntimeMode { thread_id, .. }
            | Self::ThreadUpdateInteractionMode { thread_id, .. }
            | Self::ThreadSwitchProvider { thread_id, .. }
            | Self::MessageDispatch { thread_id, .. }
            | Self::RunPromoteQueued { thread_id, .. }
            | Self::RunInterrupt { thread_id, .. }
            | Self::RunCancel { thread_id, .. }
            | Self::RunComplete { thread_id, .. }
            | Self::RunFail { thread_id, .. }
            | Self::RuntimeRequestRespond { thread_id, .. }
            | Self::CheckpointRollback { thread_id, .. }
            | Self::CompactionRequest { thread_id, .. } => thread_id,
            Self::ThreadFork { new_thread_id, .. } => new_thread_id,
            Self::MergeBackCreate { target_thread_id, .. } => target_thread_id,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct DeciderOutput {
    pub events: Vec<OrchestrationV2DomainEvent>,
    pub effects: Vec<PendingOrchestrationEffect>,
    pub cancel_unsettled: Option<CancelUnsettledEffects>,
    pub fork_run_ids: Option<Vec<String>>,
}

impl DeciderOutput {
    fn new() -> Self {
        Self {
            events: Vec::new(),
            effects: Vec::new(),
            cancel_unsettled: None,
            fork_run_ids: None,
        }
    }

    fn start_turn(&mut self, ctx: &DeciderContext, thread_id: &ThreadId, run_id: &RunId) {
        self.effects.push(PendingOrchestrationEffect {
            id: ctx.effect_id("provider-turn.start"),
            command_id: ctx.command_id.clone(),
            thread_id: thread_id.clone(),
            request: OrchestrationEffectRequest::ProviderTurnStart {
                run_id: run_id.clone(),
            },
            available_at: ctx.now.clone(),
        });
    }

    fn promote_queued(
        &mut self,
        state: &ThreadDeciderState,
        ctx: &DeciderContext,
        queued: &DeciderRunState,
    ) -> Result<(), DeciderError> {
        let mut payload = queued.transition(DeciderRunStatus::Starting, None);
        // Runs that started ahead of this one must stay earlier in checkpoint order.
        if state
            .runs
            .iter()
            .any(|r| r.ordinal > queued.ordinal && r.status != DeciderRunStatus::Queued)
        {
            payload["ordinal"] = json!(state.next_run_ordinal());
        }
        payload["startedAt"] = json!(ctx.now);
        self.events.push(make_event(
            ctx,
            self.events.len(),
            "run.updated",
            &queued.thread_id,
            Some(queued.id.clone()),
            queued.root_node_id.clone(),
            None,
            Some(queued.provider_instance_id.clone()),
            payload,
        )?);
        self.start_turn(ctx, &queued.thread_id, &queued.id);
        Ok(())
    }

    fn promote_after_settlement(
        &mut self,
        state: &ThreadDeciderState,
        ctx: &DeciderContext,
        settled: &DeciderRunState,
    ) -> Result<(), DeciderError> {
        if !is_active_run_status(settled.status)
            || state
                .thread
                .as_ref()
                .is_some_and(|t| t.archived_at.is_some())
            || state
                .runs
                .iter()
                .any(|r| r.id != settled.id && is_active_run_status(r.status))
        {
            return Ok(());
        }
        if let Some(next) = state
            .runs
            .iter()
            .filter(|r| r.status == DeciderRunStatus::Queued)
            .min_by_key(|r| r.ordinal)
        {
            self.promote_queued(state, ctx, next)?;
        }
        Ok(())
    }
}

fn require_live_thread(state: &ThreadDeciderState, id: &ThreadId) -> Result<OrchestrationV2AppThread, DeciderError> {
    let Some(thread) = state.thread.as_ref() else {
        return Err(DeciderError::ThreadNotFound(id.as_str().to_owned()));
    };
    if thread.deleted_at.is_some() {
        return Err(DeciderError::ThreadDeleted(id.as_str().to_owned()));
    }
    Ok(thread.clone())
}

fn make_event(
    ctx: &DeciderContext,
    index: usize,
    event_type: &str,
    thread_id: &ThreadId,
    run_id: Option<RunId>,
    node_id: Option<NodeId>,
    driver: Option<ProviderDriverKind>,
    provider_instance_id: Option<ProviderInstanceId>,
    payload: Value,
) -> Result<OrchestrationV2DomainEvent, DeciderError> {
    Ok(OrchestrationV2DomainEvent {
        id: ctx.event_id(index)?,
        event_type: event_type.to_owned(),
        thread_id: thread_id.clone(),
        run_id,
        node_id,
        driver,
        provider_instance_id,
        raw_event_id: None,
        occurred_at: ctx.now.clone(),
        payload,
    })
}

/// Computes inherited fork run IDs up to `source_run_id` while excluding `rolled_back` runs
/// and preserving non-contiguous ordinal gaps deterministically.
pub fn compute_fork_run_ids(
    source_runs: &[DeciderRunState],
    source_run_id: &RunId,
) -> Result<Vec<String>, DeciderError> {
    let Some(target) = source_runs.iter().find(|r| &r.id == source_run_id) else {
        return Err(DeciderError::RunNotFound(source_run_id.as_str().to_owned()));
    };
    if target.status == DeciderRunStatus::RolledBack {
        return Err(DeciderError::InvalidTransition(
            "cannot fork from a rolled_back run".to_owned(),
        ));
    }
    let mut inherited: Vec<&DeciderRunState> = source_runs
        .iter()
        .filter(|r| r.ordinal <= target.ordinal && r.status != DeciderRunStatus::RolledBack)
        .collect();
    inherited.sort_by_key(|r| r.ordinal);
    let mut seen = BTreeSet::new();
    let mut ids = Vec::with_capacity(inherited.len());
    for run in inherited {
        if seen.insert(run.id.as_str().to_owned()) {
            ids.push(run.id.as_str().to_owned());
        }
    }
    Ok(ids)
}

/// Pure Orchestration v2 command decider. Performs ZERO I/O.
pub fn decide(
    state: &ThreadDeciderState,
    ctx: &DeciderContext,
    command: &OrchestrationCommand,
) -> Result<DeciderOutput, DeciderError> {
    let mut out = DeciderOutput::new();
    match command {
        OrchestrationCommand::ThreadCreate {
            thread_id,
            project_id,
            title,
            provider_instance_id,
            model_selection,
            runtime_mode,
            interaction_mode,
            branch,
            worktree_path,
            created_by,
            creation_source,
            lineage,
            forked_from,
        } => {
            if state.thread.is_some() {
                return Err(DeciderError::ThreadAlreadyExists(
                    thread_id.as_str().to_owned(),
                ));
            }
            let thread = OrchestrationV2AppThread {
                created_by: *created_by,
                creation_source: *creation_source,
                id: thread_id.clone(),
                project_id: project_id.clone(),
                title: title.clone(),
                thread_kind: None,
                provider_instance_id: provider_instance_id.clone(),
                model_selection: model_selection.clone(),
                runtime_mode: *runtime_mode,
                interaction_mode: *interaction_mode,
                branch: branch.clone(),
                worktree_path: worktree_path.clone(),
                active_provider_thread_id: None,
                history_origin: None,
                link_origin: None,
                paperclip_policy: None,
                delegated_from: None,
                workflow_run: None,
                lineage: lineage.clone(),
                forked_from: forked_from.clone(),
                created_at: ctx.now.clone(),
                updated_at: ctx.now.clone(),
                archived_at: None,
                settled_override: None,
                settled_at: None,
                unsettled_at: OptionalNullable::Absent,
                snoozed_until: OptionalNullable::Absent,
                pinned_at: OptionalNullable::Absent,
                last_visited_at: None,
                deleted_at: None,
                extra: ExtraFields::default(),
            };
            let payload = serde_json::to_value(&thread)
                .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?;
            out.events.push(make_event(
                ctx,
                0,
                "thread.created",
                thread_id,
                None,
                None,
                None,
                Some(provider_instance_id.clone()),
                payload,
            )?);
            Ok(out)
        }

        OrchestrationCommand::ThreadFork {
            new_thread_id,
            source_thread_id,
            source_run_id,
            project_id,
            title,
            provider_instance_id,
            model_selection,
            runtime_mode,
            interaction_mode,
            branch,
            worktree_path,
            side_chat,
        } => {
            if state.thread.is_some() {
                return Err(DeciderError::ThreadAlreadyExists(
                    new_thread_id.as_str().to_owned(),
                ));
            }
            let inherited_run_ids = compute_fork_run_ids(&state.fork_source_runs, source_run_id)?;
            let thread = OrchestrationV2AppThread {
                created_by: OrchestrationV2Actor::User,
                creation_source: OrchestrationV2CreationSource::Web,
                id: new_thread_id.clone(),
                project_id: project_id.clone(),
                title: title.clone(),
                thread_kind: None,
                provider_instance_id: provider_instance_id.clone(),
                model_selection: model_selection.clone(),
                runtime_mode: *runtime_mode,
                interaction_mode: *interaction_mode,
                branch: branch.clone(),
                worktree_path: worktree_path.clone(),
                active_provider_thread_id: None,
                history_origin: None,
                link_origin: None,
                paperclip_policy: None,
                delegated_from: None,
                workflow_run: None,
                lineage: OrchestrationV2AppThreadLineage {
                    root_thread_id: source_thread_id.clone(),
                    parent_thread_id: Some(source_thread_id.clone()),
                    relationship_to_parent: Some(ThreadRelationshipToParent::Fork),
                    side_chat: if *side_chat { Some(true) } else { None },
                    workflow_step: None,
                },
                forked_from: Some(OrchestrationV2ForkedFrom::Run {
                    thread_id: source_thread_id.clone(),
                    run_id: source_run_id.clone(),
                }),
                created_at: ctx.now.clone(),
                updated_at: ctx.now.clone(),
                archived_at: None,
                settled_override: None,
                settled_at: None,
                unsettled_at: OptionalNullable::Absent,
                snoozed_until: OptionalNullable::Absent,
                pinned_at: OptionalNullable::Absent,
                last_visited_at: None,
                deleted_at: None,
                extra: ExtraFields::default(),
            };
            let payload = serde_json::to_value(&thread)
                .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?;
            out.events.push(make_event(
                ctx,
                0,
                "thread.created",
                new_thread_id,
                None,
                None,
                None,
                Some(provider_instance_id.clone()),
                payload,
            )?);
            out.fork_run_ids = Some(inherited_run_ids);
            Ok(out)
        }

        OrchestrationCommand::ThreadArchive { thread_id } => {
            let mut thread = require_live_thread(state, thread_id)?;
            thread.archived_at = Some(ctx.now.clone());
            thread.updated_at = ctx.now.clone();
            let payload = serde_json::to_value(&thread)
                .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?;
            out.events.push(make_event(
                ctx,
                0,
                "thread.archived",
                thread_id,
                None,
                None,
                None,
                Some(thread.provider_instance_id),
                payload,
            )?);
            Ok(out)
        }

        OrchestrationCommand::ThreadUnarchive { thread_id } => {
            let mut thread = require_live_thread(state, thread_id)?;
            thread.archived_at = None;
            thread.updated_at = ctx.now.clone();
            let payload = serde_json::to_value(&thread)
                .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?;
            out.events.push(make_event(
                ctx,
                0,
                "thread.unarchived",
                thread_id,
                None,
                None,
                None,
                Some(thread.provider_instance_id),
                payload,
            )?);
            Ok(out)
        }

        OrchestrationCommand::ThreadSettle {
            thread_id,
            settled_override,
        } => {
            let mut thread = require_live_thread(state, thread_id)?;
            thread.settled_override = Some(*settled_override);
            thread.settled_at = Some(ctx.now.clone());
            thread.updated_at = ctx.now.clone();
            let payload = serde_json::to_value(&thread)
                .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?;
            out.events.push(make_event(
                ctx,
                0,
                "thread.settled",
                thread_id,
                None,
                None,
                None,
                Some(thread.provider_instance_id),
                payload,
            )?);
            Ok(out)
        }

        OrchestrationCommand::ThreadUnsettle { thread_id } => {
            let mut thread = require_live_thread(state, thread_id)?;
            thread.settled_override = Some(ThreadSettledOverride::Active);
            thread.settled_at = None;
            thread.unsettled_at = OptionalNullable::Value(ctx.now.clone());
            thread.updated_at = ctx.now.clone();
            let payload = serde_json::to_value(&thread)
                .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?;
            out.events.push(make_event(
                ctx,
                0,
                "thread.unsettled",
                thread_id,
                None,
                None,
                None,
                Some(thread.provider_instance_id),
                payload,
            )?);
            Ok(out)
        }

        OrchestrationCommand::ThreadSnooze {
            thread_id,
            snoozed_until,
        } => {
            let mut thread = require_live_thread(state, thread_id)?;
            thread.snoozed_until = OptionalNullable::Value(snoozed_until.clone());
            thread.updated_at = ctx.now.clone();
            let payload = serde_json::to_value(&thread)
                .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?;
            out.events.push(make_event(
                ctx,
                0,
                "thread.snoozed",
                thread_id,
                None,
                None,
                None,
                Some(thread.provider_instance_id),
                payload,
            )?);
            Ok(out)
        }

        OrchestrationCommand::ThreadUnsnooze { thread_id } => {
            let mut thread = require_live_thread(state, thread_id)?;
            thread.snoozed_until = OptionalNullable::Null;
            thread.updated_at = ctx.now.clone();
            let payload = serde_json::to_value(&thread)
                .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?;
            out.events.push(make_event(
                ctx,
                0,
                "thread.unsnoozed",
                thread_id,
                None,
                None,
                None,
                Some(thread.provider_instance_id),
                payload,
            )?);
            Ok(out)
        }

        OrchestrationCommand::ThreadDelete {
            thread_id,
            attachment_ids,
        } => {
            let mut thread = require_live_thread(state, thread_id)?;
            thread.deleted_at = Some(ctx.now.clone());
            thread.updated_at = ctx.now.clone();
            let payload = serde_json::to_value(&thread)
                .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?;
            out.events.push(make_event(
                ctx,
                0,
                "thread.deleted",
                thread_id,
                None,
                None,
                None,
                Some(thread.provider_instance_id),
                payload,
            )?);

            if let Some(session_id) = state.active_provider_session_id.clone() {
                out.effects.push(PendingOrchestrationEffect {
                    id: ctx.effect_id("provider-session.detach"),
                    command_id: ctx.command_id.clone(),
                    thread_id: thread_id.clone(),
                    request: OrchestrationEffectRequest::ProviderSessionDetach {
                        provider_session_id: session_id,
                        detail: Some("Thread deleted.".to_owned()),
                        revoke_mcp_credential: Some(true),
                        handoff_provider_thread: None,
                        handoff_run_id: None,
                    },
                    available_at: ctx.now.clone(),
                });
            }
            for effect_kind in THREAD_TEARDOWN_EFFECT_TYPES {
                match effect_kind {
                    "scheduled-tasks.cleanup" => out.effects.push(PendingOrchestrationEffect {
                        id: ctx.effect_id("scheduled-tasks.cleanup"),
                        command_id: ctx.command_id.clone(),
                        thread_id: thread_id.clone(),
                        request: OrchestrationEffectRequest::ScheduledTasksCleanup,
                        available_at: ctx.now.clone(),
                    }),
                    "terminal.cleanup" => out.effects.push(PendingOrchestrationEffect {
                        id: ctx.effect_id("terminal.cleanup"),
                        command_id: ctx.command_id.clone(),
                        thread_id: thread_id.clone(),
                        request: OrchestrationEffectRequest::TerminalCleanup,
                        available_at: ctx.now.clone(),
                    }),
                    "preview.cleanup" => out.effects.push(PendingOrchestrationEffect {
                        id: ctx.effect_id("preview.cleanup"),
                        command_id: ctx.command_id.clone(),
                        thread_id: thread_id.clone(),
                        request: OrchestrationEffectRequest::PreviewCleanup,
                        available_at: ctx.now.clone(),
                    }),
                    "attachment.cleanup" if !attachment_ids.is_empty() => {
                        out.effects.push(PendingOrchestrationEffect {
                            id: ctx.effect_id("attachment.cleanup"),
                            command_id: ctx.command_id.clone(),
                            thread_id: thread_id.clone(),
                            request: OrchestrationEffectRequest::AttachmentCleanup {
                                attachment_ids: attachment_ids.clone(),
                                skip_referenced: Some(true),
                            },
                            available_at: ctx.now.clone(),
                        });
                    }
                    "thread-content.purge" => out.effects.push(PendingOrchestrationEffect {
                        id: ctx.effect_id("thread-content.purge"),
                        command_id: ctx.command_id.clone(),
                        thread_id: thread_id.clone(),
                        request: OrchestrationEffectRequest::ThreadContentPurge,
                        available_at: ctx.now.clone(),
                    }),
                    _ => {}
                }
            }
            out.cancel_unsettled = Some(CancelUnsettledEffects {
                effect_types: vec![
                    "provider-runtime.continue",
                    "provider-session.apply-model-selection",
                    "provider-session.apply-thread-title",
                    "provider-turn.start",
                    "provider-turn.interrupt",
                    "provider-turn.steer",
                    "provider-turn.restart",
                    "runtime-request.respond",
                    "provider-thread.rollback",
                    "checkpoint.capture",
                    "thread-title.generate",
                ],
                reason: "Thread deleted.".to_owned(),
                run_id: None,
            });
            Ok(out)
        }

        OrchestrationCommand::ThreadUpdateModelSelection {
            thread_id,
            model_selection,
        } => {
            let mut thread = require_live_thread(state, thread_id)?;
            thread.model_selection = model_selection.clone();
            thread.updated_at = ctx.now.clone();
            let payload = serde_json::to_value(&thread)
                .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?;
            out.events.push(make_event(
                ctx,
                0,
                "thread.model-selection-updated",
                thread_id,
                None,
                None,
                None,
                Some(thread.provider_instance_id.clone()),
                payload,
            )?);
            if let (Some(session_id), Some(provider_thread_id)) = (
                state.active_provider_session_id.clone(),
                thread.active_provider_thread_id.clone(),
            ) {
                out.effects.push(PendingOrchestrationEffect {
                    id: ctx.effect_id("provider-session.apply-model-selection"),
                    command_id: ctx.command_id.clone(),
                    thread_id: thread_id.clone(),
                    request: OrchestrationEffectRequest::ProviderSessionApplyModelSelection {
                        provider_session_id: session_id,
                        provider_thread_id,
                        model_selection: model_selection.clone(),
                    },
                    available_at: ctx.now.clone(),
                });
            }
            Ok(out)
        }

        OrchestrationCommand::ThreadUpdateRuntimeMode {
            thread_id,
            runtime_mode,
        } => {
            let mut thread = require_live_thread(state, thread_id)?;
            thread.runtime_mode = *runtime_mode;
            thread.updated_at = ctx.now.clone();
            let payload = serde_json::to_value(&thread)
                .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?;
            out.events.push(make_event(
                ctx,
                0,
                "thread.runtime-mode-updated",
                thread_id,
                None,
                None,
                None,
                Some(thread.provider_instance_id),
                payload,
            )?);
            Ok(out)
        }

        OrchestrationCommand::ThreadUpdateInteractionMode {
            thread_id,
            interaction_mode,
        } => {
            let mut thread = require_live_thread(state, thread_id)?;
            thread.interaction_mode = *interaction_mode;
            thread.updated_at = ctx.now.clone();
            let payload = serde_json::to_value(&thread)
                .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?;
            out.events.push(make_event(
                ctx,
                0,
                "thread.interaction-mode-updated",
                thread_id,
                None,
                None,
                None,
                Some(thread.provider_instance_id),
                payload,
            )?);
            Ok(out)
        }

        OrchestrationCommand::ThreadSwitchProvider {
            thread_id,
            target_provider_instance_id,
            target_model_selection,
            to_provider_thread_id,
            handoff_id,
            transfer_id,
            target_run_id,
            handoff_summary,
            covered_from_ordinal,
            covered_to_ordinal,
        } => {
            let mut thread = require_live_thread(state, thread_id)?;
            let from_provider_instance_id = thread.provider_instance_id.clone();
            thread.provider_instance_id = target_provider_instance_id.clone();
            thread.model_selection = target_model_selection.clone();
            thread.active_provider_thread_id = Some(to_provider_thread_id.clone());
            thread.updated_at = ctx.now.clone();
            let thread_payload = serde_json::to_value(&thread)
                .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?;
            out.events.push(make_event(
                ctx,
                0,
                "thread.provider-switched",
                thread_id,
                Some(target_run_id.clone()),
                None,
                None,
                Some(target_provider_instance_id.clone()),
                thread_payload,
            )?);
            out.events.push(make_event(
                ctx,
                1,
                "context-transfer.created",
                thread_id,
                Some(target_run_id.clone()),
                None,
                None,
                Some(target_provider_instance_id.clone()),
                json!({
                    "id": transfer_id,
                    "sourceThreadId": thread_id,
                    "targetThreadId": thread_id,
                    "targetRunId": target_run_id,
                    "type": "provider_handoff",
                    "status": "ready",
                    "sourceProviderInstanceId": from_provider_instance_id,
                    "targetProviderInstanceId": target_provider_instance_id,
                    "updatedAt": ctx.now,
                }),
            )?);
            out.events.push(make_event(
                ctx,
                2,
                "context-handoff.updated",
                thread_id,
                Some(target_run_id.clone()),
                None,
                None,
                Some(target_provider_instance_id.clone()),
                json!({
                    "id": handoff_id,
                    "threadId": thread_id,
                    "targetRunId": target_run_id,
                    "transferId": transfer_id,
                    "toProviderThreadId": to_provider_thread_id,
                    "strategy": "delta_since_target_last_seen",
                    "status": "ready",
                    "summary": handoff_summary,
                    "coveredRunOrdinals": {
                        "from": covered_from_ordinal,
                        "to": covered_to_ordinal,
                    },
                    "updatedAt": ctx.now,
                }),
            )?);
            if let Some(session_id) = state.active_provider_session_id.clone() {
                out.effects.push(PendingOrchestrationEffect {
                    id: ctx.effect_id("provider-session.detach"),
                    command_id: ctx.command_id.clone(),
                    thread_id: thread_id.clone(),
                    request: OrchestrationEffectRequest::ProviderSessionDetach {
                        provider_session_id: session_id,
                        detail: Some("Provider switched.".to_owned()),
                        revoke_mcp_credential: Some(false),
                        handoff_provider_thread: None,
                        handoff_run_id: Some(target_run_id.clone()),
                    },
                    available_at: ctx.now.clone(),
                });
            }
            Ok(out)
        }

        OrchestrationCommand::MessageDispatch {
            thread_id,
            run_id,
            message_id,
            turn_item_id,
            text,
            attachments,
            requested_mode,
            generate_initial_title,
            created_by,
            creation_source,
        } => {
            let thread = require_live_thread(state, thread_id)?;
            if text.trim().is_empty() && attachments.is_empty() {
                return Err(DeciderError::InvalidArgument(
                    "message text or attachments required".to_owned(),
                ));
            }
            let active = state.active_run();
            let effective_mode = resolve_dispatch_mode(state, *requested_mode, text, attachments);
            let input_intent = match effective_mode {
                DispatchMode::StartNew => OrchestrationV2UserMessageInputIntent::TurnStart,
                DispatchMode::QueueAfterActive => OrchestrationV2UserMessageInputIntent::QueuedTurn,
                DispatchMode::SteerActive | DispatchMode::InterruptRestart => {
                    OrchestrationV2UserMessageInputIntent::Steer
                }
            };

            let run_ordinal = state.next_run_ordinal();
            let run_status = match effective_mode {
                DispatchMode::QueueAfterActive => DeciderRunStatus::Queued,
                _ => DeciderRunStatus::Starting,
            };

            let mut idx = 0usize;
            if matches!(effective_mode, DispatchMode::InterruptRestart)
                && let Some(active_run) = active
            {
                out.events.push(make_event(
                    ctx,
                    idx,
                    "run.updated",
                    thread_id,
                    Some(active_run.id.clone()),
                    active_run.root_node_id.clone(),
                    None,
                    Some(thread.provider_instance_id.clone()),
                    active_run.transition(DeciderRunStatus::Interrupting, None),
                )?);
                idx += 1;
            }
            if !matches!(effective_mode, DispatchMode::SteerActive) {
                out.events.push(make_event(
                    ctx,
                    idx,
                    "run.created",
                    thread_id,
                    Some(run_id.clone()),
                    None,
                    None,
                    Some(thread.provider_instance_id.clone()),
                    json!({
                        "id": run_id,
                        "threadId": thread_id,
                        "ordinal": run_ordinal,
                        "providerInstanceId": thread.provider_instance_id,
                        "providerThreadId": thread.active_provider_thread_id,
                        "userMessageId": message_id,
                        "rootNodeId": null,
                        "activeAttemptId": null,
                        "checkpointId": null,
                        "contextHandoffId": null,
                        "modelSelection": thread.model_selection,
                        "status": run_status,
                        "requestedAt": ctx.now,
                        "startedAt": if run_status == DeciderRunStatus::Starting { Value::String(ctx.now.as_str().to_owned()) } else { Value::Null },
                        "completedAt": Value::Null,
                    }),
                )?);
                idx += 1;
            }

            let target_run_id = match (effective_mode, active) {
                (DispatchMode::SteerActive, Some(active_run)) => active_run.id.clone(),
                _ => run_id.clone(),
            };

            out.events.push(make_event(
                ctx,
                idx,
                "message.updated",
                thread_id,
                Some(target_run_id.clone()),
                None,
                None,
                Some(thread.provider_instance_id.clone()),
                json!({
                    "id": message_id,
                    "threadId": thread_id,
                    "runId": target_run_id,
                    "nodeId": Value::Null,
                    "role": "user",
                    "createdBy": created_by,
                    "creationSource": creation_source,
                    "text": text,
                    "attachments": attachments,
                    "streaming": false,
                    "createdAt": ctx.now,
                    "updatedAt": ctx.now,
                }),
            )?);
            idx += 1;

            let mut fields = ExtraFields::default();
            fields.insert(
                "createdBy".to_owned(),
                serde_json::to_value(created_by)
                    .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?,
            );
            fields.insert(
                "creationSource".to_owned(),
                serde_json::to_value(creation_source)
                    .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?,
            );
            fields.insert(
                "messageId".to_owned(),
                Value::String(message_id.as_str().to_owned()),
            );
            fields.insert(
                "inputIntent".to_owned(),
                serde_json::to_value(input_intent)
                    .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?,
            );
            fields.insert("text".to_owned(), Value::String(text.clone()));
            fields.insert(
                "attachments".to_owned(),
                serde_json::to_value(attachments)
                    .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?,
            );
            let turn_item = OrchestrationV2TurnItem {
                kind: "user_message".to_owned(),
                base: OrchestrationV2TurnItemBase {
                    id: turn_item_id.clone(),
                    thread_id: thread_id.clone(),
                    run_id: Some(target_run_id.clone()),
                    node_id: None,
                    provider_thread_id: thread.active_provider_thread_id.clone(),
                    provider_turn_id: None,
                    native_item_ref: None,
                    parent_item_id: None,
                    ordinal: state.next_turn_item_ordinal,
                    status: OrchestrationV2TurnItemStatus::Completed,
                    title: None,
                    started_at: Some(ctx.now.clone()),
                    completed_at: Some(ctx.now.clone()),
                    updated_at: ctx.now.clone(),
                },
                fields,
            };
            let turn_item_payload = serde_json::to_value(&turn_item)
                .map_err(|e| DeciderError::InvalidArgument(e.to_string()))?;
            out.events.push(make_event(
                ctx,
                idx,
                "turn-item.updated",
                thread_id,
                Some(target_run_id.clone()),
                None,
                None,
                Some(thread.provider_instance_id.clone()),
                turn_item_payload,
            )?);

            match effective_mode {
                DispatchMode::StartNew => out.start_turn(ctx, thread_id, run_id),
                // The settling command owns both promotion and the sole start effect.
                DispatchMode::QueueAfterActive => {}
                DispatchMode::SteerActive => {
                    if let (Some(session_id), Some(provider_thread_id), Some(provider_turn_id)) = (
                        state.active_provider_session_id.clone(),
                        thread.active_provider_thread_id.clone(),
                        state.active_provider_turn_id.clone(),
                    ) {
                        out.effects.push(PendingOrchestrationEffect {
                            id: ctx.effect_id("provider-turn.steer"),
                            command_id: ctx.command_id.clone(),
                            thread_id: thread_id.clone(),
                            request: OrchestrationEffectRequest::ProviderTurnSteer {
                                provider_session_id: session_id,
                                provider_thread_id,
                                provider_turn_id,
                                message_id: message_id.clone(),
                                model_selection: None,
                                steer_follow_up_after_run_ordinal: Some(run_ordinal.saturating_sub(1)),
                            },
                            available_at: ctx.now.clone(),
                        });
                    }
                }
                DispatchMode::InterruptRestart => {
                    if let (
                        Some(active_run),
                        Some(session_id),
                        Some(provider_thread_id),
                        Some(provider_turn_id),
                    ) = (
                        active,
                        state.active_provider_session_id.clone(),
                        thread.active_provider_thread_id.clone(),
                        state.active_provider_turn_id.clone(),
                    ) {
                        let attempt_id = active_run.active_attempt_id.clone().unwrap_or_else(|| {
                            RunAttemptId::new(format!("attempt:{}", active_run.id.as_str()))
                                .expect("non-empty attempt id")
                        });
                        out.effects.push(PendingOrchestrationEffect {
                            id: ctx.effect_id("provider-turn.restart"),
                            command_id: ctx.command_id.clone(),
                            thread_id: thread_id.clone(),
                            request: OrchestrationEffectRequest::ProviderTurnRestart {
                                provider_session_id: session_id,
                                provider_thread_id,
                                provider_turn_id,
                                interrupted_attempt_id: attempt_id,
                                run_id: run_id.clone(),
                                session_transition: None,
                            },
                            available_at: ctx.now.clone(),
                        });
                    } else {
                        out.start_turn(ctx, thread_id, run_id);
                    }
                }
            }

            if *generate_initial_title {
                out.effects.push(PendingOrchestrationEffect {
                    id: ctx.effect_id("thread-title.generate"),
                    command_id: ctx.command_id.clone(),
                    thread_id: thread_id.clone(),
                    request: OrchestrationEffectRequest::ThreadTitleGenerate {
                        kind: ThreadTitleGenerateKind::Initial {
                            message_id: message_id.clone(),
                        },
                    },
                    available_at: ctx.now.clone(),
                });
            }
            Ok(out)
        }

        OrchestrationCommand::RunPromoteQueued { thread_id, run_id } => {
            require_live_thread(state, thread_id)?;
            if state.active_run().is_some() {
                return Err(DeciderError::InvalidTransition(
                    "cannot promote queued run while another run is active".to_owned(),
                ));
            }
            let Some(queued) = state.runs.iter().find(|r| &r.id == run_id) else {
                return Err(DeciderError::RunNotFound(run_id.as_str().to_owned()));
            };
            if queued.status != DeciderRunStatus::Queued {
                return Err(DeciderError::InvalidTransition(
                    "target run is not queued".to_owned(),
                ));
            }
            out.promote_queued(state, ctx, queued)?;
            Ok(out)
        }

        OrchestrationCommand::RunInterrupt {
            thread_id,
            run_id,
            reason,
        } => {
            let thread = require_live_thread(state, thread_id)?;
            let target = match run_id {
                Some(id) => state.runs.iter().find(|r| &r.id == id),
                None => state.active_run(),
            };
            let mut cancel_effect_types = vec!["provider-turn.start"];
            let mut effective_cancel_run_id = run_id.clone();
            if let Some(target_run) = target {
                let is_interruptible = is_active_run_status(target_run.status)
                    || target_run.status == DeciderRunStatus::Queued;
                if is_interruptible {
                    let is_active_target = state
                        .active_run()
                        .is_some_and(|active_run| active_run.id == target_run.id);
                    if is_active_target {
                        cancel_effect_types.push("provider-turn.steer");
                    }
                    effective_cancel_run_id = Some(target_run.id.clone());
                    out.events.push(make_event(
                        ctx,
                        0,
                        "run.updated",
                        thread_id,
                        Some(target_run.id.clone()),
                        target_run.root_node_id.clone(),
                        None,
                        Some(thread.provider_instance_id.clone()),
                        target_run.transition(DeciderRunStatus::Interrupted, Some(&ctx.now)),
                    )?);
                    if is_active_target
                        && let (Some(session_id), Some(provider_thread_id), Some(provider_turn_id)) = (
                            state.active_provider_session_id.clone(),
                            thread.active_provider_thread_id.clone(),
                            state.active_provider_turn_id.clone(),
                        )
                    {
                        out.effects.push(PendingOrchestrationEffect {
                            id: ctx.effect_id("provider-turn.interrupt"),
                            command_id: ctx.command_id.clone(),
                            thread_id: thread_id.clone(),
                            request: OrchestrationEffectRequest::ProviderTurnInterrupt {
                                provider_session_id: session_id,
                                provider_thread_id,
                                provider_turn_id,
                                expected_run_id: Some(target_run.id.clone()),
                                subagent: None,
                            },
                            available_at: ctx.now.clone(),
                        });
                    }
                }
            } else if run_id.is_none() {
                cancel_effect_types.push("provider-turn.steer");
            }
            out.effects.push(PendingOrchestrationEffect {
                id: ctx.effect_id("delegated-tasks.stop"),
                command_id: ctx.command_id.clone(),
                thread_id: thread_id.clone(),
                request: OrchestrationEffectRequest::DelegatedTasksStop {
                    expected_run_id: effective_cancel_run_id.clone(),
                    reason: reason.clone(),
                },
                available_at: ctx.now.clone(),
            });
            out.cancel_unsettled = Some(CancelUnsettledEffects {
                effect_types: cancel_effect_types,
                reason: reason
                    .clone()
                    .unwrap_or_else(|| "Run interrupted.".to_owned()),
                run_id: effective_cancel_run_id,
            });
            if let Some(run) = target {
                out.promote_after_settlement(state, ctx, run)?;
            }
            Ok(out)
        }

        OrchestrationCommand::RunComplete {
            thread_id, run_id, ..
        }
        | OrchestrationCommand::RunFail { thread_id, run_id, .. }
        | OrchestrationCommand::RunCancel { thread_id, run_id } => {
            let thread = require_live_thread(state, thread_id)?;
            let Some(run) = state.runs.iter().find(|r| &r.id == run_id) else {
                return Err(DeciderError::RunNotFound(run_id.as_str().to_owned()));
            };
            let cancelling = matches!(command, OrchestrationCommand::RunCancel { .. });
            if !is_active_run_status(run.status)
                && !(cancelling && run.status == DeciderRunStatus::Queued)
            {
                return Err(DeciderError::InvalidTransition(format!(
                    "cannot settle run in status {:?}",
                    run.status
                )));
            }
            let payload = if let OrchestrationCommand::RunFail { error, .. } = command {
                let mut payload = run.transition(DeciderRunStatus::Failed, Some(&ctx.now));
                payload["error"] = json!(error);
                payload
            } else if cancelling {
                out.cancel_unsettled = Some(CancelUnsettledEffects {
                    effect_types: vec!["provider-turn.start"],
                    reason: "Run cancelled.".to_owned(),
                    run_id: Some(run_id.clone()),
                });
                run.transition(DeciderRunStatus::Cancelled, Some(&ctx.now))
            } else {
                run.transition(DeciderRunStatus::Completed, Some(&ctx.now))
            };
            out.events.push(make_event(
                ctx,
                0,
                "run.updated",
                thread_id,
                Some(run_id.clone()),
                run.root_node_id.clone(),
                None,
                Some(thread.provider_instance_id),
                payload,
            )?);
            if let OrchestrationCommand::RunComplete {
                checkpoint_scope_id: Some(scope_id),
                ..
            } = command
            {
                out.effects.push(PendingOrchestrationEffect {
                    id: ctx.effect_id("checkpoint.capture"),
                    command_id: ctx.command_id.clone(),
                    thread_id: thread_id.clone(),
                    request: OrchestrationEffectRequest::CheckpointCapture {
                        run_id: run_id.clone(),
                        scope_id: scope_id.clone(),
                    },
                    available_at: ctx.now.clone(),
                });
            }
            out.promote_after_settlement(state, ctx, run)?;
            Ok(out)
        }

        OrchestrationCommand::RuntimeRequestRespond {
            thread_id,
            request_id,
            decision,
            feedback,
            answers,
        } => {
            let thread = require_live_thread(state, thread_id)?;
            let Some(req) = state
                .runtime_requests
                .iter()
                .find(|r| &r.id == request_id && r.status == "pending")
            else {
                return Err(DeciderError::RuntimeRequestNotFound(
                    request_id.as_str().to_owned(),
                ));
            };
            out.events.push(make_event(
                ctx,
                0,
                "runtime-request.updated",
                thread_id,
                None,
                Some(req.node_id.clone()),
                None,
                Some(thread.provider_instance_id),
                json!({
                    "id": req.id,
                    "threadId": thread_id,
                    "nodeId": req.node_id,
                    "providerTurnId": req.provider_turn_id,
                    "kind": req.kind,
                    "status": "resolved",
                    "decision": decision,
                    "feedback": feedback,
                    "answers": answers,
                    "resolvedAt": ctx.now,
                }),
            )?);
            out.effects.push(PendingOrchestrationEffect {
                id: ctx.effect_id("runtime-request.respond"),
                command_id: ctx.command_id.clone(),
                thread_id: thread_id.clone(),
                request: OrchestrationEffectRequest::RuntimeRequestRespond {
                    provider_session_id: req.provider_session_id.clone(),
                    request_id: request_id.clone(),
                    decision: *decision,
                    feedback: feedback.clone(),
                    answers: answers.clone(),
                },
                available_at: ctx.now.clone(),
            });
            Ok(out)
        }

        OrchestrationCommand::CheckpointRollback {
            thread_id,
            checkpoint_id,
            provider_thread_id,
            restore_files,
        } => {
            let thread = require_live_thread(state, thread_id)?;
            let Some(cp) = state.checkpoints.iter().find(|c| &c.id == checkpoint_id) else {
                return Err(DeciderError::CheckpointNotFound(
                    checkpoint_id.as_str().to_owned(),
                ));
            };
            out.events.push(make_event(
                ctx,
                0,
                "checkpoint.rollback-requested",
                thread_id,
                cp.run_id.clone(),
                Some(cp.node_id.clone()),
                None,
                Some(thread.provider_instance_id.clone()),
                json!({
                    "checkpointId": cp.id,
                    "scopeId": cp.scope_id,
                    "providerThreadId": provider_thread_id,
                    "restoreFiles": restore_files,
                    "requestedAt": ctx.now,
                }),
            )?);

            // Mark runs strictly newer than the checkpoint's app run ordinal as rolled_back.
            let mut idx = 1usize;
            if let Some(cp_ordinal) = cp.app_run_ordinal {
                for run in &state.runs {
                    if run.ordinal > cp_ordinal && run.status != DeciderRunStatus::RolledBack
                    {
                        out.events.push(make_event(
                            ctx,
                            idx,
                            "run.updated",
                            thread_id,
                            Some(run.id.clone()),
                            run.root_node_id.clone(),
                            None,
                            Some(thread.provider_instance_id.clone()),
                            run.transition(DeciderRunStatus::RolledBack, Some(&ctx.now)),
                        )?);
                        idx += 1;
                    }
                }
            }

            out.effects.push(PendingOrchestrationEffect {
                id: ctx.effect_id("provider-thread.rollback"),
                command_id: ctx.command_id.clone(),
                thread_id: thread_id.clone(),
                request: OrchestrationEffectRequest::ProviderThreadRollback {
                    restore_files: Some(*restore_files),
                    provider_thread_id: provider_thread_id.clone(),
                    checkpoint_id: checkpoint_id.clone(),
                    scope_id: cp.scope_id.clone(),
                },
                available_at: ctx.now.clone(),
            });
            Ok(out)
        }

        OrchestrationCommand::CompactionRequest {
            thread_id,
            run_id,
            message_id,
            turn_item_id,
        } => {
            if state.active_run().is_some() {
                return Err(DeciderError::InvalidTransition(
                    "cannot start compaction while a run is active".to_owned(),
                ));
            }
            if state.pending_background_work || state.has_pending_merge_back {
                return Err(DeciderError::InvalidTransition(
                    "cannot compact while pending background work or merge-back exists".to_owned(),
                ));
            }
            decide(
                state,
                ctx,
                &OrchestrationCommand::MessageDispatch {
                    thread_id: thread_id.clone(),
                    run_id: run_id.clone(),
                    message_id: message_id.clone(),
                    turn_item_id: turn_item_id.clone(),
                    text: "/compact".to_owned(),
                    attachments: Vec::new(),
                    requested_mode: DispatchMode::StartNew,
                    generate_initial_title: false,
                    created_by: OrchestrationV2Actor::User,
                    creation_source: OrchestrationV2CreationSource::Web,
                },
            )
        }

        OrchestrationCommand::MergeBackCreate {
            source_thread_id,
            target_thread_id,
            source_run_id,
            transfer_id,
            summary,
        } => {
            let target = require_live_thread(state, target_thread_id)?;
            out.events.push(make_event(
                ctx,
                0,
                "context-transfer.created",
                target_thread_id,
                None,
                None,
                None,
                Some(target.provider_instance_id),
                json!({
                    "id": transfer_id,
                    "sourceThreadId": source_thread_id,
                    "targetThreadId": target_thread_id,
                    "targetRunId": Value::Null,
                    "sourcePoint": { "runId": source_run_id },
                    "type": "merge_back",
                    "status": "pending",
                    "summary": summary,
                    "updatedAt": ctx.now,
                }),
            )?);
            Ok(out)
        }
    }
}

fn resolve_dispatch_mode(
    state: &ThreadDeciderState,
    requested: DispatchMode,
    text: &str,
    attachments: &[ChatAttachment],
) -> DispatchMode {
    let Some(active) = state.active_run() else {
        return DispatchMode::StartNew;
    };
    if is_slash_command(text, attachments) && matches!(requested, DispatchMode::SteerActive) {
        return DispatchMode::QueueAfterActive;
    }
    if let Some(msg_id) = &active.user_message_id
        && let Some(active_text) = state.messages.get(msg_id.as_str())
        && is_native_maintenance_command(active_text, &[])
        && matches!(requested, DispatchMode::SteerActive)
    {
        return DispatchMode::QueueAfterActive;
    }
    match requested {
        DispatchMode::StartNew => DispatchMode::QueueAfterActive,
        DispatchMode::QueueAfterActive => DispatchMode::QueueAfterActive,
        DispatchMode::SteerActive => {
            let has_live_turn = state.active_provider_session_id.is_some()
                && state.active_provider_turn_id.is_some()
                && state
                    .thread
                    .as_ref()
                    .and_then(|t| t.active_provider_thread_id.as_ref())
                    .is_some();
            if has_live_turn && state.supports_active_steering {
                DispatchMode::SteerActive
            } else if has_live_turn && state.supports_interrupt_restart {
                DispatchMode::InterruptRestart
            } else {
                DispatchMode::QueueAfterActive
            }
        }
        DispatchMode::InterruptRestart => {
            let has_live_turn = state.active_provider_session_id.is_some()
                && state.active_provider_turn_id.is_some()
                && state
                    .thread
                    .as_ref()
                    .and_then(|t| t.active_provider_thread_id.as_ref())
                    .is_some();
            if has_live_turn && state.supports_interrupt_restart {
                DispatchMode::InterruptRestart
            } else {
                DispatchMode::QueueAfterActive
            }
        }
    }
}
