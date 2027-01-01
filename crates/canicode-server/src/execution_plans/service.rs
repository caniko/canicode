#![forbid(unsafe_code)]

//! `ExecutionPlansService` implementing all 8 `executionPlans.*` entrypoints with
//! method-metrics-only tracing spans (zero raw plan Markdown, owned file paths, or handoff text
//! in traces), stale-resolution guards, 512 KiB pre-hash limit, `NOT EXISTS` run-guarded delete,
//! and read-only `commissioning` delegation to `PolicyCommissioningTrait`.

use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use canicode_plan::{
    CompileTarget, PLAN_LIMITS, SourcePlan, resolve_routes, validate_plan_source_bytes,
};
use canicode_protocol::execution_plans::{
    BUILTIN_MODEL_ROLES, BindingCheckResult, BudgetConfig, ExecutionPlanStaleResolutionError,
    ExecutionPlanStaleResolutionReason, ExecutionPlansCheckInput, ExecutionPlansCheckResult,
    ExecutionPlansCommissioningInput, ExecutionPlansCommissioningResult, ExecutionPlansContextInput,
    ExecutionPlansContextResult, ExecutionPlansDeleteInput, ExecutionPlansDeleteResult,
    ExecutionPlansGetInput, ExecutionPlansGetResult, ExecutionPlansListInput,
    ExecutionPlansListResult, ExecutionPlansPrepareInput, ExecutionPlansPrepareResult,
    ExecutionPlansSetDefaultsInput, ExecutionPlansSetDefaultsResult, HANDOFF_MAX_WORDS,
    ModelRoleAssignment, ModelRoleAssignmentSource, ParseDiagnostic, ParseDiagnosticCode,
    ParseDiagnosticSeverity, PlanningPromptConfig, PreparedPlan, ReviewPolicy, ThreadBindings,
};
use canicode_protocol::primitives::{
    EnvironmentId, IsoDateTime, ModelRoleId, PlanId, PlanThreadId, PositiveInt,
    ProjectId as ProtocolProjectId, ProviderOptionSelection, ProviderOptionSelectionValue,
    ProviderOptionSelections,
};
use chrono::Utc;
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::sync::Mutex;
use tracing::Instrument;
use uuid::Uuid;

use crate::execution_plans::convert::{
    plan_assignment_to_proto, plan_compiled_to_proto, plan_diagnostic_to_proto,
    plan_graph_to_proto, proto_routing_to_plan,
};
use crate::execution_plans::repository::{
    ExecutionPlanConflictReason, ExecutionPlansRepoError, ExecutionPlansRepository,
};
use crate::execution_plans::routing::{ExecutionPlanRouting, RoutingError, policy_role_for};
use crate::traits::{PolicyCommissioningTrait, ProjectId, TraitError, WorkspaceHandle};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProjectRecord {
    pub project_id: ProtocolProjectId,
    pub workspace_root: PathBuf,
    pub deleted_at: Option<IsoDateTime>,
}

/// Read-only project lookup decoupled from T3-chat projection structs.
#[async_trait]
pub trait ProjectLookup: Send + Sync {
    async fn get_project(
        &self,
        project_id: &ProtocolProjectId,
    ) -> Result<Option<ProjectRecord>, TraitError>;
}

