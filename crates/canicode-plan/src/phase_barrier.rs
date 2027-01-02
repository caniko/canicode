//! Pure transitions for declared phases. DAG layers never determine the current phase.

use std::collections::{BTreeMap, HashSet};

use canicode_protocol::execution_plans::RepoAccessMode;
use canicode_protocol::execution_runs::{
    ApprovalReceipt, ExternalGateStatus, PhaseRuntimeState, PhaseRuntimeStatus, ReviewVerdict,
};

use super::{ExecutionRunStatus, prioritize};
use crate::compile::CompiledExecutionPlan;
use crate::grammar::PlanThreadId;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PhaseNodeStatus {
    Pending,
    /// A slot is reserved even during assembly, before either handle exists.
    Active {
        worker: Option<String>,
        reviewer: Option<String>,
    },
    Approved,
    Failed,
    Stopping(SiblingStop),
    Interrupted,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PhaseNode<'a> {
    dependencies: &'a [PlanThreadId],
    required_gates: &'a [String],
    reviewer_model: &'a str,
    reasoning_effort: &'a str,
    approved_reviewer: Option<String>,
    pub status: PhaseNodeStatus,
    pub attempt: u32,
    pub fix_cycles_used: u32,
    pub repo_candidate_shas: BTreeMap<String, String>,
    pub diff_digest: String,
    pub receipt: Option<ApprovalReceipt>,
}

impl<'a> PhaseNode<'a> {
    fn pending(
        dependencies: &'a [PlanThreadId],
        required_gates: &'a [String],
        reviewer_model: &'a str,
        reasoning_effort: &'a str,
    ) -> Self {
        Self {
            dependencies,
            required_gates,
            reviewer_model,
            reasoning_effort,
            approved_reviewer: None,
            status: PhaseNodeStatus::Pending,
            attempt: 1,
            fix_cycles_used: 0,
            repo_candidate_shas: BTreeMap::new(),
            diff_digest: String::new(),
            receipt: None,
        }
    }

    fn accepts(&self, id: &str, revision: &str, receipt: &ApprovalReceipt) -> bool {
        receipt.valid
            && receipt.invalidated_reason.is_none()
            && receipt.verdict == ReviewVerdict::Approved
            && !receipt.receipt_id.trim().is_empty()
            && !revision.trim().is_empty()
            && receipt.plan_revision == revision
            && receipt.thread_id == id
            && receipt.worker_attempt == self.attempt
            && receipt.review_cycle == self.fix_cycles_used
            && !receipt.reviewer_identity.trim().is_empty()
            && self
                .approved_reviewer
                .as_ref()
                .is_none_or(|reviewer| reviewer == &receipt.reviewer_identity)
            && receipt.reviewer_model == self.reviewer_model
            && receipt.reasoning_effort == self.reasoning_effort
            && !self.diff_digest.trim().is_empty()
            && receipt.diff_digest == self.diff_digest
            && receipt.repo_candidate_shas == self.repo_candidate_shas
            && !receipt.repo_candidate_shas.is_empty()
            && receipt
                .repo_candidate_shas
                .iter()
                .all(|(repo, sha)| !repo.trim().is_empty() && !sha.trim().is_empty())
            && !receipt.verification_records.is_empty()
            && receipt.verification_records.iter().all(|v| {
                v.exit_code == 0
                    && !v.command.trim().is_empty()
                    && !v.output_digest.trim().is_empty()
            })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PhaseBarrierState<'a> {
    plan: &'a CompiledExecutionPlan,
    pub plan_revision: &'a str,
    pub status: ExecutionRunStatus,
    pub max_concurrency: usize,
    pub nodes: BTreeMap<&'a str, PhaseNode<'a>>,
    pub phase_states: Vec<PhaseRuntimeState>,
    pub external_gates: BTreeMap<String, ExternalGateStatus>,
}

impl<'a> PhaseBarrierState<'a> {
    pub fn new(
        plan: &'a CompiledExecutionPlan,
        plan_revision: &'a str,
        max_concurrency: usize,
    ) -> Self {
        let phase_states = plan
            .declared_phases
            .iter()
            .enumerate()
            .map(|(index, phase)| PhaseRuntimeState {
                phase_id: phase.phase_id.clone(),
                ordinal: phase.ordinal,
                status: if index == 0 {
                    PhaseRuntimeStatus::Active
                } else {
                    PhaseRuntimeStatus::Pending
                },
                approved_threads: 0,
                total_threads: phase.thread_ids.len() as u32,
                halted_by_thread: None,
                halt_reason: None,
                unconfirmed_stop_threads: Vec::new(),
            })
            .collect();
        let nodes = plan
            .threads
            .iter()
            .map(|t| {
                let node = PhaseNode::pending(
                    &t.depends_on,
                    &t.required_external_gates,
                    &t.review.selection.model,
                    &t.review.effort,
                );
                (t.id.as_str(), node)
            })
            .collect();
        Self {
            plan,
            plan_revision,
            max_concurrency,
            status: ExecutionRunStatus::Running,
            nodes,
            phase_states,
            external_gates: BTreeMap::new(),
        }
    }

