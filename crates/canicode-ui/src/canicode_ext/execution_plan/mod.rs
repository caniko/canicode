//! `/execution-plans` studio view-models, canvas/inspector/roles/readiness/prepared-plans/source
//! state, read-only commissioning banner, coalescing off-thread worker, and Run Drawer.

pub mod external_gate_dialog;
pub mod graph_canvas;
pub mod graph_layout;
pub mod import_store;
pub mod layout;
mod receipt_view;
pub mod run_drawer;
pub mod thread_inspector;
pub mod worker;

use std::collections::BTreeSet;

use canicode_plan::{
    BUILTIN_MODEL_ROLES, DiagnosticSeverity, ModelRoleId, ParseDiagnostic, Pin, PlanThreadId,
    RoutingContext,
};
use canicode_protocol::execution_plans::{
    ExecutionPlansSetDefaultsInput, ModelRolePin as WireModelRolePin, ModelRolePins,
    PolicyCommissioningReport, PreparedPlanSummary,
};
use canicode_protocol::primitives::{
    EnvironmentId, ModelRoleId as WireModelRoleId, PlanId, ProjectId, ProviderInstanceId,
    TrimmedNonEmptyString,
};
use canicode_protocol::rpc::ServerConfig;
use serde::{Deserialize, Serialize};

use crate::canicode_ext::i18n::{Locale, MessageKey, translate};

pub use external_gate_dialog::ExternalGateDialog;
pub use graph_canvas::{ExecutionGraphCanvas, GraphCanvasEvent, Viewport};
pub use graph_layout::{GraphLayout, NodeStatus};
pub use import_store::{
    PlanImportStore, STAGED_PLAN_IMPORT_TTL_MS, StagedPlanImport, is_opaque_import_token,
};
pub use layout::{GraphBounds, GraphViewModel, LayoutCard, LayoutLane, LayoutLink, Orientation};
pub use run_drawer::{
    ExecutionAction, ExecutionCommand, ExecutionPlan, ExecutionRunDrawerState, ExecutionSession,
    ExecutionSocket, ExecutionUpdate, HistoryFormat, RunDrawerControls, RunNodeRowView,
    TokenBudgetBand,
};
pub use thread_inspector::{
    InspectorAction, InspectorEvidence, InspectorRow, InspectorSection, RowKind, ThreadInspectorView,
};
pub use worker::{
    OffThreadPlanWorker, PLAN_TYPING_DEBOUNCE_MS, PlanDraftCoordinator, PlanDraftSnapshot,
    PlanEdit, PlanPreview, PlanWorkerKey, PlanWorkerProcessor, PlanWorkerRequest,
    PlanWorkerResponse, ResponseOutcome, ThreadAssignments, ThreadInspectorPatch,
};

impl GraphCanvasEvent {
    pub fn execution_action(&self) -> Option<ExecutionAction> {
        match self {
            Self::SelectThread(id) => canicode_protocol::primitives::PlanThreadId::new(id)
                .ok()
                .map(ExecutionAction::SelectThread),
            Self::SelectExternalGate(id) => Some(ExecutionAction::SelectGate(id.clone())),
            // pointer_up already changed the layout.
            Self::TogglePhaseCollapse(_) => None,
        }
    }
}

/// Server capability flags governing graceful bridge-vs-Rust degradation.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionPlanCapabilities {
    pub execution_plans_v1: bool,
    pub execution_runs_v1: bool,
}

impl ExecutionPlanCapabilities {
    pub fn from_server_config(config: Option<&ServerConfig>) -> Self {
        Self {
            execution_plans_v1: config.and_then(|c| c.execution_plans_v1) == Some(true),
            execution_runs_v1: config.and_then(|c| c.execution_runs_v1) == Some(true),
        }
    }
}

/// Active tab/mode inside `/execution-plans` studio.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StudioPane {
    #[default]
    Canvas,
    Source,
    Roles,
    PreparedPlans,
}

/// Readiness evaluation inputs mirroring `apps/web/src/components/executionPlan/ReadinessBar.tsx`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessInput {
    pub parse_pending: bool,
    pub check_pending: bool,
    pub stale: bool,
    pub inspector_dirty: bool,
    pub connected: bool,
    pub can_operate: bool,
}

