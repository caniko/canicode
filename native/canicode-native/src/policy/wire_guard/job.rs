use super::{Check, Mode, Phase, PhaseBudget};

/// Elapsed time is monotonic since the original submission, including time
/// spent waiting for approval or the remote scheduler. Never reset on poll.
pub struct Job {
    id: String,
    deadline_ms: u64,
    last_ms: u64,
    phase_budget: PhaseBudget,
    pub queued_ms: u64,
}

impl Job {
    pub fn new(mode: Mode, id: &str, remaining_authorization_ms: Option<u64>) -> Check<Self> {
        let hours = match mode {
            Mode::Background2h => 2,
            Mode::Background8h => 8,
            Mode::Batch => 24,
            Mode::Persistent if remaining_authorization_ms.is_some() => 24,
            _ => return Err("UNVERIFIED_JOB"),
        };
        if id.is_empty() || id.len() > 256 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')) {
            return Err("INVALID_PROVIDER_ID");
        }
        let window = hours * 3_600_000;
        Ok(Self {
            id: id.into(),
            deadline_ms: remaining_authorization_ms.unwrap_or(window).min(window),
            last_ms: 0,
            phase_budget: PhaseBudget::default(),
            queued_ms: 0,
        })
    }

    pub(super) fn with_phase_budget(mut self, budget: PhaseBudget, accounted_ms: u64) -> Self {
        self.phase_budget = budget;
        // The submission was already charged as active time by the exchange.
        self.last_ms = accounted_ms;
        self
    }

    pub fn observe(&mut self, phase: &mut Phase, id: &str, status: &str, elapsed_ms: u64) -> Check<()> {
        if id != self.id { return Err("UNVERIFIED_JOB"); }
        let delta = elapsed_ms.checked_sub(self.last_ms).ok_or("INVALID_CLOCK")?;
        match status {
            "queued" => self.queued_ms += delta,
            "in_progress" => phase.active_ms = phase.active_ms.saturating_add(delta),
            _ => return Err("UNVERIFIED_JOB"),
        }
        self.last_ms = elapsed_ms;
        if elapsed_ms >= self.deadline_ms { return Err("ABSOLUTE_DEADLINE"); }
        if self.phase_budget.remaining_active_ms(*phase) == 0 { return Err("HARD_CHECKPOINT_REQUIRED"); }
        Ok(())
    }
}
