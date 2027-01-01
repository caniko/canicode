//! Unified WebSocket RPC dispatcher, HTTP route composer, P5 metrics-only tracing
//! middleware, and live server adapters bridging P4A–P4D + P5.1/P5.3 modules.

#![forbid(unsafe_code)]

#[path = "ws_execution_runs.rs"]
mod ws_execution_runs;
#[path = "ws_settings.rs"]
mod ws_settings;
#[path = "ws_terminal.rs"]
mod ws_terminal;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use canicode_protocol::auth::{AuthEnvironmentScope, AuthWebSocketTicketUse};
use canicode_protocol::environment::{ExecutionEnvironmentDescriptor, ROUTE_WEBSOCKET};
use canicode_protocol::execution_plans::{
    ExecutionPlanStaleResolutionError, ExecutionPlanStaleResolutionReason,
    ExecutionPlansCheckInput, ExecutionPlansCommissioningInput, ExecutionPlansContextInput,
    ExecutionPlansDeleteInput, ExecutionPlansGetInput, ExecutionPlansListInput,
    ExecutionPlansPrepareInput, ExecutionPlansSetDefaultsInput,
};
use canicode_protocol::orchestration::{
    OrchestrationProjectShell, OrchestrationV2Actor, OrchestrationV2AppThread,
    OrchestrationV2AppThreadLineage, OrchestrationV2CreationSource, OrchestrationV2DomainEvent,
    OrchestrationV2PaperclipPolicy, OrchestrationV2ShellSnapshot, OrchestrationV2ShellStreamItem,
    OrchestrationV2SubscribeShellInput, OrchestrationV2SubscribeThreadInput,
    OrchestrationV2ThreadShell, OrchestrationV2ThreadStreamItem, PaperclipSandbox,
    PaperclipSandboxPermissions,
};
use canicode_protocol::p5::capability::CapabilityDecisionScope;
use canicode_protocol::composer_draft::{
    ChatAttachment, ComposerDraftsStreamEvent, ComposerDraftsSyncInput, ComposerDraftsSyncResult,
    SyncedComposerDraftDeleteReason, SyncedComposerDraftKey, SyncedComposerDraftKind,
    SyncedComposerDraftPayload, SyncedComposerDraftRecord, compare_composer_draft_records,
};
use canicode_protocol::p5::evidence::{
    BoundTargetV1, ExecutionBinding, ExecutionEvidenceState, ExecutionOutcome, ObservedTargetV1,
    SUPPLIED_ONLY_PROFILE_V1, SuppliedOnlyProfileV1, TARGET_VERSION_V1,
};
use canicode_protocol::execution_runs::{
    EXECUTION_RUNS_WS_METHODS, VerificationCommandRecord, WS_METHOD_EXECUTION_RUNS_EVENTS,
};
#[cfg(test)]
use canicode_protocol::execution_runs::WS_METHOD_EXECUTION_RUNS_START;
use canicode_protocol::p5::preflight::{
    BodylessPreflightRequest, SuppliedOnlyDelegationRequest, WireEffortLevel, WriteScopeIsolation,
};
use canicode_protocol::primitives::{
    CanonicalAbsPath, CommandId, EnvironmentId, EventId, ExtraFields, GitRefName, IsoDateTime,
    MessageId, ModelSelection, OptionalNullable, PositiveInt, ProjectId as ProtocolProjectId,
    ProviderDriverKind, ProviderInstanceId, ProviderInteractionMode, ProviderOptionChoice,
    ProviderOptionDescriptor, RunId as ProtocolRunId, RuntimeMode, SelectProviderOptionRole,
    Sha256Hex, StrictNonEmptyString, StrictSingleLineId, ThreadId, TrimmedNonEmptyString, TurnItemId,
};
use canicode_protocol::rpc::{
    EXECUTION_PLANS_WS_METHODS, RpcCauseReason, RpcExit, RpcFromServer, RpcRequestId,
    WS_METHOD_ASSETS_CREATE_URL, WS_METHOD_ATTACHMENTS_CREATE_UPLOAD_URL,
    WS_METHOD_COMPOSER_DRAFTS_SUBSCRIBE, WS_METHOD_COMPOSER_DRAFTS_SYNC,
    WS_METHOD_EXECUTION_PLANS_CHECK, WS_METHOD_EXECUTION_PLANS_COMMISSIONING,
    WS_METHOD_EXECUTION_PLANS_CONTEXT, WS_METHOD_EXECUTION_PLANS_DELETE,
    WS_METHOD_EXECUTION_PLANS_GET, WS_METHOD_EXECUTION_PLANS_LIST,
    WS_METHOD_EXECUTION_PLANS_PREPARE, WS_METHOD_EXECUTION_PLANS_SET_DEFAULTS,
    WS_METHOD_ORCHESTRATION_DISPATCH_COMMAND, WS_METHOD_ORCHESTRATION_LAUNCH_THREAD,
    WS_METHOD_ORCHESTRATION_GET_PAPERCLIP_ADMISSION_STATUS,
    WS_METHOD_ORCHESTRATION_GET_THREAD_PROJECTION, WS_METHOD_ORCHESTRATION_SUBSCRIBE_SHELL,
    WS_METHOD_ORCHESTRATION_SUBSCRIBE_THREAD, WS_METHOD_SERVER_GET_CONFIG, WS_METHOD_SERVER_PROBE,
    WS_METHOD_SUBSCRIBE_AUTH_ACCESS, WS_METHOD_SUBSCRIBE_SERVER_CONFIG,
    WS_METHOD_SUBSCRIBE_SERVER_LIFECYCLE, WS_METHOD_SUBSCRIBE_TERMINAL_METADATA,
    WS_METHOD_TERMINAL_ATTACH, WS_METHOD_TERMINAL_CLEAR, WS_METHOD_TERMINAL_CLOSE,
    WS_METHOD_TERMINAL_OBSERVE, WS_METHOD_TERMINAL_OPEN, WS_METHOD_TERMINAL_RESIZE,
    WS_METHOD_TERMINAL_RESTART, WS_METHOD_TERMINAL_WRITE,
};
use canicode_protocol::wire::{PROTOCOL_HEADER, PROTOCOL_VERSION, PROTOCOL_VERSION_TEXT};
use chrono::Utc;
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, Notify, broadcast, mpsc};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use tracing::Instrument;
use uuid::Uuid;

use crate::android_share::{
    AndroidShareQueue, AndroidShareRouteState, AndroidShareService, AndroidShareSettingsSnapshot,
    StorageAndroidShareAuthenticator, android_share_router, parse_policy_from_env,
};
use crate::auth::{
    AuthError, AuthService, AuthenticatedSession, RequestAuthContext, auth_scope_required_pair,
    parse_dpop_auth_header, scope_to_str,
};
use crate::capabilities::evidence_repo::{
    CompletionVerificationInput, InvocationRepository, InvocationScope, TerminalCommitInput,
};
use crate::capabilities::resolver::{
    CapabilityCatalogSnapshot, CapabilityCatalogSource, CapabilityResolver,
    DispatchDelegationInput, ModelCatalogEntry, OrchestratorCapabilitiesQuery,
    PreflightEvaluationContext, ProviderCatalogEntry, ReadOnlyDelegationGrant,
    ScopedDelegationGrant, SuppliedOnlyDelegationGrant, execution_runs_v1_enabled,
};
use crate::capabilities::supplied_only::{
    SuppliedOnlyAdmissionContext, SuppliedOnlyCoordinator, SuppliedOnlyDispatchReceipt,
    SuppliedOnlyPolicyGate, SuppliedOnlyPolicyVerdict,
};
use crate::cli::osc::{ENV_CANICODE_OSC_STATUS, TerminalOscStatusSink};
use crate::devices::{LocalAdbConfig, LocalAdbTransport, SshAdbConfig, SshAdbTransport};
use crate::execution_plans::repository::{ExecutionPlanConflictReason, ExecutionPlansRepository};
use crate::execution_plans::routing::{
    ExecutionPlanRouting, IsolationProfileDescriptor, PolicyRouteDecision, PolicyRouteEvaluator,
    PolicyRouteRequest, RoutingCatalogSnapshot, RoutingCatalogSource, RoutingModelEntry,
    RoutingProviderEntry,
};
use crate::execution_plans::service::{ExecutionPlansError, ProjectLookup, ProjectRecord};
use crate::{ExecutionPlansService, ExecutionRunsService};
use crate::execution_runs::review_coordinator::{
    BoundReviewWorker, ReviewCompletion, ReviewRunStatus, ReviewRuntime,
    ReviewSessionLaunch, ReviewTargetSpec, TraitBackedReviewLifecycle,
};
use crate::execution_runs::runtime_adapter::TurnProcesses;
use crate::execution_runs::scheduler::{ExecutionRunScheduler, ExecutionWorkerRuntime, SchedulerError};
use crate::http::assets::AssetService;
use crate::http::router::{
    P4aHttpState, apply_browser_cors_headers, build_p4a_router, ensure_non_101_date_header,
};
use crate::mcp::{ExecutionRunsTools, verified_client_scope};
use crate::mcp::access::{McpClientAccess, McpInvocationScope};
use crate::mcp::http::{
    McpAuthenticator, McpCallError, McpHttpServerState, McpToolExecutor, build_mcp_router,
    PaperclipDispatchResolver, PaperclipProjectCheckout, PaperclipThreadDispatchState,
};
use crate::mcp::readiness::{McpFamilyReadinessEvaluator, McpReadinessSnapshot};
use crate::mcp::toolkits::McpToolkitRegistry;
use crate::orchestration::OrchestrationRuntime;
use crate::orchestration::decider::{
    DeciderContext, DispatchMode, OrchestrationCommand, ThreadDeciderState, decide,
};
use crate::orchestration::outbox::{
    EffectExecutionOutcome, EffectExecutor, EffectWorker, OrchestrationEffect,
    OrchestrationEffectRequest,
};
use crate::orchestration::sink::CommitCommandInput;
use crate::orchestration::store::{
    CommandReceipt, CommandReceiptStatus, CoreLedgerSink, EVENT_LOG_PRUNED_THROUGH, ProjectChange, StoreError,
    encode_event_command_id, load_thread_projection_in_conn, load_thread_shell_in_conn,
};
use crate::policy::commissioning::{
    CommissioningProjectProbe, InProcessNativeCommissioningEvaluator, IsolationProfiles,
    PolicyCommissioning, ValidatedIsolationProfile,
};
use crate::policy::paperclip::{
    ADMISSION_PUBLIC_KEY_FILE_ENV, ADMITTED_LAUNCH_TOOL, PaperclipAdmission, PaperclipDispatchPolicy,
    allowed_thread_selection, initial_message_command_id, pinned_runtime_mode, start_admission_command_id,
};
use crate::policy::policy_sink::PolicySink;
use crate::prompts::orchestration_instructions::WorkerProfile;
use crate::providers::acp::{
    AcpError, AcpRegistryRuntime, AcpRegistrySettings, AcpSessionBridge, AcpSessionConfig,
    AcpSpawnSpec, AcpTransport, JsonRpcMessage, StdioAcpTransport,
};
use crate::providers::antigravity::{AntigravityDriver, AntigravityDriverConfig};
use crate::providers::claude::{ClaudeDriver, ClaudeDriverConfig};
use crate::providers::codex::{CodexDriver, CodexDriverConfig};
use crate::providers::TurnOutputStore;
use crate::providers::ohmypi::{
    OhMyPiLaunchSettings, OhMyPiRuntime, OmpFourWayEvaluation, REASON_WORKER_PROFILE_UNSUPPORTED,
    UnixListenerHealthProbe, WorkerProfileConfig, evaluate_four_way_profiles,
    resolve_directory_identity,
};
use crate::providers::opencode::{OpenCodeDriver, OpenCodeDriverConfig};
use crate::providers::pi::{PiDriver, PiDriverConfig};
use crate::storage::{
    ServerRuntimeBootstrap, Storage, ensure_private_dir, find_executable_in_env,
};
use crate::systemd::system_hostname;
use crate::terminal::service::{TerminalOpenRequest, TerminalService};
use crate::terminal::worktree::WorkspaceAdmitter;
use crate::traits::{
    OscStatusSink, ProjectId as TraitProjectId, ProviderRuntime, ProviderTurnHandle,
    ProviderTurnRequest, RunId as TraitRunId, TraitError, WorkspaceHandle,
};

pub const WS_METHOD_PROJECTS_ENSURE_SCRATCH: &str = "projects.ensureScratch";
pub const WS_METHOD_PROJECTS_MUTATE: &str = "projects.mutate";
pub const WS_METHOD_ORCHESTRATION_SEARCH_THREADS: &str = "orchestration.searchThreads";
pub const WS_METHOD_ORCHESTRATION_GET_PAPERCLIP_ADMISSION_RECEIPT: &str =
    "orchestration.getPaperclipAdmissionReceipt";
pub const WS_METHOD_ORCHESTRATION_GET_PAPERCLIP_RUN_DRAIN_STATE: &str =
    "orchestration.getPaperclipRunDrainState";
pub const WS_METHOD_TOOLS_LIST: &str = "tools.list";
pub const WS_METHOD_SERVER_GET_SETTINGS: &str = "server.getSettings";
pub const WS_METHOD_SERVER_UPDATE_SETTINGS: &str = "server.updateSettings";
/// Returns `true` when `method` belongs to P5 `executionPlans.*` or `executionRuns.*`
/// and must strictly emit method-metrics-only tracing spans (zero plan Markdown,
/// node paths, or handoff text).
pub fn is_p5_metrics_only_method(method: &str) -> bool {
    EXECUTION_PLANS_WS_METHODS.contains(&method) || EXECUTION_RUNS_WS_METHODS.contains(&method)
}

/// Static error discriminant tag suitable for metrics-only tracing (never includes
/// raw error messages, user Markdown, file paths, or handoff text).
pub fn execution_plans_error_tag(err: &ExecutionPlansError) -> &'static str {
    match err {
        ExecutionPlansError::ProjectNotFound(_) => "ExecutionPlanProjectNotFound",
        ExecutionPlansError::Invalid(_) => "ExecutionPlanInvalid",
        ExecutionPlansError::StaleResolution(_) => "ExecutionPlanStaleResolutionError",
        ExecutionPlansError::Conflict(_) => "ExecutionPlanConflict",
        ExecutionPlansError::Routing(_) => "ExecutionPlanRoutingError",
        ExecutionPlansError::Repo(_) => "ExecutionPlanRepositoryError",
        ExecutionPlansError::Trait(_) => "ExecutionPlanTraitError",
        ExecutionPlansError::Internal(_) => "ExecutionPlanInternalError",
    }
}

/// Static error discriminant tag for `executionRuns.*` metrics-only spans.
pub fn scheduler_error_tag(err: &SchedulerError) -> &'static str {
    match err {
        SchedulerError::FeatureDisabled => "ExecutionRunsDisabledError",
        SchedulerError::Invalid(_) => "ExecutionRunInvalidError",
        SchedulerError::Conflict(_) => "ExecutionRunConflictError",
        SchedulerError::NotFound(_) => "ExecutionRunNotFoundError",
        SchedulerError::FutureRevision { .. } => "ExecutionRunFutureRevisionError",
        SchedulerError::RevisionGap { .. } => "ExecutionRunRevisionGapError",
        SchedulerError::Failed(_) => "ExecutionRunFailedError",
        SchedulerError::BaseRef(_) => "ExecutionRunBaseRefError",
        SchedulerError::PrivateRefCommit(_) => "ExecutionRunPrivateRefError",
        SchedulerError::Review(_) => "ExecutionRunReviewError",
        SchedulerError::Routing(_) => "ExecutionRunRoutingError",
        SchedulerError::PlansRepo(_) => "ExecutionRunPlansRepoError",
        SchedulerError::RunsRepo(_) => "ExecutionRunRunsRepoError",
        SchedulerError::Evidence(_) => "ExecutionRunEvidenceError",
        SchedulerError::Trait(_) => "ExecutionRunTraitError",
    }
}

/// Creates a strictly metrics-only tracing span for P5 WS RPC methods.
///
/// Fields are bounded exclusively to scalar metrics (`rpc.method`, `rpc.ok`,
/// `rpc.error_tag`, `rpc.duration_ms`, `rpc.execution_runs_enabled`). Plan Markdown,
/// node paths, workspace roots, and handoff prose are NEVER attached.
pub fn p5_metrics_only_span(method: &str, execution_runs_enabled: Option<bool>) -> tracing::Span {
    tracing::info_span!(
        "canicode.ws.p5_rpc",
        rpc.method = method,
        rpc.ok = tracing::field::Empty,
        rpc.error_tag = tracing::field::Empty,
        rpc.duration_ms = tracing::field::Empty,
        rpc.execution_runs_enabled = execution_runs_enabled,
    )
}

fn record_p5_span_outcome(
    span: &tracing::Span,
    ok: bool,
    error_tag: &'static str,
    started: Instant,
) {
    let duration_ms = started.elapsed().as_millis() as u64;
    span.record("rpc.ok", ok);
    span.record("rpc.error_tag", error_tag);
    span.record("rpc.duration_ms", duration_ms);
}

fn now_iso() -> IsoDateTime {
    IsoDateTime::new(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .expect("RFC3339 timestamp is valid IsoDateTime")
}

fn driver_kind(slug: &str) -> ProviderDriverKind {
    ProviderDriverKind::new_strict(slug).expect("static provider driver slug is valid")
}

/// Registry of all 7 active Rust `ProviderRuntime` drivers.
pub struct ProviderRegistry {
    builtins: BTreeMap<String, Arc<dyn ProviderRuntime>>,
    configured: RwLock<BTreeMap<String, Arc<dyn ProviderRuntime>>>,
    turn_outputs: TurnOutputStore,
    omp: OhMyPiLaunchSettings,
    paperclip_sandbox: Option<PathBuf>,
    paperclip_turns: Mutex<BTreeMap<String, LivePaperclipTurn>>,
}

fn validated_paperclip_sandbox(env: &BTreeMap<String, String>) -> Option<PathBuf> {
    if env.contains_key("CANICODE_POLICY_PACK") || env.contains_key("CANICODE_OMP_WIRE_PROFILE") {
        return None;
    }
    let raw = env.get("CANICODE_PAPERCLIP_SANDBOX")?;
    let rest = raw.strip_prefix("/nix/store/")?;
    let (entry, tail) = rest.split_once('/')?;
    if tail != "bin/paperclip-omp" {
        return None;
    }
    let (hash, name) = entry.split_once('-')?;
    if hash.len() != 32
        || !hash
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        || name.is_empty()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'+' | b'-'))
    {
        return None;
    }
    let path = PathBuf::from(raw);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = std::fs::metadata(&path).ok()?;
        if !meta.is_file() || meta.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    Some(path)
}

fn parse_wire_efforts(raw: Option<&String>, default: &[WireEffortLevel]) -> Vec<WireEffortLevel> {
    let parsed: Vec<WireEffortLevel> = raw
        .map(|s| {
            s.split(',')
                .filter_map(|part| WireEffortLevel::parse_strict(part.trim()))
                .collect()
        })
        .unwrap_or_default();
    if parsed.is_empty() {
        default.to_vec()
    } else {
        parsed
    }
}

fn build_ohmypi_launch_settings(env: &BTreeMap<String, String>) -> OhMyPiLaunchSettings {
    let omp_bin = env
        .get("CANICODE_OMP_BIN")
        .cloned()
        .unwrap_or_else(|| "omp".to_owned());
    let mut omp_settings = OhMyPiLaunchSettings::interactive_only(omp_bin);
    let mut custom_models = vec![
        "openai-codex/gpt-6.3-astra".to_owned(),
        "openai-codex/gpt-6.2-sol".to_owned(),
        "antigravity/gemini-4-neon".to_owned(),
    ];
    for key in [
        "CANICODE_OMP_READ_ONLY_MODEL",
        "CANICODE_OMP_SCOPED_MODEL",
        "CANICODE_SUPPLIED_ONLY_MODEL",
        "CANICODE_OMP_SUPPLIED_ONLY_MODEL",
    ] {
        if let Some(model) = env.get(key)
            && !model.trim().is_empty()
            && !custom_models.contains(model)
        {
            custom_models.push(model.clone());
        }
    }
    omp_settings.custom_models = custom_models;
    if let Some(pack) = env.get("CANICODE_POLICY_PACK") {
        omp_settings.policy_pack_path = Some(PathBuf::from(pack));
    }
    if let Some(wt_root) = env.get("CANICODE_OMP_WORKTREE_ROOT").filter(|s| !s.is_empty()) {
        omp_settings.worktree_root = Some(PathBuf::from(wt_root));
    }
    if let Some(ro_bin) = env
        .get("CANICODE_OMP_READ_ONLY_LAUNCHER")
        .or_else(|| env.get("CANICODE_OMP_READ_ONLY_BIN"))
    {
        omp_settings.checkout_read_only = Some(WorkerProfileConfig {
            launcher_path: PathBuf::from(ro_bin),
            listener_socket: env
                .get("CANICODE_OMP_READ_ONLY_SOCKET")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("/run/canicode/omp-read-only.sock")),
            admitted_root: env
                .get("CANICODE_OMP_READ_ONLY_ROOT")
                .or_else(|| env.get("CANICODE_OMP_SCOPED_READ_ONLY_ROOT"))
                .map(PathBuf::from),
            expected_profile_name: "read_only".to_owned(),
            expected_model: env
                .get("CANICODE_OMP_READ_ONLY_MODEL")
                .cloned()
                .unwrap_or_else(|| "openai-codex/gpt-6.3-astra".to_owned()),
            configured_efforts: parse_wire_efforts(
                env.get("CANICODE_OMP_SCOPED_READ_ONLY_EFFORTS")
                    .or_else(|| env.get("CANICODE_OMP_READ_ONLY_EFFORTS")),
                &[WireEffortLevel::High, WireEffortLevel::Xhigh],
            ),
        });
    }
    if let Some(sc_bin) = env
        .get("CANICODE_OMP_SCOPED_LAUNCHER")
        .or_else(|| env.get("CANICODE_OMP_SCOPED_BIN"))
    {
        omp_settings.scoped_write = Some(WorkerProfileConfig {
            launcher_path: PathBuf::from(sc_bin),
            listener_socket: env
                .get("CANICODE_OMP_SCOPED_SOCKET")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("/run/canicode/omp-scoped.sock")),
            admitted_root: env.get("CANICODE_OMP_SCOPED_ROOT").map(PathBuf::from),
            expected_profile_name: "scoped".to_owned(),
            expected_model: env
                .get("CANICODE_OMP_SCOPED_MODEL")
                .cloned()
                .unwrap_or_else(|| "openai-codex/gpt-6.2-sol".to_owned()),
            configured_efforts: parse_wire_efforts(
                env.get("CANICODE_OMP_SCOPED_EFFORTS")
                    .or_else(|| env.get("CANICODE_OMP_SCOPED_READ_ONLY_EFFORTS")),
                &[WireEffortLevel::Medium, WireEffortLevel::High],
            ),
        });
    }
    if let Some(so_bin) = env
        .get("CANICODE_OMP_SUPPLIED_ONLY_LAUNCHER")
        .or_else(|| env.get("CANICODE_SUPPLIED_ONLY_WORKER_BIN"))
        .or_else(|| env.get("CANICODE_OMP_SUPPLIED_ONLY_BIN"))
    {
        omp_settings.supplied_only = Some(WorkerProfileConfig {
            launcher_path: PathBuf::from(so_bin),
            listener_socket: env
                .get("CANICODE_SUPPLIED_ONLY_WORKER_SOCKET")
                .or_else(|| env.get("CANICODE_OMP_SUPPLIED_ONLY_SOCKET"))
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("/run/canicode/omp-supplied-only.sock")),
            admitted_root: None,
            expected_profile_name: env
                .get("CANICODE_OMP_SUPPLIED_ONLY_PROFILE")
                .cloned()
                .unwrap_or_else(|| SUPPLIED_ONLY_PROFILE_V1.to_owned()),
            expected_model: env
                .get("CANICODE_SUPPLIED_ONLY_MODEL")
                .or_else(|| env.get("CANICODE_OMP_SUPPLIED_ONLY_MODEL"))
                .or_else(|| env.get("CANICODE_OMP_READ_ONLY_MODEL"))
                .cloned()
                .unwrap_or_else(|| "openai-codex/gpt-6.3-astra".to_owned()),
            configured_efforts: parse_wire_efforts(
                env.get("CANICODE_OMP_SUPPLIED_ONLY_EFFORTS")
                    .or_else(|| env.get("CANICODE_OMP_SCOPED_READ_ONLY_EFFORTS")),
                &[WireEffortLevel::High, WireEffortLevel::Xhigh],
            ),
        });
    }
    omp_settings
}

impl ProviderRegistry {
    pub fn from_env(env: &BTreeMap<String, String>) -> Self {
        Self::with_omp(env, build_ohmypi_launch_settings(env))
    }

    fn with_omp(env: &BTreeMap<String, String>, omp_settings: OhMyPiLaunchSettings) -> Self {
        let mut runtimes: BTreeMap<String, Arc<dyn ProviderRuntime>> = BTreeMap::new();

        let mut codex_cfg = CodexDriverConfig::default();
        if let Some(bin) = env.get("CANICODE_CODEX_BIN") {
            codex_cfg.binary = bin.clone();
        }
        runtimes.insert("codex".to_owned(), Arc::new(CodexDriver::new(codex_cfg)));

        let mut claude_cfg = ClaudeDriverConfig::default();
        if let Some(bin) = env.get("CANICODE_CLAUDE_BIN") {
            claude_cfg.binary = bin.clone();
        }
        runtimes.insert(
            "claudeAgent".to_owned(),
            Arc::new(ClaudeDriver::new(claude_cfg)),
        );

        let turn_outputs = TurnOutputStore::default();
        runtimes.insert(
            "ohmypi".to_owned(),
            Arc::new(
                OhMyPiRuntime::new(omp_settings.clone())
                    .with_turn_outputs(turn_outputs.clone()),
            ),
        );

        let mut opencode_cfg = OpenCodeDriverConfig::default();
        if let Some(url) = env.get("CANICODE_OPENCODE_URL") {
            opencode_cfg.base_url = url.clone();
        }
        runtimes.insert(
            "opencode".to_owned(),
            Arc::new(OpenCodeDriver::new(opencode_cfg)),
        );

        let mut ag_cfg = AntigravityDriverConfig::default();
        if let Some(bin) = env.get("CANICODE_ANTIGRAVITY_BIN") {
            ag_cfg.binary = bin.clone();
        }
        runtimes.insert(
            "antigravity".to_owned(),
            Arc::new(AntigravityDriver::new(ag_cfg)),
        );

        let mut pi_cfg = PiDriverConfig::default();
        if let Some(bin) = env.get("CANICODE_PI_BIN") {
            pi_cfg.binary = bin.clone();
        }
        runtimes.insert("pi".to_owned(), Arc::new(PiDriver::new(pi_cfg)));
        let acp_bin = env
            .get("CANICODE_ACP_REGISTRY_BIN")
            .cloned()
            .unwrap_or_else(|| "acp-agent".to_owned());
        let acp_args = env
            .get("CANICODE_ACP_REGISTRY_ARGS")
            .map(|raw| raw.split_whitespace().map(str::to_owned).collect())
            .unwrap_or_default();
        runtimes.insert(
            "acpRegistry".to_owned(),
            Arc::new(AcpRegistryRuntime::new(AcpRegistrySettings {
                agent_command: PathBuf::from(acp_bin),
                agent_args: acp_args,
                advertised_models: vec!["default".to_owned()],
                supports_read_only_scope: false,
                supports_supplied_only: false,
                version: None,
                extra_env: BTreeMap::new(),
            })),
        );

        let paperclip_sandbox = validated_paperclip_sandbox(env);
        Self {
            builtins: runtimes,
            configured: RwLock::default(),
            turn_outputs,
            omp: omp_settings,
            paperclip_sandbox,
            paperclip_turns: Mutex::default(),
        }
    }

    pub fn from_env_and_settings(env: &BTreeMap<String, String>, state_dir: &Path) -> Self {
        let reg = Self::from_env(env);
        reg.reload_from_settings(state_dir);
        reg
    }

    pub fn reload_from_settings(&self, state_dir: &Path) {
        let settings_path = state_dir.join("settings.json");
        let Ok(raw) = std::fs::read_to_string(&settings_path) else {
            return;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            return;
        };
        self.apply_provider_settings(&val);
    }

    fn apply_provider_settings(&self, val: &Value) {
        let instances = val
            .get("providerInstances")
            .and_then(Value::as_object)
            .or_else(|| val.get("providers").and_then(Value::as_object));
        let mut configured: BTreeMap<String, Arc<dyn ProviderRuntime>> = BTreeMap::new();
        for (instance_id, entry) in instances.into_iter().flatten() {
            if entry["enabled"] == false {
                continue;
            }
            let driver = entry.get("driver").and_then(Value::as_str).unwrap_or("");
            let cfg = entry.get("config").unwrap_or(entry);
            if driver == "acpRegistry"
                || driver == "acp"
                || instance_id.starts_with("acp:")
                || cfg.get("commandPath").is_some()
                || cfg.get("command").is_some()
                || cfg.get("agentCommand").is_some()
            {
                let cmd = cfg
                    .get("commandPath")
                    .or_else(|| cfg.get("command"))
                    .or_else(|| cfg.get("agentCommand"))
                    .or_else(|| cfg.get("binaryPath"))
                    .and_then(Value::as_str)
                    .unwrap_or("acp-agent");
                let args: Vec<String> = cfg
                    .get("commandArgs")
                    .or_else(|| cfg.get("args"))
                    .or_else(|| cfg.get("agentArgs"))
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(str::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
                let extra_env: BTreeMap<String, String> = cfg
                    .get("env")
                    .and_then(Value::as_object)
                    .map(|obj| {
                        obj.iter()
                            .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                            .collect()
                    })
                    .unwrap_or_default();
                let models: Vec<String> = cfg
                    .get("models")
                    .or_else(|| cfg.get("customModels"))
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| {
                                v.as_str()
                                    .or_else(|| v.get("slug").and_then(Value::as_str))
                                    .or_else(|| v.get("id").and_then(Value::as_str))
                                    .map(str::to_owned)
                            })
                            .collect()
                    })
                    .filter(|v: &Vec<String>| !v.is_empty())
                    .unwrap_or_else(|| vec!["default".to_owned()]);
                configured.insert(
                    instance_id.clone(),
                    Arc::new(AcpRegistryRuntime::new(AcpRegistrySettings {
                        agent_command: PathBuf::from(cmd),
                        agent_args: args,
                        advertised_models: models,
                        supports_read_only_scope: false,
                        supports_supplied_only: false,
                        version: None,
                        extra_env,
                    })),
                );
            }
        }
        *self.configured.write().unwrap_or_else(|e| e.into_inner()) = configured;
    }

    pub fn get(&self, driver: &str) -> Option<Arc<dyn ProviderRuntime>> {
        self.configured
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(driver)
            .or_else(|| self.builtins.get(driver))
            .cloned()
    }

    pub fn resolve_by_instance_id(&self, instance_id: &str) -> Option<Arc<dyn ProviderRuntime>> {
        if let Some(exact) = self.get(instance_id) {
            return Some(exact);
        }
        let key = match instance_id {
            "codex" => "codex",
            "claudeAgent" | "claude" => "claudeAgent",
            "ohmypi" | "omp" => "ohmypi",
            "opencode" => "opencode",
            "antigravity" => "antigravity",
            "pi" => "pi",
            id if id == "acpRegistry" || id.starts_with("acp:") => "acpRegistry",
            _ => return None,
        };
        self.get(key)
    }

    pub fn driver_names(&self) -> Vec<String> {
        let configured = self.configured.read().unwrap_or_else(|e| e.into_inner());
        let mut names: Vec<_> = self.builtins.keys().chain(configured.keys()).cloned().collect();
        names.sort_unstable();
        names.dedup();
        names
    }

    pub fn take_turn_output(&self, run_id: &str) -> Option<String> {
        self.turn_outputs.take(run_id)
    }
}

/// SQLite-backed [`ProjectLookup`] querying `projection_projects`.
#[derive(Clone)]
struct StorageProjectLookup {
    storage: Storage,
}

#[async_trait]
impl ProjectLookup for StorageProjectLookup {
    async fn get_project(
        &self,
        project_id: &ProtocolProjectId,
    ) -> Result<Option<ProjectRecord>, TraitError> {
        let id = project_id.as_str().to_owned();
        self.storage
            .read(move |conn| {
                conn.query_row(
                    "SELECT project_id, workspace_root, deleted_at FROM projection_projects WHERE project_id = ?1",
                    params![id],
                    |row| {
                        let pid: String = row.get(0)?;
                        let root: String = row.get(1)?;
                        let deleted_at: Option<String> = row.get(2)?;
                        Ok((pid, root, deleted_at))
                    },
                )
                .optional()
                .map_err(crate::storage::StorageError::from)
            })
            .await
            .map_err(|e| TraitError::Internal(e.to_string()))?
            .map(|(pid, root, deleted_at)| {
                let project_id = ProtocolProjectId::new(pid)
                    .map_err(|e| TraitError::InvalidArgument(e.to_string()))?;
                let deleted_at = deleted_at
                    .map(IsoDateTime::new)
                    .transpose()
                    .map_err(|e| TraitError::InvalidArgument(e.to_string()))?;
                Ok(ProjectRecord {
                    project_id,
                    workspace_root: PathBuf::from(root),
                    deleted_at,
                })
            })
            .transpose()
    }
}

#[async_trait]
impl PolicyRouteEvaluator for canicode_native::policy::openai::Pack {
    async fn evaluate_route(
        &self,
        _project_id: &TraitProjectId,
        request: PolicyRouteRequest,
    ) -> Result<PolicyRouteDecision, TraitError> {
        use crate::execution_plans::routing::PolicyRouteRole;
        use canicode_native::contracts::canicode_policy::Role;

        let route = canicode_native::policy::openai::RouteRequest {
            model: Some(request.model),
            role: match request.role {
                PolicyRouteRole::Leaf => Role::Leaf,
                PolicyRouteRole::Coordinator => Role::Coordinator,
                PolicyRouteRole::Reviewer => Role::Reviewer,
            },
            effort: serde_json::from_value(Value::String(request.effort))
                .map_err(|_| TraitError::InvalidArgument("Invalid policy effort".into()))?,
            mode: serde_json::from_value(Value::String(request.mode))
                .map_err(|_| TraitError::InvalidArgument("Invalid policy mode".into()))?,
            grant: request.grant,
            isolated_read_only: request.isolated_read_only,
            forecast: None,
        };
        let (allowed, plan_driver, plan_route, plan_model) = match self.route(&route) {
            Ok(plan) => (true, plan.driver.to_owned(), plan.route, plan.model),
            Err(_) => (false, String::new(), String::new(), String::new()),
        };
        Ok(PolicyRouteDecision {
            snapshot: self.snapshot.clone(),
            allowed,
            plan_driver,
            plan_route,
            plan_model,
        })
    }
}

/// Live server catalog source shared by `ExecutionPlanRouting`, `PolicyCommissioning`,
/// and `CapabilityResolver`.
struct ServerCatalogSource {
    storage: Storage,
    environment_id: EnvironmentId,
    env: BTreeMap<String, String>,
    omp: OhMyPiLaunchSettings,
}

impl ServerCatalogSource {
    async fn project_workspace_root(&self, project_id: &TraitProjectId) -> Option<PathBuf> {
        let pid = project_id.as_str().to_owned();
        self.storage
            .read(move |conn| {
                conn.query_row(
                    "SELECT workspace_root FROM projection_projects WHERE project_id = ?1 AND deleted_at IS NULL",
                    params![pid],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(crate::storage::StorageError::from)
            })
            .await
            .ok()
            .flatten()
            .map(PathBuf::from)
    }

    fn admitted_worktree_roots(&self) -> Vec<PathBuf> {
        let mut roots = Vec::new();
        for key in [
            "CANICODE_OMP_READ_ONLY_ROOT",
            "CANICODE_OMP_SCOPED_READ_ONLY_ROOT",
            "CANICODE_OMP_WORKTREE_ROOT",
        ] {
            if let Some(raw) = self.env.get(key)
                && let Ok(canon) = std::fs::canonicalize(raw)
                && canon.is_dir()
                && !roots.contains(&canon)
            {
                roots.push(canon);
            }
        }
        roots
    }

    async fn probe_omp_matrix(
        &self,
        project_root: Option<&Path>,
    ) -> (&OhMyPiLaunchSettings, OmpFourWayEvaluation) {
        let settings = &self.omp;
        let matrix = evaluate_four_way_profiles(
            settings,
            &UnixListenerHealthProbe,
            project_root,
            project_root,
            None,
        )
        .await;
        (settings, matrix)
    }

    async fn live_isolation_profiles(&self, project_root: Option<&Path>) -> IsolationProfiles {
        let (_settings, matrix) = self.probe_omp_matrix(project_root).await;
        let read_only = matrix.checkout_read_only.ready.then(|| {
            let model = matrix
                .checkout_read_only
                .verified_model
                .clone()
                .unwrap_or_else(|| "openai-codex/gpt-6.3-astra".to_owned());
            let efforts = matrix
                .checkout_read_only
                .granted_efforts
                .iter()
                .map(|e| e.as_str().to_owned())
                .collect();
            ValidatedIsolationProfile { model, efforts }
        });
        let scoped = matrix.scoped_write.ready.then(|| {
            let model = matrix
                .scoped_write
                .verified_model
                .clone()
                .unwrap_or_else(|| "openai-codex/gpt-6.2-sol".to_owned());
            let efforts = matrix
                .scoped_write
                .granted_efforts
                .iter()
                .map(|e| e.as_str().to_owned())
                .collect();
            ValidatedIsolationProfile { model, efforts }
        });
        let supplied_only = matrix.supplied_only.ready.then(|| {
            let model = matrix
                .supplied_only
                .verified_model
                .clone()
                .unwrap_or_else(|| "openai-codex/gpt-6.3-astra".to_owned());
            let efforts = matrix
                .supplied_only
                .granted_efforts
                .iter()
                .map(|e| e.as_str().to_owned())
                .collect();
            ValidatedIsolationProfile { model, efforts }
        });
        IsolationProfiles {
            worker_present: read_only.is_some() || scoped.is_some() || supplied_only.is_some(),
            read_only,
            scoped,
            supplied_only,
        }
    }
    fn effort_descriptor() -> ProviderOptionDescriptor {
        let choice = |id: &str, label: &str, is_default: Option<bool>| ProviderOptionChoice {
            id: TrimmedNonEmptyString::new(id).expect("valid choice id"),
            label: TrimmedNonEmptyString::new(label).expect("valid choice label"),
            description: None,
            is_default,
        };
        ProviderOptionDescriptor::Select {
            id: TrimmedNonEmptyString::new("thinking").expect("valid id"),
            label: TrimmedNonEmptyString::new("Thinking").expect("valid label"),
            description: None,
            options: vec![
                choice("low", "Low", None),
                choice("medium", "Medium", None),
                choice("high", "High", Some(true)),
                choice("xhigh", "Extra High", None),
            ],
            current_value: Some(TrimmedNonEmptyString::new("high").expect("valid")),
            prompt_injected_values: None,
            role: Some(SelectProviderOptionRole::Reasoning),
        }
    }
    fn has_omp_available(&self, matrix: &OmpFourWayEvaluation) -> bool {
        if matrix.checkout_read_only.ready
            || matrix.scoped_write.ready
            || matrix.supplied_only.ready
        {
            return true;
        }
        if self
            .env
            .get("CANICODE_OMP_BIN")
            .map(String::as_str)
            .filter(|s| !s.trim().is_empty())
            .is_some_and(|p| Path::new(p).is_file())
        {
            return true;
        }
        find_executable_in_env(&self.env, "omp").is_some()
    }
}

#[async_trait]
impl CommissioningProjectProbe for ServerCatalogSource {
    async fn project_omp_models(
        &self,
        project_id: &TraitProjectId,
        _workspace: &WorkspaceHandle,
    ) -> Option<BTreeSet<String>> {
        let project_root = self.project_workspace_root(project_id).await;
        let (_settings, matrix) = self.probe_omp_matrix(project_root.as_deref()).await;
        if !self.has_omp_available(&matrix) {
            return None;
        }
        let mut models = BTreeSet::new();
        models.insert("openai-codex/gpt-6.3-astra".to_owned());
        models.insert("openai-codex/gpt-6.2-sol".to_owned());
        models.insert("antigravity/gemini-4-neon".to_owned());
        for m in [
            matrix.checkout_read_only.verified_model,
            matrix.scoped_write.verified_model,
            matrix.supplied_only.verified_model,
        ]
        .into_iter()
        .flatten()
        {
            models.insert(m);
        }
        Some(models)
    }

