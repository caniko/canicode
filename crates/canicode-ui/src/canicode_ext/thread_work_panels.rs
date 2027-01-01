//! `ThreadWorkPanels` capability, execution evidence, and workflow parity.
//!
//! Guarantees:
//! - Explicitly distinguishes `app-owned` vs `native` delegation origin.
//! - Renders context boundary badge (`interactive` | `scoped_write` | `checkout_read_only` | `supplied_only`)
//!   without ever exposing host filesystem paths.
//! - Displays selected vs observed `executedModel` with explicit `unverified` marker when unverified.
//! - Renders preflight denial directly on the invocation row with ZERO fabricated child threads.
//! - Preserves the `question -> plan -> approval` pending workflow sequence intact.

use canicode_protocol::p5::evidence::{
    CanicodeInvocationRecord, ExecutionBinding, ExecutionEvidenceRecord, ExecutionEvidenceState,
    ExecutionOutcome,
};
use canicode_protocol::primitives::ThreadId;
use serde::{Deserialize, Serialize};

use crate::canicode_ext::i18n::{Locale, MessageKey, format_tasks_progress, translate};
use crate::canicode_ext::tools_settings::sanitize_safe_ui_text;

pub const TODO_WINDOW_SIZE: usize = 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TodoStepStatus {
    Pending,
    Running,
    Completed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoStep {
    pub id: String,
    pub text: String,
    pub status: TodoStepStatus,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TasksPanelView {
    pub title: String,
    pub summary: String,
    pub explanation: Option<String>,
    pub visible_steps: Vec<TodoStep>,
    pub has_more: bool,
    pub show_all_label: String,
}

pub fn count_completed_steps(steps: &[TodoStep]) -> usize {
    steps
        .iter()
        .filter(|s| s.status == TodoStepStatus::Completed)
        .count()
}

/// Starts one row before the first unfinished step so the step just completed stays visible.
pub fn window_todo_steps(steps: &[TodoStep], expanded: bool) -> (Vec<TodoStep>, bool) {
    if expanded {
        return (steps.to_vec(), false);
    }
    let first_open = steps
        .iter()
        .position(|s| s.status != TodoStepStatus::Completed);
    let start = match first_open {
        None => steps.len().saturating_sub(TODO_WINDOW_SIZE),
        Some(idx) => idx.saturating_sub(1),
    };
    let end = (start + TODO_WINDOW_SIZE).min(steps.len());
    let visible = steps[start..end].to_vec();
    let has_more = visible.len() < steps.len();
    (visible, has_more)
}

/// Origin of a delegation/subagent execution row.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DelegationOrigin {
    AppOwned,
    Native,
}

/// Safe context boundary badge derived from `ExecutionBinding` (zero host paths).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContextBoundaryBadge {
    Interactive,
    ScopedWrite,
    CheckoutReadOnly,
    SuppliedOnly,
    Unbound,
}

impl ContextBoundaryBadge {
    pub fn from_binding(binding: Option<&ExecutionBinding>) -> Self {
        match binding {
            Some(ExecutionBinding::Interactive) => Self::Interactive,
            Some(ExecutionBinding::ScopedWrite { .. }) => Self::ScopedWrite,
            Some(ExecutionBinding::CheckoutReadOnly { .. }) => Self::CheckoutReadOnly,
            Some(ExecutionBinding::SuppliedOnly { .. }) => Self::SuppliedOnly,
            None => Self::Unbound,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Interactive => "interactive",
            Self::ScopedWrite => "scoped_write",
            Self::CheckoutReadOnly => "checkout_read_only",
            Self::SuppliedOnly => "supplied_only",
            Self::Unbound => "unbound",
        }
    }
}

/// Verification status comparing selected target model/effort vs observed execution evidence.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelVerificationState {
    Verified,
    Mismatch,
    Unverified,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelEvidenceView {
    pub selected_model: Option<String>,
    pub selected_effort: Option<String>,
    pub executed_model: Option<String>,
    pub executed_effort: Option<String>,
    pub verification: ModelVerificationState,
    pub unverified_badge: Option<String>,
}