/// Derived Readiness Bar view model.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessBarModel {
    pub local_preview_only: bool,
    pub local_preview_banner: Option<String>,
    pub can_prepare: bool,
    pub blocked_reason: Option<String>,
    pub error_count: usize,
    pub warning_count: usize,
    pub can_refresh_summary: bool,
    pub diagnostics: Vec<ParseDiagnostic>,
}

/// Read-only commissioning status banner derived from `executionPlans.commissioning`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommissioningBannerModel {
    pub visible: bool,
    pub read_only: bool,
    pub title: String,
    pub status_label: String,
    pub policy_pack_id: Option<String>,
    pub routing_mode: Option<String>,
    pub commissioned: bool,
    pub enabled: bool,
    pub model_slug_mismatches: Vec<String>,
    pub read_only_profile_available: bool,
    pub read_only_profile_model: Option<String>,
    pub read_only_profile_reason: Option<String>,
    pub scoped_profile_available: bool,
    pub scoped_profile_model: Option<String>,
    pub scoped_profile_reason: Option<String>,
}

impl CommissioningBannerModel {
    pub fn from_report(report: Option<&PolicyCommissioningReport>, locale: Locale) -> Self {
        let Some(report) = report else {
            return Self {
                visible: false,
                read_only: true,
                title: translate(locale, MessageKey::CommissioningBannerTitle).to_string(),
                status_label: translate(locale, MessageKey::NotCommissionedStatus).to_string(),
                policy_pack_id: None,
                routing_mode: None,
                commissioned: false,
                enabled: false,
                model_slug_mismatches: Vec::new(),
                read_only_profile_available: false,
                read_only_profile_model: None,
                read_only_profile_reason: None,
                scoped_profile_available: false,
                scoped_profile_model: None,
                scoped_profile_reason: None,
            };
        };
        Self {
            visible: true,
            read_only: true,
            title: translate(locale, MessageKey::CommissioningBannerTitle).to_string(),
            status_label: translate(
                locale,
                if report.commissioned {
                    MessageKey::CommissionedStatus
                } else {
                    MessageKey::NotCommissionedStatus
                },
            )
            .to_string(),
            policy_pack_id: report.policy_pack_id.clone(),
            routing_mode: report.routing_mode.clone(),
            commissioned: report.commissioned,
            enabled: report.enabled,
            model_slug_mismatches: report.model_slug_mismatches.clone(),
            read_only_profile_available: report.read_only_profile.available,
            read_only_profile_model: report.read_only_profile.model.clone(),
            read_only_profile_reason: report.read_only_profile.reason.clone(),
            scoped_profile_available: report.scoped_profile.available,
            scoped_profile_model: report.scoped_profile.model.clone(),
            scoped_profile_reason: report.scoped_profile.reason.clone(),
        }
    }
}

/// Thread inspector editor state tracking uncommitted draft changes and base revision.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadInspectorState {
    pub selected_thread_id: Option<PlanThreadId>,
    pub base_revision: Option<u64>,
    pub pending_patch: ThreadInspectorPatch,
    pub dirty: bool,
}

impl ThreadInspectorState {
    pub fn select(&mut self, thread_id: Option<PlanThreadId>, revision: u64) {
        self.selected_thread_id = thread_id;
        self.base_revision = Some(revision);
        self.pending_patch = ThreadInspectorPatch::default();
        self.dirty = false;
    }

    pub fn stage_patch(&mut self, patch: ThreadInspectorPatch, revision: u64) {
        if self.base_revision.is_none() {
            self.base_revision = Some(revision);
        }
        self.pending_patch = patch;
        self.dirty = true;
    }

    pub fn discard(&mut self, revision: u64) {
        self.pending_patch = ThreadInspectorPatch::default();
        self.base_revision = Some(revision);
        self.dirty = false;
    }

    pub fn take_commit_edit(&mut self) -> Option<PlanEdit> {
        let id = self.selected_thread_id.clone()?;
        let base_revision = self.base_revision?;
        if !self.dirty {
            return None;
        }
        let patch = std::mem::take(&mut self.pending_patch);
        self.dirty = false;
        Some(PlanEdit::Thread {
            id,
            base_revision,
            patch,
        })
    }
}

/// Role row displayed in the Role Remapping panel.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleMappingRow {
    pub role: ModelRoleId,
    pub is_builtin: bool,
    pub workspace_pin: Option<Pin>,
    pub plan_pin: Option<Pin>,
    pub effective_pin: Option<Pin>,
    pub used_by_threads: Vec<PlanThreadId>,
}

