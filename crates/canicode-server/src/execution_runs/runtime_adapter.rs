#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use async_trait::async_trait;
use canicode_protocol::execution_plans::BudgetConfig;
use canicode_protocol::execution_runs::VerificationCommandRecord;
use canicode_protocol::p5::ExecutionBinding;
use serde_json::Value;
use thiserror::Error;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use super::context_watchdog::{ContextWatchdog, ContextWatchdogDecision};
use super::scheduler::WorkerTurnStatus;
use super::verification_runner::{VerificationChild, VerificationRunner};
use crate::providers::acp::{OMP_COMPACTION_END_METHOD, OMP_COMPACTION_START_METHOD};
use crate::providers::stdio_stream::{
    DriverStreamEvent, TurnExecutionOutcome, aggregate_usage_records,
};
use crate::providers::{
    AcpError, AcpTransport, JsonRpcMessage, OhMyPiRuntime, StdioAcpTransport, TurnOutputStore,
    verify_binding_directory_identity,
};
use crate::terminal::verify_registered_worktree;
use crate::traits::{ProviderRuntime, ProviderTurnHandle, ProviderTurnRequest, RunId, TraitError};

pub struct ProductionWorkerLaunch {
    pub worktree_paths: BTreeMap<String, PathBuf>,
    pub primary_worktree: PathBuf,
    pub turn: ProviderTurnRequest,
    pub verification_commands: Vec<String>,
    pub verification_timeout: Duration,
    pub budget: BudgetConfig,
    pub continuations_used: u32,
}

impl ProductionWorkerLaunch {
    fn bind(&mut self) -> Result<String, TraitError> {
        let primary = &self.primary_worktree;
        let workspace = &mut self.turn.workspace;
        let root = workspace.workspace_root.canonicalize().map_err(|e| {
            TraitError::InvalidArgument(format!("cannot resolve workspace root: {e}"))
        })?;
        if primary == &root
            || !self.worktree_paths.values().any(|p| p == primary)
            || workspace
                .worktree_path
                .as_ref()
                .is_some_and(|p| p != primary)
        {
            return Err(TraitError::Unauthorized(
                "expected a provisioned worktree".into(),
            ));
        }
        let verified = verify_registered_worktree(&root, primary)
            .map_err(|e| TraitError::Unauthorized(e.to_string()))?;
        if !verified.is_linked_worktree || verified.canonical_worktree != *primary {
            return Err(TraitError::Unauthorized(
                "expected a canonical linked worktree".into(),
            ));
        }

        let options = &mut self.turn.options;
        let binding = options
            .get("binding")
            .ok_or_else(|| TraitError::InvalidArgument("missing scoped worker binding".into()))?;
        let binding: ExecutionBinding = serde::Deserialize::deserialize(binding)
            .map_err(|e| TraitError::InvalidArgument(format!("invalid worker binding: {e}")))?;
        binding
            .validate()
            .map_err(|e| TraitError::InvalidArgument(e.into()))?;
        let (checkout, identity, profile) = match &binding {
            ExecutionBinding::ScopedWrite {
                checkout, identity, ..
            } => (checkout, identity, "scoped_write"),
            ExecutionBinding::CheckoutReadOnly { checkout, identity } => {
                (checkout, identity, "checkout_read_only")
            }
            _ => {
                return Err(TraitError::Unauthorized(
                    "worker binding must be scoped".into(),
                ));
            }
        };
        if Path::new(checkout.as_str()) != primary {
            return Err(TraitError::Unauthorized(
                "binding does not name the primary worktree".into(),
            ));
        }
        if options.get("profile").is_some_and(|p| p != profile) {
            return Err(TraitError::InvalidArgument(
                "worker profile conflicts with binding".into(),
            ));
        }
        let (_, directory_id) = verify_binding_directory_identity(
            primary,
            identity.as_str(),
            options.get("directoryId").and_then(|v| v.as_str()),
        )
        .map_err(|e| TraitError::Unauthorized(e.into()))?;
        options.insert("directoryId".into(), directory_id.clone().into());
        options.insert("profile".into(), profile.into());
        workspace.worktree_path = Some(primary.clone());
        Ok(directory_id)
    }
}

#[derive(Debug)]
pub struct WorkerExecutionOutcome {
    pub status: WorkerTurnStatus,
    pub worktree_path: PathBuf,
    pub assistant_output: String,
    pub tokens_used: u64,
    pub compaction_warning: bool,
    pub pressure: ContextWatchdogDecision,
    pub verification_records: Vec<VerificationCommandRecord>,
    pub test_output: String,
}