/// Input combining a persisted invocation with its execution evidence row and origin.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DelegationWorkInput {
    pub title: String,
    pub origin: DelegationOrigin,
    pub invocation: CanicodeInvocationRecord,
    pub evidence: ExecutionEvidenceRecord,
    /// Optional preview snippet (sanitized before display).
    pub detail_preview: Option<String>,
}

/// Rendered invocation row in `ThreadWorkPanels`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationWorkRow {
    pub invocation_id: String,
    pub attempt: u64,
    pub title: String,
    pub origin: DelegationOrigin,
    pub origin_badge: String,
    pub context_boundary: ContextBoundaryBadge,
    pub context_boundary_badge: String,
    /// Number of granted relative write paths when `context_boundary == ScopedWrite`.
    pub scoped_write_path_count: Option<usize>,
    pub model_evidence: ModelEvidenceView,
    pub state: ExecutionEvidenceState,
    pub outcome: Option<ExecutionOutcome>,
    /// True when preflight denied execution before any child thread was created.
    pub denied_preflight: bool,
    /// Sanitized denial or failure reason rendered directly on the invocation row.
    pub inline_reason: Option<String>,
    /// Strictly `None` for preflight denials (never fabricates a child thread).
    pub child_thread_id: Option<ThreadId>,
    pub can_open_child_thread: bool,
    pub detail_preview: Option<String>,
}

/// Preserved pending workflow phase in strict `question -> plan -> approval` order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PendingWorkflowPhase {
    Question,
    Plan,
    Approval,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingQuestionItem {
    pub request_id: String,
    pub prompt: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposedPlanItem {
    pub plan_id: String,
    pub title: String,
    pub awaiting_confirmation: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingApprovalItem {
    pub request_id: String,
    pub action_summary: String,
}

/// Pending interactive flow items preserved in strict `question -> plan -> approval` order.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingThreadWorkflow {
    pub questions: Vec<PendingQuestionItem>,
    pub plans: Vec<ProposedPlanItem>,
    pub approvals: Vec<PendingApprovalItem>,
}

impl PendingThreadWorkflow {
    /// Returns active workflow phases in canonical `question -> plan -> approval` order.
    pub fn ordered_active_phases(&self) -> Vec<PendingWorkflowPhase> {
        let mut phases = Vec::new();
        if !self.questions.is_empty() {
            phases.push(PendingWorkflowPhase::Question);
        }
        if !self.plans.is_empty() {
            phases.push(PendingWorkflowPhase::Plan);
        }
        if !self.approvals.is_empty() {
            phases.push(PendingWorkflowPhase::Approval);
        }
        phases
    }
}

/// Full projected `ThreadWorkPanels` view model.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadWorkPanelsModel {
    pub tasks: Option<TasksPanelView>,
    pub pending_workflow: PendingThreadWorkflow,
    pub subagents_title: String,
    pub active_delegations: Vec<DelegationWorkRow>,
    pub settled_delegations: Vec<DelegationWorkRow>,
}