/// Source editor cursor target for diagnostic jump navigation.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceCursorLocation {
    pub line: usize,
    pub column: usize,
}

/// Prepared plans list view state.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedPlansState {
    pub items: Vec<PreparedPlanSummary>,
    pub selected_plan_id: Option<PlanId>,
    pub next_cursor: Option<String>,
}

/// Canvas highlight set for cross-wave ancestry & descendancy inspection.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasHighlight {
    pub selected_thread_id: Option<PlanThreadId>,
    pub ancestors: BTreeSet<PlanThreadId>,
    pub descendants: BTreeSet<PlanThreadId>,
}

/// Top-level controller state for the `/execution-plans` studio.
#[derive(Clone, Debug)]
pub struct ExecutionPlanStudio {
    pub locale: Locale,
    pub capabilities: ExecutionPlanCapabilities,
    pub active_pane: StudioPane,
    pub coordinator: PlanDraftCoordinator,
    pub inspector: ThreadInspectorState,
    pub cursor: SourceCursorLocation,
    pub commissioning: Option<PolicyCommissioningReport>,
    pub prepared_plans: PreparedPlansState,
    pub run_drawer: ExecutionRunDrawerState,
    pub check_pending: bool,
    pub connected: bool,
    pub can_operate: bool,
    routing_context: RoutingContext,
}

impl ExecutionPlanStudio {
    pub fn new(
        environment_id: EnvironmentId,
        project_id: ProjectId,
        routing_context: RoutingContext,
        initial_source: String,
        capabilities: ExecutionPlanCapabilities,
        locale: Locale,
    ) -> Self {
        let coordinator = PlanDraftCoordinator::new(
            environment_id,
            project_id,
            routing_context.clone(),
            Orientation::Lr,
            initial_source,
        );
        let run_drawer =
            ExecutionRunDrawerState::new(capabilities.execution_runs_v1, true, Default::default());
        Self {
            locale,
            capabilities,
            active_pane: StudioPane::Canvas,
            coordinator,
            inspector: ThreadInspectorState::default(),
            cursor: SourceCursorLocation { line: 1, column: 1 },
            commissioning: None,
            prepared_plans: PreparedPlansState::default(),
            run_drawer,
            check_pending: false,
            connected: true,
            can_operate: true,
            routing_context,
        }
    }

    pub fn set_capabilities(&mut self, capabilities: ExecutionPlanCapabilities) {
        self.capabilities = capabilities;
        self.run_drawer.set_capability(capabilities.execution_runs_v1);
    }

    /// Consumes a one-time staged import token from [`PlanImportStore`] and replaces studio source.
    pub fn consume_staged_import(
        &mut self,
        store: &mut PlanImportStore,
        token: &str,
        now_ms: u64,
    ) -> Option<PlanWorkerRequest> {
        let snap = self.coordinator.snapshot();
        let scope = canicode_protocol::environment::ScopedProjectRef {
            environment_id: snap.environment_id,
            project_id: snap.project_id,
        };
        let staged = store.consume(token, &scope, now_ms)?;
        self.inspector.discard(snap.revision + 1);
        self.coordinator.reset_source(staged.source, now_ms)
    }

    /// Evaluates the Readiness Bar model with exact bridge-degradation semantics.
    pub fn readiness_bar(&self) -> ReadinessBarModel {
        let snap = self.coordinator.snapshot();
        let diagnostics = snap
            .view_model
            .as_ref()
            .map(|vm| vm.diagnostics.clone())
            .unwrap_or_default();
        let error_count = diagnostics
            .iter()
            .filter(|d| d.severity == DiagnosticSeverity::Error)
            .count();
        let warning_count = diagnostics
            .iter()
            .filter(|d| d.severity == DiagnosticSeverity::Warning)
            .count();

        let pending = snap.analyzing || self.check_pending;
        let has_graph = snap.view_model.is_some();
        let local_preview_only = !self.capabilities.execution_plans_v1;

        let blocked_reason = if pending {
            Some(translate(self.locale, MessageKey::CheckingPlan).to_string())
        } else if !has_graph || snap.stale {
            Some(translate(self.locale, MessageKey::WaitingForGraph).to_string())
        } else if error_count > 0 {
            Some(translate(self.locale, MessageKey::ResolveErrorsBeforePreparing).to_string())
        } else if self.inspector.dirty {
            Some(translate(self.locale, MessageKey::ApplyOrDiscardInspectorEdits).to_string())
        } else if !self.connected {
            Some(translate(self.locale, MessageKey::ReconnectToPreparePlan).to_string())
        } else if local_preview_only {
            Some(translate(self.locale, MessageKey::EnvironmentCannotPreparePlans).to_string())
        } else if !self.can_operate {
            Some(translate(self.locale, MessageKey::PermissionRequiredToOperatePlan).to_string())
        } else {
            None
        };

        ReadinessBarModel {
            local_preview_only,
            local_preview_banner: local_preview_only
                .then(|| translate(self.locale, MessageKey::LocalPreviewOnlyBanner).to_string()),
            can_prepare: blocked_reason.is_none(),
            blocked_reason,
            error_count,
            warning_count,
            can_refresh_summary: has_graph && !snap.stale && !pending,
            diagnostics,
        }
    }

