//! Admission at the ACP boundary. The TS runtime remains the process owner.
use serde::Deserialize;

#[cfg(feature = "wire-guard")]
pub mod evidence;
pub mod output;
pub mod recovery;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PendingEffects {
    pub earlier_completed_effect_refs: Vec<String>,
    pub pending_local_mutation: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Proposal {
    pub status: String,
    pub incomplete_reason: Option<String>,
    pub tool_arguments_complete: bool,
    pub proposed_patch: Option<String>,
}

pub struct OmpAcpSupport;

impl OmpAcpSupport {
    pub fn admit_response<'a>(effects: &mut PendingEffects, proposal: &'a Proposal) -> Result<Option<&'a str>, &'static str> {
        let pending = std::mem::take(&mut effects.pending_local_mutation);
        Self::require_complete(&proposal.status, proposal.incomplete_reason.is_some(), proposal.tool_arguments_complete)?;
        if pending {
            return proposal.proposed_patch.as_deref().filter(|value| !value.trim().is_empty())
                .map(Some).ok_or("INCOMPLETE_OUTPUT");
        }
        Ok(None)
    }

    pub fn require_complete(status: &str, incomplete: bool, valid_arguments: bool) -> Result<(), &'static str> {
        match status {
            "completed" if !incomplete && valid_arguments => Ok(()),
            "cancelled" => Err("CANCELLED"),
            "failed" => Err("PROVIDER_FAILURE"),
            _ => Err("INCOMPLETE_OUTPUT"),
        }
    }

    pub fn check_mode(requested: &str, verified: &str) -> Result<(), &'static str> {
        if requested == verified && matches!(requested, "approval-required" | "auto-accept-edits" | "auto" | "full-access") {
            Ok(())
        } else {
            Err("UNVERIFIED_PERMISSION_MODE")
        }
    }
}

#[derive(Clone, Copy, Default, Debug)]
pub struct Phase {
    pub turns: u32,
    pub active_ms: u64,
}

#[cfg(any(feature = "wire-guard", feature = "policy-openai"))]
pub(crate) const MAX_PHASE_TURNS: u32 = 35;
#[cfg(any(feature = "wire-guard", feature = "policy-openai"))]
pub(crate) const MAX_PHASE_ACTIVE_SECONDS: u64 = 3600;

#[cfg(feature = "wire-guard")]
#[derive(Clone, Copy)]
pub(crate) struct PhaseBudget {
    soft_turns: u32,
    hard_turns: u32,
    soft_active_ms: u64,
    hard_active_ms: u64,
}

#[cfg(feature = "wire-guard")]
impl Default for PhaseBudget {
    fn default() -> Self {
        Self {
            soft_turns: 25,
            hard_turns: MAX_PHASE_TURNS,
            soft_active_ms: 2_700_000,
            hard_active_ms: MAX_PHASE_ACTIVE_SECONDS * 1000,
        }
    }
}

#[cfg(feature = "wire-guard")]
impl PhaseBudget {
    #[cfg(feature = "policy-openai")]
    pub(crate) fn from_seconds(
        soft_turns: u32,
        hard_turns: u32,
        soft_active_seconds: u64,
        hard_active_seconds: u64,
    ) -> Self {
        Self {
            soft_turns,
            hard_turns,
            soft_active_ms: soft_active_seconds * 1000,
            hard_active_ms: hard_active_seconds * 1000,
        }
    }

    pub(crate) fn remaining_active_ms(self, phase: Phase) -> u64 {
        self.hard_active_ms.saturating_sub(phase.active_ms)
    }

    pub(crate) fn admit(
        self,
        phase: Phase,
        tokens: u64,
        route_limit: u64,
        context: u64,
        reserve: u64,
    ) -> Result<(), &'static str> {
        let cap = 272_000.min(route_limit).min(context.saturating_sub(reserve));
        if tokens > cap || phase.turns >= self.hard_turns || self.remaining_active_ms(phase) == 0 {
            Err("HARD_CHECKPOINT_REQUIRED")
        } else if tokens >= 210_000.min(cap.saturating_sub(8192))
            || phase.turns >= self.soft_turns
            || phase.active_ms >= self.soft_active_ms
        {
            Err("CHECKPOINT_REQUIRED")
        } else {
            Ok(())
        }
    }
}