impl ThreadWorkPanelsModel {
    pub fn build(
        todo_steps: Option<(&[TodoStep], Option<&str>, bool)>,
        pending_workflow: PendingThreadWorkflow,
        delegations: &[DelegationWorkInput],
        locale: Locale,
    ) -> Self {
        let tasks = todo_steps.and_then(|(steps, explanation, expanded)| {
            if steps.is_empty() {
                return None;
            }
            let (visible_steps, has_more) = window_todo_steps(steps, expanded);
            let visible_steps = visible_steps
                .into_iter()
                .map(|mut step| {
                    step.text = sanitize_safe_ui_text(&step.text);
                    step
                })
                .collect();
            let completed = count_completed_steps(steps);
            Some(TasksPanelView {
                title: translate(locale, MessageKey::TasksPanelTitle).to_string(),
                summary: format_tasks_progress(locale, completed, steps.len()),
                explanation: explanation.map(sanitize_safe_ui_text),
                visible_steps,
                has_more,
                show_all_label: translate(locale, MessageKey::ShowAllTasks).to_string(),
            })
        });

        let mut active_delegations = Vec::new();
        let mut settled_delegations = Vec::new();

        for item in delegations {
            let row = build_delegation_row(item, locale);
            if row.state == ExecutionEvidenceState::Terminal {
                settled_delegations.push(row);
            } else {
                active_delegations.push(row);
            }
        }

        // Sanitize pending workflow text while preserving strict question -> plan -> approval order.
        let pending_workflow = PendingThreadWorkflow {
            questions: pending_workflow
                .questions
                .into_iter()
                .map(|q| PendingQuestionItem {
                    request_id: q.request_id,
                    prompt: sanitize_safe_ui_text(&q.prompt),
                })
                .collect(),
            plans: pending_workflow
                .plans
                .into_iter()
                .map(|p| ProposedPlanItem {
                    plan_id: p.plan_id,
                    title: sanitize_safe_ui_text(&p.title),
                    awaiting_confirmation: p.awaiting_confirmation,
                })
                .collect(),
            approvals: pending_workflow
                .approvals
                .into_iter()
                .map(|a| PendingApprovalItem {
                    request_id: a.request_id,
                    action_summary: sanitize_safe_ui_text(&a.action_summary),
                })
                .collect(),
        };

        Self {
            tasks,
            pending_workflow,
            subagents_title: translate(locale, MessageKey::SubagentsPanelTitle).to_string(),
            active_delegations,
            settled_delegations,
        }
    }

    /// Returns total child thread links exposed across active + settled rows.
    pub fn child_thread_ids(&self) -> Vec<&ThreadId> {
        self.active_delegations
            .iter()
            .chain(self.settled_delegations.iter())
            .filter_map(|row| row.child_thread_id.as_ref())
            .collect()
    }
}

fn build_delegation_row(item: &DelegationWorkInput, locale: Locale) -> DelegationWorkRow {
    let evidence = &item.evidence;
    let denied_preflight = evidence.outcome == Some(ExecutionOutcome::DeniedPreflight);

    let origin_badge = match item.origin {
        DelegationOrigin::AppOwned => translate(locale, MessageKey::OriginAppOwned),
        DelegationOrigin::Native => translate(locale, MessageKey::OriginNative),
    }
    .to_string();

    let context_boundary = ContextBoundaryBadge::from_binding(evidence.binding.as_ref());
    let scoped_write_path_count = match &evidence.binding {
        Some(ExecutionBinding::ScopedWrite { paths, .. }) => Some(paths.len()),
        _ => None,
    };

    let selected_model = evidence
        .bound_target
        .as_ref()
        .map(|b| b.model.as_str().to_string())
        .or_else(|| {
            item.invocation
                .requested_target
                .model
                .as_ref()
                .map(|m| m.as_str().to_string())
        });
    let selected_effort = evidence
        .bound_target
        .as_ref()
        .and_then(|b| b.effort.map(|e| e.as_str().to_string()))
        .or_else(|| {
            item.invocation
                .requested_target
                .effort
                .map(|e| e.as_str().to_string())
        });

    let executed_model = evidence
        .observed_target
        .as_ref()
        .and_then(|o| o.model.as_ref().map(|m| m.as_str().to_string()));
    let executed_effort = evidence
        .observed_target
        .as_ref()
        .and_then(|o| o.effort.map(|e| e.as_str().to_string()));

    let verification = if evidence.outcome == Some(ExecutionOutcome::UnverifiedComplete)
        || executed_model.is_none()
        || (selected_effort.is_some() && executed_effort.is_none())
    {
        ModelVerificationState::Unverified
    } else if selected_model.is_some() && selected_model != executed_model
        || (selected_effort.is_some() && selected_effort != executed_effort)
    {
        ModelVerificationState::Mismatch
    } else {
        ModelVerificationState::Verified
    };

    let unverified_badge = match verification {
        ModelVerificationState::Unverified => {
            Some(translate(locale, MessageKey::ModelUnverified).to_string())
        }
        ModelVerificationState::Verified | ModelVerificationState::Mismatch => None,
    };

    // Fail-closed: NEVER surface or fabricate a child thread on preflight denial.
    let child_thread_id = if denied_preflight {
        None
    } else {
        evidence.child_thread_id.clone()
    };

    let inline_reason = if denied_preflight {
        let base = evidence
            .reason
            .as_ref()
            .map(|r| sanitize_safe_ui_text(r.as_str()));
        Some(match base {
            Some(reason) => format!(
                "{}: {reason}",
                translate(locale, MessageKey::DenialPreflightLabel)
            ),
            None => translate(locale, MessageKey::DenialPreflightLabel).to_string(),
        })
    } else {
        evidence
            .reason
            .as_ref()
            .map(|r| sanitize_safe_ui_text(r.as_str()))
    };

    DelegationWorkRow {
        invocation_id: evidence.invocation_id.as_str().to_string(),
        attempt: evidence.attempt.get(),
        title: sanitize_safe_ui_text(&item.title),
        origin: item.origin,
        origin_badge,
        context_boundary,
        context_boundary_badge: context_boundary.as_str().to_string(),
        scoped_write_path_count,
        model_evidence: ModelEvidenceView {
            selected_model,
            selected_effort,
            executed_model,
            executed_effort,
            verification,
            unverified_badge,
        },
        state: evidence.state,
        outcome: evidence.outcome,
        denied_preflight,
        inline_reason,
        can_open_child_thread: child_thread_id.is_some(),
        child_thread_id,
        detail_preview: item.detail_preview.as_deref().map(sanitize_safe_ui_text),
    }
}