/// The frozen provider handle has no telemetry. Read the terminal report for that
/// exact turn, never a session-wide usage total or the assistant's text.
pub struct ProviderTurnReport {
    handle: ProviderTurnHandle,
    status: WorkerTurnStatus,
    text: String,
    tokens_used: Option<u64>,
    compaction_warning: bool,
}

// OhMyPiRuntime stores only assistant text. Observe its existing ACP exchange
// before the bridge consumes the usage, compaction and terminal frames.
#[derive(Default)]
struct PromptObservation {
    id: Value,
    session_id: String,
    tokens_used: Option<u64>,
    compaction_warning: bool,
    status: Option<WorkerTurnStatus>,
}

impl PromptObservation {
    fn observe(&mut self, message: &JsonRpcMessage) {
        match message {
            JsonRpcMessage::Notification {
                method,
                params: Some(params),
                ..
            } if params["sessionId"].as_str() == Some(self.session_id.as_str()) => {
                match method.as_str() {
                    OMP_COMPACTION_START_METHOD | OMP_COMPACTION_END_METHOD => {
                        self.compaction_warning = true;
                    }
                    "session/update" if params["update"]["sessionUpdate"] == "usage_update" => {
                        self.tokens_used = params["update"]["used"].as_u64();
                    }
                    _ => {}
                }
            }
            JsonRpcMessage::Response {
                id,
                result: Some(result),
                error: None,
                ..
            } if *id == self.id => {
                self.tokens_used = result["usage"]["totalTokens"].as_u64().or(self.tokens_used);
                self.status = match result["stopReason"].as_str() {
                    Some("end_turn" | "completed") => Some(WorkerTurnStatus::Completed),
                    Some("cancelled") => Some(WorkerTurnStatus::Cancelled),
                    Some("failed" | "error") => Some(WorkerTurnStatus::Failed),
                    _ => None,
                };
            }
            _ => {}
        }
    }
}

#[derive(Clone, Default)]
struct OmpCapture {
    prompt: Arc<Mutex<Option<PromptObservation>>>,
    outputs: TurnOutputStore,
}

impl OmpCapture {
    async fn report(self, handle: ProviderTurnHandle) -> Result<ProviderTurnReport, TraitError> {
        let prompt = self
            .prompt
            .lock()
            .await
            .take()
            .filter(|p| p.session_id == handle.provider_session_id)
            .ok_or_else(|| TraitError::Conflict("missing or mismatched ACP prompt".into()))?;
        let text = self
            .outputs
            .take(handle.run_id.as_str())
            .ok_or_else(|| TraitError::Unavailable("missing ACP turn output".into()))?;
        Ok(ProviderTurnReport {
            handle,
            status: prompt
                .status
                .ok_or_else(|| TraitError::Unavailable("missing terminal ACP result".into()))?,
            text,
            tokens_used: prompt.tokens_used,
            compaction_warning: prompt.compaction_warning,
        })
    }
}

struct ObservedTransport<T> {
    inner: T,
    prompt: Arc<Mutex<Option<PromptObservation>>>,
}

#[async_trait]
impl<T: AcpTransport> AcpTransport for ObservedTransport<T> {
    async fn send(&self, msg: JsonRpcMessage) -> Result<(), AcpError> {
        if let JsonRpcMessage::Request {
            id,
            method,
            params: Some(params),
            ..
        } = &msg
            && method == "session/prompt"
            && let Some(session_id) = params["sessionId"].as_str()
        {
            *self.prompt.lock().await = Some(PromptObservation {
                id: id.clone(),
                session_id: session_id.to_owned(),
                ..Default::default()
            });
        }
        self.inner.send(msg).await
    }

    async fn recv(&self) -> Result<Option<JsonRpcMessage>, AcpError> {
        let message = self.inner.recv().await?;
        if let Some(frame) = &message
            && let Some(prompt) = self.prompt.lock().await.as_mut()
        {
            prompt.observe(frame);
        }
        Ok(message)
    }

    async fn shutdown(&self) -> Result<(), AcpError> {
        self.inner.shutdown().await
    }
}

