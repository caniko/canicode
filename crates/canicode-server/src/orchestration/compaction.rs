#![forbid(unsafe_code)]

//! Idle compaction eligibility window and compaction boundary tracking.
//!
//! Mirrors `apps/server/src/orchestration-v2/IdleCompaction.ts`:
//! - Requires >= `MIN_CONTEXT_TOKENS` (100,000) used tokens on the active provider thread.
//! - Schedules compaction `LEAD_MS` (2 minutes) prior to prompt cache expiration so the
//!   compaction request hits warm cache instead of paying a cold uncached read.
//! - Skips deleted, archived, settled, snoozed, unlisted (subagent/side-chat), already-compacted
//!   (`/compact`), pending runtime-request, pending merge-back, or pending background-work threads.

use canicode_protocol::orchestration::{OrchestrationV2AppThread, ThreadRelationshipToParent};
use canicode_protocol::primitives::{OptionalNullable, RunId, parse_iso_datetime_utc_ms};
use serde::{Deserialize, Serialize};

use crate::orchestration::decider::{DeciderRunState, DeciderRunStatus};

/// Minimum context tokens before idle compaction is worthwhile (`COMPACTION_SUGGESTION_MIN_TOKENS`).
pub const MIN_CONTEXT_TOKENS: u64 = 100_000;
/// Lead time before prompt cache expiration (`2 * 60_000` ms).
pub const COMPACTION_LEAD_MS: i64 = 2 * 60_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTurnUsage {
    pub provider_thread_id: String,
    pub used_tokens: u64,
    pub updated_at_ms: i64,
    pub prompt_cache_expires_at_ms: Option<i64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct IdleCompactionInput<'a> {
    pub thread: &'a OrchestrationV2AppThread,
    pub runs: &'a [DeciderRunState],
    pub latest_run_message_text: Option<&'a str>,
    pub active_provider_driver: Option<&'a str>,
    pub active_provider_thread_id: Option<&'a str>,
    pub active_provider_instance_id: Option<&'a str>,
    pub provider_turn_usages: &'a [ProviderTurnUsage],
    pub has_pending_runtime_request: bool,
    pub has_pending_merge_back: bool,
    pub has_pending_background_work: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdleCompactionWindow {
    pub run_id: RunId,
    pub start_ms: i64,
    pub end_ms: i64,
}

pub fn is_listed_thread_lineage(thread: &OrchestrationV2AppThread) -> bool {
    if thread.lineage.relationship_to_parent == Some(ThreadRelationshipToParent::Subagent) {
        return false;
    }
    if thread.lineage.side_chat == Some(true) {
        return false;
    }
    if thread.delegated_from.is_some() {
        return false;
    }
    true
}

/// Evaluates whether an idle thread should trigger compaction and returns `[start_ms, end_ms]`.
pub fn idle_compaction_window(
    input: &IdleCompactionInput<'_>,
    now_ms: i64,
) -> Option<IdleCompactionWindow> {
    let thread = input.thread;
    if thread.deleted_at.is_some() || thread.archived_at.is_some() {
        return None;
    }
    if thread.settled_at.is_some()
        || thread.settled_override
            == Some(canicode_protocol::orchestration::ThreadSettledOverride::Settled)
    {
        return None;
    }
    if let OptionalNullable::Value(ref until) = thread.snoozed_until
        && let Some(until_ms) = parse_iso_datetime_utc_ms(until.as_str())
        && (until_ms as i64) > now_ms
    {
        return None;
    }
    if !is_listed_thread_lineage(thread) {
        return None;
    }

    let latest_run = input
        .runs
        .iter()
        .filter(|r| r.status != DeciderRunStatus::Cancelled || r.started_at.is_some())
        .max_by_key(|r| r.ordinal)?;
    if latest_run.status != DeciderRunStatus::Completed || latest_run.completed_at.is_none()
    {
        return None;
    }

    let msg_text = input.latest_run_message_text?;
    if msg_text.trim().eq_ignore_ascii_case("/compact") {
        return None;
    }

    if input.has_pending_runtime_request
        || input.has_pending_merge_back
        || input.has_pending_background_work
    {
        return None;
    }

    let active_pt = input.active_provider_thread_id?;
    let latest_run_pt = latest_run.provider_thread_id.as_ref()?.as_str();
    if input.active_provider_driver != Some("claudeAgent")
        || active_pt != latest_run_pt
        || input.active_provider_instance_id != Some(thread.provider_instance_id.as_str())
        || latest_run.provider_instance_id != thread.provider_instance_id
    {
        return None;
    }

    let latest_usage = input
        .provider_turn_usages
        .iter()
        .filter(|u| u.provider_thread_id == active_pt)
        .max_by_key(|u| u.updated_at_ms)?;

    if latest_usage.used_tokens < MIN_CONTEXT_TOKENS {
        return None;
    }

    let end_ms = latest_usage.prompt_cache_expires_at_ms?;
    if now_ms >= end_ms {
        return None;
    }

    Some(IdleCompactionWindow {
        run_id: latest_run.id.clone(),
        start_ms: end_ms.saturating_sub(COMPACTION_LEAD_MS),
        end_ms,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompactionLifecycleStatus {
    InProgress,
    Completed,
    Failed,
    Cancelled,
}

/// Computes the effective context boundary ordinal: the ordinal of the most recent completed
/// compaction run (if any), else `0` (all runs in scope).
pub fn context_boundary_ordinal(
    runs: &[DeciderRunState],
    message_texts: &std::collections::BTreeMap<String, String>,
) -> u64 {
    runs.iter()
        .filter(|r| r.status == DeciderRunStatus::Completed)
        .filter(|r| {
            r.user_message_id
                .as_ref()
                .and_then(|mid| message_texts.get(mid.as_str()))
                .is_some_and(|text| text.trim().eq_ignore_ascii_case("/compact"))
        })
        .map(|r| r.ordinal)
        .max()
        .unwrap_or(0)
}