#[cfg(test)]
mod tests {
    use canicode_protocol::p5::evidence::{
        BoundTargetV1, EVIDENCE_VERSION_V1, INVOCATION_VERSION_V1, InvocationScopeKind,
        ObservedTargetV1, RequestedTargetV1, SuppliedOnlyProfileV1, TARGET_VERSION_V1,
    };
    use canicode_protocol::p5::preflight::WireEffortLevel;
    use canicode_protocol::primitives::{
        CanonicalAbsPath, EnvironmentId, IsoDateTime, PositiveInt, ProjectId, ProviderInstanceId,
        RelativeGrantPath, Sha256Hex, StrictNonEmptyString, StrictSingleLineId,
    };

    use super::*;

    fn iso() -> IsoDateTime {
        IsoDateTime::new("2026-12-27T12:00:00Z").unwrap()
    }

    fn sha() -> Sha256Hex {
        Sha256Hex::new("a".repeat(64)).unwrap()
    }

    fn invocation(id: &str, model: &str, effort: WireEffortLevel) -> CanicodeInvocationRecord {
        CanicodeInvocationRecord {
            invocation_id: StrictSingleLineId::new(id).unwrap(),
            version: INVOCATION_VERSION_V1,
            environment_id: EnvironmentId::new("env-1").unwrap(),
            project_id: ProjectId::new("proj-1").unwrap(),
            scope_kind: InvocationScopeKind::Thread,
            scope_id: StrictSingleLineId::new("thread-parent").unwrap(),
            request_id: StrictSingleLineId::new(format!("req-{id}")).unwrap(),
            request_hash: sha(),
            requested_target: RequestedTargetV1 {
                version: TARGET_VERSION_V1,
                provider_instance_id: Some(ProviderInstanceId::new("ohmypi").unwrap()),
                driver_kind: None,
                model: Some(StrictSingleLineId::new(model).unwrap()),
                effort: Some(effort),
                options: None,
                environment_id: None,
                project_id: None,
            },
            created_at: iso(),
        }
    }

