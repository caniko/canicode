//! Execution Run Drawer consuming `execution_run_revisions` Option B deltas.
//!
//! Degrades cleanly on bridge servers: when `executionRunsV1` is absent or false,
//! both the Run Drawer and Start Run affordances are hidden.

use std::{collections::BTreeMap, sync::Arc};

use super::ExternalGateDialog;

use canicode_protocol::{
    execution_plans::{
        CompiledRunPlan, DeclaredPhase, ExecutionPlansCheckInput, ExecutionPlansCheckResult, ExecutionPlansGetInput,
        ExecutionPlansPrepareInput, ExternalGateSpec, ParseDiagnosticSeverity,
    },
    execution_runs::{self as wire, ExternalGateStatus, PhaseRuntimeStatus},
    primitives::PlanId,
    rpc::{
        RpcExit, RpcFromClient, RpcFromServer, RpcRequestId, WS_METHOD_EXECUTION_PLANS_CHECK,
        WS_METHOD_EXECUTION_PLANS_GET, WS_METHOD_EXECUTION_PLANS_PREPARE,
    },
};
use t3_client::{
    PlatformFuture, TransportError, WebSocketMessage, WebSocketStream,
    execution_runs::{ConnectionState, ExecutionRunStore, ExecutionRunSync},
};

use canicode_plan::BudgetConfig;
use canicode_protocol::p5::execution_runs::{
    ExecutionMaxConcurrency, ExecutionNodeStatus, ExecutionRun, ExecutionRunEventsValidator,
    ExecutionRunNodeState, ExecutionRunStatus, ExecutionRunSummary, ExecutionRunsCancelInput,
    ExecutionRunsEventsInput, ExecutionRunsEventsResult, ExecutionRunsPauseInput,
    ExecutionRunsResumeInput, ExecutionRunsRetryNodeInput, ExecutionRunsStartInput,
};
use canicode_protocol::primitives::{
    EnvironmentId, ExecutionRunId, GitRefName, PlanThreadId, ProjectId, TrimmedNonEmptyString,
};
use serde::{Deserialize, Serialize};

/// Visual token budget severity band for a run node relative to plan `BudgetConfig`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenBudgetBand {
    WithinTarget,
    AboveTarget,
    HandoffRecommended,
    StopThreshold,
    OverCeiling,
}

impl TokenBudgetBand {
    pub fn classify(peak_tokens: u64, budget: BudgetConfig) -> Self {
        if peak_tokens >= budget.ceiling {
            Self::OverCeiling
        } else if peak_tokens >= budget.stop {
            Self::StopThreshold
        } else if peak_tokens >= budget.handoff {
            Self::HandoffRecommended
        } else if peak_tokens > budget.target {
            Self::AboveTarget
        } else {
            Self::WithinTarget
        }
    }
}

/// Action availability derived from run status, server capability, and operator permission.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunDrawerControls {
    pub drawer_visible: bool,
    pub can_start: bool,
    pub can_pause: bool,
    pub can_resume: bool,
    pub can_cancel: bool,
    pub retryable_nodes: Vec<PlanThreadId>,
}

/// Per-node display row inside the Run Drawer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunNodeRowView {
    pub plan_thread_id: PlanThreadId,
    pub status: ExecutionNodeStatus,
    pub attempt: u64,
    pub fix_cycles_used: u8,
    pub peak_tokens_observed: u64,
    pub budget_band: TokenBudgetBand,
    pub handoff_count: usize,
    pub diff_violation_count: usize,
    pub blocking_reason: Option<String>,
    pub can_retry: bool,
}

/// Client-side Run Drawer state synchronizing from an initial `ExecutionRun` snapshot
/// and strictly monotonic `execution_run_revisions` Option B deltas.
#[derive(Clone, Debug)]
pub struct ExecutionRunDrawerState {
    execution_runs_v1: bool,
    can_operate: bool,
    budget: BudgetConfig,
    summary: Option<ExecutionRunSummary>,
    nodes: BTreeMap<PlanThreadId, ExecutionRunNodeState>,
    validator: ExecutionRunEventsValidator,
    open: bool,
    last_delta_error: Option<String>,
    pub live: Option<Arc<wire::ExecutionRun>>,
    pub plan: Option<Arc<ExecutionPlan>>,
    pub connection: ConnectionState,
    pub pending: Option<ExecutionAction>,
    pub dialog: Option<ExternalGateDialog>,
    pub gate_selection: Option<String>,
    pub inspecting_failure: bool,
    pub notice: Option<String>,
    pub concurrency: u8,
    pub branch: String,
    pub run_id: String,
}

