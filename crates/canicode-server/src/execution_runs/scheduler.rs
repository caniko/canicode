#![forbid(unsafe_code)]

//! Revision-fenced phase scheduler. Only a current review receipt and the declared
//! external approvals can release a node. Failures close admission before stop RPCs.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::future::{Future, poll_fn};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Weak};
use std::task::ready;
use std::time::Duration;

use async_trait::async_trait;
use canicode_plan::compile::render_task;
use canicode_plan::scan::scan_plan_with_headers;
use canicode_plan::scheduler_state::WatchdogAction;
use canicode_plan::scheduler_state::phase_barrier::{
    PhaseBarrierState, PhaseNodeStatus, select_next_dispatchable_nodes,
};
use canicode_protocol::execution_plans::{
    BindingCheckResult, CompiledExecutionPlan, CompiledRunPlan, CompiledThread, DeclaredPhase,
    RepoAccessMode, RepoScopedPath, RepositoryBinding,
};
use canicode_protocol::execution_runs::{
    ApprovalReceipt, ExecutionRun, ExecutionRunNodeState as Node, ExecutionRunsCancelResult,
    ExecutionRunsEventsResult, ExecutionRunsGetResult, ExecutionRunsPauseResult,
    ExecutionRunsResumeResult, ExecutionRunsRetryNodeResult, ExecutionRunsStartResult,
    ExternalGateResolution, PhaseRuntimeStatus as Phase, VerificationCommandRecord,
};
use canicode_protocol::p5::{
    BoundTargetV1, ExecutionBinding, ExecutionEvidenceState, ExecutionMaxConcurrency,
    ExecutionNodeStatus, ExecutionOutcome, ExecutionRunStatus, ExecutionRunSummary,
    ExecutionRunsCancelInput, ExecutionRunsEventsInput, ExecutionRunsGetInput,
    ExecutionRunsListInput, ExecutionRunsListResult, ExecutionRunsPauseInput,
    ExecutionRunsResumeInput, ExecutionRunsRetryNodeInput, ExecutionRunsStartInput, FixCyclesUsed,
    ObservedTargetV1, RequestedTargetV1, TARGET_VERSION_V1, WireEffortLevel,
};
use canicode_protocol::primitives::{
    CanonicalAbsPath, ExecutionRunId, GitCommitSha, IsoDateTime, PlanId, PlanThreadId,
    ProjectId as ProtocolProjectId, RelativeGrantPath, Sha256Hex, StrictNonEmptyString,
    StrictSingleLineId, ThreadId,
};
use chrono::Utc;
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::sync::{Mutex, Notify, broadcast};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use tracing::Instrument;
use uuid::Uuid;

use crate::capabilities::evidence_repo::{
    CompletionVerificationInput, EvidenceRepoError, InvocationRepository, InvocationScope,
    ReserveInvocationInput, StartingTransitionInput, TerminalCommitInput,
};
use crate::capabilities::resolver::execution_runs_v1_enabled;
use crate::execution_plans::convert::{proto_budget_to_plan, proto_compiled_to_plan};
use crate::execution_plans::repository::{ExecutionPlansRepoError, ExecutionPlansRepository};
use crate::execution_plans::routing::{ExecutionPlanRouting, RoutingError};
use crate::execution_plans::service::ProjectLookup;
use crate::execution_runs::base_ref_assembler::{
    BaseRefAssembler, BaseRefError, assemble_multi_repo_base_refs, validate_bound_repositories,
    worktree_manager::{ProvisionedNodeWorktrees, WorktreeManager},
};
use crate::execution_runs::context_watchdog::ContextWatchdog;
use crate::execution_runs::external_gates::gate_satisfied;
use crate::execution_runs::git::{
    ExecutionGit, GitRunOptions, MAX_DIFF_BYTES, PrivateRefCommitError, is_valid_ref_component,
    thread_segment,
};
use crate::execution_runs::owned_diff_verifier::{
    OwnedDiffInput, OwnedDiffOutput, OwnedDiffVerifier, verify_multi_repo_owned_diffs,
};
use crate::execution_runs::repository::{
    CreateRunAtomicInput, ExecutionRunConflictReason, ExecutionRunsRepoError,
    ExecutionRunsRepository, ReceiptInvalidation, ReplayResult, RunBindings, StoredRunInputs,
    TransitionMutations, pending_node_state,
};
use crate::execution_runs::review_coordinator::{
    FixCycleDecisionKind, ReviewCoordinator, ReviewCoordinatorError, ReviewRequest,
    ReviewerEvidence,
    approval_receipt::{ReviewCandidate, validate_receipt_current},
    derive_reviewer_identity_for_attempt,
};
use crate::traits::{OscStatusKind, OscStatusSink, OscStatusUpdate, RunId, TraitError};