    #[test]
    fn renders_origin_context_boundary_selected_vs_observed_and_denial_without_fabricated_child() {
        // 1. Denied preflight: renders inline reason directly on invocation row, ZERO child thread.
        let denied = DelegationWorkInput {
            title: "Audit /home/tester/secret-repo".to_string(),
            origin: DelegationOrigin::AppOwned,
            invocation: invocation("inv-denied", "openai-codex/gpt-6.3-astra", WireEffortLevel::Xhigh),
            evidence: ExecutionEvidenceRecord {
                invocation_id: StrictSingleLineId::new("inv-denied").unwrap(),
                attempt: PositiveInt::new(1).unwrap(),
                version: EVIDENCE_VERSION_V1,
                run_id: None,
                plan_thread_id: None,
                child_thread_id: None,
                binding: None,
                bound_target: None,
                observed_target: None,
                packet_sha256: None,
                state: ExecutionEvidenceState::Terminal,
                outcome: Some(ExecutionOutcome::DeniedPreflight),
                reason: Some(
                    StrictNonEmptyString::new(
                        "Policy denied read-only checkout at /srv/fixture/private with token=sk-supersecret123",
                    )
                    .unwrap(),
                ),
                created_at: iso(),
                updated_at: iso(),
                completed_at: Some(iso()),
            },
            detail_preview: None,
        };

        // 2. Scoped write active delegation with observed model matching selected.
        let scoped = DelegationWorkInput {
            title: "Implement feature".to_string(),
            origin: DelegationOrigin::AppOwned,
            invocation: invocation("inv-scoped", "antigravity/gemini-4-neon", WireEffortLevel::High),
            evidence: ExecutionEvidenceRecord {
                invocation_id: StrictSingleLineId::new("inv-scoped").unwrap(),
                attempt: PositiveInt::new(1).unwrap(),
                version: EVIDENCE_VERSION_V1,
                run_id: None,
                plan_thread_id: None,
                child_thread_id: Some(ThreadId::new("child-1").unwrap()),
                binding: Some(ExecutionBinding::ScopedWrite {
                    checkout: CanonicalAbsPath::new("/srv/fixture/canix/projects/owned/canicode")
                        .unwrap(),
                    identity: StrictSingleLineId::new("wt-1").unwrap(),
                    paths: vec![RelativeGrantPath::new("crates/canicode-ui/src").unwrap()],
                }),
                bound_target: Some(BoundTargetV1 {
                    version: TARGET_VERSION_V1,
                    provider_instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
                    driver_kind: None,
                    model: StrictSingleLineId::new("antigravity/gemini-4-neon").unwrap(),
                    effort: Some(WireEffortLevel::High),
                    options: None,
                }),
                observed_target: Some(ObservedTargetV1 {
                    version: TARGET_VERSION_V1,
                    provider_instance_id: Some(ProviderInstanceId::new("ohmypi").unwrap()),
                    driver_kind: None,
                    model: Some(StrictSingleLineId::new("antigravity/gemini-4-neon").unwrap()),
                    effort: Some(WireEffortLevel::High),
                }),
                packet_sha256: None,
                state: ExecutionEvidenceState::Running,
                outcome: None,
                reason: None,
                created_at: iso(),
                updated_at: iso(),
                completed_at: None,
            },
            detail_preview: None,
        };

        // 3. Native subagent completed without observed model -> marked `unverified`.
        let native_unverified = DelegationWorkInput {
            title: "Native quick review".to_string(),
            origin: DelegationOrigin::Native,
            invocation: invocation("inv-native", "openai-codex/gpt-6.3-astra", WireEffortLevel::Xhigh),
            evidence: ExecutionEvidenceRecord {
                invocation_id: StrictSingleLineId::new("inv-native").unwrap(),
                attempt: PositiveInt::new(1).unwrap(),
                version: EVIDENCE_VERSION_V1,
                run_id: None,
                plan_thread_id: None,
                child_thread_id: None,
                binding: Some(ExecutionBinding::SuppliedOnly {
                    profile: SuppliedOnlyProfileV1::V1,
                    packet_sha256: sha(),
                }),
                bound_target: None,
                observed_target: None,
                packet_sha256: Some(sha()),
                state: ExecutionEvidenceState::Terminal,
                outcome: Some(ExecutionOutcome::UnverifiedComplete),
                reason: None,
                created_at: iso(),
                updated_at: iso(),
                completed_at: Some(iso()),
            },
            detail_preview: None,
        };

        let workflow = PendingThreadWorkflow {
            questions: vec![PendingQuestionItem {
                request_id: "q-1".to_string(),
                prompt: "Pick target branch".to_string(),
            }],
            plans: vec![ProposedPlanItem {
                plan_id: "p-1".to_string(),
                title: "Wave 4 rollout".to_string(),
                awaiting_confirmation: true,
            }],
            approvals: vec![PendingApprovalItem {
                request_id: "a-1".to_string(),
                action_summary: "Run cargo test".to_string(),
            }],
        };

        let panel = ThreadWorkPanelsModel::build(
            None,
            workflow,
            &[denied, scoped, native_unverified],
            Locale::En,
        );

        // Strict question -> plan -> approval ordering preserved.
        assert_eq!(
            panel.pending_workflow.ordered_active_phases(),
            vec![
                PendingWorkflowPhase::Question,
                PendingWorkflowPhase::Plan,
                PendingWorkflowPhase::Approval,
            ]
        );

        // Active vs settled split.
        assert_eq!(panel.active_delegations.len(), 1);
        assert_eq!(panel.settled_delegations.len(), 2);

        // Active scoped_write row: verified model, app-owned origin, NO host checkout path leaked.
        let active = &panel.active_delegations[0];
        assert_eq!(active.origin, DelegationOrigin::AppOwned);
        assert_eq!(active.origin_badge, "app-owned");
        assert_eq!(active.context_boundary, ContextBoundaryBadge::ScopedWrite);
        assert_eq!(active.context_boundary_badge, "scoped_write");
        assert_eq!(active.scoped_write_path_count, Some(1));
        assert_eq!(active.model_evidence.verification, ModelVerificationState::Verified);
        assert!(active.can_open_child_thread);

        // Denied row: inline reason present, ZERO child thread fabricated, paths & secrets redacted.
        let denied_row = &panel.settled_delegations[0];
        assert!(denied_row.denied_preflight);
        assert_eq!(denied_row.child_thread_id, None);
        assert!(!denied_row.can_open_child_thread);
        let inline_reason = denied_row.inline_reason.as_deref().unwrap();
        assert!(inline_reason.contains("Denied before start"));
        assert!(!inline_reason.contains("/srv/fixture"));
        assert!(!inline_reason.contains("sk-supersecret123"));

        // Native unverified row: native badge, supplied_only boundary, explicit unverified badge.
        let native_row = &panel.settled_delegations[1];
        assert_eq!(native_row.origin, DelegationOrigin::Native);
        assert_eq!(native_row.origin_badge, "native");
        assert_eq!(native_row.context_boundary, ContextBoundaryBadge::SuppliedOnly);
        assert_eq!(native_row.model_evidence.verification, ModelVerificationState::Unverified);
        assert_eq!(native_row.model_evidence.unverified_badge.as_deref(), Some("unverified"));

        // Whole serialized panel contains zero host paths or secrets.
        let serialized = serde_json::to_string(&panel).unwrap();
        assert!(!serialized.contains("/srv/fixture"));
        assert!(!serialized.contains("/home/tester"));
        assert!(!serialized.contains("sk-supersecret123"));
        assert_eq!(panel.child_thread_ids().len(), 1);
    }