    fn current_index(&self) -> Option<usize> {
        self.phase_states
            .iter()
            .position(|p| p.status != PhaseRuntimeStatus::Approved)
    }

    pub fn current_phase(&self) -> Option<&PhaseRuntimeState> {
        self.current_index().map(|i| &self.phase_states[i])
    }

    fn gates_satisfied(&self, node: &PhaseNode<'_>) -> bool {
        node.required_gates
            .iter()
            .all(|gate| self.external_gates.get(gate) == Some(&ExternalGateStatus::Satisfied))
    }

    fn covers_repositories(&self, receipt: &ApprovalReceipt) -> bool {
        if self.plan.repositories.is_empty() {
            return true;
        }
        let mut writable = 0;
        for repo in &self.plan.repositories {
            if repo.access == RepoAccessMode::ReadWrite {
                writable += 1;
                if !receipt.repo_candidate_shas.contains_key(&repo.repo_id) {
                    return false;
                }
            }
        }
        receipt.repo_candidate_shas.len() == writable
    }

    fn current_approval(&self, id: &str) -> Option<&PhaseNode<'a>> {
        self.nodes.get(id).filter(|node| {
            node.status == PhaseNodeStatus::Approved
                && node
                    .receipt
                    .as_ref()
                    .is_some_and(|r| self.covers_repositories(r) && node.accepts(id, self.plan_revision, r))
        })
    }

    // Revocation blocks downstream dispatch, but does not erase the reviewed candidate.
    // Restoring the gate must not require the last sibling to submit its approval twice.
    fn approved(&self, id: &str) -> bool {
        self.current_approval(id)
            .is_some_and(|node| self.gates_satisfied(node))
    }

    fn ready(&self, node: &PhaseNode<'_>) -> bool {
        if !self.gates_satisfied(node) {
            return false;
        }
        // A receipt can outlive an ancestor's gate. Visit each prerequisite once, even in diamonds.
        let mut pending = vec![node.dependencies];
        let mut visited = HashSet::new();
        while let Some(dependencies) = pending.pop() {
            for id in dependencies {
                if !visited.insert(id) {
                    continue;
                }
                let Some(parent) = self.current_approval(id) else {
                    return false;
                };
                if !self.gates_satisfied(parent) {
                    return false;
                }
                if !parent.dependencies.is_empty() {
                    pending.push(parent.dependencies);
                }
            }
        }
        true
    }