    pub fn commissioning_banner(&self) -> CommissioningBannerModel {
        CommissioningBannerModel::from_report(self.commissioning.as_ref(), self.locale)
    }

    pub fn jump_to_diagnostic(&mut self, diagnostic: &ParseDiagnostic) {
        self.cursor = SourceCursorLocation {
            line: diagnostic.line.max(1),
            column: diagnostic.column.max(1),
        };
        if let Some(thread_id) = &diagnostic.thread_id {
            self.inspector
                .select(Some(thread_id.clone()), self.coordinator.snapshot().revision);
        }
        self.active_pane = StudioPane::Source;
    }

    pub fn canvas_highlight(&self) -> CanvasHighlight {
        let Some(selected) = self.inspector.selected_thread_id.clone() else {
            return CanvasHighlight::default();
        };
        let snap = self.coordinator.snapshot();
        let Some(preview) = snap.view_model else {
            return CanvasHighlight {
                selected_thread_id: Some(selected),
                ..Default::default()
            };
        };
        let ancestors = preview
            .graph
            .analysis
            .ancestors
            .get(&selected)
            .cloned()
            .unwrap_or_default();
        let descendants = preview
            .graph
            .analysis
            .descendants
            .get(&selected)
            .cloned()
            .unwrap_or_default();
        CanvasHighlight {
            selected_thread_id: Some(selected),
            ancestors,
            descendants,
        }
    }

    pub fn role_rows(&self) -> Vec<RoleMappingRow> {
        let snap = self.coordinator.snapshot();
        let mut all_roles = BTreeSet::new();
        for builtin in BUILTIN_MODEL_ROLES {
            all_roles.insert(builtin.to_string());
        }
        for pin in &self.routing_context.defaults {
            all_roles.insert(pin.role.clone());
        }
        if let Some(preview) = &snap.view_model {
            for pin in &preview.graph.document.roles {
                all_roles.insert(pin.role.clone());
            }
            for thread in &preview.graph.document.threads {
                all_roles.insert(thread.run_role.clone());
                all_roles.insert(thread.review_role.clone());
            }
        }

        all_roles
            .into_iter()
            .map(|role| {
                let workspace_pin = self
                    .routing_context
                    .defaults
                    .iter()
                    .find(|p| p.role == role)
                    .map(|p| p.pin.clone());
                let plan_pin = snap.view_model.as_ref().and_then(|vm| {
                    vm.graph
                        .document
                        .roles
                        .iter()
                        .find(|p| p.role == role)
                        .map(|p| p.pin.clone())
                });
                let effective_pin = plan_pin.clone().or_else(|| workspace_pin.clone());
                let used_by_threads = snap
                    .view_model
                    .as_ref()
                    .map(|vm| {
                        vm.graph
                            .document
                            .threads
                            .iter()
                            .filter(|t| t.run_role == role || t.review_role == role)
                            .map(|t| t.id.clone())
                            .collect()
                    })
                    .unwrap_or_default();
                RoleMappingRow {
                    is_builtin: BUILTIN_MODEL_ROLES.contains(&role.as_str()),
                    role,
                    workspace_pin,
                    plan_pin,
                    effective_pin,
                    used_by_threads,
                }
            })
            .collect()
    }