    #[test]
    fn preflight_denial_strips_even_inconsistent_child_thread_and_checkout_readonly_redacts_path() {
        let mut inconsistent_denied = DelegationWorkInput {
            title: "Review".to_string(),
            origin: DelegationOrigin::AppOwned,
            invocation: invocation("inv-d2", "openai-codex/gpt-6.3-astra", WireEffortLevel::Xhigh),
            evidence: ExecutionEvidenceRecord {
                invocation_id: StrictSingleLineId::new("inv-d2").unwrap(),
                attempt: PositiveInt::new(1).unwrap(),
                version: EVIDENCE_VERSION_V1,
                run_id: None,
                plan_thread_id: None,
                child_thread_id: Some(ThreadId::new("must-never-appear").unwrap()),
                binding: Some(ExecutionBinding::CheckoutReadOnly {
                    checkout: CanonicalAbsPath::new("/home/tester/private-worktree").unwrap(),
                    identity: StrictSingleLineId::new("ro-wt").unwrap(),
                }),
                bound_target: None,
                observed_target: None,
                packet_sha256: None,
                state: ExecutionEvidenceState::Terminal,
                outcome: Some(ExecutionOutcome::DeniedPreflight),
                reason: Some(StrictNonEmptyString::new("grant denied").unwrap()),
                created_at: iso(),
                updated_at: iso(),
                completed_at: Some(iso()),
            },
            detail_preview: None,
        };
        let panel = ThreadWorkPanelsModel::build(
            None,
            PendingThreadWorkflow::default(),
            &[inconsistent_denied.clone()],
            Locale::En,
        );
        let row = &panel.settled_delegations[0];
        assert!(row.denied_preflight);
        assert_eq!(row.child_thread_id, None);
        assert!(!row.can_open_child_thread);
        assert_eq!(row.context_boundary, ContextBoundaryBadge::CheckoutReadOnly);
        let json = serde_json::to_string(&panel).unwrap();
        assert!(!json.contains("must-never-appear"));
        assert!(!json.contains("/home/tester/private-worktree"));

        // Also verify mismatch detection when observed executedModel differs from selected.
        inconsistent_denied.evidence.outcome = Some(ExecutionOutcome::VerifiedComplete);
        inconsistent_denied.evidence.observed_target = Some(ObservedTargetV1 {
            version: TARGET_VERSION_V1,
            provider_instance_id: Some(ProviderInstanceId::new("ohmypi").unwrap()),
            driver_kind: None,
            model: Some(StrictSingleLineId::new("antigravity/gemini-4-neon").unwrap()),
            effort: Some(WireEffortLevel::High),
        });
        let mismatch_panel = ThreadWorkPanelsModel::build(
            None,
            PendingThreadWorkflow::default(),
            &[inconsistent_denied],
            Locale::En,
        );
        assert_eq!(
            mismatch_panel.settled_delegations[0].model_evidence.verification,
            ModelVerificationState::Mismatch
        );
    }