#[derive(Debug, Error)]
pub enum SchedulerError {
    #[error("execution runs feature is disabled (requires CANICODE_EXECUTION_RUNS=1)")]
    FeatureDisabled,
    #[error("invalid execution run request: {0}")]
    Invalid(String),
    #[error("execution run conflict: {0:?}")]
    Conflict(ExecutionRunConflictReason),
    #[error("execution run not found: {0}")]
    NotFound(String),
    #[error("afterRevision {requested} is ahead of current revision {current}")]
    FutureRevision { requested: u64, current: u64 },
    #[error("missing revision delta between afterRevision {requested} and current revision {current} (first missing: {missing})")]
    RevisionGap {
        requested: u64,
        current: u64,
        missing: u64,
    },
    #[error("scheduler failure: {0}")]
    Failed(String),
    #[error("base ref assembly error: {0}")]
    BaseRef(#[from] BaseRefError),
    #[error("private ref commit error: {0}")]
    PrivateRefCommit(#[from] PrivateRefCommitError),
    #[error("review coordinator error: {0}")]
    Review(#[from] ReviewCoordinatorError),
    #[error("routing error: {0}")]
    Routing(#[from] RoutingError),
    #[error("plans repo error: {0}")]
    PlansRepo(#[from] ExecutionPlansRepoError),
    #[error("runs repo error: {0}")]
    RunsRepo(ExecutionRunsRepoError),
    #[error("evidence repo error: {0}")]
    Evidence(#[from] EvidenceRepoError),
    #[error("trait error: {0}")]
    Trait(#[from] TraitError),
}

impl From<ExecutionRunsRepoError> for SchedulerError {
    fn from(err: ExecutionRunsRepoError) -> Self {
        match err {
            ExecutionRunsRepoError::Conflict(r) => Self::Conflict(r),
            ExecutionRunsRepoError::NotFound(id) => Self::NotFound(id),
            ExecutionRunsRepoError::FutureRevision { requested, current } => {
                Self::FutureRevision { requested, current }
            }
            ExecutionRunsRepoError::RevisionGap {
                requested,
                current,
                missing,
            } => Self::RevisionGap {
                requested,
                current,
                missing,
            },
            other => Self::RunsRepo(other),
        }
    }
}

#[derive(Clone, Debug)]
pub struct WorkerLaunchRequest {
    pub run_id: ExecutionRunId,
    pub project_id: ProtocolProjectId,
    pub plan_thread_id: PlanThreadId,
    pub runtime_thread_id: ThreadId,
    pub thread: CompiledThread,
    pub base_sha: String,
    pub workspace_root: PathBuf,
    pub existing_worktree_path: Option<PathBuf>,
    pub repo_worktrees: BTreeMap<String, String>,
    pub repo_bindings: BTreeMap<String, ExecutionBinding>,
    pub binding: ExecutionBinding,
    pub task_prompt: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkerTurnStatus {
    Completed,
    Interrupted,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug)]
pub struct WorkerTurnOutcome {
    pub status: WorkerTurnStatus,
    pub worktree_path: PathBuf,
    pub tokens_used: u64,
    pub compaction_warning: bool,
    pub assistant_output: Option<String>,
    pub test_output: String,
    pub observed_target: Option<ObservedTargetV1>,
}

/// Zero-projection worker execution runtime boundary consumed by [`ExecutionRunScheduler`].
#[async_trait]
pub trait ExecutionWorkerRuntime: Send + Sync {
    async fn run_worker_turn(
        &self,
        request: WorkerLaunchRequest,
    ) -> Result<WorkerTurnOutcome, TraitError>;

    async fn stop_worker(&self, thread_id: &ThreadId) -> Result<(), TraitError>;

    /// Local launch registry, queried only under the dispatch fence. Without a registry
    /// the scheduler must treat an ambiguous provider result as potentially live.
    fn live_turn(&self, _thread_id: &ThreadId) -> Option<bool> {
        None
    }

    /// Covers both worker and reviewer IDs. Acknowledging a signal is not proof of exit.
    async fn interrupt_and_confirm(&self, thread_id: &ThreadId) -> Result<(), TraitError> {
        self.stop_worker(thread_id).await?;
        Err(TraitError::Unavailable(
            "runtime cannot confirm termination".into(),
        ))
    }

    /// Records from the adapter's command runner, never inferred from assistant text.
    async fn verification_records(
        &self,
        _thread_id: &ThreadId,
    ) -> Result<Vec<VerificationCommandRecord>, TraitError> {
        Err(TraitError::Unavailable(
            "missing command verification records".into(),
        ))
    }
}

fn now_iso() -> IsoDateTime {
    IsoDateTime::new(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .expect("RFC3339 timestamp valid")
}

fn is_terminal_run(status: ExecutionRunStatus) -> bool {
    !matches!(status, ExecutionRunStatus::Running | ExecutionRunStatus::Paused)
}

fn is_active_node(status: ExecutionNodeStatus) -> bool {
    !matches!(
        status,
        ExecutionNodeStatus::Pending
            | ExecutionNodeStatus::Blocked
            | ExecutionNodeStatus::Passed
            | ExecutionNodeStatus::Failed
            | ExecutionNodeStatus::Cancelled
    )
}

fn may_have_live_turn(status: ExecutionNodeStatus) -> bool {
    matches!(
        status,
        ExecutionNodeStatus::Running | ExecutionNodeStatus::Fixing | ExecutionNodeStatus::Reviewing
    )
}

fn cancelled_node(state: &Node, stopped: bool, at: &IsoDateTime) -> Node {
    let mut next = state.clone();
    if stopped {
        next.node.status = ExecutionNodeStatus::Cancelled;
        next.node.completed_at = Some(at.clone());
        next.node.blocking_reason = None;
    } else {
        next.node.status = ExecutionNodeStatus::Blocked;
        next.node.completed_at = None;
        next.node.blocking_reason = Some("Worker stop not confirmed.".into());
    }
    next
}

pub fn osc_scope_id(run_id: &ExecutionRunId) -> String {
    format!("execution-run:{}", run_id.as_str())
}

/// Emits structured OSC 7501 status updates reflecting run state transitions.
/// NEVER includes raw plan Markdown, owned file paths, or handoff text.
pub fn emit_osc_run_status(sink: &dyn OscStatusSink, run: &ExecutionRun) {
    let scope_id = osc_scope_id(&run.id);
    let total = run.nodes.len().max(1);
    let passed = run
        .nodes
        .values()
        .filter(|n| n.node.status == ExecutionNodeStatus::Passed)
        .count();
    let pct = ((passed * 100) / total).min(100) as u8;
    let has_handoff = run
        .nodes
        .values()
        .any(|n| n.node.status == ExecutionNodeStatus::Handoff);

    match run.status {
        ExecutionRunStatus::Running => {
            let (kind, msg) = if has_handoff {
                (
                    OscStatusKind::Attention,
                    format!("handoff ({passed}/{total} passed)"),
                )
            } else if passed > 0 {
                (
                    OscStatusKind::Progress,
                    format!("progress ({passed}/{total} passed)"),
                )
            } else {
                (
                    OscStatusKind::Running,
                    format!("running ({passed}/{total} passed)"),
                )
            };
            sink.emit_status(OscStatusUpdate {
                scope_id,
                run_id: Some(RunId::new(run.id.as_str())),
                kind,
                progress_percent: Some(pct),
                message: Some(msg),
            });
        }
        ExecutionRunStatus::Paused => {
            sink.emit_status(OscStatusUpdate {
                scope_id,
                run_id: Some(RunId::new(run.id.as_str())),
                kind: OscStatusKind::Attention,
                progress_percent: Some(pct),
                message: Some(format!("paused ({passed}/{total} passed)")),
            });
        }
        ExecutionRunStatus::Failed => {
            sink.emit_status(OscStatusUpdate {
                scope_id,
                run_id: Some(RunId::new(run.id.as_str())),
                kind: OscStatusKind::Error,
                progress_percent: Some(pct),
                message: Some(format!("failed ({passed}/{total} passed)")),
            });
        }
        ExecutionRunStatus::Completed => {
            sink.emit_status(OscStatusUpdate {
                scope_id: scope_id.clone(),
                run_id: Some(RunId::new(run.id.as_str())),
                kind: OscStatusKind::Idle,
                progress_percent: Some(100),
                message: Some(format!("completed ({passed}/{total} passed)")),
            });
            sink.clear_status(&scope_id);
        }
        ExecutionRunStatus::Cancelled => {
            sink.emit_status(OscStatusUpdate {
                scope_id: scope_id.clone(),
                run_id: Some(RunId::new(run.id.as_str())),
                kind: OscStatusKind::Idle,
                progress_percent: None,
                message: Some("cancelled".to_owned()),
            });
            sink.clear_status(&scope_id);
        }
    }
}

type NodeTaskKey = (String, String, u64);
type Dispatches = HashMap<String, Admission>;

#[derive(Default)]
struct Admission {
    token: CancellationToken,
    in_flight: BTreeSet<PlanThreadId>,
}

#[derive(Default)]
struct SchedulerControl {
    write_lock: Mutex<Dispatches>,
    active_tasks: Mutex<HashMap<NodeTaskKey, JoinHandle<()>>>,
    state_changed: Notify,
}

// Every Storage clone uses the same dedicated SQLite writer. A second scheduler
// must close the original scheduler's admission fence, including suspended binds.
fn control_for(repo: &ExecutionRunsRepository) -> Arc<SchedulerControl> {
    type Controls = HashMap<std::thread::ThreadId, Weak<SchedulerControl>>;
    static CONTROLS: LazyLock<std::sync::Mutex<Controls>> = LazyLock::new(Default::default);
    let mut controls = CONTROLS.lock().unwrap_or_else(|e| e.into_inner());
    controls.retain(|_, control| control.strong_count() != 0);
    let slot = controls
        .entry(repo.storage().writer_thread_id())
        .or_default();
    slot.upgrade().unwrap_or_else(|| {
        let control = Arc::new(SchedulerControl::default());
        *slot = Arc::downgrade(&control);
        control
    })
}

pub struct RunEventsReplay {
    pub current_revision: u64,
    pub events: Vec<ExecutionRunsEventsResult>,
}

struct SchedulerInner {
    runs_repo: ExecutionRunsRepository,
    plans_repo: ExecutionPlansRepository,
    projects: Arc<dyn ProjectLookup>,
    routing: Arc<ExecutionPlanRouting>,
    invocations: InvocationRepository,
    review_coordinator: Arc<ReviewCoordinator>,
    worker_runtime: Arc<dyn ExecutionWorkerRuntime>,
    osc_sink: Arc<dyn OscStatusSink>,
    worktrees: WorktreeManager,
    live_tx: broadcast::Sender<ExecutionRunsEventsResult>,
    enabled_override: Option<bool>,
    auto_drive: bool,
}

/// P5.3 Execution Run Scheduler.
///
/// Method-metrics-only tracing spans:
/// - `executionRuns.start`
/// - `executionRuns.get`
/// - `executionRuns.list`
/// - `executionRuns.pause`
/// - `executionRuns.resume`
/// - `executionRuns.cancel`
/// - `executionRuns.retryNode`
/// - `executionRuns.events`
#[derive(Clone)]
pub struct ExecutionRunScheduler {
    inner: Arc<SchedulerInner>,
    control: Arc<SchedulerControl>,
}

impl ExecutionRunScheduler {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        runs_repo: ExecutionRunsRepository,
        plans_repo: ExecutionPlansRepository,
        projects: Arc<dyn ProjectLookup>,
        routing: Arc<ExecutionPlanRouting>,
        invocations: InvocationRepository,
        review_coordinator: Arc<ReviewCoordinator>,
        worker_runtime: Arc<dyn ExecutionWorkerRuntime>,
        osc_sink: Arc<dyn OscStatusSink>,
    ) -> Self {
        let (live_tx, _) = broadcast::channel(256);
        let root = runs_repo
            .storage()
            .db_path()
            .and_then(|path| path.parent())
            .map(|dir| dir.join("execution-worktrees"))
            .unwrap_or_else(|| std::env::temp_dir().join(format!("canicode-{}", Uuid::new_v4())));
        Self {
            control: control_for(&runs_repo),
            inner: Arc::new(SchedulerInner {
                runs_repo,
                plans_repo,
                projects,
                routing,
                invocations,
                review_coordinator,
                worker_runtime,
                osc_sink,
                worktrees: WorktreeManager::new(root),
                live_tx,
                enabled_override: None,
                auto_drive: true,
            }),
        }
    }

    /// Overrides the root directory used to provision execution-run worktrees.
    pub fn with_worktree_root(mut self, root: PathBuf) -> Self {
        Arc::get_mut(&mut self.inner)
            .expect("builder called before cloning scheduler")
            .worktrees = WorktreeManager::new(root);
        self
    }

    #[cfg(test)]
    pub(super) fn with_enabled_override(mut self, enabled: bool) -> Self {
        Arc::get_mut(&mut self.inner)
            .expect("builder called before cloning scheduler")
            .enabled_override = Some(enabled);
        self
    }

    /// Controls whether ready `Assembling` nodes are automatically spawned onto Tokio tasks
    /// (default `true`). Tests needing deterministic step-by-step control may pass `false`.
    #[cfg(test)]
    pub(super) fn with_auto_drive(mut self, auto_drive: bool) -> Self {
        Arc::get_mut(&mut self.inner)
            .expect("builder called before cloning scheduler")
            .auto_drive = auto_drive;
        self
    }

    /// Returns `true` ONLY when `CANICODE_EXECUTION_RUNS=1` (or explicit test override).
    pub fn is_enabled(&self) -> bool {
        self.inner
            .enabled_override
            .unwrap_or_else(execution_runs_v1_enabled)
    }

    pub fn repository(&self) -> &ExecutionRunsRepository {
        &self.inner.runs_repo
    }

    /// Subscribes to live Option B revision delta broadcasts (`ExecutionRunsEventsResult`).
    pub fn subscribe_live_events(&self) -> broadcast::Receiver<ExecutionRunsEventsResult> {
        self.inner.live_tx.subscribe()
    }

    /// Wait for currently scheduled attempts, including any successors they dispatch.
    /// A quiescent run can still be paused, halted, or awaiting a gate.
    pub async fn wait_for_run_quiescent(&self, run_id: &ExecutionRunId) {
        loop {
            let changed = self.control.state_changed.notified();
            if !self
                .control
                .active_tasks
                .lock()
                .await
                .keys()
                .any(|(rid, _, _)| rid == run_id.as_str())
            {
                return;
            }
            changed.await;
        }
    }

    async fn lock_running(
        &self,
        project_id: &ProtocolProjectId,
        run_id: &ExecutionRunId,
        plan: &CompiledRunPlan,
        node: &Node,
    ) -> Result<tokio::sync::MutexGuard<'_, Dispatches>, SchedulerError> {
        loop {
            let changed = self.control.state_changed.notified();
            let guard = self.control.write_lock.lock().await;
            let run = self.snapshot(project_id, run_id).await?;
            check_active(&run, node)?;
            let id = &node.node.plan_thread_id;
            if !gates_ready(plan, &run.external_gates, id.as_str()) {
                // Keep the verified candidate and its task parked before naming a reviewer.
                // A gate resolution wakes it; reboot treats it as an interrupted attempt.
                let previous = run.nodes.get(id).ok_or_else(stale)?;
                if previous.node.blocking_reason.is_none() {
                    let mut waiting = previous.clone();
                    waiting.node.blocking_reason = Some("Awaiting external approval.".into());
                    let mut changes = mutations(&run);
                    changes.changed_nodes.push(waiting);
                    self.commit(&run, changes).await?;
                }
            } else if run.status == ExecutionRunStatus::Running {
                let phase = active_phase(&run, plan)?;
                if !phase
                    .thread_ids
                    .iter()
                    .any(|id| id == node.node.plan_thread_id.as_str())
                {
                    return Err(SchedulerError::Conflict(ExecutionRunConflictReason::Phase));
                }
                for thread in &plan.plan.threads {
                    let state = run.nodes.get(&thread.id).ok_or_else(stale)?;
                    if state.node.status == ExecutionNodeStatus::Passed {
                        let receipt = run
                            .approval_receipts
                            .iter()
                            .find(|r| r.valid && r.thread_id == thread.id.as_str());
                        if !gates_ready(plan, &run.external_gates, thread.id.as_str())
                            || match receipt {
                                Some(r) => {
                                    !receipt_current(
                                        &run,
                                        plan,
                                        thread,
                                        state,
                                        r,
                                    )
                                    .await
                                }
                                None => true,
                            }
                        {
                            return Err(failed("Earlier approval is no longer current"));
                        }
                    }
                }
                let mut changes = mutations(&run);
                changes.changed_nodes.push(node.clone());
                self.commit(&run, changes).await?;
                return Ok(guard);
            }
            drop(guard);
            changed.await;
        }
    }

    async fn dispatch_guard(
        &self,
        run: &ExecutionRun,
        node: &Node,
        checked_epoch: Option<u64>,
    ) -> Result<(tokio::sync::MutexGuard<'_, Dispatches>, u64), SchedulerError> {
        let guard = self.control.write_lock.lock().await;
        // Repository transitions can also originate outside a scheduler instance.
        let epoch = self.inner.runs_repo.storage().write_epoch();
        if checked_epoch != Some(epoch) {
            let current = self.snapshot(&run.project_id, &run.id).await?;
            check_active(&current, node)?;
        }
        Ok((guard, epoch))
    }

    // ReviewCoordinator awaits binding and policy before actually launching. Fence every
    // poll, not just creation of the future, without holding the writer over provider I/O.
    async fn dispatch<F: Future>(
        &self,
        run: &ExecutionRun,
        node: &Node,
        token: CancellationToken,
        future: F,
        terminated: impl Fn(&F::Output) -> bool,
    ) -> Result<F::Output, SchedulerError> {
        let mut future = std::pin::pin!(future);
        let run_id = &run.id;
        let thread = &node.node.plan_thread_id;
        let mut lock = std::pin::pin!(self.dispatch_guard(run, node, None));
        let fenced = poll_fn(|cx| {
            let (mut guard, epoch) = ready!(lock.as_mut().poll(cx))?;
            lock.set(self.dispatch_guard(run, node, Some(epoch)));
            if token.is_cancelled() {
                return std::task::Poll::Ready(Err(stale()));
            }
            let Some(open) = guard.get_mut(run_id.as_str()) else {
                return std::task::Poll::Ready(Err(stale()));
            };
            let result = future.as_mut().poll(cx);
            // A transport failure can complete this future without stopping its child.
            let live = node.node.reviewer_thread_id.as_ref()
                .or(node.node.runtime_thread_id.as_ref())
                .and_then(|id| self.inner.worker_runtime.live_turn(id))
                .unwrap_or_else(|| !matches!(&result, std::task::Poll::Ready(out) if terminated(out)));
            if !live {
                open.in_flight.remove(thread);
            } else if !open.in_flight.contains(thread) {
                open.in_flight.insert(thread.clone());
            }
            result.map(Ok)
        });
        tokio::select! {
            biased;
            _ = token.cancelled() => Err(stale()),
            result = fenced => result,
        }
    }

    fn spawn_assembling_nodes<'a>(
        &'a self,
        project_id: &'a ProtocolProjectId,
        run: &'a ExecutionRun,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            if !self.inner.auto_drive || run.status != ExecutionRunStatus::Running {
                return;
            }
            if !run
                .nodes
                .values()
                .any(|n| n.node.status == ExecutionNodeStatus::Assembling)
            {
                return;
            }
            let mut tasks = self.control.active_tasks.lock().await;
            // Prune finished handles (e.g., if a task panicked before cleanup).
            tasks.retain(|_, handle| !handle.is_finished());

            for node in run
                .nodes
                .values()
                .map(|n| &n.node)
                .filter(|n| n.status == ExecutionNodeStatus::Assembling)
            {
                let plan_thread_id = &node.plan_thread_id;
                let attempt = node.attempt;
                let key: NodeTaskKey = (
                    run.id.as_str().to_owned(),
                    plan_thread_id.as_str().to_owned(),
                    attempt,
                );
                if tasks.contains_key(&key) {
                    continue;
                }
                let sched = self.clone();
                let pid = project_id.clone();
                let rid = run.id.clone();
                let tid = plan_thread_id.clone();
                let cleanup_key = key.clone();
                let handle = tokio::spawn(async move {
                    if let Err(err) = sched.execute_node(&pid, &rid, &tid, attempt).await
                        && !matches!(err, SchedulerError::Conflict(_))
                    {
                        tracing::error!("execution run halt could not be persisted");
                    }
                    sched.control.active_tasks.lock().await.remove(&cleanup_key);
                    sched.control.state_changed.notify_waiters();
                });
                tasks.insert(key, handle);
            }
        })
    }

    async fn abort_run_tasks(&self, run_id: &ExecutionRunId, except: Option<&PlanThreadId>) {
        let rid = run_id.as_str().to_owned();
        let handles: Vec<JoinHandle<()>> = {
            let mut map = self.control.active_tasks.lock().await;
            let keys: Vec<NodeTaskKey> = map
                .keys()
                .filter(|(r, t, _)| r == &rid && except.is_none_or(|id| id.as_str() != t))
                .cloned()
                .collect();
            keys.into_iter().filter_map(|k| map.remove(&k)).collect()
        };
        for handle in handles {
            handle.abort();
            let _ = handle.await;
        }
        self.control.state_changed.notify_waiters();
    }

    fn ensure_enabled(&self) -> Result<(), SchedulerError> {
        if self.is_enabled() {
            Ok(())
        } else {
            Err(SchedulerError::FeatureDisabled)
        }
    }

    async fn verify_plan_live_bindings(
        &self,
        plan: &CompiledExecutionPlan,
        selected: &[CompiledThread],
    ) -> Result<(), SchedulerError> {
        let defaults = self
            .inner
            .plans_repo
            .get_role_defaults(&plan.project_id)
            .await?;
        if defaults.roles_revision != plan.roles_revision {
            return Err(SchedulerError::Failed(
                "Execution plan roles revision changed.".to_owned(),
            ));
        }
        let bindings: Vec<BindingCheckResult> = selected
            .iter()
            .map(|t| BindingCheckResult {
                thread_id: t.id.clone(),
                run: t.run.clone(),
                review: t.review.clone(),
            })
            .collect();
        let checked = self
            .inner
            .routing
            .check_bindings_with_options(
                &plan.project_id,
                &bindings,
                true,
            )
            .await?;
        if checked.policy_snapshot != plan.policy_snapshot
            || !checked.diagnostics.is_empty()
            || checked.results != bindings
        {
            return Err(SchedulerError::Failed(
                checked
                    .diagnostics
                    .first()
                    .map(|d| d.message.clone())
                    .unwrap_or_else(|| "Execution plan bindings or policy changed.".to_owned()),
            ));
        }
        Ok(())
    }

    /// 1. `executionRuns.start`
    pub async fn start(
        &self,
        input: ExecutionRunsStartInput,
    ) -> Result<ExecutionRunsStartResult, SchedulerError> {
        let span = tracing::info_span!(
            "executionRuns.start",
            rpc.method = "executionRuns.start",
            outcome = tracing::field::Empty,
            max_concurrency = u64::from(input.max_concurrency.get()),
            node_count = tracing::field::Empty,
            revision = tracing::field::Empty,
        );
        let res = self.start_inner(input).instrument(span.clone()).await;
        match &res {
            Ok(out) => {
                span.record("outcome", "ok");
                span.record("node_count", out.run.nodes.len() as u64);
                span.record("revision", out.run.revision);
            }
            Err(_) => {
                span.record("outcome", "error");
            }
        }
        res
    }

    async fn start_inner(
        &self,
        input: ExecutionRunsStartInput,
    ) -> Result<ExecutionRunsStartResult, SchedulerError> {
        self.ensure_enabled()?;

        let plan_id = PlanId::new(input.prepared_plan_id.as_str())
            .map_err(|e| SchedulerError::Invalid(e.to_owned()))?;
        let Some(prepared) = self
            .inner
            .plans_repo
            .get_prepared(&input.project_id, &plan_id)
            .await?
        else {
            return Err(SchedulerError::NotFound(format!(
                "prepared plan {}",
                input.prepared_plan_id.as_str()
            )));
        };
        let Some(project) = self.inner.projects.get_project(&input.project_id).await? else {
            return Err(SchedulerError::NotFound(format!(
                "project {}",
                input.project_id.as_str()
            )));
        };
        if project.deleted_at.is_some() {
            return Err(SchedulerError::NotFound(format!(
                "project {}",
                input.project_id.as_str()
            )));
        }

        let compiled = prepared.compiled;
        if compiled.project_id != input.project_id {
            return Err(SchedulerError::Invalid(
                "prepared plan does not belong to project".to_owned(),
            ));
        }
        if input.expected_roles_revision != compiled.roles_revision
            || input.expected_policy_snapshot != compiled.policy_snapshot
        {
            return Err(SchedulerError::Failed(
                "Prepared plan resolution changed.".to_owned(),
            ));
        }

        // Validate live bindings & linked-worktree reviewer compatibility BEFORE creating run.
        self.verify_plan_live_bindings(&compiled, &compiled.threads)
            .await?;

        let canonical_ws = std::fs::canonicalize(&project.workspace_root).map_err(|e| {
            SchedulerError::Invalid(format!("cannot canonicalize workspace root: {e}"))
        })?;
        let workspace_root = CanonicalAbsPath::new(
            canonical_ws
                .into_os_string()
                .into_string()
                .map_err(|_| failed("Invalid workspace path"))?,
        )
        .map_err(|e| SchedulerError::Invalid(e.to_owned()))?;
        let run_id = ExecutionRunId::new(Uuid::new_v4().to_string()).expect("uuid valid");
        let (bindings, root_sha) = run_bindings(
            &self.inner.runs_repo,
            &prepared.source,
            &compiled,
            &run_id,
            &workspace_root,
            project.workspace_root,
            input.base_branch_ref.as_str(),
        )
        .await?;

        let request_hash = compute_start_request_hash(
            input.prepared_plan_id.as_str(),
            input.base_branch_ref.as_str(),
            input.max_concurrency,
        );
        let created_at = now_iso();

        let guard = self.control.write_lock.lock().await;
        let created = self
            .inner
            .runs_repo
            .create_run_with_inputs(
                CreateRunAtomicInput {
                    project_id: input.project_id.clone(),
                    run_id,
                    request_id: input.request_id,
                    request_hash,
                    environment_id: compiled.environment_id.clone(),
                    prepared_plan_id: input.prepared_plan_id,
                    base_branch_ref: input.base_branch_ref,
                    max_concurrency: input.max_concurrency,
                    compiled,
                    root_sha,
                    workspace_root,
                    created_at,
                },
                bindings,
            )
            .await?;
        let run = self.snapshot(&input.project_id, &created.run.id).await?;
        if !created.created {
            return Ok(ExecutionRunsStartResult { run });
        }
        let inputs = self.inputs(&run.id).await?;
        let mut changes = mutations(&run);
        changes.audit_events.push((
            "frontier.dispatched".into(),
            serde_json::json!({"revision": 1}),
        ));
        let run = self
            .advance(guard, run, &inputs.record.compiled, changes, None)
            .await?;
        Ok(ExecutionRunsStartResult { run })
    }

    /// 2. `executionRuns.get`
    pub async fn get(
        &self,
        input: ExecutionRunsGetInput,
    ) -> Result<ExecutionRunsGetResult, SchedulerError> {
        let span = tracing::info_span!(
            "executionRuns.get",
            rpc.method = "executionRuns.get",
            outcome = tracing::field::Empty,
            found = tracing::field::Empty,
        );
        self.ensure_enabled()?;
        let run = self
            .inner
            .runs_repo
            .get_run_snapshot(&input.project_id, &input.run_id)
            .instrument(span.clone())
            .await?;
        span.record("outcome", "ok");
        span.record("found", run.is_some());
        Ok(ExecutionRunsGetResult { run })
    }

    /// 3. `executionRuns.list`
    pub async fn list(
        &self,
        input: ExecutionRunsListInput,
    ) -> Result<ExecutionRunsListResult, SchedulerError> {
        let span = tracing::info_span!(
            "executionRuns.list",
            rpc.method = "executionRuns.list",
            outcome = tracing::field::Empty,
            page_count = tracing::field::Empty,
        );
        self.ensure_enabled()?;
        let out = self
            .inner
            .runs_repo
            .list_runs(&input.project_id, input.cursor, input.limit)
            .instrument(span.clone())
            .await?;
        span.record("outcome", "ok");
        span.record("page_count", out.runs.len() as u64);
        Ok(out)
    }

    /// 4. `executionRuns.pause`
    pub async fn pause(
        &self,
        input: ExecutionRunsPauseInput,
    ) -> Result<ExecutionRunsPauseResult, SchedulerError> {
        let span = tracing::info_span!(
            "executionRuns.pause",
            rpc.method = "executionRuns.pause",
            outcome = tracing::field::Empty,
            expected_revision = input.expected_revision,
            new_revision = tracing::field::Empty,
        );
        let res = self.pause_inner(input).instrument(span.clone()).await;
        match &res {
            Ok(out) => {
                span.record("outcome", "ok");
                span.record("new_revision", out.run.revision);
            }
            Err(_) => {
                span.record("outcome", "error");
            }
        }
        res
    }

    async fn pause_inner(
        &self,
        input: ExecutionRunsPauseInput,
    ) -> Result<ExecutionRunsPauseResult, SchedulerError> {
        self.ensure_enabled()?;
        let _guard = self.control.write_lock.lock().await;
        let run = self
            .checked_run(&input.project_id, &input.run_id, input.expected_revision)
            .await?;
        if is_terminal_run(run.status) || halted(&run) {
            return Err(stale());
        }
        let mut changes = mutations(&run);
        changes.next_status = ExecutionRunStatus::Paused;
        changes.audit_events.push((
            "run.paused".into(),
            serde_json::json!({"expectedRevision": run.revision}),
        ));
        Ok(ExecutionRunsPauseResult {
            run: self.commit(&run, changes).await?,
        })
    }

    /// 5. `executionRuns.resume`
    pub async fn resume(
        &self,
        input: ExecutionRunsResumeInput,
    ) -> Result<ExecutionRunsResumeResult, SchedulerError> {
        let span = tracing::info_span!(
            "executionRuns.resume",
            rpc.method = "executionRuns.resume",
            outcome = tracing::field::Empty,
            expected_revision = input.expected_revision,
            new_revision = tracing::field::Empty,
        );
        let res = self.resume_inner(input).instrument(span.clone()).await;
        match &res {
            Ok(out) => {
                span.record("outcome", "ok");
                span.record("new_revision", out.run.revision);
            }
            Err(_) => {
                span.record("outcome", "error");
            }
        }
        res
    }

    async fn resume_inner(
        &self,
        input: ExecutionRunsResumeInput,
    ) -> Result<ExecutionRunsResumeResult, SchedulerError> {
        self.ensure_enabled()?;
        let inputs = self.inputs(&input.run_id).await?;
        let plan = &inputs.record.compiled;
        self.verify_plan_live_bindings(&plan.plan, &plan.plan.threads)
            .await?;
        let guard = self.control.write_lock.lock().await;
        let mut run = self
            .checked_run(&input.project_id, &input.run_id, input.expected_revision)
            .await?;
        if run.status != ExecutionRunStatus::Paused
            || halted(&run)
            || self.inner.runs_repo.has_pending_stop(&run.id).await?
        {
            return Err(SchedulerError::Failed(
                "Only a paused, unhalted run may resume.".into(),
            ));
        }
        run.status = ExecutionRunStatus::Running;
        let mut changes = mutations(&run);
        changes.audit_events.push((
            "run.resumed".into(),
            serde_json::json!({"expectedRevision": run.revision}),
        ));
        let run = self.advance(guard, run, plan, changes, None).await?;
        Ok(ExecutionRunsResumeResult { run })
    }

    /// 6. `executionRuns.cancel`
    pub async fn cancel(
        &self,
        input: ExecutionRunsCancelInput,
    ) -> Result<ExecutionRunsCancelResult, SchedulerError> {
        let span = tracing::info_span!(
            "executionRuns.cancel",
            rpc.method = "executionRuns.cancel",
            outcome = tracing::field::Empty,
            expected_revision = input.expected_revision,
            new_revision = tracing::field::Empty,
        );
        let res = self.cancel_inner(input).instrument(span.clone()).await;
        match &res {
            Ok(out) => {
                span.record("outcome", "ok");
                span.record("new_revision", out.run.revision);
            }
            Err(_) => {
                span.record("outcome", "error");
            }
        }
        res
    }

    async fn cancel_inner(
        &self,
        input: ExecutionRunsCancelInput,
    ) -> Result<ExecutionRunsCancelResult, SchedulerError> {
        self.ensure_enabled()?;
        let mut guard = self.control.write_lock.lock().await;
        let run = self
            .checked_run(&input.project_id, &input.run_id, input.expected_revision)
            .await?;
        if is_terminal_run(run.status) || halted(&run) {
            return Err(stale());
        }
        let mut changes = mutations(&run);
        changes.next_status = ExecutionRunStatus::Cancelled;
        changes.completed_at = Some(changes.updated_at.clone());
        changes.audit_events.push((
            "run.cancelled".into(),
            serde_json::json!({"expectedRevision": run.revision}),
        ));
        // Persist the stop set before aborting tasks. A crash here must not lose
        // the worker identities or retry previously confirmed peers.
        let mut pending = false;
        for state in run
            .nodes
            .values()
            .filter(|n| n.node.status != ExecutionNodeStatus::Passed)
        {
            let needs_stop = may_have_live_turn(state.node.status)
                && guard
                    .get(run.id.as_str())
                    .is_none_or(|open| open.in_flight.contains(&state.node.plan_thread_id));
            pending |= needs_stop;
            changes
                .changed_nodes
                .push(cancelled_node(state, !needs_stop, &changes.updated_at));
        }
        if !pending {
            changes
                .audit_events
                .push(("run.stopped".into(), serde_json::json!({})));
        }
        close_dispatch(&mut guard, &run.id);
        let run = self.commit(&run, changes).await?;
        self.abort_run_tasks(&run.id, None).await;
        drop(guard);
        let run = if pending {
            self.confirm_terminal(&run).await?.0
        } else {
            run
        };
        Ok(ExecutionRunsCancelResult { run })
    }

    /// 7. `executionRuns.retryNode`
    pub async fn retry_node(
        &self,
        input: ExecutionRunsRetryNodeInput,
    ) -> Result<ExecutionRunsRetryNodeResult, SchedulerError> {
        let span = tracing::info_span!(
            "executionRuns.retryNode",
            rpc.method = "executionRuns.retryNode",
            outcome = tracing::field::Empty,
            expected_revision = input.expected_revision,
            new_revision = tracing::field::Empty,
        );
        let res = self.retry_node_inner(input).instrument(span.clone()).await;
        match &res {
            Ok(out) => {
                span.record("outcome", "ok");
                span.record("new_revision", out.run.revision);
            }
            Err(_) => {
                span.record("outcome", "error");
            }
        }
        res
    }

    async fn retry_node_inner(
        &self,
        input: ExecutionRunsRetryNodeInput,
    ) -> Result<ExecutionRunsRetryNodeResult, SchedulerError> {
        self.ensure_enabled()?;
        let inputs = self.inputs(&input.run_id).await?;
        let plan = &inputs.record.compiled;
        self.verify_plan_live_bindings(&plan.plan, &plan.plan.threads)
            .await?;
        let guard = self.control.write_lock.lock().await;
        let mut run = self
            .checked_run(&input.project_id, &input.run_id, input.expected_revision)
            .await?;
        if self.inner.runs_repo.has_pending_stop(&run.id).await?
            || run
                .phase_states
                .iter()
                .any(|p| !p.unconfirmed_stop_threads.is_empty())
        {
            return Err(SchedulerError::Failed(
                "Cannot retry until worker stops are confirmed.".into(),
            ));
        }
        let id = input.plan_thread_id;
        let phase = phase_for(plan, &id)?;
        if run.status != ExecutionRunStatus::Failed
            || !run
                .phase_states
                .iter()
                .any(|p| p.phase_id == phase.phase_id && p.status == Phase::Halted)
        {
            return Err(SchedulerError::Conflict(ExecutionRunConflictReason::Phase));
        }
        let state = run
            .nodes
            .get_mut(&id)
            .filter(|n| n.node.status == ExecutionNodeStatus::Failed)
            .ok_or_else(stale)?;
        let attempt = state.node.attempt.checked_add(1).ok_or_else(stale)?;
        state.node = pending_node_state(id.clone());
        state.node.attempt = attempt;
        state.repo_worktrees.clear();
        state.repo_candidate_shas.clear();
        state.verification_records.clear();
        let mut changes = mutations(&run);
        changes.audit_events.push((
            "node.retried".into(),
            serde_json::json!({"planThreadId": id.as_str(), "attempt":attempt}),
        ));
        let run = self.advance(guard, run, plan, changes, Some(&id)).await?;
        Ok(ExecutionRunsRetryNodeResult { run })
    }

    /// 8. `executionRuns.events` — replays Option B revision deltas strictly via `afterRevision`
    /// (NEVER audit-log `seq`), rejecting gaps and future revisions.
    pub async fn events(
        &self,
        input: ExecutionRunsEventsInput,
    ) -> Result<RunEventsReplay, SchedulerError> {
        let span = tracing::info_span!(
            "executionRuns.events",
            rpc.method = "executionRuns.events",
            outcome = tracing::field::Empty,
            has_after_revision = input.after_revision.is_some(),
            delta_count = tracing::field::Empty,
        );
        self.ensure_enabled()?;
        let res = async {
            let run = self.snapshot(&input.project_id, &input.run_id).await?;
            let Some(cursor) = input.after_revision else {
                return Ok(snapshot_event(run, None));
            };
            match self
                .inner
                .runs_repo
                .read_revisions_since(&input.run_id, cursor)
                .await?
            {
                ReplayResult::Deltas(events) => Ok(RunEventsReplay {
                    current_revision: events.last().map_or(cursor, |event| event.run.revision),
                    events,
                }),
                ReplayResult::SnapshotRequired {
                    earliest_available_revision,
                    full_snapshot,
                    ..
                } => Ok(snapshot_event(
                    full_snapshot,
                    Some(earliest_available_revision),
                )),
            }
        }
        .instrument(span.clone())
        .await;
        match &res {
            Ok(out) => {
                span.record("outcome", "ok");
                span.record("delta_count", out.events.len() as u64);
            }
            Err(_) => {
                span.record("outcome", "error");
            }
        }
        res
    }

    pub(super) async fn execute_node(
        &self,
        project_id: &ProtocolProjectId,
        run_id: &ExecutionRunId,
        plan_thread_id: &PlanThreadId,
        attempt: u64,
    ) -> Result<ExecutionRun, SchedulerError> {
        self.ensure_enabled()?;
        let inputs = self.inputs(run_id).await?;
        let plan = &inputs.record.compiled;
        let mut run = self.snapshot(project_id, run_id).await?;
        let mut state = run.nodes.remove(plan_thread_id).ok_or_else(stale)?;
        if state.node.attempt != attempt
            || state.node.status != ExecutionNodeStatus::Assembling
            || is_terminal_run(run.status)
        {
            return Err(stale());
        }
        let result = self.run_attempt(&run, &inputs, &mut state).await;
        match result {
            Ok(receipt) => {
                let guard = self.control.write_lock.lock().await;
                let mut run = self.snapshot(project_id, run_id).await?;
                check_active(&run, &state)?;
                let mut changes = mutations(&run);
                changes.approval_receipts.push(receipt);
                state.node.status = ExecutionNodeStatus::Blocked;
                run.nodes.insert(plan_thread_id.clone(), state);
                self.advance(guard, run, plan, changes, Some(plan_thread_id))
                    .await
            }
            Err(SchedulerError::Conflict(reason)) => Err(SchedulerError::Conflict(reason)),
            Err(err) => {
                let guard = self.control.write_lock.lock().await;
                let run = self.snapshot(project_id, run_id).await?;
                check_active(&run, &state)?;
                let mut changes = mutations(&run);
                changes.audit_events.push((
                    "node.failed".into(),
                    serde_json::json!({"planThreadId": plan_thread_id.as_str()}),
                ));
                self.halt(
                    guard,
                    run,
                    plan,
                    changes,
                    plan_thread_id,
                    &err.to_string(),
                    Some(plan_thread_id),
                )
                .await
            }
        }
    }

    async fn run_attempt(
        &self,
        run: &ExecutionRun,
        inputs: &StoredRunInputs,
        state: &mut Node,
    ) -> Result<ApprovalReceipt, SchedulerError> {
        let run_id = &run.id;
        let project_id = &run.project_id;
        let plan = &inputs.record.compiled;
        let compiled = &plan.plan;
        let thread = compiled
            .threads
            .iter()
            .find(|t| t.id == state.node.plan_thread_id)
            .ok_or_else(stale)?;
        let plan_thread_id = &thread.id;
        let mut predecessors = BTreeMap::<String, Vec<String>>::new();
        for edge in compiled.edges.iter().filter(|e| e.to == *plan_thread_id) {
            let pred = run
                .nodes
                .get(&edge.from)
                .filter(|n| n.node.status == ExecutionNodeStatus::Passed)
                .ok_or_else(|| SchedulerError::Failed("Missing approved predecessor.".into()))?;
            for (repo, sha) in &pred.repo_candidate_shas {
                predecessors
                    .entry(repo.clone())
                    .or_default()
                    .push(sha.clone());
            }
        }
        let mut bases: BTreeMap<_, _> = inputs
            .root_shas
            .iter()
            .map(|(id, sha)| (id.clone(), sha.to_string()))
            .collect();
        let assembled = assemble_multi_repo_base_refs(
            run_id.as_str(),
            plan_thread_id.as_str(),
            &plan.repositories,
            &bases,
            &predecessors,
        )
        .await
        .map_err(failed)?;
        for (id, base) in assembled {
            bases.insert(id, base.commit_sha);
        }
        let trees = self
            .inner
            .worktrees
            .provision_node_worktrees(
                run_id.as_str(),
                plan_thread_id.as_str(),
                u32::try_from(state.node.attempt).map_err(failed)?,
                &plan.repositories,
                &bases,
            )
            .await
            .map_err(failed)?;
        let primary = primary_repo(plan, thread)?;
        let owned = owned_paths(thread, plan, primary)?;
        let mut repo_bindings = BTreeMap::new();
        for repo in &plan.repositories {
            let id = &repo.repo_id;
            let path = trees.path(id).and_then(|p| p.to_str()).ok_or_else(stale)?;
            let checkout = CanonicalAbsPath::new(path).map_err(failed)?;
            let (_, dir_id) = crate::providers::resolve_directory_identity(std::path::Path::new(path))
                .map_err(failed)?;
            let identity = StrictSingleLineId::new(dir_id).map_err(failed)?;
            let paths = owned
                .iter()
                .filter(|f| f.repo_id == *id)
                .map(|f| RelativeGrantPath::new(&f.path).map_err(failed))
                .collect::<Result<Vec<_>, _>>()?;
            let binding = if paths.is_empty() {
                ExecutionBinding::CheckoutReadOnly { checkout, identity }
            } else {
                ExecutionBinding::ScopedWrite {
                    checkout,
                    identity,
                    paths,
                }
            };
            repo_bindings.insert(id.clone(), binding);
            state.repo_worktrees.insert(id.clone(), path.to_owned());
        }
        let base_sha = &bases[primary];
        let worktree = PathBuf::from(&state.repo_worktrees[primary]);
        state.node.worktree_path = Some(state.repo_worktrees[primary].clone());
        state.node.base_ref_sha = Some(base_sha.clone());
        for (_, path, base) in trees.writable() {
            ExecutionGit::new(path)
                .run([
                    "update-ref",
                    "--no-deref",
                    &node_ref(run_id, plan_thread_id, "base"),
                    base,
                ])
                .await
                .map_err(failed)?;
        }
        let plan_compiled = proto_compiled_to_plan(compiled);
        let plan_thread = plan_compiled
            .threads
            .iter()
            .find(|t| t.id == thread.id.as_str())
            .expect("compiled thread exists");
        let mut current_prompt =
            render_task(plan_thread, &proto_budget_to_plan(compiled.budget))
                .map_err(|e| SchedulerError::Failed(e.to_string()))?;
        let mut turn_counter: u64 = 0;

        loop {
            turn_counter += 1;
            self.verify_plan_live_bindings(compiled, std::slice::from_ref(thread))
                .await?;
            let runtime_thread_id =
                ThreadId::new(format!("exec-{}-{}", run_id.as_str(), Uuid::new_v4()))
                    .expect("valid thread id");
            state.node.runtime_thread_id = Some(runtime_thread_id.clone());
            state.node.reviewer_thread_id = None;
            state.node.head_commit_sha = None;
            state.repo_candidate_shas.clear();
            state.verification_records.clear();
            if state.node.status != ExecutionNodeStatus::Fixing {
                state.node.status = ExecutionNodeStatus::Running;
            }

            // Persist server-derived RunNode invocation evidence (CAS pending -> starting -> running -> terminal).
            let req_id = StrictSingleLineId::new(format!(
                "exec:{}:{}:{turn_counter}",
                state.node.attempt,
                state.node.handoffs.len()
            ))
            .expect("valid req id");
            let req_hash = Sha256Hex::new(hex::encode(Sha256::digest(current_prompt.as_bytes())))
                .expect("valid sha256");
            let effort_wire = WireEffortLevel::parse_strict(thread.run.effort.as_str());
            // Cancellation settles all open evidence in its transaction. Do not insert
            // a new attempt behind that transaction, or hold the lock over a provider call.
            let mut launch_guard = self.lock_running(project_id, run_id, plan, state).await?;
            let reserved = self
                .inner
                .invocations
                .reserve_invocation(ReserveInvocationInput {
                    environment_id: compiled.environment_id.clone(),
                    project_id: project_id.clone(),
                    scope: InvocationScope::RunNode {
                        run_id: run_id.clone(),
                        plan_thread_id: plan_thread_id.clone(),
                    },
                    request_id: req_id,
                    request_hash: req_hash,
                    requested_target: RequestedTargetV1 {
                        version: TARGET_VERSION_V1,
                        provider_instance_id: Some(thread.run.selection.instance_id.clone()),
                        driver_kind: None,
                        model: StrictSingleLineId::new(thread.run.selection.model.as_str()).ok(),
                        effort: effort_wire,
                        options: None,
                        environment_id: Some(compiled.environment_id.clone()),
                        project_id: Some(project_id.clone()),
                    },
                    created_at: now_iso(),
                })
                .await?;
            if reserved.replayed {
                return Err(SchedulerError::Failed("Refusing to relaunch an existing dispatch.".into()));
            }

            let binding = repo_bindings[primary].clone();
            let bound_target = BoundTargetV1 {
                version: TARGET_VERSION_V1,
                provider_instance_id: thread.run.selection.instance_id.clone(),
                driver_kind: None,
                model: StrictSingleLineId::new(thread.run.selection.model.as_str())
                    .expect("valid model id"),
                effort: effort_wire,
                options: None,
            };

            let _ = self
                .inner
                .invocations
                .transition_to_starting(StartingTransitionInput {
                    invocation_id: reserved.invocation.invocation_id.clone(),
                    attempt: reserved.evidence.attempt,
                    child_thread_id: runtime_thread_id.clone(),
                    binding: binding.clone(),
                    bound_target,
                    packet_sha256: None,
                    updated_at: now_iso(),
                })
                .await?;
            let _ = self
                .inner
                .invocations
                .transition_to_running(
                    reserved.invocation.invocation_id.clone(),
                    reserved.evidence.attempt,
                    now_iso(),
                )
                .await?;
            let token = launch_guard
                .entry(run_id.to_string())
                .or_default()
                .token
                .clone();
            drop(launch_guard);

            let worker = self
                .inner
                .worker_runtime
                .run_worker_turn(WorkerLaunchRequest {
                    run_id: run_id.clone(),
                    project_id: project_id.clone(),
                    plan_thread_id: plan_thread_id.clone(),
                    runtime_thread_id: runtime_thread_id.clone(),
                    thread: thread.clone(),
                    base_sha: base_sha.clone(),
                    workspace_root: worktree.clone(),
                    existing_worktree_path: Some(worktree.clone()),
                    repo_worktrees: state.repo_worktrees.clone(),
                    repo_bindings: repo_bindings.clone(),
                    binding,
                    task_prompt: current_prompt,
                });
            let worker_outcome = match self
                .dispatch(run, state, token, worker, Result::is_ok)
                .await?
            {
                Ok(o) if o.worktree_path == worktree => o,
                result => {
                    let err = result.err().unwrap_or_else(|| {
                        TraitError::Conflict("Worker returned a different checkout.".into())
                    });
                    self.inner
                        .invocations
                        .commit_terminal(TerminalCommitInput {
                            invocation_id: reserved.invocation.invocation_id,
                            attempt: reserved.evidence.attempt,
                            allowed_from_states: vec![ExecutionEvidenceState::Running],
                            observed_target: None,
                            captured_packet_sha256: None,
                            outcome: ExecutionOutcome::ExecutionFailed,
                            reason: StrictNonEmptyString::new(err.to_string()).ok(),
                            completed_at: now_iso(),
                        })
                        .await?;
                    return Err(err.into());
                }
            };

            // Step 2: Evaluate context pressure BEFORE settling evidence so an Interrupted turn
            // NEVER receives `verified_complete`.
            let pressure = ContextWatchdog::evaluate_pressure(
                worker_outcome.tokens_used,
                worker_outcome.compaction_warning,
                compiled.budget,
                state.node.handoffs.len() as u32,
            );

            match worker_outcome.status {
                WorkerTurnStatus::Completed => {
                    let settled = self
                        .inner
                        .invocations
                        .settle_completed_attempt(CompletionVerificationInput {
                            invocation_id: reserved.invocation.invocation_id,
                            attempt: reserved.evidence.attempt,
                            observed_target: worker_outcome.observed_target.clone(),
                            captured_packet_sha256: None,
                            completed_at: now_iso(),
                        })
                        .await?;
                    if settled.outcome != Some(ExecutionOutcome::VerifiedComplete) {
                        return Err(SchedulerError::Failed("Worker completion could not be verified.".into()));
                    }
                }
                WorkerTurnStatus::Interrupted => {
                    let (outcome, reason) = if pressure.action == WatchdogAction::BailoutHandoff {
                        (ExecutionOutcome::Cancelled, "watchdog handoff bailout")
                    } else {
                        (
                            ExecutionOutcome::ExecutionFailed,
                            "worker interrupted without handoff",
                        )
                    };
                    self
                        .inner
                        .invocations
                        .commit_terminal(TerminalCommitInput {
                            invocation_id: reserved.invocation.invocation_id,
                            attempt: reserved.evidence.attempt,
                            allowed_from_states: vec![ExecutionEvidenceState::Running],
                            observed_target: worker_outcome.observed_target.clone(),
                            captured_packet_sha256: None,
                            outcome,
                            reason: StrictNonEmptyString::new(reason).ok(),
                            completed_at: now_iso(),
                        })
                        .await?;
                }
                WorkerTurnStatus::Cancelled => {
                    self
                        .inner
                        .invocations
                        .commit_terminal(TerminalCommitInput {
                            invocation_id: reserved.invocation.invocation_id,
                            attempt: reserved.evidence.attempt,
                            allowed_from_states: vec![ExecutionEvidenceState::Running],
                            observed_target: worker_outcome.observed_target.clone(),
                            captured_packet_sha256: None,
                            outcome: ExecutionOutcome::Cancelled,
                            reason: StrictNonEmptyString::new("worker cancelled").ok(),
                            completed_at: now_iso(),
                        })
                        .await?;
                    return Err(SchedulerError::Failed("Worker cancelled.".into()));
                }
                WorkerTurnStatus::Failed => {
                    self
                        .inner
                        .invocations
                        .commit_terminal(TerminalCommitInput {
                            invocation_id: reserved.invocation.invocation_id,
                            attempt: reserved.evidence.attempt,
                            allowed_from_states: vec![ExecutionEvidenceState::Running],
                            observed_target: worker_outcome.observed_target.clone(),
                            captured_packet_sha256: None,
                            outcome: ExecutionOutcome::ExecutionFailed,
                            reason: StrictNonEmptyString::new("worker execution failed").ok(),
                            completed_at: now_iso(),
                        })
                        .await?;
                    return Err(SchedulerError::Failed("Worker failed.".into()));
                }
            }

            state.node.peak_tokens_observed = state
                .node
                .peak_tokens_observed
                .max(worker_outcome.tokens_used);
            if pressure.action == WatchdogAction::FailBudgetExhausted {
                return Err(SchedulerError::Failed(
                    pressure
                        .reason
                        .unwrap_or_else(|| "Continuation limit reached.".into()),
                ));
            }

            if pressure.action == WatchdogAction::BailoutHandoff {
                verify_handoff(&trees, &owned).await?;
                let continuation_idx = (state.node.handoffs.len() + 1) as u32;
                let manifest = ContextWatchdog::parse_and_validate_handoff(
                    worker_outcome.assistant_output.as_deref(),
                    plan_thread_id,
                    continuation_idx,
                )
                .into_manifest();
                state.node.status = ExecutionNodeStatus::Handoff;
                state.node.handoffs.push(manifest.clone());
                self.patch_node(project_id, run_id, state).await?;
                current_prompt = ContextWatchdog::build_continuation_prompt(
                    thread,
                    state.node.worktree_path.as_deref(),
                    &manifest,
                    compiled.budget,
                );
                continue;
            }

            if worker_outcome.status != WorkerTurnStatus::Completed {
                return Err(SchedulerError::Failed(
                    "Worker interrupted without handoff.".into(),
                ));
            }
            state.node.status = ExecutionNodeStatus::VerifyingDiff;
            self.patch_node(project_id, run_id, state).await?;
            let verified = verify_multi_repo_owned_diffs(&trees, &owned)
                .await
                .map_err(failed)?;
            state.repo_candidate_shas = verified.repo_candidate_shas.clone();
            state.node.head_commit_sha = Some(state.repo_candidate_shas[primary].clone());
            state.verification_records = self
                .inner
                .worker_runtime
                .verification_records(&runtime_thread_id)
                .await?;
            let owned_diff = candidate_diff(run, plan, thread, state).await?;
            let (_, reviewer_thread_id) = derive_reviewer_identity_for_attempt(
                run_id,
                plan_thread_id.as_str(),
                state.node.attempt,
                state.node.fix_cycles_used.get(),
            );
            state.node.status = ExecutionNodeStatus::Reviewing;
            state.node.reviewer_thread_id = Some(reviewer_thread_id);
            let token = self
                .lock_running(project_id, run_id, plan, state)
                .await?
                .entry(run_id.to_string())
                .or_default()
                .token
                .clone();
            let candidate = ReviewCandidate {
                plan_revision: run.prepared_plan_id.to_string(),
                reviewed_repo_id: primary.to_owned(),
                repo_candidate_shas: state.repo_candidate_shas.clone(),
                verification_records: state.verification_records.clone(),
            };
            let review = self
                .inner
                .review_coordinator
                .dispatch_isolated_review_with_evidence(
                    ReviewRequest {
                        run_id: run_id.clone(),
                        parent_thread_id: runtime_thread_id,
                        project_id: project_id.clone(),
                        thread: thread.clone(),
                        node: state.node.clone(),
                        evidence: ReviewerEvidence {
                            acceptance: thread.prompt.clone(),
                            owned_diff,
                            test_output: worker_outcome.test_output,
                        },
                        require_supplied_only_v1: true,
                        policy_governed: compiled.policy_snapshot.is_some(),
                    },
                    Some(candidate),
                );
            let review_outcome = self
                .dispatch(run, state, token, review, |result| match result {
                    Ok(outcome) => outcome.verdict.is_some(),
                    Err(ReviewCoordinatorError::Trait(_)) => false,
                    Err(_) => true,
                })
                .await??;

            match review_outcome.decision {
                FixCycleDecisionKind::BlockedHandoff => {
                    return Err(SchedulerError::Failed(
                        "Review blocked; handoff required.".into(),
                    ));
                }
                FixCycleDecisionKind::Fix => {
                    let next_cycles = state.node.fix_cycles_used.get() + 1;
                    state.node.fix_cycles_used = FixCyclesUsed::new(next_cycles)
                        .map_err(|e| SchedulerError::Failed(e.to_owned()))?;
                    state.node.status = ExecutionNodeStatus::Fixing;
                    let findings_json = serde_json::to_string(&review_outcome.findings)
                        .unwrap_or_else(|_| "[]".to_owned());
                    let base_task =
                        render_task(plan_thread, &proto_budget_to_plan(compiled.budget))
                            .map_err(|e| SchedulerError::Failed(e.to_string()))?;
                    current_prompt = format!(
                        "{base_task}\n\nFix these verified findings and rerun the targeted checks:\n{findings_json}"
                    );
                    continue;
                }
                FixCycleDecisionKind::Pass => {
                    if verify_multi_repo_owned_diffs(&trees, &owned)
                        .await
                        .map_err(failed)?
                        != verified
                    {
                        return Err(SchedulerError::Failed(
                            "Worktree changed during review.".into(),
                        ));
                    }
                    return review_outcome
                        .approval_receipt
                        .map(|r| *r)
                        .ok_or_else(|| SchedulerError::Failed("Missing approval receipt.".into()));
                }
            }
        }
    }

    async fn inputs(&self, id: &ExecutionRunId) -> Result<StoredRunInputs, SchedulerError> {
        let mut inputs = self
            .inner
            .runs_repo
            .get_stored_inputs(id)
            .await?
            .ok_or_else(|| SchedulerError::Failed("Missing immutable execution_run_inputs.".into()))?;
        if inputs.record.compiled.repositories.is_empty() {
            inputs.record.compiled.repositories.push(RepositoryBinding {
                repo_id: "workspace".into(),
                workspace_root: inputs.record.workspace_root.as_str().to_owned(),
                base_revision: None,
                access: RepoAccessMode::ReadWrite,
            });
            inputs
                .root_shas
                .insert("workspace".into(), inputs.record.root_sha.clone());
        }
        if inputs.record.compiled.declared_phases.is_empty()
            && self.inner.runs_repo.has_phase_states(id).await?
        {
            inputs.record.compiled.declared_phases =
                super::repository::default_v1_wave_phases(&inputs.record.compiled.plan);
        }
        Ok(inputs)
    }

    async fn snapshot(
        &self,
        project: &ProtocolProjectId,
        id: &ExecutionRunId,
    ) -> Result<ExecutionRun, SchedulerError> {
        self.inner
            .runs_repo
            .get_run_snapshot(project, id)
            .await?
            .ok_or_else(|| SchedulerError::NotFound(id.to_string()))
    }

    async fn checked_run(
        &self,
        project: &ProtocolProjectId,
        id: &ExecutionRunId,
        revision: u64,
    ) -> Result<ExecutionRun, SchedulerError> {
        let run = self.snapshot(project, id).await?;
        if run.revision != revision {
            return Err(stale());
        }
        Ok(run)
    }

    async fn commit(
        &self,
        run: &ExecutionRun,
        changes: TransitionMutations,
    ) -> Result<ExecutionRun, SchedulerError> {
        let delta = self
            .inner
            .runs_repo
            .commit_transition(run.revision, changes)
            .await?;
        let updated = self.snapshot(&run.project_id, &run.id).await?;
        self.publish_delta(&updated, delta);
        Ok(updated)
    }

    async fn patch_node(
        &self,
        project: &ProtocolProjectId,
        id: &ExecutionRunId,
        node: &Node,
    ) -> Result<(), SchedulerError> {
        let _guard = self.control.write_lock.lock().await;
        let run = self.snapshot(project, id).await?;
        check_active(&run, node)?;
        let mut changes = mutations(&run);
        changes.changed_nodes.push(node.clone());
        self.commit(&run, changes).await?;
        Ok(())
    }

    pub async fn resolve_gate(
        &self,
        input: canicode_protocol::execution_runs::ExecutionRunsResolveGateInput,
        actor: super::GateActor,
    ) -> Result<canicode_protocol::execution_runs::ExecutionRunsResolveGateResult, SchedulerError>
    {
        if input.status != canicode_protocol::execution_runs::ExternalGateStatus::Satisfied {
            return Err(SchedulerError::Invalid(
                "Expected a gate satisfaction.".into(),
            ));
        }
        self.satisfy_gate(
            &input.run_id,
            &input.gate_id,
            actor,
            input.evidence_ref,
            input.note,
            Some((&input.project_id, input.expected_revision)),
        )
        .await
    }

    pub(super) async fn satisfy_gate(
        &self,
        id: &ExecutionRunId,
        gate_id: &str,
        actor: super::GateActor,
        evidence_ref: Option<String>,
        note: Option<String>,
        expected: Option<(&ProtocolProjectId, u64)>,
    ) -> Result<canicode_protocol::execution_runs::ExecutionRunsResolveGateResult, SchedulerError>
    {
        self.ensure_enabled()?;
        let inputs = self.inputs(id).await?;
        let plan = &inputs.record.compiled;
        let guard = self.control.write_lock.lock().await;
        let mut run = match expected {
            Some((project, revision)) => self.checked_run(project, id, revision).await?,
            None => self.snapshot(&plan.plan.project_id, id).await?,
        };
        let gate = plan
            .external_gates
            .iter()
            .find(|g| g.gate_id == gate_id)
            .ok_or_else(|| SchedulerError::NotFound(gate_id.into()))?;
        let mut changes = mutations(&run);
        let resolution = super::external_gates::resolution(
            gate,
            actor,
            evidence_ref,
            note,
            &changes.updated_at,
        )?;
        if is_terminal_run(run.status) || halted(&run) || gate_satisfied(gate, &run.external_gates)
        {
            return Err(SchedulerError::Conflict(ExecutionRunConflictReason::Gate));
        }
        run.external_gates.retain(|g| g.gate_id != gate_id);
        run.external_gates.push(resolution.clone());
        changes.external_gates.push(resolution.clone());
        changes.audit_events.push((
            "gate.satisfied".into(),
            serde_json::json!({"gateId": gate_id}),
        ));
        let run = self.advance(guard, run, plan, changes, None).await?;
        Ok(
            canicode_protocol::execution_runs::ExecutionRunsResolveGateResult {
                run_id: run.id,
                revision: run.revision,
                resolution,
            },
        )
    }

    // The only path to Assembling or Completed. Reconcile from evidence, never counters.
    async fn advance(
        &self,
        mut guard: tokio::sync::MutexGuard<'_, Dispatches>,
        mut run: ExecutionRun,
        plan: &CompiledRunPlan,
        mut changes: TransitionMutations,
        changed_id: Option<&PlanThreadId>,
    ) -> Result<ExecutionRun, SchedulerError> {
        check_layout(&run, plan)?;
        let retry = run.status == ExecutionRunStatus::Failed;
        let driver = changed_id.filter(|_| !retry);
        let mut changed: BTreeSet<_> = changed_id.into_iter().cloned().collect();
        let mut invalid = None;
        let mut approved = BTreeSet::new();
        // Compiled waves are DAG layers, not declared phases. Check predecessors first
        // so a revoked receipt invalidates the full dependent chain in this revision.
        let mut threads: HashMap<_, _> = plan.plan.threads.iter().map(|t| (&t.id, t)).collect();
        for id in plan.plan.waves.iter().flatten() {
            let thread = threads.remove(id).ok_or_else(stale)?;
            let state = run.nodes.get(id).ok_or_else(stale)?;
            let mut current = false;
            for receipt in run
                .approval_receipts
                .iter()
                .chain(&changes.approval_receipts)
                .filter(|r| r.valid && r.thread_id == id.as_str())
            {
                if matches!(
                    state.node.status,
                    ExecutionNodeStatus::Passed | ExecutionNodeStatus::Blocked
                ) && plan.plan.edges.iter()
                    .filter(|edge| edge.to == *id)
                    .all(|edge| approved.contains(edge.from.as_str()))
                    && receipt_current(&run, plan, thread, state, receipt).await
                {
                    if state.node.status != ExecutionNodeStatus::Passed
                        && gates_ready(plan, &run.external_gates, id.as_str())
                        && promote(&run.id, plan, state).await.is_err()
                    {
                        changes.receipt_invalidations.push(ReceiptInvalidation {
                            receipt_id: receipt.receipt_id.clone(),
                            reason: "Could not publish reviewed candidate.".into(),
                        });
                    } else {
                        current = true;
                    }
                } else {
                    changes.receipt_invalidations.push(ReceiptInvalidation {
                        receipt_id: receipt.receipt_id.clone(),
                        reason: "Retry or stale candidate evidence".into(),
                    });
                }
            }
            let state = run.nodes.get_mut(id).ok_or_else(stale)?;
            if !current {
                if state.node.status == ExecutionNodeStatus::Passed
                    || driver == Some(id)
                    || (state.node.status == ExecutionNodeStatus::Blocked
                        && state.node.head_commit_sha.is_some())
                {
                    invalid.get_or_insert(id);
                    state.node.status = ExecutionNodeStatus::Failed;
                    state.node.blocking_reason = Some("Approval is no longer current.".into());
                    changed.insert(id.clone());
                }
                continue;
            }
            if gates_ready(plan, &run.external_gates, id.as_str()) {
                if state.node.status != ExecutionNodeStatus::Passed {
                    state.node.status = ExecutionNodeStatus::Passed;
                    state.node.blocking_reason = None;
                    state.node.completed_at = Some(changes.updated_at.clone());
                    changed.insert(id.clone());
                }
                approved.insert(id.as_str());
            } else {
                state.node.status = ExecutionNodeStatus::Blocked;
                state.node.blocking_reason = Some("Awaiting external approval.".into());
                state.node.completed_at = None;
                changed.insert(id.clone());
            }
        }
        if !threads.is_empty() {
            return Err(stale());
        }
        // A new receipt rejected before insertion is not an existing row to invalidate.
        changes.approval_receipts.retain(|r| {
            let Some(i) = changes
                .receipt_invalidations
                .iter()
                .position(|v| v.receipt_id == r.receipt_id)
            else {
                return true;
            };
            changes.receipt_invalidations.swap_remove(i);
            false
        });
        let mut incomplete = false;
        for (phase, declared) in run.phase_states.iter_mut().zip(&plan.declared_phases) {
            phase.approved_threads = declared
                .thread_ids
                .iter()
                .filter(|id| approved.contains(id.as_str()))
                .count() as u32;
            if phase.status == Phase::HaltedUnconfirmedStop
                || !phase.unconfirmed_stop_threads.is_empty()
            {
                return Err(SchedulerError::Conflict(ExecutionRunConflictReason::Phase));
            }
            let failed = declared.thread_ids.iter().any(|id| {
                run.nodes.values().any(|n| {
                    n.node.plan_thread_id.as_str() == id
                        && n.node.status == ExecutionNodeStatus::Failed
                })
            });
            phase.status = if failed {
                Phase::Halted
            } else if incomplete {
                Phase::Pending
            } else if phase.approved_threads == phase.total_threads {
                Phase::Approved
            } else {
                Phase::Active
            };
            if !failed {
                phase.halted_by_thread = None;
                phase.halt_reason = None;
            }
            incomplete |= phase.status != Phase::Approved;
        }
        if let Some(id) = invalid {
            changes.changed_nodes = changed.into_iter().map(|k| run.nodes[&k].clone()).collect();
            return self
                .halt(
                    guard,
                    run,
                    plan,
                    changes,
                    id,
                    "Approval is no longer current.",
                    driver,
                )
                .await;
        }
        if halted(&run) {
            changes.next_status = ExecutionRunStatus::Failed;
        } else if !incomplete
            && approved.len() == run.nodes.len()
            && plan
                .external_gates
                .iter()
                .all(|gate| gate_satisfied(gate, &run.external_gates))
        {
            changes.next_status = ExecutionRunStatus::Completed;
            close_dispatch(&mut guard, &run.id);
        } else {
            if retry {
                run.status = ExecutionRunStatus::Running;
            }
            changes.next_status = run.status;
            for (id, state) in &mut run.nodes {
                if !matches!(
                    state.node.status,
                    ExecutionNodeStatus::Pending | ExecutionNodeStatus::Blocked
                ) || state.node.head_commit_sha.is_some()
                {
                    continue;
                }
                let ready = gates_ready(plan, &run.external_gates, id.as_str());
                let status = if ready {
                    ExecutionNodeStatus::Pending
                } else {
                    ExecutionNodeStatus::Blocked
                };
                if status != state.node.status {
                    state.node.status = status;
                    state.node.blocking_reason =
                        (!ready).then(|| "Awaiting external approval.".into());
                    changed.insert(id.clone());
                }
            }
            if run.status == ExecutionRunStatus::Running && incomplete {
                run.approval_receipts.retain(|r| {
                    !changes
                        .receipt_invalidations
                        .iter()
                        .any(|i| i.receipt_id == r.receipt_id)
                });
                run.approval_receipts
                    .extend(changes.approval_receipts.iter().cloned());
                for id in frontier(&run, plan)? {
                    let state = run.nodes.get_mut(&id).ok_or_else(stale)?;
                    state.node.status = ExecutionNodeStatus::Assembling;
                    state.node.attempt = state.node.attempt.max(1);
                    state.node.started_at = Some(changes.updated_at.clone());
                    changed.insert(id);
                }
            }
        }
        changes.completed_at =
            is_terminal_run(changes.next_status).then(|| changes.updated_at.clone());
        changes.changed_nodes = changed.into_iter().map(|k| run.nodes[&k].clone()).collect();
        changes.phase_states = std::mem::take(&mut run.phase_states);
        let updated = self.commit(&run, changes).await?;
        self.spawn_assembling_nodes(&updated.project_id, &updated)
            .await;
        Ok(updated)
    }

    #[allow(clippy::too_many_arguments)]
    async fn halt(
        &self,
        mut guard: tokio::sync::MutexGuard<'_, Dispatches>,
        mut run: ExecutionRun,
        plan: &CompiledRunPlan,
        mut changes: TransitionMutations,
        failed: &PlanThreadId,
        reason: &str,
        driver: Option<&PlanThreadId>,
    ) -> Result<ExecutionRun, SchedulerError> {
        let phase_id = &phase_for(plan, failed)?.phase_id;
        let phase = run
            .phase_states
            .iter_mut()
            .find(|p| &p.phase_id == phase_id)
            .ok_or_else(stale)?;
        let reason: String = reason.chars().take(2048).collect();
        phase.status = Phase::HaltedUnconfirmedStop;
        phase.halted_by_thread = Some(failed.to_string());
        phase.halt_reason = Some(reason.clone());
        let mut changed: BTreeSet<_> = changes
            .changed_nodes
            .drain(..)
            .map(|n| n.node.plan_thread_id)
            .collect();
        for (id, state) in &mut run.nodes {
            let node = &mut state.node;
            if is_active_node(node.status) || id == failed {
                // A restart has no in-memory admission record. Treat every uncertain
                // turn as live, but never interrupt a worker already settled before review.
                if may_have_live_turn(node.status)
                    && guard
                        .get(run.id.as_str())
                        .map_or(Some(id) != driver, |open| open.in_flight.contains(id))
                {
                    phase.unconfirmed_stop_threads.push(id.to_string());
                }
                node.status = ExecutionNodeStatus::Failed;
                node.completed_at = Some(changes.updated_at.clone());
                node.blocking_reason = Some(if id == failed {
                    reason.clone()
                } else {
                    "Interrupted by phase halt; explicit retry required.".into()
                });
            } else if node.status == ExecutionNodeStatus::Pending {
                node.status = ExecutionNodeStatus::Blocked;
                node.blocking_reason = Some("Phase halted.".into());
            } else {
                continue;
            }
            changed.insert(id.clone());
        }
        let pending = !phase.unconfirmed_stop_threads.is_empty();
        if !pending {
            phase.status = Phase::Halted;
        }
        changes.changed_nodes = changed
            .into_iter()
            .map(|id| run.nodes[&id].clone())
            .collect();
        changes.phase_states = std::mem::take(&mut run.phase_states);
        changes.next_status = ExecutionRunStatus::Failed;
        changes.completed_at = Some(changes.updated_at.clone());
        changes.audit_events.push((
            if pending { "run.stop_pending" } else { "run.stop_confirmed" }.into(),
            serde_json::json!({"phaseId":phase_id}),
        ));
        close_dispatch(&mut guard, &run.id);
        let stopped = self.commit(&run, changes).await?;
        self.abort_run_tasks(&run.id, driver).await;
        drop(guard);
        if pending {
            self.confirm_phase(stopped).await
        } else {
            Ok(stopped)
        }
    }

    async fn interrupt(&self, node: &Node) -> bool {
        // Review starts only after the worker has returned and settled its evidence.
        let Some(target) = node
            .node
            .reviewer_thread_id
            .as_ref()
            .or(node.node.runtime_thread_id.as_ref())
        else {
            return false;
        };
        matches!(
            tokio::time::timeout(
                Duration::from_secs(10),
                self.inner.worker_runtime.interrupt_and_confirm(target)
            )
            .await,
            Ok(Ok(()))
        )
    }

    async fn confirm_phase(
        &self,
        run: ExecutionRun,
    ) -> Result<ExecutionRun, SchedulerError> {
        let mut changes = mutations(&run);
        let mut pending = false;
        for phase in run
            .phase_states
            .iter()
            .filter(|p| p.status == Phase::HaltedUnconfirmedStop)
        {
            let mut next = phase.clone();
            next.unconfirmed_stop_threads.clear();
            let nodes = &run.nodes;
            let results = futures::future::join_all(phase.unconfirmed_stop_threads.iter().map(
                |id| async move {
                    let Some(node) = nodes.values().find(|n| n.node.plan_thread_id.as_str() == id) else {
                        return false;
                    };
                    // Older halts used the failing, not-yet-dispatched node as a stop sentinel.
                    if phase.unconfirmed_stop_threads.len() == 1
                        && phase.halted_by_thread.as_ref() == Some(id)
                        && node.node.runtime_thread_id.is_none()
                        && node.node.reviewer_thread_id.is_none()
                    {
                        return true;
                    }
                    self.interrupt(node).await
                },
            ))
            .await;
            for (id, stopped) in phase.unconfirmed_stop_threads.iter().zip(results) {
                if !stopped {
                    next.unconfirmed_stop_threads.push(id.clone());
                }
            }
            if next.unconfirmed_stop_threads.is_empty() {
                next.status = Phase::Halted;
            } else {
                pending = true;
            }
            if &next != phase {
                changes.phase_states.push(next);
            }
        }
        if changes.phase_states.is_empty() {
            return Ok(run);
        }
        if !pending {
            changes
                .audit_events
                .push(("run.stop_confirmed".into(), serde_json::json!({})));
        }
        let _guard = self.control.write_lock.lock().await;
        self.commit(&run, changes).await
    }

    async fn confirm_terminal(
        &self,
        run: &ExecutionRun,
    ) -> Result<(ExecutionRun, bool), SchedulerError> {
        let cancelling = run.status == ExecutionRunStatus::Cancelled;
        // Legacy cancellations recorded all nodes as cancelled before issuing stops.
        let has_stop_set = cancelling
            && run
                .nodes
                .values()
                .any(|n| n.node.status == ExecutionNodeStatus::Blocked);
        let targets = run.nodes.values().filter(|n| {
            if has_stop_set {
                n.node.status == ExecutionNodeStatus::Blocked
            } else if cancelling {
                n.node.status == ExecutionNodeStatus::Cancelled
                    && (n.node.runtime_thread_id.is_some() || n.node.reviewer_thread_id.is_some())
            } else {
                n.node.status == ExecutionNodeStatus::Failed
            }
        });
        let results = futures::future::join_all(
            targets.map(|node| async move { (node, self.interrupt(node).await) }),
        )
        .await;
        let mut changes = mutations(run);
        let mut pending = 0;
        for (state, stopped) in results {
            if !stopped {
                pending += 1;
            }
            let was_stopped = state.node.status == ExecutionNodeStatus::Cancelled;
            if cancelling && stopped != was_stopped {
                changes
                    .changed_nodes
                    .push(cancelled_node(state, stopped, &changes.updated_at));
            }
        }
        let event = if pending != 0 {
            "run.stop_pending"
        } else if run.status == ExecutionRunStatus::Cancelled {
            "run.stopped"
        } else {
            "run.stop_confirmed"
        };
        changes.audit_events.push((
            event.into(),
            serde_json::json!({"unconfirmedStops": pending}),
        ));
        Ok((self.commit(run, changes).await?, pending == 0))
    }

    pub async fn recover_active_runs_on_startup(&self) -> Result<usize, SchedulerError> {
        self.inner
            .invocations
            .reconcile_uncertain_dispatches_on_reboot(now_iso())
            .await?;
        let mut recovered = 0;
        for (project, id) in self.inner.runs_repo.list_runs_needing_recovery().await? {
            let mut guard = self.control.write_lock.lock().await;
            let run = self.snapshot(&project, &id).await?;
            close_dispatch(&mut guard, &id);
            if run
                .phase_states
                .iter()
                .any(|p| p.status == Phase::HaltedUnconfirmedStop)
            {
                self.abort_run_tasks(&id, None).await;
                drop(guard);
                let updated = self.confirm_phase(run).await?;
                recovered += usize::from(
                    !updated
                        .phase_states
                        .iter()
                        .any(|p| p.status == Phase::HaltedUnconfirmedStop),
                );
            } else if is_terminal_run(run.status) {
                drop(guard);
                recovered += usize::from(self.confirm_terminal(&run).await?.1);
            } else if let Some(active) = run.nodes.values().find(|n| is_active_node(n.node.status))
            {
                if run.phase_states.is_empty() {
                    // Legacy runs have no declared barrier or receipts. Quarantine rather
                    // than synthesizing an approvable plan or aborting server startup.
                    let mut changes = mutations(&run);
                    changes.next_status = ExecutionRunStatus::Failed;
                    changes.completed_at = Some(changes.updated_at.clone());
                    for mut state in run
                        .nodes
                        .values()
                        .filter(|n| is_active_node(n.node.status))
                        .cloned()
                    {
                        state.node.status = ExecutionNodeStatus::Failed;
                        state.node.completed_at = changes.completed_at.clone();
                        state.node.blocking_reason =
                            Some("Interrupted legacy run. Start a new run.".into());
                        changes.changed_nodes.push(state);
                    }
                    changes
                        .audit_events
                        .push(("run.stop_pending".into(), serde_json::json!({})));
                    let stopped = self.commit(&run, changes).await?;
                    self.abort_run_tasks(&id, None).await;
                    drop(guard);
                    recovered += usize::from(self.confirm_terminal(&stopped).await?.1);
                    continue;
                }
                let tid = active.node.plan_thread_id.clone();
                let inputs = self.inputs(&id).await?;
                let changes = mutations(&run);
                self.halt(
                    guard,
                    run,
                    &inputs.record.compiled,
                    changes,
                    &tid,
                    "Interrupted by reboot; explicit retry required.",
                    None,
                )
                .await?;
                recovered += 1;
            } else if run.status == ExecutionRunStatus::Running {
                let mut changes = mutations(&run);
                changes.next_status = ExecutionRunStatus::Paused;
                changes
                    .audit_events
                    .push(("run.recovered_on_startup".into(), serde_json::json!({})));
                self.commit(&run, changes).await?;
                recovered += 1;
            }
        }
        Ok(recovered)
    }

    fn publish_delta(&self, run: &ExecutionRun, delta: ExecutionRunsEventsResult) {
        emit_osc_run_status(self.inner.osc_sink.as_ref(), run);
        let _ = self.inner.live_tx.send(delta);
        self.control.state_changed.notify_waiters();
    }
}

fn compute_start_request_hash(
    prepared_plan_id: &str,
    base_branch_ref: &str,
    max_concurrency: ExecutionMaxConcurrency,
) -> String {
    let mut h = Sha256::new();
    h.update(prepared_plan_id.as_bytes());
    h.update(b"\0");
    h.update(base_branch_ref.as_bytes());
    h.update(b"\0");
    h.update([max_concurrency.get()]);
    hex::encode(h.finalize())
}

fn stale() -> SchedulerError {
    SchedulerError::Conflict(ExecutionRunConflictReason::Revision)
}

fn failed(error: impl std::fmt::Display) -> SchedulerError {
    SchedulerError::Failed(error.to_string())
}

fn mutations(run: &ExecutionRun) -> TransitionMutations {
    TransitionMutations {
        project_id: run.project_id.clone(),
        run_id: run.id.clone(),
        next_status: run.status,
        changed_nodes: Vec::new(),
        phase_states: Vec::new(),
        approval_receipts: Vec::new(),
        receipt_invalidations: Vec::new(),
        external_gates: Vec::new(),
        updated_at: now_iso(),
        completed_at: run.completed_at.clone(),
        audit_events: Vec::new(),
    }
}

fn snapshot_event(run: ExecutionRun, earliest: Option<u64>) -> RunEventsReplay {
    let summary = ExecutionRunSummary {
        id: run.id,
        project_id: run.project_id,
        environment_id: run.environment_id,
        prepared_plan_id: run.prepared_plan_id,
        base_branch_ref: run.base_branch_ref,
        max_concurrency: run.max_concurrency,
        status: run.status,
        revision: run.revision,
        created_at: run.created_at,
        updated_at: run.updated_at,
        completed_at: run.completed_at,
        node_count: run.nodes.len() as u64,
    };
    RunEventsReplay {
        current_revision: run.revision,
        events: vec![ExecutionRunsEventsResult {
            run: summary,
            changed_nodes: run.nodes.into_values().collect(),
            phase_states: run.phase_states,
            approval_receipts: run.approval_receipts,
            external_gates: run.external_gates,
            earliest_available_revision: earliest,
            resync_required: earliest.is_some(),
        }],
    }
}

// V1 stored the original heading and prompt but canonicalized some IDs (S2 → SI2).
// Bind only unchanged source to those persisted IDs, including on worker restart.
pub(crate) fn prepared_threads(
    source: &str,
    compiled: &CompiledExecutionPlan,
) -> Result<(Vec<canicode_plan::ThreadNode>, canicode_plan::PlanHeaders), SchedulerError> {
    let (scan, mut headers) = scan_plan_with_headers(source);
    if let Some(error) = scan
        .diagnostics
        .iter()
        .find(|e| e.severity == canicode_plan::DiagnosticSeverity::Error)
    {
        return Err(SchedulerError::Invalid(error.message.clone()));
    }
    let mut threads = scan.document.threads;
    if threads.len() != compiled.threads.len() {
        return Err(SchedulerError::Invalid("Prepared thread count changed.".into()));
    }
    let mut aliases = HashMap::new();
    for (thread, stored) in threads.iter_mut().zip(&compiled.threads) {
        if thread.id == stored.id.as_str() {
            continue;
        }
        if thread.display_label != stored.display_label || thread.prompt != stored.prompt {
            return Err(SchedulerError::Invalid("Prepared thread changed.".into()));
        }
        let id = stored.id.as_str();
        aliases.insert(std::mem::replace(&mut thread.id, id.to_owned()), id);
    }
    if !aliases.is_empty() {
        for id in headers
            .declared_phases
            .iter_mut()
            .flat_map(|p| &mut p.thread_ids)
            .chain(headers.external_gates.iter_mut().flat_map(|g| &mut g.required_by_threads))
            .chain(threads.iter_mut().flat_map(|t| &mut t.depends_on))
        {
            if let Some(&stored) = aliases.get(id) {
                stored.clone_into(id);
            }
        }
    }
    Ok((threads, headers))
}

async fn run_bindings(
    runs: &ExecutionRunsRepository,
    source: &str,
    compiled: &CompiledExecutionPlan,
    run_id: &ExecutionRunId,
    workspace: &CanonicalAbsPath,
    registered_workspace: PathBuf,
    base_branch_ref: &str,
) -> Result<(RunBindings, GitCommitSha), SchedulerError> {
    let (threads, headers) = prepared_threads(source, compiled)?;
    let mut declared_phases = headers.declared_phases;
    if declared_phases.is_empty() {
        // V1 stores computed DAG layers as `waves`. Only the source contains declared waves.
        let mut waves = BTreeMap::<_, Vec<_>>::new();
        for thread in threads {
            waves
                .entry(thread.declared_wave)
                .or_default()
                .push(thread.id);
        }
        if waves.len() > 1 && waves.contains_key(&None) {
            return Err(SchedulerError::Invalid(
                "Partial phase declarations.".into(),
            ));
        }
        declared_phases = waves
            .into_iter()
            .enumerate()
            .map(|(ordinal, (wave, thread_ids))| {
                let wave = wave.unwrap_or_default();
                DeclaredPhase {
                    phase_id: format!("wave-{wave}"),
                    label: format!("Wave {wave}"),
                    ordinal,
                    thread_ids,
                }
            })
            .collect();
    }
    if declared_phases.is_empty() || declared_phases.iter().any(|p| p.thread_ids.is_empty()) {
        return Err(SchedulerError::Invalid("Empty phase declaration.".into()));
    }
    let mut repositories = headers.repositories;
    if repositories.is_empty() {
        repositories.push(RepositoryBinding {
            repo_id: "workspace".into(),
            workspace_root: workspace.to_string(),
            base_revision: None,
            access: RepoAccessMode::ReadWrite,
        });
    }
    let validate = |repos: &[RepositoryBinding]| {
        if let Some(error) = canicode_plan::validate_repo_bindings(repos).into_iter().next() {
            return Err(SchedulerError::Invalid(error.message));
        }
        Ok(())
    };
    validate(&repositories)?;
    let mut changed = false;
    let workspace_path = Path::new(workspace.as_str());
    for repo in &mut repositories {
        let path = std::fs::canonicalize(&repo.workspace_root).map_err(failed)?;
        if path.as_os_str() == repo.workspace_root.as_str() {
            continue;
        }
        if !path.starts_with(workspace_path) {
            return Err(failed("Repository symlink escapes the workspace"));
        }
        changed = true;
        repo.workspace_root = path
            .into_os_string()
            .into_string()
            .map_err(|_| failed("Invalid repository path"))?;
    }
    if changed {
        validate(&repositories)?;
    }

    let writable = repositories
        .iter()
        .find(|r| r.access == RepoAccessMode::ReadWrite)
        .ok_or_else(|| failed("No writable repository"))?;
    let project_repo = repositories
        .iter()
        .find(|r| r.workspace_root == workspace.as_str());
    let external = |repo: &RepositoryBinding| !Path::new(&repo.workspace_root).starts_with(workspace_path);
    if repositories.iter().any(external) {
        let project_id = compiled.project_id.clone();
        // The projection stores the path as registered, not its resolved symlink target.
        let root = registered_workspace
            .into_os_string()
            .into_string()
            .map_err(|_| failed("Invalid workspace path"))?;
        let registered = runs
            .storage()
            .read(move |conn| -> Result<_, ExecutionRunsRepoError> {
                let mut stmt = conn.prepare(
                    "SELECT folder.value ->> 'path'
                     FROM projection_projects p, json_each(p.tracked_folders_json) folder
                     WHERE p.project_id = ?1 AND p.workspace_root = ?2 AND p.deleted_at IS NULL
                       AND COALESCE(folder.value ->> 'discovered', 0) = 0",
                )?;
                let paths = stmt.query_map([project_id.as_str(), root.as_str()], |row| {
                    row.get::<_, String>(0)
                })?;
                Ok(paths.collect::<Result<BTreeSet<_>, _>>()?)
            })
            .await?;
        if repositories.iter().any(|r| external(r) && !registered.contains(&r.workspace_root)) {
            return Err(failed("Unregistered repository outside the project folder"));
        }
    }
    let first = compiled.threads.first().ok_or_else(|| failed("Empty plan"))?;
    validate_bound_repositories(run_id.as_str(), first.id.as_str(), &repositories)
        .await
        .map_err(failed)?;

    let mut root_shas = BTreeMap::new();
    for repo in &repositories {
        let default_ref = if repo.workspace_root == workspace.as_str() {
            base_branch_ref
        } else {
            "HEAD"
        };
        let sha = BaseRefAssembler::resolve_root_sha(
            Path::new(&repo.workspace_root),
            repo.base_revision.as_deref().unwrap_or(default_ref),
        )
        .await?;
        root_shas.insert(repo.repo_id.clone(), sha);
    }
    // V1 needs a scalar even for a plain folder. Preserve declaration order, not map order.
    let root_sha = root_shas[&project_repo.unwrap_or(writable).repo_id].clone();
    let bindings = RunBindings {
        repositories,
        root_shas,
        declared_phases,
        external_gates: headers.external_gates,
    };
    Ok((bindings, root_sha))
}

fn primary_repo<'a>(
    plan: &'a CompiledRunPlan,
    thread: &CompiledThread,
) -> Result<&'a str, SchedulerError> {
    let owner = thread.owned_files.first().and_then(|path| {
        path.split_once(':').map(|(repo, _)| canicode_plan::unquote(repo))
    });
    plan.repositories
        .iter()
        .find(|r| {
            r.access == RepoAccessMode::ReadWrite && owner.is_none_or(|id| id == r.repo_id)
        })
        .map(|r| r.repo_id.as_str())
        .ok_or_else(|| failed("No writable repository"))
}