    async fn isolation_profiles(
        &self,
        project_id: &TraitProjectId,
        workspace: &WorkspaceHandle,
    ) -> IsolationProfiles {
        let project_root = self.project_workspace_root(project_id).await;
        let eff = workspace.effective_root();
        let probe_root = if let Some(ref root) = project_root {
            Some(root.as_path())
        } else if eff == Path::new("/") {
            None
        } else {
            let in_worktree_pool = self
                .env
                .get("CANICODE_OMP_WORKTREE_ROOT")
                .and_then(|r| std::fs::canonicalize(r).ok())
                .zip(std::fs::canonicalize(eff).ok())
                .is_some_and(|(pool, cand)| cand.starts_with(&pool));
            if in_worktree_pool { None } else { Some(eff) }
        };
        self.live_isolation_profiles(probe_root).await
    }
}

#[async_trait]
impl RoutingCatalogSource for ServerCatalogSource {
    async fn load_routing_catalog(
        &self,
        project_id: &TraitProjectId,
    ) -> Result<Option<RoutingCatalogSnapshot>, TraitError> {
        let project_root = self.project_workspace_root(project_id).await;
        let (_settings, matrix) = self.probe_omp_matrix(project_root.as_deref()).await;
        let supplied_only_v1 = matrix.supplied_only.ready;
        let ro_desc = matrix.checkout_read_only.ready.then(|| {
            let efforts: Vec<String> = matrix
                .checkout_read_only
                .granted_efforts
                .iter()
                .map(|e| e.as_str().to_owned())
                .collect();
            IsolationProfileDescriptor {
                model: matrix
                    .checkout_read_only
                    .verified_model
                    .clone()
                    .unwrap_or_else(|| "openai-codex/gpt-6.3-astra".to_owned()),
                efforts: efforts.clone(),
                reviewer_efforts: Some(efforts),
                read_only_disabled: false,
                existing_worktree: true,
                supplied_only_v1,
            }
        });
        let sc_desc = matrix.scoped_write.ready.then(|| IsolationProfileDescriptor {
            model: matrix
                .scoped_write
                .verified_model
                .clone()
                .unwrap_or_else(|| "openai-codex/gpt-6.2-sol".to_owned()),
            efforts: matrix
                .scoped_write
                .granted_efforts
                .iter()
                .map(|e| e.as_str().to_owned())
                .collect(),
            reviewer_efforts: None,
            read_only_disabled: false,
            existing_worktree: false,
            supplied_only_v1: false,
        });
        let descriptor = Self::effort_descriptor();
        let mut supplied_only_v1_grants = BTreeMap::new();
        if matrix.supplied_only.ready {
            let model = matrix
                .supplied_only
                .verified_model
                .clone()
                .unwrap_or_else(|| "openai-codex/gpt-6.3-astra".to_owned());
            let efforts: Vec<String> = matrix
                .supplied_only
                .granted_efforts
                .iter()
                .map(|e| e.as_str().to_owned())
                .collect();
            supplied_only_v1_grants.insert(model, efforts);
        }
        let omp_available = self.has_omp_available(&matrix);
        let codex_available = find_executable_in_env(&self.env, "codex").is_some();
        let claude_available = find_executable_in_env(&self.env, "claude").is_some();
        let project_default = self.project_default_selection(project_id).await?;
        let providers = vec![
            RoutingProviderEntry {
                instance_id: ProviderInstanceId::new("ohmypi").expect("valid instance id"),
                driver: driver_kind("ohmypi"),
                enabled: true,
                installed: omp_available,
                available: omp_available,
                authenticated: omp_available,
                models: vec![
                    RoutingModelEntry {
                        slug: "openai-codex/gpt-6.3-astra".to_owned(),
                        option_descriptors: vec![descriptor.clone()],
                    },
                    RoutingModelEntry {
                        slug: "openai-codex/gpt-6.2-sol".to_owned(),
                        option_descriptors: vec![descriptor.clone()],
                    },
                    RoutingModelEntry {
                        slug: "antigravity/gemini-4-neon".to_owned(),
                        option_descriptors: vec![descriptor.clone()],
                    },
                ],
                hidden_models: BTreeSet::new(),
                read_only_profile: ro_desc,
                scoped_profile: sc_desc,
                supplied_only_v1_grants,
            },
            RoutingProviderEntry {
                instance_id: ProviderInstanceId::new("codex").expect("valid instance id"),
                driver: driver_kind("codex"),
                enabled: true,
                installed: codex_available,
                available: codex_available,
                authenticated: codex_available,
                models: vec![RoutingModelEntry {
                    slug: "gpt-5.4".to_owned(),
                    option_descriptors: vec![descriptor.clone()],
                }],
                hidden_models: BTreeSet::new(),
                read_only_profile: None,
                scoped_profile: None,
                supplied_only_v1_grants: BTreeMap::new(),
            },
            RoutingProviderEntry {
                instance_id: ProviderInstanceId::new("claudeAgent").expect("valid instance id"),
                driver: driver_kind("claudeAgent"),
                enabled: true,
                installed: claude_available,
                available: claude_available,
                authenticated: claude_available,
                models: vec![RoutingModelEntry {
                    slug: "claude-sonnet-4-6".to_owned(),
                    option_descriptors: vec![descriptor],
                }],
                hidden_models: BTreeSet::new(),
                read_only_profile: None,
                scoped_profile: None,
                supplied_only_v1_grants: BTreeMap::new(),
            },
        ];
        Ok(Some(RoutingCatalogSnapshot {
            policy_required: self.omp.policy_pack_path.is_some(),
            managed_reviews: false,
            project_default,
            providers,
        }))
    }

    async fn project_default_selection(
        &self,
        project_id: &TraitProjectId,
    ) -> Result<Option<ModelSelection>, TraitError> {
        let id = project_id.as_str().to_owned();
        let raw: Option<String> = self
            .storage
            .read(move |conn| {
                conn.query_row(
                    "SELECT default_model_selection_json FROM projection_projects WHERE project_id = ?1",
                    params![id],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()
                .map_err(crate::storage::StorageError::from)
            })
            .await
            .map_err(|e| TraitError::Internal(e.to_string()))?
            .flatten();

        match raw {
            Some(json_str) => serde_json::from_str::<ModelSelection>(&json_str)
                .map(Some)
                .map_err(|e| TraitError::InvalidArgument(e.to_string())),
            None => Ok(None),
        }
    }
}

#[async_trait]
impl CapabilityCatalogSource for ServerCatalogSource {
    async fn snapshot(
        &self,
        project_id: &TraitProjectId,
    ) -> Result<CapabilityCatalogSnapshot, TraitError> {
        let project_root = self.project_workspace_root(project_id).await;
        let admitted_worktree_roots = self.admitted_worktree_roots();
        let (omp_settings, matrix) = self.probe_omp_matrix(project_root.as_deref()).await;
        let effort_desc = Self::effort_descriptor();

        let ro_entry = matrix.checkout_read_only.ready.then(|| {
            let model = matrix
                .checkout_read_only
                .verified_model
                .clone()
                .unwrap_or_else(|| "openai-codex/gpt-6.3-astra".to_owned());
            let efforts: Vec<String> = matrix
                .checkout_read_only
                .granted_efforts
                .iter()
                .map(|e| e.as_str().to_owned())
                .collect();
            let default_effort = efforts
                .first()
                .cloned()
                .unwrap_or_else(|| "high".to_owned());
            (
                model,
                ReadOnlyDelegationGrant {
                    local_only: true,
                    existing_worktree: true,
                    efforts,
                    default_effort,
                },
            )
        });
        let sc_entry = matrix.scoped_write.ready.then(|| {
            let model = matrix
                .scoped_write
                .verified_model
                .clone()
                .unwrap_or_else(|| "openai-codex/gpt-6.2-sol".to_owned());
            let efforts: Vec<String> = matrix
                .scoped_write
                .granted_efforts
                .iter()
                .map(|e| e.as_str().to_owned())
                .collect();
            let default_effort = efforts
                .first()
                .cloned()
                .unwrap_or_else(|| "medium".to_owned());
            (
                model,
                ScopedDelegationGrant {
                    local_only: true,
                    efforts,
                    default_effort,
                },
            )
        });
        let so_entry = matrix.supplied_only.ready.then(|| {
            let model = matrix
                .supplied_only
                .verified_model
                .clone()
                .unwrap_or_else(|| "openai-codex/gpt-6.3-astra".to_owned());
            let efforts: Vec<String> = matrix
                .supplied_only
                .granted_efforts
                .iter()
                .map(|e| e.as_str().to_owned())
                .collect();
            let default_effort = efforts
                .last()
                .cloned()
                .unwrap_or_else(|| "xhigh".to_owned());
            (
                model,
                SuppliedOnlyDelegationGrant {
                    profile: SuppliedOnlyProfileV1::V1,
                    efforts,
                    default_effort,
                },
            )
        });

        let mut omp_diagnostics = BTreeMap::new();
        if omp_settings.checkout_read_only.is_some() && !matrix.checkout_read_only.ready {
            omp_diagnostics.insert(
                "checkout_read_only".to_owned(),
                matrix
                    .checkout_read_only
                    .reason_code
                    .unwrap_or(REASON_WORKER_PROFILE_UNSUPPORTED)
                    .to_owned(),
            );
        }
        if omp_settings.scoped_write.is_some() && !matrix.scoped_write.ready {
            omp_diagnostics.insert(
                "scoped_write".to_owned(),
                matrix
                    .scoped_write
                    .reason_code
                    .unwrap_or(REASON_WORKER_PROFILE_UNSUPPORTED)
                    .to_owned(),
            );
        }
        if omp_settings.supplied_only.is_some() && !matrix.supplied_only.ready {
            omp_diagnostics.insert(
                "supplied_only".to_owned(),
                matrix
                    .supplied_only
                    .reason_code
                    .unwrap_or(REASON_WORKER_PROFILE_UNSUPPORTED)
                    .to_owned(),
            );
        }

        let mut model_specs: Vec<(String, Option<String>)> = vec![
            (
                "openai-codex/gpt-6.3-astra".to_owned(),
                Some("Astra 6.3".to_owned()),
            ),
            (
                "openai-codex/gpt-6.2-sol".to_owned(),
                Some("Sol 6.2".to_owned()),
            ),
            (
                "antigravity/gemini-4-neon".to_owned(),
                Some("Gemini 4 Neon".to_owned()),
            ),
        ];
        for extra in [
            ro_entry.as_ref().map(|(m, _)| m),
            sc_entry.as_ref().map(|(m, _)| m),
            so_entry.as_ref().map(|(m, _)| m),
        ]
        .into_iter()
        .flatten()
        {
            if !model_specs.iter().any(|(slug, _)| slug == extra) {
                model_specs.push((extra.clone(), None));
            }
        }

        let omp_models: Vec<ModelCatalogEntry> = model_specs
            .into_iter()
            .map(|(slug, label)| {
                let read_only_delegation = ro_entry
                    .as_ref()
                    .filter(|(m, _)| *m == slug)
                    .map(|(_, g)| g.clone());
                let scoped_delegation = sc_entry
                    .as_ref()
                    .filter(|(m, _)| *m == slug)
                    .map(|(_, g)| g.clone());
                let supplied_only_delegation = so_entry
                    .as_ref()
                    .filter(|(m, _)| *m == slug)
                    .map(|(_, g)| g.clone());
                ModelCatalogEntry {
                    slug,
                    label,
                    is_legacy: false,
                    is_custom: false,
                    option_descriptors: vec![effort_desc.clone()],
                    read_only_delegation,
                    scoped_delegation,
                    supplied_only_delegation,
                }
            })
            .collect();

        let all_modes = vec![
            RuntimeMode::ApprovalRequired,
            RuntimeMode::AutoAcceptEdits,
            RuntimeMode::Auto,
            RuntimeMode::FullAccess,
        ];

        let providers = vec![
            ProviderCatalogEntry {
                provider_instance_id: ProviderInstanceId::new("ohmypi").expect("valid id"),
                driver_kind: driver_kind("ohmypi"),
                display_name: Some("Oh My Pi".to_owned()),
                enabled: true,
                installed: true,
                available: true,
                authenticated: true,
                models_retained: true,
                orchestration_capable: true,
                supported_runtime_modes: all_modes.clone(),
                models: omp_models,
                hidden_models: BTreeSet::new(),
                favorite_models: BTreeSet::new(),
                delegation_diagnostics: omp_diagnostics,
            },
            ProviderCatalogEntry {
                provider_instance_id: ProviderInstanceId::new("codex").expect("valid id"),
                driver_kind: driver_kind("codex"),
                display_name: Some("Codex".to_owned()),
                enabled: true,
                installed: true,
                available: true,
                authenticated: true,
                models_retained: true,
                orchestration_capable: true,
                supported_runtime_modes: all_modes.clone(),
                models: vec![ModelCatalogEntry {
                    slug: "gpt-5.4".to_owned(),
                    label: Some("GPT-5.4".to_owned()),
                    is_legacy: false,
                    is_custom: false,
                    option_descriptors: vec![effort_desc.clone()],
                    read_only_delegation: None,
                    scoped_delegation: None,
                    supplied_only_delegation: None,
                }],
                hidden_models: BTreeSet::new(),
                favorite_models: BTreeSet::new(),
                delegation_diagnostics: BTreeMap::new(),
            },
            ProviderCatalogEntry {
                provider_instance_id: ProviderInstanceId::new("claudeAgent").expect("valid id"),
                driver_kind: driver_kind("claudeAgent"),
                display_name: Some("Claude Code".to_owned()),
                enabled: true,
                installed: true,
                available: true,
                authenticated: true,
                models_retained: true,
                orchestration_capable: true,
                supported_runtime_modes: all_modes,
                models: vec![ModelCatalogEntry {
                    slug: "claude-sonnet-4-6".to_owned(),
                    label: Some("Claude Sonnet 4.6".to_owned()),
                    is_legacy: false,
                    is_custom: false,
                    option_descriptors: vec![effort_desc],
                    read_only_delegation: None,
                    scoped_delegation: None,
                    supplied_only_delegation: None,
                }],
                hidden_models: BTreeSet::new(),
                favorite_models: BTreeSet::new(),
                delegation_diagnostics: BTreeMap::new(),
            },
        ];

        Ok(CapabilityCatalogSnapshot {
            environment_id: self.environment_id.clone(),
            policy_required: self.omp.policy_pack_path.is_some(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: ProviderInteractionMode::Default,
            providers,
            project_workspace_root: project_root,
            admitted_worktree_roots,
        })
    }
}

/// Default verbatim policy gate for `supplied_only` delegation.
struct DefaultSuppliedOnlyPolicyGate;

#[async_trait]
impl SuppliedOnlyPolicyGate for DefaultSuppliedOnlyPolicyGate {
    async fn evaluate_verbatim_policy(
        &self,
        _request: &SuppliedOnlyDelegationRequest,
    ) -> Result<SuppliedOnlyPolicyVerdict, TraitError> {
        Ok(SuppliedOnlyPolicyVerdict::allow_verbatim())
    }
}

fn binding_profile(binding: &ExecutionBinding) -> &'static str {
    match binding {
        ExecutionBinding::Interactive => "interactive",
        ExecutionBinding::ScopedWrite { .. } => "scoped_write",
        ExecutionBinding::CheckoutReadOnly { .. } => "checkout_read_only",
        ExecutionBinding::SuppliedOnly { .. } => SUPPLIED_ONLY_PROFILE_V1,
    }
}

/// Worker & review runtime adapter delegating to [`ProviderRegistry`].
struct ProviderExecutionAdapter {
    providers: Arc<ProviderRegistry>,
    projects: Arc<dyn ProjectLookup>,
    scheduler: Weak<ExecutionRunScheduler>,
    omp: OhMyPiLaunchSettings,
    active_runs: std::sync::Mutex<HashMap<String, Arc<TurnProcesses>>>,
    verification: Arc<Mutex<HashMap<ThreadId, Vec<VerificationCommandRecord>>>>,
    review_outputs: Mutex<HashMap<String, Option<String>>>,
}

impl ProviderExecutionAdapter {
    fn new(
        providers: Arc<ProviderRegistry>,
        projects: Arc<dyn ProjectLookup>,
        scheduler: Weak<ExecutionRunScheduler>,
        omp: OhMyPiLaunchSettings,
    ) -> Self {
        Self {
            providers,
            projects,
            scheduler,
            omp,
            verification: Arc::default(),
            active_runs: Default::default(),
            review_outputs: Mutex::new(HashMap::new()),
        }
    }

    fn active_turns(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<TurnProcesses>>> {
        self.active_runs.lock().unwrap_or_else(|e| e.into_inner())
    }

    async fn project_workspace_root(
        &self,
        project_id: &ProtocolProjectId,
    ) -> Result<PathBuf, TraitError> {
        let project = self
            .projects
            .get_project(project_id)
            .await?
            .filter(|project| project.deleted_at.is_none())
            .ok_or_else(|| {
                TraitError::NotFound(format!("project {}", project_id.as_str()))
            })?;
        std::fs::canonicalize(&project.workspace_root).map_err(|err| {
            TraitError::NotFound(format!(
                "project workspace root {}: {err}",
                project.workspace_root.display()
            ))
        })
    }
}

#[async_trait]
impl ReviewRuntime for ProviderExecutionAdapter {
    async fn bind(&self, target: &ReviewTargetSpec) -> Result<BoundReviewWorker, TraitError> {
        let instance_id = target.model_selection.instance_id.as_str();
        let Some(runtime) = self.providers.resolve_by_instance_id(instance_id) else {
            return Err(TraitError::NotFound(format!(
                "reviewer provider `{instance_id}` not registered"
            )));
        };
        let project_root = self.project_workspace_root(&target.project_id).await?;
        let mut workspace = WorkspaceHandle::new(
            TraitProjectId::from(target.project_id.clone()),
            project_root.clone(),
        );
        workspace.worktree_path = Some(PathBuf::from(&target.worktree_path));
        let caps = runtime.capabilities(&workspace).await?;
        let read_only_enforced = if target.require_supplied_only_v1 {
            caps.supports_supplied_only
        } else {
            caps.supports_read_only_scope
        };
        Ok(BoundReviewWorker {
            reviewer_thread_id: target.reviewer_thread_id.clone(),
            project_id: target.project_id.clone(),
            instance_id: instance_id.to_owned(),
            driver: runtime.driver_kind().as_str().to_owned(),
            model: target.model_selection.model.as_str().to_owned(),
            effort: target.effort.clone(),
            cwd: target.worktree_path.clone(),
            worktree_project_root: Some(project_root.to_string_lossy().into_owned()),
            read_only_enforced,
            supports_supplied_only_v1: caps.supports_supplied_only,
            writable_mounts: Vec::new(),
        })
    }

    async fn start_fresh_session(&self, session: ReviewSessionLaunch) -> Result<(), TraitError> {
        let instance_id = session.target.model_selection.instance_id.as_str();
        let Some(runtime) = self.providers.resolve_by_instance_id(instance_id) else {
            return Err(TraitError::NotFound(format!(
                "reviewer provider `{instance_id}` not registered"
            )));
        };
        let project_root = self
            .project_workspace_root(&session.target.project_id)
            .await?;
        let run_id = TraitRunId::new(format!("review:{}", Uuid::new_v4()));
        let (binding, review_worktree) = if session.target.require_supplied_only_v1 {
            let digest = format!("{:x}", Sha256::digest(session.task.as_bytes()));
            let packet_sha256 = Sha256Hex::new(digest)
                .map_err(|err| TraitError::InvalidArgument(err.to_owned()))?;
            (
                ExecutionBinding::SuppliedOnly {
                    profile: SuppliedOnlyProfileV1::V1,
                    packet_sha256,
                },
                None,
            )
        } else {
            let worktree_path = std::fs::canonicalize(&session.target.worktree_path)
                .map_err(|err| {
                    TraitError::NotFound(format!(
                        "review worktree {}: {err}",
                        session.target.worktree_path
                    ))
                })?;
            let (_, identity) = resolve_directory_identity(&worktree_path)
                .map_err(|code| TraitError::Unauthorized(code.to_owned()))?;
            (
                ExecutionBinding::CheckoutReadOnly {
                    checkout: CanonicalAbsPath::new(
                        worktree_path.to_string_lossy().into_owned(),
                    )
                    .map_err(|err| TraitError::InvalidArgument(err.to_owned()))?,
                    identity: StrictSingleLineId::new(identity)
                        .map_err(|err| TraitError::InvalidArgument(err.to_owned()))?,
                },
                Some(worktree_path),
            )
        };
        let mut workspace = WorkspaceHandle::new(
            TraitProjectId::from(session.target.project_id.clone()),
            project_root,
        );
        workspace.worktree_path = review_worktree;

        let binding_value = serde_json::to_value(&binding)
            .map_err(|err| TraitError::InvalidArgument(format!("invalid binding: {err}")))?;
        let mut options = BTreeMap::new();
        options.insert("binding".to_owned(), binding_value);
        options.insert("profile".to_owned(), json!(binding_profile(&binding)));
        if session.target.require_supplied_only_v1 {
            options.insert("isolation".to_owned(), json!("supplied_only"));
        }
        options.insert("thinking".to_owned(), json!(session.target.effort));

        let turn_req = ProviderTurnRequest {
            run_id: run_id.clone(),
            workspace,
            provider_instance_id: instance_id.to_owned(),
            model: session.target.model_selection.model.as_str().to_owned(),
            prompt: session.task,
            options,
            resume_cursor: None,
        };
        let reviewer = session.target.reviewer_thread_id.as_str();
        if runtime.driver_kind().as_str() != crate::providers::OHMYPI_DRIVER_KIND {
            return Err(TraitError::Unauthorized("provider lacks isolated review telemetry".into()));
        }
        let processes = Arc::new(TurnProcesses::default());
        let owner = processes.clone();
        let outputs = TurnOutputStore::default();
        let runtime = OhMyPiRuntime::new(self.omp.clone())
            .with_turn_outputs(outputs.clone())
            .with_transport_factory(Arc::new(move |spec| {
                owner.track(Arc::new(StdioAcpTransport::spawn(spec)?))
            }));
        self.active_turns().insert(reviewer.to_owned(), processes);
        if runtime.start_turn(turn_req).await?.run_id != run_id {
            return Err(TraitError::Conflict("wrong reviewer turn".into()));
        }
        let output = outputs.take(run_id.as_str());
        if output.is_some() {
            self.active_turns().remove(reviewer);
        }
        self.review_outputs
            .lock()
            .await
            .insert(session.target.reviewer_thread_id.as_str().to_owned(), output);
        Ok(())
    }

    async fn await_result(
        &self,
        reviewer_thread_id: &ThreadId,
    ) -> Result<ReviewCompletion, TraitError> {
        let output = self
            .review_outputs
            .lock()
            .await
            .remove(reviewer_thread_id.as_str())
            .flatten();
        Ok(ReviewCompletion {
            status: if output.is_some() {
                ReviewRunStatus::Completed
            } else {
                ReviewRunStatus::Failed
            },
            evidence_ref: format!("review:{}", reviewer_thread_id.as_str()),
            output,
        })
    }
}

/// Bridges `AuthService` bearer/MCP session tokens into [`McpAuthenticator`].
pub struct StorageMcpAuthenticator {
    auth: Arc<AuthService>,
    environment_id: String,
    static_tokens: Mutex<HashMap<String, McpInvocationScope>>,
}

impl StorageMcpAuthenticator {
    pub fn new(auth: Arc<AuthService>, environment_id: String) -> Self {
        Self {
            auth,
            environment_id,
            static_tokens: Mutex::new(HashMap::new()),
        }
    }

    pub async fn register_token(&self, token: String, scope: McpInvocationScope) {
        self.static_tokens.lock().await.insert(token, scope);
    }

    pub async fn revoke_token(&self, token: &str) {
        self.static_tokens.lock().await.remove(token);
    }
}

#[async_trait]
impl McpAuthenticator for StorageMcpAuthenticator {
    async fn authenticate(&self, bearer_token: &str) -> Option<McpInvocationScope> {
        if let Some(scope) = self.static_tokens.lock().await.get(bearer_token).cloned() {
            return Some(scope);
        }
        let session = self.auth.verify_session_token(bearer_token).await.ok()?;
        Some(verified_client_scope(&self.environment_id, &session))
    }
}

/// Live server-native `/mcp` tool executor handling `orchestrator_capabilities`,
/// bodyless preflight & live `delegate_task` (incl. `supplied_only`), `tools.list`,
/// device transports, and project/thread queries.
struct UnifiedMcpToolExecutor {
    execution: ExecutionRunsTools,
    storage: Storage,
    orchestration: Arc<OrchestrationRuntime>,
    environment_id: EnvironmentId,
    capability_resolver: Arc<CapabilityResolver>,
    supplied_only: Arc<SuppliedOnlyCoordinator>,
    invocations: InvocationRepository,
    providers: Arc<ProviderRegistry>,
    paperclip: PaperclipDispatchPolicy,
    local_adb: Arc<LocalAdbTransport>,
    ssh_adb: Option<Arc<SshAdbTransport>>,
}

fn mcp_tool_error(message: &str) -> Value {
    json!({
        "isError": true,
        "content": [{ "type": "text", "text": message }],
        "reason": message,
        "childThreadId": Value::Null,
    })
}

#[async_trait]
impl PaperclipDispatchResolver for UnifiedMcpToolExecutor {
    async fn resolve_project_checkout(
        &self,
        project_id: &ProtocolProjectId,
    ) -> Option<PaperclipProjectCheckout> {
        let project_id = project_id.clone();
        self.storage
            .read(move |conn| {
                let row = conn
                    .query_row(
                        "SELECT updated_at, workspace_root FROM projection_projects
                 WHERE project_id = ?1 AND deleted_at IS NULL",
                        [project_id.as_str()],
                        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                    )
                    .optional()?;
                Ok::<_, crate::storage::StorageError>(row.and_then(|(project_updated_at, root)| {
                    let path = Path::new(&root);
                    if !path.is_absolute() || !path.is_dir() {
                        return None;
                    }
                    Some(PaperclipProjectCheckout {
                        project_id,
                        project_updated_at,
                        workspace_root: path.canonicalize().ok()?,
                    })
                }))
            })
            .await
            .ok()
            .flatten()
    }

    async fn resolve_thread_state(&self, id: &ThreadId) -> Option<PaperclipThreadDispatchState> {
        let thread = self
            .orchestration
            .store
            .load_decider_state(id, None)
            .await
            .ok()?
            .thread?;
        let policy = thread.paperclip_policy?;
        let mut checkout = self.resolve_project_checkout(&thread.project_id).await?;
        if let Some(path) = thread.worktree_path {
            let root = checkout.workspace_root;
            checkout.workspace_root = tokio::task::spawn_blocking(move || {
                crate::terminal::worktree::verify_registered_worktree(
                    &root,
                    Path::new(path.as_str()),
                )
            })
            .await
            .ok()?
            .ok()?
            .canonical_worktree;
        }
        let driver = self
            .resolve_driver_kind(&thread.model_selection.instance_id)
            .await?;
        if thread.deleted_at.is_some()
            || thread.runtime_mode != pinned_runtime_mode()
            || policy.project_id != checkout.project_id
            || policy.project_updated_at.as_str() != checkout.project_updated_at
            || Path::new(policy.workspace_root.as_str()) != checkout.workspace_root
            || !allowed_thread_selection(id, Some(&policy), &thread.model_selection, Some(&driver))
        {
            return None;
        }
        Some(PaperclipThreadDispatchState {
            thread_id: id.clone(),
            checkout,
            policy,
            model_selection: thread.model_selection,
        })
    }

