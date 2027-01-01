use canicode_protocol::execution_runs::{ExecutionRun, ExecutionRunsResolveGateInput, ExternalGateStatus};
use canicode_protocol::primitives::ExecutionRunId;

#[derive(Clone, Debug)]
pub struct ExternalGateDialog {
    run_id: ExecutionRunId,
    revision: u64,
    pub gate_id: String,
    pub evidence_ref: String,
    pub note: String,
}

impl ExternalGateDialog {
    pub(crate) fn open(run: &ExecutionRun, gate_id: String) -> Self {
        Self {
            run_id: run.id.clone(),
            revision: run.revision,
            gate_id,
            evidence_ref: String::new(),
            note: String::new(),
        }
    }

    pub fn blocked_reason(&self, run: &ExecutionRun) -> Option<&'static str> {
        if self.run_id != run.id || self.revision != run.revision {
            Some("Run changed. Reopen this prerequisite to review the latest state.")
        } else if self.evidence_ref.trim().is_empty() || self.note.trim().is_empty() {
            Some("Enter both an evidence reference and an operator note.")
        } else {
            None
        }
    }

    pub(crate) fn resolution(&self, run: &ExecutionRun) -> ExecutionRunsResolveGateInput {
        ExecutionRunsResolveGateInput {
            project_id: run.project_id.clone(),
            run_id: self.run_id.clone(),
            expected_revision: self.revision,
            gate_id: self.gate_id.clone(),
            status: ExternalGateStatus::Satisfied,
            evidence_ref: Some(self.evidence_ref.trim().to_owned()),
            note: Some(self.note.trim().to_owned()),
        }
    }
}
