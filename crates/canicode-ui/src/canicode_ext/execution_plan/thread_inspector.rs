//! Project one run snapshot. The drawer owns selection and dispatches navigation.

use std::collections::BTreeMap;

use canicode_protocol::execution_plans::{
    BudgetConfig, CompiledRunPlan, ExternalGateSpec, ModelRoleAssignment, RepositoryBinding,
};
use canicode_protocol::execution_runs::{ExecutionRun, ExecutionRunNodeState, ExternalGateStatus};
use canicode_protocol::primitives::{PlanThreadId, ProviderOptionSelectionValue, ThreadId};

use crate::canicode_ext::execution_plan::TokenBudgetBand;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InspectorAction {
    OpenSession(ThreadId),
    OpenResolveGate(String),
}

/// Selection-scoped inputs not carried by executionRuns.get or executionRuns.evidence.
#[derive(Default)]
pub struct InspectorEvidence<'a> {
    pub acceptance_criteria: Option<&'a str>,
    pub repo_base_shas: Option<&'a BTreeMap<String, String>>,
    pub diff: Option<&'a str>,
    pub expected_commands: &'a [String],
    pub live_tokens: Option<u64>,
    pub compaction_warnings: &'a [String],
    pub review_findings: Option<&'a [String]>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RowKind {
    Text,
    Code,
    Pass,
    Fail,
    Warning,
    Link(InspectorAction),
}

#[derive(Debug)]
pub struct InspectorRow {
    pub label: &'static str,
    pub value: String,
    pub kind: RowKind,
}

#[derive(Debug)]
pub struct InspectorSection {
    pub title: &'static str,
    pub rows: Vec<InspectorRow>,
}

impl InspectorSection {
    fn new(title: &'static str) -> Self {
        Self {
            title,
            rows: Vec::new(),
        }
    }

    pub(super) fn push(&mut self, label: &'static str, value: impl Into<String>, kind: RowKind) {
        self.rows.push(InspectorRow {
            label,
            value: value.into(),
            kind,
        });
    }

    pub(super) fn field(&mut self, label: &'static str, value: impl Into<String>) {
        self.push(label, value, RowKind::Text);
    }

    fn assignment(
        &mut self,
        label: &'static str,
        role: &ModelRoleAssignment,
        why: &str,
        session: Option<&ThreadId>,
    ) {
        let model = &role.selection;
        self.field(
            label,
            format!(
                "{} / {} · {} effort",
                model.instance_id, model.model, role.effort
            ),
        );
        self.field(
            "Role",
            format!(
                "{} · {:?} · fresh context: {}",
                role.role, role.source, role.fresh_context
            ),
        );
        if let Some(options) = &model.options {
            for option in &options.0 {
                let value = match &option.value {
                    ProviderOptionSelectionValue::String(s) => s.to_string(),
                    ProviderOptionSelectionValue::Boolean(b) => b.to_string(),
                };
                self.field("Option", format!("{}: {value}", option.id));
            }
        }
        self.field("Rationale", why);
        if let Some(id) = session {
            self.push(
                "Open session",
                id.to_string(),
                RowKind::Link(InspectorAction::OpenSession(id.clone())),
            );
        } else {
            self.field("Session", "Not started");
        }
    }

    fn gate(&mut self, run: &ExecutionRun, spec: &ExternalGateSpec) {
        let resolution = run
            .external_gates
            .iter()
            .find(|r| r.gate_id == spec.gate_id);
        let status = super::run_drawer::gate_status(run, &spec.gate_id, spec.human_only);
        self.field("External gate", &spec.label);
        self.field("Gate ID", &spec.gate_id);
        self.field(
            "Kind",
            format!("{:?} · human only: {}", spec.kind, spec.human_only),
        );
        self.field("Required by", spec.required_by_threads.join(", "));
        let (text, kind) = match status {
            ExternalGateStatus::Pending => ("Pending · blocked", RowKind::Warning),
            ExternalGateStatus::Revoked => ("Revoked · blocked", RowKind::Fail),
            ExternalGateStatus::Satisfied => ("Satisfied", RowKind::Pass),
        };
        self.push("Gate status", text, kind);
        if let Some(r) = resolution {
            self.field(
                "Resolved by",
                format!("{} ({})", r.resolved_by, r.actor_kind),
            );
            self.field("Resolved at", &r.resolved_at);
            self.field(
                "Evidence",
                r.evidence_ref.as_deref().unwrap_or("Not provided"),
            );
            self.field("Note", r.note.as_deref().unwrap_or("None"));
        }
        if status != ExternalGateStatus::Satisfied {
            self.push(
                "Resolve gate",
                &spec.gate_id,
                RowKind::Link(InspectorAction::OpenResolveGate(spec.gate_id.clone())),
            );
        }
    }