    async fn resolve_driver_kind(&self, id: &ProviderInstanceId) -> Option<ProviderDriverKind> {
        self.providers.get(id.as_str()).map(|r| r.driver_kind())
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InferenceReport {
    observed_target: Option<ObservedTargetV1>,
    executed_model: Option<StrictSingleLineId>,
    executed_effort: Option<WireEffortLevel>,
    captured_packet_sha256: Option<Sha256Hex>,
}

impl InferenceReport {
    fn from_result(result: &Value) -> Result<Self, String> {
        let mut fields = serde_json::Map::new();
        for source in [result, &result["_meta"], &result["_meta"]["canicode"]] {
            for name in [
                "observedTarget",
                "executedModel",
                "executedEffort",
                "capturedPacketSha256",
            ] {
                if let Some(value) = source.get(name)
                    && fields
                        .insert(name.into(), value.clone())
                        .is_some_and(|old| old != *value)
                {
                    return Err(format!("Conflicting provider {name}"));
                }
            }
        }
        serde_json::from_value(Value::Object(fields)).map_err(|e| e.to_string())
    }

    fn conflicts(&self, receipt: &SuppliedOnlyDispatchReceipt) -> bool {
        let Some(bound) = &receipt.evidence.bound_target else {
            return true;
        };
        self.executed_model
            .as_ref()
            .is_some_and(|m| m != &bound.model)
            || self
                .executed_effort
                .is_some_and(|e| Some(e) != bound.effort)
            || self
                .captured_packet_sha256
                .as_ref()
                .is_some_and(|d| d != &receipt.packet_sha256)
            || self.observed_target.as_ref().is_some_and(|t| {
                t.model.as_ref().is_some_and(|m| m != &bound.model)
                    || t.provider_instance_id
                        .as_ref()
                        .is_some_and(|p| p != &bound.provider_instance_id)
                    || t.driver_kind
                        .as_ref()
                        .is_some_and(|k| Some(k) != bound.driver_kind.as_ref())
                    || t.effort.is_some_and(|e| Some(e) != bound.effort)
            })
    }
}

struct PromptObservation {
    id: Value,
    session_id: String,
    report: Option<Result<InferenceReport, String>>,
    cancelled: bool,
}

#[derive(Clone, Default)]
struct OmpTurn {
    transport: Arc<std::sync::OnceLock<Arc<StdioAcpTransport>>>,
    prompt: Arc<Mutex<Option<PromptObservation>>>,
}

impl OmpTurn {
    fn runtime(&self, settings: &OhMyPiLaunchSettings) -> OhMyPiRuntime {
        let turn = self.clone();
        OhMyPiRuntime::new(settings.clone()).with_transport_factory(Arc::new(move |spec| {
            let transport = Arc::new(StdioAcpTransport::spawn(spec)?);
            turn.transport
                .set(transport.clone())
                .map_err(|_| AcpError::Protocol("Duplicate provider launch".into()))?;
            Ok(Arc::new(ObservedAcp {
                transport,
                turn: turn.clone(),
            }))
        }))
    }

    async fn run_paperclip_sandbox(
        &self,
        launcher: &Path,
        sandbox: &PaperclipSandbox,
        workspace_root: &Path,
        model: &str,
        effort: Option<String>,
        prompt: &str,
        run_id: TraitRunId,
        provider_instance_id: &str,
    ) -> Result<(ProviderTurnHandle, String), TraitError> {
        let permissions = match sandbox.permissions {
            PaperclipSandboxPermissions::ReadOnly => "read_only",
            PaperclipSandboxPermissions::ScopedEdit => "scoped_edit",
        };
        let spec = AcpSpawnSpec {
            command: launcher.to_path_buf(),
            args: vec![
                permissions.to_owned(),
                sandbox.auth_id.clone(),
                workspace_root.to_string_lossy().into_owned(),
            ],
            cwd: Some(PathBuf::from("/")),
            env: BTreeMap::new(),
            clear_env: true,
        };
        let transport = Arc::new(StdioAcpTransport::spawn(&spec).map_err(TraitError::from)?);
        self.transport
            .set(transport.clone())
            .map_err(|_| TraitError::Conflict("Duplicate provider launch".into()))?;
        let observed: Arc<dyn AcpTransport> = Arc::new(ObservedAcp {
            transport,
            turn: self.clone(),
        });
        let bridge = AcpSessionBridge::new(observed);
        let config = AcpSessionConfig {
            cwd: workspace_root.to_path_buf(),
            worktree_path: None,
            runtime_mode: "approval-required".to_owned(),
            interaction_mode: Some("default".to_owned()),
            model: model.to_owned(),
            effort,
            resume_session_id: None,
            resume_method: None,
            auth_method_id: None,
            authenticate_eagerly: false,
            authenticate_on_auth_required: false,
            withhold_project_stdio: true,
            extra_roots: Vec::new(),
            additional_directories: Vec::new(),
            mcp_servers: Vec::new(),
            attachments: Vec::new(),
            binding: ExecutionBinding::Interactive,
            capability_decision: None,
            worker_contract: None,
            visual_preferences: None,
        };
        let output = bridge.run_turn(&config, prompt, None).await;
        let _ = bridge.shutdown().await;
        let output = output.map_err(TraitError::from)?;
        Ok((
            ProviderTurnHandle {
                run_id,
                provider_session_id: output.session_id,
                provider_turn_id: Some(format!("omp-turn:{provider_instance_id}")),
            },
            output.assistant_text,
        ))
    }

    async fn shutdown(&self) {
        if let Some(transport) = self.transport.get() {
            let _ = transport.shutdown().await;
        }
    }

    async fn interrupt(&self) -> Result<bool, String> {
        let Some(transport) = self.transport.get() else {
            return Ok(false);
        };
        let prompt = self.prompt.lock().await;
        let Some(prompt) = prompt.as_ref() else {
            transport.shutdown().await.map_err(|e| e.to_string())?;
            return Ok(false);
        };
        transport
            .send(JsonRpcMessage::notification(
                "session/cancel",
                json!({"sessionId":prompt.session_id}),
            ))
            .await
            .map_err(|e| e.to_string())?;
        Ok(true)
    }
}

// Each transport belongs to one dispatch. Only its matching terminal prompt RPC
// can attest inference; assistant text and outbound prompt bytes are not evidence.
struct ObservedAcp {
    transport: Arc<StdioAcpTransport>,
    turn: OmpTurn,
}

#[async_trait]
impl AcpTransport for ObservedAcp {
    async fn send(&self, message: JsonRpcMessage) -> Result<(), AcpError> {
        if let JsonRpcMessage::Request {
            id,
            method,
            params: Some(params),
            ..
        } = &message
            && method == "session/prompt"
            && let Some(session_id) = params["sessionId"].as_str()
        {
            *self.turn.prompt.lock().await = Some(PromptObservation {
                id: id.clone(),
                session_id: session_id.to_owned(),
                report: None,
                cancelled: false,
            });
        }
        self.transport.send(message).await
    }

    async fn recv(&self) -> Result<Option<JsonRpcMessage>, AcpError> {
        let message = self.transport.recv().await?;
        if let Some(JsonRpcMessage::Response {
            id,
            result: Some(result),
            error: None,
            ..
        }) = &message
            && let Some(prompt) = self.turn.prompt.lock().await.as_mut()
            && *id == prompt.id
        {
            match result["stopReason"].as_str() {
                Some("end_turn" | "completed") => {
                    prompt.report = Some(InferenceReport::from_result(result))
                }
                Some("cancelled") => {
                    prompt.cancelled = true;
                    prompt.report = Some(Err("Provider turn cancelled".into()));
                }
                Some("failed" | "error") => {
                    prompt.report = Some(Err("Provider turn failed".into()))
                }
                _ => {}
            }
        }
        Ok(message)
    }

    async fn shutdown(&self) -> Result<(), AcpError> {
        self.transport.shutdown().await
    }
}

struct LivePaperclipTurn {
    cancel: CancellationToken,
    stopped: tokio::sync::watch::Receiver<Option<Result<(), String>>>,
}

impl UnifiedMcpToolExecutor {
    async fn settle_supplied(
        &self,
        receipt: &mut SuppliedOnlyDispatchReceipt,
        turn: OmpTurn,
    ) -> Result<(), McpCallError> {
        let Some(handle) = &receipt.turn_handle else {
            return Ok(());
        };
        let report = turn
            .prompt
            .lock()
            .await
            .take()
            .filter(|p| p.session_id == handle.provider_session_id)
            .and_then(|p| p.report)
            .unwrap_or_else(|| Ok(InferenceReport::default()));
        let invalid = report.is_err();
        let report = report.unwrap_or_default();
        let invocation_id = receipt.invocation_id.clone();
        let attempt = receipt.evidence.attempt;
        receipt.evidence = if invalid || report.conflicts(receipt) {
            self.invocations
                .commit_terminal(TerminalCommitInput {
                    invocation_id,
                    attempt,
                    allowed_from_states: vec![ExecutionEvidenceState::Running],
                    observed_target: report.observed_target,
                    captured_packet_sha256: report.captured_packet_sha256,
                    outcome: ExecutionOutcome::ExecutionFailed,
                    reason: StrictNonEmptyString::new("Invalid or conflicting provider evidence")
                        .ok(),
                    completed_at: now_iso(),
                })
                .await
        } else {
            self.invocations
                .settle_completed_attempt(CompletionVerificationInput {
                    invocation_id,
                    attempt,
                    observed_target: report.observed_target,
                    captured_packet_sha256: report.captured_packet_sha256,
                    completed_at: now_iso(),
                })
                .await
        }
        .map_err(|e| McpCallError::Internal(e.to_string()))?;
        Ok(())
    }

    async fn paperclip_launch(
        &self,
        admission: &PaperclipAdmission,
        caller_mode: ProviderInteractionMode,
        args: &Value,
    ) -> Result<Value, String> {
        let primary = admission
            .primary()
            .to_model_selection()
            .ok_or("Invalid primary")?;
        if admission.sandbox().is_some()
            && (self.providers.paperclip_sandbox.is_none()
                || primary.instance_id.as_str() != "ohmypi")
        {
            return Err("The configured launcher cannot enforce a Paperclip sandbox.".into());
        }
        let key = start_admission_command_id(admission.request_id().as_str());
        let thread_id = ThreadId::new(&key)?;
        let policy = OrchestrationV2PaperclipPolicy {
            root_thread_id: thread_id.clone(),
            project_id: admission.project_id().clone(),
            project_updated_at: TrimmedNonEmptyString::new(admission.project_updated_at())?,
            workspace_root: TrimmedNonEmptyString::new(admission.workspace_root())?,
            primary: primary.clone(),
            can_delegate: admission.can_delegate(),
            task_snapshot: admission.task_snapshot().cloned(),
            sandbox: admission.sandbox().cloned(),
        };
        let title = TrimmedNonEmptyString::new(args["title"].as_str().ok_or("Missing title")?)?;
        let interaction_mode = match args["interactionMode"].as_str() {
            Some("plan") => ProviderInteractionMode::Plan,
            Some("default") => ProviderInteractionMode::Default,
            _ => caller_mode,
        };
        let message = args["message"].as_str().filter(|s| !s.trim().is_empty());
        let digest =
            crate::policy::canonical_digest(&json!([policy, title, interaction_mode, message]));
        let command_type = format!("paperclip.launch:{digest}");
        let ctx = DeciderContext::new(now_iso(), CommandId::new(&key)?);
        let mut output = decide(
            &ThreadDeciderState::default(),
            &ctx,
            &OrchestrationCommand::ThreadCreate {
                thread_id: thread_id.clone(),
                project_id: policy.project_id.clone(),
                title,
                provider_instance_id: primary.instance_id.clone(),
                model_selection: primary.clone(),
                runtime_mode: pinned_runtime_mode(),
                interaction_mode,
                branch: None,
                worktree_path: None,
                created_by: OrchestrationV2Actor::User,
                creation_source: OrchestrationV2CreationSource::Mcp,
                lineage: OrchestrationV2AppThreadLineage {
                    parent_thread_id: None,
                    relationship_to_parent: None,
                    root_thread_id: thread_id.clone(),
                    side_chat: None,
                    workflow_step: None,
                },
                forked_from: None,
            },
        )
        .map_err(|e| e.to_string())?;
        let created = output
            .events
            .first_mut()
            .ok_or("Missing thread creation event")?;
        created.payload["paperclipPolicy"] = json!(policy);
        // Creation, first prompt, outbox work and replay key must share one transaction.
        let run_id = if let Some(text) = message {
            let state = ThreadDeciderState {
                thread: Some(
                    serde_json::from_value(created.payload.clone()).map_err(|e| e.to_string())?,
                ),
                ..Default::default()
            };
            let run_id = ProtocolRunId::new(format!("run:{key}"))?;
            let message_ctx = DeciderContext::new(
                ctx.now.clone(),
                CommandId::new(initial_message_command_id(&key))?,
            );
            let dispatch = decide(
                &state,
                &message_ctx,
                &OrchestrationCommand::MessageDispatch {
                    thread_id: thread_id.clone(),
                    run_id: run_id.clone(),
                    message_id: MessageId::new(&key)?,
                    turn_item_id: TurnItemId::new(format!("item:{key}"))?,
                    text: text.to_owned(),
                    attachments: Vec::new(),
                    requested_mode: DispatchMode::StartNew,
                    generate_initial_title: false,
                    created_by: OrchestrationV2Actor::User,
                    creation_source: OrchestrationV2CreationSource::Mcp,
                },
            )
            .map_err(|e| e.to_string())?;
            output.events.extend(dispatch.events);
            output.effects.extend(dispatch.effects);
            Some(run_id)
        } else {
            None
        };
        let result = self
            .orchestration
            .sink
            .commit_command(
                CommitCommandInput {
                    command_id: ctx.command_id,
                    thread_id: thread_id.clone(),
                    command_type: command_type.clone(),
                    accepted_at: ctx.now,
                    events: output.events,
                    effects: output.effects,
                    cancel_unsettled: None,
                    fork_run_ids: None,
                },
                None,
            )
            .await
            .map_err(|e| e.to_string())?;
        if result.receipt.command_type != command_type
            || result.receipt.aggregate_id != key
            || result.receipt.status != CommandReceiptStatus::Accepted
            || (!result.committed
                && !self
                    .resolve_thread_state(&thread_id)
                    .await
                    .is_some_and(|stored| stored.policy == policy))
        {
            return Err("Conflicting Paperclip launch receipt.".into());
        }
        Ok(json!({
            "threadId": thread_id, "projectId": policy.project_id, "modelSelection": primary,
            "runId": run_id, "admittedRunId": run_id, "sequence": result.receipt.result_sequence,
            "status": if run_id.is_some() { "starting" } else { "created" },
        }))
    }

    async fn paperclip_cancel(
        &self,
        scope: &McpInvocationScope,
        args: &Value,
    ) -> Result<Value, String> {
        let client = scope
            .client
            .as_ref()
            .filter(|c| !c.linked && c.access != McpClientAccess::ReadOnly)
            .ok_or("Paperclip cancellation requires a writable local client.")?;
        let thread_id = ThreadId::new(args["threadId"].as_str().ok_or("Missing threadId")?)?;
        let state = self
            .orchestration
            .store
            .load_decider_state(&thread_id, None)
            .await
            .map_err(|e| e.to_string())?;
        let policy = state
            .thread
            .and_then(|t| t.paperclip_policy)
            .ok_or("Not a Paperclip thread")?;
        let run_id = ProtocolRunId::new(format!("run:{}", thread_id.as_str()))?;
        if ["runId", "expectedRunId"].iter().any(|key| {
            args.get(*key)
                .is_some_and(|id| id.as_str() != Some(run_id.as_str()))
        }) || !state.runs.iter().any(|r| r.id == run_id)
        {
            return Err("The run does not belong to this Paperclip launch.".into());
        }
        let cancel_id = format!("cancel:{}", run_id.as_str());
        // Serialize registration with cancellation so a pending prompt cannot start in the gap.
        let mut registration = Some(self.providers.paperclip_turns.lock().await);
        if let Some(turn) = registration
            .as_ref()
            .and_then(|live| live.get(run_id.as_str()))
        {
            let mut stopped = turn.stopped.clone();
            turn.cancel.cancel();
            drop(registration.take());
            tokio::time::timeout(Duration::from_secs(10), stopped.changed())
                .await
                .map_err(|_| "Paperclip stop timed out")?
                .map_err(|_| "Paperclip stop not confirmed")?;
            stopped.borrow().clone().ok_or("Missing stop result")??;
        }
        let result = self
            .orchestration
            .sink
            .dispatch_command(
                &DeciderContext::new(now_iso(), CommandId::new(&cancel_id)?),
                &OrchestrationCommand::RunCancel {
                    thread_id: thread_id.clone(),
                    run_id: run_id.clone(),
                },
                None,
            )
            .await
            .map_err(|e| e.to_string())?;
        drop(registration);
        if result.receipt.status != CommandReceiptStatus::Accepted
            || result.receipt.aggregate_id != thread_id.as_str()
            || result.receipt.command_type != "run.cancel"
        {
            return Err("Conflicting Paperclip cancel receipt.".into());
        }
        let receipt = self
            .paperclip
            .record_cancellation(crate::policy::CancellationReceiptRequest {
                objective_id: policy.root_thread_id.to_string(),
                thread_id: thread_id.to_string(),
                run_id: run_id.to_string(),
                cancel_request_id: cancel_id,
                actor_id: client.session_id.clone(),
                reason: "Paperclip run cancelled".into(),
                stop_evidence: None,
            })
            .await
            .map_err(|e| e.to_string())?;
        let mut value = json!(receipt);
        if let Some(obj) = value.as_object_mut() {
            obj.insert("status".to_owned(), json!("cancelled"));
        }
        Ok(value)
    }

    async fn resolve_parent_thread_project_and_root(
        &self,
        scope: &McpInvocationScope,
    ) -> (Option<ProtocolProjectId>, Option<PathBuf>) {
        let Some(thread_id) = scope.thread.as_ref().map(|t| t.thread_id.clone()) else {
            return (None, None);
        };
        let row: Option<(String, Option<String>, Option<String>)> = self
            .storage
            .read(move |conn| {
                conn.query_row(
                    "SELECT t.project_id, json_extract(t.payload_json, '$.worktreePath'), p.workspace_root
                     FROM orchestration_v2_projection_threads t
                     LEFT JOIN projection_projects p ON p.project_id = t.project_id
                     WHERE t.thread_id = ?1",
                    params![thread_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(crate::storage::StorageError::from)
            })
            .await
            .ok()
            .flatten();
        let Some((pid, worktree_path, workspace_root)) = row else {
            return (None, None);
        };
        let project_id = ProtocolProjectId::new(pid).ok();
        let root = worktree_path
            .filter(|s| !s.trim().is_empty())
            .or(workspace_root)
            .map(PathBuf::from);
        (project_id, root)
    }
}

#[async_trait]
impl McpToolExecutor for UnifiedMcpToolExecutor {
    async fn execute(
        &self,
        scope: &McpInvocationScope,
        tool_name: &str,
        arguments: Value,
    ) -> Result<Value, McpCallError> {
        if ExecutionRunsTools::handles(tool_name) {
            return self.execution.execute(scope, tool_name, arguments).await;
        }
        let caller_profile = if scope.thread.as_ref().is_some_and(|t| t.subagent) {
            WorkerProfile::CheckoutReadOnly
        } else {
            WorkerProfile::Interactive
        };

        match tool_name {
            ADMITTED_LAUNCH_TOOL | "t3_thread_launch" if scope.paperclip_admission.is_some() => {
                let Some(admission @ PaperclipAdmission::Start { .. }) = &scope.paperclip_admission
                else {
                    return Ok(mcp_tool_error("Missing signed Paperclip launch."));
                };
                let mode = crate::mcp::access::effective_caller_modes(scope).interaction_mode;
                Ok(self
                    .paperclip_launch(admission, mode, &arguments)
                    .await
                    .unwrap_or_else(|e| mcp_tool_error(&e)))
            }
            "t3_thread_interrupt"
                if arguments["threadId"]
                    .as_str()
                    .is_some_and(|s| s.starts_with("mcp:launch:")) =>
            {
                Ok(self
                    .paperclip_cancel(scope, &arguments)
                    .await
                    .unwrap_or_else(|e| mcp_tool_error(&e)))
            }
            "t3_thread_send" | "t3_thread_send_attachments"
                if scope.paperclip_admission.is_some()
                    || arguments["threadId"]
                        .as_str()
                        .is_some_and(|s| s.starts_with("mcp:launch:")) =>
            {
                Ok(mcp_tool_error(
                    "Paperclip continuations are unavailable on this executor.",
                ))
            }
            "orchestrator_capabilities" => {
                let project_id = arguments
                    .get("projectId")
                    .and_then(Value::as_str)
                    .unwrap_or("default");
                let search = arguments
                    .get("search")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let cursor = arguments
                    .get("cursor")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let limit = arguments
                    .get("limit")
                    .and_then(Value::as_u64)
                    .map(|n| n as usize);
                let page = self
                    .capability_resolver
                    .orchestrator_capabilities(OrchestratorCapabilitiesQuery {
                        project_id: TraitProjectId::new(project_id),
                        worker_profile: caller_profile,
                        search,
                        cursor,
                        limit,
                    })
                    .await
                    .map_err(|e| McpCallError::InvalidParams(e.to_string()))?;
                serde_json::to_value(page).map_err(|e| McpCallError::Internal(e.to_string()))
            }
            "tools.list" | "tools_list" => {
                let project_id = arguments
                    .get("projectId")
                    .and_then(Value::as_str)
                    .unwrap_or("default");
                let session_id = scope
                    .client
                    .as_ref()
                    .map(|c| c.session_id.as_str())
                    .or_else(|| scope.thread.as_ref().map(|t| t.provider_session_id.as_str()))
                    .unwrap_or("mcp-session");
                let decision_scope = match arguments.get("scope").and_then(Value::as_str) {
                    Some("live") => CapabilityDecisionScope::Live,
                    _ => CapabilityDecisionScope::Predicted,
                };
                let projection = self
                    .capability_resolver
                    .project_tools_list(
                        session_id,
                        &TraitProjectId::new(project_id),
                        caller_profile,
                        decision_scope,
                    )
                    .await
                    .map_err(|e| McpCallError::Internal(e.to_string()))?;
                serde_json::to_value(projection).map_err(|e| McpCallError::Internal(e.to_string()))
            }
            "delegate_task" => {
                let (parent_project_id, parent_root) =
                    self.resolve_parent_thread_project_and_root(scope).await;
                let is_preflight = arguments
                    .get("preflightOnly")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                    || arguments.get("mode").and_then(Value::as_str) == Some("preflight")
                    || arguments.get("task").is_none();

                if is_preflight {
                    let preflight: BodylessPreflightRequest = match serde_json::from_value(
                        arguments.get("preflight").cloned().unwrap_or(arguments),
                    ) {
                        Ok(v) => v,
                        Err(e) => return Ok(mcp_tool_error(&e.to_string())),
                    };
                    let project_id = preflight
                        .target
                        .project_id
                        .as_ref()
                        .map(|p| p.as_str().to_owned())
                        .or_else(|| parent_project_id.as_ref().map(|p| p.as_str().to_owned()))
                        .unwrap_or_else(|| "default".to_owned());
                    let decision = match self
                        .capability_resolver
                        .preflight_delegate_task(
                            &preflight,
                            &PreflightEvaluationContext {
                                project_id: TraitProjectId::new(project_id),
                                worker_profile: caller_profile,
                                linked_worktree_reviewer_requires_supplied_only: false,
                            },
                        )
                        .await
                    {
                        Ok(d) => d,
                        Err(e) => return Ok(mcp_tool_error(&e.to_string())),
                    };
                    return serde_json::to_value(decision)
                        .map_err(|e| McpCallError::Internal(e.to_string()));
                }

                let parent_thread_id = match StrictSingleLineId::new(
                    scope
                        .thread
                        .as_ref()
                        .map(|t| t.thread_id.clone())
                        .or_else(|| scope.client.as_ref().map(|c| c.session_id.clone()))
                        .unwrap_or_else(|| "mcp-root".to_owned()),
                ) {
                    Ok(id) => id,
                    Err(e) => return Ok(mcp_tool_error(&e.to_string())),
                };
                let inv_scope = InvocationScope::Thread {
                    parent_thread_id: parent_thread_id.clone(),
                };

                if arguments.get("isolation").and_then(Value::as_str) == Some("supplied_only") {
                    let project_id = parent_project_id.unwrap_or_else(|| {
                        ProtocolProjectId::new("default").expect("valid project id")
                    });
                    let req: SuppliedOnlyDelegationRequest = match serde_json::from_value(arguments)
                    {
                        Ok(v) => v,
                        Err(e) => return Ok(mcp_tool_error(&e.to_string())),
                    };
                    let Some(runtime) = self
                        .providers
                        .resolve_by_instance_id(req.target.provider_instance_id.as_str())
                    else {
                        return Ok(mcp_tool_error(&format!(
                            "unknown provider instance `{}`",
                            req.target.provider_instance_id.as_str()
                        )));
                    };
                    let child_thread_id =
                        ThreadId::new(format!("supplied-only:{}", Uuid::new_v4()))
                            .expect("valid thread id");
                    let ctx = SuppliedOnlyAdmissionContext {
                        local_environment_id: self.environment_id.clone(),
                        project_id: project_id.clone(),
                        scope: inv_scope,
                        attachments_count: 0,
                        children_count: 0,
                        is_resume_or_followup: false,
                        existing_child_thread_id: None,
                        forwarded_or_remote: false,
                        caller_is_nested: !caller_profile.is_interactive(),
                        caller_profile,
                        requested_worktree_path: None,
                        requested_project_switch: None,
                        extra_grant_paths: Vec::new(),
                        child_thread_id,
                        now: now_iso(),
                    };
                    let turn = OmpTurn::default();
                    let observed;
                    let runtime: &dyn ProviderRuntime =
                        if runtime.driver_kind().as_str() == "ohmypi" {
                            observed = turn.runtime(&self.providers.omp);
                            &observed
                        } else {
                            runtime.as_ref()
                        };
                    let mut receipt = match self
                        .supplied_only
                        .dispatch(&req, ctx, runtime)
                        .await
                    {
                        Ok(r) => r,
                        Err(e) => return Ok(mcp_tool_error(&e.to_string())),
                    };
                    if receipt.turn_handle.is_some() {
                        self.settle_supplied(&mut receipt, turn).await?;
                        if receipt.evidence.outcome == Some(ExecutionOutcome::VerifiedComplete)
                            && let Some(child_tid) = receipt.evidence.child_thread_id.clone()
                            && let Ok(model_str) =
                                TrimmedNonEmptyString::new(req.target.model.as_str().to_owned())
                            && let Ok(title) = TrimmedNonEmptyString::new(
                                req.title
                                    .as_ref()
                                    .map(|t| t.as_str().to_owned())
                                    .unwrap_or_else(|| "Supplied-only review".to_owned()),
                            )
                            && let Ok(cmd_id) = CommandId::new(format!(
                                "delegate:child:{}",
                                receipt.invocation_id.as_str()
                            ))
                        {
                            let parent_tid = ThreadId::new(parent_thread_id.as_str().to_owned())
                                .ok();
                            let root_tid = parent_tid
                                .clone()
                                .unwrap_or_else(|| child_tid.clone());
                            let ctx = DeciderContext {
                                now: now_iso(),
                                command_id: cmd_id,
                                id_prefix: format!(
                                    "event:thread:{}:{}",
                                    child_tid.as_str(),
                                    Uuid::new_v4()
                                ),
                            };
                            let _ = self
                                .orchestration
                                .sink
                                .dispatch_command(
                                    &ctx,
                                    &OrchestrationCommand::ThreadCreate {
                                        thread_id: child_tid,
                                        project_id,
                                        title,
                                        provider_instance_id: req
                                            .target
                                            .provider_instance_id
                                            .clone(),
                                        model_selection: ModelSelection {
                                            instance_id: req.target.provider_instance_id.clone(),
                                            model: model_str,
                                            options: req
                                                .target
                                                .options
                                                .as_ref()
                                                .and_then(|o| serde_json::to_value(o).ok())
                                                .and_then(|v| serde_json::from_value(v).ok()),
                                        },
                                        runtime_mode: RuntimeMode::ApprovalRequired,
                                        interaction_mode: ProviderInteractionMode::Default,
                                        branch: None,
                                        worktree_path: None,
                                        created_by: OrchestrationV2Actor::Agent,
                                        creation_source: OrchestrationV2CreationSource::Mcp,
                                        lineage: OrchestrationV2AppThreadLineage {
                                            parent_thread_id: parent_tid,
                                            relationship_to_parent: None,
                                            root_thread_id: root_tid,
                                            side_chat: None,
                                            workflow_step: None,
                                        },
                                        forked_from: None,
                                    },
                                    None,
                                )
                                .await;
                        }
                    }
                    if receipt.evidence.state == ExecutionEvidenceState::Terminal
                        && matches!(
                            receipt.evidence.outcome,
                            Some(
                                ExecutionOutcome::VerifiedComplete
                                    | ExecutionOutcome::UnverifiedComplete
                            )
                        )
                    {
                        return Ok(json!({
                            "invocationId": receipt.invocation_id,
                            "executedModel": receipt.evidence.observed_target.as_ref().and_then(|t| t.model.as_ref()),
                            "childThreadId": receipt.evidence.child_thread_id,
                            "packetSha256": receipt.packet_sha256,
                            "evidence": receipt.evidence,
                            "status": "completed",
                            "isolation": "supplied_only",
                        }));
                    }
                    let reason = receipt
                        .evidence
                        .reason
                        .as_ref()
                        .map(|r| r.as_str().to_owned())
                        .unwrap_or_else(|| "supplied_only delegation denied".to_owned());
                    return Ok(json!({
                        "isError": true,
                        "content": [{ "type": "text", "text": reason }],
                        "reason": reason,
                        "invocationId": receipt.invocation_id,
                        "childThreadId": Value::Null,
                        "evidence": receipt.evidence,
                    }));
                }

                let preflight_val = if let Some(nested) = arguments.get("preflight") {
                    nested.clone()
                } else {
                    let mut obj = serde_json::Map::new();
                    obj.insert("mode".to_owned(), json!("preflight"));
                    if let Some(target) = arguments.get("target") {
                        obj.insert("target".to_owned(), target.clone());
                    }
                    obj.insert(
                        "isolation".to_owned(),
                        arguments
                            .get("isolation")
                            .cloned()
                            .unwrap_or_else(|| json!("shared")),
                    );
                    obj.insert(
                        "writeScope".to_owned(),
                        arguments
                            .get("writeScope")
                            .cloned()
                            .unwrap_or_else(|| json!({ "isolation": "shared_workspace", "paths": [] })),
                    );
                    if let Some(wt) = arguments.get("worktreePath").filter(|v| !v.is_null()) {
                        obj.insert("worktreePath".to_owned(), wt.clone());
                    }
                    Value::Object(obj)
                };
                let preflight: BodylessPreflightRequest =
                    match serde_json::from_value(preflight_val) {
                        Ok(v) => v,
                        Err(e) => return Ok(mcp_tool_error(&e.to_string())),
                    };
                let Some(task) = arguments.get("task").and_then(Value::as_str).map(str::to_owned)
                else {
                    return Ok(mcp_tool_error("missing task"));
                };
                let Some(provider_instance_id) = preflight.target.provider_instance_id.clone()
                else {
                    return Ok(mcp_tool_error("missing target.providerInstanceId"));
                };
                let Some(model) = preflight.target.model.clone() else {
                    return Ok(mcp_tool_error("missing target.model"));
                };
                let Some(runtime) = self
                    .providers
                    .resolve_by_instance_id(provider_instance_id.as_str())
                else {
                    return Ok(mcp_tool_error(&format!(
                        "unknown provider instance `{}`",
                        provider_instance_id.as_str()
                    )));
                };
                let project_id = match preflight
                    .target
                    .project_id
                    .as_ref()
                    .map(|p| ProtocolProjectId::new(p.as_str().to_owned()))
                    .transpose()
                {
                    Ok(opt) => opt
                        .or(parent_project_id)
                        .unwrap_or_else(|| ProtocolProjectId::new("default").expect("valid id")),
                    Err(e) => return Ok(mcp_tool_error(&e.to_string())),
                };
                let raw_workspace_root = preflight
                    .worktree_path
                    .as_ref()
                    .map(|p| PathBuf::from(p.as_str()))
                    .or(parent_root)
                    .unwrap_or_else(|| PathBuf::from("."));
                let workspace_root = std::fs::canonicalize(&raw_workspace_root)
                    .unwrap_or(raw_workspace_root);
                let binding = match preflight.write_scope.isolation {
                    WriteScopeIsolation::ReadOnly => {
                        let checkout = match CanonicalAbsPath::new(
                            workspace_root.to_string_lossy().as_ref(),
                        ) {
                            Ok(c) => c,
                            Err(e) => return Ok(mcp_tool_error(&e.to_string())),
                        };
                        let identity = match StrictSingleLineId::new(format!(
                            "checkout:{}",
                            project_id.as_str()
                        )) {
                            Ok(id) => id,
                            Err(e) => return Ok(mcp_tool_error(&e.to_string())),
                        };
                        ExecutionBinding::CheckoutReadOnly { checkout, identity }
                    }
                    WriteScopeIsolation::Worktree | WriteScopeIsolation::SharedWorkspace
                        if !preflight.write_scope.paths.is_empty() =>
                    {
                        let checkout = match CanonicalAbsPath::new(
                            workspace_root.to_string_lossy().as_ref(),
                        ) {
                            Ok(c) => c,
                            Err(e) => return Ok(mcp_tool_error(&e.to_string())),
                        };
                        let identity = match StrictSingleLineId::new(format!(
                            "checkout:{}",
                            project_id.as_str()
                        )) {
                            Ok(id) => id,
                            Err(e) => return Ok(mcp_tool_error(&e.to_string())),
                        };
                        ExecutionBinding::ScopedWrite {
                            checkout,
                            identity,
                            paths: preflight.write_scope.paths.clone(),
                        }
                    }
                    _ => ExecutionBinding::Interactive,
                };
                let request_id_raw = arguments
                    .get("clientRequestId")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                let request_id = match StrictSingleLineId::new(request_id_raw) {
                    Ok(id) => id,
                    Err(e) => return Ok(mcp_tool_error(&e.to_string())),
                };
                let child_thread_id =
                    ThreadId::new(format!("delegate:{}", Uuid::new_v4())).expect("valid thread id");
                let bound_target = BoundTargetV1 {
                    version: TARGET_VERSION_V1,
                    provider_instance_id,
                    driver_kind: Some(runtime.driver_kind()),
                    model,
                    effort: preflight.target.effort,
                    options: preflight.target.options.clone(),
                };
                let result = match self
                    .capability_resolver
                    .dispatch_with_live_reresolution(
                        &self.invocations,
                        runtime.as_ref(),
                        DispatchDelegationInput {
                            environment_id: self.environment_id.clone(),
                            project_id: project_id.clone(),
                            workspace: WorkspaceHandle::new(
                                TraitProjectId::from(project_id),
                                workspace_root,
                            ),
                            scope: inv_scope,
                            request_id,
                            preflight,
                            worker_profile: caller_profile,
                            linked_worktree_reviewer_requires_supplied_only: false,
                            prompt: task,
                            child_thread_id,
                            binding,
                            bound_target,
                            now: now_iso(),
                        },
                    )
                    .await
                {
                    Ok(r) => r,
                    Err(e) => return Ok(mcp_tool_error(&e.to_string())),
                };
                let _ = self
                    .providers
                    .take_turn_output(result.invocation_id.as_str());
                if !result.decision.is_ready()
                    || (result.turn_handle.is_none()
                        && result.evidence.outcome != Some(ExecutionOutcome::VerifiedComplete))
                {
                    let reason = result
                        .decision
                        .reason
                        .as_ref()
                        .or(result.evidence.reason.as_ref())
                        .map(|r| r.as_str().to_owned())
                        .unwrap_or_else(|| "delegation denied".to_owned());
                    return Ok(json!({
                        "isError": true,
                        "content": [{ "type": "text", "text": reason }],
                        "reason": reason,
                        "invocationId": result.invocation_id,
                        "childThreadId": result.evidence.child_thread_id,
                        "decision": result.decision,
                        "evidence": result.evidence,
                    }));
                }
                Ok(json!({
                    "invocationId": result.invocation_id,
                    "childThreadId": result.evidence.child_thread_id,
                    "decision": result.decision,
                    "evidence": result.evidence,
                }))
            }
            "device_list" => {
                let mut devices = self.local_adb.list_devices().await.unwrap_or_default();
                if let Some(ssh) = &self.ssh_adb {
                    devices.extend(ssh.list_devices().await.unwrap_or_default());
                }
                Ok(json!({ "devices": devices }))
            }
            "t3_project_list" => {
                let projects = load_project_shells(&self.storage)
                    .await
                    .map_err(McpCallError::Internal)?;
                let cursor = arguments
                    .get("cursor")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                let limit = arguments
                    .get("limit")
                    .and_then(Value::as_u64)
                    .unwrap_or(100)
                    .clamp(1, 100) as usize;
                let total = projects.len();
                let start = cursor.min(total);
                let end = start.saturating_add(limit).min(total);
                let next_cursor = (end < total).then_some(end);
                Ok(json!({
                    "projects": &projects[start..end],
                    "nextCursor": next_cursor,
                }))
            }
            "t3_thread_list" => {
                let all_projects = arguments
                    .get("allProjects")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let project_id_filter = if all_projects {
                    None
                } else {
                    arguments
                        .get("projectId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                        .map(str::to_owned)
                };
                let include_subagents = arguments
                    .get("includeSubagents")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let cursor = arguments
                    .get("cursor")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                let limit = arguments
                    .get("limit")
                    .and_then(Value::as_u64)
                    .unwrap_or(50)
                    .clamp(1, 100) as usize;
                let filter_clone = project_id_filter.clone();
                let thread_ids: Vec<String> = self
                    .storage
                    .read(move |conn| {
                        let mut stmt = conn.prepare(
                            "SELECT thread_id FROM orchestration_v2_projection_threads
                             WHERE deleted_at IS NULL AND (?1 IS NULL OR project_id = ?1)
                             ORDER BY updated_at DESC, thread_id DESC",
                        )?;
                        let rows =
                            stmt.query_map(params![filter_clone], |r| r.get::<_, String>(0))?;
                        let mut ids = Vec::new();
                        for r in rows {
                            ids.push(r?);
                        }
                        Ok::<_, crate::storage::StorageError>(ids)
                    })
                    .await
                    .map_err(|e| McpCallError::Internal(e.to_string()))?;
                let mut threads = Vec::new();
                for tid_raw in thread_ids {
                    let Ok(tid) = ThreadId::new(tid_raw) else {
                        continue;
                    };
                    let Ok(Some(proj)) =
                        self.orchestration.store.load_thread_projection(&tid).await
                    else {
                        continue;
                    };
                    if !include_subagents
                        && proj.thread.lineage.relationship_to_parent
                            == Some(
                                canicode_protocol::orchestration::ThreadRelationshipToParent::Subagent,
                            )
                    {
                        continue;
                    }
                    threads.push(mcp_thread_list_item(&proj));
                }
                let total = threads.len();
                let start = cursor.min(total);
                let end = start.saturating_add(limit).min(total);
                let next_cursor = (end < total).then_some(end);
                Ok(json!({
                    "projectId": project_id_filter,
                    "currentThreadId": scope.thread.as_ref().map(|t| t.thread_id.as_str()),
                    "threads": &threads[start..end],
                    "nextCursor": next_cursor,
                    "total": total,
                }))
            }
            "t3_thread_wait" => {
                let Some(tid_raw) = arguments.get("threadId").and_then(Value::as_str) else {
                    return Ok(mcp_tool_error("missing threadId"));
                };
                let Ok(tid) = ThreadId::new(tid_raw.to_owned()) else {
                    return Ok(mcp_tool_error("invalid threadId"));
                };
                let run_id_filter = arguments
                    .get("runId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let until_delegated_work_settled = arguments
                    .get("untilDelegatedWorkSettled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let timeout_ms = arguments
                    .get("timeoutMs")
                    .and_then(Value::as_u64)
                    .unwrap_or(15_000)
                    .clamp(1, 45_000);
                let deadline = Instant::now() + Duration::from_millis(timeout_ms);
                loop {
                    let Some(proj) = self
                        .orchestration
                        .store
                        .load_thread_projection(&tid)
                        .await
                        .map_err(|e| McpCallError::Internal(e.to_string()))?
                    else {
                        return Ok(mcp_tool_error("Thread not found"));
                    };
                    let target_run = if let Some(ref rid) = run_id_filter {
                        proj.runs
                            .iter()
                            .find(|r| r.get("id").and_then(Value::as_str) == Some(rid.as_str()))
                    } else {
                        proj.runs.last()
                    };
                    let raw_status = target_run
                        .and_then(|r| r.get("status").and_then(Value::as_str))
                        .unwrap_or("idle");
                    let status = if raw_status == "idle" {
                        "idle"
                    } else {
                        normalize_mcp_run_status(raw_status)
                    };
                    let effective_run_id = target_run
                        .and_then(|r| r.get("id").and_then(Value::as_str))
                        .or(run_id_filter.as_deref());
                    let live_paperclip = if let Some(rid) = effective_run_id {
                        self.providers
                            .paperclip_turns
                            .lock()
                            .await
                            .contains_key(rid)
                    } else {
                        false
                    };
                    let idle = run_id_filter.is_none() && target_run.is_none();
                    let terminal = matches!(
                        status,
                        "completed" | "failed" | "cancelled" | "interrupted" | "rolled_back"
                    ) && !live_paperclip;
                    let needs_input = status == "waiting";
                    if idle || terminal || needs_input {
                        let mut out = json!({
                            "threadId": tid,
                            "runId": effective_run_id,
                            "status": status,
                            "timedOut": false,
                            "needsInput": needs_input,
                        });
                        if until_delegated_work_settled
                            && terminal
                            && let Some(rid) = effective_run_id
                        {
                            out["resultRun"] = json!({
                                "runId": rid,
                                "status": status,
                            });
                        }
                        return Ok(out);
                    }
                    if Instant::now() >= deadline {
                        return Ok(json!({
                            "threadId": tid,
                            "runId": effective_run_id,
                            "status": status,
                            "timedOut": true,
                            "needsInput": false,
                        }));
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }
            "t3_thread_read" => {
                let Some(tid_raw) = arguments.get("threadId").and_then(Value::as_str) else {
                    return Ok(mcp_tool_error("missing threadId"));
                };
                let Ok(tid) = ThreadId::new(tid_raw.to_owned()) else {
                    return Ok(mcp_tool_error("invalid threadId"));
                };
                let Some(proj) = self
                    .orchestration
                    .store
                    .load_thread_projection(&tid)
                    .await
                    .map_err(|e| McpCallError::Internal(e.to_string()))?
                else {
                    return Ok(mcp_tool_error("Thread not found"));
                };
                let view = arguments
                    .get("view")
                    .and_then(Value::as_str)
                    .unwrap_or("messages");
                let item_id_filter = arguments.get("itemId").and_then(Value::as_str);
                let text_offset = arguments
                    .get("textOffset")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                let max_chars = arguments
                    .get("maxCharsPerItem")
                    .and_then(Value::as_u64)
                    .unwrap_or(20_000)
                    .clamp(1, 20_000) as usize;
                let limit = arguments
                    .get("limit")
                    .and_then(Value::as_u64)
                    .unwrap_or(100)
                    .clamp(1, 100) as usize;
                let run_limit = arguments
                    .get("runLimit")
                    .and_then(Value::as_u64)
                    .unwrap_or(10)
                    .clamp(1, 50) as usize;
                let after_pos = arguments.get("afterPosition").and_then(Value::as_i64);
                let before_pos = arguments.get("beforePosition").and_then(Value::as_i64);

                let include_errors = view == "activity" || item_id_filter.is_some();
                let all_items = build_mcp_timeline_items(
                    &proj,
                    include_errors,
                    text_offset,
                    max_chars,
                );
                let total_item_count = all_items.len();

                let (page_items, has_more, next_pos) = if let Some(target_item_id) = item_id_filter
                {
                    let found: Vec<Value> = all_items
                        .into_iter()
                        .filter(|item| {
                            item.get("itemId").and_then(Value::as_str) == Some(target_item_id)
                        })
                        .take(1)
                        .collect();
                    let next = found
                        .last()
                        .and_then(|i| i.get("position").and_then(Value::as_u64));
                    (found, false, next)
                } else {
                    let filtered: Vec<Value> = all_items
                        .into_iter()
                        .filter(|item| {
                            let pos = item.get("position").and_then(Value::as_i64).unwrap_or(0);
                            after_pos.is_none_or(|a| pos > a) && before_pos.is_none_or(|b| pos < b)
                        })
                        .collect();
                    if after_pos.is_some() {
                        let has_more = filtered.len() > limit;
                        let page: Vec<Value> = filtered.into_iter().take(limit).collect();
                        let next = page
                            .last()
                            .and_then(|i| i.get("position").and_then(Value::as_u64));
                        (page, has_more, next)
                    } else {
                        let skip = filtered.len().saturating_sub(limit);
                        let page: Vec<Value> = filtered.into_iter().skip(skip).collect();
                        let next = page
                            .last()
                            .and_then(|i| i.get("position").and_then(Value::as_u64));
                        (page, false, next)
                    }
                };

                let run_skip = proj.runs.len().saturating_sub(run_limit);
                let recent_runs: Vec<Value> = proj
                    .runs
                    .iter()
                    .enumerate()
                    .skip(run_skip)
                    .map(|(idx, run)| mcp_thread_run(&proj, idx, run))
                    .collect();

                Ok(json!({
                    "thread": mcp_thread_detail(&proj, total_item_count),
                    "recentRuns": recent_runs,
                    "items": page_items,
                    "nextPosition": next_pos,
                    "hasMore": has_more,
                }))
            }
            _ => Ok(json!({
                "tool": tool_name,
                "status": "accepted",
                "arguments": arguments,
            })),
        }
    }
}

fn normalize_mcp_run_status(status: &str) -> &'static str {
    match status {
        "preparing" => "preparing",
        "queued" => "queued",
        "starting" => "starting",
        "running" | "interrupting" => "running",
        "waiting" => "waiting",
        "completed" => "completed",
        "interrupted" => "interrupted",
        "failed" => "failed",
        "cancelled" => "cancelled",
        "rolled_back" => "rolled_back",
        _ => "running",
    }
}

fn mcp_thread_status_and_runs(
    proj: &canicode_protocol::orchestration::OrchestrationV2ThreadProjection,
) -> (&'static str, Option<&str>, Option<&str>) {
    let latest = proj.runs.last();
    let status = latest
        .and_then(|r| r.get("status").and_then(Value::as_str))
        .map(normalize_mcp_run_status)
        .unwrap_or("idle");
    let latest_run_id = latest.and_then(|r| r.get("id").and_then(Value::as_str));
    let active_run_id = proj
        .runs
        .iter()
        .rev()
        .find(|r| {
            matches!(
                r.get("status").and_then(Value::as_str),
                Some("preparing" | "queued" | "starting" | "running" | "waiting" | "interrupting")
            )
        })
        .and_then(|r| r.get("id").and_then(Value::as_str));
    (status, latest_run_id, active_run_id)
}

fn mcp_thread_detail(
    proj: &canicode_protocol::orchestration::OrchestrationV2ThreadProjection,
    item_count: usize,
) -> Value {
    let (status, latest_run_id, active_run_id) = mcp_thread_status_and_runs(proj);
    let pending_request_count = proj
        .runtime_requests
        .iter()
        .filter(|r| r.get("status").and_then(Value::as_str) == Some("pending"))
        .count();
    let snoozed_until = proj.thread.snoozed_until.as_ref().into_option();
    json!({
        "threadId": proj.thread.id,
        "projectId": proj.thread.project_id,
        "title": proj.thread.title,
        "createdBy": proj.thread.created_by,
        "creationSource": proj.thread.creation_source,
        "status": status,
        "latestRunId": latest_run_id,
        "activeRunId": active_run_id,
        "providerInstanceId": proj.thread.provider_instance_id,
        "model": proj.thread.model_selection.model,
        "runtimeMode": proj.thread.runtime_mode,
        "interactionMode": proj.thread.interaction_mode,
        "linkedPullRequest": Value::Null,
        "titleRegeneration": Value::Null,
        "branch": proj.thread.branch,
        "worktreePath": proj.thread.worktree_path,
        "parentThreadId": proj.thread.lineage.parent_thread_id,
        "relationshipToParent": proj.thread.lineage.relationship_to_parent,
        "runCount": proj.runs.len(),
        "itemCount": item_count,
        "pendingRequestCount": pending_request_count,
        "archived": proj.thread.archived_at.is_some(),
        "settled": proj.thread.settled_at.is_some(),
        "settledAt": proj.thread.settled_at,
        "snoozed": snoozed_until.is_some(),
        "snoozedUntil": snoozed_until,
        "createdAt": proj.thread.created_at,
        "updatedAt": proj.thread.updated_at,
    })
}

fn mcp_thread_list_item(
    proj: &canicode_protocol::orchestration::OrchestrationV2ThreadProjection,
) -> Value {
    let (status, latest_run_id, _) = mcp_thread_status_and_runs(proj);
    let snoozed_until = proj.thread.snoozed_until.as_ref().into_option();
    json!({
        "threadId": proj.thread.id,
        "projectId": proj.thread.project_id,
        "title": proj.thread.title,
        "createdBy": proj.thread.created_by,
        "creationSource": proj.thread.creation_source,
        "status": status,
        "latestRunId": latest_run_id,
        "providerInstanceId": proj.thread.provider_instance_id,
        "model": proj.thread.model_selection.model,
        "runtimeMode": proj.thread.runtime_mode,
        "interactionMode": proj.thread.interaction_mode,
        "linkedPullRequest": Value::Null,
        "settled": proj.thread.settled_at.is_some(),
        "settledAt": proj.thread.settled_at,
        "snoozed": snoozed_until.is_some(),
        "snoozedUntil": snoozed_until,
        "parentThreadId": proj.thread.lineage.parent_thread_id,
        "relationshipToParent": proj.thread.lineage.relationship_to_parent,
        "itemCount": proj.messages.len(),
        "createdAt": proj.thread.created_at,
        "updatedAt": proj.thread.updated_at,
    })
}

fn mcp_thread_run(
    proj: &canicode_protocol::orchestration::OrchestrationV2ThreadProjection,
    idx: usize,
    run: &Value,
) -> Value {
    let ordinal = run
        .get("ordinal")
        .and_then(Value::as_u64)
        .filter(|&n| n >= 1)
        .unwrap_or(idx as u64 + 1);
    let status = run
        .get("status")
        .and_then(Value::as_str)
        .map(normalize_mcp_run_status)
        .unwrap_or("running");
    let provider_instance_id = run
        .get("providerInstanceId")
        .and_then(Value::as_str)
        .unwrap_or(proj.thread.provider_instance_id.as_str());
    let model = run
        .pointer("/modelSelection/model")
        .and_then(Value::as_str)
        .unwrap_or(proj.thread.model_selection.model.as_str());
    let requested_at = run
        .get("requestedAt")
        .and_then(Value::as_str)
        .unwrap_or(proj.thread.created_at.as_str());
    json!({
        "runId": run.get("id").and_then(Value::as_str).unwrap_or("run:unknown"),
        "ordinal": ordinal,
        "status": status,
        "providerInstanceId": provider_instance_id,
        "model": model,
        "requestedAt": requested_at,
        "startedAt": run.get("startedAt").cloned().unwrap_or(Value::Null),
        "completedAt": run.get("completedAt").cloned().unwrap_or(Value::Null),
    })
}

fn slice_mcp_item_text(full: &str, text_offset: usize, max_chars: usize) -> (String, bool, Option<usize>) {
    let total_chars = full.chars().count();
    let start = text_offset.min(total_chars);
    let slice: String = full.chars().skip(start).take(max_chars).collect();
    let consumed = start.saturating_add(slice.chars().count());
    let truncated = consumed < total_chars;
    let next_offset = truncated.then_some(consumed);
    (slice, truncated, next_offset)
}

fn build_mcp_timeline_items(
    proj: &canicode_protocol::orchestration::OrchestrationV2ThreadProjection,
    include_errors: bool,
    text_offset: usize,
    max_chars: usize,
) -> Vec<Value> {
    let mut items = Vec::new();
    for (idx, msg) in proj.messages.iter().enumerate() {
        let role = msg.get("role").and_then(Value::as_str).unwrap_or("user");
        let (item_type, default_actor, default_source) = if role == "assistant" {
            ("assistant_message", json!("agent"), json!("provider"))
        } else {
            ("user_message", json!("user"), json!(proj.thread.creation_source))
        };
        let item_id = msg
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("msg:{idx}"));
        let message_id = msg
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(|s| json!(s))
            .unwrap_or(Value::Null);
        let full_text = msg.get("text").and_then(Value::as_str).unwrap_or("");
        let (text, text_truncated, next_text_offset) =
            slice_mcp_item_text(full_text, text_offset, max_chars);
        let updated_at = msg
            .get("updatedAt")
            .or_else(|| msg.get("createdAt"))
            .and_then(Value::as_str)
            .unwrap_or(proj.thread.updated_at.as_str());
        items.push(json!({
            "position": idx as u64,
            "visibility": "local",
            "sourceThreadId": proj.thread.id,
            "itemId": item_id,
            "runId": msg.get("runId").cloned().unwrap_or(Value::Null),
            "messageId": message_id,
            "createdBy": msg.get("createdBy").cloned().unwrap_or(default_actor),
            "creationSource": msg.get("creationSource").cloned().unwrap_or(default_source),
            "type": item_type,
            "status": "completed",
            "title": Value::Null,
            "text": text,
            "textTruncated": text_truncated,
            "nextTextOffset": next_text_offset,
            "updatedAt": updated_at,
        }));
    }
    if include_errors {
        let base = proj.messages.len() as u64;
        for (idx, run) in proj.runs.iter().enumerate() {
            if let Some(err) = run.get("error").and_then(Value::as_str)
                && !err.is_empty()
            {
                let (text, text_truncated, next_text_offset) =
                    slice_mcp_item_text(err, text_offset, max_chars);
                let updated_at = run
                    .get("completedAt")
                    .or_else(|| run.get("startedAt"))
                    .or_else(|| run.get("requestedAt"))
                    .and_then(Value::as_str)
                    .unwrap_or(proj.thread.updated_at.as_str());
                items.push(json!({
                    "position": base + idx as u64,
                    "visibility": "local",
                    "sourceThreadId": proj.thread.id,
                    "itemId": format!("err:{idx}"),
                    "runId": run.get("id").cloned().unwrap_or(Value::Null),
                    "messageId": Value::Null,
                    "createdBy": "system",
                    "creationSource": "server",
                    "type": "error",
                    "status": "failed",
                    "title": Value::Null,
                    "text": text,
                    "textTruncated": text_truncated,
                    "nextTextOffset": next_text_offset,
                    "updatedAt": updated_at,
                }));
            }
        }
    }
    items
}

/// Complete unified Rust server runtime state wiring P4A, P4B, P4C, P4D, and P5.1/P5.3.
#[derive(Clone)]
pub struct UnifiedServerState {
    pub storage: Storage,
    pub auth: Arc<AuthService>,
    pub assets: Arc<AssetService>,
    pub descriptor: Arc<ExecutionEnvironmentDescriptor>,
    pub environment_id: EnvironmentId,
    pub base_dir: PathBuf,
    pub state_dir: PathBuf,
    pub server_version: String,
    pub managed_policy: Option<Arc<canicode_protocol::auth::ManagedPolicyDocument>>,
    pub managed_policy_summary: Option<Value>,
    pub bootstrap: ServerRuntimeBootstrap,
    pub hostname: String,
    pub cwd: PathBuf,
    pub orchestration: Arc<OrchestrationRuntime>,
    pub terminal: Arc<TerminalService>,
    pub execution_plans: Arc<ExecutionPlansService>,
    pub execution_runs: Arc<ExecutionRunsService>,
    pub capability_resolver: Arc<CapabilityResolver>,
    pub supplied_only: Arc<SuppliedOnlyCoordinator>,
    pub invocations: InvocationRepository,
    pub policy_sink: Arc<PolicySink>,
    pub commissioning: Arc<PolicyCommissioning>,
    pub mcp_registry: Arc<McpToolkitRegistry>,
    pub mcp_readiness: Arc<McpFamilyReadinessEvaluator>,
    pub mcp_auth: Arc<StorageMcpAuthenticator>,
    pub mcp_state: McpHttpServerState,
    pub android_share: Arc<AndroidShareService>,
    pub android_share_auth: Arc<StorageAndroidShareAuthenticator>,
    pub local_adb: Arc<LocalAdbTransport>,
    pub ssh_adb: Option<Arc<SshAdbTransport>>,
    pub providers: Arc<ProviderRegistry>,
    pub osc_sink: Arc<dyn OscStatusSink>,
    pub execution_runs_v1_override: Option<bool>,
    pub draft_tx: broadcast::Sender<Vec<SyncedComposerDraftRecord>>,
    shell_project_tx: broadcast::Sender<u64>,
    settings_write: Arc<Mutex<()>>,
    pub ws_shutdown: CancellationToken,
    ws_active_count: Arc<AtomicUsize>,
    ws_idle_notify: Arc<Notify>,
}

/// Inputs required to construct [`UnifiedServerState`].
pub struct UnifiedServerInit {
    pub storage: Storage,
    pub auth: Arc<AuthService>,
    pub assets: Arc<AssetService>,
    pub descriptor: Arc<ExecutionEnvironmentDescriptor>,
    pub environment_id: String,
    pub base_dir: PathBuf,
    pub state_dir: PathBuf,
    pub server_version: String,
    pub managed_policy: Option<Arc<canicode_protocol::auth::ManagedPolicyDocument>>,
    pub managed_policy_summary: Option<Value>,
    pub bootstrap: Option<ServerRuntimeBootstrap>,
    pub hostname: Option<String>,
    pub cwd: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
    pub is_tty: bool,
    pub json_mode: bool,
}

impl UnifiedServerState {
    fn runtime_ceiling(&self, session: Option<RuntimeMode>) -> RuntimeMode {
        self.managed_policy.as_ref()
            .and_then(|doc| doc.limits.as_ref()?.max_runtime_mode)
            .into_iter()
            .chain(session)
            .min()
            .unwrap_or(RuntimeMode::FullAccess)
    }

    fn allowed_drivers(&self) -> Option<&[ProviderDriverKind]> {
        self.managed_policy.as_ref()?.limits.as_ref()?
            .providers.as_ref()?.allowed_drivers.as_deref()
    }

    fn admit_turn(
        &self,
        mode: RuntimeMode,
        ceiling: RuntimeMode,
        instance: &str,
    ) -> Result<Option<Arc<dyn ProviderRuntime>>, String> {
        if mode > ceiling {
            return Err("Runtime mode exceeds the configured ceiling.".into());
        }
        let runtime = self.providers.resolve_by_instance_id(instance);
        if let Some(allowed) = self.allowed_drivers()
            && !runtime.as_ref().is_some_and(|r| allowed.contains(&r.driver_kind()))
        {
            return Err("Provider is not permitted by managed policy.".into());
        }
        Ok(runtime)
    }

    pub fn build(init: UnifiedServerInit) -> Result<Self, String> {
        let omp = build_ohmypi_launch_settings(&init.env);
        Self::build_with_runtimes(init, omp, None)
    }

    pub fn build_with_runtimes(
        init: UnifiedServerInit,
        mut omp: OhMyPiLaunchSettings,
        worker: Option<Arc<dyn ExecutionWorkerRuntime>>,
    ) -> Result<Self, String> {
        let environment_id =
            EnvironmentId::new(init.environment_id).map_err(|e| format!("environment_id: {e}"))?;
        if let Some(pack) = init.env.get("CANICODE_POLICY_PACK") {
            omp.policy_pack_path = Some(PathBuf::from(pack));
        }
        let providers = Arc::new(ProviderRegistry::with_omp(&init.env, omp.clone()));
        providers.reload_from_settings(&init.state_dir);
        let (draft_tx, _) = broadcast::channel(128);
        let (shell_project_tx, _) = broadcast::channel(64);
        let orchestration = Arc::new(OrchestrationRuntime::with_git_checkpoints(
            init.storage.clone(),
        ));

        let osc_env = init.env.get(ENV_CANICODE_OSC_STATUS).map(String::as_str);
        let osc_sink: Arc<dyn OscStatusSink> = Arc::new(TerminalOscStatusSink::new(
            init.is_tty,
            osc_env,
            init.json_mode,
            std::io::stderr(),
        ));

        let mut admitter = WorkspaceAdmitter::new();
        admitter.add_project_root(&init.base_dir);
        let terminal = Arc::new(TerminalService::new(admitter, Some(Arc::clone(&osc_sink))));

        let mcp_registry = Arc::new(McpToolkitRegistry::new_full_with(
            ExecutionRunsTools::toolkit(),
        ));
        let mcp_readiness = Arc::new(McpFamilyReadinessEvaluator::new(
            Arc::clone(&mcp_registry),
            McpReadinessSnapshot::all_ready(),
        ));
        let policy_sink = Arc::new(
            PolicySink::from_storage(init.storage.clone())
                .with_family_readiness(Arc::clone(&mcp_readiness) as Arc<_>),
        );
        let core_sink = Arc::new(CoreLedgerSink::new(init.storage.clone()));

        let catalog_source = Arc::new(ServerCatalogSource {
            storage: init.storage.clone(),
            environment_id: environment_id.clone(),
            env: init.env.clone(),
            omp: omp.clone(),
        });

        // A server restart is the native policy snapshot boundary. Missing or invalid
        // configured packs leave policy_required set, so routing fails closed.
        let policy = omp
            .policy_pack_path
            .as_deref()
            .and_then(|path| canicode_native::policy::openai::Pack::load(path).ok())
            .filter(|pack| pack.document.settings.enabled)
            .map(|pack| Arc::new(pack) as Arc<dyn PolicyRouteEvaluator>);
        let pack_root = init
            .env
            .get("CANICODE_POLICY_PACK_ROOT")
            .map(PathBuf::from)
            .or_else(|| omp.policy_pack_path.clone());
        let commissioning = Arc::new(PolicyCommissioning::new(
            pack_root,
            Some(Arc::new(InProcessNativeCommissioningEvaluator)),
            Arc::clone(&catalog_source) as Arc<dyn CommissioningProjectProbe>,
        ));

        let plans_repo = ExecutionPlansRepository::new(init.storage.clone());
        let invocations = InvocationRepository::new(init.storage.clone());

        let routing = Arc::new(ExecutionPlanRouting::new(
            Arc::clone(&catalog_source) as Arc<dyn RoutingCatalogSource>,
            plans_repo.clone(),
            policy,
        ));

        let projects_lookup: Arc<dyn ProjectLookup> = Arc::new(StorageProjectLookup {
            storage: init.storage.clone(),
        });

        let execution_plans = Arc::new(ExecutionPlansService::new(
            environment_id.clone(),
            Arc::clone(&projects_lookup),
            plans_repo.clone(),
            Arc::clone(&routing),
            Arc::clone(&commissioning) as Arc<_>,
        ));

        let capability_resolver = Arc::new(CapabilityResolver::new(
            Arc::clone(&catalog_source) as Arc<dyn CapabilityCatalogSource>,
            Arc::clone(&policy_sink) as Arc<_>,
            Arc::clone(&commissioning) as Arc<_>,
            Arc::clone(&mcp_readiness) as Arc<_>,
        ));

        let supplied_only = Arc::new(SuppliedOnlyCoordinator::new(
            Arc::clone(&capability_resolver),
            Arc::clone(&catalog_source) as Arc<dyn CapabilityCatalogSource>,
            Arc::new(DefaultSuppliedOnlyPolicyGate),
            invocations.clone(),
        ));

        let review_lifecycle = Arc::new(TraitBackedReviewLifecycle::new(
            init.storage.clone(),
            core_sink,
            Arc::clone(&policy_sink) as Arc<_>,
        ));
        let execution_worktree_root = init
            .env
            .get("CANICODE_OMP_WORKTREE_ROOT")
            .filter(|s| !s.is_empty())
            .map(|raw| PathBuf::from(raw).join("execution-runs"));
        let execution_runs = Arc::new_cyclic(|scheduler| {
            let worker_adapter = Arc::new(ProviderExecutionAdapter::new(
                Arc::clone(&providers),
                Arc::clone(&projects_lookup),
                scheduler.clone(),
                omp,
            ));
            let service = ExecutionRunsService::from_plans(
                plans_repo,
                projects_lookup,
                routing,
                review_lifecycle,
                worker_adapter.clone(),
                worker.unwrap_or(worker_adapter),
                Arc::clone(&osc_sink),
            );
            if let Some(root) = execution_worktree_root {
                service.with_worktree_root(root)
            } else {
                service
            }
        });

        let local_adb = Arc::new(LocalAdbTransport::new(LocalAdbConfig::default()));
        let ssh_adb = init
            .env
            .get("CANICODE_SSH_ADB_TARGET")
            .and_then(|target| SshAdbConfig::new(target).ok())
            .and_then(|cfg| SshAdbTransport::new(cfg).ok())
            .map(Arc::new);

        let (share_policy, _) = parse_policy_from_env(&init.env);
        let share_queue =
            share_policy.map(|pol| AndroidShareQueue::new(init.storage.clone(), pol));
        let android_share = Arc::new(AndroidShareService::new(
            &init.env,
            AndroidShareSettingsSnapshot::default(),
            true,
            share_queue,
        ));
        let android_share_auth = Arc::new(
            StorageAndroidShareAuthenticator::from_auth_service(init.storage.clone(), &init.auth)
                .map_err(|e| format!("android-share auth init failed: {e}"))?,
        );

        let paperclip_policy = PaperclipDispatchPolicy::from_public_key_path(
            init.env.get(ADMISSION_PUBLIC_KEY_FILE_ENV).map(String::as_str),
        )
        .map_err(|e| format!("paperclip policy key error: {e}"))?
        .with_ledger(crate::policy::CoreLedger::new(init.storage.clone()));
        let mcp_auth = Arc::new(StorageMcpAuthenticator::new(
            Arc::clone(&init.auth),
            environment_id.as_str().to_owned(),
        ));
        let mcp_executor = Arc::new(UnifiedMcpToolExecutor {
            execution: ExecutionRunsTools::new(
                environment_id.clone(),
                Arc::clone(&execution_plans),
                Arc::clone(&execution_runs),
            ),
            storage: init.storage.clone(),
            orchestration: Arc::clone(&orchestration),
            environment_id: environment_id.clone(),
            capability_resolver: Arc::clone(&capability_resolver),
            supplied_only: Arc::clone(&supplied_only),
            invocations: invocations.clone(),
            providers: Arc::clone(&providers),
            paperclip: paperclip_policy.clone(),
            local_adb: Arc::clone(&local_adb),
            ssh_adb: ssh_adb.clone(),
        });
        let mcp_state = McpHttpServerState::new(
            Arc::clone(&mcp_registry),
            Arc::clone(&mcp_auth) as Arc<dyn McpAuthenticator>,
            mcp_executor.clone(),
            paperclip_policy,
        )
        .with_runtime_mode_ceiling(init.managed_policy.as_ref()
            .and_then(|doc| doc.limits.as_ref()?.max_runtime_mode))
        .with_paperclip_resolver(mcp_executor);

        Ok(Self {
            storage: init.storage,
            auth: init.auth,
            assets: init.assets,
            descriptor: init.descriptor,
            environment_id,
            base_dir: init.base_dir,
            state_dir: init.state_dir,
            server_version: init.server_version,
            managed_policy: init.managed_policy,
            managed_policy_summary: init.managed_policy_summary,
            bootstrap: init.bootstrap.unwrap_or_default(),
            hostname: init.hostname.unwrap_or_else(system_hostname),
            cwd: init
                .cwd
                .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))),
            orchestration,
            terminal,
            execution_plans,
            execution_runs,
            capability_resolver,
            supplied_only,
            invocations,
            policy_sink,
            commissioning,
            mcp_registry,
            mcp_readiness,
            mcp_auth,
            mcp_state,
            android_share,
            android_share_auth,
            local_adb,
            ssh_adb,
            providers,
            osc_sink,
            execution_runs_v1_override: None,
            draft_tx,
            shell_project_tx,
            settings_write: Arc::default(),
            ws_shutdown: CancellationToken::new(),
            ws_active_count: Arc::new(AtomicUsize::new(0)),
            ws_idle_notify: Arc::new(Notify::new()),
        })
    }

    pub fn active_ws_connections(&self) -> usize {
        self.ws_active_count.load(Ordering::Acquire)
    }

    /// Cancels all upgraded WebSocket sessions and waits up to `timeout` for them to close cleanly.
    pub async fn shutdown_websockets(&self, timeout: Duration) {
        self.ws_shutdown.cancel();
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.ws_idle_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.ws_active_count.load(Ordering::Acquire) == 0 {
                break;
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                break;
            }
        }
    }

    /// Strict `CANICODE_EXECUTION_RUNS=1` gate for both `server.getConfig` advertisement
    /// and all `executionRuns.*` WS RPC handlers.
    pub fn is_execution_runs_v1_enabled(&self) -> bool {
        self.execution_runs_v1_override
            .unwrap_or_else(execution_runs_v1_enabled)
    }

    pub fn p4a_http_state(&self) -> P4aHttpState {
        P4aHttpState {
            auth: Arc::clone(&self.auth),
            assets: Arc::clone(&self.assets),
            descriptor: Arc::clone(&self.descriptor),
        }
    }

    pub fn android_share_route_state(&self) -> AndroidShareRouteState {
        AndroidShareRouteState {
            service: Arc::clone(&self.android_share),
            authenticator: Arc::clone(&self.android_share_auth) as Arc<_>,
            clock_override: None,
        }
    }
}

/// Composes the unified Axum HTTP/WebSocket router:
/// - `/ws` -> unified WS RPC handler (P4A + orchestration + terminal + tools.list + P5 plans/runs)
/// - `/mcp` -> MCP Streamable HTTP (`2025-06-18` & `2026-07-28`)
/// - `/api/android-share` -> strictly isolated Android phone sharing route
/// - fallback -> P4A HTTP router (descriptor, auth, OAuth, uploads, signed assets, static files)
pub fn build_unified_router(state: UnifiedServerState) -> Router {
    let p4a_router = build_p4a_router(state.p4a_http_state())
        .layer(axum::Extension(state.shell_project_tx.clone()));
    let mcp_router = build_mcp_router(state.mcp_state.clone());
    let share_router = android_share_router(state.android_share_route_state());

    Router::new()
        .route(ROUTE_WEBSOCKET, get(handle_ws_upgrade))
        .layer(axum::middleware::from_fn(apply_browser_cors_headers))
        .with_state(state)
        .merge(mcp_router)
        .merge(share_router)
        .fallback_service(p4a_router)
        .layer(axum::middleware::from_fn(ensure_non_101_date_header))
}

/// Live outbox executor driving `provider-turn.start` and `provider-turn.interrupt`
/// against the unified [`ProviderRegistry`], injecting per-thread MCP credentials into
/// interactive parent sessions only (never into isolated or `supplied_only` workers).
struct UnifiedEffectExecutor {
    state: UnifiedServerState,
    mcp_origin: String,
}

impl UnifiedEffectExecutor {
    async fn resolve_project_workspace_root(&self, project_id: &ProtocolProjectId) -> PathBuf {
        let pid = project_id.as_str().to_owned();
        self.state
            .storage
            .read(move |conn| {
                conn.query_row(
                    "SELECT workspace_root FROM projection_projects WHERE project_id = ?1",
                    params![pid],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .map_err(crate::storage::StorageError::from)
            })
            .await
            .ok()
            .flatten()
            .map(PathBuf::from)
            .unwrap_or_else(|| self.state.base_dir.clone())
    }
}

#[async_trait]
impl EffectExecutor for UnifiedEffectExecutor {
    async fn execute(
        &self,
        effect: &OrchestrationEffect,
        cancel: CancellationToken,
    ) -> EffectExecutionOutcome {
        match &effect.request {
            OrchestrationEffectRequest::ProviderTurnStart { run_id } => {
                let Ok(Some(proj)) = self
                    .state
                    .orchestration
                    .store
                    .load_thread_projection(&effect.thread_id)
                    .await
                else {
                    return EffectExecutionOutcome::Failed {
                        error: format!("thread {} not found", effect.thread_id.as_str()),
                    };
                };

                let run_val = proj
                    .runs
                    .iter()
                    .find(|r| r.get("id").and_then(Value::as_str) == Some(run_id.as_str()));
                let instance_id = run_val
                    .and_then(|r| {
                        r.get("modelSelection")
                            .and_then(|m| m.get("instanceId"))
                            .and_then(Value::as_str)
                    })
                    .or_else(|| Some(proj.thread.model_selection.instance_id.as_str()))
                    .unwrap_or(proj.thread.provider_instance_id.as_str())
                    .to_owned();
                let model = run_val
                    .and_then(|r| {
                        r.get("modelSelection")
                            .and_then(|m| m.get("model"))
                            .and_then(Value::as_str)
                    })
                    .unwrap_or(proj.thread.model_selection.model.as_str())
                    .to_owned();
                let user_msg_id = run_val
                    .and_then(|r| r.get("userMessageId").and_then(Value::as_str))
                    .map(str::to_owned);
                let prompt = user_msg_id
                    .as_deref()
                    .and_then(|mid| {
                        proj.messages.iter().find(|m| {
                            m.get("id").and_then(Value::as_str) == Some(mid)
                        })
                    })
                    .or_else(|| {
                        proj.messages
                            .iter()
                            .rev()
                            .find(|m| m.get("role").and_then(Value::as_str) == Some("user"))
                    })
                    .and_then(|m| m.get("text").and_then(Value::as_str))
                    .unwrap_or("")
                    .to_owned();

                let admission = self.state.admit_turn(
                    proj.thread.runtime_mode, self.state.runtime_ceiling(None), &instance_id,
                ).and_then(|runtime| runtime
                    .ok_or_else(|| format!("unknown provider instance `{instance_id}`")));
                let runtime = match admission {
                    Ok(runtime) => runtime,
                    Err(err_msg) => {
                        let ctx = DeciderContext {
                            now: now_iso(),
                            command_id: CommandId::new(format!("worker:fail:{}", run_id.as_str()))
                                .expect("valid command id"),
                            id_prefix: format!("event:worker:{}", Uuid::new_v4()),
                        };
                        let _ = self.state.orchestration.sink.dispatch_command(
                            &ctx,
                            &OrchestrationCommand::RunFail {
                                thread_id: effect.thread_id.clone(),
                                run_id: run_id.clone(),
                                error: err_msg.clone(),
                            },
                            None,
                        ).await;
                        return EffectExecutionOutcome::Failed { error: err_msg };
                    }
                };

                let paperclip = proj.thread.paperclip_policy.is_some();
                let workspace_root = if paperclip {
                    let pinned = self
                        .state
                        .mcp_state
                        .paperclip_resolver
                        .resolve_thread_state(&effect.thread_id)
                        .await;
                    let Some(pinned) = pinned.filter(|p| {
                        p.model_selection.instance_id.as_str() == instance_id
                            && p.model_selection.model.as_str() == model
                            && (p.policy.sandbox.is_none()
                                || self.state.providers.paperclip_sandbox.is_some())
                            && runtime.driver_kind().as_str() == "ohmypi"
                    }) else {
                        return EffectExecutionOutcome::Failed {
                            error: "Paperclip checkout or provider changed before dispatch".into(),
                        };
                    };
                    pinned.checkout.workspace_root
                } else if let Some(wt) = &proj.thread.worktree_path {
                    PathBuf::from(wt.as_str())
                } else {
                    self.resolve_project_workspace_root(&proj.thread.project_id)
                        .await
                };

                let mcp_token = format!("t3mcp_{}", Uuid::new_v4().simple());
                let mut mcp_scope = McpInvocationScope::thread_session(
                    self.state.environment_id.as_str(),
                    effect.thread_id.as_str(),
                    format!("session:{}", run_id.as_str()),
                );
                if let Some(thread_caller) = mcp_scope.thread.as_mut() {
                    thread_caller.provider_instance_id = instance_id.clone();
                    thread_caller.active_run_id = Some(run_id.as_str().to_owned());
                    thread_caller.runtime_mode = proj.thread.runtime_mode;
                    thread_caller.interaction_mode = proj.thread.interaction_mode;
                    thread_caller.has_paperclip_policy = paperclip;
                }
                self.state
                    .mcp_auth
                    .register_token(mcp_token.clone(), mcp_scope)
                    .await;

                let mut acp_env = serde_json::Map::new();
                if let Ok(exe) = std::env::current_exe() {
                    acp_env.insert(
                        "T3_ACP_MCP_NODE".to_owned(),
                        Value::String(exe.to_string_lossy().into_owned()),
                    );
                }
                acp_env.insert(
                    "T3_ACP_MCP_ENDPOINT".to_owned(),
                    Value::String(format!("{}/mcp", self.mcp_origin.trim_end_matches('/'))),
                );
                acp_env.insert(
                    "T3_ACP_MCP_AUTHORIZATION".to_owned(),
                    Value::String(format!("Bearer {mcp_token}")),
                );

                let mut options = BTreeMap::new();
                if let Some(policy) = &proj.thread.paperclip_policy
                    && let Some(selected) = &policy.primary.options
                {
                    for option in &selected.0 {
                        options.insert(option.id.to_string(), json!(option.value));
                    }
                }
                options.insert(
                    "runtimeMode".to_owned(),
                    serde_json::to_value(proj.thread.runtime_mode)
                        .unwrap_or_else(|_| json!("approval-required")),
                );
                options.insert(
                    "interactionMode".to_owned(),
                    serde_json::to_value(proj.thread.interaction_mode)
                        .unwrap_or_else(|_| json!("default")),
                );
                options.insert(
                    "binding".to_owned(),
                    serde_json::to_value(ExecutionBinding::Interactive).unwrap_or(Value::Null),
                );
                options.insert("acpEnv".to_owned(), Value::Object(acp_env));

                let trait_run_id = TraitRunId::new(run_id.as_str());
                let turn_req = ProviderTurnRequest {
                    run_id: trait_run_id.clone(),
                    workspace: WorkspaceHandle::new(
                        TraitProjectId::from(proj.thread.project_id.clone()),
                        workspace_root,
                    ),
                    provider_instance_id: instance_id,
                    model,
                    prompt,
                    options,
                    resume_cursor: None,
                };

                let paperclip_sandbox = proj
                    .thread
                    .paperclip_policy
                    .as_ref()
                    .and_then(|p| p.sandbox.clone());
                let paperclip_effort = proj
                    .thread
                    .paperclip_policy
                    .as_ref()
                    .and_then(|p| p.primary.options.as_ref())
                    .and_then(|opts| {
                        opts.0.iter().find_map(|o| {
                            if matches!(o.id.as_str(), "thinking" | "thought_level" | "effort") {
                                serde_json::to_value(&o.value)
                                    .ok()
                                    .and_then(|v| v.as_str().map(str::to_owned))
                            } else {
                                None
                            }
                        })
                    });
                let mut paperclip_assistant_text: Option<String> = None;
                let turn_res = if paperclip {
                    let turn_cancel = cancel.child_token();
                    let (tx, stopped) = tokio::sync::watch::channel(None);
                    let mut live = self.state.providers.paperclip_turns.lock().await;
                    if turn_cancel.is_cancelled() {
                        drop(live);
                        self.state.mcp_auth.revoke_token(&mcp_token).await;
                        return EffectExecutionOutcome::Succeeded;
                    }
                    live.insert(
                        run_id.to_string(),
                        LivePaperclipTurn {
                            cancel: turn_cancel.clone(),
                            stopped,
                        },
                    );
                    drop(live);
                    let observed = OmpTurn::default();
                    let local_outputs = TurnOutputStore::default();
                    let sandbox_launcher = self.state.providers.paperclip_sandbox.clone();
                    let future = async {
                        if let Some(sandbox) = paperclip_sandbox.as_ref() {
                            let Some(launcher) = sandbox_launcher.as_deref() else {
                                return Err(TraitError::Unauthorized(
                                    "The configured launcher cannot enforce a Paperclip sandbox."
                                        .into(),
                                ));
                            };
                            observed
                                .run_paperclip_sandbox(
                                    launcher,
                                    sandbox,
                                    &turn_req.workspace.workspace_root,
                                    &turn_req.model,
                                    paperclip_effort.clone(),
                                    &turn_req.prompt,
                                    turn_req.run_id.clone(),
                                    &turn_req.provider_instance_id,
                                )
                                .await
                        } else {
                            let omp = observed
                                .runtime(&self.state.providers.omp)
                                .with_turn_outputs(local_outputs.clone());
                            let handle = omp.start_turn(turn_req).await?;
                            let text = local_outputs
                                .take(trait_run_id.as_str())
                                .unwrap_or_default();
                            Ok((handle, text))
                        }
                    };
                    tokio::pin!(future);
                    let result = tokio::select! {
                        biased;
                        _ = turn_cancel.cancelled() => {
                            let stop = tokio::time::timeout(Duration::from_secs(8), async {
                                if !observed.interrupt().await? {
                                    observed.shutdown().await;
                                    return Ok(());
                                }
                                let result = future.await;
                                observed.shutdown().await;
                                if observed.prompt.lock().await.as_ref().is_some_and(|p| p.cancelled)
                                {
                                    Ok(())
                                } else {
                                    Err(result
                                        .err()
                                        .map(|e| e.to_string())
                                        .unwrap_or_else(|| "No terminal cancellation".into()))
                                }
                            }).await.unwrap_or_else(|_| Err("Paperclip stop timed out".into()));
                            if stop.is_err() {
                                observed.shutdown().await;
                            }
                            tx.send_replace(Some(stop.clone()));
                            stop.map(|()| None).map_err(TraitError::Unavailable)
                        }
                        result = &mut future => result.map(Some),
                    };
                    drop(tx);
                    if result.is_ok() {
                        self.state
                            .providers
                            .paperclip_turns
                            .lock()
                            .await
                            .remove(run_id.as_str());
                    }
                    match result {
                        Ok(None) => {
                            self.state.mcp_auth.revoke_token(&mcp_token).await;
                            return EffectExecutionOutcome::Succeeded;
                        }
                        Ok(Some((handle, text))) => {
                            if !text.is_empty() {
                                paperclip_assistant_text = Some(text);
                            }
                            Ok(handle)
                        }
                        Err(error) => Err(error),
                    }
                } else {
                    tokio::select! {
                        res = runtime.start_turn(turn_req) => res,
                        _ = cancel.cancelled() => runtime.interrupt_turn(&trait_run_id).await
                            .and_then(|_| Err(TraitError::Internal("turn cancelled".to_owned()))),
                    }
                };
                let assistant_text = paperclip_assistant_text
                    .or_else(|| self.state.providers.take_turn_output(trait_run_id.as_str()));
                self.state.mcp_auth.revoke_token(&mcp_token).await;

                let ctx = DeciderContext {
                    now: now_iso(),
                    command_id: CommandId::new(format!("worker:settle:{}", run_id.as_str()))
                        .expect("valid command id"),
                    id_prefix: format!("event:worker:{}", Uuid::new_v4()),
                };
                match turn_res {
                    Ok(_handle) => {
                        if let Some(text) = assistant_text.filter(|t| !t.is_empty()) {
                            let msg_cmd_id =
                                CommandId::new(format!("worker:reply:{}", run_id.as_str()))
                                    .expect("valid command id");
                            let msg_id = format!("assistant:{}", run_id.as_str());
                            let msg_event = OrchestrationV2DomainEvent {
                                id: new_wire_event_id(&effect.thread_id, &msg_cmd_id),
                                event_type: "message.updated".to_owned(),
                                thread_id: effect.thread_id.clone(),
                                run_id: Some(run_id.clone()),
                                node_id: None,
                                driver: None,
                                provider_instance_id: Some(
                                    proj.thread.provider_instance_id.clone(),
                                ),
                                raw_event_id: None,
                                occurred_at: ctx.now.clone(),
                                payload: json!({
                                    "id": msg_id,
                                    "runId": run_id,
                                    "role": "assistant",
                                    "text": text,
                                    "streaming": false,
                                    "createdAt": ctx.now,
                                    "updatedAt": ctx.now,
                                }),
                            };
                            let _ = self
                                .state
                                .orchestration
                                .sink
                                .commit_command(
                                    CommitCommandInput {
                                        command_id: msg_cmd_id,
                                        thread_id: effect.thread_id.clone(),
                                        command_type: "message.updated".to_owned(),
                                        accepted_at: ctx.now.clone(),
                                        events: vec![msg_event],
                                        effects: Vec::new(),
                                        cancel_unsettled: None,
                                        fork_run_ids: None,
                                    },
                                    None,
                                )
                                .await;
                        }
                        let _ = self
                            .state
                            .orchestration
                            .sink
                            .dispatch_command(
                                &ctx,
                                &OrchestrationCommand::RunComplete {
                                    thread_id: effect.thread_id.clone(),
                                    run_id: run_id.clone(),
                                    checkpoint_scope_id: None,
                                },
                                None,
                            )
                            .await;
                        EffectExecutionOutcome::Succeeded
                    }
                    Err(err) => {
                        let err_msg = err.to_string();
                        let _ = self
                            .state
                            .orchestration
                            .sink
                            .dispatch_command(
                                &ctx,
                                &OrchestrationCommand::RunFail {
                                    thread_id: effect.thread_id.clone(),
                                    run_id: run_id.clone(),
                                    error: err_msg.clone(),
                                },
                                None,
                            )
                            .await;
                        if paperclip {
                            self.state
                                .providers
                                .paperclip_turns
                                .lock()
                                .await
                                .remove(run_id.as_str());
                        }
                        EffectExecutionOutcome::Failed { error: err_msg }
                    }
                }
            }
            OrchestrationEffectRequest::ProviderTurnInterrupt {
                expected_run_id, ..
            } => {
                if let Some(run_id) = expected_run_id {
                    let live_turn = {
                        let guard = self.state.providers.paperclip_turns.lock().await;
                        guard
                            .get(run_id.as_str())
                            .map(|t| (t.cancel.clone(), t.stopped.clone()))
                    };
                    if let Some((turn_cancel, mut stopped)) = live_turn {
                        turn_cancel.cancel();
                        let _ = tokio::time::timeout(Duration::from_secs(10), stopped.changed())
                            .await;
                        return EffectExecutionOutcome::Succeeded;
                    }
                    if let Ok(Some(proj)) = self
                        .state
                        .orchestration
                        .store
                        .load_thread_projection(&effect.thread_id)
                        .await
                    {
                        if proj.thread.paperclip_policy.is_some() {
                            return EffectExecutionOutcome::Succeeded;
                        }
                        let instance_id = proj.thread.model_selection.instance_id.as_str();
                        if let Some(runtime) =
                            self.state.providers.resolve_by_instance_id(instance_id)
                        {
                            return match runtime
                                .interrupt_turn(&TraitRunId::new(run_id.as_str()))
                                .await
                            {
                                Ok(()) => EffectExecutionOutcome::Succeeded,
                                Err(e) => EffectExecutionOutcome::Failed {
                                    error: e.to_string(),
                                },
                            };
                        }
                    }
                }
                EffectExecutionOutcome::Failed {
                    error: "No provider run to interrupt".into(),
                }
            }
            _ => EffectExecutionOutcome::Succeeded,
        }
    }
}

/// Spawns the background orchestration `EffectWorker` draining `orchestration_v2_effect_outbox`.
pub fn spawn_orchestration_worker(state: UnifiedServerState, mcp_origin: String) -> JoinHandle<()> {
    let outbox = state.orchestration.outbox.clone();
    let executor = Arc::new(UnifiedEffectExecutor { state, mcp_origin });
    let worker = EffectWorker::new(
        format!("unified-worker:{}", Uuid::new_v4()),
        outbox.clone(),
        executor,
    )
    .with_max_attempts(1);
    tokio::spawn(async move {
        loop {
            match worker.step_once(false, None).await {
                Ok(true) => continue,
                Ok(false) => {
                    outbox.wait_available(Duration::from_millis(100)).await;
                }
                Err(err) => {
                    tracing::warn!(error = %err, "orchestration effect worker step failed");
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
            }
        }
    })
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

fn build_request_url(headers: &HeaderMap, uri: &Uri) -> String {
    let host = header_str(headers, "host").unwrap_or("127.0.0.1");
    let scheme = header_str(headers, "x-forwarded-proto").unwrap_or("http");
    let path_and_query = uri.path_and_query().map_or("/", |pq| pq.as_str());
    format!("{scheme}://{host}{path_and_query}")
}

fn build_ws_auth_context<'a>(full_url: &'a str, headers: &'a HeaderMap) -> RequestAuthContext<'a> {
    RequestAuthContext {
        method: "GET",
        url: full_url,
        authorization: header_str(headers, header::AUTHORIZATION.as_str()),
        dpop_header: header_str(headers, "dpop"),
        cookie_header: header_str(headers, header::COOKIE.as_str()),
        origin: header_str(headers, header::ORIGIN.as_str()),
        sec_fetch_site: header_str(headers, "sec-fetch-site"),
        host: header_str(headers, header::HOST.as_str()),
        x_forwarded_host: header_str(headers, "x-forwarded-host"),
    }
}

fn ws_auth_error_response(err: AuthError, headers: &HeaderMap) -> Response {
    let uses_dpop =
        parse_dpop_auth_header(header_str(headers, header::AUTHORIZATION.as_str())).is_some();

    let (status, body) = match err {
        AuthError::MissingCredential => (
            StatusCode::UNAUTHORIZED,
            json!({
                "_tag": "EnvironmentAuthInvalidError",
                "code": "auth_invalid",
                "reason": "missing_credential",
                "traceId": "unavailable",
            }),
        ),
        AuthError::InvalidCredential {
            dpop_failure_reason,
            ..
        } => {
            let mut obj = json!({
                "_tag": "EnvironmentAuthInvalidError",
                "code": "auth_invalid",
                "reason": "invalid_credential",
                "traceId": "unavailable",
            });
            if let Some(reason) = dpop_failure_reason {
                obj["dpopFailureReason"] = serde_json::to_value(reason).unwrap_or(Value::Null);
            }
            (StatusCode::UNAUTHORIZED, obj)
        }
        AuthError::InvalidRequest { reason } => (
            StatusCode::BAD_REQUEST,
            json!({
                "_tag": "EnvironmentRequestInvalidError",
                "code": "invalid_request",
                "reason": reason,
                "traceId": "unavailable",
            }),
        ),
        AuthError::InsufficientScope {
            required_scope,
            required_permission,
        } => (
            StatusCode::FORBIDDEN,
            json!({
                "_tag": "EnvironmentScopeRequiredError",
                "code": "insufficient_scope",
                "requiredScope": scope_to_str(required_scope),
                "requiredPermission": scope_to_str(required_permission),
                "traceId": "unavailable",
            }),
        ),
        AuthError::OperationForbidden { reason } => (
            StatusCode::FORBIDDEN,
            json!({
                "_tag": "EnvironmentOperationForbiddenError",
                "code": "operation_forbidden",
                "reason": reason,
                "traceId": "unavailable",
            }),
        ),
        other => (
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({
                "_tag": "EnvironmentAuthInternalError",
                "code": "internal_error",
                "message": other.to_string(),
                "traceId": "unavailable",
            }),
        ),
    };

    let mut resp = (status, axum::Json(body)).into_response();
    if status == StatusCode::UNAUTHORIZED && uses_dpop {
        resp.headers_mut().insert(
            header::WWW_AUTHENTICATE,
            header::HeaderValue::from_static("DPoP"),
        );
    }
    resp
}

pub async fn handle_ws_upgrade(
    State(state): State<UnifiedServerState>,
    headers: HeaderMap,
    uri: Uri,
    Query(query): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    if state.ws_shutdown.is_cancelled() {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let protocol_ok = query.get("orchestrationProtocol").map(String::as_str)
        == Some(PROTOCOL_VERSION_TEXT)
        || header_str(&headers, PROTOCOL_HEADER) == Some(PROTOCOL_VERSION_TEXT);
    if !protocol_ok {
        return (
            StatusCode::UPGRADE_REQUIRED,
            axum::Json(json!({
                "code": "orchestration_protocol_incompatible",
                "message": format!("Update this client to one that supports orchestration protocol {PROTOCOL_VERSION}."),
                "orchestrationProtocolVersion": PROTOCOL_VERSION,
            })),
        )
            .into_response();
    }

    let full_url = build_request_url(&headers, &uri);
    let ctx = build_ws_auth_context(&full_url, &headers);
    let ws_ticket = query.get("wsTicket").map(String::as_str);
    let query_dpop = query.get("dpop").map(String::as_str);

    let session = match state
        .auth
        .authenticate_websocket_upgrade(&ctx, AuthWebSocketTicketUse::Rpc, ws_ticket, query_dpop)
        .await
    {
        Ok(s) => s,
        Err(err) => return ws_auth_error_response(err, &headers),
    };

    let _ = state.auth.mark_session_connected(&session.session_id).await;
    // Axum runs upgrades outside the HTTP connection task. Count the handoff too,
    // including the interval before the upgrade future is first polled.
    let guard = WsConnectionGuard::acquire(&state);
    ws.on_upgrade(move |socket| async move {
        let _guard = guard;
        serve_unified_ws_rpc(socket, session, state).await;
    })
}

#[derive(Deserialize)]
struct RawClientFrame {
    #[serde(rename = "_tag")]
    frame_tag: String,
    #[serde(default)]
    id: Option<RpcRequestId>,
    #[serde(rename = "requestId", default)]
    request_id: Option<RpcRequestId>,
    #[serde(default)]
    tag: Option<String>,
    #[serde(default)]
    payload: Option<Value>,
}

fn rpc_request_id_key(id: &RpcRequestId) -> String {
    match id {
        RpcRequestId::String(s) => format!("s:{s}"),
        RpcRequestId::Number(n) => format!("n:{n}"),
    }
}

fn serialize_server_frame(frame: &RpcFromServer) -> String {
    serde_json::to_string(frame).unwrap_or_else(|_| r#"{"_tag":"Defect","defect":"encode"}"#.into())
}

fn make_exit_success(request_id: RpcRequestId, value: Value) -> RpcFromServer {
    RpcFromServer::Exit {
        request_id,
        exit: RpcExit::Success { value },
    }
}

fn make_exit_fail(request_id: RpcRequestId, error: Value) -> RpcFromServer {
    RpcFromServer::Exit {
        request_id,
        exit: RpcExit::Failure {
            cause: vec![RpcCauseReason::Fail { error }],
        },
    }
}

fn make_exit_tag(request_id: RpcRequestId, tag: &str, message: &str) -> RpcFromServer {
    make_exit_fail(
        request_id,
        json!({
            "_tag": tag,
            "message": message,
        }),
    )
}

fn make_exit_auth_denied(
    request_id: RpcRequestId,
    required: AuthEnvironmentScope,
) -> RpcFromServer {
    let (required_scope, required_permission) = auth_scope_required_pair(required);
    let scope_str = scope_to_str(required_scope);
    let perm_str = scope_to_str(required_permission);
    make_exit_fail(
        request_id,
        json!({
            "_tag": "EnvironmentAuthorizationError",
            "message": format!("The authenticated token is missing required scope: {scope_str}."),
            "requiredScope": scope_str,
            "requiredPermission": perm_str,
        }),
    )
}

static NEXT_CONNECTION_FIBER_SEQ: AtomicI64 = AtomicI64::new(1);

fn next_connection_fiber_id() -> i64 {
    let seq = NEXT_CONNECTION_FIBER_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid_part = (std::process::id() as i64).saturating_mul(10_000);
    pid_part.saturating_add(seq).max(1)
}

fn make_exit_interrupt(request_id: RpcRequestId, fiber_id: i64) -> RpcFromServer {
    RpcFromServer::Exit {
        request_id,
        exit: RpcExit::Failure {
            cause: vec![RpcCauseReason::Interrupt {
                fiber_id: OptionalNullable::Value(fiber_id),
            }],
        },
    }
}

struct ActiveStreamHandle {
    cancel_tx: mpsc::Sender<()>,
    ack_tx: mpsc::Sender<()>,
    task: tokio::task::AbortHandle,
}

struct WsConnectionGuard {
    active: Arc<AtomicUsize>,
    idle: Arc<Notify>,
}

impl WsConnectionGuard {
    fn acquire(state: &UnifiedServerState) -> Self {
        state.ws_active_count.fetch_add(1, Ordering::AcqRel);
        Self {
            active: Arc::clone(&state.ws_active_count),
            idle: Arc::clone(&state.ws_idle_notify),
        }
    }
}

impl Drop for WsConnectionGuard {
    fn drop(&mut self) {
        if self.active.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.idle.notify_waiters();
        }
    }
}

async fn serve_unified_ws_rpc(
    socket: WebSocket,
    session: AuthenticatedSession,
    state: UnifiedServerState,
) {
    use futures_util::{SinkExt, StreamExt};

    let (mut writer, mut reader) = socket.split();
    let conn_fiber_id = next_connection_fiber_id();
    let (out_tx, mut out_rx) = mpsc::channel::<String>(256);
    let mut active_streams: HashMap<String, ActiveStreamHandle> = HashMap::new();
    let mut streams = tokio::task::JoinSet::new();
    // Poll writes independently of RPCs: the bounded stream queue must never
    // depend on its own producer for progress. Shutdown can interrupt either side.
    tokio::select! {
        biased;
        _ = state.ws_shutdown.cancelled() => {}
        _ = state.auth.websocket_session_ended(&session) => {}
        _ = async {
            while let Some(text) = out_rx.recv().await {
                if writer.send(Message::Text(text.into())).await.is_err() {
                    break;
                }
            }
        } => {}
        _ = async {
            while let Some(Ok(msg)) = reader.next().await {
                while streams.try_join_next().is_some() {}
                let text = match msg {
                    Message::Text(t) => t.to_string(),
                    Message::Binary(b) => match String::from_utf8(b.to_vec()) {
                        Ok(s) => s,
                        Err(_) => continue,
                    },
                    // Tungstenite handles control-frame pongs.
                    Message::Ping(_) => continue,
                    Message::Close(_) => break,
                    Message::Pong(_) => continue,
                };

                let Ok(frame) = serde_json::from_str::<RawClientFrame>(&text) else {
                    continue;
                };

                match frame.frame_tag.as_str() {
                    "Ping" => {
                        let _ = out_tx.send(serialize_server_frame(&RpcFromServer::Pong {})).await;
                    }
                    "Ack" => {
                        if let Some(req_id) = frame.request_id {
                            let key = rpc_request_id_key(&req_id);
                            if let Some(stream) = active_streams.get(&key) {
                                let _ = stream.ack_tx.try_send(());
                            }
                        }
                    }
                    "Interrupt" => {
                        if let Some(req_id) = frame.request_id {
                            let key = rpc_request_id_key(&req_id);
                            if let Some(handle) = active_streams.remove(&key) {
                                let _ = handle.cancel_tx.try_send(());
                                handle.task.abort();
                                let _ = out_tx
                                    .send(serialize_server_frame(&make_exit_interrupt(
                                        req_id,
                                        conn_fiber_id,
                                    )))
                                    .await;
                            }
                        }
                    }
                    "Request" => {
                        if !state.auth.websocket_session_active(&session).await {
                            break;
                        }
                        let req_id = frame.id.unwrap_or(RpcRequestId::String(String::new()));
                        let method = frame.tag.unwrap_or_default();
                        let payload = frame.payload.unwrap_or(Value::Null);

                        if is_streaming_method(&method) {
                            let key = rpc_request_id_key(&req_id);
                            if let Some(prev) = active_streams.remove(&key) {
                                prev.task.abort();
                            }
                            let (cancel_tx, cancel_rx) = mpsc::channel(1);
                            let (ack_tx, ack_rx) = mpsc::channel(32);
                            let out_clone = out_tx.clone();
                            let state_clone = state.clone();
                            let session_clone = session.clone();
                            let req_id_clone = req_id.clone();
                            let task = streams.spawn(async move {
                                run_stream_rpc(
                                    req_id_clone,
                                    method,
                                    payload,
                                    session_clone,
                                    state_clone,
                                    out_clone,
                                    ack_rx,
                                    cancel_rx,
                                )
                                .await;
                            });
                            active_streams.insert(
                                key,
                                ActiveStreamHandle {
                                    cancel_tx,
                                    ack_tx,
                                    task,
                                },
                            );
                        } else {
                            let reply = dispatch_unary_rpc(
                                req_id,
                                &method,
                                payload,
                                &session,
                                &state,
                            )
                            .await;
                            let _ = out_tx.send(serialize_server_frame(&reply)).await;
                        }
                    }
                    _ => {}
                }
            }
        } => {}
    }

    streams.shutdown().await;
    let _ = tokio::time::timeout(
        Duration::from_millis(250),
        writer.send(Message::Close(None)),
    )
    .await;
}

fn is_streaming_method(method: &str) -> bool {
    matches!(
        method,
        WS_METHOD_ORCHESTRATION_SUBSCRIBE_SHELL
            | WS_METHOD_ORCHESTRATION_SUBSCRIBE_THREAD
            | WS_METHOD_EXECUTION_RUNS_EVENTS
            | WS_METHOD_COMPOSER_DRAFTS_SUBSCRIBE
            | WS_METHOD_SUBSCRIBE_SERVER_CONFIG
            | WS_METHOD_SUBSCRIBE_SERVER_LIFECYCLE
            | WS_METHOD_SUBSCRIBE_AUTH_ACCESS
            | WS_METHOD_SUBSCRIBE_TERMINAL_METADATA
            | WS_METHOD_TERMINAL_ATTACH
            | WS_METHOD_TERMINAL_OBSERVE
    )
}

#[allow(clippy::too_many_arguments)]
async fn run_stream_rpc(
    request_id: RpcRequestId,
    method: String,
    payload: Value,
    session: AuthenticatedSession,
    state: UnifiedServerState,
    out_tx: mpsc::Sender<String>,
    mut ack_rx: mpsc::Receiver<()>,
    mut cancel_rx: mpsc::Receiver<()>,
) {
    match method.as_str() {
        WS_METHOD_TERMINAL_ATTACH | WS_METHOD_TERMINAL_OBSERVE => {
            let observe = method == WS_METHOD_TERMINAL_OBSERVE;
            let scope = if observe { AuthEnvironmentScope::TerminalRead } else { AuthEnvironmentScope::TerminalOperate };
            let exit = if !session.has_scope(scope) {
                make_exit_auth_denied(request_id, scope)
            } else {
                match ws_terminal::stream(&state, &request_id, payload, observe, &out_tx, &mut ack_rx, &mut cancel_rx).await {
                    Ok(()) => make_exit_success(request_id, Value::Null),
                    Err(message) => make_exit_tag(request_id, "TerminalError", &message),
                }
            };
            let _ = out_tx.send(serialize_server_frame(&exit)).await;
        }
        WS_METHOD_ORCHESTRATION_SUBSCRIBE_SHELL => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationRead) {
                let _ = out_tx
                    .send(serialize_server_frame(&make_exit_auth_denied(
                        request_id,
                        AuthEnvironmentScope::OrchestrationRead,
                    )))
                    .await;
                return;
            }
            let input: OrchestrationV2SubscribeShellInput =
                serde_json::from_value(payload).unwrap_or_default();
            let mut live_rx = state.orchestration.sink.subscribe_live();
            let mut project_rx = state.shell_project_tx.subscribe();
            let mut identities = ShellIdentities::default();
            let start = shell_start(&state.storage, &input, &mut identities).await;
            let (mut last_sent_seq, mut initial_values) = match start {
                Ok(Some(start)) => start,
                Ok(None) => {
                    let chunk = RpcFromServer::Chunk {
                        request_id: request_id.clone(),
                        values: vec![json!({"kind": "snapshot-required"})],
                    };
                    if out_tx.send(serialize_server_frame(&chunk)).await.is_ok() {
                        let exit = make_exit_success(request_id, Value::Null);
                        let _ = out_tx.send(serialize_server_frame(&exit)).await;
                    }
                    return;
                }
                Err(err) => {
                    let _ = out_tx
                        .send(serialize_server_frame(&make_exit_tag(
                            request_id,
                            "OrchestrationShellError",
                            &err.to_string(),
                        )))
                        .await;
                    return;
                }
            };
            if input.request_completion_marker == Some(true) {
                initial_values.push(
                    serde_json::to_value(OrchestrationV2ShellStreamItem::Synchronized {})
                        .unwrap_or(Value::Null),
                );
            }
            if !initial_values.is_empty() {
                let chunk = RpcFromServer::Chunk {
                    request_id: request_id.clone(),
                    values: initial_values,
                };
                if out_tx.send(serialize_server_frame(&chunk)).await.is_err() {
                    return;
                }
            }

            loop {
                // Both broadcasts are wakeups. A thread notification can arrive before an
                // earlier project notification; only the committed log defines their order.
                let sequence = tokio::select! {
                    _ = cancel_rx.recv() => break,
                    _ = ack_rx.recv() => continue,
                    recv = project_rx.recv() => recv,
                    recv = live_rx.recv() => recv.map(|stored| stored.sequence),
                };
                match sequence {
                    Ok(seq) if seq <= last_sent_seq => continue,
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                    Ok(_) => {}
                }
                let changes = live_shell_changes(&state.storage, last_sent_seq, &mut identities).await;
                let (cursor, values) = match changes {
                    Ok(changes) => changes,
                    Err(err) => {
                        let exit = make_exit_tag(request_id, "OrchestrationShellError", &err.to_string());
                        let _ = out_tx.send(serialize_server_frame(&exit)).await;
                        break;
                    }
                };
                last_sent_seq = cursor;
                if !values.is_empty() {
                    let chunk = RpcFromServer::Chunk { request_id: request_id.clone(), values };
                    if out_tx.send(serialize_server_frame(&chunk)).await.is_err() {
                        break;
                    }
                }
            }
        }
        WS_METHOD_ORCHESTRATION_SUBSCRIBE_THREAD => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationRead) {
                let _ = out_tx
                    .send(serialize_server_frame(&make_exit_auth_denied(
                        request_id,
                        AuthEnvironmentScope::OrchestrationRead,
                    )))
                    .await;
                return;
            }
            let input: OrchestrationV2SubscribeThreadInput = match serde_json::from_value(payload) {
                Ok(v) => v,
                Err(err) => {
                    let _ = out_tx
                        .send(serialize_server_frame(&make_exit_tag(
                            request_id,
                            "OrchestrationSubscribeError",
                            &err.to_string(),
                        )))
                        .await;
                    return;
                }
            };
            let mut live_rx = state.orchestration.sink.subscribe_live();
            let mut values = Vec::new();
            let mut last_seq = input.after_sequence.unwrap_or(0);

            if input.after_sequence.is_some() {
                let replay = replay_thread(&state, &input.thread_id, last_seq, &request_id, &out_tx);
                let result = tokio::select! {
                    _ = cancel_rx.recv() => return,
                    result = replay => result,
                };
                match result {
                    Ok(sequence) => last_seq = sequence,
                    Err(err) => {
                        let _ = out_tx
                            .send(serialize_server_frame(&make_exit_tag(
                                request_id,
                                "OrchestrationSubscribeError",
                                &err.to_string(),
                            )))
                            .await;
                        return;
                    }
                }
            } else {
                match state.orchestration.store.thread_snapshot(input.thread_id.clone()).await {
                    Ok(Some((projection, sequence))) => {
                        last_seq = sequence;
                        let item = OrchestrationV2ThreadStreamItem::Snapshot {
                            snapshot_sequence: sequence,
                            projection: Box::new(projection),
                            history_cursor: OptionalNullable::Absent,
                            has_more_history: Some(false),
                            latest_local_turn_ordinal: OptionalNullable::Absent,
                            turn_items_omit_local_visible: None,
                            id_table: None,
                        };
                        if let Ok(v) = serde_json::to_value(item) {
                            values.push(v);
                        }
                    }
                    Ok(None) => {}
                    Err(err) => {
                        let _ = out_tx
                            .send(serialize_server_frame(&make_exit_tag(
                                request_id,
                                "OrchestrationSubscribeError",
                                &err.to_string(),
                            )))
                            .await;
                        return;
                    }
                }
            }

            if input.request_completion_marker == Some(true) {
                if let Ok(v) = serde_json::to_value(OrchestrationV2ThreadStreamItem::Synchronized) {
                    values.push(v);
                }
            }

            if !values.is_empty() {
                let chunk = RpcFromServer::Chunk {
                    request_id: request_id.clone(),
                    values,
                };
                if out_tx.send(serialize_server_frame(&chunk)).await.is_err() {
                    return;
                }
            }

            loop {
                tokio::select! {
                    _ = cancel_rx.recv() => break,
                    _ = ack_rx.recv() => {}
                    recv = live_rx.recv() => {
                        let Ok(stored) = recv else { break; };
                        if stored.event.thread_id != input.thread_id || stored.sequence <= last_seq {
                            continue;
                        }
                        last_seq = stored.sequence;
                        let item = OrchestrationV2ThreadStreamItem::Event {
                            sequence: stored.sequence,
                            event: stored.event,
                        };
                        let chunk = RpcFromServer::Chunk {
                            request_id: request_id.clone(),
                            values: vec![serde_json::to_value(item).unwrap_or(Value::Null)],
                        };
                        if out_tx.send(serialize_server_frame(&chunk)).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
        WS_METHOD_EXECUTION_RUNS_EVENTS => {
            ws_execution_runs::events(request_id, payload, &session, &state, out_tx, cancel_rx)
                .await;
        }
        WS_METHOD_SUBSCRIBE_SERVER_CONFIG => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationRead) {
                let _ = out_tx
                    .send(serialize_server_frame(&make_exit_auth_denied(
                        request_id,
                        AuthEnvironmentScope::OrchestrationRead,
                    )))
                    .await;
                return;
            }
            let cfg = build_server_config_value(&state);
            let chunk = RpcFromServer::Chunk {
                request_id,
                values: vec![json!({"type": "snapshot", "config": cfg})],
            };
            let _ = out_tx.send(serialize_server_frame(&chunk)).await;
            let _ = cancel_rx.recv().await;
        }
        WS_METHOD_SUBSCRIBE_SERVER_LIFECYCLE
        | WS_METHOD_SUBSCRIBE_AUTH_ACCESS
        | WS_METHOD_SUBSCRIBE_TERMINAL_METADATA => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationRead) {
                let _ = out_tx
                    .send(serialize_server_frame(&make_exit_auth_denied(
                        request_id,
                        AuthEnvironmentScope::OrchestrationRead,
                    )))
                    .await;
                return;
            }
            let chunk = RpcFromServer::Chunk {
                request_id,
                values: vec![json!({"type": "welcome", "version": state.server_version})],
            };
            let _ = out_tx.send(serialize_server_frame(&chunk)).await;
            let _ = cancel_rx.recv().await;
        }
        WS_METHOD_COMPOSER_DRAFTS_SUBSCRIBE => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationRead) {
                let _ = out_tx
                    .send(serialize_server_frame(&make_exit_auth_denied(
                        request_id,
                        AuthEnvironmentScope::OrchestrationRead,
                    )))
                    .await;
                return;
            }
            let mut live_rx = state.draft_tx.subscribe();
            let records = match load_composer_drafts(&state.storage, &state.environment_id).await {
                Ok(r) => r,
                Err(msg) => {
                    let _ = out_tx
                        .send(serialize_server_frame(&make_exit_tag(
                            request_id,
                            "ComposerDraftSyncError",
                            &msg,
                        )))
                        .await;
                    return;
                }
            };
            let snap = ComposerDraftsStreamEvent::Snapshot { records };
            let chunk = RpcFromServer::Chunk {
                request_id: request_id.clone(),
                values: vec![serde_json::to_value(snap).unwrap_or(Value::Null)],
            };
            if out_tx.send(serialize_server_frame(&chunk)).await.is_err() {
                return;
            }
            loop {
                tokio::select! {
                    _ = cancel_rx.recv() => break,
                    _ = ack_rx.recv() => {}
                    recv = live_rx.recv() => {
                        let Ok(changed) = recv else { break; };
                        if changed.is_empty() {
                            continue;
                        }
                        let delta = ComposerDraftsStreamEvent::Delta { records: changed };
                        let chunk = RpcFromServer::Chunk {
                            request_id: request_id.clone(),
                            values: vec![serde_json::to_value(delta).unwrap_or(Value::Null)],
                        };
                        if out_tx.send(serialize_server_frame(&chunk)).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
        _ => {}
    }
}

async fn replay_thread(
    state: &UnifiedServerState,
    thread_id: &ThreadId,
    mut after: u64,
    request_id: &RpcRequestId,
    out: &mpsc::Sender<String>,
) -> Result<u64, StoreError> {
    // The live receiver already covers everything past this watermark.
    let store = &state.orchestration.store;
    let through = store.latest_sequence(Some(thread_id.clone())).await?;
    while after < through {
        let events = store
            .read_events(Some(thread_id.clone()), after, Some(through), 256)
            .await?;
        let Some(last) = events.last() else {
            return Err(StoreError::InvalidData(
                "Thread history changed during replay".into(),
            ));
        };
        after = last.sequence;
        let values = events
            .into_iter()
            .map(|stored| {
                serde_json::to_value(OrchestrationV2ThreadStreamItem::Event {
                    sequence: stored.sequence,
                    event: stored.event,
                })
            })
            .collect::<Result<_, _>>()?;
        let chunk = RpcFromServer::Chunk {
            request_id: request_id.clone(),
            values,
        };
        if out.send(serialize_server_frame(&chunk)).await.is_err() {
            break;
        }
    }
    Ok(after)
}

/// Dispatches any unary WS RPC method. Exposed publicly for direct integration and
/// metrics-only telemetry verification tests.
pub async fn dispatch_unary_rpc(
    request_id: RpcRequestId,
    method: &str,
    payload: Value,
    session: &AuthenticatedSession,
    state: &UnifiedServerState,
) -> RpcFromServer {
    if EXECUTION_PLANS_WS_METHODS.contains(&method) {
        return dispatch_execution_plans_rpc(request_id, method, payload, session, state).await;
    }
    if EXECUTION_RUNS_WS_METHODS.contains(&method) {
        return ws_execution_runs::dispatch(request_id, method, payload, session, state).await;
    }

    match method {
        WS_METHOD_ATTACHMENTS_CREATE_UPLOAD_URL => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationOperate) {
                return make_exit_auth_denied(request_id, AuthEnvironmentScope::OrchestrationOperate);
            }
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Input {
                #[serde(rename = "type", default)]
                upload_type: Option<String>,
                name: String,
                mime_type: String,
                size_bytes: u64,
            }
            let input: Input = match serde_json::from_value(payload) {
                Ok(v) => v,
                Err(e) => return make_exit_tag(request_id, "AttachmentUploadError", &e.to_string()),
            };
            match state.assets.issue_attachment_upload_url(
                input.upload_type.as_deref(),
                &input.name,
                &input.mime_type,
                input.size_bytes,
            ) {
                Ok(issued) => match serde_json::to_value(issued) {
                    Ok(v) => make_exit_success(request_id, v),
                    Err(e) => make_exit_tag(request_id, "AttachmentUploadError", &e.to_string()),
                },
                Err(e) => make_exit_tag(request_id, "AttachmentUploadError", &e.to_string()),
            }
        }
        WS_METHOD_ASSETS_CREATE_URL => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationRead) {
                return make_exit_auth_denied(request_id, AuthEnvironmentScope::OrchestrationRead);
            }
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Input {
                resource: AssetRes,
            }
            #[derive(Deserialize)]
            #[serde(tag = "_tag", rename_all = "camelCase")]
            enum AssetRes {
                #[serde(rename = "attachment", rename_all = "camelCase")]
                Attachment {
                    attachment_id: String,
                    #[serde(default)]
                    disposition: Option<String>,
                    #[serde(default)]
                    file_name: Option<String>,
                    #[serde(default)]
                    mime_type: Option<String>,
                    #[serde(default)]
                    render_intent: Option<String>,
                    #[serde(default)]
                    mcp_app_document_id: Option<String>,
                },
            }
            let input: Input = match serde_json::from_value(payload) {
                Ok(v) => v,
                Err(e) => return make_exit_tag(request_id, "AssetUrlError", &e.to_string()),
            };
            match input.resource {
                AssetRes::Attachment {
                    attachment_id,
                    disposition,
                    file_name,
                    mime_type,
                    render_intent,
                    mcp_app_document_id,
                } => match state.assets.issue_attachment_asset_url_with_intent(
                    &attachment_id,
                    file_name.as_deref(),
                    mime_type.as_deref(),
                    disposition.as_deref(),
                    render_intent.as_deref(),
                    mcp_app_document_id.as_deref(),
                ) {
                    Ok(issued) => match serde_json::to_value(issued) {
                        Ok(v) => make_exit_success(request_id, v),
                        Err(e) => make_exit_tag(request_id, "AssetUrlError", &e.to_string()),
                    },
                    Err(e) => {
                        make_exit_tag(request_id, "AssetAttachmentNotFoundError", &e.to_string())
                    }
                },
            }
        }
        WS_METHOD_SERVER_PROBE => make_exit_success(
            request_id,
            json!({
                "ok": true,
                "version": state.server_version,
                "protocolVersion": PROTOCOL_VERSION,
            }),
        ),
        WS_METHOD_SERVER_GET_CONFIG => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationRead) {
                return make_exit_auth_denied(request_id, AuthEnvironmentScope::OrchestrationRead);
            }
            make_exit_success(request_id, build_server_config_value(state))
        }
        WS_METHOD_TOOLS_LIST => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationRead) {
                return make_exit_auth_denied(request_id, AuthEnvironmentScope::OrchestrationRead);
            }
            let project_id = payload
                .get("projectId")
                .and_then(Value::as_str)
                .unwrap_or("default");
            let scope = match payload.get("scope").and_then(Value::as_str) {
                Some("live") => CapabilityDecisionScope::Live,
                _ => CapabilityDecisionScope::Predicted,
            };
            let worker_profile = match payload.get("workerProfile").and_then(Value::as_str) {
                Some("read_only" | "checkout_read_only") => WorkerProfile::CheckoutReadOnly,
                Some("scoped" | "scoped_write") => WorkerProfile::ScopedWrite,
                Some("supplied_only") => WorkerProfile::SuppliedOnly,
                _ => WorkerProfile::Interactive,
            };
            match state
                .capability_resolver
                .project_tools_list(
                    &session.session_id,
                    &TraitProjectId::new(project_id),
                    worker_profile,
                    scope,
                )
                .await
            {
                Ok(mut projection) => {
                    projection.execution_runs_v1 = state.is_execution_runs_v1_enabled();
                    match serde_json::to_value(projection) {
                        Ok(v) => make_exit_success(request_id, v),
                        Err(e) => make_exit_tag(request_id, "AgentToolsListError", &e.to_string()),
                    }
                }
                Err(e) => make_exit_tag(request_id, "AgentToolsListError", &e.to_string()),
            }
        }
        WS_METHOD_PROJECTS_ENSURE_SCRATCH => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationOperate) {
                return make_exit_auth_denied(request_id, AuthEnvironmentScope::OrchestrationOperate);
            }
            match ensure_scratch_project(&state.storage, &state.base_dir).await {
                Ok((project_id, created_event)) => {
                    if let Some(event) = created_event {
                        let _ = state.shell_project_tx.send(event);
                    }
                    make_exit_success(request_id, json!({ "projectId": project_id }))
                }
                Err(msg) => make_exit_tag(request_id, "ScratchProjectError", &msg),
            }
        }
        WS_METHOD_PROJECTS_MUTATE => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationOperate) {
                return make_exit_auth_denied(request_id, AuthEnvironmentScope::OrchestrationOperate);
            }
            let updates = state.shell_project_tx.clone();
            let result = state.storage.write(move |conn| {
                crate::http::projects::execute_and_notify(
                    conn, &axum::http::Method::POST, "/api/projects/mutate", payload, Some(&updates),
                )
            }).await;
            match result {
                Ok(project_val) => make_exit_success(request_id, project_val),
                Err(err) => make_exit_tag(request_id, "ProjectMutationError", &err.to_string()),
            }
        }
        WS_METHOD_ORCHESTRATION_SEARCH_THREADS => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationRead) {
                return make_exit_auth_denied(request_id, AuthEnvironmentScope::OrchestrationRead);
            }
            match search_threads_fts(&state.storage, payload).await {
                Ok(val) => make_exit_success(request_id, val),
                Err(msg) => make_exit_tag(request_id, "OrchestrationSearchThreadsError", &msg),
            }
        }
        WS_METHOD_COMPOSER_DRAFTS_SYNC => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationOperate) {
                return make_exit_auth_denied(request_id, AuthEnvironmentScope::OrchestrationOperate);
            }
            let input: ComposerDraftsSyncInput = match serde_json::from_value(payload) {
                Ok(v) => v,
                Err(e) => return make_exit_tag(request_id, "ComposerDraftSyncError", &e.to_string()),
            };
            match sync_composer_drafts(&state.storage, &state.environment_id, input).await {
                Ok((result, applied_records)) => {
                    if !applied_records.is_empty() {
                        let _ = state.draft_tx.send(applied_records);
                    }
                    match serde_json::to_value(result) {
                        Ok(v) => make_exit_success(request_id, v),
                        Err(e) => {
                            make_exit_tag(request_id, "ComposerDraftSyncError", &e.to_string())
                        }
                    }
                }
                Err(msg) => make_exit_tag(request_id, "ComposerDraftSyncError", &msg),
            }
        }
        WS_METHOD_ORCHESTRATION_DISPATCH_COMMAND | WS_METHOD_ORCHESTRATION_LAUNCH_THREAD => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationOperate) {
                return make_exit_auth_denied(request_id, AuthEnvironmentScope::OrchestrationOperate);
            }
            let launch = method == WS_METHOD_ORCHESTRATION_LAUNCH_THREAD;
            match dispatch_wire_orchestration_command(state, session, payload, launch).await {
                Ok(receipt) if launch => {
                    let Ok(thread_id) = ThreadId::new(receipt.aggregate_id) else {
                        return make_exit_tag(request_id, "OrchestrationError", "invalid launch receipt");
                    };
                    match state.orchestration.store.load_thread_projection(&thread_id).await {
                        Ok(Some(projection)) => make_exit_success(request_id, json!({
                            "threadId": thread_id, "projection": projection,
                            "resumed": false, "sequence": receipt.result_sequence,
                        })),
                        Ok(None) => make_exit_tag(request_id, "OrchestrationThreadNotFoundError", "thread not found"),
                        Err(e) => make_exit_tag(request_id, "OrchestrationError", &e.to_string()),
                    }
                }
                Ok(receipt) => make_exit_success(request_id, json!({ "sequence": receipt.result_sequence })),
                Err((tag, msg)) => make_exit_tag(request_id, tag, &msg),
            }
        }
        WS_METHOD_ORCHESTRATION_GET_THREAD_PROJECTION => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationRead) {
                return make_exit_auth_denied(request_id, AuthEnvironmentScope::OrchestrationRead);
            }
            let Some(tid_raw) = payload.get("threadId").and_then(Value::as_str) else {
                return make_exit_tag(request_id, "OrchestrationError", "missing threadId");
            };
            let Ok(tid) = ThreadId::new(tid_raw.to_owned()) else {
                return make_exit_tag(request_id, "OrchestrationError", "invalid threadId");
            };
            match state.orchestration.store.load_thread_projection(&tid).await {
                Ok(Some(proj)) => {
                    make_exit_success(request_id, serde_json::to_value(proj).unwrap_or(Value::Null))
                }
                Ok(None) => make_exit_tag(
                    request_id,
                    "OrchestrationThreadNotFoundError",
                    "thread not found",
                ),
                Err(e) => make_exit_tag(request_id, "OrchestrationError", &e.to_string()),
            }
        }
        WS_METHOD_ORCHESTRATION_GET_PAPERCLIP_ADMISSION_STATUS => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationRead) {
                return make_exit_auth_denied(request_id, AuthEnvironmentScope::OrchestrationRead);
            }
            make_exit_success(request_id, json!(state.mcp_state.paperclip.admission_status()))
        }
        WS_METHOD_ORCHESTRATION_GET_PAPERCLIP_ADMISSION_RECEIPT => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationRead) {
                return make_exit_auth_denied(request_id, AuthEnvironmentScope::OrchestrationRead);
            }
            let action = payload.get("action").and_then(Value::as_str).unwrap_or("");
            let req_id = payload
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let missing = json!({ "found": false, "threadId": Value::Null, "admittedRunId": Value::Null });
            if action != "start" || req_id.is_empty() {
                return make_exit_success(request_id, missing);
            }
            let key = start_admission_command_id(req_id);
            let Ok(cmd_id) = CommandId::new(key.clone()) else {
                return make_exit_success(request_id, missing);
            };
            let Ok(thread_id) = ThreadId::new(key.clone()) else {
                return make_exit_success(request_id, missing);
            };
            if payload
                .get("threadId")
                .and_then(Value::as_str)
                .is_some_and(|tid| tid != thread_id.as_str())
            {
                return make_exit_success(request_id, missing);
            }
            let receipt = match state.orchestration.store.get_receipt(&cmd_id).await {
                Ok(Some(r)) => r,
                Ok(None) => return make_exit_success(request_id, missing),
                Err(e) => return make_exit_tag(request_id, "OrchestrationError", &e.to_string()),
            };
            if receipt.status != CommandReceiptStatus::Accepted
                || receipt.aggregate_id != thread_id.as_str()
                || !(receipt.command_type.starts_with("paperclip.launch:")
                    || receipt.command_type == "thread.create")
            {
                return make_exit_success(request_id, missing);
            }
            let proj = match state
                .orchestration
                .store
                .load_thread_projection(&thread_id)
                .await
            {
                Ok(Some(p)) => p,
                Ok(None) => return make_exit_success(request_id, missing),
                Err(e) => return make_exit_tag(request_id, "OrchestrationError", &e.to_string()),
            };
            if proj
                .thread
                .paperclip_policy
                .as_ref()
                .is_none_or(|p| p.root_thread_id != thread_id)
            {
                return make_exit_success(request_id, missing);
            }
            let expected_run = format!("run:{key}");
            let admitted_run_id = proj
                .runs
                .iter()
                .find(|r| {
                    r.get("id").and_then(Value::as_str) == Some(expected_run.as_str())
                        || r.get("userMessageId").and_then(Value::as_str) == Some(key.as_str())
                })
                .or_else(|| proj.runs.first())
                .and_then(|r| r.get("id").and_then(Value::as_str))
                .map(str::to_owned);
            make_exit_success(
                request_id,
                json!({
                    "found": true,
                    "threadId": thread_id,
                    "admittedRunId": admitted_run_id,
                }),
            )
        }
        WS_METHOD_ORCHESTRATION_GET_PAPERCLIP_RUN_DRAIN_STATE => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationRead) {
                return make_exit_auth_denied(request_id, AuthEnvironmentScope::OrchestrationRead);
            }
            let Some(tid_raw) = payload.get("threadId").and_then(Value::as_str) else {
                return make_exit_tag(request_id, "OrchestrationError", "missing threadId");
            };
            let Some(admitted_run_id) = payload.get("admittedRunId").and_then(Value::as_str) else {
                return make_exit_tag(request_id, "OrchestrationError", "missing admittedRunId");
            };
            let Ok(tid) = ThreadId::new(tid_raw.to_owned()) else {
                return make_exit_tag(request_id, "OrchestrationError", "invalid threadId");
            };
            let proj = match state.orchestration.store.load_thread_projection(&tid).await {
                Ok(Some(p)) => p,
                Ok(None) => {
                    return make_exit_success(
                        request_id,
                        json!({
                            "threadExists": false,
                            "projectId": Value::Null,
                            "worktreePath": Value::Null,
                            "admittedRunPresent": false,
                            "admittedRunStatus": Value::Null,
                            "admittedRunQueueHeld": false,
                            "drained": false,
                            "pendingBackgroundTaskCount": 0,
                            "liveFamilyThreadCount": 0,
                        }),
                    );
                }
                Err(e) => return make_exit_tag(request_id, "OrchestrationError", &e.to_string()),
            };
            let admitted_run = proj
                .runs
                .iter()
                .find(|r| r.get("id").and_then(Value::as_str) == Some(admitted_run_id));
            let admitted_run_status = admitted_run
                .and_then(|r| r.get("status").and_then(Value::as_str))
                .map(str::to_owned);
            let live_paperclip = state
                .providers
                .paperclip_turns
                .lock()
                .await
                .contains_key(admitted_run_id);
            let has_active_run = proj.runs.iter().any(|r| {
                matches!(
                    r.get("status").and_then(Value::as_str),
                    Some("preparing" | "queued" | "starting" | "running" | "waiting") | None
                )
            });
            let tid_for_sql = tid.as_str().to_owned();
            let pending_outbox: i64 = state
                .storage
                .read(move |conn| {
                    conn.query_row(
                        "SELECT count(*) FROM orchestration_v2_effect_outbox
                         WHERE thread_id = ?1 AND status IN ('pending', 'running')",
                        params![tid_for_sql],
                        |r| r.get(0),
                    )
                    .map_err(crate::storage::StorageError::from)
                })
                .await
                .unwrap_or(1);
            let drained =
                admitted_run.is_some() && !live_paperclip && !has_active_run && pending_outbox == 0;
            make_exit_success(
                request_id,
                json!({
                    "threadExists": true,
                    "projectId": proj.thread.project_id,
                    "worktreePath": proj.thread.worktree_path,
                    "admittedRunPresent": admitted_run.is_some(),
                    "admittedRunStatus": admitted_run_status,
                    "admittedRunQueueHeld": false,
                    "drained": drained,
                    "pendingBackgroundTaskCount": 0,
                    "liveFamilyThreadCount": 0,
                }),
            )
        }
        WS_METHOD_SERVER_GET_SETTINGS => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationRead) {
                return make_exit_auth_denied(request_id, AuthEnvironmentScope::OrchestrationRead);
            }
            let settings_path = state.state_dir.join("settings.json");
            let mut value = std::fs::read_to_string(&settings_path)
                .ok()
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .unwrap_or_else(|| json!({}));
            ws_settings::redact_for_client(&mut value);
            make_exit_success(request_id, value)
        }
        WS_METHOD_SERVER_UPDATE_SETTINGS => {
            ws_settings::update(request_id, payload, session, state).await
        }
        WS_METHOD_TERMINAL_OPEN
        | WS_METHOD_TERMINAL_RESTART
        | WS_METHOD_TERMINAL_WRITE
        | WS_METHOD_TERMINAL_RESIZE
        | WS_METHOD_TERMINAL_CLEAR
        | WS_METHOD_TERMINAL_CLOSE => {
            dispatch_terminal_rpc(request_id, method, payload, session, state).await
        }
        other => make_exit_tag(
            request_id,
            "RpcMethodNotFound",
            &format!("Method `{other}` is not registered"),
        ),
    }
}