    // Recheck the underlying receipts, not the persisted progress counters. An earlier
    // approval may have been invalidated after the phase was marked approved.
    fn checked_phase(&self, expected: PhaseRuntimeStatus) -> Option<usize> {
        let index = self.current_index()?;
        if self.phase_states.len() != self.plan.declared_phases.len()
            || self.phase_states[index].status != expected
        {
            return None;
        }
        for (i, phase) in self.phase_states.iter().enumerate() {
            let declared = &self.plan.declared_phases[i];
            if phase.phase_id != declared.phase_id
                || phase.ordinal != declared.ordinal
                || !phase.unconfirmed_stop_threads.is_empty()
                || (i < index && !declared.thread_ids.iter().all(|id| self.approved(id)))
                || (i > index && phase.status != PhaseRuntimeStatus::Pending)
            {
                return None;
            }
        }
        Some(index)
    }
}

pub fn select_next_dispatchable_nodes(state: &PhaseBarrierState<'_>) -> Vec<PlanThreadId> {
    if state.status != ExecutionRunStatus::Running || state.max_concurrency == 0 {
        return Vec::new();
    }
    let Some(index) = state.checked_phase(PhaseRuntimeStatus::Active) else {
        return Vec::new();
    };
    let mut slots = state.max_concurrency;
    for node in state.nodes.values() {
        match node.status {
            PhaseNodeStatus::Failed
            | PhaseNodeStatus::Interrupted
            | PhaseNodeStatus::Stopping(_) => return Vec::new(),
            PhaseNodeStatus::Active { .. } => slots = slots.saturating_sub(1),
            _ => {}
        }
    }
    if slots == 0 {
        return Vec::new();
    }
    let ready = state.plan.declared_phases[index]
        .thread_ids
        .iter()
        .filter_map(|id| {
            let node = state.nodes.get(id.as_str())?;
            (node.status == PhaseNodeStatus::Pending && state.ready(node)).then_some(id.as_str())
        })
        .collect();
    prioritize(ready, &state.plan.critical_path, slots)
}

pub fn apply_node_approval(
    state: &mut PhaseBarrierState<'_>,
    receipt: ApprovalReceipt,
) -> Result<(), String> {
    let index = state
        .checked_phase(PhaseRuntimeStatus::Active)
        .ok_or("No active phase")?;
    let ids = &state.plan.declared_phases[index].thread_ids;
    let id = receipt.thread_id.as_str();
    let node = state.nodes.get(id).ok_or("Unknown thread")?;
    if !matches!(
        state.status,
        ExecutionRunStatus::Running | ExecutionRunStatus::Paused
    ) || !ids.contains(&receipt.thread_id)
        || !matches!(
            &node.status,
            PhaseNodeStatus::Active { reviewer: Some(reviewer), .. }
                if reviewer == &receipt.reviewer_identity
        )
        || !state.ready(node)
        || !state.covers_repositories(&receipt)
        || !node.accepts(id, state.plan_revision, &receipt)
    {
        return Err(format!("No current approval for {id}"));
    }
    let approved = 1 + ids
        .iter()
        .filter(|id| state.current_approval(id).is_some())
        .count();
    if approved == ids.len()
        && index + 1 == state.phase_states.len()
        && state.plan.external_gates.iter().any(|gate| {
            state.external_gates.get(&gate.gate_id) != Some(&ExternalGateStatus::Satisfied)
        })
    {
        return Err("Completion requires every external gate to be satisfied".into());
    }
    let node = state.nodes.get_mut(id).ok_or("Unknown thread")?;
    if let PhaseNodeStatus::Active { reviewer, .. } = &mut node.status {
        node.approved_reviewer = reviewer.take();
    }
    node.status = PhaseNodeStatus::Approved;
    node.receipt = Some(receipt);
    state.phase_states[index].approved_threads = approved as u32;
    if approved == ids.len() {
        state.phase_states[index].status = PhaseRuntimeStatus::Approved;
        if let Some(next) = state.phase_states.get_mut(index + 1) {
            next.status = PhaseRuntimeStatus::Active;
        } else {
            state.status = ExecutionRunStatus::Completed;
        }
    }
    Ok(())
}

