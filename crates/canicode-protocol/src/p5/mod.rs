//! Authoritative P5 Rust-only protocol extensions.
//!
//! These contracts live strictly in Rust and are never backported into frozen bridge
//! TypeScript schemas (`packages/contracts/src/orchestratorMcp.ts`, etc.).

pub mod capability;
pub mod evidence;
pub mod execution_runs;
pub mod preflight;

pub use crate::execution_plans::{
    CommissioningProfileReport, ExecutionPlansCommissioningInput,
    ExecutionPlansCommissioningResult, PolicyCommissioningReport,
};
pub use crate::rpc::WS_METHOD_EXECUTION_PLANS_COMMISSIONING;

pub use capability::{
    CAPABILITY_DECISION_VERSION_V1, CapabilityDecision, CapabilityDecisionScope,
    CapabilityEligibility, CapabilityExposure, CapabilityFreshness, CapabilityReadiness,
    PolicyCapabilityEvaluationRequest, PolicyEvaluationError,
};
pub use evidence::{
    BINDING_VERSION_V1, BoundTargetV1, CanicodeInvocationRecord, EVIDENCE_VERSION_V1,
    ExecutionBinding, ExecutionEvidenceRecord, ExecutionEvidenceState, ExecutionOutcome,
    INVOCATION_VERSION_V1, InvocationScopeKind, ObservedTargetV1, RequestedTargetV1,
    RunNodeScopeId, SUPPLIED_ONLY_PROFILE_V1, SuppliedOnlyProfileV1, TARGET_VERSION_V1,
    decode_run_node_scope_id, encode_run_node_scope_id,
};
pub use execution_runs::{
    EXECUTION_RUN_MAX_CONCURRENCY, EXECUTION_RUNS_WS_METHODS, ExecutionMaxConcurrency,
    ExecutionNodeStatus, ExecutionRun, ExecutionRunAuditEventRecord, ExecutionRunEventsValidator,
    ExecutionRunInputRecord, ExecutionRunNodeState, ExecutionRunRevisionRecord, ExecutionRunStatus,
    ExecutionRunSummary, ExecutionRunsCancelInput, ExecutionRunsCancelResult,
    ExecutionRunsEventsInput, ExecutionRunsEventsResult, ExecutionRunsGetInput,
    ExecutionRunsGetResult, ExecutionRunsListInput, ExecutionRunsListResult,
    ExecutionRunsPauseInput, ExecutionRunsPauseResult, ExecutionRunsResumeInput,
    ExecutionRunsResumeResult, ExecutionRunsRetryNodeInput, ExecutionRunsRetryNodeResult,
    ExecutionRunsStartInput, ExecutionRunsStartResult, FixCyclesUsed, HandoffManifest,
    WS_METHOD_EXECUTION_RUNS_CANCEL, WS_METHOD_EXECUTION_RUNS_EVENTS, WS_METHOD_EXECUTION_RUNS_GET,
    WS_METHOD_EXECUTION_RUNS_LIST, WS_METHOD_EXECUTION_RUNS_PAUSE, WS_METHOD_EXECUTION_RUNS_RESUME,
    WS_METHOD_EXECUTION_RUNS_RETRY_NODE, WS_METHOD_EXECUTION_RUNS_START,
    validate_execution_run_events_stream,
};
pub use preflight::{
    BodylessPreflightRequest, DELEGATION_WAIT_MAX_TIMEOUT_MS, DelegationExecutionMode,
    DelegationInteractionMode, DelegationIsolation, DelegationRole, DelegationRuntimeMode,
    DelegationWakePolicy, InheritLiteral, P5_PREFLIGHT_HTTP_PATH, P5DelegationRequest,
    PreflightModeLiteral, PreflightTarget, SUPPLIED_ONLY_MAX_CLIENT_REQUEST_ID_CHARS,
    SUPPLIED_ONLY_MAX_TASK_CHARS, SUPPLIED_ONLY_MAX_TITLE_CHARS, StrictOptionSelection,
    StrictOptionSelectionValue, StrictTargetOptions, SuppliedOnlyDelegationRequest,
    SuppliedOnlyIsolationLiteral, SuppliedOnlyTarget, WireEffortLevel, WriteScope,
    WriteScopeIsolation,
};

/// All 9 P5 Rust-owned WebSocket RPC methods (`executionPlans.commissioning` + 8 `executionRuns.*`).
pub const P5_WS_METHODS: [&str; 9] = [
    WS_METHOD_EXECUTION_PLANS_COMMISSIONING,
    WS_METHOD_EXECUTION_RUNS_START,
    WS_METHOD_EXECUTION_RUNS_GET,
    WS_METHOD_EXECUTION_RUNS_LIST,
    WS_METHOD_EXECUTION_RUNS_PAUSE,
    WS_METHOD_EXECUTION_RUNS_RESUME,
    WS_METHOD_EXECUTION_RUNS_CANCEL,
    WS_METHOD_EXECUTION_RUNS_RETRY_NODE,
    WS_METHOD_EXECUTION_RUNS_EVENTS,
];