impl ProviderTurnReport {
    pub fn from_driver(
        outcome: TurnExecutionOutcome,
        compaction_warning: bool,
    ) -> Result<Self, TraitError> {
        let mut usage = Vec::new();
        let mut status = None;
        for event in outcome.events {
            match event {
                DriverStreamEvent::UsageObserved { usage: mut record } => {
                    // Codex emits a separate `tokenUsage.last` delta for each request
                    // but assigns every delta the same turn-wide deduplication key.
                    if record.provider == "codex" {
                        record.dedupe_key = None;
                    }
                    usage.push(record);
                }
                // Drivers also synthesize "cancelled" from their local abort flag.
                // That flag is not an acknowledgement from the provider.
                DriverStreamEvent::TurnCancelled { reason } if reason != "cancelled" => {
                    status = Some(WorkerTurnStatus::Cancelled)
                }
                DriverStreamEvent::TurnCompleted { .. } => {
                    status = Some(WorkerTurnStatus::Completed)
                }
                _ => {}
            }
        }
        if usage.is_empty() {
            usage.extend(outcome.usage);
        }
        let status = status
            .ok_or_else(|| TraitError::Unavailable("missing terminal driver event".into()))?;
        if usage
            .iter()
            .any(|r| r.session_id != outcome.handle.provider_session_id)
        {
            return Err(TraitError::Conflict("wrong provider usage session".into()));
        }
        let tokens_used = aggregate_usage_records(usage)
            .into_iter()
            .map(|r| r.totals.total_tokens())
            .reduce(u64::saturating_add);
        Ok(Self {
            handle: outcome.handle,
            status: if outcome.cancelled {
                WorkerTurnStatus::Cancelled
            } else {
                status
            },
            text: outcome.text,
            tokens_used,
            compaction_warning,
        })
    }
}

// The scheduler fences dispatch and joins aborted tasks before requesting stops.
// Retain the actual children, not a notification owned by the dropped turn future.
#[derive(Default)]
pub(crate) struct TurnProcesses {
    transport: OnceLock<Arc<dyn AcpTransport>>,
    verifier: Mutex<Option<VerificationChild>>,
}

impl TurnProcesses {
    pub(crate) fn track(&self, transport: Arc<dyn AcpTransport>) -> Result<Arc<dyn AcpTransport>, AcpError> {
        self.transport.set(transport.clone())
            .map_err(|_| AcpError::Protocol("Duplicate execution turn launch".into()))?;
        Ok(transport)
    }

    pub(crate) async fn stop(&self) -> Result<(), TraitError> {
        let provider = async {
            if let Some(transport) = self.transport.get() {
                transport.shutdown().await.map_err(TraitError::from)?;
            }
            Ok::<_, TraitError>(())
        };
        let verifier = async {
            let mut active = self.verifier.lock().await;
            if let Some(child) = active.as_mut() {
                child.stop().await.map_err(|e| TraitError::Unavailable(e.to_string()))?;
                *active = None;
            }
            Ok::<_, TraitError>(())
        };
        let (provider, verifier) = tokio::join!(provider, verifier);
        provider.and(verifier)
    }
}

pub struct WorkerRuntimeAdapter {
    launch: ProductionWorkerLaunch,
    control: WorkerInterrupt,
    processes: Arc<TurnProcesses>,
}

impl WorkerRuntimeAdapter {
    pub fn new(provider: Arc<dyn ProviderRuntime>, launch: ProductionWorkerLaunch) -> Self {
        Self::with_processes(provider, launch, Arc::default())
    }

    fn with_processes(
        provider: Arc<dyn ProviderRuntime>,
        launch: ProductionWorkerLaunch,
        processes: Arc<TurnProcesses>,
    ) -> Self {
        Self {
            control: WorkerInterrupt {
                provider,
                session_id: launch.turn.run_id.clone(),
                stopping: CancellationToken::new(),
                terminated: CancellationToken::new(),
            },
            processes,
            launch,
        }
    }

    pub(crate) fn for_omp(
        runtime: OhMyPiRuntime,
        launch: ProductionWorkerLaunch,
    ) -> (
        Arc<TurnProcesses>,
        impl Future<Output = Result<WorkerExecutionOutcome, TraitError>>,
    ) {
        let capture = OmpCapture::default();
        let prompt = capture.prompt.clone();
        let processes = Arc::new(TurnProcesses::default());
        let owner = processes.clone();
        let runtime = runtime
            .with_turn_outputs(capture.outputs.clone())
            .with_transport_factory(Arc::new(move |spec| {
                owner.track(Arc::new(ObservedTransport {
                    inner: StdioAcpTransport::spawn(spec)?,
                    prompt: prompt.clone(),
                }))
            }));
        let adapter = Self::with_processes(Arc::new(runtime), launch, processes.clone());
        (
            processes,
            adapter.run_worker_turn(move |handle| capture.report(handle)),
        )
    }