/// Metrics-only traced dispatcher for all 8 `executionPlans.*` WS RPCs under `executionPlansV1`.
async fn dispatch_execution_plans_rpc(
    request_id: RpcRequestId,
    method: &str,
    payload: Value,
    session: &AuthenticatedSession,
    state: &UnifiedServerState,
) -> RpcFromServer {
    let started = Instant::now();
    let span = p5_metrics_only_span(method, None);

    let required_scope = match method {
        WS_METHOD_EXECUTION_PLANS_PREPARE
        | WS_METHOD_EXECUTION_PLANS_DELETE
        | WS_METHOD_EXECUTION_PLANS_SET_DEFAULTS => AuthEnvironmentScope::OrchestrationOperate,
        _ => AuthEnvironmentScope::OrchestrationRead,
    };
    if !session.has_scope(required_scope) || session.expires_at <= Utc::now() {
        record_p5_span_outcome(&span, false, "EnvironmentAuthorizationError", started);
        return make_exit_auth_denied(request_id, required_scope);
    }

    let result: Result<Value, ExecutionPlansError> = async {
        match method {
            WS_METHOD_EXECUTION_PLANS_CONTEXT => {
                let input: ExecutionPlansContextInput = serde_json::from_value(payload)
                    .map_err(|_| ExecutionPlansError::Invalid("invalid context input".into()))?;
                let out = state.execution_plans.context(input).await?;
                serde_json::to_value(out).map_err(|e| ExecutionPlansError::Internal(e.to_string()))
            }
            WS_METHOD_EXECUTION_PLANS_LIST => {
                let input: ExecutionPlansListInput = serde_json::from_value(payload)
                    .map_err(|_| ExecutionPlansError::Invalid("invalid list input".into()))?;
                let out = state.execution_plans.list(input).await?;
                serde_json::to_value(out).map_err(|e| ExecutionPlansError::Internal(e.to_string()))
            }
            WS_METHOD_EXECUTION_PLANS_GET => {
                let input: ExecutionPlansGetInput = serde_json::from_value(payload)
                    .map_err(|_| ExecutionPlansError::Invalid("invalid get input".into()))?;
                let out = state.execution_plans.get(input).await?;
                serde_json::to_value(out).map_err(|e| ExecutionPlansError::Internal(e.to_string()))
            }
            WS_METHOD_EXECUTION_PLANS_CHECK => {
                let input: ExecutionPlansCheckInput = serde_json::from_value(payload)
                    .map_err(|_| ExecutionPlansError::Invalid("invalid check input".into()))?;
                let out = state.execution_plans.check(input).await?;
                serde_json::to_value(out).map_err(|e| ExecutionPlansError::Internal(e.to_string()))
            }
            WS_METHOD_EXECUTION_PLANS_PREPARE => {
                let input: ExecutionPlansPrepareInput = serde_json::from_value(payload)
                    .map_err(|_| ExecutionPlansError::Invalid("invalid prepare input".into()))?;
                let out = state.execution_plans.prepare(input).await?;
                serde_json::to_value(out).map_err(|e| ExecutionPlansError::Internal(e.to_string()))
            }
            WS_METHOD_EXECUTION_PLANS_DELETE => {
                let input: ExecutionPlansDeleteInput = serde_json::from_value(payload)
                    .map_err(|_| ExecutionPlansError::Invalid("invalid delete input".into()))?;
                let out = state.execution_plans.delete(input).await?;
                serde_json::to_value(out).map_err(|e| ExecutionPlansError::Internal(e.to_string()))
            }
            WS_METHOD_EXECUTION_PLANS_SET_DEFAULTS => {
                let input: ExecutionPlansSetDefaultsInput = serde_json::from_value(payload)
                    .map_err(|_| ExecutionPlansError::Invalid("invalid setDefaults input".into()))?;
                let project_id = input.project_id.clone();
                match state.execution_plans.set_defaults(input).await {
                    Ok(out) => serde_json::to_value(out)
                        .map_err(|e| ExecutionPlansError::Internal(e.to_string())),
                    Err(ExecutionPlansError::Conflict(
                        ExecutionPlanConflictReason::RolesRevision,
                    )) => {
                        let ctx = state
                            .execution_plans
                            .context(ExecutionPlansContextInput { project_id })
                            .await?;
                        let detail = format_stale_resolution_detail(
                            ctx.routing.roles_revision,
                            ctx.routing.policy_snapshot.as_deref(),
                        );
                        Err(ExecutionPlansError::StaleResolution(
                            ExecutionPlanStaleResolutionError::ExecutionPlanStaleResolutionError {
                                reason: ExecutionPlanStaleResolutionReason::RolesRevision,
                                detail,
                            },
                        ))
                    }
                    Err(err) => Err(err),
                }
            }
            WS_METHOD_EXECUTION_PLANS_COMMISSIONING => {
                let input: ExecutionPlansCommissioningInput = serde_json::from_value(payload)
                    .map_err(|_| {
                        ExecutionPlansError::Invalid("invalid commissioning input".into())
                    })?;
                let out = state.execution_plans.commissioning(input).await?;
                serde_json::to_value(out).map_err(|e| ExecutionPlansError::Internal(e.to_string()))
            }
            _ => Err(ExecutionPlansError::Invalid(
                "unknown executionPlans method".into(),
            )),
        }
    }
    .instrument(span.clone())
    .await;

    match result {
        Ok(value) => {
            record_p5_span_outcome(&span, true, "none", started);
            make_exit_success(request_id, value)
        }
        Err(ExecutionPlansError::StaleResolution(mut stale)) => {
            record_p5_span_outcome(&span, false, "ExecutionPlanStaleResolutionError", started);
            normalize_stale_resolution_error(&mut stale);
            make_exit_fail(
                request_id,
                serde_json::to_value(stale).unwrap_or_else(|_| {
                    json!({ "_tag": "ExecutionPlanStaleResolutionError" })
                }),
            )
        }
        Err(err) => {
            let tag = execution_plans_error_tag(&err);
            record_p5_span_outcome(&span, false, tag, started);
            make_exit_tag(request_id, tag, &err.to_string())
        }
    }
}