    #[test]
    fn task_steps_redact_paths_and_secrets_and_missing_observed_effort_marks_unverified() {
        let steps = vec![TodoStep {
            id: "s1".to_string(),
            text: "Read /home/alice/private token=secret123".to_string(),
            status: TodoStepStatus::Running,
        }];

        let missing_effort_delegation = DelegationWorkInput {
            title: "Run check".to_string(),
            origin: DelegationOrigin::AppOwned,
            invocation: invocation("inv-no-eff", "antigravity/gemini-4-neon", WireEffortLevel::High),
            evidence: ExecutionEvidenceRecord {
                invocation_id: StrictSingleLineId::new("inv-no-eff").unwrap(),
                attempt: PositiveInt::new(1).unwrap(),
                version: EVIDENCE_VERSION_V1,
                run_id: None,
                plan_thread_id: None,
                child_thread_id: Some(ThreadId::new("child-2").unwrap()),
                binding: Some(ExecutionBinding::Interactive),
                bound_target: Some(BoundTargetV1 {
                    version: TARGET_VERSION_V1,
                    provider_instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
                    driver_kind: None,
                    model: StrictSingleLineId::new("antigravity/gemini-4-neon").unwrap(),
                    effort: Some(WireEffortLevel::High),
                    options: None,
                }),
                observed_target: Some(ObservedTargetV1 {
                    version: TARGET_VERSION_V1,
                    provider_instance_id: Some(ProviderInstanceId::new("ohmypi").unwrap()),
                    driver_kind: None,
                    model: Some(StrictSingleLineId::new("antigravity/gemini-4-neon").unwrap()),
                    effort: None,
                }),
                packet_sha256: None,
                state: ExecutionEvidenceState::Terminal,
                outcome: Some(ExecutionOutcome::VerifiedComplete),
                reason: None,
                created_at: iso(),
                updated_at: iso(),
                completed_at: Some(iso()),
            },
            detail_preview: None,
        };

        for expanded in [false, true] {
            let panel = ThreadWorkPanelsModel::build(
                Some((&steps, None, expanded)),
                PendingThreadWorkflow::default(),
                &[missing_effort_delegation.clone()],
                Locale::En,
            );
            let step_text = &panel.tasks.expect("tasks").visible_steps[0].text;
            assert!(!step_text.contains("/home/alice/private"));
            assert!(!step_text.contains("secret123"));

            let row = &panel.settled_delegations[0];
            assert_eq!(row.model_evidence.verification, ModelVerificationState::Unverified);
            assert_eq!(row.model_evidence.unverified_badge.as_deref(), Some("unverified"));
        }
    }
}