    fn repositories(
        &mut self,
        bindings: &[RepositoryBinding],
        state: &ExecutionRunNodeState,
        base_shas: Option<&BTreeMap<String, String>>,
    ) {
        let node = &state.node;
        if bindings.is_empty()
            || node.worktree_path.is_some()
            || node.base_ref_sha.is_some()
            || node.head_commit_sha.is_some()
        {
            self.field(
                "Workspace worktree",
                node.worktree_path.as_deref().unwrap_or("Not created"),
            );
            self.field(
                "Base SHA",
                node.base_ref_sha.as_deref().unwrap_or("Not recorded"),
            );
            self.field(
                "Candidate SHA",
                node.head_commit_sha.as_deref().unwrap_or("Not recorded"),
            );
        }
        for binding in bindings {
            self.field(
                "Repository",
                format!("{} · {:?}", binding.repo_id, binding.access),
            );
            self.field("Root", &binding.workspace_root);
            self.field(
                "Declared base revision",
                binding.base_revision.as_deref().unwrap_or("Not recorded"),
            );
            // Only the primary worktree's assembled base is present on the node.
            let repo = &binding.repo_id;
            let primary = node
                .worktree_path
                .as_ref()
                .is_some_and(|path| state.repo_worktrees.get(repo) == Some(path));
            let base = base_shas
                .and_then(|shas| shas.get(repo))
                .or_else(|| node.base_ref_sha.as_ref().filter(|_| primary));
            match base {
                Some(sha) => self.field("Assembled base SHA", format!("{repo}: {sha}")),
                None => self.push(
                    "Assembled base SHA",
                    format!("{repo}: Not recorded"),
                    RowKind::Warning,
                ),
            }
        }
        // Sparse maps need not have the same keys as each other or the bindings.
        for (repo, path) in &state.repo_worktrees {
            self.field("Worktree", format!("{repo}: {path}"));
        }
        for (repo, sha) in &state.repo_candidate_shas {
            self.field("Candidate SHA", format!("{repo}: {sha}"));
        }
    }

    fn diff(&mut self, diff: &str) {
        const MAX_BYTES: usize = 64 * 1024;
        const MAX_LINES: usize = 500;
        let prefix = &diff[..diff.floor_char_boundary(MAX_BYTES)];
        let end = prefix
            .match_indices('\n')
            .nth(MAX_LINES - 1)
            .map_or(prefix.len(), |(i, _)| i + 1);
        self.push("Diff", &prefix[..end], RowKind::Code);
        if end < diff.len() {
            self.push(
                "Diff preview",
                format!("Showing {end} of {} bytes", diff.len()),
                RowKind::Warning,
            );
        }
    }

    fn context(
        &mut self,
        state: &ExecutionRunNodeState,
        budget: BudgetConfig,
        evidence: &InspectorEvidence<'_>,
    ) {
        let node = &state.node;
        let peak = node.peak_tokens_observed;
        self.field(
            "Live tokens",
            evidence
                .live_tokens
                .map_or_else(|| "Not reported".into(), |n| n.to_string()),
        );
        self.field(
            "Peak tokens",
            format!("{peak} / {} window", budget.window.get()),
        );
        let limits = canicode_plan::BudgetConfig {
            target: budget.target.get(),
            handoff: budget.handoff.get(),
            stop: budget.stop.get(),
            ceiling: budget.ceiling.get(),
            window: budget.window.get(),
        };
        let band = TokenBudgetBand::classify(evidence.live_tokens.unwrap_or(peak), limits);
        let warning = match band {
            TokenBudgetBand::WithinTarget => None,
            TokenBudgetBand::AboveTarget => Some("Above target"),
            TokenBudgetBand::HandoffRecommended => Some("Hand off before compaction"),
            TokenBudgetBand::StopThreshold => Some("Stop threshold reached"),
            TokenBudgetBand::OverCeiling => Some("Context ceiling reached"),
        };
        if let Some(warning) = warning {
            self.push("Compaction risk", warning, RowKind::Warning);
        }
        for warning in evidence.compaction_warnings {
            self.push("Compaction warning", warning, RowKind::Warning);
        }
        self.field("Continuations", node.handoffs.len().to_string());
        for h in &node.handoffs {
            self.field(
                "Handoff",
                format!(
                    "{} #{} · {} · {} words",
                    h.thread_id, h.continuation_index, h.created_at, h.word_count
                ),
            );
            self.field("Summary", &h.summary);
            self.field("Changed files", h.changed_files.join("\n"));
            self.field("Verification results", &h.verification_results);
            self.field("Remaining work", &h.remaining_work);
        }
    }
}

