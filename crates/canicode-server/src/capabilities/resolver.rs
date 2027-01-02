#![forbid(unsafe_code)]

//! Side-effect-free `CapabilityResolver`, `orchestrator_capabilities` cursor paging,
//! per-session freshness invalidation, `tools.list` `predicted` vs `live` projection,
//! bodyless `delegate_task` preflight, and live re-resolution on dispatch.
//!
//! Zero T3-chat projection imports: depends strictly on `crate::traits`, `canicode_protocol`,
//! `crate::prompts::orchestration_instructions::WorkerProfile`, and `evidence_repo`.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use canicode_protocol::p5::{
    BodylessPreflightRequest, BoundTargetV1, CAPABILITY_DECISION_VERSION_V1, CapabilityDecision,
    CapabilityDecisionScope, CapabilityEligibility, CapabilityExposure, CapabilityFreshness,
    CapabilityReadiness, DelegationIsolation, ExecutionBinding, ExecutionEvidenceRecord,
    ExecutionEvidenceState, ExecutionOutcome, PolicyCapabilityEvaluationRequest,
    RequestedTargetV1, SuppliedOnlyProfileV1, TARGET_VERSION_V1, WireEffortLevel,
    WriteScopeIsolation,
};
use canicode_protocol::primitives::{
    EnvironmentId, IsoDateTime, ProjectId as ProtocolProjectId, ProviderDriverKind,
    ProviderInstanceId, ProviderInteractionMode, ProviderOptionDescriptor,
    ProviderOptionSelectionValue, RuntimeMode, Sha256Hex, StrictNonEmptyString, StrictSingleLineId,
    ThreadId,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::sync::RwLock;

use crate::capabilities::evidence_repo::{
    EvidenceRepoError, InvocationRepository, InvocationScope, ReserveInvocationInput,
    StartingTransitionInput, TerminalCommitInput,
};
use crate::prompts::orchestration_instructions::WorkerProfile;
use crate::traits::{
    McpFamilyReadiness, PolicyCommissioningTrait, PolicySinkTrait, ProjectId, ProviderRuntime,
    ProviderTurnHandle, ProviderTurnRequest, RunId, TraitError, WorkspaceHandle,
};

/// Environment variable gating `executionRunsV1` advertisement (Rust-only).
pub const CANICODE_EXECUTION_RUNS_ENV: &str = "CANICODE_EXECUTION_RUNS";

/// Default and maximum page sizes for `orchestrator_capabilities` cursor paging.
pub const DEFAULT_CAPABILITIES_PAGE_LIMIT: usize = 25;
pub const MAX_CAPABILITIES_PAGE_LIMIT: usize = 100;

/// Returns `true` ONLY when `CANICODE_EXECUTION_RUNS=1`.
pub fn execution_runs_v1_enabled_from_env(value: Option<&str>) -> bool {
    matches!(value, Some("1"))
}

/// Reads `CANICODE_EXECUTION_RUNS` from the current process environment.
pub fn execution_runs_v1_enabled() -> bool {
    execution_runs_v1_enabled_from_env(std::env::var(CANICODE_EXECUTION_RUNS_ENV).ok().as_deref())
}

#[derive(Debug, Error)]
pub enum CapabilityError {
    #[error("invalid request: {0}")]
    InvalidRequest(String),
    #[error("invalid cursor: {0}")]
    InvalidCursor(String),
    #[error("incompatible reviewer assignment: {0}")]
    IncompatibleReviewer(String),
    #[error("capability denied: {0}")]
    Denied(String),
    #[error("trait boundary error: {0}")]
    Trait(#[from] TraitError),
    #[error("evidence error: {0}")]
    Evidence(#[from] EvidenceRepoError),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadOnlyDelegationGrant {
    pub local_only: bool,
    pub existing_worktree: bool,
    pub efforts: Vec<String>,
    pub default_effort: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedDelegationGrant {
    pub local_only: bool,
    pub efforts: Vec<String>,
    pub default_effort: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuppliedOnlyDelegationGrant {
    pub profile: SuppliedOnlyProfileV1,
    pub efforts: Vec<String>,
    pub default_effort: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelCatalogEntry {
    pub slug: String,
    pub label: Option<String>,
    pub is_legacy: bool,
    pub is_custom: bool,
    pub option_descriptors: Vec<ProviderOptionDescriptor>,
    pub read_only_delegation: Option<ReadOnlyDelegationGrant>,
    pub scoped_delegation: Option<ScopedDelegationGrant>,
    pub supplied_only_delegation: Option<SuppliedOnlyDelegationGrant>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProviderCatalogEntry {
    pub provider_instance_id: ProviderInstanceId,
    pub driver_kind: ProviderDriverKind,
    pub display_name: Option<String>,
    pub enabled: bool,
    pub installed: bool,
    pub available: bool,
    pub authenticated: bool,
    pub models_retained: bool,
    pub orchestration_capable: bool,
    pub supported_runtime_modes: Vec<RuntimeMode>,
    pub models: Vec<ModelCatalogEntry>,
    pub hidden_models: BTreeSet<String>,
    pub favorite_models: BTreeSet<String>,
    pub delegation_diagnostics: BTreeMap<String, String>,
}

impl ProviderCatalogEntry {
    pub fn constraints(&self) -> Vec<String> {
        let mut out = Vec::new();
        if !self.enabled {
            out.push("PROVIDER_DISABLED".to_owned());
        }
        if !self.installed {
            out.push("PROVIDER_NOT_INSTALLED".to_owned());
        }
        if !self.available {
            out.push("PROVIDER_UNAVAILABLE".to_owned());
        }
        if !self.authenticated {
            out.push("PROVIDER_UNAUTHENTICATED".to_owned());
        }
        if !self.orchestration_capable {
            out.push("ORCHESTRATION_UNSUPPORTED".to_owned());
        }
        out
    }

    pub fn is_selectable(&self) -> bool {
        self.enabled
            && self.installed
            && self.available
            && self.authenticated
            && self.orchestration_capable
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CapabilityCatalogSnapshot {
    pub environment_id: EnvironmentId,
    pub policy_required: bool,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: ProviderInteractionMode,
    pub providers: Vec<ProviderCatalogEntry>,
    pub project_workspace_root: Option<PathBuf>,
    pub admitted_worktree_roots: Vec<PathBuf>,
}

/// Read-only source of live provider/project catalog snapshots (zero T3-chat projection coupling).
#[async_trait]
pub trait CapabilityCatalogSource: Send + Sync {
    async fn snapshot(&self, project_id: &ProjectId)
    -> Result<CapabilityCatalogSnapshot, TraitError>;
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelOptionSummary {
    pub id: String,
    pub values: Vec<ProviderOptionSelectionValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<ProviderOptionSelectionValue>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCapabilityItem {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<ModelOptionSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only_delegation: Option<ReadOnlyDelegationGrant>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scoped_delegation: Option<ScopedDelegationGrant>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supplied_only_delegation: Option<SuppliedOnlyDelegationGrant>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub favorite: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilityItem {
    pub provider_instance_id: ProviderInstanceId,
    pub driver_kind: ProviderDriverKind,
    pub display_name: Option<String>,
    pub models: Vec<ModelCapabilityItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub omitted_models: Option<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub runtime_modes: Vec<RuntimeMode>,
    pub can_run_child_task: bool,
    pub can_run_cross_provider_child_task: bool,
    pub constraints: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub delegation_diagnostics: BTreeMap<String, String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestratorFeatures {
    pub app_owned_subagents: bool,
    pub async_polling: bool,
    pub cancellation: bool,
    pub batch_thread_creation: bool,
    pub thread_management: bool,
    pub incremental_thread_read: bool,
    pub scheduled_tasks: bool,
    pub execution_runs_v1: bool,
    pub max_batch_threads: u32,
}

#[derive(Clone, Debug)]
pub struct OrchestratorCapabilitiesQuery {
    pub project_id: ProjectId,
    pub worker_profile: WorkerProfile,
    pub search: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestratorCapabilitiesPage {
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: ProviderInteractionMode,
    pub providers: Vec<ProviderCapabilityItem>,
    pub total_models: usize,
    pub returned_models: usize,
    pub next_cursor: Option<String>,
    pub features: OrchestratorFeatures,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SessionFreshnessStamp {
    pub settings_rev: u64,
    pub grants_rev: u64,
    pub workers_rev: u64,
    pub session_rev: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCapabilityProjection {
    pub tool_name: String,
    pub exposed: bool,
    pub decision: CapabilityDecision,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolsListProjection {
    pub session_id: String,
    pub scope: CapabilityDecisionScope,
    pub freshness: CapabilityFreshness,
    pub execution_runs_v1: bool,
    pub tools: Vec<ToolCapabilityProjection>,
}

#[derive(Clone, Debug)]
struct CachedSessionTools {
    project_id: ProjectId,
    stamp: SessionFreshnessStamp,
    worker_profile: WorkerProfile,
    execution_runs_v1: bool,
    tools: Vec<ToolCapabilityProjection>,
}

/// Tracks per-session capability freshness and invalidates cached projections on
/// settings, grants, worker, or session mutations.
#[derive(Default)]
pub struct SessionFreshnessTracker {
    settings_rev: AtomicU64,
    grants_rev: AtomicU64,
    workers_rev: AtomicU64,
    session_revs: RwLock<HashMap<String, u64>>,
    cached_tools: RwLock<HashMap<String, CachedSessionTools>>,
}

impl SessionFreshnessTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn invalidate_settings(&self) -> u64 {
        self.settings_rev.fetch_add(1, Ordering::AcqRel) + 1
    }

    pub fn invalidate_grants(&self) -> u64 {
        self.grants_rev.fetch_add(1, Ordering::AcqRel) + 1
    }

    pub fn invalidate_workers(&self) -> u64 {
        self.workers_rev.fetch_add(1, Ordering::AcqRel) + 1
    }

    pub async fn invalidate_session(&self, session_id: &str) -> u64 {
        let mut guard = self.session_revs.write().await;
        let entry = guard.entry(session_id.to_owned()).or_insert(0);
        *entry += 1;
        *entry
    }

    pub async fn current_stamp(&self, session_id: &str) -> SessionFreshnessStamp {
        let session_rev = self
            .session_revs
            .read()
            .await
            .get(session_id)
            .copied()
            .unwrap_or(0);
        SessionFreshnessStamp {
            settings_rev: self.settings_rev.load(Ordering::Acquire),
            grants_rev: self.grants_rev.load(Ordering::Acquire),
            workers_rev: self.workers_rev.load(Ordering::Acquire),
            session_rev,
        }
    }

    pub async fn is_session_fresh(&self, session_id: &str) -> bool {
        let current = self.current_stamp(session_id).await;
        self.cached_tools
            .read()
            .await
            .get(session_id)
            .is_some_and(|entry| entry.stamp == current)
    }

    async fn get_cached(&self, session_id: &str) -> Option<CachedSessionTools> {
        self.cached_tools.read().await.get(session_id).cloned()
    }

    async fn put_cached(&self, session_id: &str, entry: CachedSessionTools) {
        self.cached_tools
            .write()
            .await
            .insert(session_id.to_owned(), entry);
    }
}

#[derive(Clone, Debug)]
pub struct PreflightEvaluationContext {
    pub project_id: ProjectId,
    pub worker_profile: WorkerProfile,
    /// Set when evaluating a linked-worktree reviewer assignment that requires `supplied_only.v1`.
    pub linked_worktree_reviewer_requires_supplied_only: bool,
}

#[derive(Clone, Debug)]
pub struct DispatchDelegationInput {
    pub environment_id: EnvironmentId,
    pub project_id: ProtocolProjectId,
    pub workspace: WorkspaceHandle,
    pub scope: InvocationScope,
    pub request_id: StrictSingleLineId,
    pub preflight: BodylessPreflightRequest,
    pub worker_profile: WorkerProfile,
    pub linked_worktree_reviewer_requires_supplied_only: bool,
    pub prompt: String,
    pub child_thread_id: ThreadId,
    pub binding: ExecutionBinding,
    pub bound_target: BoundTargetV1,
    pub now: IsoDateTime,
}

#[derive(Clone, Debug)]
pub struct DispatchDelegationResult {
    pub invocation_id: StrictSingleLineId,
    pub evidence: ExecutionEvidenceRecord,
    pub turn_handle: Option<ProviderTurnHandle>,
    pub decision: CapabilityDecision,
}

#[derive(Clone, Serialize, Deserialize)]
struct CapabilitiesCursorPayload {
    offset: usize,
}

fn encode_cursor(offset: usize) -> String {
    let raw = serde_json::to_vec(&CapabilitiesCursorPayload { offset })
        .expect("cursor payload serializes");
    URL_SAFE_NO_PAD.encode(raw)
}

fn decode_cursor(cursor: &str) -> Result<usize, CapabilityError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(cursor)
        .map_err(|_| CapabilityError::InvalidCursor("malformed base64url cursor".to_owned()))?;
    let payload: CapabilitiesCursorPayload = serde_json::from_slice(&bytes)
        .map_err(|_| CapabilityError::InvalidCursor("malformed cursor JSON".to_owned()))?;
    Ok(payload.offset)
}

fn summarize_option(descriptor: &ProviderOptionDescriptor) -> ModelOptionSummary {
    match descriptor {
        ProviderOptionDescriptor::Select {
            id,
            options,
            current_value,
            ..
        } => {
            let values = options
                .iter()
                .map(|c| ProviderOptionSelectionValue::String(c.id.clone()))
                .collect();
            let default = current_value
                .clone()
                .or_else(|| {
                    options
                        .iter()
                        .find(|c| c.is_default == Some(true))
                        .map(|c| c.id.clone())
                })
                .map(ProviderOptionSelectionValue::String);
            ModelOptionSummary {
                id: id.as_str().to_owned(),
                values,
                default,
            }
        }
        ProviderOptionDescriptor::Boolean {
            id, current_value, ..
        } => ModelOptionSummary {
            id: id.as_str().to_owned(),
            values: vec![
                ProviderOptionSelectionValue::Boolean(false),
                ProviderOptionSelectionValue::Boolean(true),
            ],
            default: current_value.map(ProviderOptionSelectionValue::Boolean),
        },
    }
}

fn decision_v1(
    operation: &str,
    exposure: CapabilityExposure,
    eligibility: CapabilityEligibility,
    readiness: CapabilityReadiness,
    freshness: CapabilityFreshness,
    scope: CapabilityDecisionScope,
    reason: Option<&str>,
    next_action: Option<&str>,
) -> CapabilityDecision {
    CapabilityDecision {
        version: Some(CAPABILITY_DECISION_VERSION_V1),
        operation: StrictSingleLineId::new(operation).expect("valid operation id"),
        exposure,
        eligibility,
        readiness,
        reason: reason.and_then(|r| StrictNonEmptyString::new(r).ok()),
        next_action: next_action.and_then(|a| StrictNonEmptyString::new(a).ok()),
        freshness,
        scope,
    }
}

/// Pre-launch compatibility guard for linked-worktree reviewer assignments.
///
/// Rejects incompatible linked-worktree reviewer targets BEFORE launching any worker if the
/// target lacks `supplied_only.v1` (with zero model substitution, zero weaker isolation, and
/// zero automatic commissioning).
pub fn verify_linked_worktree_reviewer_compatibility(
    snapshot: &CapabilityCatalogSnapshot,
    provider_instance_id: &str,
    model_slug: &str,
    effort: &str,
    require_supplied_only_v1: bool,
) -> Result<(), CapabilityError> {
    let Some(provider) = snapshot
        .providers
        .iter()
        .find(|p| p.provider_instance_id.as_str() == provider_instance_id)
    else {
        return Err(CapabilityError::IncompatibleReviewer(format!(
            "reviewer provider '{provider_instance_id}' is not available (no model substitution)"
        )));
    };
    if !provider.is_selectable() {
        return Err(CapabilityError::IncompatibleReviewer(format!(
            "reviewer provider '{provider_instance_id}' is unavailable: {}",
            provider.constraints().join(", ")
        )));
    }
    if provider.hidden_models.contains(model_slug) {
        return Err(CapabilityError::IncompatibleReviewer(format!(
            "reviewer model '{provider_instance_id}/{model_slug}' is hidden"
        )));
    }
    let Some(model) = provider.models.iter().find(|m| m.slug == model_slug) else {
        return Err(CapabilityError::IncompatibleReviewer(format!(
            "reviewer model '{provider_instance_id}/{model_slug}' is not advertised (no model substitution)"
        )));
    };
    if snapshot.policy_required && provider.driver_kind.as_str() == "ohmypi" && effort == "auto" {
        return Err(CapabilityError::IncompatibleReviewer(
            "policy-governed ohmypi reviewer rejects 'auto' thinking tier".to_owned(),
        ));
    }
    if require_supplied_only_v1 {
        let Some(grant) = &model.supplied_only_delegation else {
            let diag = provider
                .delegation_diagnostics
                .get("supplied_only")
                .map(|c| format!("{c}: "))
                .unwrap_or_default();
            return Err(CapabilityError::IncompatibleReviewer(format!(
                "{diag}linked-worktree reviewer '{provider_instance_id}/{model_slug}' lacks supplied_only.v1 grant (no weaker isolation or automatic commissioning)"
            )));
        };
        if grant.profile != SuppliedOnlyProfileV1::V1
            || !grant.efforts.iter().any(|e| e == effort)
        {
            return Err(CapabilityError::IncompatibleReviewer(format!(
                "linked-worktree reviewer '{provider_instance_id}/{model_slug}' at effort '{effort}' is not granted under supplied_only.v1"
            )));
        }
        return Ok(());
    }

    let Some(ro) = &model.read_only_delegation else {
        let diag = provider
            .delegation_diagnostics
            .get("checkout_read_only")
            .map(|c| format!("{c}: "))
            .unwrap_or_default();
        return Err(CapabilityError::IncompatibleReviewer(format!(
            "{diag}linked-worktree reviewer '{provider_instance_id}/{model_slug}' lacks read_only isolation grant"
        )));
    };
    if !ro.existing_worktree || !ro.efforts.iter().any(|e| e == effort) {
        return Err(CapabilityError::IncompatibleReviewer(format!(
            "linked-worktree reviewer '{provider_instance_id}/{model_slug}' at effort '{effort}' lacks existing_worktree read_only grant"
        )));
    }
    Ok(())
}

/// Side-effect-free P5 capability resolver with per-session freshness tracking,
/// cursor-paged `orchestrator_capabilities`, `tools.list` projection, and bodyless preflight.
pub struct CapabilityResolver {
    catalog: Arc<dyn CapabilityCatalogSource>,
    policy_sink: Arc<dyn PolicySinkTrait>,
    commissioning: Arc<dyn PolicyCommissioningTrait>,
    mcp_readiness: Arc<dyn McpFamilyReadiness>,
    freshness: Arc<SessionFreshnessTracker>,
    execution_runs_v1_override: Option<bool>,
}

impl CapabilityResolver {
    pub fn new(
        catalog: Arc<dyn CapabilityCatalogSource>,
        policy_sink: Arc<dyn PolicySinkTrait>,
        commissioning: Arc<dyn PolicyCommissioningTrait>,
        mcp_readiness: Arc<dyn McpFamilyReadiness>,
    ) -> Self {
        Self {
            catalog,
            policy_sink,
            commissioning,
            mcp_readiness,
            freshness: Arc::new(SessionFreshnessTracker::new()),
            execution_runs_v1_override: None,
        }
    }

    #[cfg(test)]
    pub(super) fn with_execution_runs_v1_override(mut self, enabled: bool) -> Self {
        self.execution_runs_v1_override = Some(enabled);
        self
    }

    pub fn with_freshness_tracker(mut self, tracker: Arc<SessionFreshnessTracker>) -> Self {
        self.freshness = tracker;
        self
    }

    pub fn freshness(&self) -> &SessionFreshnessTracker {
        &self.freshness
    }

    /// Returns whether `executionRunsV1` should be advertised by this Rust server.
    pub fn execution_runs_v1_enabled(&self) -> bool {
        self.execution_runs_v1_override
            .unwrap_or_else(execution_runs_v1_enabled)
    }

    /// Cursor-paged, strictly side-effect-free `orchestrator_capabilities` snapshot.
    pub async fn orchestrator_capabilities(
        &self,
        query: OrchestratorCapabilitiesQuery,
    ) -> Result<OrchestratorCapabilitiesPage, CapabilityError> {
        let limit = query.limit.unwrap_or(DEFAULT_CAPABILITIES_PAGE_LIMIT);
        if limit == 0 || limit > MAX_CAPABILITIES_PAGE_LIMIT {
            return Err(CapabilityError::InvalidRequest(format!(
                "capabilities page limit must be between 1 and {MAX_CAPABILITIES_PAGE_LIMIT}"
            )));
        }
        let offset = match &query.cursor {
            Some(raw) => decode_cursor(raw)?,
            None => 0,
        };
        let search_terms: Vec<String> = query
            .search
            .as_deref()
            .map(|s| {
                s.split_whitespace()
                    .filter(|t| !t.is_empty())
                    .map(str::to_ascii_lowercase)
                    .collect()
            })
            .unwrap_or_default();

        let snapshot = self.catalog.snapshot(&query.project_id).await?;
        let interactive = query.worker_profile.is_interactive();

        let mut providers = snapshot.providers;
        providers.sort_by(|a, b| {
            a.provider_instance_id
                .as_str()
                .cmp(b.provider_instance_id.as_str())
        });

        // Build deterministic per-provider filtered & sorted model lists.
        let mut flat_models: Vec<(usize, ModelCapabilityItem)> = Vec::new();
        let mut provider_meta: Vec<(ProviderCatalogEntry, Vec<String>, usize)> =
            Vec::with_capacity(providers.len());

        for (p_idx, provider) in providers.into_iter().enumerate() {
            let mut constraints = provider.constraints();
            if !interactive {
                constraints.push("DELEGATION_DENIED".to_owned());
            }
            let mut visible_models: Vec<&ModelCatalogEntry> = if !constraints.is_empty() {
                Vec::new()
            } else {
                provider
                    .models
                    .iter()
                    .filter(|m| !provider.hidden_models.contains(&m.slug))
                    .filter(|m| {
                        if search_terms.is_empty() {
                            return true;
                        }
                        let slug_lower = m.slug.to_ascii_lowercase();
                        let label_lower = m
                            .label
                            .as_deref()
                            .map(str::to_ascii_lowercase)
                            .unwrap_or_default();
                        search_terms
                            .iter()
                            .all(|term| slug_lower.contains(term) || label_lower.contains(term))
                    })
                    .collect()
            };

            visible_models.sort_by(|a, b| {
                let a_pinned = a.is_custom || provider.favorite_models.contains(&a.slug);
                let b_pinned = b.is_custom || provider.favorite_models.contains(&b.slug);
                b_pinned
                    .cmp(&a_pinned)
                    .then_with(|| a.is_legacy.cmp(&b.is_legacy))
                    .then_with(|| a.slug.cmp(&b.slug))
            });

            let total_for_provider = visible_models.len();
            for m in visible_models {
                let label = m.label.as_ref().and_then(|lbl| {
                    (!lbl.eq_ignore_ascii_case(&m.slug)).then(|| lbl.clone())
                });
                let favorite = provider.favorite_models.contains(&m.slug).then_some(true);
                flat_models.push((
                    p_idx,
                    ModelCapabilityItem {
                        id: m.slug.clone(),
                        label,
                        options: m.option_descriptors.iter().map(summarize_option).collect(),
                        read_only_delegation: m.read_only_delegation.clone(),
                        scoped_delegation: m.scoped_delegation.clone(),
                        supplied_only_delegation: m.supplied_only_delegation.clone(),
                        favorite,
                    },
                ));
            }
            provider_meta.push((provider, constraints, total_for_provider));
        }

        let total_models = flat_models.len();
        if offset > total_models && !(offset == 0 && total_models == 0) {
            return Err(CapabilityError::InvalidCursor(
                "cursor offset exceeds total model count".to_owned(),
            ));
        }
        let end = (offset + limit).min(total_models);
        let page_slice = &flat_models[offset..end];
        let returned_models = page_slice.len();
        let next_cursor = (end < total_models).then(|| encode_cursor(end));

        let mut page_models_by_provider: BTreeMap<usize, Vec<ModelCapabilityItem>> =
            BTreeMap::new();
        for (p_idx, model) in page_slice {
            page_models_by_provider
                .entry(*p_idx)
                .or_default()
                .push(model.clone());
        }

        let mut page_providers = Vec::with_capacity(provider_meta.len());
        for (p_idx, (provider, constraints, total_for_provider)) in
            provider_meta.into_iter().enumerate()
        {
            let models = page_models_by_provider.remove(&p_idx).unwrap_or_default();
            let omitted = total_for_provider.saturating_sub(models.len());
            let can_run = constraints.is_empty();
            page_providers.push(ProviderCapabilityItem {
                provider_instance_id: provider.provider_instance_id,
                driver_kind: provider.driver_kind,
                display_name: provider.display_name,
                models,
                omitted_models: (can_run && omitted > 0).then_some(omitted),
                runtime_modes: provider.supported_runtime_modes,
                can_run_child_task: can_run,
                can_run_cross_provider_child_task: can_run,
                constraints,
                delegation_diagnostics: provider.delegation_diagnostics,
            });
        }

        let execution_runs_v1 = interactive && self.execution_runs_v1_enabled();
        Ok(OrchestratorCapabilitiesPage {
            runtime_mode: snapshot.runtime_mode,
            interaction_mode: snapshot.interaction_mode,
            providers: page_providers,
            total_models,
            returned_models,
            next_cursor,
            features: OrchestratorFeatures {
                app_owned_subagents: interactive,
                async_polling: interactive,
                cancellation: interactive,
                batch_thread_creation: interactive,
                thread_management: interactive,
                incremental_thread_read: interactive,
                scheduled_tasks: interactive,
                execution_runs_v1,
                max_batch_threads: 20,
            },
        })
    }

    /// Projects `tools.list` capabilities in either `predicted` (session-cached with freshness
    /// invalidation on settings/grants/workers/session changes) or `live` mode.
    pub async fn project_tools_list(
        &self,
        session_id: &str,
        project_id: &ProjectId,
        worker_profile: WorkerProfile,
        scope: CapabilityDecisionScope,
    ) -> Result<ToolsListProjection, CapabilityError> {
        let current_stamp = self.freshness.current_stamp(session_id).await;
        let exec_runs_v1 = self.execution_runs_v1_enabled();

        if scope == CapabilityDecisionScope::Predicted
            && let Some(cached) = self.freshness.get_cached(session_id).await
            && cached.project_id == *project_id
            && cached.worker_profile == worker_profile
        {
            let fresh = cached.stamp == current_stamp && cached.execution_runs_v1 == exec_runs_v1;
            if fresh {
                let predicted_tools = cached
                    .tools
                    .into_iter()
                    .map(|mut t| {
                        t.decision.scope = CapabilityDecisionScope::Predicted;
                        t
                    })
                    .collect();
                return Ok(ToolsListProjection {
                    session_id: session_id.to_owned(),
                    scope: CapabilityDecisionScope::Predicted,
                    freshness: CapabilityFreshness::Fresh,
                    execution_runs_v1: exec_runs_v1 && worker_profile.is_interactive(),
                    tools: predicted_tools,
                });
            }
            // Invalidated session: degrade cached decisions fail-closed to Stale + Blocked.
            let stale_tools = cached
                .tools
                .into_iter()
                .map(|mut t| {
                    t.decision.scope = CapabilityDecisionScope::Predicted;
                    t.decision.freshness = CapabilityFreshness::Stale;
                    if t.decision.readiness == CapabilityReadiness::Ready {
                        t.decision.readiness = CapabilityReadiness::Blocked;
                    }
                    t.decision.reason = StrictNonEmptyString::new(
                        "session capability projection invalidated by settings/grants/worker/session change",
                    )
                    .ok();
                    t.decision.next_action =
                        StrictNonEmptyString::new("refresh_live_capabilities").ok();
                    t
                })
                .collect();
            return Ok(ToolsListProjection {
                session_id: session_id.to_owned(),
                scope: CapabilityDecisionScope::Predicted,
                freshness: CapabilityFreshness::Stale,
                execution_runs_v1: exec_runs_v1 && worker_profile.is_interactive(),
                tools: stale_tools,
            });
        }

        let snapshot = self.catalog.snapshot(project_id).await?;
        let interactive = worker_profile.is_interactive();
        let has_selectable_provider = snapshot.providers.iter().any(ProviderCatalogEntry::is_selectable);
        let env_id = StrictSingleLineId::new(snapshot.environment_id.as_str()).ok();
        let proj_id = StrictSingleLineId::new(project_id.as_str()).ok();

        let mut tools = Vec::new();
        let core_ops = [
            "orchestrator_capabilities",
            "delegate_task",
            "executionPlans.check",
            "executionPlans.prepare",
            "executionRuns.start",
        ];

        for op in core_ops {
            let is_exec_runs_op = op.starts_with("executionRuns.");
            if !interactive {
                tools.push(ToolCapabilityProjection {
                    tool_name: op.to_owned(),
                    exposed: false,
                    decision: decision_v1(
                        op,
                        CapabilityExposure::Hidden,
                        CapabilityEligibility::Ineligible,
                        CapabilityReadiness::Blocked,
                        CapabilityFreshness::Fresh,
                        scope,
                        Some("constrained worker profile cannot access delegation or run orchestration tools"),
                        None,
                    ),
                });
                continue;
            }
            if is_exec_runs_op && !exec_runs_v1 {
                tools.push(ToolCapabilityProjection {
                    tool_name: op.to_owned(),
                    exposed: false,
                    decision: decision_v1(
                        op,
                        CapabilityExposure::Disabled,
                        CapabilityEligibility::Ineligible,
                        CapabilityReadiness::Blocked,
                        CapabilityFreshness::Fresh,
                        scope,
                        Some("CANICODE_EXECUTION_RUNS=1 is not enabled"),
                        None,
                    ),
                });
                continue;
            }

            let mut decision = if scope == CapabilityDecisionScope::Live {
                // Map executionPlans.*/executionRuns.* WS operations to the orchestrator
                // capability family recognized by concrete PolicySink::evaluate_capability.
                let policy_op = if op.starts_with("executionPlans.") || op.starts_with("executionRuns.") {
                    "delegate_task"
                } else {
                    op
                };
                let mut live_decision = self
                    .policy_sink
                    .evaluate_capability(PolicyCapabilityEvaluationRequest {
                        operation: StrictSingleLineId::new(policy_op).expect("valid operation"),
                        scope: CapabilityDecisionScope::Live,
                        environment_id: env_id.clone(),
                        project_id: proj_id.clone(),
                        provider_instance_id: None,
                        model: None,
                    })
                    .await?;
                live_decision.operation = StrictSingleLineId::new(op).expect("valid operation");
                live_decision.scope = CapabilityDecisionScope::Live;
                live_decision
            } else {
                decision_v1(
                    op,
                    CapabilityExposure::Exposed,
                    CapabilityEligibility::Eligible,
                    if has_selectable_provider {
                        CapabilityReadiness::Ready
                    } else {
                        CapabilityReadiness::Blocked
                    },
                    CapabilityFreshness::Fresh,
                    CapabilityDecisionScope::Predicted,
                    (!has_selectable_provider)
                        .then_some("no selectable provider available in project catalog"),
                    (!has_selectable_provider).then_some("configure_provider"),
                )
            };

            if op == "delegate_task" && !has_selectable_provider && decision.is_ready() {
                decision.readiness = CapabilityReadiness::Blocked;
                decision.reason = StrictNonEmptyString::new(
                    "no selectable provider available for delegate_task",
                )
                .ok();
            }
            if op == "delegate_task"
                && scope == CapabilityDecisionScope::Live
                && decision.reason.is_none()
            {
                let mut diags: Vec<String> = Vec::new();
                for provider in &snapshot.providers {
                    for (profile, code) in &provider.delegation_diagnostics {
                        let entry = format!("{profile}={code}");
                        if !diags.contains(&entry) {
                            diags.push(entry);
                        }
                    }
                }
                if !diags.is_empty() {
                    decision.reason = StrictNonEmptyString::new(format!(
                        "delegation profiles degraded: {}",
                        diags.join(", ")
                    ))
                    .ok();
                }
            }

            let exposed = decision.exposure == CapabilityExposure::Exposed;
            tools.push(ToolCapabilityProjection {
                tool_name: op.to_owned(),
                exposed,
                decision,
            });
        }

        // Reflect MCP family readiness in live mode (and non-mutating projection).
        if interactive && scope == CapabilityDecisionScope::Live {
            let families = self.mcp_readiness.list_families().await?;
            for fam in families {
                let op_name = format!("mcp.{}", fam.family);
                let ready = fam.ready && fam.healthy_servers > 0;
                tools.push(ToolCapabilityProjection {
                    tool_name: op_name.clone(),
                    exposed: fam.configured_servers > 0,
                    decision: decision_v1(
                        &op_name,
                        if fam.configured_servers > 0 {
                            CapabilityExposure::Exposed
                        } else {
                            CapabilityExposure::Hidden
                        },
                        if fam.configured_servers > 0 {
                            CapabilityEligibility::Eligible
                        } else {
                            CapabilityEligibility::Ineligible
                        },
                        if ready {
                            CapabilityReadiness::Ready
                        } else {
                            CapabilityReadiness::Blocked
                        },
                        CapabilityFreshness::Fresh,
                        CapabilityDecisionScope::Live,
                        fam.reason.as_deref(),
                        (!ready).then_some("check_mcp_server"),
                    ),
                });
            }
        }

        self.freshness
            .put_cached(
                session_id,
                CachedSessionTools {
                    project_id: project_id.clone(),
                    stamp: current_stamp,
                    worker_profile,
                    execution_runs_v1: exec_runs_v1,
                    tools: tools.clone(),
                },
            )
            .await;

        Ok(ToolsListProjection {
            session_id: session_id.to_owned(),
            scope,
            freshness: CapabilityFreshness::Fresh,
            execution_runs_v1: exec_runs_v1 && interactive,
            tools,
        })
    }

    /// Strictly side-effect-free bodyless `delegate_task` preflight.
    ///
    /// Creates ZERO database rows, ZERO threads, ZERO workspaces, and ZERO provider processes.
    pub async fn preflight_delegate_task(
        &self,
        request: &BodylessPreflightRequest,
        ctx: &PreflightEvaluationContext,
    ) -> Result<CapabilityDecision, CapabilityError> {
        request
            .validate()
            .map_err(|e| CapabilityError::InvalidRequest(e.to_owned()))?;

        if !ctx.worker_profile.is_interactive() {
            return Ok(decision_v1(
                "delegate_task",
                CapabilityExposure::Hidden,
                CapabilityEligibility::Ineligible,
                CapabilityReadiness::Blocked,
                CapabilityFreshness::Fresh,
                CapabilityDecisionScope::Live,
                Some("constrained worker cannot delegate child tasks"),
                None,
            ));
        }

        let snapshot = self.catalog.snapshot(&ctx.project_id).await?;
        let requested_effort = request
            .target
            .resolved_effort()
            .map_err(|e| CapabilityError::InvalidRequest(e.to_owned()))?;
        if request.target.environment_id.as_ref().is_some_and(|id| id.as_str() != snapshot.environment_id.as_str())
            || request.target.project_id.as_ref().is_some_and(|id| id.as_str() != ctx.project_id.as_str())
        {
            return Err(CapabilityError::InvalidRequest("preflight target does not match the selected environment and project".into()));
        }
        if ctx.linked_worktree_reviewer_requires_supplied_only
            && (request.target.provider_instance_id.is_none() || request.target.model.is_none() || requested_effort.is_none())
        {
            return Err(CapabilityError::IncompatibleReviewer("linked-worktree review requires an explicit provider, model and effort".into()));
        }

        // Check explicit provider/model target if specified (or required by supplied_only/reviewer).
        if let Some(instance_id) = &request.target.provider_instance_id {
            let Some(provider) = snapshot
                .providers
                .iter()
                .find(|p| p.provider_instance_id == *instance_id)
            else {
                return Ok(decision_v1(
                    "delegate_task",
                    CapabilityExposure::Exposed,
                    CapabilityEligibility::Ineligible,
                    CapabilityReadiness::Blocked,
                    CapabilityFreshness::Fresh,
                    CapabilityDecisionScope::Live,
                    Some("requested providerInstanceId is not available; substitution forbidden"),
                    Some("select_available_provider"),
                ));
            };
            if request.target.driver_kind.as_ref().is_some_and(|kind| kind != &provider.driver_kind) {
                return Err(CapabilityError::InvalidRequest("driver does not match the live provider".into()));
            }
            if !provider.is_selectable() {
                return Ok(decision_v1(
                    "delegate_task",
                    CapabilityExposure::Exposed,
                    CapabilityEligibility::Ineligible,
                    CapabilityReadiness::Blocked,
                    CapabilityFreshness::Fresh,
                    CapabilityDecisionScope::Live,
                    Some("requested providerInstanceId is disabled or unavailable"),
                    Some("enable_provider"),
                ));
            }
            if let Some(model_id) = &request.target.model {
                if provider.hidden_models.contains(model_id.as_str()) {
                    return Ok(decision_v1(
                        "delegate_task",
                        CapabilityExposure::Exposed,
                        CapabilityEligibility::Ineligible,
                        CapabilityReadiness::Blocked,
                        CapabilityFreshness::Fresh,
                        CapabilityDecisionScope::Live,
                        Some("requested model is hidden in project settings"),
                        Some("unhide_or_select_model"),
                    ));
                }
                let Some(model) = provider
                    .models
                    .iter()
                    .find(|m| m.slug == model_id.as_str())
                else {
                    return Ok(decision_v1(
                        "delegate_task",
                        CapabilityExposure::Exposed,
                        CapabilityEligibility::Ineligible,
                        CapabilityReadiness::Blocked,
                        CapabilityFreshness::Fresh,
                        CapabilityDecisionScope::Live,
                        Some("requested model is not advertised; substitution forbidden"),
                        Some("select_advertised_model"),
                    ));
                };

                let effort_str = requested_effort.map(WireEffortLevel::as_str);
                if ctx.linked_worktree_reviewer_requires_supplied_only
                    && request.isolation != DelegationIsolation::SuppliedOnly
                    && let Err(err) = verify_linked_worktree_reviewer_compatibility(
                        &snapshot, instance_id.as_str(), model_id.as_str(), effort_str.unwrap_or_default(), true,
                    )
                {
                    return Ok(decision_v1(
                        "delegate_task", CapabilityExposure::Exposed,
                        CapabilityEligibility::Ineligible, CapabilityReadiness::Blocked,
                        CapabilityFreshness::Fresh, CapabilityDecisionScope::Live,
                        Some(&err.to_string()), Some("select_compatible_reviewer"),
                    ));
                }

                match request.isolation {
                    DelegationIsolation::SuppliedOnly => {
                        let Some(eff) = effort_str else {
                            return Ok(decision_v1(
                                "delegate_task",
                                CapabilityExposure::Exposed,
                                CapabilityEligibility::Ineligible,
                                CapabilityReadiness::Blocked,
                                CapabilityFreshness::Fresh,
                                CapabilityDecisionScope::Live,
                                Some("supplied_only requires explicit wire effort"),
                                None,
                            ));
                        };
                        if let Err(err) = verify_linked_worktree_reviewer_compatibility(
                            &snapshot,
                            instance_id.as_str(),
                            model_id.as_str(),
                            eff,
                            true,
                        ) {
                            return Ok(decision_v1(
                                "delegate_task",
                                CapabilityExposure::Exposed,
                                CapabilityEligibility::Ineligible,
                                CapabilityReadiness::Blocked,
                                CapabilityFreshness::Fresh,
                                CapabilityDecisionScope::Live,
                                Some(&err.to_string()),
                                Some("commission_supplied_only_v1"),
                            ));
                        }
                    }
                    DelegationIsolation::ExistingWorktree => {
                        let Some(eff) = effort_str else {
                            return Ok(decision_v1(
                                "delegate_task",
                                CapabilityExposure::Exposed,
                                CapabilityEligibility::Ineligible,
                                CapabilityReadiness::Blocked,
                                CapabilityFreshness::Fresh,
                                CapabilityDecisionScope::Live,
                                Some("existing_worktree read_only requires explicit effort"),
                                None,
                            ));
                        };
                        if let Err(err) = verify_linked_worktree_reviewer_compatibility(
                            &snapshot,
                            instance_id.as_str(),
                            model_id.as_str(),
                            eff,
                            false,
                        ) {
                            return Ok(decision_v1(
                                "delegate_task",
                                CapabilityExposure::Exposed,
                                CapabilityEligibility::Ineligible,
                                CapabilityReadiness::Blocked,
                                CapabilityFreshness::Fresh,
                                CapabilityDecisionScope::Live,
                                Some(&err.to_string()),
                                Some("select_compatible_reviewer"),
                            ));
                        }
                        if let Some(wt_path) = &request.worktree_path {
                            let candidate = Path::new(wt_path.as_str());
                            if let Some(repo_root) = &snapshot.project_workspace_root
                                && crate::terminal::worktree::verify_registered_worktree(
                                    repo_root,
                                    candidate,
                                )
                                .is_err()
                            {
                                return Ok(decision_v1(
                                    "delegate_task",
                                    CapabilityExposure::Exposed,
                                    CapabilityEligibility::Ineligible,
                                    CapabilityReadiness::Blocked,
                                    CapabilityFreshness::Fresh,
                                    CapabilityDecisionScope::Live,
                                    Some("CHECKOUT_NOT_ADMITTED: worktreePath is not a registered worktree of the project"),
                                    Some("register_worktree"),
                                ));
                            }
                            if !snapshot.admitted_worktree_roots.is_empty() {
                                let admitted = std::fs::canonicalize(candidate).is_ok_and(|canon| {
                                    snapshot
                                        .admitted_worktree_roots
                                        .iter()
                                        .any(|root| canon.starts_with(root))
                                });
                                if !admitted {
                                    return Ok(decision_v1(
                                        "delegate_task",
                                        CapabilityExposure::Exposed,
                                        CapabilityEligibility::Ineligible,
                                        CapabilityReadiness::Blocked,
                                        CapabilityFreshness::Fresh,
                                        CapabilityDecisionScope::Live,
                                        Some("CHECKOUT_NOT_ADMITTED: worktreePath is outside admitted roots"),
                                        Some("select_admitted_worktree"),
                                    ));
                                }
                            }
                        }
                    }
                    DelegationIsolation::Shared | DelegationIsolation::Worktree => {
                        if request.write_scope.isolation == WriteScopeIsolation::ReadOnly {
                            let granted = model.read_only_delegation.as_ref().is_some_and(|ro| {
                                effort_str.is_none_or(|e| ro.efforts.iter().any(|g| g == e))
                            });
                            if !granted {
                                return Ok(decision_v1(
                                    "delegate_task",
                                    CapabilityExposure::Exposed,
                                    CapabilityEligibility::Ineligible,
                                    CapabilityReadiness::Blocked,
                                    CapabilityFreshness::Fresh,
                                    CapabilityDecisionScope::Live,
                                    Some("target lacks read_only delegation grant for requested effort"),
                                    None,
                                ));
                            }
                        } else if !request.write_scope.paths.is_empty() {
                            let granted = model.scoped_delegation.as_ref().is_some_and(|sc| {
                                effort_str.is_none_or(|e| sc.efforts.iter().any(|g| g == e))
                            });
                            if !granted {
                                return Ok(decision_v1(
                                    "delegate_task",
                                    CapabilityExposure::Exposed,
                                    CapabilityEligibility::Ineligible,
                                    CapabilityReadiness::Blocked,
                                    CapabilityFreshness::Fresh,
                                    CapabilityDecisionScope::Live,
                                    Some("target lacks scoped delegation grant for requested effort"),
                                    None,
                                ));
                            }
                        }
                    }
                }
            }
        }

        // Delegate read-only preflight check to PolicyCommissioningTrait and PolicySinkTrait.
        let commissioning_decision = self.commissioning.evaluate_preflight(request.clone()).await?;
        if !commissioning_decision.is_ready() {
            return Ok(commissioning_decision);
        }

        let policy_decision = self
            .policy_sink
            .evaluate_capability(PolicyCapabilityEvaluationRequest {
                operation: StrictSingleLineId::new("delegate_task").expect("valid op"),
                scope: CapabilityDecisionScope::Live,
                environment_id: request
                    .target
                    .environment_id
                    .clone()
                    .or_else(|| StrictSingleLineId::new(snapshot.environment_id.as_str()).ok()),
                project_id: StrictSingleLineId::new(ctx.project_id.as_str()).ok(),
                provider_instance_id: request
                    .target
                    .provider_instance_id
                    .as_ref()
                    .and_then(|id| StrictSingleLineId::new(id.as_str()).ok()),
                model: request.target.model.clone(),
            })
            .await?;

        Ok(policy_decision)
    }

    /// Dispatches a delegated task after ALWAYS re-resolving live policy & grants (never relying
    /// on cached `predicted` projections), persisting invocation + evidence CAS transitions
    /// `pending -> starting -> running` (or `denied_preflight` / `startup_failed`).
    pub async fn dispatch_with_live_reresolution(
        &self,
        repo: &InvocationRepository,
        runtime: &dyn ProviderRuntime,
        input: DispatchDelegationInput,
    ) -> Result<DispatchDelegationResult, CapabilityError> {
        let mut input = input;
        input.validate_and_resolve_target(&runtime.driver_kind())?;
        let request_hash = compute_dispatch_request_hash(&input);
        let requested_target = RequestedTargetV1 {
            version: TARGET_VERSION_V1,
            provider_instance_id: input.preflight.target.provider_instance_id.clone(),
            driver_kind: input.preflight.target.driver_kind.clone(),
            model: input.preflight.target.model.clone(),
            effort: input.preflight.target.effort,
            options: input.preflight.target.options.clone(),
            environment_id: Some(input.environment_id.clone()),
            project_id: Some(input.project_id.clone()),
        };

        // Always perform live re-resolution BEFORE creating a thread or spawning a worker.
        let decision = self
            .preflight_delegate_task(
                &input.preflight,
                &PreflightEvaluationContext {
                    project_id: ProjectId::from(input.project_id.clone()),
                    worker_profile: input.worker_profile,
                    linked_worktree_reviewer_requires_supplied_only: input
                        .linked_worktree_reviewer_requires_supplied_only,
                },
            )
            .await?;

        let reserved = repo
            .reserve_invocation(ReserveInvocationInput {
                environment_id: input.environment_id,
                project_id: input.project_id,
                scope: input.scope,
                request_id: input.request_id,
                request_hash,
                requested_target,
                created_at: input.now.clone(),
            })
            .await?;

        if reserved.replayed {
            return Ok(DispatchDelegationResult {
                invocation_id: reserved.invocation.invocation_id,
                evidence: reserved.evidence,
                turn_handle: None,
                decision,
            });
        }

        if !decision.is_ready() || decision.scope != CapabilityDecisionScope::Live {
            let reason = decision.reason.clone().or_else(|| {
                StrictNonEmptyString::new("live policy or grant preflight denied dispatch").ok()
            });
            let denied = repo
                .commit_terminal(TerminalCommitInput {
                    invocation_id: reserved.invocation.invocation_id.clone(),
                    attempt: reserved.evidence.attempt,
                    allowed_from_states: vec![ExecutionEvidenceState::Pending],
                    observed_target: None,
                    captured_packet_sha256: None,
                    outcome: ExecutionOutcome::DeniedPreflight,
                    reason,
                    completed_at: input.now,
                })
                .await?;
            return Ok(DispatchDelegationResult {
                invocation_id: reserved.invocation.invocation_id,
                evidence: denied,
                turn_handle: None,
                decision,
            });
        }

        let options = provider_options(&input.bound_target, &input.binding)?;
        let starting = repo
            .transition_to_starting(StartingTransitionInput {
                invocation_id: reserved.invocation.invocation_id.clone(),
                attempt: reserved.evidence.attempt,
                child_thread_id: input.child_thread_id.clone(),
                binding: input.binding,
                bound_target: input.bound_target.clone(),
                packet_sha256: None,
                updated_at: input.now.clone(),
            })
            .await?;

        let turn_req = ProviderTurnRequest {
            run_id: RunId::new(reserved.invocation.invocation_id.as_str()),
            workspace: input.workspace,
            provider_instance_id: input.bound_target.provider_instance_id.as_str().to_owned(),
            model: input.bound_target.model.as_str().to_owned(),
            prompt: input.prompt,
            options,
            resume_cursor: None,
        };

        match runtime.start_turn(turn_req).await {
            Ok(handle) => {
                let running = repo
                    .transition_to_running(
                        reserved.invocation.invocation_id.clone(),
                        starting.attempt,
                        input.now,
                    )
                    .await?;
                Ok(DispatchDelegationResult {
                    invocation_id: reserved.invocation.invocation_id,
                    evidence: running,
                    turn_handle: Some(handle),
                    decision,
                })
            }
            Err(err) => {
                let failed = repo
                    .commit_terminal(TerminalCommitInput {
                        invocation_id: reserved.invocation.invocation_id.clone(),
                        attempt: starting.attempt,
                        allowed_from_states: vec![ExecutionEvidenceState::Starting],
                        observed_target: None,
                        captured_packet_sha256: None,
                        outcome: ExecutionOutcome::StartupFailed,
                        reason: StrictNonEmptyString::new(err.to_string()).ok(),
                        completed_at: input.now,
                    })
                    .await?;
                Ok(DispatchDelegationResult {
                    invocation_id: reserved.invocation.invocation_id,
                    evidence: failed,
                    turn_handle: None,
                    decision,
                })
            }
        }
    }
}

impl DispatchDelegationInput {
    fn validate_and_resolve_target(&mut self, driver: &ProviderDriverKind) -> Result<(), CapabilityError> {
        let target = &mut self.preflight.target;
        let bound = &mut self.bound_target;
        let scope = &self.preflight.write_scope;
        let matches_checkout = |checkout: &canicode_protocol::primitives::CanonicalAbsPath| {
            self.workspace.effective_root() == std::path::Path::new(checkout.as_str())
                && self.preflight.worktree_path.as_ref().is_none_or(|path| path == checkout)
        };
        let scope_matches = match &self.binding {
            ExecutionBinding::SuppliedOnly { .. } => false,
            ExecutionBinding::Interactive => scope.isolation != WriteScopeIsolation::ReadOnly && scope.paths.is_empty(),
            ExecutionBinding::CheckoutReadOnly { checkout, .. } => scope.isolation == WriteScopeIsolation::ReadOnly && matches_checkout(checkout),
            ExecutionBinding::ScopedWrite { checkout, paths, .. } => scope.paths == *paths && matches_checkout(checkout),
        };
        if self.preflight.isolation == DelegationIsolation::SuppliedOnly || !scope_matches
            || self.workspace.project_id.as_str() != self.project_id.as_str()
        {
            return Err(CapabilityError::InvalidRequest("dispatch binding does not match checkout scope; supplied_only requires its own admission".into()));
        }
        self.binding.validate().map_err(|e| CapabilityError::InvalidRequest(e.into()))?;
        let requested_effort = target.resolved_effort().map_err(|e| CapabilityError::InvalidRequest(e.into()))?;
        let option_effort = bound.options.as_ref().map(|options| options.extract_effort()).transpose()
            .map_err(|e| CapabilityError::InvalidRequest(e.into()))?.flatten();
        if bound.version != TARGET_VERSION_V1
            || target.provider_instance_id.as_ref().is_some_and(|id| id != &bound.provider_instance_id)
            || target.model.as_ref().is_some_and(|model| model != &bound.model)
            || target.driver_kind.as_ref().is_some_and(|kind| kind != driver)
            || bound.driver_kind.as_ref().is_some_and(|kind| kind != driver)
            || target.environment_id.as_ref().is_some_and(|id| id.as_str() != self.environment_id.as_str())
            || target.options != bound.options
            || requested_effort.is_some_and(|effort| Some(effort) != bound.effort.or(option_effort))
            || option_effort.is_some_and(|effort| bound.effort.is_some_and(|other| other != effort))
        {
            return Err(CapabilityError::InvalidRequest("dispatch target conflicts with preflight".into()));
        }
        // Check the concrete selection against live grants even for an inherited target.
        bound.driver_kind = Some(driver.clone());
        bound.effort = bound.effort.or(option_effort);
        target.provider_instance_id = Some(bound.provider_instance_id.clone());
        target.driver_kind = Some(driver.clone());
        target.model = Some(bound.model.clone());
        target.effort = bound.effort;
        target.environment_id = Some(StrictSingleLineId::new(self.environment_id.as_str()).map_err(|e| CapabilityError::InvalidRequest(e.into()))?);
        Ok(())
    }
}

pub(super) fn provider_options(
    target: &BoundTargetV1,
    binding: &ExecutionBinding,
) -> Result<BTreeMap<String, serde_json::Value>, TraitError> {
    let mut options = BTreeMap::new();
    let encode_error = |e: serde_json::Error| TraitError::Internal(e.to_string());
    if let Some(selected) = &target.options {
        for option in &selected.0 {
            options.insert(option.id.as_str().to_owned(), serde_json::to_value(&option.value).map_err(encode_error)?);
        }
    }
    if let Some(effort) = target.effort {
        let key = if target.driver_kind.as_ref().is_some_and(|driver| driver.as_str() == "ohmypi") {
            "thinking"
        } else {
            "effort"
        };
        options.insert(key.to_owned(), effort.as_str().into());
    }
    options.insert("binding".to_owned(), serde_json::to_value(binding).map_err(encode_error)?);
    Ok(options)
}

fn compute_dispatch_request_hash(input: &DispatchDelegationInput) -> Sha256Hex {
    let mut hasher = Sha256::new();
    hasher.update(
        serde_json::to_vec(&input.preflight).expect("BodylessPreflightRequest serializes"),
    );
    hasher.update(b"\0");
    hasher.update(input.prompt.as_bytes());
    Sha256Hex::new(hex::encode(hasher.finalize())).expect("sha256 hex is valid")
}
