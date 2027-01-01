//! Execution-run transport and the scheduler's live, isolated provider boundary.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use canicode_protocol::auth::AuthEnvironmentScope;
use canicode_protocol::execution_runs::*;
use canicode_protocol::p5::{
    ExecutionBinding, ExecutionNodeStatus, ObservedTargetV1, TARGET_VERSION_V1, WireEffortLevel,
};
use canicode_protocol::primitives::{PlanId, StrictSingleLineId, ThreadId};
use canicode_protocol::rpc::{RpcFromServer, RpcRequestId};
use chrono::Utc;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc};
use tracing::Instrument;

use super::{
    ProviderExecutionAdapter, UnifiedServerState, make_exit_auth_denied, make_exit_fail,
    make_exit_success, make_exit_tag, p5_metrics_only_span, record_p5_span_outcome,
    scheduler_error_tag, serialize_server_frame,
};
use crate::auth::{
    AuthenticatedSession, INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT, PAIRING_LINK_SUBJECT,
};
use crate::execution_plans::repository::ExecutionPlansRepository;
use crate::execution_runs::external_gates::GateActor;
use crate::execution_runs::runtime_adapter::{ProductionWorkerLaunch, WorkerRuntimeAdapter};
use crate::execution_runs::scheduler::{
    ExecutionRunScheduler, ExecutionWorkerRuntime, SchedulerError, WorkerLaunchRequest,
    WorkerTurnOutcome, WorkerTurnStatus, prepared_threads,
};
use crate::providers::{OHMYPI_DRIVER_KIND, OhMyPiRuntime};
use crate::traits::{ProviderTurnRequest, RunId, TraitError, WorkspaceHandle};

// OMP bind-mounts existing inodes. Never widen a missing file grant to its
// parent directory. Walk parents by descriptor, without following symlinks.
#[cfg(unix)]
fn prepare_worker_mounts(
    workspace: &WorkspaceHandle,
    binding: &ExecutionBinding,
) -> Result<(), TraitError> {
    let ExecutionBinding::ScopedWrite {
        checkout, paths, ..
    } = binding
    else {
        return Ok(());
    };
    let denied = || TraitError::Unauthorized("invalid scoped worker mount".into());
    let tree = std::path::Path::new(checkout.as_str());
    if workspace.worktree_path.as_deref() != Some(tree) {
        return Err(denied());
    }
    let verified = crate::terminal::verify_registered_worktree(&workspace.workspace_root, tree)
        .map_err(|_| denied())?;
    if !verified.is_linked_worktree
        || verified.canonical_worktree != tree
        || workspace
            .workspace_root
            .canonicalize()
            .map_err(|_| denied())?
            == tree
    {
        return Err(denied());
    }
    mount_owned_files(tree, paths)
}

#[cfg(unix)]
fn mount_owned_files(
    tree: &std::path::Path,
    paths: &[canicode_protocol::primitives::RelativeGrantPath],
) -> Result<(), TraitError> {
    use nix::errno::Errno;
    use nix::fcntl::{OFlag, open, openat};
    use nix::sys::stat::{Mode, fstat, mkdirat};

    let denied = || TraitError::Unauthorized("invalid scoped worker mount".into());
    let directory = OFlag::O_DIRECTORY | OFlag::O_NOFOLLOW | OFlag::O_CLOEXEC;
    let root = open(tree, directory, Mode::empty()).map_err(|_| denied())?;
    let device = fstat(&root).map_err(|_| denied())?.st_dev;
    for grant in paths {
        let rel = grant.as_str();
        if rel.contains([':', '*', '?', '['])
            || rel
                .split('/')
                .any(|p| p.eq_ignore_ascii_case(".git") || p.trim() != p)
        {
            return Err(denied());
        }
        let mut parts = rel.split('/');
        let file = parts.next_back().ok_or_else(denied)?;
        let mut dir = root.try_clone().map_err(|_| denied())?;
        for part in parts {
            dir = match openat(&dir, part, directory, Mode::empty()) {
                Err(Errno::ENOENT) => {
                    mkdirat(&dir, part, Mode::S_IRWXU).map_err(|_| denied())?;
                    openat(&dir, part, directory, Mode::empty())
                }
                result => result,
            }
            .map_err(|_| denied())?;
            if fstat(&dir).map_err(|_| denied())?.st_dev != device {
                return Err(denied());
            }
        }
        let create =
            OFlag::O_WRONLY | OFlag::O_CREAT | OFlag::O_EXCL | OFlag::O_NOFOLLOW | OFlag::O_CLOEXEC;
        match openat(&dir, file, create, Mode::S_IRUSR | Mode::S_IWUSR) {
            Ok(_) | Err(Errno::EEXIST) => {}
            Err(_) => return Err(denied()),
        }
    }
    crate::providers::resolve_scoped_mounts(tree, device as u64, paths).map_err(|_| denied())?;
    Ok(())
}

