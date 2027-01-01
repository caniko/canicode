//! Gate identity is supplied by the authenticated responder, never the review payload.

use canicode_protocol::execution_plans::ExternalGateSpec;
use canicode_protocol::execution_runs::{ExternalGateResolution, ExternalGateStatus};
use canicode_protocol::primitives::{ExecutionRunId, IsoDateTime};

use super::scheduler::{ExecutionRunScheduler, SchedulerError};

#[derive(Debug)]
pub struct GateActor {
    pub id: String,
    pub actor_kind: String,
}

pub(super) fn gate_satisfied(
    gate: &ExternalGateSpec,
    resolutions: &[ExternalGateResolution],
) -> bool {
    resolutions.iter().any(|r| {
        r.gate_id == gate.gate_id
            && r.status == ExternalGateStatus::Satisfied
            && !r.resolved_by.trim().is_empty()
            && !r.actor_kind.trim().is_empty()
            && (!gate.human_only || r.actor_kind == "human")
    })
}

pub(super) fn resolution(
    gate: &ExternalGateSpec,
    actor: GateActor,
    evidence_ref: Option<String>,
    note: Option<String>,
    at: &IsoDateTime,
) -> Result<ExternalGateResolution, SchedulerError> {
    let operator = actor.actor_kind == "human_operator";
    if gate.human_only && !operator {
        return Err(SchedulerError::Invalid("Human operator required.".into()));
    }
    if actor.id.trim().is_empty() || actor.actor_kind.trim().is_empty() {
        return Err(SchedulerError::Invalid(
            "Missing gate responder identity.".into(),
        ));
    }
    Ok(ExternalGateResolution {
        gate_id: gate.gate_id.clone(),
        status: ExternalGateStatus::Satisfied,
        resolved_by: actor.id,
        // The SQLite constraint uses `human` for authenticated operators.
        actor_kind: if operator {
            "human".into()
        } else {
            actor.actor_kind
        },
        evidence_ref,
        note,
        resolved_at: at.as_str().to_owned(),
    })
}

impl ExecutionRunScheduler {
    pub async fn resolve_external_gate(
        &self,
        run_id: &ExecutionRunId,
        gate_id: &str,
        actor: GateActor,
        evidence_ref: Option<String>,
        note: Option<String>,
    ) -> Result<canicode_protocol::execution_runs::ExecutionRunsResolveGateResult, SchedulerError>
    {
        self.satisfy_gate(run_id, gate_id, actor, evidence_ref, note, None)
            .await
    }
}