async fn dispatch_terminal_rpc(
    request_id: RpcRequestId,
    method: &str,
    payload: Value,
    session: &AuthenticatedSession,
    state: &UnifiedServerState,
) -> RpcFromServer {
    let required = AuthEnvironmentScope::TerminalOperate;
    if !session.has_scope(required) {
        return make_exit_auth_denied(request_id, required);
    }

    match method {
        WS_METHOD_TERMINAL_OPEN => {
            let mut input = match serde_json::from_value(payload) {
                Ok(input) => input,
                Err(e) => return make_exit_tag(request_id, "TerminalError", &e.to_string()),
            };
            match ws_terminal::open(state, &mut input).await {
                Ok(meta) => {
                    make_exit_success(request_id, serde_json::to_value(meta).unwrap_or(Value::Null))
                }
                Err(e) => make_exit_tag(request_id, "TerminalError", &e.to_string()),
            }
        }
        WS_METHOD_TERMINAL_WRITE => {
            let thread_id = payload.get("threadId").and_then(Value::as_str).unwrap_or("");
            let terminal_id = payload
                .get("terminalId")
                .and_then(Value::as_str)
                .unwrap_or("default");
            let data = payload.get("data").and_then(Value::as_str).unwrap_or("");
            match state
                .terminal
                .write(thread_id, terminal_id, data.as_bytes())
                .await
            {
                Ok(()) => make_exit_success(request_id, json!({})),
                Err(e) => make_exit_tag(request_id, "TerminalError", &e.to_string()),
            }
        }
        WS_METHOD_TERMINAL_RESIZE => {
            let thread_id = payload.get("threadId").and_then(Value::as_str).unwrap_or("");
            let terminal_id = payload
                .get("terminalId")
                .and_then(Value::as_str)
                .unwrap_or("default");
            let cols = payload.get("cols").and_then(Value::as_u64).unwrap_or(80) as u16;
            let rows = payload.get("rows").and_then(Value::as_u64).unwrap_or(24) as u16;
            match state.terminal.resize(thread_id, terminal_id, cols, rows).await {
                Ok(()) => make_exit_success(request_id, json!({})),
                Err(e) => make_exit_tag(request_id, "TerminalError", &e.to_string()),
            }
        }
        WS_METHOD_TERMINAL_CLEAR => {
            let thread_id = payload.get("threadId").and_then(Value::as_str).unwrap_or("");
            let terminal_id = payload
                .get("terminalId")
                .and_then(Value::as_str)
                .unwrap_or("default");
            match state.terminal.clear(thread_id, terminal_id).await {
                Ok(()) => make_exit_success(request_id, json!({})),
                Err(e) => make_exit_tag(request_id, "TerminalError", &e.to_string()),
            }
        }
        WS_METHOD_TERMINAL_CLOSE => {
            let thread_id = payload.get("threadId").and_then(Value::as_str).unwrap_or("");
            let terminal_id = payload
                .get("terminalId")
                .and_then(Value::as_str)
                .unwrap_or("default");
            match state.terminal.close(thread_id, terminal_id).await {
                Ok(()) => make_exit_success(request_id, json!({})),
                Err(e) => make_exit_tag(request_id, "TerminalError", &e.to_string()),
            }
        }
        WS_METHOD_TERMINAL_RESTART => {
            let thread_id = payload.get("threadId").and_then(Value::as_str).unwrap_or("");
            let terminal_id = payload
                .get("terminalId")
                .and_then(Value::as_str)
                .unwrap_or("default");
            match state.terminal.metadata(thread_id, terminal_id).await {
                Ok(meta) => {
                    make_exit_success(request_id, serde_json::to_value(meta).unwrap_or(Value::Null))
                }
                Err(e) => make_exit_tag(request_id, "TerminalError", &e.to_string()),
            }
        }
        _ => make_exit_tag(request_id, "TerminalError", "unsupported terminal method"),
    }
}