impl ProviderExecutionAdapter {
    async fn worker_launch(
        scheduler: &ExecutionRunScheduler,
        request: WorkerLaunchRequest,
    ) -> Result<ProductionWorkerLaunch, TraitError> {
        let runs = scheduler.repository();
        let run = runs
            .get_run_snapshot(&request.project_id, &request.run_id)
            .await
            .map_err(|e| TraitError::Internal(e.to_string()))?
            .ok_or_else(|| TraitError::NotFound("execution run".into()))?;
        let node = run
            .nodes
            .get(&request.plan_thread_id)
            .map(|state| &state.node)
            .filter(|n| n.runtime_thread_id.as_ref() == Some(&request.runtime_thread_id))
            .ok_or_else(|| TraitError::Conflict("worker dispatch changed".into()))?;
        let plan_id = PlanId::new(run.prepared_plan_id.as_str())
            .map_err(|e| TraitError::InvalidArgument(e.into()))?;
        let prepared = ExecutionPlansRepository::new(runs.storage().clone())
            .get_prepared(&request.project_id, &plan_id)
            .await
            .map_err(|e| TraitError::Internal(e.to_string()))?
            .ok_or_else(|| TraitError::NotFound("prepared execution plan".into()))?;
        // Never extract executable commands from a continuation, review or assistant reply.
        let (threads, _) = prepared_threads(&prepared.source, &prepared.compiled)
            .map_err(|e| TraitError::Conflict(e.to_string()))?;
        let approved = threads
            .into_iter()
            .find(|t| t.id == request.plan_thread_id.as_str() && t.prompt == request.thread.prompt)
            .ok_or_else(|| TraitError::Conflict("prepared worker prompt changed".into()))?;
        if approved.verification_commands.is_empty() {
            return Err(TraitError::InvalidArgument(
                "missing plan verification commands".into(),
            ));
        }

        // The provider supports a single checkout, and the invocation ledger
        // pins the primary. Do not silently drop grants or substitute a checkout.
        if request.repo_bindings.values().any(|binding| {
            matches!(binding, ExecutionBinding::ScopedWrite { .. }) && binding != &request.binding
        }) {
            return Err(TraitError::Unauthorized(
                "provider cannot bind a secondary writable checkout".into(),
            ));
        }
        let primary = match &request.binding {
            ExecutionBinding::ScopedWrite { checkout, .. }
            | ExecutionBinding::CheckoutReadOnly { checkout, .. } => {
                PathBuf::from(checkout.as_str())
            }
            _ => {
                return Err(TraitError::Unauthorized(
                    "worker binding must be scoped".into(),
                ));
            }
        };
        // The scheduler's workspace is the checkout. The adapter needs its source
        // repository as well, to prove that Git registered this exact linked worktree.
        let source_root = if let Some(repo) = run
            .repositories
            .into_iter()
            .find(|repo| request.repo_bindings.get(&repo.repo_id) == Some(&request.binding))
        {
            PathBuf::from(repo.workspace_root)
        } else if request.repo_bindings.get("workspace") == Some(&request.binding) {
            let stored = runs
                .get_stored_inputs(&request.run_id)
                .await
                .map_err(|e| TraitError::Internal(e.to_string()))?
                .ok_or_else(|| TraitError::NotFound("execution run inputs".into()))?;
            PathBuf::from(stored.record.workspace_root.as_str())
        } else {
            return Err(TraitError::Unauthorized(
                "missing worker repository binding".into(),
            ));
        };
        let mut workspace = WorkspaceHandle::new(request.project_id.into(), source_root);
        workspace.worktree_path = request.existing_worktree_path;
        let binding = request.binding;
        #[cfg(unix)]
        let (workspace, binding) = tokio::task::spawn_blocking(move || {
            prepare_worker_mounts(&workspace, &binding)?;
            Ok::<_, TraitError>((workspace, binding))
        })
        .await
        .map_err(|e| TraitError::Internal(e.to_string()))??;
        let selection = request.thread.run.selection;
        Ok(ProductionWorkerLaunch {
            worktree_paths: request
                .repo_worktrees
                .into_iter()
                .map(|(repo, path)| (repo, PathBuf::from(path)))
                .collect(),
            primary_worktree: primary,
            turn: ProviderTurnRequest {
                run_id: RunId::new(format!("exec-run:{}", request.runtime_thread_id.as_str())),
                workspace,
                provider_instance_id: selection.instance_id.as_str().into(),
                model: selection.model.as_str().into(),
                prompt: request.task_prompt,
                options: BTreeMap::from([
                    ("binding".into(), json!(binding)),
                    ("thinking".into(), json!(request.thread.run.effort.as_str())),
                ]),
                resume_cursor: None,
            },
            verification_commands: approved.verification_commands,
            verification_timeout: Duration::from_secs(300),
            budget: prepared.compiled.budget,
            continuations_used: node.handoffs.len() as u32,
        })
    }
}