/// Confirm a sibling attempt only after *both* handles (or the assembly reservation) stop.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SiblingStop {
    pub thread_id: PlanThreadId,
    pub attempt: u32,
    pub worker: Option<String>,
    pub reviewer: Option<String>,
}

pub fn apply_phase_fail_stop(
    state: &mut PhaseBarrierState<'_>,
    failed_thread_id: &str,
    reason: &str,
) -> Result<Vec<SiblingStop>, String> {
    let index = state.current_index().ok_or("No current phase")?;
    let phase = &mut state.phase_states[index];
    let declared = state.plan.declared_phases.get(index).ok_or("Unknown phase")?;
    let failed = state
        .nodes
        .get_mut(failed_thread_id)
        .ok_or("Unknown thread")?;
    if !matches!(
        state.status,
        ExecutionRunStatus::Running | ExecutionRunStatus::Paused
    ) || phase.status != PhaseRuntimeStatus::Active
        || !declared.thread_ids.iter().any(|id| id == failed_thread_id)
        || !matches!(failed.status, PhaseNodeStatus::Active { .. })
    {
        return Err(format!("Cannot fail {failed_thread_id} in this phase"));
    }

    failed.status = PhaseNodeStatus::Failed;
    state.status = ExecutionRunStatus::Failed;
    phase.halted_by_thread = Some(failed_thread_id.to_owned());
    phase.halt_reason = Some(reason.to_owned());
    let mut stops = Vec::new();
    for id in &declared.thread_ids {
        let Some(node) = state.nodes.get_mut(id.as_str()) else {
            continue;
        };
        if let PhaseNodeStatus::Active { worker, reviewer } = &mut node.status {
            let stop = SiblingStop {
                thread_id: id.clone(),
                attempt: node.attempt,
                worker: worker.take(),
                reviewer: reviewer.take(),
            };
            node.status = PhaseNodeStatus::Stopping(stop.clone());
            stops.push(stop);
            phase.unconfirmed_stop_threads.push(id.clone());
        }
    }
    phase.status = if phase.unconfirmed_stop_threads.is_empty() {
        PhaseRuntimeStatus::Halted
    } else {
        PhaseRuntimeStatus::HaltedUnconfirmedStop
    };
    Ok(stops)
}

pub fn confirm_sibling_stop(
    state: &mut PhaseBarrierState<'_>,
    stop: &SiblingStop,
) -> Result<(), String> {
    let index = state.current_index().ok_or("No current phase")?;
    let phase = &mut state.phase_states[index];
    let node = state
        .nodes
        .get_mut(stop.thread_id.as_str())
        .ok_or("Unknown thread")?;
    if phase.status != PhaseRuntimeStatus::HaltedUnconfirmedStop
        || !matches!(&node.status, PhaseNodeStatus::Stopping(expected) if expected == stop)
        || node.attempt != stop.attempt
    {
        return Err("Not awaiting this sibling attempt".into());
    }
    let position = phase
        .unconfirmed_stop_threads
        .iter()
        .position(|id| id == &stop.thread_id)
        .ok_or("Stop already confirmed")?;
    phase.unconfirmed_stop_threads.remove(position);
    node.status = PhaseNodeStatus::Interrupted;
    if phase.unconfirmed_stop_threads.is_empty() {
        phase.status = PhaseRuntimeStatus::Halted;
    }
    Ok(())
}