/// Builds the `server.getConfig` payload, always advertising `executionPlansV1: true`
/// and strictly advertising `executionRunsV1: true` ONLY when `CANICODE_EXECUTION_RUNS=1`.
fn format_stale_resolution_detail(roles_revision: u64, policy_snapshot: Option<&str>) -> String {
    let policy_json = match policy_snapshot {
        Some(s) => serde_json::to_string(s).unwrap_or_else(|_| "null".to_owned()),
        None => "null".to_owned(),
    };
    format!(r#"{{"rolesRevision":{roles_revision},"policySnapshot":{policy_json}}}"#)
}

fn normalize_stale_resolution_error(err: &mut ExecutionPlanStaleResolutionError) {
    let ExecutionPlanStaleResolutionError::ExecutionPlanStaleResolutionError { detail, .. } = err;
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(detail)
        && let Some(rev) = map.get("rolesRevision").and_then(Value::as_u64)
        && map.contains_key("policySnapshot")
        && map.len() == 2
    {
        let snap = map.get("policySnapshot").and_then(Value::as_str);
        *detail = format_stale_resolution_detail(rev, snap);
    }
}

/// Builds the `server.getConfig` payload, always advertising `executionPlansV1: true`
/// and strictly advertising `executionRunsV1: true` ONLY when `CANICODE_EXECUTION_RUNS=1`.
pub fn build_server_config_value(state: &UnifiedServerState) -> Value {
    let mut obj = json!({
        "environment": state.descriptor.as_ref(),
        "auth": state.auth.descriptor(),
        "cwd": state.cwd.to_string_lossy(),
        "hostname": state.hostname,
        "keybindingsConfigPath": state.state_dir.join("keybindings.json").to_string_lossy(),
        "keybindings": state.bootstrap.keybindings,
        "issues": [],
        "providers": state.bootstrap.providers,
        "availableEditors": [],
        "remoteOpenTargets": [],
        "directEndpoints": [],
        "observability": {
            "logsDirectoryPath": state.state_dir.join("logs").to_string_lossy(),
            "localTracingEnabled": false,
            "otlpTracesEnabled": false,
            "otlpMetricsEnabled": false,
            "otlpLogsEnabled": false,
            "relayTracingAllowed": false,
        },
        "settings": state.bootstrap.settings,
        "backgroundTasks": true,
        "shellResumeCompletionMarker": true,
        "autopilot": true,
        "autopilotWorkspace": true,
        "executionPlansV1": true,
        "shellThreadFamilies": true,
        "threadLinkMetadata": true,
        "shellOlderSettled": true,
        "threadResumeCompletionMarker": true,
        "threadSnapshotPagination": true,
        "threadFind": true,
        "threadFindProgressive": true,
        "featureFlags": {
            "secretProviders": false,
        },
        "secretProviderSettings": true,
        "secretReferences": true,
        "secretRequestReferences": true,
        "canixSecretStore": false,
        "scratchWorkspaceRoot": state.base_dir.join("scratch").to_string_lossy(),
        "newProjectsRoot": state.base_dir.join("projects").to_string_lossy(),
        "serverTime": now_iso().as_str(),
    });
    ws_settings::redact_for_client(&mut obj["settings"]);
    if let Some(summary) = &state.managed_policy_summary {
        obj["managedPolicy"] = summary.clone();
    } else if let Some(policy) = &state.managed_policy {
        obj["managedPolicy"] = crate::systemd::summarize_managed_policy(policy);
    }
    if state.is_execution_runs_v1_enabled() {
        obj["executionRunsV1"] = Value::Bool(true);
    }
    obj
}

/// Ensures the managed scratch project exists in `projection_projects` idempotently,
/// recording the same `project.create` + `project.meta.update` events and receipts as the bridge.
async fn ensure_scratch_project(
    storage: &Storage,
    base_dir: &Path,
) -> Result<(String, Option<u64>), String> {
    let scratch_dir = base_dir.join("scratch");
    ensure_private_dir(&scratch_dir)
        .map_err(|e| format!("failed to create scratch directory: {e}"))?;
    let workspace_root = scratch_dir.to_string_lossy().into_owned();
    let now_create = now_iso().as_str().to_owned();
    let now_icon = now_iso().as_str().to_owned();
    let new_id = Uuid::new_v4().to_string();
    let create_cmd_id = format!("scratch-project:{new_id}");
    let icon_cmd_id = format!("scratch-project-icon:{new_id}");
    let icon_obj = json!({"kind":"lucide","name":"message-square-dashed","color":"gray"});
    let icon_json = icon_obj.to_string();
    let create_payload = json!({
        "projectId": new_id,
        "title": "No project",
        "workspaceRoot": workspace_root,
        "defaultModelSelection": null,
        "faviconPath": null,
        "projectIcon": null,
        "scripts": [],
        "createdAt": now_create,
        "updatedAt": now_create,
    });
    let icon_payload = json!({
        "projectId": new_id,
        "projectIcon": icon_obj,
        "updatedAt": now_icon,
    });

    storage
        .write(move |conn| {
            let tx = conn.transaction()?;
            let existing: Option<String> = tx
                .query_row(
                    "SELECT project_id FROM projection_projects WHERE workspace_root = ?1 AND deleted_at IS NULL LIMIT 1",
                    params![workspace_root],
                    |row| row.get(0),
                )
                .optional()?;
            if let Some(id) = existing {
                return Ok::<(String, Option<u64>), crate::storage::StorageError>((id, None));
            }
            ProjectChange::Create.append(&tx, &new_id, &create_cmd_id, &now_create, &create_payload)?;
            tx.execute(
                "INSERT INTO projection_projects (
                    project_id, title, workspace_root, scripts_json, created_at, updated_at,
                    project_icon_json, tracked_folders_json
                ) VALUES (?1, 'No project', ?2, '[]', ?3, ?4, ?5, '[]')",
                params![new_id, workspace_root, now_create, now_icon, icon_json],
            )?;
            let seq_icon = ProjectChange::Update.append(&tx, &new_id, &icon_cmd_id, &now_icon, &icon_payload)?;
            tx.commit()?;
            Ok((new_id, Some(seq_icon)))
        })
        .await
        .map_err(|e| format!("failed to persist scratch project: {e}"))
}

async fn load_project_shells(storage: &Storage) -> Result<Vec<OrchestrationProjectShell>, String> {
    storage
        .read(|conn| project_shells_in_conn(conn, None))
        .await
        .map_err(|e| format!("failed to load projects: {e}"))
}

fn project_shells_in_conn(
    conn: &rusqlite::Connection,
    project_id: Option<&str>,
) -> Result<Vec<OrchestrationProjectShell>, StoreError> {
    let mut stmt = conn.prepare_cached(
        "SELECT project_id, title, workspace_root, scripts_json, created_at, updated_at,
                default_model_selection_json, has_custom_title, default_thread_env_mode,
                auto_pull, favicon_path, project_icon_json, tracked_folders_json, pinned_at, archived_at
         FROM projection_projects
         WHERE deleted_at IS NULL AND (?1 IS NULL OR project_id = ?1)
         ORDER BY created_at ASC, project_id ASC",
    )?;
    let mut rows = stmt.query([project_id])?;
    let mut projects = Vec::new();
    while let Some(row) = rows.next()? {
        let env_mode: Option<String> = row.get(8)?;
        let icon: Option<String> = row.get(11)?;
        let mut extra = ExtraFields::from([
            ("autoPull".into(), json!(row.get::<_, bool>(9)?)),
            (
                "faviconPath".into(),
                json!(row.get::<_, Option<String>>(10)?),
            ),
            (
                "projectIcon".into(),
                serde_json::from_str(icon.as_deref().unwrap_or("null"))?,
            ),
            (
                "trackedFolders".into(),
                serde_json::from_str(&row.get::<_, String>(12)?)?,
            ),
            ("pinnedAt".into(), json!(row.get::<_, Option<String>>(13)?)),
            (
                "archivedAt".into(),
                json!(row.get::<_, Option<String>>(14)?),
            ),
        ]);
        // The protocol type omits None, but ProjectStore.toShell sends an explicit null.
        if env_mode.is_none() {
            extra.insert("defaultThreadEnvMode".into(), Value::Null);
        }
        projects.push(OrchestrationProjectShell {
            id: ProtocolProjectId::new(row.get::<_, String>(0)?)
                .map_err(|e| StoreError::InvalidData(e.to_string()))?,
            title: TrimmedNonEmptyString::new(row.get::<_, String>(1)?)
                .map_err(|e| StoreError::InvalidData(e.to_string()))?,
            workspace_root: TrimmedNonEmptyString::new(row.get::<_, String>(2)?)
                .map_err(|e| StoreError::InvalidData(e.to_string()))?,
            scripts: serde_json::from_str(&row.get::<_, String>(3)?)?,
            created_at: IsoDateTime::new(row.get::<_, String>(4)?)
                .map_err(|e| StoreError::InvalidData(e.to_string()))?,
            updated_at: IsoDateTime::new(row.get::<_, String>(5)?)
                .map_err(|e| StoreError::InvalidData(e.to_string()))?,
            default_model_selection: row
                .get::<_, Option<String>>(6)?
                .as_deref()
                .map(serde_json::from_str)
                .transpose()?,
            has_custom_title: Some(row.get(7)?),
            repository_identity: OptionalNullable::Null,
            default_thread_env_mode: env_mode
                .map(|s| serde_json::from_value(Value::String(s)))
                .transpose()?,
            extra,
        });
    }
    Ok(projects)
}

fn shell_watermark(conn: &rusqlite::Connection) -> Result<(u64, u64), StoreError> {
    let (head, pruned): (i64, i64) = conn.query_row(
        "SELECT COALESCE(MAX(sequence), 0), COALESCE((
             SELECT last_sequence FROM orchestration_v2_projection_metadata WHERE projection_name=?1
         ), 0) FROM orchestration_events
         WHERE aggregate_kind='project' OR (application_event_version=2 AND aggregate_kind='thread')",
        [EVENT_LOG_PRUNED_THROUGH],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok((head.max(pruned) as u64, pruned as u64))
}

fn replay_shell(
    tx: &rusqlite::Transaction<'_>,
    after: u64,
) -> Result<Option<(u64, Vec<Value>)>, StoreError> {
    let (head, pruned) = shell_watermark(tx)?;
    if after == head {
        return Ok(Some((head, Vec::new())));
    }
    if after > head || after < pruned || head - after > 1_000 {
        return Ok(None);
    }
    // Count restored prompts, not just their compact on-disk references.
    let bytes: i64 = tx.query_row(
        "SELECT COALESCE(SUM(octet_length(CASE
             WHEN event_type IN ('subagent.updated','turn-item.updated')
                AND json_type(payload_json, '$.promptSequence')='integer'
             THEN json_set(json_remove(payload_json,'$.promptSequence'), '$.prompt',
                 (SELECT json_extract(anchor.payload_json,'$.prompt') FROM orchestration_events anchor
                  WHERE anchor.sequence=json_extract(events.payload_json,'$.promptSequence')))
             ELSE payload_json END)), 0)
         FROM orchestration_events events WHERE sequence > ?1 AND
             (aggregate_kind='project' OR (application_event_version=2 AND aggregate_kind='thread'))",
        [after as i64],
        |r| r.get(0),
    )?;
    if bytes > 8 * 1024 * 1024 {
        return Ok(None);
    }
    read_shell_changes(tx, after).map(Some)
}

// A resolved null clears stale client metadata. Never claim an unresolved Git
// root is empty, and never send a replacement thread snapshot on resume.
#[derive(Default)]
struct ShellIdentities {
    seen: BTreeSet<String>,
}

impl ShellIdentities {
    async fn refresh<'a, T: serde::Serialize + 'a>(
        &mut self,
        head: u64,
        projects: impl Iterator<Item = (&'a str, &'a T)>,
    ) -> Result<Option<Value>, StoreError> {
        let mut candidates = Vec::new();
        let mut roots = Vec::new();
        for (root, project) in projects {
            if !self.seen.contains(root) {
                roots.push(root.to_owned());
                candidates.push((root, project));
            }
        }
        if roots.is_empty() {
            return Ok(None);
        }
        // Probe off the async runtime and outside the SQLite read transaction.
        let resolved = tokio::task::spawn_blocking(move || {
            use gix::discover::upwards::Error::{NoGitRepository, NoGitRepositoryWithinFs};
            roots
                .into_iter()
                .map(|root| {
                    let absent = matches!(
                        gix::discover::upwards(Path::new(&root)),
                        Err(NoGitRepository { .. } | NoGitRepositoryWithinFs { .. })
                    );
                    (root, absent)
                })
                .collect::<Vec<_>>()
        })
        .await
        .map_err(|_| crate::storage::StorageError::WorkerStopped)?;
        let (roots, projects): (Vec<_>, Vec<_>) = resolved
            .into_iter()
            .zip(candidates)
            .filter_map(|((root, absent), candidate)| {
                (self.seen.insert(root) && absent).then_some(candidate)
            })
            .unzip();
        if roots.is_empty() {
            return Ok(None);
        }
        Ok(Some(json!({
            "kind": "snapshot",
            "resolvedRepositoryIdentityRoots": roots,
            "snapshot": {
                "schemaVersion": 2, "snapshotSequence": head, "projects": projects,
                "threads": [], "archivedThreads": []
            }
        })))
    }

    async fn initial(
        &mut self,
        head: u64,
        projects: &[OrchestrationProjectShell],
    ) -> Result<Option<Value>, StoreError> {
        self.refresh(
            head,
            projects.iter().map(|p| (p.workspace_root.as_str(), p)),
        )
        .await
    }
}

async fn shell_start(
    storage: &Storage,
    input: &OrchestrationV2SubscribeShellInput,
    identities: &mut ShellIdentities,
) -> Result<Option<(u64, Vec<Value>)>, StoreError> {
    if let Some(after) = input.after_sequence {
        let replay = storage
            .read(move |conn| {
                // Pin the pruning boundary, event range and projects to one WAL snapshot.
                let tx = conn.unchecked_transaction()?;
                let Some((head, values)) = replay_shell(&tx, after)? else {
                    return Ok::<_, StoreError>(None);
                };
                Ok(Some((head, values, project_shells_in_conn(&tx, None)?)))
            })
            .await?;
        if let Some((head, mut values, projects)) = replay {
            if let Some(metadata) = identities.initial(head, &projects).await? {
                values.insert(0, metadata);
            }
            return Ok(Some((head, values)));
        }
        if input.http_snapshot_fallback == Some(true) {
            return Ok(None);
        }
    }
    let snapshot = build_shell_snapshot(storage).await?;
    let head = snapshot.snapshot_sequence;
    let mut values = vec![json!({"kind": "snapshot", "snapshot": snapshot})];
    if let Some(metadata) = identities.initial(head, &snapshot.projects).await? {
        values.push(metadata);
    }
    Ok(Some((head, values)))
}

async fn live_shell_changes(
    storage: &Storage,
    after: u64,
    identities: &mut ShellIdentities,
) -> Result<(u64, Vec<Value>), StoreError> {
    let (cursor, mut values) = shell_changes(storage, after).await?;
    let updates = values.iter().filter_map(|item| {
        let project = item.get("project")?;
        Some((project["workspaceRoot"].as_str()?, project))
    });
    if let Some(metadata) = identities.refresh(cursor, updates).await? {
        values.insert(0, metadata);
    }
    Ok((cursor, values))
}

async fn shell_changes(storage: &Storage, after: u64) -> Result<(u64, Vec<Value>), StoreError> {
    storage
        .read(move |conn| {
            let tx = conn.unchecked_transaction()?;
            read_shell_changes(&tx, after)
        })
        .await
}

fn read_shell_changes(
    tx: &rusqlite::Transaction<'_>,
    after: u64,
) -> Result<(u64, Vec<Value>), StoreError> {
    use canicode_protocol::orchestration::{
        OrchestrationV2ShellStreamItem as Item, ShellThreadLocation,
    };

    // The wakeup order is not the commit order. Coalesce before sorting by sequence.
    let mut stmt = tx.prepare_cached(
        "SELECT MAX(sequence) AS last_seq, aggregate_kind = 'project', stream_id
         FROM orchestration_events WHERE sequence > ?1 AND
             (aggregate_kind='project' OR (application_event_version=2 AND aggregate_kind='thread'))
         GROUP BY aggregate_kind, stream_id ORDER BY last_seq",
    )?;
    let mut rows = stmt.query([after as i64])?;
    let mut cursor = after;
    let mut values = Vec::new();
    while let Some(row) = rows.next()? {
        let sequence = row.get::<_, i64>(0)? as u64;
        let id: String = row.get(2)?;
        let item = if row.get::<_, bool>(1)? {
            match project_shells_in_conn(tx, Some(&id))?.pop() {
                Some(project) => Item::ProjectUpdated { sequence, project },
                None => Item::ProjectRemoved {
                    sequence,
                    project_id: ProtocolProjectId::new(id)
                        .map_err(|e| StoreError::InvalidData(e.to_string()))?,
                },
            }
        } else {
            let thread_id =
                ThreadId::new(id).map_err(|e| StoreError::InvalidData(e.to_string()))?;
            let location = ShellThreadLocation::Active;
            match load_thread_shell_in_conn(tx, &thread_id)? {
                Some(thread)
                    if thread.archived_at.is_none()
                        && thread.extra.get("deletedAt").is_none_or(Value::is_null) =>
                {
                    Item::ThreadUpdated {
                        sequence,
                        location,
                        thread,
                    }
                }
                _ => Item::ThreadRemoved {
                    sequence,
                    location,
                    thread_id,
                },
            }
        };
        values.push(serde_json::to_value(item)?);
        cursor = sequence;
    }
    Ok((cursor, values))
}

async fn build_shell_snapshot(
    storage: &Storage,
) -> Result<OrchestrationV2ShellSnapshot, StoreError> {
    let (snapshot_sequence, projects, threads) = storage
        .read(|conn| {
            // Read the watermark, projects and threads at the same WAL snapshot. Otherwise
            // a commit between reads could be absent from both the snapshot and live tail.
            let tx = conn.unchecked_transaction()?;
            let (seq, _) = shell_watermark(&tx)?;
            let projects = project_shells_in_conn(&tx, None)?;
            let mut stmt = tx.prepare(
                "SELECT thread_id FROM orchestration_v2_projection_threads
                 WHERE deleted_at IS NULL AND archived_at IS NULL
                 ORDER BY updated_at DESC, thread_id ASC",
            )?;
            let mut rows = stmt.query([])?;
            let mut active = Vec::<OrchestrationV2ThreadShell>::new();
            while let Some(row) = rows.next()? {
                let tid_raw: String = row.get(0)?;
                let tid = ThreadId::new(tid_raw).map_err(|e| StoreError::InvalidData(e.to_string()))?;
                if let Some(shell) = load_thread_shell_in_conn(&tx, &tid)? {
                    active.push(shell);
                }
            }
            Ok::<_, StoreError>((seq, projects, active))
        })
        .await?;

    Ok(OrchestrationV2ShellSnapshot {
        schema_version: PositiveInt::new(2).expect("2 is positive"),
        snapshot_sequence,
        threads,
        archived_threads: Vec::new(),
        projects,
        older_settled: None,
    })
}