#[async_trait]
impl ExecutionWorkerRuntime for ProviderExecutionAdapter {
    async fn run_worker_turn(
        &self,
        request: WorkerLaunchRequest,
    ) -> Result<WorkerTurnOutcome, TraitError> {
        let selection = &request.thread.run.selection;
        let runtime = self
            .providers
            .resolve_by_instance_id(selection.instance_id.as_str())
            .ok_or_else(|| TraitError::NotFound("worker provider".into()))?;
        let driver = runtime.driver_kind();
        if driver.as_str() != OHMYPI_DRIVER_KIND {
            return Err(TraitError::Unauthorized(
                "provider lacks isolated worker telemetry".into(),
            ));
        }
        let target = ObservedTargetV1 {
            version: TARGET_VERSION_V1,
            provider_instance_id: Some(selection.instance_id.clone()),
            driver_kind: Some(driver),
            model: StrictSingleLineId::new(selection.model.as_str()).ok(),
            effort: WireEffortLevel::parse_strict(request.thread.run.effort.as_str()),
        };
        let thread_id = request.runtime_thread_id.clone();
        let scheduler = self
            .scheduler
            .upgrade()
            .ok_or_else(|| TraitError::Unavailable("scheduler stopped".into()))?;
        let run_id = request.run_id.clone();
        let project_id = request.project_id.clone();
        let plan_thread_id = request.plan_thread_id.clone();
        let launch = Self::worker_launch(&scheduler, request).await?;
        let (control, turn) =
            WorkerRuntimeAdapter::for_omp(OhMyPiRuntime::new(self.omp.clone()), launch);
        self.active_turns().insert(thread_id.to_string(), control);
        let out = turn.await?;
        self.active_turns().remove(thread_id.as_str());
        use canicode_plan::scheduler_state::WatchdogAction;
        if out.status == WorkerTurnStatus::Completed
            && matches!(
                out.pressure.action,
                WatchdogAction::Continue | WatchdogAction::WarnWrapUp
            )
        {
            let mut events = scheduler.subscribe_live_events();
            let records = self.verification.clone();
            records
                .lock()
                .await
                .insert(thread_id.clone(), out.verification_records);
            // Rejected diffs never reach verification_records. Retire this
            // attempt on its next transition out of verification, including halt.
            let runs = scheduler.repository().clone();
            tokio::spawn(async move {
                loop {
                    let state = match events.recv().await {
                        Ok(delta) if delta.run.id != run_id => continue,
                        Ok(delta) => {
                            let Some(node) = delta
                                .changed_nodes
                                .into_iter()
                                .find(|n| n.node.plan_thread_id == plan_thread_id)
                            else {
                                continue;
                            };
                            node.node
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            let Ok(Some(mut run)) =
                                runs.get_run_snapshot(&project_id, &run_id).await
                            else {
                                break;
                            };
                            let Some(node) = run.nodes.remove(&plan_thread_id) else {
                                break;
                            };
                            node.node
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    };
                    if state.runtime_thread_id.as_ref() != Some(&thread_id)
                        || !matches!(
                            state.status,
                            ExecutionNodeStatus::VerifyingDiff
                                | ExecutionNodeStatus::Running
                                | ExecutionNodeStatus::Fixing
                        )
                    {
                        break;
                    }
                }
                records.lock().await.remove(&thread_id);
            });
        }
        Ok(WorkerTurnOutcome {
            status: out.status,
            worktree_path: out.worktree_path,
            tokens_used: out.tokens_used,
            compaction_warning: out.compaction_warning,
            assistant_output: Some(out.assistant_output),
            test_output: out.test_output,
            observed_target: Some(target),
        })
    }

    async fn stop_worker(&self, thread_id: &ThreadId) -> Result<(), TraitError> {
        self.interrupt_and_confirm(thread_id).await
    }

    async fn verification_records(
        &self,
        thread_id: &ThreadId,
    ) -> Result<Vec<VerificationCommandRecord>, TraitError> {
        self.verification
            .lock()
            .await
            .remove(thread_id)
            .ok_or_else(|| TraitError::NotFound("worker verification records".into()))
    }

    fn live_turn(&self, thread_id: &ThreadId) -> Option<bool> {
        Some(self.active_turns().contains_key(thread_id.as_str()))
    }

    async fn interrupt_and_confirm(&self, thread_id: &ThreadId) -> Result<(), TraitError> {
        let active = self.active_turns().get(thread_id.as_str()).cloned().ok_or_else(|| {
            TraitError::Unavailable("unconfirmed stop: no live provider handle".into())
        })?;
        active.stop().await?;
        self.active_turns().remove(thread_id.as_str());
        Ok(())
    }
}

fn admit(
    id: &RpcRequestId,
    method: &str,
    session: &AuthenticatedSession,
    state: &UnifiedServerState,
    started: Instant,
) -> Result<tracing::Span, RpcFromServer> {
    let enabled = state.is_execution_runs_v1_enabled() && state.execution_runs.is_enabled();
    let span = p5_metrics_only_span(method, Some(enabled));
    let scope = match method {
        WS_METHOD_EXECUTION_RUNS_GET
        | WS_METHOD_EXECUTION_RUNS_LIST
        | WS_METHOD_EXECUTION_RUNS_EVENTS
        | WS_METHOD_EXECUTION_RUNS_EVIDENCE => AuthEnvironmentScope::OrchestrationRead,
        _ => AuthEnvironmentScope::OrchestrationOperate,
    };
    // Only subjects issued by the operator pairing flows. A delegated or unknown
    // identity is not human just because it has the operate scope.
    if enabled
        && method == WS_METHOD_EXECUTION_RUNS_RESOLVE_GATE
        && (session.peer_link
            || session.runtime_mode_ceiling.is_some()
            || !matches!(
                session.subject.as_str(),
                INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT | PAIRING_LINK_SUBJECT
            ))
    {
        record_p5_span_outcome(&span, false, "FORBIDDEN", started);
        return Err(make_exit_fail(
            id.clone(),
            json!({
                "_tag": "FORBIDDEN", "code": "FORBIDDEN", "message": "A human operator must resolve gates."
            }),
        ));
    }
    if !session.has_scope(scope) || session.expires_at <= Utc::now() {
        record_p5_span_outcome(&span, false, "EnvironmentAuthorizationError", started);
        return Err(make_exit_auth_denied(id.clone(), scope));
    }
    if !enabled {
        record_p5_span_outcome(&span, false, "ExecutionRunsDisabledError", started);
        return Err(make_exit_tag(
            id.clone(),
            "ExecutionRunsDisabledError",
            "execution runs require CANICODE_EXECUTION_RUNS=1",
        ));
    }
    Ok(span)
}

fn decode<T: DeserializeOwned>(payload: Value) -> Result<T, SchedulerError> {
    serde_json::from_value(payload)
        .map_err(|_| SchedulerError::Invalid("invalid execution run input".into()))
}

fn encode(value: impl Serialize) -> Result<Value, SchedulerError> {
    serde_json::to_value(value)
        .map_err(|_| SchedulerError::Failed("invalid execution run result".into()))
}

fn failure(
    id: RpcRequestId,
    error: SchedulerError,
    span: &tracing::Span,
    started: Instant,
) -> RpcFromServer {
    let tag = scheduler_error_tag(&error);
    record_p5_span_outcome(span, false, tag, started);
    make_exit_tag(id, tag, &error.to_string())
}

pub(super) async fn dispatch(
    id: RpcRequestId,
    method: &str,
    payload: Value,
    session: &AuthenticatedSession,
    state: &UnifiedServerState,
) -> RpcFromServer {
    let started = Instant::now();
    let span = match admit(&id, method, session, state, started) {
        Ok(span) => span,
        Err(exit) => return exit,
    };
    let runs = &state.execution_runs;
    let result = async {
        match method {
            WS_METHOD_EXECUTION_RUNS_START => encode(runs.start(decode(payload)?).await?),
            WS_METHOD_EXECUTION_RUNS_GET => encode(runs.get(decode(payload)?).await?),
            WS_METHOD_EXECUTION_RUNS_LIST => encode(runs.list(decode(payload)?).await?),
            WS_METHOD_EXECUTION_RUNS_PAUSE => encode(runs.pause(decode(payload)?).await?),
            WS_METHOD_EXECUTION_RUNS_RESUME => encode(runs.resume(decode(payload)?).await?),
            WS_METHOD_EXECUTION_RUNS_CANCEL => encode(runs.cancel(decode(payload)?).await?),
            WS_METHOD_EXECUTION_RUNS_RETRY_NODE => encode(runs.retry_node(decode(payload)?).await?),
            WS_METHOD_EXECUTION_RUNS_RESOLVE_GATE => {
                let actor = GateActor {
                    id: session.session_id.clone(),
                    actor_kind: "human_operator".into(),
                };
                encode(runs.resolve_gate(decode(payload)?, actor).await?)
            }
            WS_METHOD_EXECUTION_RUNS_EVIDENCE => {
                let input: ExecutionRunsEvidenceInput = decode(payload)?;
                let mut run = runs
                    .repository()
                    .get_run_snapshot(&input.project_id, &input.run_id)
                    .await?
                    .ok_or_else(|| SchedulerError::NotFound("run".into()))?;
                let node = run
                    .nodes
                    .remove(&input.plan_thread_id)
                    .ok_or_else(|| SchedulerError::NotFound("plan thread".into()))?;
                run.approval_receipts
                    .retain(|r| r.thread_id == input.plan_thread_id.as_str());
                encode(ExecutionRunsEvidenceResult {
                    run_id: run.id,
                    revision: run.revision,
                    plan_thread_id: input.plan_thread_id,
                    repo_worktrees: node.repo_worktrees,
                    repo_candidate_shas: node.repo_candidate_shas,
                    verification_records: node.verification_records,
                    approval_receipts: run.approval_receipts,
                })
            }
            _ => Err(SchedulerError::Invalid(
                "expected a unary execution run method".into(),
            )),
        }
    }
    .instrument(span.clone())
    .await;
    match result {
        Ok(value) => {
            record_p5_span_outcome(&span, true, "none", started);
            make_exit_success(id, value)
        }
        Err(error) => failure(id, error, &span, started),
    }
}

pub(super) async fn events(
    id: RpcRequestId,
    payload: Value,
    session: &AuthenticatedSession,
    state: &UnifiedServerState,
    out: mpsc::Sender<String>,
    mut cancel: mpsc::Receiver<()>,
) {
    let started = Instant::now();
    let method = WS_METHOD_EXECUTION_RUNS_EVENTS;
    let span = match admit(&id, method, session, state, started) {
        Ok(span) => span,
        Err(exit) => {
            let _ = out.send(serialize_server_frame(&exit)).await;
            return;
        }
    };
    let runs = &state.execution_runs;
    // Subscribe first: anything committed while reading the snapshot will either
    // be in that read or queued. Never advance the cursor past an unsent revision.
    let mut live = runs.subscribe_live_events();
    let stream = async {
        let mut input: ExecutionRunsEventsInput = decode(payload)?;
        let mut replay = runs.events(input.clone()).await?;
        record_p5_span_outcome(&span, true, "none", started);
        loop {
            for batch in replay.events.chunks(32) {
                let chunk = RpcFromServer::Chunk {
                    request_id: id.clone(),
                    values: batch.iter().map(encode).collect::<Result<_, _>>()?,
                };
                if out.send(serialize_server_frame(&chunk)).await.is_err() {
                    return Ok(());
                }
            }
            replay.events.clear();
            input.after_revision = Some(replay.current_revision);
            loop {
                match live.recv().await {
                    Ok(delta)
                        if delta.run.id != input.run_id
                            || delta.run.project_id != input.project_id
                            || delta.run.revision <= replay.current_revision =>
                    {
                        continue;
                    }
                    Ok(delta) if delta.run.revision == replay.current_revision + 1 => {
                        replay.current_revision = delta.run.revision;
                        replay.events.push(delta);
                    }
                    Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {
                        replay = runs.events(input.clone()).await?;
                    }
                    Err(broadcast::error::RecvError::Closed) => return Ok(()),
                }
                break;
            }
        }
    }
    .instrument(span.clone());
    let ttl = (session.expires_at - Utc::now())
        .to_std()
        .unwrap_or_default();
    let result = tokio::select! {
        biased;
        _ = cancel.recv() => return,
        _ = tokio::time::sleep(ttl) => {
            record_p5_span_outcome(&span, false, "EnvironmentAuthorizationError", started);
            let exit = make_exit_auth_denied(id.clone(), AuthEnvironmentScope::OrchestrationRead);
            let _ = out.send(serialize_server_frame(&exit)).await;
            return;
        }
        result = stream => result,
    };
    if let Err(error) = result {
        let exit = failure(id, error, &span, started);
        let _ = out.send(serialize_server_frame(&exit)).await;
    }
}

#[cfg(all(test, unix))]
#[test]
fn new_grants_create_only_the_owned_file_and_do_not_follow_links() {
    use canicode_protocol::primitives::RelativeGrantPath;
    use std::os::unix::fs::symlink;

    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let tree = root.join("tree");
    std::fs::create_dir(&tree).unwrap();
    let prepare = |path| mount_owned_files(&tree, &[RelativeGrantPath::new(path).unwrap()]);
    prepare("src/t1.rs").unwrap();
    let target = tree.join("src/t1.rs");
    assert!(target.is_file());
    std::fs::write(&target, b"existing").unwrap();
    prepare("src/t1.rs").unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"existing");
    symlink(&root, tree.join("link")).unwrap();
    assert!(prepare("link/unowned").is_err());
    assert!(!root.join("unowned").exists());
    assert!(prepare(".git/config").is_err());
    assert!(!tree.join(".git").exists());
}