pub fn reset_failed_or_interrupted_node_for_retry(
    state: &mut PhaseBarrierState<'_>,
    id: &str,
) -> Result<(), String> {
    let index = state
        .checked_phase(PhaseRuntimeStatus::Halted)
        .ok_or("Retry requires a halted phase with all stops confirmed")?;
    let node = state.nodes.get(id).ok_or("Unknown thread")?;
    if state.status != ExecutionRunStatus::Failed
        || !state.plan.declared_phases[index]
            .thread_ids
            .iter()
            .any(|t| t == id)
        || !matches!(
            node.status,
            PhaseNodeStatus::Failed | PhaseNodeStatus::Interrupted
        )
        || !state.ready(node)
    {
        return Err(format!("Cannot retry {id}"));
    }
    let node = state.nodes.get_mut(id).ok_or("Unknown thread")?;
    node.attempt = node.attempt.checked_add(1).ok_or("Attempt limit exceeded")?;
    node.status = PhaseNodeStatus::Pending;
    node.fix_cycles_used = 0;
    node.repo_candidate_shas.clear();
    node.diff_digest.clear();
    node.approved_reviewer = None;
    if let Some(receipt) = &mut node.receipt {
        receipt.valid = false;
        receipt.invalidated_reason = Some("Thread retried".into());
    }

    if !state.nodes.values().any(|n| {
        matches!(
            n.status,
            PhaseNodeStatus::Failed | PhaseNodeStatus::Interrupted | PhaseNodeStatus::Stopping(_)
        )
    }) {
        let phase = &mut state.phase_states[index];
        phase.status = PhaseRuntimeStatus::Active;
        phase.halted_by_thread = None;
        phase.halt_reason = None;
        state.status = ExecutionRunStatus::Running;
    }
    Ok(())
}

pub fn resume(state: &mut PhaseBarrierState<'_>) -> Result<(), String> {
    if state.status != ExecutionRunStatus::Paused
        || state.checked_phase(PhaseRuntimeStatus::Active).is_none()
    {
        return Err("Only a paused, active phase can resume".into());
    }
    state.status = ExecutionRunStatus::Running;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    use canicode_protocol::execution_runs::VerificationCommandRecord;

    #[test]
    fn approval_binds_the_reviewed_candidate_and_attempt() {
        let mut node = PhaseNode::pending(&[], &[], "standard", "high");
        node.diff_digest = "diff".into();
        node.repo_candidate_shas.insert("app".into(), "sha".into());
        let receipt = ApprovalReceipt {
            receipt_id: "r1".into(),
            plan_revision: "p1".into(),
            thread_id: "T9".into(),
            worker_attempt: 1,
            review_cycle: 0,
            repo_candidate_shas: node.repo_candidate_shas.clone(),
            diff_digest: node.diff_digest.clone(),
            verification_records: vec![VerificationCommandRecord {
                command: "cargo check".into(),
                exit_code: 0,
                output_digest: "digest".into(),
                stdout_tail: String::new(),
                stderr_tail: String::new(),
                duration_ms: 20,
            }],
            reviewer_identity: "reviewer".into(),
            reviewer_model: "standard".into(),
            reasoning_effort: "high".into(),
            verdict: ReviewVerdict::Approved,
            issued_at: "2026-01-01T00:00:00Z".into(),
            valid: true,
            invalidated_reason: None,
        };
        assert!(node.accepts("T9", "p1", &receipt));
        assert!(!node.accepts("T8", "p1", &receipt));
        assert!(!node.accepts("T9", "p2", &receipt));
        let changes: &[fn(&mut ApprovalReceipt)] = &[
            |r| r.valid = false,
            |r| r.invalidated_reason = Some("superseded".into()),
            |r| r.verdict = ReviewVerdict::ChangesRequested,
            |r| r.worker_attempt += 1,
            |r| r.review_cycle += 1,
            |r| r.diff_digest.push('x'),
            |r| r.repo_candidate_shas.clear(),
            |r| r.reviewer_model.push('x'),
            |r| r.reasoning_effort.clear(),
            |r| r.verification_records.clear(),
            |r| r.verification_records[0].exit_code = 1,
            |r| r.verification_records[0].command.clear(),
            |r| r.verification_records[0].output_digest.clear(),
        ];
        for change in changes {
            let mut changed = receipt.clone();
            change(&mut changed);
            assert!(!node.accepts("T9", "p1", &changed));
        }
    }
}
