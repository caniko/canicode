use crate::contracts::canicode_policy::{Role, WorkerResult, WorkerStatus};
use serde::Deserialize;

/// Supplied by the owner at session creation, never decoded from worker output.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Worker {
    pub role: Role,
    pub task_id: String,
    pub work_item_id: String,
    pub revision: String,
}

impl Worker {
    pub fn validate(&self, bytes: &[u8]) -> Result<WorkerResult, &'static str> {
        if bytes.len() > 64 * 1024 || !matches!(self.role, Role::Leaf | Role::Reviewer) {
            return Err("INVALID_WORKER_RESULT");
        }
        let result: WorkerResult = serde_json::from_slice(bytes).map_err(|_| "INVALID_WORKER_RESULT")?;
        if result.task_id != self.task_id || result.work_item_id != self.work_item_id
            || result.summary.trim().is_empty() || result.summary.split_whitespace().take(301).count() > 300
            || result.checks.len() > 128 || result.blockers.len() > 128
            || [&result.changed_paths, &result.artifact_refs, &result.evidence_refs].into_iter()
                .any(|list| list.len() > 256 || list.iter().any(|entry| entry.trim().is_empty()))
            || result.checks.iter().any(|check| check.revision_id != self.revision)
            || (self.role == Role::Reviewer && !result.changed_paths.is_empty())
            || (result.status == WorkerStatus::Completed && (result.revision_id.as_ref() != Some(&self.revision)
                || result.evidence_refs.is_empty() || !result.blockers.is_empty()))
            || (result.status == WorkerStatus::Blocked && result.blockers.is_empty())
            || (result.status == WorkerStatus::Checkpointed && result.next_action.as_deref().is_none_or(|s| s.trim().is_empty())) {
            return Err("INVALID_WORKER_RESULT");
        }
        Ok(result)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VisualSurface { Ui, Svg, Scene }

/// These are opt-in preferences, not evidence that the rendering is defective.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VisualPreferences {
    pub surface: VisualSurface,
    pub avoid_repeated_bells: bool,
    pub avoid_corner_audio: bool,
}

#[derive(Default)]
pub struct Hints { emitted: bool }

impl Hints {
    pub fn inspect(&mut self, preferences: Option<&VisualPreferences>, text: &str) -> Option<&'static str> {
        let prefs = preferences?;
        if self.emitted || text.len() > 64 * 1024 { return None; }
        let mut bells = 0;
        let mut corner_audio = false;
        for line in text.lines().map(str::trim_start) {
            if line.starts_with("<Bell ") || line.starts_with("<Bell/>") { bells += 1; }
            if line.starts_with("<AudioPill ") && line.contains("corner=") { corner_audio = true; }
        }
        let motif = if prefs.avoid_repeated_bells && bells > 1 { "repeated bells" }
            else if prefs.avoid_corner_audio && corner_audio { "corner audio control" }
            else { return None };
        self.emitted = true;
        Some(motif)
    }
}
