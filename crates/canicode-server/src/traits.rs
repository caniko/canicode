#![forbid(unsafe_code)]

//! Frozen zero-logic internal server traits and opaque handles for Wave 4 (`Threads 18–21`).
//!
//! Subsystems (`devices/`, `preview/`, `fleetix.rs`, `policy/`, `capabilities/`,
//! `execution_plans/`, `execution_runs/`) depend ONLY on these traits, opaque identifiers,
//! and `canicode_protocol` wire types — never on `orchestration/` chat projection structs.

use std::collections::BTreeMap;
use std::fmt;
use std::path::{Path, PathBuf};

use async_trait::async_trait;
use canicode_protocol::execution_plans::PolicyCommissioningReport;
use canicode_protocol::p5::{
    BodylessPreflightRequest, CapabilityDecision, PolicyCapabilityEvaluationRequest,
};
use canicode_protocol::primitives::ProviderDriverKind;
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Opaque project identifier decoupled from chat projection models.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ProjectId(pub String);

impl ProjectId {
    pub fn new(id: impl Into<String>) -> Self {
        Self(id.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for ProjectId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<canicode_protocol::primitives::ProjectId> for ProjectId {
    fn from(value: canicode_protocol::primitives::ProjectId) -> Self {
        Self(value.into_inner())
    }
}

/// Opaque run identifier decoupled from orchestration turn/thread projection models.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct RunId(pub String);

impl RunId {
    pub fn new(id: impl Into<String>) -> Self {
        Self(id.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for RunId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl From<canicode_protocol::primitives::ExecutionRunId> for RunId {
    fn from(value: canicode_protocol::primitives::ExecutionRunId) -> Self {
        Self(value.into_inner())
    }
}

/// Opaque workspace location handle passed across provider, preview, SCM, and P5 boundaries.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceHandle {
    pub project_id: ProjectId,
    pub workspace_root: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_head_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

impl WorkspaceHandle {
    pub fn new(project_id: ProjectId, workspace_root: impl Into<PathBuf>) -> Self {
        Self {
            project_id,
            workspace_root: workspace_root.into(),
            worktree_path: None,
            git_head_sha: None,
            label: None,
        }
    }

    pub fn effective_root(&self) -> &Path {
        self.worktree_path
            .as_deref()
            .unwrap_or(self.workspace_root.as_path())
    }
}

/// Shared error type returned by frozen server trait boundaries.
#[derive(Debug, Error)]
pub enum TraitError {
    #[error("not found: {0}")]
    NotFound(String),
    #[error("invalid argument: {0}")]
    InvalidArgument(String),
    #[error("unauthorized: {0}")]
    Unauthorized(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("unavailable: {0}")]
    Unavailable(String),
    #[error("internal error: {0}")]
    Internal(String),
}

/// Provider turn dispatch request decoupled from chat UI structures.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTurnRequest {
    pub run_id: RunId,
    pub workspace: WorkspaceHandle,
    pub provider_instance_id: String,
    pub model: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub options: BTreeMap<String, serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_cursor: Option<serde_json::Value>,
}

/// Active turn handle returned by [`ProviderRuntime::start_turn`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTurnHandle {
    pub run_id: RunId,
    pub provider_session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_turn_id: Option<String>,
}

/// Coarse health state for a provider runtime adapter.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRuntimeHealth {
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostic: Option<String>,
}

/// Snapshot of runtime capabilities reported by a provider adapter.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilitiesSnapshot {
    pub driver: ProviderDriverKind,
    pub models: Vec<String>,
    #[serde(default)]
    pub supports_read_only_scope: bool,
    #[serde(default)]
    pub supports_supplied_only: bool,
    #[serde(default)]
    pub metadata: BTreeMap<String, serde_json::Value>,
}

/// Zero-logic provider runtime boundary implemented by `Thread 19` and consumed by `Thread 18`/`21`.
#[async_trait]
pub trait ProviderRuntime: Send + Sync {
    fn driver_kind(&self) -> ProviderDriverKind;

    async fn start_turn(
        &self,
        request: ProviderTurnRequest,
    ) -> Result<ProviderTurnHandle, TraitError>;

    async fn interrupt_turn(&self, run_id: &RunId) -> Result<(), TraitError>;

    async fn capabilities(
        &self,
        workspace: &WorkspaceHandle,
    ) -> Result<ProviderCapabilitiesSnapshot, TraitError>;

    async fn health(&self) -> Result<ProviderRuntimeHealth, TraitError>;
}

/// Event envelope written through [`CoreSinkTrait`] into `core_event`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreEventEnvelope {
    pub event_id: String,
    pub aggregate_id: String,
    pub aggregate_sequence: i64,
    pub event_type: String,
    pub objective_id: String,
    pub occurred_at: String,
    pub actor_id: String,
    pub actor_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub causation_id: Option<String>,
    pub correlation_id: String,
    pub policy_version: String,
    pub payload: serde_json::Value,
}

/// Outbox action written through [`CoreSinkTrait`] into `core_outbox`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreOutboxEntry {
    pub action_key: String,
    pub event_id: String,
    pub action_kind: String,
    pub payload: serde_json::Value,
    pub available_at: String,
}

/// Checkpoint descriptor written through [`CoreSinkTrait`] into `core_checkpoint`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreCheckpointRecord {
    pub checkpoint_id: String,
    pub task_id: String,
    pub session_generation: i64,
    pub revision_id: String,
    pub manifest_ref: String,
    pub semantic_ref: String,
    pub state: String,
    pub policy_version: String,
    pub created_at: String,
}