#[derive(Debug)]
pub struct ThreadInspectorView {
    pub key: String,
    pub sections: Vec<InspectorSection>,
}

impl ThreadInspectorView {
    pub fn thread(
        run: &ExecutionRun,
        plan: &CompiledRunPlan,
        id: &PlanThreadId,
        evidence: InspectorEvidence<'_>,
    ) -> Option<Self> {
        if run.environment_id != plan.plan.environment_id || run.project_id != plan.plan.project_id
        {
            return None;
        }
        let thread = plan.plan.threads.iter().find(|t| t.id == *id)?;
        let state = run.nodes.get(id)?;
        let node = &state.node;
        let mut task = InspectorSection::new("Task and acceptance");
        task.field(
            "Thread",
            format!("{id} · {} · {}", thread.display_label, thread.title),
        );
        task.field(
            "Status",
            format!(
                "{:?} · attempt {} · revision {}",
                node.status, node.attempt, run.revision
            ),
        );
        if let Some(reason) = &node.blocking_reason {
            task.push("Blocked", reason, RowKind::Fail);
        }
        if let Some(start) = &node.started_at {
            task.field("Started", start.to_string());
        }
        if let Some(end) = &node.completed_at {
            task.field("Completed", end.to_string());
        }
        for gate in &plan.external_gates {
            if gate.required_by_threads.iter().any(|t| t == id.as_str()) {
                task.gate(run, gate);
            }
        }
        task.field("Original prompt", &thread.prompt);
        task.field(
            "Acceptance criteria",
            evidence
                .acceptance_criteria
                .or_else(|| prompt_criteria(&thread.prompt))
                .unwrap_or("Not separately specified"),
        );

        let mut sessions = InspectorSection::new("Assignments and sessions");
        sessions.assignment(
            "Worker",
            &thread.run,
            &thread.run_why,
            node.runtime_thread_id.as_ref(),
        );
        sessions.assignment(
            "Reviewer",
            &thread.review,
            &thread.review_why,
            node.reviewer_thread_id.as_ref(),
        );

        let mut repos = InspectorSection::new("Repositories and worktrees");
        repos.field("Base branch", run.base_branch_ref.as_str());
        repos.repositories(
            if run.repositories.is_empty() {
                &plan.repositories
            } else {
                &run.repositories
            },
            state,
            evidence.repo_base_shas,
        );

        let mut changes = InspectorSection::new("Owned files and diff");
        changes.field("Owned files", thread.owned_files.join("\n"));
        if !thread.read_only_refs.is_empty() {
            changes.field("Read-only references", thread.read_only_refs.join("\n"));
        }
        for violation in &node.diff_violations {
            changes.push("Diff violation", violation, RowKind::Fail);
        }
        match evidence.diff {
            Some("") => changes.field("Diff", "No changes"),
            Some(diff) => changes.diff(diff),
            None => changes.field("Diff", "Not captured"),
        }

        let mut checks = InspectorSection::new("Verification");
        checks.verification(&state.verification_records, evidence.expected_commands);
        let mut context = InspectorSection::new("Context and continuations");
        context.field("Estimated peak", thread.est_peak_context.to_string());
        context.context(state, plan.plan.budget, &evidence);

        let mut review = InspectorSection::new("Review and approval");
        review.field(
            "Fix cycles",
            format!(
                "{} / {}",
                node.fix_cycles_used.get(),
                plan.plan.review_policy.max_fix_cycles
            ),
        );
        match evidence.review_findings {
            Some([]) => review.field("Findings", "None"),
            Some(findings) => {
                for finding in findings {
                    review.push("Finding", finding, RowKind::Warning);
                }
            }
            None => review.field("Findings", "Not reported"),
        }
        let mut has_current = false;
        for receipt in run
            .approval_receipts
            .iter()
            .filter(|r| r.thread_id == id.as_str())
        {
            let current = u64::from(receipt.worker_attempt) == node.attempt;
            has_current |= current;
            review.receipt(receipt, current, evidence.expected_commands);
        }
        if !has_current {
            review.push(
                "Approval receipt",
                "Missing for this attempt",
                RowKind::Warning,
            );
        }
        Some(Self {
            key: format!("inspector:{}:thread:{id}", run.id),
            sections: vec![task, sessions, repos, changes, checks, context, review],
        })
    }