fn owned_paths(
    thread: &CompiledThread,
    plan: &CompiledRunPlan,
    primary: &str,
) -> Result<Vec<RepoScopedPath>, SchedulerError> {
    thread
        .owned_files
        .iter()
        .map(|raw| {
            let (repo, path) = raw.split_once(':').unwrap_or((primary, raw));
            let repo = canicode_plan::unquote(repo);
            if !plan
                .repositories
                .iter()
                .any(|r| r.repo_id == repo && r.access == RepoAccessMode::ReadWrite)
            {
                return Err(failed("Missing or read-only ownership binding"));
            }
            Ok(RepoScopedPath {
                repo_id: repo.into(),
                path: canicode_plan::unquote(path).into(),
            })
        })
        .collect()
}

async fn verify_handoff(
    trees: &ProvisionedNodeWorktrees,
    owned: &[RepoScopedPath],
) -> Result<(), SchedulerError> {
    trees.verify_read_only().await.map_err(failed)?;
    for (id, path, base) in trees.writable() {
        let head = ExecutionGit::new(path)
            .run(["rev-parse", "--verify", "HEAD"])
            .await
            .map_err(failed)?;
        if let OwnedDiffOutput::Rejected { violations } =
            OwnedDiffVerifier::verify_owned_diff(OwnedDiffInput {
                worktree_path: path.into(),
                base_sha: base.into(),
                head_sha: head.trim().into(),
                owned_files: owned
                    .iter()
                    .filter(|p| p.repo_id == id)
                    .map(|p| p.path.clone())
                    .collect(),
            })
            .await
        {
            return Err(failed(format!("Rejected handoff: {violations:?}")));
        }
    }
    Ok(())
}