    pub fn interrupt_handle(&self) -> WorkerInterrupt {
        self.control.clone()
    }

    pub async fn run_worker_turn<F, Fut>(
        self,
        read_report: F,
    ) -> Result<WorkerExecutionOutcome, TraitError>
    where
        F: FnOnce(ProviderTurnHandle) -> Fut,
        Fut: Future<Output = Result<ProviderTurnReport, TraitError>>,
    {
        let Self {
            mut launch,
            control,
            processes,
        } = self;
        let (launch, directory_id) =
            tokio::task::spawn_blocking(move || launch.bind().map(|id| (launch, id)))
                .await
                .map_err(|e| TraitError::Internal(e.to_string()))??;
        if control.stopping.is_cancelled() {
            return Err(TraitError::Conflict("worker already stopping".into()));
        }
        let handle = control.provider.start_turn(launch.turn).await?;
        if handle.run_id != control.session_id {
            return Err(TraitError::Conflict("wrong provider run".into()));
        }
        let report = read_report(handle.clone()).await?;
        if report.handle != handle {
            return Err(TraitError::Conflict("wrong provider turn report".into()));
        }
        let tokens_used = report
            .tokens_used
            .filter(|n| *n > 0)
            .ok_or_else(|| TraitError::Unavailable("missing provider turn usage".into()))?;
        let pressure = ContextWatchdog::evaluate_pressure(
            tokens_used,
            report.compaction_warning,
            launch.budget,
            launch.continuations_used,
        );
        let verification_records = if report.status == WorkerTurnStatus::Completed {
            VerificationRunner::run_bound_commands(
                &launch.primary_worktree,
                &directory_id,
                &launch.verification_commands,
                launch.verification_timeout,
                &control.stopping,
                &mut *processes.verifier.lock().await,
            )
            .await
            .map_err(|e| TraitError::Unavailable(format!("verification failed: {e}")))?
        } else {
            Vec::new()
        };
        // Only a matching terminal report and successful verifier cleanup confirm exit.
        control.terminated.cancel();
        let test_output = serde_json::to_string(&verification_records)
            .map_err(|e| TraitError::Internal(e.to_string()))?;
        Ok(WorkerExecutionOutcome {
            status: if control.stopping.is_cancelled() {
                WorkerTurnStatus::Interrupted
            } else {
                report.status
            },
            worktree_path: launch.primary_worktree,
            assistant_output: report.text,
            tokens_used,
            compaction_warning: report.compaction_warning,
            pressure,
            verification_records,
            test_output,
        })
    }
}

#[derive(Clone)]
pub struct WorkerInterrupt {
    provider: Arc<dyn ProviderRuntime>,
    session_id: RunId,
    stopping: CancellationToken,
    terminated: CancellationToken,
}

#[derive(Debug, PartialEq, Eq)]
pub struct StopConfirmation {
    pub session_id: RunId,
}

#[derive(Debug, Error)]
pub enum InterruptError {
    #[error("unconfirmed stop for {session_id}: {source}")]
    UnconfirmedStop {
        session_id: RunId,
        #[source]
        source: TraitError,
    },
}

impl WorkerInterrupt {
    pub async fn interrupt_and_confirm(
        &self,
        session_id: &RunId,
        timeout: Duration,
    ) -> Result<StopConfirmation, InterruptError> {
        let unconfirmed = |source| InterruptError::UnconfirmedStop {
            session_id: session_id.clone(),
            source,
        };
        if session_id != &self.session_id {
            return Err(unconfirmed(TraitError::NotFound(session_id.to_string())));
        }
        self.stopping.cancel();
        tokio::time::timeout(timeout, async {
            self.provider
                .interrupt_turn(session_id)
                .await
                .map_err(unconfirmed)?;
            self.terminated.cancelled().await;
            Ok(StopConfirmation {
                session_id: session_id.clone(),
            })
        })
        .await
        .map_err(|_| {
            unconfirmed(TraitError::Unavailable(
                "interrupt or terminal confirmation timed out".into(),
            ))
        })?
    }
}

#[cfg(test)]
#[path = "runtime_adapter_tests.rs"]
mod tests;
