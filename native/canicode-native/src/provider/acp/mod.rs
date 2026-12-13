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

impl Phase {
    pub fn admit(&self, tokens: u64, route_limit: u64, context: u64, reserve: u64) -> Result<(), &'static str> {
        let cap = 272_000.min(route_limit).min(context.saturating_sub(reserve));
        if tokens > cap || self.turns >= 35 || self.active_ms >= 3_600_000 {
            Err("HARD_CHECKPOINT_REQUIRED")
        } else if tokens >= 210_000.min(cap.saturating_sub(8192)) || self.turns >= 25 || self.active_ms >= 2_700_000 {
            Err("CHECKPOINT_REQUIRED")
        } else {
            Ok(())
        }
    }
}