fn node_ref(run_id: &ExecutionRunId, id: &PlanThreadId, scope: &str) -> String {
    format!("refs/canicode/exec-runs/{run_id}/{scope}/{}", thread_segment(id.as_str()))
}

// Reconstruct the exact supplied evidence from pinned refs, including after a restart.
async fn candidate_diff(
    run: &ExecutionRun,
    plan: &CompiledRunPlan,
    thread: &CompiledThread,
    state: &Node,
) -> Result<String, SchedulerError> {
    let run_id = &run.id;
    let id = &state.node.plan_thread_id;
    let primary = primary_repo(plan, thread)?;
    if !is_valid_ref_component(run_id.as_str())
        || state.repo_candidate_shas.len()
            != plan
                .repositories
                .iter()
                .filter(|r| r.access == RepoAccessMode::ReadWrite)
                .count()
        || state.node.head_commit_sha.as_ref() != state.repo_candidate_shas.get(primary)
    {
        return Err(failed("Invalid candidate binding"));
    }
    let base_ref = node_ref(run_id, id, "base");
    let candidate = node_ref(run_id, id, "candidate");
    let mut evidence = String::new();
    for (repo_id, expected) in &state.repo_candidate_shas {
        let repo = plan
            .repositories
            .iter()
            .find(|r| r.repo_id == *repo_id && r.access == RepoAccessMode::ReadWrite)
            .ok_or_else(|| failed("Unexpected candidate repository"))?;
        let git = ExecutionGit::new(&repo.workspace_root);
        let refs = git
            .run(["rev-parse", "--revs-only", &base_ref, &candidate])
            .await
            .map_err(failed)?;
        let (base, head) = refs
            .trim()
            .split_once('\n')
            .ok_or_else(|| failed("Missing candidate ref"))?;
        if head != expected
            || (repo_id == primary && state.node.base_ref_sha.as_deref() != Some(base))
        {
            return Err(failed("Candidate SHA changed"));
        }
        let predecessors = plan.plan.edges.iter().filter(|e| e.to == *id);
        for edge in predecessors.clone() {
            let predecessor = run.nodes.get(&edge.from)
                .filter(|n| n.node.status == ExecutionNodeStatus::Passed)
                .and_then(|n| n.repo_candidate_shas.get(repo_id))
                .ok_or_else(|| failed("Missing approved predecessor"))?;
            if predecessor != base {
                if predecessors.clone().nth(1).is_none() {
                    return Err(failed("Reviewed predecessor changed"));
                }
                git.run(["merge-base", "--is-ancestor", predecessor, base])
                    .await
                    .map_err(failed)?;
            }
        }
        let patch = git
            .run_utf8(
                [
                    "diff",
                    "--no-color",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--ignore-submodules=none",
                    "--no-renames",
                    "--binary",
                    base,
                    head,
                    "--",
                ],
                &GitRunOptions {
                    max_bytes: MAX_DIFF_BYTES,
                    ..Default::default()
                },
            )
            .await
            .map_err(failed)?;
        if state.repo_candidate_shas.len() > 1 {
            evidence.push_str(&format!(
                "Repository {repo_id} {base}..{head} ({} bytes)\n",
                patch.len()
            ));
        }
        evidence.push_str(&patch);
    }
    Ok(evidence)
}

