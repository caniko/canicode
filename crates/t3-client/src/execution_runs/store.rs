use std::collections::BTreeMap;
use std::fmt::Write;

use canicode_protocol::execution_runs::{
    ExecutionRun, ExecutionRunNodeState, ExecutionRunsEventsResult, PhaseRuntimeStatus,
    VerificationCommandRecord,
};
use canicode_protocol::primitives::{ExecutionRunId, PlanThreadId};
use serde::Serialize;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ConnectionState {
    Live,
    Reconnecting,
    Resyncing,
    #[default]
    Disconnected,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[must_use]
pub enum DeltaOutcome {
    Ignored,
    Applied,
    ResyncRequired,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct RunSelection {
    pub phase_id: Option<String>,
    pub node_id: Option<PlanThreadId>,
}

type PreviousAttempts = BTreeMap<PlanThreadId, BTreeMap<u64, ExecutionRunNodeState>>;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AttemptGap {
    plan_thread_id: PlanThreadId,
    first_attempt: u64,
    next_observed_attempt: u64,
    last_observed_revision: u64,
    last_observed_verification_records: Vec<VerificationCommandRecord>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct AttemptHistory {
    previous_attempts: PreviousAttempts,
    attempt_gaps: Vec<AttemptGap>,
}

#[derive(Debug, Default)]
pub struct RunState {
    pub run: Option<ExecutionRun>,
    pub connection_state: ConnectionState,
    pub selection: RunSelection,
    // A disconnected get must not forget the highest revision that triggered recovery.
    required_revision: u64,
    history: AttemptHistory,
}

impl RunState {
    pub fn last_revision(&self) -> Option<u64> {
        self.run.as_ref().map(|run| run.revision)
    }

    pub fn phase_is_blocked(&self, phase_id: &str) -> bool {
        let Some(run) = &self.run else { return false };
        let Some(phase) = run.phase_states.iter().find(|p| p.phase_id == phase_id) else {
            return false;
        };
        phase.status == PhaseRuntimeStatus::Pending
            && run.phase_states.iter().any(|p| {
                p.ordinal < phase.ordinal
                    && matches!(
                        p.status,
                        PhaseRuntimeStatus::Halted | PhaseRuntimeStatus::HaltedUnconfirmedStop
                    )
            })
    }
}

#[derive(Debug, Default)]
pub struct ExecutionRunStore {
    runs: BTreeMap<ExecutionRunId, RunState>,
}

impl ExecutionRunStore {
    pub fn get(&self, id: &ExecutionRunId) -> Option<&RunState> {
        self.runs.get(id)
    }

    pub fn selection_mut(&mut self, id: &ExecutionRunId) -> Option<&mut RunSelection> {
        self.runs.get_mut(id).map(|state| &mut state.selection)
    }

    pub(super) fn set_connection(&mut self, id: &ExecutionRunId, connection: ConnectionState) {
        self.runs.entry(id.clone()).or_default().connection_state = connection;
    }

    // A replay-gap error means the server is ahead. Resubscribing at the
    // same cursor would just return the same error indefinitely.
    pub(super) fn require_newer_snapshot(&mut self, id: &ExecutionRunId) -> anyhow::Result<()> {
        let state = self
            .runs
            .get_mut(id)
            .ok_or_else(|| anyhow::anyhow!("unknown run"))?;
        state.required_revision = state
            .last_revision()
            .and_then(|r| r.checked_add(1))
            .ok_or_else(|| anyhow::anyhow!("no next execution run revision"))?;
        Ok(())
    }

    pub fn apply_snapshot(&mut self, run: ExecutionRun) -> bool {
        let state = self.runs.entry(run.id.clone()).or_default();
        if run.revision < state.required_revision
            || state.run.as_ref().is_some_and(|old| {
                old.revision > run.revision
                    || old.project_id != run.project_id
                    || old.environment_id != run.environment_id
            })
        {
            return false;
        }
        if let Some(old) = state.run.take() {
            for (id, node) in old.nodes {
                let Some(next) = run.nodes.get(&id) else {
                    continue;
                };
                if next.node.attempt > node.node.attempt {
                    state
                        .history
                        .archive(node, old.revision, next.node.attempt, run.revision);
                }
            }
        }
        state.run = Some(run);
        state.connection_state = ConnectionState::Live;
        true
    }

    pub fn apply_delta(&mut self, delta: ExecutionRunsEventsResult) -> DeltaOutcome {
        let summary = delta.run;
        let Some(state) = self.runs.get_mut(&summary.id) else {
            let state = self.runs.entry(summary.id).or_default();
            state.connection_state = ConnectionState::Resyncing;
            state.required_revision = summary.revision;
            return DeltaOutcome::ResyncRequired;
        };
        if state.run.as_ref().is_some_and(|run| {
            summary.revision <= run.revision
                || summary.project_id != run.project_id
                || summary.environment_id != run.environment_id
        }) || matches!(
            state.connection_state,
            ConnectionState::Disconnected | ConnectionState::Reconnecting
        ) {
            return DeltaOutcome::Ignored;
        }
        state.required_revision = state.required_revision.max(summary.revision);
        if state.connection_state == ConnectionState::Resyncing {
            return DeltaOutcome::Ignored;
        }
        let run = state.run.as_mut().expect("live runs have a snapshot");
        if delta.resync_required
            || run.revision.checked_add(1) != Some(summary.revision)
            || summary.node_count != run.nodes.len() as u64
            || delta
                .changed_nodes
                .iter()
                .any(|n| !run.nodes.contains_key(&n.node.plan_thread_id))
        {
            state.connection_state = ConnectionState::Resyncing;
            return DeltaOutcome::ResyncRequired;
        }
        run.revision = summary.revision;
        run.status = summary.status;
        run.updated_at = summary.updated_at;
        run.completed_at = summary.completed_at;
        run.max_concurrency = summary.max_concurrency;
        for node in delta.changed_nodes {
            let current = run
                .nodes
                .get_mut(&node.node.plan_thread_id)
                .expect("validated node ID");
            let old = std::mem::replace(current, node);
            if old.node.attempt < current.node.attempt {
                state
                    .history
                    .archive(old, run.revision - 1, current.node.attempt, run.revision);
            }
        }
        merge(&mut run.phase_states, delta.phase_states, |p| &p.phase_id);
        merge(&mut run.approval_receipts, delta.approval_receipts, |r| {
            &r.receipt_id
        });
        merge(&mut run.external_gates, delta.external_gates, |g| {
            &g.gate_id
        });
        DeltaOutcome::Applied
    }

    pub fn export_history_json(&self, id: &ExecutionRunId) -> anyhow::Result<String> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct History<'a> {
            #[serde(flatten)]
            run: &'a ExecutionRun,
            #[serde(flatten)]
            attempts: &'a AttemptHistory,
        }
        let (run, attempts) = self.history(id)?;
        Ok(serde_json::to_string_pretty(&History { run, attempts })?)
    }

    pub fn export_history_markdown(&self, id: &ExecutionRunId) -> anyhow::Result<String> {
        let (run, history) = self.history(id)?;
        let mut out = format!(
            "# Execution history\n\n    Run: {:?}\n    Revision: {}\n\n## Phases\n\n",
            id.as_str(),
            run.revision
        );
        for phase in &run.phase_states {
            let status = match phase.status {
                PhaseRuntimeStatus::Pending => "PENDING",
                PhaseRuntimeStatus::Active => "ACTIVE",
                PhaseRuntimeStatus::Halted => "HALTED",
                PhaseRuntimeStatus::HaltedUnconfirmedStop => "HALTED_UNCONFIRMED_STOP",
                PhaseRuntimeStatus::Approved => "APPROVED",
            };
            writeln!(
                out,
                "    {:?}: {}/{} {status}",
                phase.phase_id, phase.approved_threads, phase.total_threads
            )?;
            record(&mut out, phase)?;
        }
        out.push_str("\n## Node attempts and verification\n\n");
        for (thread, node) in &run.nodes {
            for attempt in history
                .previous_attempts
                .get(thread)
                .into_iter()
                .flat_map(|m| m.values())
                .chain([node])
            {
                writeln!(out, "    {thread} attempt {}", attempt.node.attempt)?;
                record(&mut out, attempt)?;
            }
        }
        for gap in &history.attempt_gaps {
            writeln!(
                out,
                "    {}: outcome unknown from attempt {} until attempt {} (missed revisions)",
                gap.plan_thread_id, gap.first_attempt, gap.next_observed_attempt
            )?;
            record(&mut out, gap)?;
        }
        out.push_str("\n## External gates\n\n");
        for gate in &run.external_gates {
            record(&mut out, gate)?;
        }
        out.push_str("\n## Approval receipts\n\n");
        for receipt in &run.approval_receipts {
            let validity = if receipt.valid {
                "valid"
            } else {
                "invalidated"
            };
            writeln!(out, "    {:?}: {validity}", receipt.receipt_id)?;
            record(&mut out, receipt)?;
        }
        Ok(out)
    }

    fn history(&self, id: &ExecutionRunId) -> anyhow::Result<(&ExecutionRun, &AttemptHistory)> {
        let state = self
            .get(id)
            .and_then(|s| s.run.as_ref().map(|run| (run, &s.history)));
        state.ok_or_else(|| anyhow::anyhow!("no snapshot for execution run {id}"))
    }
}

impl AttemptHistory {
    fn archive(
        &mut self,
        old: ExecutionRunNodeState,
        revision: u64,
        next_attempt: u64,
        next_revision: u64,
    ) {
        // A snapshot can skip both failure and retry. Only a contiguous transition
        // establishes the last state before the attempt changed.
        if next_revision - revision != 1 || next_attempt - old.node.attempt != 1 {
            self.attempt_gaps.push(AttemptGap {
                plan_thread_id: old.node.plan_thread_id,
                first_attempt: old.node.attempt,
                next_observed_attempt: next_attempt,
                last_observed_revision: revision,
                last_observed_verification_records: old.verification_records,
            });
        } else {
            self.previous_attempts
                .entry(old.node.plan_thread_id.clone())
                .or_default()
                .insert(old.node.attempt, old);
        }
    }
}

fn merge<T>(items: &mut Vec<T>, changes: Vec<T>, key: impl Fn(&T) -> &str) {
    for change in changes {
        if let Some(item) = items.iter_mut().find(|item| key(item) == key(&change)) {
            *item = change;
        } else {
            items.push(change);
        }
    }
}

fn record(out: &mut String, value: &impl Serialize) -> anyhow::Result<()> {
    for line in serde_json::to_string_pretty(value)?.lines() {
        writeln!(out, "    {line}")?;
    }
    Ok(())
}