impl ExecutionRunDrawerState {
    pub fn new(execution_runs_v1: bool, can_operate: bool, budget: BudgetConfig) -> Self {
        Self {
            execution_runs_v1,
            can_operate,
            budget,
            summary: None,
            nodes: BTreeMap::new(),
            validator: ExecutionRunEventsValidator::new(None),
            open: false,
            last_delta_error: None,
            live: None,
            plan: None,
            connection: ConnectionState::Disconnected,
            pending: None,
            dialog: None,
            gate_selection: None,
            inspecting_failure: false,
            notice: None,
            concurrency: 1,
            branch: "main".into(),
            run_id: String::new(),
        }
    }

    pub fn set_capability(&mut self, execution_runs_v1: bool) {
        self.execution_runs_v1 = execution_runs_v1;
        if !execution_runs_v1 {
            *self = Self::new(false, self.can_operate, self.budget);
        }
    }

    pub fn set_can_operate(&mut self, can_operate: bool) {
        self.can_operate = can_operate;
    }

    pub fn set_budget(&mut self, budget: BudgetConfig) {
        self.budget = budget;
    }

    /// True only when the server advertises `executionRunsV1: true`.
    pub fn is_supported(&self) -> bool {
        self.execution_runs_v1
    }

    pub fn is_open(&self) -> bool {
        self.execution_runs_v1 && self.open
    }

    pub fn set_open(&mut self, open: bool) {
        self.open = self.execution_runs_v1 && open;
    }

    pub fn summary(&self) -> Option<&ExecutionRunSummary> {
        self.summary.as_ref()
    }

    pub fn current_revision(&self) -> Option<u64> {
        self.summary.as_ref().map(|s| s.revision)
    }

    pub fn last_delta_error(&self) -> Option<&str> {
        self.last_delta_error.as_deref()
    }

    /// Hydrates the drawer from a full `executionRuns.get` / `executionRuns.start` response.
    pub fn load_run(&mut self, run: ExecutionRun) {
        self.live = None;
        self.connection = ConnectionState::Live;
        let summary = ExecutionRunSummary {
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
        };
        self.validator = ExecutionRunEventsValidator::new(Some(run.revision));
        self.summary = Some(summary);
        self.nodes = run.nodes;
        self.last_delta_error = None;
    }