async fn receipt_current(
    run: &ExecutionRun,
    plan: &CompiledRunPlan,
    thread: &CompiledThread,
    state: &Node,
    receipt: &ApprovalReceipt,
) -> bool {
    let node = &state.node;
    let (_, reviewer) = derive_reviewer_identity_for_attempt(
        &run.id,
        thread.id.as_str(),
        node.attempt,
        node.fix_cycles_used.get(),
    );
    if receipt.receipt_id.is_empty()
        || receipt.thread_id != thread.id.as_str()
        || u64::from(receipt.worker_attempt) != node.attempt
        || receipt.review_cycle != u32::from(node.fix_cycles_used.get())
        || node.reviewer_thread_id.as_ref() != Some(&reviewer)
        || receipt.reviewer_identity != reviewer.as_str()
        || receipt.reviewer_model != thread.review.selection.model.as_str()
        || receipt.reasoning_effort != thread.review.effort.as_str()
        || receipt.verification_records != state.verification_records
        || !node.diff_violations.is_empty()
    {
        return false;
    }
    let Ok(diff) = candidate_diff(run, plan, thread, state).await else {
        return false;
    };
    validate_receipt_current(
        receipt,
        run.prepared_plan_id.as_str(),
        &state.repo_candidate_shas,
        &hex::encode(Sha256::digest(diff)),
    )
    .is_ok()
}