fn new_wire_event_id(thread_id: &ThreadId, command_id: &CommandId) -> EventId {
    EventId::new(format!(
        "event:thread:{}:command:{}:{}",
        thread_id.as_str(),
        encode_event_command_id(command_id.as_str()),
        Uuid::new_v4()
    ))
    .expect("valid event id")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InitialMessage {
    message_id: Option<MessageId>,
    text: String,
    attachments: Vec<ChatAttachment>,
}

/// Decodes wire `orchestration.dispatchCommand` JSON and commits atomically via [`EventSink`].
async fn dispatch_wire_orchestration_command(
    state: &UnifiedServerState,
    session: &AuthenticatedSession,
    mut payload: Value,
    launch: bool,
) -> Result<CommandReceipt, (&'static str, String)> {
    let cmd_type = if launch {
        if payload["workspaceStrategy"]["type"] != "root" || payload["reuseExistingThread"] == true
            || !payload["worktreePath"].is_null() || !payload["branch"].is_null()
        {
            return Err(("OrchestrationCommandError", "Expected a new project-root thread.".into()));
        }
        if payload.get("threadId").is_none() {
            payload["threadId"] = json!(Uuid::new_v4().to_string());
        }
        "thread.create".to_owned()
    } else {
        payload.get("type").and_then(Value::as_str)
            .ok_or(("OrchestrationCommandError", "missing command type".to_owned()))?
            .to_owned()
    };
    let ceiling = state.runtime_ceiling(session.runtime_mode_ceiling);
    let command_id_raw = payload
        .get("commandId")
        .and_then(Value::as_str)
        .ok_or(("OrchestrationCommandError", "missing commandId".to_owned()))?;
    let command_id = CommandId::new(command_id_raw.to_owned())
        .map_err(|e| ("OrchestrationCommandError", e.to_string()))?;

    if let Some(receipt) = state
        .orchestration
        .store
        .get_receipt(&command_id)
        .await
        .map_err(|e| ("OrchestrationStorageError", e.to_string()))?
    {
        if receipt.status == CommandReceiptStatus::Accepted {
            if launch && receipt.command_type != "thread.launch" {
                return Err(("OrchestrationCommandError", "Command id already used.".into()));
            }
            return Ok(receipt);
        }
        return Err((
            "OrchestrationCommandRejectedError",
            receipt
                .error
                .unwrap_or_else(|| "command previously rejected".to_owned()),
        ));
    }

    let thread_id_raw = payload
        .get("threadId")
        .and_then(Value::as_str)
        .ok_or(("OrchestrationCommandError", "missing threadId".to_owned()))?;
    let thread_id = ThreadId::new(thread_id_raw.to_owned())
        .map_err(|e| ("OrchestrationCommandError", e.to_string()))?;
    let now = now_iso();

    match cmd_type.as_str() {
        "thread.create" => {
            if thread_id_raw.starts_with("mcp:launch:") {
                return Err((
                    "OrchestrationCommandError",
                    "Reserved MCP launch id.".into(),
                ));
            }
            let project_id = payload
                .get("projectId")
                .and_then(Value::as_str)
                .ok_or(("OrchestrationCommandError", "missing projectId".to_owned()))
                .and_then(|s| {
                    ProtocolProjectId::new(s.to_owned())
                        .map_err(|e| ("OrchestrationCommandError", e.to_string()))
                })?;
            let title = payload
                .get("title")
                .and_then(Value::as_str)
                .ok_or(("OrchestrationCommandError", "missing title".to_owned()))
                .and_then(|s| {
                    TrimmedNonEmptyString::new(s.to_owned())
                        .map_err(|e| ("OrchestrationCommandError", e.to_string()))
                })?;
            let model_selection: ModelSelection = payload
                .get("modelSelection")
                .cloned()
                .ok_or(("OrchestrationCommandError", "missing modelSelection".to_owned()))
                .and_then(|v| {
                    serde_json::from_value(v)
                        .map_err(|e| ("OrchestrationCommandError", e.to_string()))
                })?;
            let provider_instance_id = payload
                .get("providerInstanceId")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| model_selection.instance_id.as_str().to_owned());
            let provider_instance_id = ProviderInstanceId::new(provider_instance_id)
                .map_err(|e| ("OrchestrationCommandError", e.to_string()))?;
            let runtime_mode: RuntimeMode = payload
                .get("runtimeMode")
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| ("OrchestrationCommandError", e.to_string()))?
                .unwrap_or(ceiling);
            state.admit_turn(runtime_mode, ceiling, model_selection.instance_id.as_str())
                .map_err(|e| ("OrchestrationCommandError", e))?;
            let interaction_mode: ProviderInteractionMode = payload
                .get("interactionMode")
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| ("OrchestrationCommandError", e.to_string()))?
                .unwrap_or(ProviderInteractionMode::Default);
            let created_by: OrchestrationV2Actor = payload
                .get("createdBy")
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| ("OrchestrationCommandError", e.to_string()))?
                .unwrap_or(OrchestrationV2Actor::User);
            let creation_source: OrchestrationV2CreationSource = payload
                .get("creationSource")
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| ("OrchestrationCommandError", e.to_string()))?
                .unwrap_or(OrchestrationV2CreationSource::Web);
            let branch = payload
                .get("branch")
                .and_then(Value::as_str)
                .map(|s| GitRefName::new(s.to_owned()))
                .transpose()
                .map_err(|e| ("OrchestrationCommandError", e.to_string()))?;
            let worktree_path = payload
                .get("worktreePath")
                .and_then(Value::as_str)
                .map(|s| TrimmedNonEmptyString::new(s.to_owned()))
                .transpose()
                .map_err(|e| ("OrchestrationCommandError", e.to_string()))?;

            let thread = OrchestrationV2AppThread {
                created_by,
                creation_source,
                id: thread_id.clone(),
                project_id,
                title,
                thread_kind: None,
                provider_instance_id: provider_instance_id.clone(),
                model_selection,
                runtime_mode,
                interaction_mode,
                branch,
                worktree_path,
                active_provider_thread_id: None,
                history_origin: None,
                link_origin: None,
                paperclip_policy: None,
                delegated_from: None,
                workflow_run: None,
                lineage: OrchestrationV2AppThreadLineage {
                    parent_thread_id: None,
                    relationship_to_parent: None,
                    root_thread_id: thread_id.clone(),
                    side_chat: None,
                    workflow_step: None,
                },
                forked_from: None,
                created_at: now.clone(),
                updated_at: now.clone(),
                archived_at: None,
                settled_override: None,
                settled_at: None,
                unsettled_at: OptionalNullable::Absent,
                snoozed_until: OptionalNullable::Null,
                pinned_at: OptionalNullable::Absent,
                last_visited_at: None,
                deleted_at: None,
                extra: {
                    let mut extra = ExtraFields::default();
                    extra.insert("pullRequests".to_owned(), json!([]));
                    extra.insert("snoozedAt".to_owned(), Value::Null);
                    extra
                },
            };
            let event = OrchestrationV2DomainEvent {
                id: new_wire_event_id(&thread_id, &command_id),
                event_type: "thread.created".to_owned(),
                thread_id: thread_id.clone(),
                run_id: None,
                node_id: None,
                driver: None,
                provider_instance_id: Some(provider_instance_id),
                raw_event_id: None,
                occurred_at: now.clone(),
                payload: serde_json::to_value(&thread)
                    .map_err(|e| ("OrchestrationCommandError", e.to_string()))?,
            };
            let mut events = vec![event];
            let mut effects = Vec::new();
            if launch && let Some(message) = payload.get_mut("initialMessage") {
                let message: InitialMessage = serde_json::from_value(message.take())
                    .map_err(|e| ("OrchestrationCommandError", e.to_string()))?;
                if message.text.trim().is_empty() && message.attachments.is_empty() {
                    return Err(("OrchestrationCommandError", "message text or attachments required".into()));
                }
                let dispatch = decide(
                    &ThreadDeciderState { thread: Some(thread), ..Default::default() },
                    &DeciderContext::new(now.clone(), command_id.clone()),
                    &OrchestrationCommand::MessageDispatch {
                        thread_id: thread_id.clone(),
                        run_id: ProtocolRunId::new(format!("run:{}", Uuid::new_v4()))
                            .map_err(|e| ("OrchestrationCommandError", e.into()))?,
                        message_id: message.message_id.unwrap_or_else(|| MessageId::new(Uuid::new_v4().to_string()).expect("uuid")),
                        turn_item_id: TurnItemId::new(format!("item:{}", Uuid::new_v4()))
                            .map_err(|e| ("OrchestrationCommandError", e.into()))?,
                        text: message.text,
                        attachments: message.attachments,
                        requested_mode: DispatchMode::StartNew,
                        generate_initial_title: payload["generateTitle"] == true,
                        created_by,
                        creation_source,
                    },
                ).map_err(|e| ("OrchestrationCommandError", e.to_string()))?;
                events.extend(dispatch.events);
                effects = dispatch.effects;
            }
            let committed = state
                .orchestration
                .sink
                .commit_command(
                    CommitCommandInput {
                        command_id,
                        thread_id,
                        command_type: if launch { "thread.launch".into() } else { cmd_type },
                        accepted_at: now,
                        events,
                        effects,
                        cancel_unsettled: None,
                        fork_run_ids: None,
                    },
                    None,
                )
                .await
                .map_err(|e| ("OrchestrationSinkError", e.to_string()))?;
            if launch && (committed.receipt.command_type != "thread.launch"
                || committed.receipt.status != CommandReceiptStatus::Accepted)
            {
                return Err(("OrchestrationCommandError", "Command id already used.".into()));
            }
            Ok(committed.receipt)
        }
        "thread.pin" | "thread.unpin" => {
            let tid_for_read = thread_id.clone();
            let mut thread = state
                .storage
                .read(move |conn| {
                    load_thread_projection_in_conn(conn, &tid_for_read)
                        .map(|opt| opt.map(|p| p.thread))
                        .map_err(|e| crate::storage::StorageError::Io(std::io::Error::other(e.to_string())))
                })
                .await
                .map_err(|e| ("OrchestrationStorageError", e.to_string()))?
                .ok_or(("OrchestrationThreadNotFoundError", "thread not found".to_owned()))?;

            if !thread.extra.contains_key("pullRequests") {
                thread.extra.insert("pullRequests".to_owned(), json!([]));
            }
            if !thread.extra.contains_key("snoozedAt") {
                thread.extra.insert("snoozedAt".to_owned(), Value::Null);
            }
            if matches!(thread.snoozed_until, OptionalNullable::Absent) {
                thread.snoozed_until = OptionalNullable::Null;
            }
            let event_type = if cmd_type == "thread.pin" {
                thread.pinned_at = OptionalNullable::Value(now.clone());
                "thread.pinned"
            } else {
                thread.pinned_at = OptionalNullable::Null;
                thread.extra.insert("pinOrderKey".to_owned(), Value::Null);
                "thread.unpinned"
            };
            thread.updated_at = now.clone();
            let event = OrchestrationV2DomainEvent {
                id: new_wire_event_id(&thread_id, &command_id),
                event_type: event_type.to_owned(),
                thread_id: thread_id.clone(),
                run_id: None,
                node_id: None,
                driver: None,
                provider_instance_id: Some(thread.provider_instance_id.clone()),
                raw_event_id: None,
                occurred_at: now.clone(),
                payload: serde_json::to_value(&thread)
                    .map_err(|e| ("OrchestrationCommandError", e.to_string()))?,
            };
            let committed = state
                .orchestration
                .sink
                .commit_command(
                    CommitCommandInput {
                        command_id,
                        thread_id,
                        command_type: cmd_type,
                        accepted_at: now,
                        events: vec![event],
                        effects: Vec::new(),
                        cancel_unsettled: None,
                        fork_run_ids: None,
                    },
                    None,
                )
                .await
                .map_err(|e| ("OrchestrationSinkError", e.to_string()))?;
            Ok(committed.receipt)
        }
        "thread.archive" | "thread.unarchive" | "thread.unsettle" | "thread.unsnooze" => {
            let cmd = match cmd_type.as_str() {
                "thread.archive" => OrchestrationCommand::ThreadArchive {
                    thread_id: thread_id.clone(),
                },
                "thread.unarchive" => OrchestrationCommand::ThreadUnarchive {
                    thread_id: thread_id.clone(),
                },
                "thread.unsettle" => OrchestrationCommand::ThreadUnsettle {
                    thread_id: thread_id.clone(),
                },
                _ => OrchestrationCommand::ThreadUnsnooze {
                    thread_id: thread_id.clone(),
                },
            };
            let ctx = DeciderContext {
                now,
                command_id,
                id_prefix: format!("event:thread:{}:{}", thread_id.as_str(), Uuid::new_v4()),
            };
            let committed = state
                .orchestration
                .sink
                .dispatch_command(&ctx, &cmd, None)
                .await
                .map_err(|e| ("OrchestrationSinkError", e.to_string()))?;
            Ok(committed.receipt)
        }
        "thread.stop" => {
            let expected_run_id = payload
                .get("expectedRunId")
                .and_then(Value::as_str)
                .map(|s| ProtocolRunId::new(s.to_owned()))
                .transpose()
                .map_err(|e| ("OrchestrationCommandError", e.to_string()))?;
            let reason = payload
                .get("reason")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let live_key = expected_run_id
                .as_ref()
                .map(|r| r.as_str().to_owned())
                .unwrap_or_else(|| format!("run:{}", thread_id.as_str()));
            let live_turn = {
                let guard = state.providers.paperclip_turns.lock().await;
                guard
                    .get(&live_key)
                    .map(|t| (t.cancel.clone(), t.stopped.clone()))
            };
            if let Some((turn_cancel, mut stopped)) = live_turn {
                turn_cancel.cancel();
                let _ = tokio::time::timeout(Duration::from_secs(10), stopped.changed()).await;
            }
            let ctx = DeciderContext {
                now,
                command_id,
                id_prefix: format!("event:thread:{}:{}", thread_id.as_str(), Uuid::new_v4()),
            };
            let committed = state
                .orchestration
                .sink
                .dispatch_command(
                    &ctx,
                    &OrchestrationCommand::RunInterrupt {
                        thread_id,
                        run_id: expected_run_id,
                        reason,
                    },
                    None,
                )
                .await
                .map_err(|e| ("OrchestrationSinkError", e.to_string()))?;
            Ok(committed.receipt)
        }
        "message.dispatch" => {
            if thread_id_raw.starts_with("mcp:launch:") {
                return Err((
                    "OrchestrationCommandError",
                    "Use a signed Paperclip send.".into(),
                ));
            }
            let run_id_raw = payload
                .get("runId")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("run:{}", Uuid::new_v4()));
            let run_id = ProtocolRunId::new(run_id_raw)
                .map_err(|e| ("OrchestrationCommandError", e.to_string()))?;
            let message_id_raw = payload
                .get("messageId")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("msg:{}", Uuid::new_v4()));
            let message_id = MessageId::new(message_id_raw)
                .map_err(|e| ("OrchestrationCommandError", e.to_string()))?;
            let turn_item_id_raw = payload
                .get("turnItemId")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("item:{}", Uuid::new_v4()));
            let turn_item_id = TurnItemId::new(turn_item_id_raw)
                .map_err(|e| ("OrchestrationCommandError", e.to_string()))?;
            let text = payload
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let attachments: Vec<ChatAttachment> = payload
                .get("attachments")
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| ("OrchestrationCommandError", e.to_string()))?
                .unwrap_or_default();
            let requested_mode = match payload
                .get("requestedMode")
                .and_then(Value::as_str)
                .or_else(|| {
                    payload
                        .get("dispatchMode")
                        .and_then(|v| v.get("type"))
                        .and_then(Value::as_str)
                }) {
                Some("queue" | "queue_after_active") => DispatchMode::QueueAfterActive,
                Some("steer" | "steer_active") => DispatchMode::SteerActive,
                Some("interrupt_restart") => DispatchMode::InterruptRestart,
                _ => DispatchMode::StartNew,
            };
            let created_by: OrchestrationV2Actor = payload
                .get("createdBy")
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| ("OrchestrationCommandError", e.to_string()))?
                .unwrap_or(OrchestrationV2Actor::User);
            let creation_source: OrchestrationV2CreationSource = payload
                .get("creationSource")
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| ("OrchestrationCommandError", e.to_string()))?
                .unwrap_or(OrchestrationV2CreationSource::Web);
            if text.trim().is_empty() && attachments.is_empty() {
                return Err((
                    "OrchestrationCommandError",
                    "message text or attachments required".to_owned(),
                ));
            }
            if ceiling != RuntimeMode::FullAccess || state.allowed_drivers().is_some() {
                let thread = state.orchestration.store.load_thread_projection(&thread_id).await
                    .map_err(|e| ("OrchestrationStorageError", e.to_string()))?
                    .ok_or(("OrchestrationThreadNotFoundError", "thread not found".into()))?.thread;
                let instance = payload["modelSelection"]["instanceId"].as_str()
                    .unwrap_or(thread.model_selection.instance_id.as_str());
                state.admit_turn(thread.runtime_mode, ceiling, instance)
                    .map_err(|e| ("OrchestrationCommandError", e))?;
            }
            if let Some(ms_val) = payload.get("modelSelection").filter(|v| !v.is_null()) {
                let model_selection: ModelSelection = serde_json::from_value(ms_val.clone())
                    .map_err(|e| ("OrchestrationCommandError", format!("invalid modelSelection: {e}")))?;
                let ms_cmd_id = CommandId::new(format!("{}:model-selection", command_id.as_str()))
                    .map_err(|e| ("OrchestrationCommandError", e.to_string()))?;
                let ms_ctx = DeciderContext {
                    now: now.clone(),
                    command_id: ms_cmd_id,
                    id_prefix: format!("event:thread:{}:{}", thread_id.as_str(), Uuid::new_v4()),
                };
                state
                    .orchestration
                    .sink
                    .dispatch_command(
                        &ms_ctx,
                        &OrchestrationCommand::ThreadUpdateModelSelection {
                            thread_id: thread_id.clone(),
                            model_selection,
                        },
                        None,
                    )
                    .await
                    .map_err(|e| ("OrchestrationSinkError", e.to_string()))?;
            }
            let ctx = DeciderContext {
                now,
                command_id,
                id_prefix: format!("event:thread:{}:{}", thread_id.as_str(), Uuid::new_v4()),
            };
            let committed = state
                .orchestration
                .sink
                .dispatch_command(
                    &ctx,
                    &OrchestrationCommand::MessageDispatch {
                        thread_id,
                        run_id,
                        message_id,
                        turn_item_id,
                        text,
                        attachments,
                        requested_mode,
                        generate_initial_title: false,
                        created_by,
                        creation_source,
                    },
                    None,
                )
                .await
                .map_err(|e| ("OrchestrationSinkError", e.to_string()))?;
            Ok(committed.receipt)
        }
        other => Err((
            "OrchestrationCommandUnsupportedError",
            format!("unsupported command type `{other}`"),
        )),
    }
}

async fn search_threads_fts(storage: &Storage, payload: Value) -> Result<Value, String> {
    let query_raw = payload
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .ok_or_else(|| "missing query".to_owned())?;
    if query_raw.chars().count() < 2 {
        return Err("query must be at least 2 characters".to_owned());
    }
    let limit = payload
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(20)
        .clamp(1, 50) as usize;
    let titles_only = payload
        .get("titlesOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let project_filter: Option<BTreeSet<String>> = payload
        .get("projectIds")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        });
    let query = query_raw.to_owned();

    storage
        .read(move |conn| {
            let snapshot_seq: i64 = conn
                .query_row(
                    "SELECT COALESCE(MAX(sequence), 0) FROM orchestration_events",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            let mut matches = Vec::<Value>::new();
            let mut seen_threads = BTreeSet::<String>::new();
            let mut matched_shells = Vec::<OrchestrationV2ThreadShell>::new();

            // 1. FTS5 message search when !titlesOnly and query has >= 3 chars (trigram tokenizer).
            if !titles_only && query.chars().count() >= 3 {
                let fts_escaped = format!("\"{}\"", query.replace('"', "\"\""));
                let mut stmt = conn.prepare(
                    "SELECT m.message_id, m.thread_id, t.project_id, m.role,
                            COALESCE(m.search_text, json_extract(m.payload_json, '$.text'), ''),
                            m.created_at
                     FROM orchestration_v2_message_search s
                     JOIN orchestration_v2_projection_messages m ON m.rowid = s.rowid
                     JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
                     WHERE orchestration_v2_message_search MATCH ?1
                       AND t.deleted_at IS NULL AND t.archived_at IS NULL
                     ORDER BY m.created_at DESC
                     LIMIT ?2",
                )?;
                let mut rows = stmt.query(params![fts_escaped, (limit * 4) as i64])?;
                while let Some(row) = rows.next()? {
                    let msg_id: String = row.get(0)?;
                    let tid: String = row.get(1)?;
                    let pid: String = row.get(2)?;
                    let role: String = row.get(3)?;
                    let text: String = row.get(4)?;
                    let created_at: Option<String> = row.get(5)?;
                    if let Some(ref filter) = project_filter
                        && !filter.contains(&pid)
                    {
                        continue;
                    }
                    if !seen_threads.insert(tid.clone()) {
                        continue;
                    }
                    let snippet: String = text.chars().take(240).collect();
                    let source = if role == "assistant" { "assistant" } else { "user" };
                    matches.push(json!({
                        "threadId": tid,
                        "projectId": pid,
                        "source": source,
                        "snippet": snippet,
                        "messageCreatedAt": created_at,
                        "quality": 1.0,
                        "hits": 1,
                        "messageId": msg_id,
                    }));
                    if let Ok(parsed_tid) = ThreadId::new(tid)
                        && let Ok(Some(shell)) = load_thread_shell_in_conn(conn, &parsed_tid)
                    {
                        matched_shells.push(shell);
                    }
                    if matches.len() >= limit {
                        break;
                    }
                }
            }

            // 2. Fallback / title search across active threads.
            if matches.len() < limit {
                let like_pat = format!("%{}%", query.to_lowercase());
                let mut stmt = conn.prepare(
                    "SELECT thread_id, project_id, title, updated_at
                     FROM orchestration_v2_projection_threads
                     WHERE deleted_at IS NULL AND archived_at IS NULL
                       AND lower(title) LIKE ?1
                     ORDER BY updated_at DESC
                     LIMIT ?2",
                )?;
                let mut rows = stmt.query(params![like_pat, limit as i64])?;
                while let Some(row) = rows.next()? {
                    let tid: String = row.get(0)?;
                    let pid: String = row.get(1)?;
                    let title: String = row.get(2)?;
                    let updated_at: Option<String> = row.get(3)?;
                    if let Some(ref filter) = project_filter
                        && !filter.contains(&pid)
                    {
                        continue;
                    }
                    if !seen_threads.insert(tid.clone()) {
                        continue;
                    }
                    let snippet: String = title.chars().take(240).collect();
                    matches.push(json!({
                        "threadId": tid,
                        "projectId": pid,
                        "source": "user",
                        "snippet": snippet,
                        "messageCreatedAt": updated_at,
                        "quality": 0.8,
                        "hits": 1,
                    }));
                    if let Ok(parsed_tid) = ThreadId::new(tid)
                        && let Ok(Some(shell)) = load_thread_shell_in_conn(conn, &parsed_tid)
                    {
                        matched_shells.push(shell);
                    }
                    if matches.len() >= limit {
                        break;
                    }
                }
            }

            Ok::<_, crate::storage::StorageError>(json!({
                "matches": matches,
                "snapshotSequence": snapshot_seq.max(0) as u64,
                "threads": matched_shells,
            }))
        })
        .await
        .map_err(|e| format!("thread search failed: {e}"))
}

fn decode_composer_draft_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<Option<SyncedComposerDraftRecord>> {
    let draft_key_raw: String = row.get(0)?;
    let kind_raw: String = row.get(1)?;
    let env_raw: String = row.get(2)?;
    let thread_raw: String = row.get(3)?;
    let updated_at_ms: i64 = row.get(4)?;
    let origin_client_raw: String = row.get(5)?;
    let deleted_at_ms: Option<i64> = row.get(6)?;
    let deleted_reason_raw: Option<String> = row.get(7)?;
    let promoted_to_raw: Option<String> = row.get(8)?;
    let payload_raw: Option<String> = row.get(9)?;

    let Ok(draft_key) = SyncedComposerDraftKey::new(draft_key_raw) else {
        return Ok(None);
    };
    let kind = match kind_raw.as_str() {
        "thread" => SyncedComposerDraftKind::Thread,
        "new" => SyncedComposerDraftKind::New,
        _ => return Ok(None),
    };
    let Ok(environment_id) = EnvironmentId::new(env_raw) else {
        return Ok(None);
    };
    let Ok(thread_id) = ThreadId::new(thread_raw) else {
        return Ok(None);
    };
    let Ok(origin_client_id) = TrimmedNonEmptyString::new(origin_client_raw) else {
        return Ok(None);
    };
    let deleted_reason = deleted_reason_raw.as_deref().and_then(|s| match s {
        "executed" => Some(SyncedComposerDraftDeleteReason::Executed),
        "deleted" => Some(SyncedComposerDraftDeleteReason::Deleted),
        _ => None,
    });
    let promoted_to = match promoted_to_raw {
        Some(raw) => match serde_json::from_str(&raw) {
            Ok(v) => OptionalNullable::Value(v),
            Err(_) => OptionalNullable::Absent,
        },
        None => OptionalNullable::Absent,
    };
    let payload: Option<SyncedComposerDraftPayload> = match payload_raw {
        Some(raw) => serde_json::from_str(&raw).ok(),
        None => None,
    };

    Ok(Some(SyncedComposerDraftRecord {
        draft_key,
        kind,
        environment_id,
        thread_id,
        updated_at_ms: updated_at_ms.max(0) as u64,
        origin_client_id,
        deleted_at_ms: deleted_at_ms.map(|v| v.max(0) as u64),
        deleted_reason,
        promoted_to,
        payload,
        extra: ExtraFields::default(),
    }))
}

async fn load_composer_drafts(
    storage: &Storage,
    environment_id: &EnvironmentId,
) -> Result<Vec<SyncedComposerDraftRecord>, String> {
    let env_id = environment_id.as_str().to_owned();
    storage
        .read(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT draft_key, kind, environment_id, thread_id, updated_at_ms,
                        origin_client_id, deleted_at_ms, deleted_reason, promoted_to_json,
                        payload_json
                 FROM composer_drafts
                 WHERE environment_id = ?1
                 ORDER BY updated_at_ms DESC, draft_key ASC",
            )?;
            let mut rows = stmt.query(params![env_id])?;
            let mut out = Vec::new();
            while let Some(row) = rows.next()? {
                if let Some(rec) = decode_composer_draft_row(row)? {
                    out.push(rec);
                }
            }
            Ok::<_, crate::storage::StorageError>(out)
        })
        .await
        .map_err(|e| format!("failed to load composer drafts: {e}"))
}