/// Usage record written through [`CoreSinkTrait`] into `core_usage`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreUsageRecord {
    pub usage_id: String,
    pub route_instance_id: String,
    pub provider_request_id: String,
    pub task_id: String,
    pub objective_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub telemetry: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_input_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd_micros: Option<i64>,
    pub cost_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate_card_ref: Option<String>,
}

/// Zero-logic sink for core ledger persistence (`core_event`, `core_outbox`, `core_checkpoint`, `core_usage`).
#[async_trait]
pub trait CoreSinkTrait: Send + Sync {
    async fn append_event(&self, event: CoreEventEnvelope) -> Result<i64, TraitError>;

    async fn record_outbox(&self, entry: CoreOutboxEntry) -> Result<(), TraitError>;

    async fn record_checkpoint(&self, checkpoint: CoreCheckpointRecord) -> Result<(), TraitError>;

    async fn record_usage(&self, usage: CoreUsageRecord) -> Result<(), TraitError>;
}

/// Policy outcome record written into `policy_outcome`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyOutcomeRecord {
    pub outcome_id: String,
    pub task_id: String,
    pub objective_id: String,
    pub work_item_id: String,
    pub pack_id: String,
    pub pack_version: String,
    pub model_route: String,
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_revision_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate_revision_id: Option<String>,
    pub evidence_ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_cost_usd_micros: Option<i64>,
    pub cost_kind: String,
    pub created_at: String,
}

/// Policy escalation record written into `policy_escalation`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyEscalationRecord {
    pub escalation_id: String,
    pub action_key: String,
    pub source_task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replacement_task_id: Option<String>,
    pub work_item_id: String,
    pub failure_class: String,
    pub baseline_evidence_ref: String,
    pub failure_evidence_ref: String,
    pub diff_ref: String,
    pub log_ref: String,
    pub state: String,
}

/// Policy hook audit record written into `core_hook_audit`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyHookAuditRecord {
    pub hook_audit_id: String,
    pub hook_call_id: String,
    pub event_id: String,
    pub hook_name: String,
    pub implementation_id: String,
    pub implementation_kind: String,
    pub policy_version: String,
    pub request_sha256: String,
    pub decision_kind: String,
    pub decision_ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    pub created_at: String,
}

/// Zero-logic policy outcome & capability evaluation sink (`Thread 19` / `Thread 21`).
#[async_trait]
pub trait PolicySinkTrait: Send + Sync {
    async fn record_outcome(&self, outcome: PolicyOutcomeRecord) -> Result<(), TraitError>;

    async fn record_escalation(
        &self,
        escalation: PolicyEscalationRecord,
    ) -> Result<(), TraitError>;

    async fn record_hook_audit(&self, audit: PolicyHookAuditRecord) -> Result<(), TraitError>;

    async fn evaluate_capability(
        &self,
        request: PolicyCapabilityEvaluationRequest,
    ) -> Result<CapabilityDecision, TraitError>;
}

/// Zero-logic commissioning & bodyless preflight boundary (`Thread 19` -> `Thread 21`).
#[async_trait]
pub trait PolicyCommissioningTrait: Send + Sync {
    async fn commissioning_report(
        &self,
        project_id: &ProjectId,
        workspace: &WorkspaceHandle,
    ) -> Result<PolicyCommissioningReport, TraitError>;

    async fn evaluate_preflight(
        &self,
        request: BodylessPreflightRequest,
    ) -> Result<CapabilityDecision, TraitError>;
}

/// Readiness status for one MCP server family (e.g. `canix-ops`, `fleetix`, `stitch`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpFamilyReadinessState {
    pub family: String,
    pub ready: bool,
    pub configured_servers: usize,
    pub healthy_servers: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Zero-logic MCP family readiness probe decoupling `capabilities/` and `policy/` from MCP internals.
#[async_trait]
pub trait McpFamilyReadiness: Send + Sync {
    async fn family_readiness(&self, family: &str) -> Result<McpFamilyReadinessState, TraitError>;

    async fn list_families(&self) -> Result<Vec<McpFamilyReadinessState>, TraitError>;
}

/// Opaque payload frame carried over [`DeviceTransport`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceTransportFrame {
    pub channel: String,
    pub payload: Vec<u8>,
}

/// Handle identifying an opened device media or control stream.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStreamHandle {
    pub stream_id: String,
    pub device_id: String,
    pub project_id: ProjectId,
}

/// Zero-logic device transport boundary decoupling `devices/` from chat orchestration.
#[async_trait]
pub trait DeviceTransport: Send + Sync {
    async fn send_frame(
        &self,
        device_id: &str,
        frame: DeviceTransportFrame,
    ) -> Result<(), TraitError>;

    async fn open_stream(
        &self,
        device_id: &str,
        project_id: &ProjectId,
    ) -> Result<DeviceStreamHandle, TraitError>;

    async fn close_stream(&self, stream_id: &str) -> Result<(), TraitError>;

    async fn is_connected(&self, device_id: &str) -> bool;
}

/// Terminal OSC status progress/state update decoupled from PTY and chat projection layers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OscStatusKind {
    Idle,
    Running,
    Progress,
    Attention,
    Error,
}

/// Structured OSC terminal status notification passed to [`OscStatusSink`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OscStatusUpdate {
    pub scope_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<RunId>,
    pub kind: OscStatusKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress_percent: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Zero-logic terminal OSC status sink (`Thread 18` terminal/PTY -> UI/session status observers).
pub trait OscStatusSink: Send + Sync {
    fn emit_status(&self, update: OscStatusUpdate);

    fn clear_status(&self, scope_id: &str);
}