async fn promote(
    run_id: &ExecutionRunId,
    plan: &CompiledRunPlan,
    state: &Node,
) -> Result<(), SchedulerError> {
    let passed = node_ref(run_id, &state.node.plan_thread_id, "passed");
    for repo in plan
        .repositories
        .iter()
        .filter(|r| r.access == RepoAccessMode::ReadWrite)
    {
        ExecutionGit::new(&repo.workspace_root)
            .run([
                "update-ref",
                "--no-deref",
                &passed,
                &state.repo_candidate_shas[&repo.repo_id],
            ])
            .await
            .map_err(failed)?;
    }
    Ok(())
}

fn close_dispatch(guard: &mut Dispatches, id: &ExecutionRunId) {
    if let Some(open) = guard.remove(id.as_str()) {
        open.token.cancel();
    }
}

fn halted(run: &ExecutionRun) -> bool {
    run.phase_states.iter().any(|p| {
        matches!(p.status, Phase::Halted | Phase::HaltedUnconfirmedStop)
            || !p.unconfirmed_stop_threads.is_empty()
    })
}

fn check_active(run: &ExecutionRun, node: &Node) -> Result<(), SchedulerError> {
    if is_terminal_run(run.status)
        || halted(run)
        || !run
            .nodes
            .get(&node.node.plan_thread_id)
            .is_some_and(|prev| {
                prev.node.attempt == node.node.attempt && is_active_node(prev.node.status)
            })
    {
        return Err(stale());
    }
    Ok(())
}