    /// Applies an Option B `execution_run_revisions` delta (`{ run, changedNodes }`),
    /// strictly enforcing monotonic `revision` and changed-nodes-only semantics.
    pub fn apply_revision_delta(
        &mut self,
        delta: ExecutionRunsEventsResult,
    ) -> Result<(), &'static str> {
        if self.live.is_some() {
            return Err("live subscriptions must update ExecutionRunStore");
        }
        if let Some(current) = &self.summary {
            if delta.run.id != current.id
                || delta.run.project_id != current.project_id
                || delta.run.environment_id != current.environment_id
            {
                self.last_delta_error = Some("delta run scope mismatch".to_string());
                return Err("delta run scope mismatch");
            }
            if delta.run.revision <= current.revision {
                self.last_delta_error = Some("stale or duplicate revision delta".to_string());
                return Err("stale or duplicate revision delta");
            }
        }
        if let Err(err) = self.validator.push(&delta) {
            self.last_delta_error = Some(err.to_string());
            return Err(err);
        }
        for node in delta.changed_nodes {
            self.nodes.insert(node.plan_thread_id.clone(), node);
        }
        self.summary = Some(delta.run);
        self.last_delta_error = None;
        Ok(())
    }

    fn node_iter(&self) -> impl Iterator<Item = &ExecutionRunNodeState> {
        self.nodes.values().chain(self.live.iter().flat_map(|run| run.nodes.values().map(|n| &n.node)))
    }

    fn unconfirmed(&self) -> bool {
        self.live.as_ref().is_some_and(|run| run.phase_states.iter().any(|phase| {
            phase.status == PhaseRuntimeStatus::HaltedUnconfirmedStop
                || !phase.unconfirmed_stop_threads.is_empty()
        }))
    }

    fn halted(&self) -> bool {
        self.unconfirmed() || self.live.as_ref().is_some_and(|run| {
            run.phase_states.iter().any(|phase| phase.status == PhaseRuntimeStatus::Halted)
        })
    }

    fn retry_allowed(&self, node: &ExecutionRunNodeState) -> bool {
        if node.status != ExecutionNodeStatus::Failed || !self.can_operate
            || !self.execution_runs_v1 || self.pending.is_some()
            || self.connection != ConnectionState::Live || self.unconfirmed()
        {
            return false;
        }
        let Some(run) = &self.live else {
            return self.summary.as_ref().is_some_and(|s| matches!(s.status,
                ExecutionRunStatus::Running | ExecutionRunStatus::Paused | ExecutionRunStatus::Failed));
        };
        let Some(plan) = &self.plan else { return false };
        if run.status != ExecutionRunStatus::Failed {
            return false;
        }
        let id = &node.plan_thread_id;
        let Some(thread) = plan.compiled.plan.threads.iter().find(|t| t.id == *id) else { return false };
        if thread.depends_on.iter().any(|dep| !run.nodes.get(dep).is_some_and(|n| n.node.status == ExecutionNodeStatus::Passed))
            || plan.compiled.external_gates.iter().any(|gate| {
                gate.required_by_threads.iter().any(|t| t == id.as_str())
                    && !gate_satisfied(run, gate)
            })
        {
            return false;
        }
        let phases = &plan.compiled.declared_phases;
        phases.iter().find(|p| p.thread_ids.iter().any(|t| t == id.as_str()))
            .is_some_and(|p| run.phase_states.iter().any(|s| s.phase_id == p.phase_id
                && s.status == PhaseRuntimeStatus::Halted)
                && phases.iter().filter(|prev| prev.ordinal < p.ordinal).all(|prev|
                    run.phase_states.iter().any(|s| s.phase_id == prev.phase_id && s.status == PhaseRuntimeStatus::Approved)))
    }

    pub fn controls(&self, has_prepared_plan: bool) -> RunDrawerControls {
        let mut controls = self.run_controls(has_prepared_plan);
        if controls.drawer_visible {
            controls.retryable_nodes = self.node_iter().filter(|node| self.retry_allowed(node))
                .map(|node| node.plan_thread_id.clone()).collect();
        }
        controls
    }

    fn run_controls(&self, has_prepared_plan: bool) -> RunDrawerControls {
        if !self.execution_runs_v1 {
            return RunDrawerControls::default();
        }
        let available = self.can_operate && self.pending.is_none();
        let Some(summary) = &self.summary else {
            return RunDrawerControls {
                drawer_visible: true,
                can_start: available && has_prepared_plan,
                ..Default::default()
            };
        };

        let is_running = summary.status == ExecutionRunStatus::Running;
        let is_paused = summary.status == ExecutionRunStatus::Paused;
        let is_terminal = matches!(
            summary.status,
            ExecutionRunStatus::Completed
                | ExecutionRunStatus::Failed
                | ExecutionRunStatus::Cancelled
        );

        let available = available && self.connection == ConnectionState::Live;
        let active = available && !self.halted();

        RunDrawerControls {
            drawer_visible: true,
            can_start: available && has_prepared_plan && is_terminal && !self.unconfirmed(),
            can_pause: active && is_running,
            can_resume: active && is_paused,
            can_cancel: active && (is_running || is_paused),
            ..Default::default()
        }
    }

    pub fn node_rows(&self) -> Vec<RunNodeRowView> {
        self.node_iter()
            .map(|node| {
                let can_retry = self.retry_allowed(node);
                RunNodeRowView {
                    plan_thread_id: node.plan_thread_id.clone(),
                    status: node.status,
                    attempt: node.attempt,
                    fix_cycles_used: node.fix_cycles_used.get(),
                    peak_tokens_observed: node.peak_tokens_observed,
                    budget_band: TokenBudgetBand::classify(node.peak_tokens_observed, self.budget),
                    handoff_count: node.handoffs.len(),
                    diff_violation_count: node.diff_violations.len(),
                    blocking_reason: node.blocking_reason.clone(),
                    can_retry,
                }
            })
            .collect()
    }

    /// Builds an `executionRuns.events` subscription request keyed strictly by `afterRevision`.
    pub fn build_events_subscription_input(&self) -> Option<ExecutionRunsEventsInput> {
        if !self.execution_runs_v1 {
            return None;
        }
        let summary = self.summary.as_ref()?;
        Some(ExecutionRunsEventsInput {
            project_id: summary.project_id.clone(),
            run_id: summary.id.clone(),
            after_revision: Some(summary.revision),
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn build_start_input(
        &self,
        project_id: ProjectId,
        request_id: TrimmedNonEmptyString,
        prepared_plan_id: TrimmedNonEmptyString,
        base_branch_ref: GitRefName,
        max_concurrency: ExecutionMaxConcurrency,
        expected_roles_revision: u64,
        expected_policy_snapshot: Option<String>,
    ) -> Option<ExecutionRunsStartInput> {
        if !self.controls(true).can_start {
            return None;
        }
        Some(ExecutionRunsStartInput {
            project_id,
            request_id,
            prepared_plan_id,
            base_branch_ref,
            max_concurrency,
            expected_roles_revision,
            expected_policy_snapshot,
        })
    }

    pub fn build_pause_input(&self) -> Option<ExecutionRunsPauseInput> {
        let controls = self.controls(false);
        if !controls.can_pause {
            return None;
        }
        let summary = self.summary.as_ref()?;
        Some(ExecutionRunsPauseInput {
            project_id: summary.project_id.clone(),
            run_id: summary.id.clone(),
            expected_revision: summary.revision,
        })
    }

    pub fn build_resume_input(&self) -> Option<ExecutionRunsResumeInput> {
        let controls = self.controls(false);
        if !controls.can_resume {
            return None;
        }
        let summary = self.summary.as_ref()?;
        Some(ExecutionRunsResumeInput {
            project_id: summary.project_id.clone(),
            run_id: summary.id.clone(),
            expected_revision: summary.revision,
        })
    }

    pub fn build_cancel_input(&self) -> Option<ExecutionRunsCancelInput> {
        let controls = self.controls(false);
        if !controls.can_cancel {
            return None;
        }
        let summary = self.summary.as_ref()?;
        Some(ExecutionRunsCancelInput {
            project_id: summary.project_id.clone(),
            run_id: summary.id.clone(),
            expected_revision: summary.revision,
        })
    }

    pub fn build_retry_node_input(
        &self,
        plan_thread_id: &PlanThreadId,
    ) -> Option<ExecutionRunsRetryNodeInput> {
        let node = self.live.as_ref().and_then(|r| r.nodes.get(plan_thread_id)).map(|n| &n.node)
            .or_else(|| self.nodes.get(plan_thread_id))?;
        if !self.retry_allowed(node) {
            return None;
        }
        let summary = self.summary.as_ref()?;
        Some(ExecutionRunsRetryNodeInput {
            project_id: summary.project_id.clone(),
            run_id: summary.id.clone(),
            expected_revision: summary.revision,
            plan_thread_id: plan_thread_id.clone(),
        })
    }

    pub fn run_scope(&self) -> Option<(&EnvironmentId, &ProjectId, &ExecutionRunId)> {
        self.summary
            .as_ref()
            .map(|s| (&s.environment_id, &s.project_id, &s.id))
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionPlan {
    pub plan_id: PlanId,
    pub compiled: CompiledRunPlan,
    pub source: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HistoryFormat {
    Json,
    Markdown,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ExecutionAction {
    Prepare,
    Start,
    Pause,
    Resume,
    Cancel,
    Retry(PlanThreadId),
    SelectThread(PlanThreadId),
    InspectFailure(PlanThreadId),
    SelectGate(String),
    OpenGate(String),
    ResolveGate,
    DismissGate,
    Reconnect,
    Export(HistoryFormat),
}

#[derive(Debug)]
pub enum ExecutionCommand {
    Prepare(ExecutionPlansCheckInput, TrimmedNonEmptyString),
    Start(ExecutionRunsStartInput),
    Pause(ExecutionRunsPauseInput),
    Resume(ExecutionRunsResumeInput),
    Cancel(ExecutionRunsCancelInput),
    Retry(ExecutionRunsRetryNodeInput),
    Resolve(wire::ExecutionRunsResolveGateInput),
    Reconnect(wire::ExecutionRunsGetInput),
    Export(ExecutionRunId, HistoryFormat),
}

impl ExecutionRunDrawerState {
    pub fn blocked_reason(&self, action: &ExecutionAction) -> Option<&'static str> {
        use ExecutionAction::*;
        if !self.is_supported() {
            return Some("Execution runs are not supported.");
        }
        let run = self.live.as_deref();
        let failed = |id| run.and_then(|r| r.nodes.get(id))
            .is_some_and(|n| n.node.status == ExecutionNodeStatus::Failed);
        let gate = |id: &str| self.plan.as_ref().and_then(|p|
            p.compiled.external_gates.iter().find(|g| g.gate_id == id));
        let gate_allowed = |id: &str| run.is_some_and(|r| {
            matches!(r.status, ExecutionRunStatus::Running | ExecutionRunStatus::Paused)
                && !self.halted() && gate(id).is_some_and(|g| !gate_satisfied(r, g))
        });
        match action {
            DismissGate => return None,
            SelectThread(id) => return (!run.is_some_and(|r| r.nodes.contains_key(id))).then_some("Unknown thread."),
            InspectFailure(id) => return (!failed(id)).then_some("Select a failed thread."),
            SelectGate(id) => return gate(id).is_none().then_some("Unknown prerequisite."),
            _ => {}
        }
        if self.pending.is_some() {
            return Some("Waiting for the server.");
        }
        if matches!(action, Reconnect) {
            return ExecutionRunId::new(self.run_id.trim()).err();
        }
        if matches!(action, Export(_)) {
            return run.is_none().then_some("No execution history.");
        }
        if !self.can_operate {
            return Some("Operator permission required.");
        }
        if run.is_some() && self.connection != ConnectionState::Live {
            return Some("Reconnect before changing this execution.");
        }
        if matches!(action, Retry(_) | Resume | Start | Prepare) && self.unconfirmed() {
            return Some("Worker stop is unconfirmed. Wait for confirmation before retrying.");
        }
        match action {
            Prepare if self.run_controls(true).can_start => None,
            Start if self.run_controls(self.plan.is_some()).can_start => {
                ExecutionMaxConcurrency::new(self.concurrency).err().or_else(|| GitRefName::new(&self.branch).err())
            }
            Pause if self.run_controls(false).can_pause => None,
            Resume if self.run_controls(false).can_resume => None,
            Cancel if self.run_controls(false).can_cancel => None,
            Retry(id) if run.and_then(|r| r.nodes.get(id)).is_some_and(|n| self.retry_allowed(&n.node)) => None,
            OpenGate(id) if gate_allowed(id) => None,
            ResolveGate => match (&self.dialog, run) {
                (Some(d), Some(r)) if gate_allowed(&d.gate_id) => d.blocked_reason(r),
                _ => Some("No active prerequisite."),
            },
            _ => Some("Unavailable in this run or phase."),
        }
    }

    pub fn apply(&mut self, update: ExecutionUpdate) -> Option<String> {
        match update {
            ExecutionUpdate::Prepared(plan) => {
                self.plan = Some(plan);
                self.summary = None;
                self.live = None;
                self.nodes.clear();
                self.connection = ConnectionState::Disconnected;
                self.gate_selection = None;
                self.dialog = None;
                self.inspecting_failure = false;
                self.run_id.clear();
                self.notice = Some("Plan prepared.".into());
            }
            ExecutionUpdate::Snapshot(plan, run, connection) => {
                if self.summary.as_ref().is_none_or(|s| s.id != run.id) {
                    self.run_id = run.id.to_string();
                    self.gate_selection = None;
                    self.dialog = None;
                    self.inspecting_failure = false;
                }
                self.nodes.clear();
                self.summary = Some(ExecutionRunSummary {
                    id: run.id.clone(), project_id: run.project_id.clone(),
                    environment_id: run.environment_id.clone(), prepared_plan_id: run.prepared_plan_id.clone(),
                    base_branch_ref: run.base_branch_ref.clone(), max_concurrency: run.max_concurrency,
                    status: run.status, revision: run.revision, created_at: run.created_at.clone(),
                    updated_at: run.updated_at.clone(), completed_at: run.completed_at.clone(),
                    node_count: run.nodes.len() as u64,
                });
                self.plan = Some(plan);
                self.live = Some(run);
                self.connection = connection;
                if connection == ConnectionState::Reconnecting {
                    self.notice = Some("Execution started. Reconnect to follow it.".into());
                }
            }
            ExecutionUpdate::Connection(state) => self.connection = state,
            ExecutionUpdate::History(text) => return Some(text),
        }
        None
    }
}

pub(crate) fn gate_satisfied(run: &wire::ExecutionRun, gate: &ExternalGateSpec) -> bool {
    gate_status(run, &gate.gate_id, gate.human_only) == ExternalGateStatus::Satisfied
}

pub(super) fn gate_status(run: &wire::ExecutionRun, id: &str, human_only: bool) -> ExternalGateStatus {
    let Some(r) = run.external_gates.iter().find(|r| r.gate_id == id) else {
        return ExternalGateStatus::Pending;
    };
    if r.status == ExternalGateStatus::Satisfied
        && (r.resolved_by.trim().is_empty() || r.actor_kind.trim().is_empty()
            || (human_only && r.actor_kind != "human"))
    {
        return ExternalGateStatus::Pending;
    }
    r.status
}

#[derive(Debug)]
pub enum ExecutionUpdate {
    Prepared(Arc<ExecutionPlan>),
    Snapshot(Arc<ExecutionPlan>, Arc<wire::ExecutionRun>, ConnectionState),
    Connection(ConnectionState),
    History(String),
}

pub type ExecutionSocket = Arc<dyn Fn(EnvironmentId) -> PlatformFuture<'static,
    Result<Box<dyn WebSocketStream>, TransportError>> + Send + Sync>;

struct Subscription {
    id: ExecutionRunId,
    sync: ExecutionRunSync,
    socket: Box<dyn WebSocketStream>,
}

/// One owner of the run history and event cursor, off the GPUI thread.
pub struct ExecutionSession {
    environment: EnvironmentId,
    project: ProjectId,
    open: ExecutionSocket,
    store: ExecutionRunStore,
    subscription: Option<Subscription>,
    plan: Option<Arc<ExecutionPlan>>,
}

impl ExecutionSession {
    pub fn new(environment: EnvironmentId, project: ProjectId, open: ExecutionSocket) -> Self {
        Self { environment, project, open, store: ExecutionRunStore::default(), subscription: None, plan: None }
    }

    fn socket(&self) -> impl Future<Output = Result<Box<dyn WebSocketStream>, String>> + use<> {
        let open = (self.open)(self.environment.clone());
        async move { open.await.map_err(|_| "Cannot connect to execution service.".into()) }
    }

    fn snapshot(&self, id: &ExecutionRunId) -> Result<ExecutionUpdate, String> {
        let state = self.store.get(id).ok_or("Unknown execution.")?;
        if state.connection_state != ConnectionState::Live {
            return Ok(ExecutionUpdate::Connection(state.connection_state));
        }
        let run = state.run.as_ref().ok_or("Missing execution snapshot.")?;
        let plan = self.plan.as_ref().ok_or("Missing prepared plan.")?;
        if run.environment_id != self.environment || run.project_id != self.project
            || run.prepared_plan_id.as_str() != plan.plan_id.as_str() {
            return Err("Execution scope changed.".into());
        }
        Ok(ExecutionUpdate::Snapshot(plan.clone(), Arc::new(run.clone()), state.connection_state))
    }

    async fn subscribe(&mut self, target: wire::ExecutionRunsGetInput) -> Result<ExecutionUpdate, String> {
        let id = target.run_id.clone();
        let mut socket = self.socket().await?;
        let mut sync = ExecutionRunSync::new(target);
        // A failed replacement must not move the active stream's cursor into Reconnecting.
        let mut candidate = ExecutionRunStore::default();
        sync.connect(&mut candidate, socket.as_mut()).await.map_err(|e| e.to_string())?;
        loop {
            let frame = socket.recv().await;
            if sync.on_message(&mut candidate, socket.as_mut(), frame).await.map_err(|e| e.to_string())? {
                break;
            }
        }
        let run = candidate.get(&id).and_then(|s| s.run.as_ref()).ok_or("Execution not found.")?;
        if run.environment_id != self.environment || run.project_id != self.project {
            return Err("Wrong execution scope.".into());
        }
        let plan = if let Some(plan) = self.plan.as_ref().filter(|p| p.plan_id.as_str() == run.prepared_plan_id.as_str()) {
            plan.clone()
        } else {
            let input = ExecutionPlansGetInput {
                project_id: self.project.clone(), plan_id: PlanId::new(run.prepared_plan_id.as_str())?,
            };
            let mut rpc = self.socket().await?;
            let reply: PlanReply = call(rpc.as_mut(), 1, WS_METHOD_EXECUTION_PLANS_GET, input).await?;
            let plan = reply.checked(&self.environment, &self.project)?;
            if plan.plan_id.as_str() != run.prepared_plan_id.as_str() {
                return Err("Wrong prepared plan.".into());
            }
            plan
        };
        if !self.store.apply_snapshot(run.clone()) {
            return Err("Stale or mismatched execution snapshot.".into());
        }
        self.plan = Some(plan);
        let update = self.snapshot(&id)?;
        self.subscription = Some(Subscription { id, sync, socket });
        Ok(update)
    }

    pub async fn execute(&mut self, command: ExecutionCommand) -> Result<ExecutionUpdate, String> {
        use ExecutionCommand::*;
        match command {
            Reconnect(input) => return self.subscribe(input).await,
            Export(id, format) => return match format {
                HistoryFormat::Json => self.store.export_history_json(&id),
                HistoryFormat::Markdown => self.store.export_history_markdown(&id),
            }.map(ExecutionUpdate::History).map_err(|e| e.to_string()),
            _ => {}
        }
        let expected = match &command {
            Pause(input) | Resume(input) | Cancel(input) => Some((input.run_id.clone(), input.expected_revision)),
            Retry(input) => Some((input.run_id.clone(), input.expected_revision)),
            _ => None,
        };
        let mut socket = self.socket().await?;
        let rpc = socket.as_mut();
        let reply: wire::ExecutionRunsStartResult = match command {
            Prepare(input, request_id) => {
                let check: ExecutionPlansCheckResult = call(rpc, 1, WS_METHOD_EXECUTION_PLANS_CHECK, &input).await?;
                if let Some(error) = check.diagnostics.iter().find(|d| d.severity == ParseDiagnosticSeverity::Error) {
                    return Err(error.message.clone());
                }
                if check.graph.is_none() {
                    return Err("Plan validation produced no graph.".into());
                }
                let prepare = ExecutionPlansPrepareInput {
                    project_id: input.project_id, source: input.source, source_thread_id: input.source_thread_id,
                    request_id, expected_roles_revision: check.roles_revision,
                    expected_policy_snapshot: check.policy_snapshot, expected_bindings: check.bindings,
                };
                let reply: PlanReply = call(rpc, 2, WS_METHOD_EXECUTION_PLANS_PREPARE, prepare).await?;
                let plan = reply.checked(&self.environment, &self.project)?;
                self.subscription = None;
                self.plan = Some(plan.clone());
                return Ok(ExecutionUpdate::Prepared(plan));
            }
            Start(input) => call(rpc, 1, wire::WS_METHOD_EXECUTION_RUNS_START, input).await?,
            Pause(input) => call(rpc, 1, wire::WS_METHOD_EXECUTION_RUNS_PAUSE, input).await?,
            Resume(input) => call(rpc, 1, wire::WS_METHOD_EXECUTION_RUNS_RESUME, input).await?,
            Cancel(input) => call(rpc, 1, wire::WS_METHOD_EXECUTION_RUNS_CANCEL, input).await?,
            Retry(input) => call(rpc, 1, wire::WS_METHOD_EXECUTION_RUNS_RETRY_NODE, input).await?,
            Resolve(input) => {
                let reply: wire::ExecutionRunsResolveGateResult = call(rpc, 1, wire::WS_METHOD_EXECUTION_RUNS_RESOLVE_GATE, &input).await?;
                if reply.run_id != input.run_id || reply.resolution.gate_id != input.gate_id
                    || reply.resolution.status != input.status || reply.revision <= input.expected_revision {
                    return Err("Invalid gate resolution.".into());
                }
                return self.subscribe(wire::ExecutionRunsGetInput { project_id: input.project_id, run_id: input.run_id }).await;
            }
            Export(..) | Reconnect(_) => unreachable!(),
        };
        let run = reply.run;
        let id = run.id.clone();
        if run.environment_id != self.environment || run.project_id != self.project
            || expected.is_some_and(|(target, revision)| target != id || run.revision <= revision)
            || self.plan.as_ref().is_none_or(|p| p.plan_id.as_str() != run.prepared_plan_id.as_str())
            || !self.store.apply_snapshot(run) {
            return Err("Stale or mismatched execution response.".into());
        }
        if self.subscription.as_ref().is_some_and(|s| s.id == id) {
            self.snapshot(&id)
        } else {
            // Once start is accepted, a failed subscription must not re-enable Start.
            self.subscription = None;
            let target = wire::ExecutionRunsGetInput { project_id: self.project.clone(), run_id: id.clone() };
            match self.subscribe(target).await {
                Ok(update) => Ok(update),
                Err(error) => {
                    let plan = self.plan.clone().ok_or_else(|| error.clone())?;
                    let run = self.store.get(&id).and_then(|s| s.run.as_ref()).ok_or(error)?;
                    Ok(ExecutionUpdate::Snapshot(plan, Arc::new(run.clone()), ConnectionState::Reconnecting))
                }
            }
        }
    }

    pub async fn drive(
        mut self,
        commands: async_channel::Receiver<ExecutionCommand>,
        updates: async_channel::Sender<(bool, Result<ExecutionUpdate, String>)>,
    ) {
        use futures_util::future::{Either, select};
        loop {
            // Only recv is cancel-safe. Never interrupt an in-progress store update or Ack.
            let event = if let Some(sub) = &mut self.subscription {
                match select(Box::pin(commands.recv()), sub.socket.recv()).await {
                    Either::Left((command, _)) => Either::Left(command),
                    Either::Right((frame, _)) => Either::Right(frame),
                }
            } else {
                Either::Left(commands.recv().await)
            };
            let reply = match event {
                Either::Left(Ok(command)) => (true, self.execute(command).await),
                Either::Left(Err(_)) => break,
                Either::Right(frame) => {
                    let Some(sub) = &mut self.subscription else { break };
                    let changed = sub.sync.on_message(&mut self.store, sub.socket.as_mut(), frame).await;
                    let id = sub.id.clone();
                    let update = match changed {
                        Ok(false) => continue,
                        Ok(true) => self.snapshot(&id),
                        Err(_) => {
                            self.subscription = None;
                            Ok(ExecutionUpdate::Connection(ConnectionState::Reconnecting))
                        }
                    };
                    (false, update)
                }
            };
            if updates.send(reply).await.is_err() { break; }
        }
    }
}

#[derive(Deserialize)]
struct PlanReply {
    plan: Option<ExecutionPlan>,
    #[serde(default)]
    diagnostics: Vec<canicode_protocol::execution_plans::ParseDiagnostic>,
}

impl PlanReply {
    fn checked(self, environment: &EnvironmentId, project: &ProjectId) -> Result<Arc<ExecutionPlan>, String> {
        let mut plan = self.plan.ok_or_else(|| self.diagnostics.into_iter().next()
            .map_or_else(|| "Prepared plan not found.".to_string(), |d| d.message))?;
        if &plan.compiled.plan.environment_id != environment || &plan.compiled.plan.project_id != project {
            return Err("Wrong prepared plan scope.".into());
        }
        // Legacy plans carry barriers in source, not DAG layers. Without phase
        // headers the scheduler groups threads by declared wave (default zero).
        if plan.compiled.declared_phases.is_empty() {
            let (scan, headers) = canicode_plan::scan::scan_plan_with_headers(&plan.source);
            if plan.compiled.external_gates.is_empty() {
                plan.compiled.external_gates = headers.external_gates;
            }
            plan.compiled.declared_phases = headers.declared_phases;
            if plan.compiled.declared_phases.is_empty() {
                let declared: BTreeMap<_, _> = scan.document.threads.iter()
                    .filter_map(|t| t.declared_wave.map(|wave| (t.id.as_str(), wave)))
                    .collect();
                let mut waves = BTreeMap::<_, Vec<_>>::new();
                for thread in &plan.compiled.plan.threads {
                    let wave = declared.get(thread.id.as_str()).copied().unwrap_or(0);
                    waves.entry(wave).or_default().push(thread.id.to_string());
                }
                plan.compiled.declared_phases = waves.into_iter().enumerate()
                    .map(|(ordinal, (wave, thread_ids))| DeclaredPhase {
                        phase_id: format!("wave-{wave}"),
                        ordinal,
                        label: format!("Wave {wave}"),
                        thread_ids,
                    })
                    .collect();
            }
            plan.compiled.validate()?;
        }
        Ok(Arc::new(plan))
    }
}

async fn call<T: serde::de::DeserializeOwned>(
    socket: &mut dyn WebSocketStream, id: i64, method: &'static str, input: impl Serialize,
) -> Result<T, String> {
    let request = RpcFromClient::Request {
        id: RpcRequestId::Number(id), tag: method.into(),
        payload: serde_json::to_value(input).map_err(|e| e.to_string())?,
        headers: Vec::new(), is_notification: None, discard: None, trace_id: None, span_id: None, sampled: None,
    };
    let text = serde_json::to_string(&request).map_err(|e| e.to_string())?;
    socket.send(WebSocketMessage::Text(text)).await.map_err(|e| e.to_string())?;
    loop {
        let frame: RpcFromServer = match socket.recv().await {
            Some(Ok(WebSocketMessage::Text(text))) => serde_json::from_str(&text),
            Some(Ok(WebSocketMessage::Binary(bytes))) => serde_json::from_slice(&bytes),
            _ => return Err(format!("{method}: connection closed")),
        }.map_err(|e| e.to_string())?;
        match frame {
            RpcFromServer::Pong {} => continue,
            RpcFromServer::Exit { request_id, exit: RpcExit::Success { value } } if request_id == RpcRequestId::Number(id) =>
                return serde_json::from_value(value).map_err(|e| format!("{method}: {e}")),
            _ => return Err(format!("{method} failed. Check permissions and refresh the execution.")),
        }
    }
}