    /// Builds an `executionPlans.setDefaults` RPC payload when `executionPlansV1` is available.
    pub fn build_set_defaults_input(
        &self,
        updated_defaults: &[(ModelRoleId, Pin)],
    ) -> Result<Option<ExecutionPlansSetDefaultsInput>, &'static str> {
        if !self.capabilities.execution_plans_v1 || !self.can_operate {
            return Ok(None);
        }
        let snap = self.coordinator.snapshot();
        let mut pins = Vec::with_capacity(updated_defaults.len());
        for (role, [instance, model, effort]) in updated_defaults {
            pins.push(WireModelRolePin {
                role: WireModelRoleId::new(role.clone()).map_err(|_| "invalid role id")?,
                pin: (
                    ProviderInstanceId::new(instance.clone()).map_err(|_| "invalid provider")?,
                    TrimmedNonEmptyString::new(model.clone()).map_err(|_| "invalid model")?,
                    TrimmedNonEmptyString::new(effort.clone()).map_err(|_| "invalid effort")?,
                ),
            });
        }
        Ok(Some(ExecutionPlansSetDefaultsInput {
            project_id: snap.project_id,
            expected_revision: self.routing_context.roles_revision.max(0) as u64,
            defaults: ModelRolePins(pins),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use canicode_protocol::execution_plans::CommissioningProfileReport;
    use canicode_protocol::p5::execution_runs::{
        ExecutionMaxConcurrency, ExecutionNodeStatus, ExecutionRun, ExecutionRunNodeState,
        ExecutionRunStatus, ExecutionRunSummary, ExecutionRunsEventsResult, FixCyclesUsed,
    };
    use canicode_protocol::primitives::{
        ExecutionRunId, GitRefName, IsoDateTime, PlanThreadId as WirePlanThreadId,
    };

    fn env(s: &str) -> EnvironmentId {
        EnvironmentId::new(s).expect("env")
    }

    fn proj(s: &str) -> ProjectId {
        ProjectId::new(s).expect("proj")
    }

    #[test]
    fn degrades_cleanly_when_bridge_lacks_execution_plans_v1_and_execution_runs_v1() {
        let mut studio = ExecutionPlanStudio::new(
            env("env-bridge"),
            proj("proj-1"),
            RoutingContext::default(),
            "# Plan\n".to_string(),
            ExecutionPlanCapabilities::from_server_config(None),
            Locale::En,
        );
        let req = studio.coordinator.start(0).expect("initial");
        let mut worker = PlanWorkerProcessor::new();
        let resp = worker.process(req);
        studio.coordinator.receive_response(resp);

        let readiness = studio.readiness_bar();
        assert!(readiness.local_preview_only);
        assert!(
            readiness
                .local_preview_banner
                .as_deref()
                .is_some_and(|b| b.contains("Local preview only"))
        );
        assert!(!readiness.can_prepare);

        let controls = studio.run_drawer.controls(true);
        assert!(!controls.drawer_visible);
        assert!(!controls.can_start);
        assert!(!studio.run_drawer.is_supported());
    }

    #[test]
    fn run_drawer_consumes_option_b_deltas_and_gates_controls() {
        let mut drawer = ExecutionRunDrawerState::new(true, true, Default::default());
        let t1 = WirePlanThreadId::new("T1").expect("T1");
        let t2 = WirePlanThreadId::new("T2").expect("T2");
        let now = IsoDateTime::new("2026-12-27T12:00:00Z").expect("iso");
        let run_id = ExecutionRunId::new("run-1").expect("run id");

        let mut nodes = std::collections::BTreeMap::new();
        for id in [&t1, &t2] {
            nodes.insert(
                id.clone(),
                ExecutionRunNodeState {
                    plan_thread_id: id.clone(),
                    status: ExecutionNodeStatus::Pending,
                    attempt: 0,
                    fix_cycles_used: FixCyclesUsed::new(0).unwrap(),
                    runtime_thread_id: None,
                    reviewer_thread_id: None,
                    worktree_path: None,
                    base_ref_sha: None,
                    head_commit_sha: None,
                    peak_tokens_observed: 0,
                    handoffs: Vec::new(),
                    diff_violations: Vec::new(),
                    blocking_reason: None,
                    started_at: None,
                    completed_at: None,
                },
            );
        }

        drawer.load_run(ExecutionRun {
            id: run_id.clone(),
            environment_id: env("env-1"),
            project_id: proj("proj-1"),
            prepared_plan_id: TrimmedNonEmptyString::new("plan-1").unwrap(),
            base_branch_ref: GitRefName::new("main").unwrap(),
            max_concurrency: ExecutionMaxConcurrency::new(4).unwrap(),
            status: ExecutionRunStatus::Running,
            revision: 1,
            created_at: now.clone(),
            updated_at: now.clone(),
            completed_at: None,
            nodes,
        });

        let sub = drawer.build_events_subscription_input().expect("sub input");
        assert_eq!(sub.after_revision, Some(1));
        assert!(drawer.controls(true).can_pause);
        assert!(!drawer.controls(true).can_resume);
        assert!(drawer.controls(true).can_cancel);

        // Apply revision 2 delta where T1 failed at handoff budget threshold.
        let mut failed_t1 = ExecutionRunNodeState {
            plan_thread_id: t1.clone(),
            status: ExecutionNodeStatus::Failed,
            attempt: 1,
            fix_cycles_used: FixCyclesUsed::new(1).unwrap(),
            runtime_thread_id: None,
            reviewer_thread_id: None,
            worktree_path: None,
            base_ref_sha: None,
            head_commit_sha: None,
            peak_tokens_observed: 185_000,
            handoffs: Vec::new(),
            diff_violations: vec!["out-of-scope".to_string()],
            blocking_reason: Some("test failed".to_string()),
            started_at: Some(now.clone()),
            completed_at: Some(now.clone()),
        };

        let delta2 = ExecutionRunsEventsResult {
            run: ExecutionRunSummary {
                id: run_id.clone(),
                environment_id: env("env-1"),
                project_id: proj("proj-1"),
                prepared_plan_id: TrimmedNonEmptyString::new("plan-1").unwrap(),
                base_branch_ref: GitRefName::new("main").unwrap(),
                max_concurrency: ExecutionMaxConcurrency::new(4).unwrap(),
                status: ExecutionRunStatus::Paused,
                revision: 2,
                created_at: now.clone(),
                updated_at: now.clone(),
                completed_at: None,
                node_count: 2,
            },
            changed_nodes: vec![failed_t1.clone()],
        };
        drawer.apply_revision_delta(delta2.clone()).expect("apply rev 2");

        // Duplicate / stale revision 2 must be rejected.
        assert!(drawer.apply_revision_delta(delta2).is_err());

        let controls = drawer.controls(true);
        assert!(!controls.can_pause);
        assert!(controls.can_resume);
        assert!(controls.can_cancel);
        assert_eq!(controls.retryable_nodes, vec![t1.clone()]);
        assert!(drawer.build_retry_node_input(&t1).is_some());
        assert!(drawer.build_retry_node_input(&t2).is_none());

        let rows = drawer.node_rows();
        let row1 = rows.iter().find(|r| r.plan_thread_id == t1).unwrap();
        assert_eq!(row1.budget_band, TokenBudgetBand::HandoffRecommended);
        assert!(row1.can_retry);

        // Unchanged node in delta must be rejected by ExecutionRunEventsValidator.
        failed_t1.status = ExecutionNodeStatus::Failed;
        let unchanged_delta = ExecutionRunsEventsResult {
            run: ExecutionRunSummary {
                id: run_id,
                environment_id: env("env-1"),
                project_id: proj("proj-1"),
                prepared_plan_id: TrimmedNonEmptyString::new("plan-1").unwrap(),
                base_branch_ref: GitRefName::new("main").unwrap(),
                max_concurrency: ExecutionMaxConcurrency::new(4).unwrap(),
                status: ExecutionRunStatus::Paused,
                revision: 3,
                created_at: now.clone(),
                updated_at: now,
                completed_at: None,
                node_count: 2,
            },
            changed_nodes: vec![failed_t1],
        };
        assert!(drawer.apply_revision_delta(unchanged_delta).is_err());
    }

    #[test]
    fn commissioning_banner_is_strictly_read_only() {
        let report = PolicyCommissioningReport {
            policy_pack_id: Some("pack-v1".to_string()),
            enabled: true,
            commissioned: true,
            routing_mode: Some("strict".to_string()),
            model_slug_mismatches: Vec::new(),
            read_only_profile: CommissioningProfileReport {
                available: true,
                model: Some("openai-codex/gpt-6.3-astra".to_string()),
                efforts: vec!["high".to_string(), "xhigh".to_string()],
                reason: None,
            },
            scoped_profile: CommissioningProfileReport {
                available: true,
                model: Some("antigravity/gemini-4-neon".to_string()),
                efforts: vec!["high".to_string()],
                reason: None,
            },
        };
        let banner = CommissioningBannerModel::from_report(Some(&report), Locale::En);
        assert!(banner.visible);
        assert!(banner.read_only);
        assert!(banner.commissioned);
        assert_eq!(banner.status_label, "Commissioned");
    }
}