fn phase_for<'a>(
    plan: &'a CompiledRunPlan,
    id: &PlanThreadId,
) -> Result<&'a DeclaredPhase, SchedulerError> {
    plan.declared_phases
        .iter()
        .find(|p| p.thread_ids.iter().any(|t| t == id.as_str()))
        .ok_or_else(stale)
}

fn check_layout(run: &ExecutionRun, plan: &CompiledRunPlan) -> Result<(), SchedulerError> {
    if plan.declared_phases.is_empty()
        || run.nodes.len() != plan.plan.threads.len()
        || run.phase_states.len() != plan.declared_phases.len()
        || run
            .phase_states
            .iter()
            .zip(&plan.declared_phases)
            .any(|(s, p)| {
                s.ordinal != p.ordinal
                    || s.phase_id != p.phase_id
                    || s.total_threads as usize != p.thread_ids.len()
            })
    {
        return Err(SchedulerError::Conflict(ExecutionRunConflictReason::Phase));
    }
    Ok(())
}

fn active_phase<'a>(
    run: &ExecutionRun,
    plan: &'a CompiledRunPlan,
) -> Result<&'a DeclaredPhase, SchedulerError> {
    check_layout(run, plan)?;
    run.phase_states
        .iter()
        .zip(&plan.declared_phases)
        .find(|(p, _)| p.status != Phase::Approved)
        .filter(|(p, _)| p.status == Phase::Active)
        .map(|(_, declared)| declared)
        .ok_or_else(stale)
}