/// Per-project async serialization lock preventing concurrent write races across
/// `prepare`, `delete`, `setDefaults`, and project deletion.
#[derive(Default)]
pub struct ProjectWriteLocks {
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl ProjectWriteLocks {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn lock_for(&self, project_id: &str) -> Arc<Mutex<()>> {
        let mut guard = self.locks.lock().await;
        Arc::clone(
            guard
                .entry(project_id.to_owned())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }
}

#[derive(Debug, Error)]
pub enum ExecutionPlansError {
    #[error("project not found: {0}")]
    ProjectNotFound(String),
    #[error("invalid execution plan request: {0}")]
    Invalid(String),
    #[error("stale execution plan resolution: {0:?}")]
    StaleResolution(ExecutionPlanStaleResolutionError),
    #[error("execution plan conflict: {0:?}")]
    Conflict(ExecutionPlanConflictReason),
    #[error("routing error: {0}")]
    Routing(#[from] RoutingError),
    #[error("repository error: {0}")]
    Repo(#[from] ExecutionPlansRepoError),
    #[error("trait error: {0}")]
    Trait(#[from] TraitError),
    #[error("internal error: {0}")]
    Internal(String),
}

fn stale_error(
    reason: ExecutionPlanStaleResolutionReason,
    roles_revision: u64,
    policy_snapshot: Option<&str>,
) -> ExecutionPlansError {
    let detail = serde_json::json!({
        "rolesRevision": roles_revision,
        "policySnapshot": policy_snapshot,
    })
    .to_string();
    ExecutionPlansError::StaleResolution(
        ExecutionPlanStaleResolutionError::ExecutionPlanStaleResolutionError { reason, detail },
    )
}

fn now_iso() -> IsoDateTime {
    IsoDateTime::new(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .expect("RFC3339 timestamp is valid IsoDateTime")
}

/// Service implementing all 8 `executionPlans.*` operations over `traits.rs` and `Storage`.
///
/// Method-metrics-only tracing spans:
/// - `executionPlans.context`
/// - `executionPlans.list`
/// - `executionPlans.get`
/// - `executionPlans.check`
/// - `executionPlans.prepare`
/// - `executionPlans.delete`
/// - `executionPlans.setDefaults`
/// - `executionPlans.commissioning`
pub struct ExecutionPlansService {
    environment_id: EnvironmentId,
    projects: Arc<dyn ProjectLookup>,
    write_locks: Arc<ProjectWriteLocks>,
    repo: ExecutionPlansRepository,
    routing: Arc<ExecutionPlanRouting>,
    commissioning: Arc<dyn PolicyCommissioningTrait>,
}

impl ExecutionPlansService {
    pub fn new(
        environment_id: EnvironmentId,
        projects: Arc<dyn ProjectLookup>,
        repo: ExecutionPlansRepository,
        routing: Arc<ExecutionPlanRouting>,
        commissioning: Arc<dyn PolicyCommissioningTrait>,
    ) -> Self {
        Self {
            environment_id,
            projects,
            write_locks: Arc::new(ProjectWriteLocks::new()),
            repo,
            routing,
            commissioning,
        }
    }

    pub fn with_write_locks(mut self, locks: Arc<ProjectWriteLocks>) -> Self {
        self.write_locks = locks;
        self
    }

    pub fn repository(&self) -> &ExecutionPlansRepository {
        &self.repo
    }

    pub fn routing(&self) -> &ExecutionPlanRouting {
        &self.routing
    }

    async fn active_project(
        &self,
        project_id: &ProtocolProjectId,
    ) -> Result<ProjectRecord, ExecutionPlansError> {
        let proj = self.projects.get_project(project_id).await?;
        match proj {
            Some(p) if p.deleted_at.is_none() => Ok(p),
            _ => Err(ExecutionPlansError::ProjectNotFound(
                project_id.as_str().to_owned(),
            )),
        }
    }

    async fn resolve_plan(
        &self,
        project_id: &ProtocolProjectId,
        source: &str,
    ) -> Result<ResolvedPlan, ExecutionPlansError> {
        let live_routing = self.routing.build_routing_context(project_id).await?;
        let plan_ctx = proto_routing_to_plan(&live_routing);
        let source_plan = SourcePlan::parse(source, &plan_ctx);
        let parsed = source_plan.graph();

        let mut proposed = Vec::with_capacity(parsed.routes.len());
        for (thread_id, route) in &parsed.routes {
            if let (Ok(tid), Ok(run), Ok(review)) = (
                PlanThreadId::new(thread_id.clone()),
                plan_assignment_to_proto(&route.run),
                plan_assignment_to_proto(&route.review),
            ) {
                proposed.push(BindingCheckResult {
                    thread_id: tid,
                    run,
                    review,
                });
            }
        }
        let checked = self.routing.check_bindings(project_id, &proposed).await?;
        let policy_snapshot = if proposed.is_empty() {
            live_routing.policy_snapshot.clone()
        } else {
            checked.policy_snapshot.clone()
        };
        let policy_changed = policy_snapshot != live_routing.policy_snapshot;
        let mut diagnostics: Vec<ParseDiagnostic> = parsed
            .diagnostics
            .iter()
            .map(plan_diagnostic_to_proto)
            .collect();
        diagnostics.extend(checked.diagnostics);

        Ok(ResolvedPlan {
            source_plan,
            diagnostics,
            bindings: checked.results,
            roles_revision: live_routing.roles_revision,
            policy_snapshot,
            policy_changed,
        })
    }

    /// 1. `executionPlans.context`
    pub async fn context(
        &self,
        input: ExecutionPlansContextInput,
    ) -> Result<ExecutionPlansContextResult, ExecutionPlansError> {
        let span = tracing::info_span!(
            "executionPlans.context",
            rpc.method = "executionPlans.context",
            outcome = tracing::field::Empty,
            catalog_count = tracing::field::Empty,
        );
        let res = self.context_inner(input).instrument(span.clone()).await;
        match &res {
            Ok(out) => {
                span.record("outcome", "ok");
                span.record("catalog_count", out.routing.catalog.len() as u64);
            }
            Err(_) => {
                span.record("outcome", "error");
            }
        }
        res
    }

    async fn context_inner(
        &self,
        input: ExecutionPlansContextInput,
    ) -> Result<ExecutionPlansContextResult, ExecutionPlansError> {
        self.active_project(&input.project_id).await?;
        let live = self.routing.build_routing_context(&input.project_id).await?;
        let mut role_set = BTreeSet::new();
        let mut roles = Vec::new();
        for role in BUILTIN_MODEL_ROLES {
            if role_set.insert(role.to_owned()) {
                roles.push(ModelRoleId::new(role).expect("builtin role valid"));
            }
        }
        for pin in &live.defaults.0 {
            if role_set.insert(pin.role.as_str().to_owned()) {
                roles.push(pin.role.clone());
            }
        }
        Ok(ExecutionPlansContextResult {
            environment_id: self.environment_id.clone(),
            routing: live,
            planning_prompt: PlanningPromptConfig {
                roles,
                budget: BudgetConfig::DEFAULT,
                review_policy: ReviewPolicy::v1(),
                handoff_max_words: HANDOFF_MAX_WORDS,
            },
        })
    }

    /// 2. `executionPlans.list`
    pub async fn list(
        &self,
        input: ExecutionPlansListInput,
    ) -> Result<ExecutionPlansListResult, ExecutionPlansError> {
        let span = tracing::info_span!(
            "executionPlans.list",
            rpc.method = "executionPlans.list",
            outcome = tracing::field::Empty,
            page_count = tracing::field::Empty,
        );
        let res = async {
            self.active_project(&input.project_id).await?;
            self.repo.list_prepared(input).await.map_err(ExecutionPlansError::from)
        }.instrument(span.clone()).await;
        match &res {
            Ok(out) => {
                span.record("outcome", "ok");
                span.record("page_count", out.plans.len() as u64);
            }
            Err(_) => {
                span.record("outcome", "error");
            }
        }
        res
    }

    /// 3. `executionPlans.get`
    pub async fn get(
        &self,
        input: ExecutionPlansGetInput,
    ) -> Result<ExecutionPlansGetResult, ExecutionPlansError> {
        let span = tracing::info_span!(
            "executionPlans.get",
            rpc.method = "executionPlans.get",
            outcome = tracing::field::Empty,
            found = tracing::field::Empty,
        );
        let plan = async {
            self.active_project(&input.project_id).await?;
            self.repo.get_prepared(&input.project_id, &input.plan_id).await.map_err(ExecutionPlansError::from)
        }.instrument(span.clone()).await?;
        span.record("outcome", "ok");
        span.record("found", plan.is_some());
        Ok(ExecutionPlansGetResult { plan })
    }

    /// 4. `executionPlans.check`
    pub async fn check(
        &self,
        input: ExecutionPlansCheckInput,
    ) -> Result<ExecutionPlansCheckResult, ExecutionPlansError> {
        let span = tracing::info_span!(
            "executionPlans.check",
            rpc.method = "executionPlans.check",
            outcome = tracing::field::Empty,
            source_bytes = input.source.len() as u64,
            diagnostic_count = tracing::field::Empty,
            binding_count = tracing::field::Empty,
        );
        let res = self.check_inner(input).instrument(span.clone()).await;
        match &res {
            Ok(out) => {
                span.record("outcome", "ok");
                span.record("diagnostic_count", out.diagnostics.len() as u64);
                span.record("binding_count", out.bindings.0.len() as u64);
            }
            Err(_) => {
                span.record("outcome", "error");
            }
        }
        res
    }

    async fn check_inner(
        &self,
        input: ExecutionPlansCheckInput,
    ) -> Result<ExecutionPlansCheckResult, ExecutionPlansError> {
        self.active_project(&input.project_id).await?;
        let mut resolved = self.resolve_plan(&input.project_id, &input.source).await?;
        if resolved.policy_changed {
            resolved.bindings.clear();
            if !resolved
                .diagnostics
                .iter()
                .any(|d| d.severity == ParseDiagnosticSeverity::Error)
            {
                resolved.diagnostics.push(ParseDiagnostic {
                    code: ParseDiagnosticCode::Policy,
                    severity: ParseDiagnosticSeverity::Error,
                    line: PositiveInt::new(1).expect("1 > 0"),
                    column: PositiveInt::new(1).expect("1 > 0"),
                    thread_id: None,
                    related_ids: None,
                    field: None,
                    message: "Policy changed while the plan was being checked.".to_owned(),
                    fix: "Check the plan again against the current policy.".to_owned(),
                });
            }
        }
        let graph = plan_graph_to_proto(resolved.source_plan.graph()).ok();
        Ok(ExecutionPlansCheckResult {
            graph,
            diagnostics: resolved.diagnostics,
            bindings: ThreadBindings(resolved.bindings),
            roles_revision: resolved.roles_revision,
            policy_snapshot: resolved.policy_snapshot,
        })
    }

    /// 5. `executionPlans.prepare`
    pub async fn prepare(
        &self,
        input: ExecutionPlansPrepareInput,
    ) -> Result<ExecutionPlansPrepareResult, ExecutionPlansError> {
        let span = tracing::info_span!(
            "executionPlans.prepare",
            rpc.method = "executionPlans.prepare",
            outcome = tracing::field::Empty,
            source_bytes = input.source.len() as u64,
            diagnostic_count = tracing::field::Empty,
            prepared = tracing::field::Empty,
        );
        let res = self.prepare_inner(input).instrument(span.clone()).await;
        match &res {
            Ok(out) => {
                span.record("outcome", "ok");
                span.record("diagnostic_count", out.diagnostics.len() as u64);
                span.record("prepared", out.plan.is_some());
            }
            Err(_) => {
                span.record("outcome", "error");
            }
        }
        res
    }

    async fn prepare_inner(
        &self,
        input: ExecutionPlansPrepareInput,
    ) -> Result<ExecutionPlansPrepareResult, ExecutionPlansError> {
        self.active_project(&input.project_id).await?;

        // Enforce 524,288 UTF-8 byte ceiling BEFORE hashing or parsing.
        if let Err(limit_diag) = validate_plan_source_bytes(&input.source) {
            return Ok(ExecutionPlansPrepareResult {
                plan: None,
                diagnostics: vec![plan_diagnostic_to_proto(&limit_diag)],
            });
        }
        debug_assert!(input.source.len() <= PLAN_LIMITS.max_bytes);

        let encoded = serde_json::to_vec(&input)
            .map_err(|e| ExecutionPlansError::Internal(e.to_string()))?;
        let request_hash = hex::encode(Sha256::digest(&encoded));

        // Replay committed idempotent request before live resolution.
        if let Some((plan_id, existing_hash, deleted_at)) = self
            .repo
            .find_by_request_id(&input.project_id, input.request_id.as_str())
            .await?
        {
            if deleted_at.is_some() {
                return Err(ExecutionPlansError::Conflict(
                    ExecutionPlanConflictReason::Deleted,
                ));
            }
            if existing_hash != request_hash {
                return Err(ExecutionPlansError::Conflict(
                    ExecutionPlanConflictReason::RequestHash,
                ));
            }
            let Some(plan) = self.repo.get_prepared(&input.project_id, &plan_id).await? else {
                return Err(ExecutionPlansError::Conflict(
                    ExecutionPlanConflictReason::Deleted,
                ));
            };
            return Ok(ExecutionPlansPrepareResult {
                plan: Some(plan),
                diagnostics: Vec::new(),
            });
        }

        let live = self.resolve_plan(&input.project_id, &input.source).await?;
        if live.roles_revision != input.expected_roles_revision {
            return Err(stale_error(
                ExecutionPlanStaleResolutionReason::RolesRevision,
                live.roles_revision,
                live.policy_snapshot.as_deref(),
            ));
        }
        if live.policy_changed || live.policy_snapshot != input.expected_policy_snapshot {
            return Err(stale_error(
                ExecutionPlanStaleResolutionReason::PolicySnapshot,
                live.roles_revision,
                live.policy_snapshot.as_deref(),
            ));
        }
        let expected_map: HashMap<&str, &BindingCheckResult> = input
            .expected_bindings
            .0
            .iter()
            .map(|b| (b.thread_id.as_str(), b))
            .collect();
        if expected_map.len() != live.bindings.len()
            || expected_map.len() != input.expected_bindings.0.len()
        {
            return Err(stale_error(
                ExecutionPlanStaleResolutionReason::Bindings,
                live.roles_revision,
                live.policy_snapshot.as_deref(),
            ));
        }
        for binding in &live.bindings {
            if expected_map.get(binding.thread_id.as_str()) != Some(&binding) {
                return Err(stale_error(
                    ExecutionPlanStaleResolutionReason::Bindings,
                    live.roles_revision,
                    live.policy_snapshot.as_deref(),
                ));
            }
        }
        if live
            .diagnostics
            .iter()
            .any(|d| d.severity == ParseDiagnosticSeverity::Error)
        {
            return Ok(ExecutionPlansPrepareResult {
                plan: None,
                diagnostics: live.diagnostics,
            });
        }
        if live.bindings.len() != live.source_plan.graph().document.threads.len() {
            return Err(stale_error(
                ExecutionPlanStaleResolutionReason::Bindings,
                live.roles_revision,
                live.policy_snapshot.as_deref(),
            ));
        }

        // Re-check workspace-sourced bindings in case project default drifted during policy I/O.
        let mut workspace_default = None;
        if live.bindings.iter().any(|b| {
            b.run.source == ModelRoleAssignmentSource::Workspace
                || b.review.source == ModelRoleAssignmentSource::Workspace
        }) {
            let current = self.routing.build_routing_context(&input.project_id).await?;
            workspace_default = current.project_default.clone();
            if current.roles_revision != live.roles_revision {
                return Err(stale_error(
                    ExecutionPlanStaleResolutionReason::RolesRevision,
                    current.roles_revision,
                    current.policy_snapshot.as_deref(),
                ));
            }
            if current.policy_snapshot != live.policy_snapshot {
                return Err(stale_error(
                    ExecutionPlanStaleResolutionReason::PolicySnapshot,
                    current.roles_revision,
                    current.policy_snapshot.as_deref(),
                ));
            }
            let plan_ctx = proto_routing_to_plan(&current);
            let rerouted = resolve_routes(&live.source_plan.graph().document, &plan_ctx);
            for binding in &live.bindings {
                let Some(route) = rerouted.routes.get(binding.thread_id.as_str()) else {
                    return Err(stale_error(
                        ExecutionPlanStaleResolutionReason::Bindings,
                        current.roles_revision,
                        current.policy_snapshot.as_deref(),
                    ));
                };
                let rebuilt = (
                    plan_assignment_to_proto(&route.run),
                    plan_assignment_to_proto(&route.review),
                );
                let Ok((run, review)) = (match rebuilt {
                    (Ok(r), Ok(v)) => Ok((r, v)),
                    _ => Err(()),
                }) else {
                    return Err(stale_error(
                        ExecutionPlanStaleResolutionReason::Bindings,
                        current.roles_revision,
                        current.policy_snapshot.as_deref(),
                    ));
                };
                if run != binding.run || review != binding.review {
                    return Err(stale_error(
                        ExecutionPlanStaleResolutionReason::Bindings,
                        current.roles_revision,
                        current.policy_snapshot.as_deref(),
                    ));
                }
            }
        }

        let compiled_plan = match live.source_plan.compile_for_storage(&CompileTarget {
            environment_id: self.environment_id.as_str().to_owned(),
            project_id: input.project_id.as_str().to_owned(),
            roles_revision: live.roles_revision as i64,
            policy_snapshot: live.policy_snapshot.clone(),
        }) {
            Ok(c) => plan_compiled_to_proto(&c).map_err(ExecutionPlansError::Internal)?,
            Err(diags) => {
                return Ok(ExecutionPlansPrepareResult {
                    plan: None,
                    diagnostics: diags.iter().map(plan_diagnostic_to_proto).collect(),
                });
            }
        };

        let prepared = PreparedPlan {
            plan_id: PlanId::new(Uuid::new_v4().to_string()).expect("uuid valid PlanId"),
            created_at: now_iso(),
            source_thread_id: input.source_thread_id,
            source: input.source,
            compiled: compiled_plan,
        };

        let lock = self.write_locks.lock_for(input.project_id.as_str()).await;
        let _guard = lock.lock().await;
        self.active_project(&input.project_id).await?;
        if let Some(expected_ws_default) = workspace_default {
            let latest_default = self.routing.get_project_default(&input.project_id).await?;
            if latest_default.as_ref() != Some(&expected_ws_default) {
                return Err(stale_error(
                    ExecutionPlanStaleResolutionReason::Bindings,
                    live.roles_revision,
                    live.policy_snapshot.as_deref(),
                ));
            }
        }

        match self
            .repo
            .insert_prepared_idempotent(
                input.project_id.clone(),
                input.request_id.as_str().to_owned(),
                request_hash,
                live.roles_revision,
                prepared,
            )
            .await
        {
            Ok(plan) => Ok(ExecutionPlansPrepareResult {
                plan: Some(plan),
                diagnostics: Vec::new(),
            }),
            Err(ExecutionPlansRepoError::Conflict(ExecutionPlanConflictReason::RolesRevision)) => {
                let updated = self.routing.build_routing_context(&input.project_id).await?;
                Err(stale_error(
                    ExecutionPlanStaleResolutionReason::RolesRevision,
                    updated.roles_revision,
                    updated.policy_snapshot.as_deref(),
                ))
            }
            Err(ExecutionPlansRepoError::Conflict(reason)) => {
                Err(ExecutionPlansError::Conflict(reason))
            }
            Err(err) => Err(ExecutionPlansError::Repo(err)),
        }
    }

    /// 6. `executionPlans.delete` (guarded by `NOT EXISTS` active/existing `execution_runs`).
    pub async fn delete(
        &self,
        input: ExecutionPlansDeleteInput,
    ) -> Result<ExecutionPlansDeleteResult, ExecutionPlansError> {
        let span = tracing::info_span!(
            "executionPlans.delete",
            rpc.method = "executionPlans.delete",
            outcome = tracing::field::Empty,
            deleted = tracing::field::Empty,
        );
        let deleted = async {
            let lock = self.write_locks.lock_for(input.project_id.as_str()).await;
            let _guard = lock.lock().await;
            self.active_project(&input.project_id).await?;
            self.repo.delete_prepared(&input.project_id, &input.plan_id, &now_iso()).await.map_err(ExecutionPlansError::from)
        }.instrument(span.clone()).await?;
        span.record("outcome", "ok");
        span.record("deleted", deleted);
        Ok(ExecutionPlansDeleteResult { deleted })
    }

    /// 7. `executionPlans.setDefaults`
    pub async fn set_defaults(
        &self,
        input: ExecutionPlansSetDefaultsInput,
    ) -> Result<ExecutionPlansSetDefaultsResult, ExecutionPlansError> {
        let span = tracing::info_span!(
            "executionPlans.setDefaults",
            rpc.method = "executionPlans.setDefaults",
            outcome = tracing::field::Empty,
            pin_count = input.defaults.0.len() as u64,
            roles_revision = tracing::field::Empty,
        );
        let res = self.set_defaults_inner(input).instrument(span.clone()).await;
        match &res {
            Ok(out) => {
                span.record("outcome", "ok");
                span.record("roles_revision", out.roles_revision);
            }
            Err(_) => {
                span.record("outcome", "error");
            }
        }
        res
    }

    async fn set_defaults_inner(
        &self,
        input: ExecutionPlansSetDefaultsInput,
    ) -> Result<ExecutionPlansSetDefaultsResult, ExecutionPlansError> {
        self.active_project(&input.project_id).await?;
        if !input.defaults.0.is_empty() {
            let live = self.routing.build_routing_context(&input.project_id).await?;
            let policy_required = live.policy_required.unwrap_or(false);
            let mut runs: Vec<ModelRoleAssignment> = Vec::new();
            let mut reviews: Vec<ModelRoleAssignment> = Vec::new();

            for pin in &input.defaults.0 {
                let (ref instance_id, ref model, ref effort) = pin.pin;
                let entry = live
                    .catalog
                    .iter()
                    .find(|m| &m.instance_id == instance_id && &m.model == model);
                let is_review =
                    policy_role_for(pin.role.as_str()) == crate::execution_plans::routing::PolicyRouteRole::Reviewer;
                let allowed_efforts = entry.and_then(|e| {
                    if is_review {
                        e.review_efforts.as_ref()
                    } else {
                        e.efforts.as_ref()
                    }
                });
                let effort_ok = allowed_efforts
                    .is_some_and(|list| list.iter().any(|item| item == effort));
                let option_id = entry.and_then(|e| e.option_id.as_ref());
                if entry.is_none()
                    || option_id.is_none()
                    || !effort_ok
                    || (policy_required && effort.as_str() == "auto")
                {
                    return Err(ExecutionPlansError::Invalid(format!(
                        "{}/{} at {} is not available for {}.",
                        instance_id.as_str(),
                        model.as_str(),
                        effort.as_str(),
                        pin.role.as_str()
                    )));
                }
                let assignment = ModelRoleAssignment {
                    role: pin.role.clone(),
                    source: ModelRoleAssignmentSource::Workspace,
                    effort: effort.clone(),
                    fresh_context: true,
                    selection: canicode_protocol::primitives::ModelSelection {
                        instance_id: instance_id.clone(),
                        model: model.clone(),
                        options: Some(ProviderOptionSelections(vec![ProviderOptionSelection {
                            id: option_id.expect("option_id checked").clone(),
                            value: ProviderOptionSelectionValue::String(effort.clone()),
                        }])),
                    },
                };
                if is_review {
                    reviews.push(assignment);
                } else {
                    runs.push(assignment);
                }
            }

            let count = runs.len().max(reviews.len());
            let mut bindings = Vec::with_capacity(count);
            for i in 0..count {
                let run = runs
                    .get(i)
                    .or_else(|| runs.first())
                    .or_else(|| reviews.get(i))
                    .expect("non-empty defaults")
                    .clone();
                let review = reviews
                    .get(i)
                    .or_else(|| reviews.first())
                    .or_else(|| runs.get(i))
                    .expect("non-empty defaults")
                    .clone();
                bindings.push(BindingCheckResult {
                    thread_id: PlanThreadId::new(format!("T{i}")).expect("valid synthetic id"),
                    run,
                    review,
                });
            }
            let checked = self
                .routing
                .check_bindings(&input.project_id, &bindings)
                .await?;
            if let Some(invalid) = checked.diagnostics.iter().find(|issue| {
                issue.severity == ParseDiagnosticSeverity::Error
                    && (!runs.is_empty() || issue.field.as_deref() != Some("runModel"))
                    && (!reviews.is_empty() || issue.field.as_deref() != Some("reviewModel"))
            }) {
                return Err(ExecutionPlansError::Invalid(invalid.message.clone()));
            }
            if live.policy_snapshot != checked.policy_snapshot {
                return Err(stale_error(
                    ExecutionPlanStaleResolutionReason::PolicySnapshot,
                    live.roles_revision,
                    checked.policy_snapshot.as_deref(),
                ));
            }
        }

        let lock = self.write_locks.lock_for(input.project_id.as_str()).await;
        let _guard = lock.lock().await;
        self.active_project(&input.project_id).await?;
        self.repo
            .set_role_defaults_cas(
                &input.project_id,
                input.expected_revision,
                input.defaults,
                &now_iso(),
            )
            .await
            .map_err(|err| match err {
                ExecutionPlansRepoError::Conflict(reason) => ExecutionPlansError::Conflict(reason),
                other => ExecutionPlansError::Repo(other),
            })
    }

    /// 8. `executionPlans.commissioning` — delegates strictly read-only to
    /// `PolicyCommissioningTrait::commissioning_report`.
    pub async fn commissioning(
        &self,
        input: ExecutionPlansCommissioningInput,
    ) -> Result<ExecutionPlansCommissioningResult, ExecutionPlansError> {
        let span = tracing::info_span!(
            "executionPlans.commissioning",
            rpc.method = "executionPlans.commissioning",
            outcome = tracing::field::Empty,
            commissioned = tracing::field::Empty,
        );
        let res = async {
            let project = self.active_project(&input.project_id).await?;
            let pid = ProjectId::from(input.project_id);
            let workspace = WorkspaceHandle::new(pid.clone(), project.workspace_root);
            self.commissioning.commissioning_report(&pid, &workspace).await.map_err(ExecutionPlansError::Trait)
        }.instrument(span.clone()).await;
        match &res {
            Ok(report) => {
                span.record("outcome", "ok");
                span.record("commissioned", report.commissioned);
            }
            Err(_) => {
                span.record("outcome", "error");
            }
        }
        res
    }
}

struct ResolvedPlan {
    source_plan: SourcePlan,
    diagnostics: Vec<ParseDiagnostic>,
    bindings: Vec<BindingCheckResult>,
    roles_revision: u64,
    policy_snapshot: Option<String>,
    policy_changed: bool,
}