    pub fn gate(run: &ExecutionRun, spec: &ExternalGateSpec) -> Self {
        let mut gate = InspectorSection::new("External gate");
        gate.gate(run, spec);
        Self {
            key: format!("inspector:{}:gate:{}", run.id, spec.gate_id),
            sections: vec![gate],
        }
    }
}

// CompiledThread keeps the acceptance block in the original prompt, not a separate field.
fn prompt_criteria(prompt: &str) -> Option<&str> {
    let (_, rest) = prompt.split_once("Acceptance Criteria:")?;
    let criteria = rest
        .split_once("Verification Commands")
        .map_or(rest, |(criteria, _)| criteria)
        .trim();
    (!criteria.is_empty()).then_some(criteria)
}

#[cfg(feature = "gpui")]
mod native {
    use super::*;
    use gpui::{App, FontWeight, Window, div, prelude::*, px, rgb};
    use std::rc::Rc;

    impl ThreadInspectorView {
        pub fn render(
            self,
            dispatch: impl Fn(InspectorAction, &mut Window, &mut App) + 'static,
        ) -> impl IntoElement {
            let dispatch = Rc::new(dispatch);
            let mut panel = div()
                .id(self.key)
                .size_full()
                .overflow_y_scroll()
                .flex()
                .flex_col()
                .p_3()
                .gap_3()
                .text_sm();
            for (index, section) in self.sections.into_iter().enumerate() {
                let mut group = div()
                    .id(("inspector-section", index))
                    .w_full()
                    .min_w_0()
                    .flex_none()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .child(div().font_weight(FontWeight::SEMIBOLD).child(section.title));
                for (i, row) in section.rows.into_iter().enumerate() {
                    let item = div()
                        .w_full()
                        .min_w_0()
                        .flex_none()
                        .whitespace_normal()
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::MEDIUM)
                                .child(row.label),
                        )
                        .child(row.value);
                    let id = ("inspector-row", i);
                    group = match row.kind {
                        RowKind::Text => group.child(item),
                        RowKind::Code => group.child(
                            item.id(id)
                                .max_h(px(240.))
                                .overflow_scroll()
                                .whitespace_nowrap()
                                .font_family("monospace"),
                        ),
                        RowKind::Pass => group.child(
                            item.p_2()
                                .rounded_md()
                                .bg(rgb(0x143827))
                                .text_color(rgb(0x86efac)),
                        ),
                        RowKind::Fail => group.child(
                            item.p_2()
                                .rounded_md()
                                .bg(rgb(0x4a221d))
                                .text_color(rgb(0xffc7be)),
                        ),
                        RowKind::Warning => group.child(
                            item.p_2()
                                .rounded_md()
                                .bg(rgb(0x3a2e14))
                                .text_color(rgb(0xf6c453)),
                        ),
                        RowKind::Link(action) => {
                            let dispatch = dispatch.clone();
                            group.child(
                                item.id(id)
                                    .debug_selector(|| format!("inspector-{index}-{i}"))
                                    .cursor_pointer()
                                    .underline()
                                    .hover(|s| s.opacity(0.8))
                                    .on_click(move |_, window, cx| {
                                        dispatch(action.clone(), window, cx)
                                    }),
                            )
                        }
                    };
                }
                panel = panel.child(group);
            }
            panel
        }
    }
}

#[cfg(test)]
#[path = "thread_inspector_tests.rs"]
mod tests;