fn gates_ready(plan: &CompiledRunPlan, resolutions: &[ExternalGateResolution], id: &str) -> bool {
    plan.external_gates
        .iter()
        .filter(|g| g.required_by_threads.iter().any(|t| t == id))
        .all(|g| gate_satisfied(g, resolutions))
}

fn frontier(
    run: &ExecutionRun,
    plan: &CompiledRunPlan,
) -> Result<Vec<PlanThreadId>, SchedulerError> {
    use canicode_plan::compile::{CompiledExecutionPlan, CompiledThread};
    let legacy = proto_compiled_to_plan(&plan.plan);
    let mut threads = Vec::with_capacity(legacy.threads.len());
    for (thread, wire) in legacy.threads.into_iter().zip(&plan.plan.threads) {
        let phase = phase_for(plan, &wire.id)?;
        let required_external_gates = plan
            .external_gates
            .iter()
            .filter(|g| g.required_by_threads.contains(&thread.id))
            .map(|g| g.gate_id.clone())
            .collect();
        let dag_layer = legacy
            .waves
            .iter()
            .position(|w| w.contains(&thread.id))
            .ok_or_else(stale)?;
        threads.push(CompiledThread {
            thread,
            declared_phase_id: phase.phase_id.clone(),
            declared_phase_ordinal: phase.ordinal,
            dag_layer,
            required_external_gates,
        });
    }
    let compiled = CompiledExecutionPlan {
        version: legacy.version,
        environment_id: legacy.environment_id,
        project_id: legacy.project_id,
        title: legacy.title,
        budget: legacy.budget,
        review_policy: legacy.review_policy,
        handoff_max_words: legacy.handoff_max_words,
        threads,
        edges: legacy.edges,
        declared_phases: plan.declared_phases.clone(),
        phase_barrier_policy: plan.phase_barrier_policy,
        dag_layers: legacy.waves,
        external_gates: plan.external_gates.clone(),
        repositories: plan.repositories.clone(),
        critical_path: legacy.critical_path,
        max_parallelism: legacy.max_parallelism,
        initial_frontier: legacy.initial_frontier,
        roles_revision: legacy.roles_revision,
        policy_snapshot: legacy.policy_snapshot,
    };
    let mut state = PhaseBarrierState::new(
        &compiled,
        run.prepared_plan_id.as_str(),
        run.max_concurrency.get().into(),
    );
    state.phase_states.clone_from(&run.phase_states);
    for gate in &plan.external_gates {
        if gate_satisfied(gate, &run.external_gates) {
            state.external_gates.insert(
                gate.gate_id.clone(),
                canicode_protocol::execution_runs::ExternalGateStatus::Satisfied,
            );
        }
    }
    for (id, n) in &run.nodes {
        let entry = state.nodes.get_mut(id.as_str()).ok_or_else(stale)?;
        entry.attempt = n.node.attempt.try_into().map_err(failed)?;
        entry.fix_cycles_used = n.node.fix_cycles_used.get().into();
        entry.status = match n.node.status {
            ExecutionNodeStatus::Passed => {
                let receipt = run
                    .approval_receipts
                    .iter()
                    .find(|r| r.valid && r.thread_id == id.as_str())
                    .ok_or_else(stale)?;
                entry.repo_candidate_shas.clone_from(&n.repo_candidate_shas);
                entry.diff_digest.clone_from(&receipt.diff_digest);
                entry.receipt = Some(receipt.clone());
                PhaseNodeStatus::Approved
            }
            ExecutionNodeStatus::Failed | ExecutionNodeStatus::Cancelled => PhaseNodeStatus::Failed,
            ExecutionNodeStatus::Pending | ExecutionNodeStatus::Blocked => PhaseNodeStatus::Pending,
            _ => PhaseNodeStatus::Active {
                worker: n.node.runtime_thread_id.as_ref().map(ToString::to_string),
                reviewer: n.node.reviewer_thread_id.as_ref().map(ToString::to_string),
            },
        };
    }
    select_next_dispatchable_nodes(&state)
        .into_iter()
        .map(|id| PlanThreadId::new(id).map_err(failed))
        .collect()
}