async fn sync_composer_drafts(
    storage: &Storage,
    environment_id: &EnvironmentId,
    input: ComposerDraftsSyncInput,
) -> Result<(ComposerDraftsSyncResult, Vec<SyncedComposerDraftRecord>), String> {
    let env_id = environment_id.clone();
    storage
        .write(move |conn| {
            let tx = conn.transaction()?;
            let mut applied_keys = Vec::new();
            let mut applied_records = Vec::new();
            let mut resulting_records = Vec::new();

            for incoming in input.records {
                if !incoming.is_scoped_to_environment(&env_id) {
                    continue;
                }
                let existing: Option<SyncedComposerDraftRecord> = tx
                    .query_row(
                        "SELECT draft_key, kind, environment_id, thread_id, updated_at_ms,
                                origin_client_id, deleted_at_ms, deleted_reason, promoted_to_json,
                                payload_json
                         FROM composer_drafts WHERE draft_key = ?1",
                        params![incoming.draft_key.as_str()],
                        decode_composer_draft_row,
                    )
                    .optional()?
                    .flatten();

                let should_apply = match &existing {
                    None => true,
                    Some(prev) => {
                        compare_composer_draft_records(&incoming, prev)
                            == std::cmp::Ordering::Greater
                    }
                };

                if should_apply {
                    let kind_str = match incoming.kind {
                        SyncedComposerDraftKind::Thread => "thread",
                        SyncedComposerDraftKind::New => "new",
                    };
                    let deleted_reason_str = incoming.deleted_reason.map(|r| match r {
                        SyncedComposerDraftDeleteReason::Executed => "executed",
                        SyncedComposerDraftDeleteReason::Deleted => "deleted",
                    });
                    let promoted_json = match &incoming.promoted_to {
                        OptionalNullable::Value(v) => serde_json::to_string(v).ok(),
                        _ => None,
                    };
                    let payload_json = incoming
                        .payload
                        .as_ref()
                        .and_then(|p| serde_json::to_string(p).ok());
                    let attachment_ids: Vec<String> = incoming
                        .payload
                        .as_ref()
                        .map(|p| {
                            p.attachments
                                .iter()
                                .map(|a| a.id.as_str().to_owned())
                                .collect()
                        })
                        .unwrap_or_default();
                    let attachment_ids_json =
                        serde_json::to_string(&attachment_ids).unwrap_or_else(|_| "[]".into());

                    tx.execute(
                        "INSERT INTO composer_drafts (
                            draft_key, kind, environment_id, thread_id, updated_at_ms,
                            origin_client_id, deleted_at_ms, deleted_reason, promoted_to_json,
                            payload_json, attachment_ids_json
                        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                        ON CONFLICT(draft_key) DO UPDATE SET
                            kind = excluded.kind,
                            environment_id = excluded.environment_id,
                            thread_id = excluded.thread_id,
                            updated_at_ms = excluded.updated_at_ms,
                            origin_client_id = excluded.origin_client_id,
                            deleted_at_ms = excluded.deleted_at_ms,
                            deleted_reason = excluded.deleted_reason,
                            promoted_to_json = excluded.promoted_to_json,
                            payload_json = excluded.payload_json,
                            attachment_ids_json = excluded.attachment_ids_json",
                        params![
                            incoming.draft_key.as_str(),
                            kind_str,
                            incoming.environment_id.as_str(),
                            incoming.thread_id.as_str(),
                            incoming.updated_at_ms as i64,
                            incoming.origin_client_id.as_str(),
                            incoming.deleted_at_ms.map(|v| v as i64),
                            deleted_reason_str,
                            promoted_json,
                            payload_json,
                            attachment_ids_json,
                        ],
                    )?;
                    applied_keys.push(incoming.draft_key.clone());
                    applied_records.push(incoming.clone());
                    resulting_records.push(incoming);
                } else if let Some(prev) = existing {
                    resulting_records.push(prev);
                }
            }
            tx.commit()?;
            Ok::<_, crate::storage::StorageError>((
                ComposerDraftsSyncResult {
                    applied_keys,
                    records: resulting_records,
                },
                applied_records,
            ))
        })
        .await
        .map_err(|e| format!("failed to sync composer drafts: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;
    use tracing::Subscriber;
    use tracing_subscriber::layer::{Context, SubscriberExt};
    use tracing_subscriber::{Layer, Registry};

    use crate::auth::{AuthServiceConfig, ServerMode, ServerSecretStore};
    use crate::http::router::build_environment_descriptor;
    use crate::storage::StorageConfig;
    use canicode_protocol::auth::ServerAuthSessionMethod;

    #[derive(Clone, Default)]
    struct TracingCapture {
        recorded: Arc<StdMutex<Vec<String>>>,
    }

    struct FieldRecorder<'a>(&'a mut Vec<String>);

    impl tracing::field::Visit for FieldRecorder<'_> {
        fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
            self.0.push(format!("{}={value:?}", field.name()));
        }

        fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
            self.0.push(format!("{}={value}", field.name()));
        }
    }

    impl<S: Subscriber> Layer<S> for TracingCapture {
        fn on_new_span(
            &self,
            attrs: &tracing::span::Attributes<'_>,
            _id: &tracing::span::Id,
            _ctx: Context<'_, S>,
        ) {
            let mut items = vec![format!("span={}", attrs.metadata().name())];
            attrs.record(&mut FieldRecorder(&mut items));
            self.recorded.lock().unwrap().extend(items);
        }

        fn on_record(
            &self,
            _id: &tracing::span::Id,
            values: &tracing::span::Record<'_>,
            _ctx: Context<'_, S>,
        ) {
            let mut items = Vec::new();
            values.record(&mut FieldRecorder(&mut items));
            self.recorded.lock().unwrap().extend(items);
        }

        fn on_event(&self, event: &tracing::Event<'_>, _ctx: Context<'_, S>) {
            let mut items = vec![format!("event={}", event.metadata().name())];
            event.record(&mut FieldRecorder(&mut items));
            self.recorded.lock().unwrap().extend(items);
        }
    }

    fn build_test_state(
        exec_runs_enabled: bool,
    ) -> (tempfile::TempDir, UnifiedServerState, AuthenticatedSession) {
        test_state_with_env(exec_runs_enabled, BTreeMap::new())
    }

    fn test_state_with_env(
        exec_runs_enabled: bool,
        env: BTreeMap<String, String>,
    ) -> (tempfile::TempDir, UnifiedServerState, AuthenticatedSession) {
        let dir = tempfile::tempdir().expect("tempdir");
        let base_dir = dir.path().join("base");
        let state_dir = base_dir.join("userdata");
        std::fs::create_dir_all(&state_dir).unwrap();
        let storage = Storage::open(StorageConfig::file(state_dir.join("statev2.sqlite"))).unwrap();
        let secrets = Arc::new(ServerSecretStore::new(state_dir.join("secrets")).unwrap());
        let env_id = Uuid::new_v4().to_string();
        let auth = Arc::new(
            AuthService::new(
                storage.clone(),
                Arc::clone(&secrets),
                AuthServiceConfig {
                    mode: ServerMode::Web,
                    host: Some("127.0.0.1".into()),
                    port: 3773,
                    state_dir: state_dir.clone(),
                    environment_id: env_id.clone(),
                    development: false,
                    extra_trusted_origins: Vec::new(),
                },
            )
            .unwrap(),
        );
        let assets =
            Arc::new(AssetService::new(secrets, state_dir.join("attachments"), None).unwrap());
        let descriptor = Arc::new(build_environment_descriptor(
            env_id.clone(),
            "test-host".into(),
            "0.1.13".into(),
        ));
        let mut state = UnifiedServerState::build(UnifiedServerInit {
            storage,
            auth,
            assets,
            descriptor,
            environment_id: env_id,
            base_dir,
            state_dir,
            server_version: "0.1.13".into(),
            managed_policy: None,
            managed_policy_summary: None,
            bootstrap: None,
            hostname: Some("test-host".into()),
            cwd: Some(dir.path().to_path_buf()),
            env,
            is_tty: false,
            json_mode: false,
        })
        .unwrap();
        state.execution_runs_v1_override = Some(exec_runs_enabled);

        let session = AuthenticatedSession {
            session_id: "sess-test".into(),
            subject: "user".into(),
            method: ServerAuthSessionMethod::BearerAccessToken,
            scopes: vec![
                AuthEnvironmentScope::OrchestrationRead,
                AuthEnvironmentScope::OrchestrationOperate,
                AuthEnvironmentScope::TerminalRead,
                AuthEnvironmentScope::TerminalOperate,
            ],
            proof_key_thumbprint: None,
            runtime_mode_ceiling: None,
            peer_link: false,
            expires_at: Utc::now() + chrono::Duration::minutes(5),
        };
        (dir, state, session)
    }

    #[tokio::test]
    async fn settings_replies_hide_inline_credentials_without_replacing_saved_values() {
        use AuthEnvironmentScope::{OrchestrationRead, ProvidersManage, SettingsWrite};

        let (_dir, mut state, session) = build_test_state(false);
        let path = state.state_dir.join("settings.json");
        let server = json!({"transport": {
            "headers": [
                {"name":"Authorization", "sensitive":true, "value":"private-header"},
                {"name":"Accept", "sensitive":false, "value":"text/plain"}
            ],
            "oauth":{"clientSecret":{"sensitive":true, "value":"private-oauth"}}
        }});
        let mut stored = json!({
            "observability": {
                "otlpTracesUrl":"https://private-user:private-pass@otel.example/v1/traces?a=private-query&a=private-second",
                "otlpLogsUrl":"http://localhost:4318",
                "otlpMetricsUrl":"private-invalid"
            },
            "mcpServers":{"remote":server, "local":{"transport":{"env":[{"name":"TOKEN","sensitive":true,"value":"private-token"}]}}},
            "projectSettingsOverrides":{"p":{"mcpServers":{"remote":server}}},
            "secretProviders":{"x":{"kind":"future","label":"Vault","config":{"token":"private-vault"}}},
            "providerInstances":{"demo":{"driver":"acpRegistry","config":{"apiKey":"private-key","env":{"TOKEN":"private-env"}}}},
            "sourceControlHosts":{"gitlab":{"tokens":{"example.com":"private-git"}}},
            "simlockDeviceHosts":[{"id":"device","agentToken":"private-agent"}],
            "cloudSpeechCredentials":{"openai":"private-speech"},
            "textGenerators":{"one":{"apiKey":{"provider":"vault","reference":"api/key"}}},
            "usageLimitSources":{"one":{"managementKey":"private-management"}},
            "providers":{"legacy":{"apiKey":"private-legacy"}}
        });
        std::fs::write(&path, serde_json::to_vec(&stored).unwrap()).unwrap();
        state.bootstrap.settings = stored.clone();
        let call = async |method, payload, scope| {
            let client = AuthenticatedSession { scopes: vec![scope], ..session.clone() };
            let result = dispatch_unary_rpc(RpcRequestId::Number(1), method, payload, &client, &state).await;
            json!(result)["exit"]["value"].take()
        };
        let mut visible = call(WS_METHOD_SERVER_GET_SETTINGS, json!({}), OrchestrationRead).await;
        assert_eq!(build_server_config_value(&state)["settings"], visible);
        assert!(!visible.to_string().contains("private-"));
        assert_eq!(visible["secretProviders"]["x"], json!({"kind":"future","label":"Vault"}));
        assert_eq!(visible["observability"]["otlpTracesUrl"], "https://REDACTED:REDACTED@otel.example/v1/traces?a=REDACTED&a=REDACTED");
        assert_eq!(visible["observability"]["otlpLogsUrl"], "http://localhost:4318");
        let headers = &visible["mcpServers"]["remote"]["transport"]["headers"];
        assert_eq!(headers[0]["value"], "");
        assert_eq!(headers[0]["valueRedacted"], true);
        assert_eq!(headers[1]["value"], "text/plain");
        assert_eq!(visible["textGenerators"], stored["textGenerators"]);
        assert_eq!(visible["providerInstances"]["demo"]["config"]["apiKey"], "••••••");
        visible["observability"]["otlpLogsUrl"] = json!("http://localhost:4319");
        stored["observability"]["otlpLogsUrl"] = visible["observability"]["otlpLogsUrl"].clone();
        let patch = json!({
            "observability":visible["observability"],
            "simlockDeviceHosts":visible["simlockDeviceHosts"],
            "cloudSpeechCredentials":visible["cloudSpeechCredentials"]
        });
        let saved = call(WS_METHOD_SERVER_UPDATE_SETTINGS, json!({"patch": patch}), SettingsWrite).await;
        assert_eq!(saved, visible);
        visible["mcpServers"]["remote"]["enabled"] = json!(false);
        stored["mcpServers"]["remote"]["enabled"] = json!(false);
        let patch = json!({"patch":{"mcpServers":visible["mcpServers"]}});
        let result = call(WS_METHOD_SERVER_UPDATE_SETTINGS, patch, ProvidersManage).await;
        assert_eq!(result, visible);
        let mut moved = visible["mcpServers"].take();
        moved["remote"]["transport"]["url"] = json!("https://other.example");
        let client = AuthenticatedSession { scopes: vec![ProvidersManage], ..session.clone() };
        let rejected = dispatch_unary_rpc(
            RpcRequestId::Number(2),
            WS_METHOD_SERVER_UPDATE_SETTINGS,
            json!({"patch":{"mcpServers":moved}}),
            &client,
            &state,
        ).await;
        assert_eq!(json!(rejected)["exit"]["cause"][0]["error"]["_tag"], "ServerSettingsError");
        assert_eq!(serde_json::from_slice::<Value>(&std::fs::read(path).unwrap()).unwrap(), stored);
    }

    #[tokio::test]
    async fn settings_updates_authorize_the_whole_patch_before_writing_or_reloading() {
        use AuthEnvironmentScope::{ProvidersManage, SettingsWrite};

        let (_dir, state, session) = build_test_state(false);
        let path = state.state_dir.join("settings.json");
        let call = async |payload, scopes| {
            let client = AuthenticatedSession { scopes, ..session.clone() };
            let result = dispatch_unary_rpc(
                RpcRequestId::Number(1),
                WS_METHOD_SERVER_UPDATE_SETTINGS,
                payload,
                &client,
                &state,
            )
            .await;
            json!(result)["exit"].take()
        };
        let preference = json!({"patch": {"keepAwakeWhileAgentsWork": false}});
        let saved = call(preference.clone(), vec![SettingsWrite]).await;
        assert_eq!(saved["value"], preference["patch"]);
        let before = std::fs::read(&path).unwrap();
        let instance = json!({"driver": "acpRegistry", "config": {"models": ["fixture"]}});
        let create = json!({
            "patch": {},
            "providerInstanceMutation": {"operation":"create", "instanceId":"fixture", "instance":instance}
        });
        let replace = json!({"patch":{"providerInstances":{"fixture":instance}}});
        for update in [replace.clone(), create.clone()] {
            let denied = call(update, vec![SettingsWrite]).await;
            assert_eq!(denied["cause"][0]["error"]["requiredPermission"], "providers:manage");
        }
        let mut mixed = create.clone();
        mixed["patch"] = preference["patch"].clone();
        let denied = call(mixed, vec![ProvidersManage]).await;
        assert_eq!(denied["cause"][0]["error"]["requiredPermission"], "settings:write");
        for invalid in [
            replace["patch"].clone(),
            json!({"patch":{"providers":{}}}),
            json!({"patch":{}, "providerInstanceMutation":null}),
            json!({"patch":{"providerInstances":{"fixture":{"driver":"acpRegistry","commandArgs":[]}}}}),
        ] {
            let result = call(invalid, vec![SettingsWrite, ProvidersManage]).await;
            assert_eq!(result["cause"][0]["error"]["_tag"], "ServerSettingsError");
        }
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert!(state.providers.get("fixture").is_none());
        let created = call(create.clone(), vec![ProvidersManage]).await;
        assert_eq!(created["value"]["providerInstances"]["fixture"], instance);
        assert!(state.providers.get("fixture").is_some());
        let mut duplicate = create;
        duplicate["patch"] = json!({"providerInstances":{}});
        let duplicate = call(duplicate, vec![ProvidersManage]).await;
        assert_eq!(duplicate["cause"][0]["error"]["_tag"], "ServerSettingsError");
        let upsert = json!({
            "patch": {"keepAwakeWhileAgentsWork": true},
            "providerInstanceMutation": {
                "operation":"upsert", "instanceId":"fixture", "instance":{"driver":"acpRegistry","enabled":false}
            }
        });
        let changed = call(upsert, vec![SettingsWrite, ProvidersManage]).await;
        assert_eq!(changed["value"]["keepAwakeWhileAgentsWork"], true);
        assert!(state.providers.get("fixture").is_none());
        let restored = call(replace, vec![ProvidersManage]).await;
        assert_eq!(restored["value"]["providerInstances"]["fixture"], instance);
        assert!(state.providers.get("fixture").is_some());
        let remove = json!({
            "patch": {}, "providerInstanceMutation": {"operation":"remove", "instanceId":"fixture"}
        });
        let removed = call(remove, vec![ProvidersManage]).await;
        assert_eq!(removed["value"]["providerInstances"], json!({}));
        assert!(state.providers.get("fixture").is_none());
    }

    #[tokio::test]
    async fn paperclip_status_reports_the_loaded_admission_key() {
        use crate::policy::paperclip::{ed25519_spki_pem, spki_fingerprint_hex};

        let key = ed25519_dalek::SigningKey::from_bytes(&[7; 32]).verifying_key();
        let file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(file.path(), ed25519_spki_pem(&key)).unwrap();
        let env = BTreeMap::from([(
            "CANICODE_PAPERCLIP_ADMISSION_PUBLIC_KEY_FILE".to_owned(),
            file.path().to_str().unwrap().to_owned(),
        )]);
        let (_dir, state, session) = test_state_with_env(false, env);
        drop(file);
        let frame = dispatch_unary_rpc(
            RpcRequestId::String("1".into()),
            WS_METHOD_ORCHESTRATION_GET_PAPERCLIP_ADMISSION_STATUS,
            json!({}),
            &session,
            &state,
        )
        .await;
        assert_eq!(
            json!(frame)["exit"]["value"],
            json!({"admissionRequired": true, "publicKeyFingerprint": spki_fingerprint_hex(&key)})
        );
    }

    #[tokio::test]
    async fn execution_runs_strictly_gated_in_config_and_rpc() {
        let (_dir, state_off, session) = build_test_state(false);
        let cfg_off = build_server_config_value(&state_off);
        assert_eq!(cfg_off["executionPlansV1"], json!(true));
        assert!(
            cfg_off.get("executionRunsV1").is_none(),
            "executionRunsV1 MUST NOT be advertised when disabled"
        );

        for method in EXECUTION_RUNS_WS_METHODS {
            if method == WS_METHOD_EXECUTION_RUNS_EVENTS {
                continue;
            }
            let frame = dispatch_unary_rpc(
                RpcRequestId::String("1".into()),
                method,
                json!({}),
                &session,
                &state_off,
            )
            .await;
            let val = serde_json::to_value(frame).unwrap();
            assert_eq!(
                val["exit"]["cause"][0]["error"]["_tag"],
                json!("ExecutionRunsDisabledError"),
                "{method} must fail closed when CANICODE_EXECUTION_RUNS != 1"
            );
        }

        let (_dir2, state_on, _session2) = build_test_state(true);
        let cfg_on = build_server_config_value(&state_on);
        assert_eq!(cfg_on["executionPlansV1"], json!(true));
        assert_eq!(cfg_on["executionRunsV1"], json!(true));
    }

    #[tokio::test]
    async fn expired_session_cannot_access_execution_plans() {
        let (_dir, state, mut session) = build_test_state(true);
        session.expires_at = Utc::now();
        for method in EXECUTION_PLANS_WS_METHODS {
            let result = dispatch_unary_rpc(
                RpcRequestId::String("expired".into()),
                method,
                json!({}),
                &session,
                &state,
            )
            .await;
            assert_eq!(
                json!(result)["exit"]["cause"][0]["error"]["_tag"],
                "EnvironmentAuthorizationError",
                "{method}"
            );
        }
    }

    #[tokio::test]
    async fn p5_tracing_middleware_emits_metrics_only_zero_markdown_paths_or_handoffs() {
        let (_dir, state, session) = build_test_state(true);
        let (project_id, _) = ensure_scratch_project(&state.storage, &state.base_dir)
            .await
            .unwrap();

        let secret_markdown = "SENTINEL_PLAN_MARKDOWN_SECRET_BODY_99182";
        let secret_node_path = "src/secret/sentinel_node_path_77312.rs";
        let secret_handoff = "SENTINEL_HANDOFF_TEXT_CONFIDENTIAL_55129";

        let capture = TracingCapture::default();
        let subscriber = Registry::default().with(capture.clone());
        let _guard = tracing::subscriber::set_default(subscriber);

        let check_payload = json!({
            "projectId": project_id,
            "source": format!("# {secret_markdown}\n- owned: {secret_node_path}\n- handoff: {secret_handoff}\n"),
            "sourceThreadId": "thread-0"
        });
        let _ = dispatch_unary_rpc(
            RpcRequestId::String("p1".into()),
            WS_METHOD_EXECUTION_PLANS_CHECK,
            check_payload,
            &session,
            &state,
        )
        .await;

        let bad_run_payload = json!({
            "projectId": project_id,
            "requestId": format!("req-{secret_handoff}"),
            "preparedPlanId": format!("plan-{secret_node_path}"),
            "baseBranchRef": "main",
            "maxConcurrency": 1,
            "expectedRolesRevision": 0,
            "expectedPolicySnapshot": null
        });
        let _ = dispatch_unary_rpc(
            RpcRequestId::String("r1".into()),
            WS_METHOD_EXECUTION_RUNS_START,
            bad_run_payload,
            &session,
            &state,
        )
        .await;

        let captured = capture.recorded.lock().unwrap().join(" | ");
        assert!(
            captured.contains("canicode.ws.p5_rpc"),
            "expected P5 metrics span in trace capture: {captured}"
        );
        assert!(
            captured.contains("rpc.method=executionPlans.check"),
            "expected executionPlans.check metric"
        );
        assert!(
            captured.contains("rpc.method=executionRuns.start"),
            "expected executionRuns.start metric"
        );
        assert!(
            !captured.contains(secret_markdown),
            "plan Markdown leaked into tracing span: {captured}"
        );
        assert!(
            !captured.contains(secret_node_path),
            "node path leaked into tracing span: {captured}"
        );
        assert!(
            !captured.contains(secret_handoff),
            "handoff text leaked into tracing span: {captured}"
        );
    }

    #[tokio::test]
    async fn tools_list_and_execution_plans_dispatch_end_to_end() {
        let (_dir, state, session) = build_test_state(false);
        let scratch = dispatch_unary_rpc(
            RpcRequestId::String("s1".into()),
            WS_METHOD_PROJECTS_ENSURE_SCRATCH,
            json!({}),
            &session,
            &state,
        )
        .await;
        let scratch_val = serde_json::to_value(scratch).unwrap();
        let project_id = scratch_val["exit"]["value"]["projectId"]
            .as_str()
            .expect("scratch projectId")
            .to_owned();

        let tools = dispatch_unary_rpc(
            RpcRequestId::String("t1".into()),
            WS_METHOD_TOOLS_LIST,
            json!({ "projectId": project_id, "scope": "predicted" }),
            &session,
            &state,
        )
        .await;
        let tools_val = serde_json::to_value(tools).unwrap();
        assert_eq!(tools_val["exit"]["_tag"], json!("Success"));
        assert_eq!(tools_val["exit"]["value"]["executionRunsV1"], json!(false));

        let comm = dispatch_unary_rpc(
            RpcRequestId::String("c1".into()),
            WS_METHOD_EXECUTION_PLANS_COMMISSIONING,
            json!({ "projectId": project_id }),
            &session,
            &state,
        )
        .await;
        let comm_val = serde_json::to_value(comm).unwrap();
        assert_eq!(comm_val["exit"]["_tag"], json!("Success"));
        let parsed: canicode_protocol::execution_plans::ExecutionPlansCommissioningResult =
            serde_json::from_value(comm_val["exit"]["value"].clone()).unwrap();
        assert!(!parsed.commissioned);
    }

    #[tokio::test]
    async fn message_dispatch_updates_model_selection_idempotently_and_reloads_acp_env() {
        let (_dir, state, session) = build_test_state(false);
        let scratch = dispatch_unary_rpc(
            RpcRequestId::String("p1".into()),
            WS_METHOD_PROJECTS_ENSURE_SCRATCH,
            json!({}),
            &session,
            &state,
        )
        .await;
        let scratch_val = serde_json::to_value(scratch).unwrap();
        let project_id = scratch_val["exit"]["value"]["projectId"]
            .as_str()
            .unwrap()
            .to_owned();

        // Reloading settings registers custom ACP registry instances with env.
        let settings_path = state.state_dir.join("settings.json");
        std::fs::write(
            &settings_path,
            json!({
                "providerInstances": {
                    "customAcp": {
                        "driver": "acpRegistry",
                        "config": {
                            "commandPath": "/bin/true",
                            "commandArgs": ["--demo"],
                            "env": { "CUSTOM_VAR": "abc" },
                            "models": ["m1"]
                        }
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        state.providers.reload_from_settings(&state.state_dir);
        assert!(state.providers.resolve_by_instance_id("customAcp").is_some());

        // Create a thread initially bound to devReplay/multi-turn.
        let create_resp = dispatch_unary_rpc(
            RpcRequestId::String("t1".into()),
            WS_METHOD_ORCHESTRATION_DISPATCH_COMMAND,
            json!({
                "type": "thread.create",
                "commandId": "cmd-create-1",
                "threadId": "thread-ms-1",
                "projectId": project_id,
                "title": "Model switch test",
                "modelSelection": { "instanceId": "devReplay", "model": "multi-turn" },
                "runtimeMode": "full-access",
                "interactionMode": "default"
            }),
            &session,
            &state,
        )
        .await;
        assert_eq!(
            serde_json::to_value(create_resp).unwrap()["exit"]["_tag"],
            json!("Success")
        );

        // Invalid empty message MUST fail before mutating modelSelection.
        let bad_resp = dispatch_unary_rpc(
            RpcRequestId::String("d0".into()),
            WS_METHOD_ORCHESTRATION_DISPATCH_COMMAND,
            json!({
                "type": "message.dispatch",
                "commandId": "cmd-bad-empty",
                "threadId": "thread-ms-1",
                "messageId": "msg-bad",
                "text": "   ",
                "attachments": [],
                "modelSelection": { "instanceId": "customAcp", "model": "m1" }
            }),
            &session,
            &state,
        )
        .await;
        assert_eq!(
            serde_json::to_value(bad_resp).unwrap()["exit"]["_tag"],
            json!("Failure")
        );
        let proj_before = state
            .orchestration
            .store
            .load_thread_projection(&ThreadId::new("thread-ms-1").unwrap())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(proj_before.thread.model_selection.instance_id.as_str(), "devReplay");

        // Valid dispatch updates modelSelection via derived commandId and is idempotent on replay.
        let dispatch_payload = json!({
            "type": "message.dispatch",
            "commandId": "cmd-dispatch-1",
            "threadId": "thread-ms-1",
            "messageId": "msg-1",
            "text": "Hello with switched model",
            "attachments": [],
            "modelSelection": { "instanceId": "customAcp", "model": "m1" },
            "dispatchMode": { "type": "start_immediately" }
        });
        let first = serde_json::to_value(
            dispatch_unary_rpc(
                RpcRequestId::String("d1".into()),
                WS_METHOD_ORCHESTRATION_DISPATCH_COMMAND,
                dispatch_payload.clone(),
                &session,
                &state,
            )
            .await,
        )
        .unwrap();
        assert_eq!(first["exit"]["_tag"], json!("Success"));
        let seq1 = first["exit"]["value"]["sequence"].as_u64().unwrap();

        let second = serde_json::to_value(
            dispatch_unary_rpc(
                RpcRequestId::String("d2".into()),
                WS_METHOD_ORCHESTRATION_DISPATCH_COMMAND,
                dispatch_payload,
                &session,
                &state,
            )
            .await,
        )
        .unwrap();
        assert_eq!(second["exit"]["_tag"], json!("Success"));
        assert_eq!(second["exit"]["value"]["sequence"].as_u64().unwrap(), seq1);

        let proj_after = state
            .orchestration
            .store
            .load_thread_projection(&ThreadId::new("thread-ms-1").unwrap())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(proj_after.thread.model_selection.instance_id.as_str(), "customAcp");
        assert_eq!(proj_after.thread.model_selection.model.as_str(), "m1");
        assert_eq!(proj_after.runs.len(), 1);
        assert_eq!(proj_after.runs[0]["modelSelection"]["instanceId"], json!("customAcp"));
        assert_eq!(proj_after.runs[0]["modelSelection"]["model"], json!("m1"));
    }

    #[tokio::test]
    async fn root_launch_commits_first_message_once_and_rechecks_policy_before_turn_start() {
        let (_dir, mut state, session) = build_test_state(false);
        let scratch = serde_json::to_value(dispatch_unary_rpc(
            RpcRequestId::Number(1), WS_METHOD_PROJECTS_ENSURE_SCRATCH, json!({}), &session, &state,
        ).await).unwrap();
        let mut input = json!({
            "commandId":"launch-one", "projectId":scratch["exit"]["value"]["projectId"],
            "title":"First", "workspaceStrategy":{"type":"root"}, "generateTitle":true,
            "modelSelection":{"instanceId":"codex","model":"test"}, "runtimeMode":"full-access",
            "interactionMode":"default", "creationSource":"web",
            "initialMessage":{"messageId":"m1","text":"First message","attachments":[]}
        });
        let launch = async |state: &UnifiedServerState, input: Value| {
            serde_json::to_value(dispatch_unary_rpc(
                RpcRequestId::Number(2), WS_METHOD_ORCHESTRATION_LAUNCH_THREAD, input, &session, state,
            ).await).unwrap()["exit"].take()
        };
        let first = launch(&state, input.clone()).await;
        assert_eq!(first["_tag"], "Success", "{first}");
        let result = &first["value"];
        assert_eq!(result["threadId"], result["projection"]["thread"]["id"]);
        assert_eq!(result["projection"]["messages"][0]["text"], "First message");
        assert_eq!(result["projection"]["runs"].as_array().unwrap().len(), 1);
        assert_eq!(launch(&state, input.clone()).await["value"], *result);
        let tid = ThreadId::new(result["threadId"].as_str().unwrap()).unwrap();
        let effects = state.orchestration.outbox.list_by_command_id(&CommandId::new("launch-one").unwrap()).await.unwrap();
        let starts: Vec<_> = effects.iter().filter(|e| matches!(e.request, OrchestrationEffectRequest::ProviderTurnStart { .. })).collect();
        assert_eq!(starts.len(), 1);

        state.managed_policy = Some(Arc::new(serde_json::from_value(json!({
            "schemaVersion":1, "organization":"Example",
            "limits":{"maxRuntimeMode":"approval-required","providers":{"allowedDrivers":["codex"]}}
        })).unwrap()));
        input["commandId"] = json!("next-launch");
        input["threadId"] = json!("next-thread");
        input.as_object_mut().unwrap().remove("initialMessage");
        assert_eq!(launch(&state, input.clone()).await["_tag"], "Failure");
        input["type"] = json!("thread.create");
        assert!(dispatch_wire_orchestration_command(&state, &session, input.clone(), false).await.is_err());
        input.as_object_mut().unwrap().remove("runtimeMode");
        input["modelSelection"]["instanceId"] = json!("claudeAgent");
        assert_eq!(launch(&state, input.clone()).await["_tag"], "Failure");
        input["modelSelection"]["instanceId"] = json!("codex");
        let capped = launch(&state, input.clone()).await;
        assert_eq!(capped["value"]["projection"]["thread"]["runtimeMode"], "approval-required", "{capped}");
        input["commandId"] = json!("duplicate-thread");
        input["title"] = json!("Replacement");
        assert_eq!(launch(&state, input).await["_tag"], "Failure");
        let blocked = json!({
            "commandId":"dispatch-two", "threadId":tid, "type":"message.dispatch", "text":"Next",
            "modelSelection":{"instanceId":"codex","model":"different"}
        });
        assert!(dispatch_wire_orchestration_command(&state, &session, blocked, false).await.is_err());
        let projection = state.orchestration.store.load_thread_projection(&tid).await.unwrap().unwrap();
        assert_eq!(projection.thread.model_selection.model.as_str(), "test");
        assert_eq!(projection.messages.len(), 1);
        let worker = UnifiedEffectExecutor { state, mcp_origin: String::new() };
        let outcome = worker.execute(starts[0], CancellationToken::new()).await;
        assert!(matches!(outcome, EffectExecutionOutcome::Failed { error } if error.contains("ceiling")));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_attach_opens_streams_then_closes_and_observe_does_not_open() {
        use canicode_protocol::rpc::TerminalAttachStreamEvent;
        let (_dir, state, session) = build_test_state(false);
        let input = json!({"threadId":"t","terminalId":"one","cwd":state.base_dir,"resume":true});
        let subscribe = |method: &str| {
            let (out, rx) = mpsc::channel(4);
            let (ack, ack_rx) = mpsc::channel(1);
            let (cancel, cancel_rx) = mpsc::channel(1);
            let stream = tokio::spawn(run_stream_rpc(
                RpcRequestId::Number(1), method.into(), input.clone(), session.clone(), state.clone(),
                out, ack_rx, cancel_rx,
            ));
            (rx, ack, cancel, stream)
        };
        let (mut out, _ack, _cancel, observer) = subscribe(WS_METHOD_TERMINAL_OBSERVE);
        let error: Value = serde_json::from_str(&out.recv().await.unwrap()).unwrap();
        assert_eq!(error["exit"]["_tag"], "Failure");
        observer.await.unwrap();
        let (mut out, ack, _cancel, task) = subscribe(WS_METHOD_TERMINAL_ATTACH);
        let snapshot = next_shell_chunk(&mut out).await;
        serde_json::from_value::<TerminalAttachStreamEvent>(snapshot[0].clone()).unwrap();
        assert_eq!(snapshot[0]["snapshot"]["status"], "running");
        assert_eq!(snapshot[0]["snapshot"]["cwd"], json!(state.base_dir.canonicalize().unwrap()));
        let (mut other, _ack, cancel, observer) = subscribe(WS_METHOD_TERMINAL_OBSERVE);
        assert_eq!(next_shell_chunk(&mut other).await[0]["snapshot"]["terminalId"], "one");
        cancel.send(()).await.unwrap();
        observer.await.unwrap();
        assert_eq!(state.terminal.metadata("t", "one").await.unwrap().viewer_count, 1);
        state.terminal.write("t", "one", b"printf 'canicode-%s\\n' streamed\r").await.unwrap();
        let mut output = String::new();
        tokio::time::timeout(Duration::from_secs(5), async {
            while !output.contains("canicode-streamed") {
                ack.send(()).await.unwrap();
                for event in next_shell_chunk(&mut out).await.as_array().unwrap() {
                    if let TerminalAttachStreamEvent::Output { data, .. } = serde_json::from_value(event.clone()).unwrap() {
                        output.push_str(&data);
                    }
                }
            }
        }).await.unwrap();
        state.terminal.close("t", "one").await.unwrap();
        ack.send(()).await.unwrap();
        assert_eq!(next_shell_chunk(&mut out).await[0]["type"], "closed");
        task.await.unwrap();
        state.terminal.shutdown().await;
    }

    #[tokio::test]
    async fn snapshot_schema_version_replay_payloads_and_commissioning_match_bridge() {
        let (_dir, state, session) = build_test_state(false);

        let snap = build_shell_snapshot(&state.storage).await.unwrap();
        assert_eq!(snap.schema_version.get(), 2);

        let conn_fiber = next_connection_fiber_id();
        let interrupt_frame = serde_json::to_value(make_exit_interrupt(
            RpcRequestId::String("1".into()),
            conn_fiber,
        ))
        .unwrap();
        assert_eq!(interrupt_frame["exit"]["cause"][0]["fiberId"], json!(conn_fiber));
        assert!(conn_fiber > 0);
        let scratch = serde_json::to_value(
            dispatch_unary_rpc(
                RpcRequestId::String("s1".into()),
                WS_METHOD_PROJECTS_ENSURE_SCRATCH,
                json!({}),
                &session,
                &state,
            )
            .await,
        )
        .unwrap();
        let project_id = scratch["exit"]["value"]["projectId"].as_str().unwrap().to_owned();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(state.base_dir.join("scratch"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
        }

        let create = serde_json::to_value(
            dispatch_unary_rpc(
                RpcRequestId::String("c1".into()),
                WS_METHOD_ORCHESTRATION_DISPATCH_COMMAND,
                json!({
                    "type": "thread.create",
                    "createdBy": "user",
                    "creationSource": "web",
                    "commandId": "parity-create",
                    "threadId": "parity-thread",
                    "projectId": project_id,
                    "title": "Parity",
                    "modelSelection": { "instanceId": "codex", "model": "test" },
                    "runtimeMode": "full-access",
                    "interactionMode": "default",
                    "branch": null,
                    "worktreePath": null
                }),
                &session,
                &state,
            )
            .await,
        )
        .unwrap();
        assert_eq!(create["exit"]["value"]["sequence"], json!(3));

        for op in ["pin", "unpin"] {
            let (snapshot, response) = tokio::join!(
                state.orchestration.store.thread_snapshot(ThreadId::new("parity-thread").unwrap()),
                dispatch_unary_rpc(
                    RpcRequestId::String(op.into()),
                    WS_METHOD_ORCHESTRATION_DISPATCH_COMMAND,
                    json!({
                        "type": format!("thread.{op}"),
                        "commandId": format!("parity-{op}"),
                        "threadId": "parity-thread"
                    }),
                    &session,
                    &state,
                )
            );
            let (projection, sequence) = snapshot.unwrap().unwrap();
            let pinned = matches!(projection.thread.pinned_at, OptionalNullable::Value(_));
            assert_eq!(pinned, sequence == 4, "only revision 4 is pinned");
            let res = serde_json::to_value(response).unwrap();
            assert_eq!(res["exit"]["_tag"], json!("Success"));
            let snapshot = build_shell_snapshot(&state.storage).await.unwrap();
            let shell = serde_json::to_value(&snapshot.threads[0]).unwrap();
            assert_eq!(shell["pullRequests"], json!([]));
            assert_eq!(shell["latestRunStopRequested"], false);
            assert_eq!(shell["pendingGuestMessageCount"], 0);
            assert_eq!(shell["pinnedAt"].is_string(), op == "pin");
            for key in ["pinOrderKey", "snoozedAt", "snoozedUntil", "unsettledAt", "group",
                        "activityRunStatus", "latestRunRequestedAt", "lastError", "goal", "opens"] {
                assert_eq!(shell.get(key), Some(&Value::Null), "{key} must be present");
            }
            assert!(!shell.as_object().unwrap().contains_key("threadKind"));
            if op == "pin" {
                let replay = first_shell_chunk(&state, &session, json!({
                    "afterSequence": 3, "requestCompletionMarker": true
                })).await;
                let root = state.base_dir.join("scratch");
                assert_eq!(replay[0]["resolvedRepositoryIdentityRoots"], json!([root]));
                assert_eq!(replay[0]["snapshot"]["snapshotSequence"], 4);
                assert_eq!(replay[0]["snapshot"]["threads"], json!([]));
                assert_eq!(replay[0]["snapshot"]["projects"][0]["id"], project_id);
                assert_eq!(replay[1]["kind"], "thread.updated");
                assert_eq!(replay[1]["sequence"], 4);
                assert!(replay[1]["thread"]["pinnedAt"].is_string());
                assert_eq!(replay[2], json!({"kind": "synchronized"}));
                assert_eq!(first_shell_chunk(&state, &session, json!({
                    "afterSequence": 4, "requestCompletionMarker": true
                })).await, json!([replay[0], {"kind": "synchronized"}]));
                let full = first_shell_chunk(&state, &session, json!({})).await;
                assert_eq!(full[0]["snapshot"]["threads"][0]["id"], "parity-thread");
                assert_eq!(full[1], replay[0]);
            }
        }

        // If a thread wakeup is consumed before the project wakeup, both aggregates
        // must still be delivered once, in committed order.
        let (cursor, updates) = shell_changes(&state.storage, 0).await.unwrap();
        assert_eq!(cursor, 5);
        assert_eq!(updates.len(), 2);
        assert_eq!(updates[0]["kind"], "project.updated");
        assert_eq!(updates[0]["sequence"], 2);
        assert_eq!(updates[1]["kind"], "thread.updated");
        assert_eq!(updates[1]["sequence"], 5);
        assert_eq!(updates[1]["thread"].get("pinnedAt"), Some(&Value::Null));
        assert!(
            shell_changes(&state.storage, cursor)
                .await
                .unwrap()
                .1
                .is_empty()
        );

        let events = state
            .orchestration
            .store
            .read_events(Some(ThreadId::new("parity-thread").unwrap()), 3, None, 10)
            .await
            .unwrap();
        assert_eq!(events.len(), 2);
        assert!(events[0].event.id.as_str().starts_with("event:thread:parity-thread:command:parity-pin:"));
        assert_eq!(events[0].event.payload["pullRequests"], json!([]));
        assert_eq!(events[0].event.payload["snoozedAt"], Value::Null);
        assert_eq!(events[0].event.payload["snoozedUntil"], Value::Null);
        assert_eq!(events[1].event.payload["pinOrderKey"], Value::Null);

        dispatch_wire_orchestration_command(
            &state,
            &session,
            json!({
                "type": "thread.archive", "threadId": "parity-thread", "commandId": "archive"
            }),
            false,
        )
        .await
        .unwrap();
        let (_, removed) = shell_changes(&state.storage, 5).await.unwrap();
        assert_eq!(
            removed,
            vec![json!({
                "kind": "thread.removed", "location": "active", "threadId": "parity-thread", "sequence": 6
            })]
        );
        let archived = build_shell_snapshot(&state.storage).await.unwrap();
        assert!(archived.threads.is_empty() && archived.archived_threads.is_empty());
        dispatch_wire_orchestration_command(
            &state,
            &session,
            json!({
                "type": "thread.unarchive", "threadId": "parity-thread", "commandId": "unarchive"
            }),
            false,
        )
        .await
        .unwrap();
        let (_, restored) = shell_changes(&state.storage, 6).await.unwrap();
        assert_eq!(restored[0]["kind"], "thread.updated");
        assert_eq!(restored[0]["location"], "active");

        let ctx = serde_json::to_value(
            dispatch_unary_rpc(
                RpcRequestId::String("ctx".into()),
                WS_METHOD_EXECUTION_PLANS_CONTEXT,
                json!({ "projectId": project_id }),
                &session,
                &state,
            )
            .await,
        )
        .unwrap();
        assert_eq!(ctx["exit"]["value"]["routing"]["catalog"], json!([]));

        let comm = serde_json::to_value(
            dispatch_unary_rpc(
                RpcRequestId::String("comm".into()),
                WS_METHOD_EXECUTION_PLANS_COMMISSIONING,
                json!({ "projectId": project_id }),
                &session,
                &state,
            )
            .await,
        )
        .unwrap();
        assert_eq!(
            comm["exit"]["value"]["readOnlyProfile"]["reason"],
            json!("OMP is unavailable for this project.")
        );
        assert_eq!(
            comm["exit"]["value"]["scopedProfile"]["reason"],
            json!("OMP is unavailable for this project.")
        );
    }

    async fn first_shell_chunk(
        state: &UnifiedServerState,
        session: &AuthenticatedSession,
        input: Value,
    ) -> Value {
        let (out_tx, mut out_rx) = mpsc::channel(4);
        let (cancel, cancel_rx) = mpsc::channel(1);
        let (_ack, ack_rx) = mpsc::channel(1);
        let stream = tokio::spawn(run_stream_rpc(
            RpcRequestId::String("resume".into()),
            WS_METHOD_ORCHESTRATION_SUBSCRIBE_SHELL.to_owned(),
            input,
            session.clone(),
            state.clone(),
            out_tx,
            ack_rx,
            cancel_rx,
        ));
        let values = next_shell_chunk(&mut out_rx).await;
        let _ = cancel.send(()).await;
        tokio::time::timeout(Duration::from_secs(2), stream)
            .await
            .unwrap()
            .unwrap();
        values
    }

    async fn next_shell_chunk(out: &mut mpsc::Receiver<String>) -> Value {
        let frame = tokio::time::timeout(Duration::from_secs(2), out.recv())
            .await
            .unwrap()
            .unwrap();
        let mut frame: Value = serde_json::from_str(&frame).unwrap();
        assert_eq!(frame["_tag"], "Chunk", "{frame}");
        frame["values"].take()
    }

    #[tokio::test]
    async fn thread_resume_drains_more_than_ten_thousand_events_before_synchronized() {
        let (_dir, state, session) = build_test_state(false);
        state.storage.write(|conn| {
            conn.execute_batch(
                "WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<10002)
                 INSERT INTO orchestration_events
                 (sequence,event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,
                  actor_kind,payload_json,metadata_json,application_event_version)
                 SELECT n*2,'e-'||n,'thread','resume',n,'thread.visited','2026-01-01T00:00:00Z',
                        'client','{}','{}',2 FROM seq",
            )?;
            Ok::<_, StoreError>(())
        }).await.unwrap();
        let (tx, mut rx) = mpsc::channel(2);
        let (_ack, ack_rx) = mpsc::channel(1);
        let (cancel, cancel_rx) = mpsc::channel(1);
        let stream = tokio::spawn(run_stream_rpc(
            RpcRequestId::String("resume".into()),
            WS_METHOD_ORCHESTRATION_SUBSCRIBE_THREAD.into(),
            json!({"threadId":"resume","afterSequence":2,"requestCompletionMarker":true}),
            session,
            state,
            tx,
            ack_rx,
            cancel_rx,
        ));
        let mut next = 4;
        'replay: loop {
            let values = next_shell_chunk(&mut rx).await;
            for item in values.as_array().unwrap() {
                if item["kind"] == "synchronized" {
                    assert_eq!(next, 20_006);
                    break 'replay;
                }
                assert_eq!(item["sequence"], next);
                next += 2;
            }
        }
        cancel.send(()).await.unwrap();
        stream.await.unwrap();
    }

    #[tokio::test]
    async fn shell_cursors_filter_versions_and_obey_pruning_and_replay_budgets() {
        let (_dir, state, session) = build_test_state(false);
        state.storage.write(|conn| {
            let tx = conn.transaction()?;
            let conn = &tx;
            let insert = |seq: i64, kind: &str, version: i64, bytes: i64| {
                conn.execute(
                    "INSERT INTO orchestration_events
                     (sequence,event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,
                      actor_kind,payload_json,metadata_json,application_event_version)
                     VALUES (?1,'event-'||?1,?2,'gone',?1,?2||'.deleted','2026-01-01T00:00:00Z',
                             'client',json_object('body',printf('%*s',?4,'')),'{}',?3)",
                    params![seq, kind, version, bytes],
                )
            };
            insert(5, "project", 2, 0)?;
            insert(6, "thread", 1, 0)?;
            insert(7, "thread", 3, 0)?;
            assert_eq!(shell_watermark(conn)?, (5, 0));
            assert_eq!(replay_shell(conn, 5)?, Some((5, vec![])));
            let (cursor, updates) = replay_shell(conn, 4)?.unwrap();
            assert_eq!(cursor, 5);
            assert_eq!(updates, vec![json!({"kind":"project.removed","sequence":5,"projectId":"gone"})]);
            insert(8, "project", 1, 0)?;
            assert_eq!(shell_watermark(conn)?, (8, 0));
            insert(1008, "project", 2, 0)?;
            assert!(replay_shell(conn, 7)?.is_none());
            assert!(replay_shell(conn, 8)?.is_some());
            insert(1009, "project", 2, 8 * 1024 * 1024)?;
            assert!(replay_shell(conn, 1008)?.is_none());
            conn.execute(
                "INSERT INTO orchestration_v2_projection_metadata VALUES (?1, 2, 1010, '2026-01-01T00:00:00Z')",
                [EVENT_LOG_PRUNED_THROUGH],
            )?;
            assert!(replay_shell(conn, 1009)?.is_none());
            assert_eq!(replay_shell(conn, 1010)?, Some((1010, vec![])));
            tx.commit()?;
            Ok::<_, StoreError>(())
        }).await.unwrap();
        let fallback = first_shell_chunk(&state, &session, json!({"afterSequence":1009})).await;
        assert_eq!(fallback[0]["snapshot"]["snapshotSequence"], 1010);
        let required = first_shell_chunk(
            &state,
            &session,
            json!({
                "afterSequence": 1011, "httpSnapshotFallback": true, "requestCompletionMarker": true
            }),
        )
        .await;
        assert_eq!(required, json!([{"kind":"snapshot-required"}]));
    }

    #[tokio::test]
    async fn shell_identity_refresh_does_not_clear_a_git_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        gix::init(&repo).unwrap();
        let mut identities = ShellIdentities::default();
        let root = dir.path().to_str().unwrap();
        let git = repo.to_str().unwrap();
        let plain = json!({"workspaceRoot": root, "repositoryIdentity": null});
        let checkout = json!({"workspaceRoot": git, "repositoryIdentity": null});
        let projects = [(git, &checkout), (root, &plain)];
        let frame = identities
            .refresh(3, projects.into_iter())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(frame["resolvedRepositoryIdentityRoots"], json!([root]));
        assert_eq!(frame["snapshot"]["projects"], json!([plain]));
        let repeated = identities.refresh(4, projects.into_iter()).await.unwrap();
        assert!(repeated.is_none());
    }

    #[tokio::test]
    async fn rpc_and_http_project_mutations_reach_live_and_resumed_shells() {
        use tower::ServiceExt;
        let (dir, state, session) = build_test_state(false);
        let (out_tx, mut out_rx) = mpsc::channel(8);
        let (cancel, cancel_rx) = mpsc::channel(1);
        let (_ack, ack_rx) = mpsc::channel(1);
        let stream = tokio::spawn(run_stream_rpc(
            RpcRequestId::String("projects".into()),
            WS_METHOD_ORCHESTRATION_SUBSCRIBE_SHELL.to_owned(),
            json!({}),
            session.clone(),
            state.clone(),
            out_tx,
            ack_rx,
            cancel_rx,
        ));
        assert_eq!(
            next_shell_chunk(&mut out_rx).await[0]["snapshot"]["snapshotSequence"],
            0
        );
        let create = json!({
            "type":"project.create", "projectId":"p", "workspaceRoot":dir.path(),
            "commandId":"create-p", "title":"Original"
        });
        for _ in 0..2 {
            let result = dispatch_unary_rpc(
                RpcRequestId::String("create".into()),
                WS_METHOD_PROJECTS_MUTATE,
                create.clone(),
                &session,
                &state,
            )
            .await;
            assert_eq!(
                serde_json::to_value(result).unwrap()["exit"]["value"]["id"],
                "p"
            );
        }
        let created = next_shell_chunk(&mut out_rx).await;
        assert_eq!(
            created[0]["resolvedRepositoryIdentityRoots"],
            json!([dir.path()])
        );
        assert_eq!(created[0]["snapshot"]["projects"][0], created[1]["project"]);
        assert_eq!(created[1]["kind"], "project.updated");
        assert_eq!(created[1]["project"]["title"], "Original");
        assert_eq!(created[1]["sequence"], 1);
        let pair = state.auth.issue_startup_pairing_credential().await.unwrap();
        let issued = state
            .auth
            .exchange_bootstrap_for_access_token(
                &pair.credential,
                None,
                crate::auth::ClientPresentation::default(),
                None,
            )
            .await
            .unwrap();
        let app = build_unified_router(state.clone());
        for (method, body, seq) in [
            ("PATCH", json!({"projectId":"p","title":"Renamed"}), 2),
            ("DELETE", json!({"projectId":"p"}), 3),
        ] {
            let response = app
                .clone()
                .oneshot(
                    axum::http::Request::builder()
                        .method(method)
                        .uri("/api/projects")
                        .header("authorization", format!("Bearer {}", issued.access_token))
                        .header("content-type", "application/json")
                        .body(axum::body::Body::from(body.to_string()))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let live = next_shell_chunk(&mut out_rx).await;
            assert_eq!(live[0]["sequence"], seq);
            if method == "PATCH" {
                assert_eq!(live[0]["project"]["title"], "Renamed");
            } else {
                assert_eq!(live[0]["kind"], "project.removed");
                assert_eq!(live[0]["projectId"], "p");
            }
            let replay = first_shell_chunk(&state, &session, json!({"afterSequence":seq-1})).await;
            if method == "PATCH" {
                assert_eq!(
                    replay[0]["resolvedRepositoryIdentityRoots"],
                    json!([dir.path()])
                );
                assert_eq!(replay[0]["snapshot"]["projects"][0], live[0]["project"]);
                assert_eq!(replay[1], live[0]);
            } else {
                assert_eq!(replay, live);
            }
        }
        cancel.send(()).await.unwrap();
        stream.await.unwrap();
    }

    #[tokio::test]
    async fn shell_subscription_receives_project_updated_on_scratch_creation() {
        let (_dir, state, session) = build_test_state(false);
        let (out_tx, mut out_rx) = mpsc::channel::<String>(16);
        let (cancel_tx, cancel_rx) = mpsc::channel::<()>(1);
        let (_ack_tx, ack_rx) = mpsc::channel::<()>(1);

        let stream_task = tokio::spawn(run_stream_rpc(
            RpcRequestId::String("shell-1".into()),
            WS_METHOD_ORCHESTRATION_SUBSCRIBE_SHELL.to_owned(),
            json!({ "requestCompletionMarker": true }),
            session.clone(),
            state.clone(),
            out_tx,
            ack_rx,
            cancel_rx,
        ));

        let initial_raw = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let initial: Value = serde_json::from_str(&initial_raw).unwrap();
        assert_eq!(initial["values"][0]["kind"], json!("snapshot"));
        assert_eq!(initial["values"][1]["kind"], json!("synchronized"));

        let scratch = serde_json::to_value(
            dispatch_unary_rpc(
                RpcRequestId::String("scratch-1".into()),
                WS_METHOD_PROJECTS_ENSURE_SCRATCH,
                json!({}),
                &session,
                &state,
            )
            .await,
        )
        .unwrap();
        let project_id = scratch["exit"]["value"]["projectId"].as_str().unwrap();

        let update_raw = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let update: Value = serde_json::from_str(&update_raw).unwrap();
        let metadata = &update["values"][0];
        assert_eq!(metadata["kind"], "snapshot");
        assert_eq!(metadata["snapshot"]["snapshotSequence"], 2);
        assert_eq!(
            metadata["resolvedRepositoryIdentityRoots"],
            json!([state.base_dir.join("scratch")])
        );
        let change = &update["values"][1];
        assert_eq!(change["kind"], json!("project.updated"));
        assert_eq!(change["sequence"], json!(2));
        assert_eq!(change["project"]["id"], json!(project_id));
        assert_eq!(change["project"]["title"], json!("No project"));
        let project = &change["project"];
        assert_eq!(metadata["snapshot"]["projects"][0], *project);
        assert_eq!(
            project["projectIcon"],
            json!({
                "kind": "lucide", "name": "message-square-dashed", "color": "gray"
            })
        );
        assert_eq!(project["trackedFolders"], json!([]));
        assert_eq!(project["autoPull"], false);
        for key in [
            "repositoryIdentity",
            "defaultThreadEnvMode",
            "defaultModelSelection",
            "faviconPath",
            "archivedAt",
            "pinnedAt",
        ] {
            assert_eq!(project.get(key), Some(&Value::Null), "missing {key}");
        }
        let snapshot = build_shell_snapshot(&state.storage).await.unwrap();
        assert_eq!(snapshot.snapshot_sequence, 2);
        assert_eq!(
            serde_json::to_value(&snapshot.projects[0]).unwrap(),
            *project
        );

        let _ = cancel_tx.send(()).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), stream_task).await;
    }

    type TestSocket = tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >;

    async fn open_test_socket(state: &UnifiedServerState) -> (TestSocket, String, JoinHandle<()>) {
        let pair = state.auth.issue_startup_pairing_credential().await.unwrap();
        let issued = state
            .auth
            .create_browser_session(
                &pair.credential,
                crate::auth::ClientPresentation::default(),
                None,
            )
            .await
            .unwrap();
        let authed = state
            .auth
            .verify_session_token(&issued.token)
            .await
            .unwrap();
        let ticket = state
            .auth
            .issue_websocket_ticket(&authed, Some(AuthWebSocketTicketUse::Rpc))
            .unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = build_unified_router(state.clone());
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let url = format!(
            "ws://{addr}{ROUTE_WEBSOCKET}?orchestrationProtocol={PROTOCOL_VERSION_TEXT}&wsTicket={}",
            ticket.ticket
        );
        let (ws_stream, resp) = tokio_tungstenite::connect_async(&url).await.unwrap();
        assert_eq!(resp.status().as_u16(), 101);
        (ws_stream, issued.session_id, server_task)
    }

    #[tokio::test]
    async fn websocket_revocation_closes_idle_connections_and_expiry_blocks_both_rpc_paths() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message;

        let request = |tag: &str| Message::Text(json!({
            "_tag": "Request", "id": "1", "tag": tag, "payload": {}, "headers": []
        }).to_string().into());
        for next in [None, Some(WS_METHOD_SERVER_GET_SETTINGS), Some(WS_METHOD_ORCHESTRATION_SUBSCRIBE_SHELL)] {
            let (_dir, state, _) = build_test_state(false);
            let (mut socket, sid, server) = open_test_socket(&state).await;
            socket.send(request(WS_METHOD_SERVER_GET_SETTINGS)).await.unwrap();
            let reply = socket.next().await.unwrap().unwrap().into_text().unwrap();
            assert_eq!(serde_json::from_str::<Value>(&reply).unwrap()["exit"]["_tag"], "Success");
            if let Some(method) = next {
                state.storage.write(move |conn| {
                    conn.execute(
                        "UPDATE auth_sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE session_id = ?1",
                        [sid],
                    )?;
                    Ok::<_, crate::storage::StorageError>(())
                }).await.unwrap();
                socket.send(request(method)).await.unwrap();
            } else {
                assert!(state.auth.revoke_session_unchecked(&sid).await.unwrap());
            }
            let frame = tokio::time::timeout(Duration::from_secs(2), socket.next()).await.unwrap();
            assert!(matches!(frame, Some(Ok(Message::Close(_)))), "{next:?}: {frame:?}");
            server.abort();
            let _ = server.await;
        }
    }

    #[tokio::test]
    async fn shutdown_websockets_closes_active_upgraded_connections_cleanly() {
        use futures_util::{SinkExt, StreamExt};
        let (_dir, state, _session) = build_test_state(false);
        let (mut ws_stream, _, server_task) = open_test_socket(&state).await;

        assert_eq!(state.active_ws_connections(), 1);

        // Hold the writer so ensureScratch cannot return to the socket's receive loop.
        // Cancellation must still close the upgraded connection before the writer resumes.
        let storage = state.storage.clone();
        let (ready, blocked) = tokio::sync::oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let writer = tokio::spawn(async move {
            storage
                .write(move |_| {
                    ready.send(()).unwrap();
                    wait.recv_timeout(Duration::from_secs(5)).unwrap();
                    Ok::<_, crate::storage::StorageError>(())
                })
                .await
                .unwrap();
        });
        blocked.await.unwrap();
        let request = json!({
            "_tag": "Request", "id": "1", "tag": WS_METHOD_PROJECTS_ENSURE_SCRATCH,
            "payload": {}, "headers": [[PROTOCOL_HEADER, PROTOCOL_VERSION_TEXT]]
        });
        ws_stream
            .send(tokio_tungstenite::tungstenite::Message::Text(
                request.to_string().into(),
            ))
            .await
            .unwrap();
        let scratch = state.base_dir.join("scratch");
        tokio::time::timeout(Duration::from_secs(2), async {
            while !scratch.is_dir() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("scratch RPC must reach the writer");

        state.shutdown_websockets(Duration::from_secs(2)).await;
        assert_eq!(state.active_ws_connections(), 0);

        let next_frame = tokio::time::timeout(Duration::from_secs(2), ws_stream.next())
            .await
            .expect("client must observe close frame promptly");
        assert!(matches!(
            next_frame,
            Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_))) | None
        ));
        release.send(()).unwrap();
        writer.await.unwrap();
        // Flush the admitted write before dropping the last storage handle.
        state
            .storage
            .write(|_| Ok::<_, crate::storage::StorageError>(()))
            .await
            .unwrap();

        server_task.abort();
    }
}
