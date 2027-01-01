#![forbid(unsafe_code)]

//! Context handoff preparation (`delta_since_target_last_seen`, `full_thread_summary`,
//! `fork_delta`, `legacy_import`, `side_chat`) with strict token/byte budget caps and
//! ordinal-gap-safe visible delta computation.

use std::collections::{BTreeMap, BTreeSet};

use canicode_protocol::orchestration::OrchestrationV2TurnItem;
use canicode_protocol::primitives::{
    ContextHandoffId, ContextTransferId, IsoDateTime, ProviderInstanceId, ProviderThreadId, RunId,
    ThreadId,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::orchestration::decider::{DeciderRunState, DeciderRunStatus};

/// Default handoff token cap (matching `DEFAULT_HANDOFF_TOKEN_CAP` in `handoffBudget.ts`).
pub const DEFAULT_HANDOFF_TOKEN_CAP: usize = 16_000;
/// Hard byte cap for rendered handoff context (`HANDOFF_BYTE_CAP`).
pub const HANDOFF_BYTE_CAP: usize = 64_000;
/// Minimum configurable token cap.
pub const MIN_HANDOFF_TOKEN_CAP: usize = 1_024;
/// Per-command output snippet limit inside handoff summaries.
pub const HANDOFF_COMMAND_OUTPUT_LIMIT: usize = 4_096;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffStrategy {
    DeltaSinceTargetLastSeen,
    FullThreadSummary,
    ForkDelta,
    LegacyImport,
    SideChat,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoveredRunOrdinals {
    pub from: u64,
    pub to: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedContextHandoff {
    pub id: ContextHandoffId,
    pub thread_id: ThreadId,
    pub target_run_id: RunId,
    pub transfer_id: Option<ContextTransferId>,
    pub from_provider_thread_ids: Vec<ProviderThreadId>,
    pub to_provider_thread_id: ProviderThreadId,
    pub from_provider_instance_id: Option<ProviderInstanceId>,
    pub to_provider_instance_id: ProviderInstanceId,
    pub strategy: HandoffStrategy,
    pub covered_run_ordinals: CoveredRunOrdinals,
    pub rendered_history: String,
    pub included_items: usize,
    pub truncated: bool,
    pub created_at: IsoDateTime,
}

/// Computes the inclusive `[from, to]` run ordinal range covered by `items`,
/// gracefully handling non-contiguous ordinal gaps and excluding rolled-back runs.
pub fn visible_delta_run_ordinals(
    runs: &[DeciderRunState],
    items: &[OrchestrationV2TurnItem],
) -> CoveredRunOrdinals {
    let ordinal_by_run: BTreeMap<&str, u64> = runs
        .iter()
        .filter(|r| {
            r.status != DeciderRunStatus::RolledBack
                && (r.status != DeciderRunStatus::Cancelled || r.started_at.is_some())
        })
        .map(|r| (r.id.as_str(), r.ordinal))
        .collect();
    let mut min_ord = u64::MAX;
    let mut max_ord = 0u64;
    let mut found = false;
    for item in items {
        if let Some(run_id) = &item.base.run_id
            && let Some(&ord) = ordinal_by_run.get(run_id.as_str())
        {
            min_ord = min_ord.min(ord);
            max_ord = max_ord.max(ord);
            found = true;
        }
    }
    if found {
        CoveredRunOrdinals {
            from: min_ord,
            to: max_ord,
        }
    } else {
        CoveredRunOrdinals { from: 1, to: 1 }
    }
}

/// Drops items belonging to rolled-back runs or cancelled queued runs that never started,
/// and respects the latest compaction context boundary.
pub fn visible_conversation_items<'a>(
    runs: &[DeciderRunState],
    items: &'a [OrchestrationV2TurnItem],
    context_boundary_ordinal: u64,
) -> Vec<&'a OrchestrationV2TurnItem> {
    let excluded_runs: BTreeSet<&str> = runs
        .iter()
        .filter(|r| {
            r.status == DeciderRunStatus::RolledBack
                || (r.status == DeciderRunStatus::Cancelled && r.started_at.is_none())
                || r.ordinal < context_boundary_ordinal
        })
        .map(|r| r.id.as_str())
        .collect();
    items
        .iter()
        .filter(|item| {
            item.base
                .run_id
                .as_ref()
                .is_none_or(|rid| !excluded_runs.contains(rid.as_str()))
        })
        .collect()
}

/// Computes the handoff byte cap clamped identically to `handoffBudget.ts`.
pub fn clamped_handoff_byte_cap(token_cap: Option<usize>) -> usize {
    let tokens = token_cap
        .unwrap_or(DEFAULT_HANDOFF_TOKEN_CAP)
        .clamp(MIN_HANDOFF_TOKEN_CAP, HANDOFF_BYTE_CAP);
    // ~4 bytes per token bounded by hard HANDOFF_BYTE_CAP.
    tokens.saturating_mul(4).min(HANDOFF_BYTE_CAP)
}

fn truncate_utf8_with_ellipsis(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_owned(), false);
    }
    if max_bytes <= 3 {
        return ("...".chars().take(max_bytes).collect(), true);
    }
    let mut end = max_bytes - 3;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = String::with_capacity(end + 3);
    out.push_str(&text[..end]);
    out.push_str("...");
    (out, true)
}

fn render_item_entry(item: &OrchestrationV2TurnItem) -> Option<String> {
    match item.kind.as_str() {
        "user_message" => {
            let text = item.fields.get("text").and_then(Value::as_str)?;
            Some(format!("[user] {}", text.trim()))
        }
        "assistant_message" => {
            let text = item.fields.get("text").and_then(Value::as_str)?;
            Some(format!("[assistant] {}", text.trim()))
        }
        "command_execution" => {
            let cmd = item
                .fields
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("(command)");
            let output = item
                .fields
                .get("output")
                .and_then(Value::as_str)
                .unwrap_or("");
            let (bounded_out, _) =
                truncate_utf8_with_ellipsis(output, HANDOFF_COMMAND_OUTPUT_LIMIT);
            Some(format!("[command] {cmd}\n{bounded_out}"))
        }
        "proposed_plan" => {
            let md = item
                .fields
                .get("markdown")
                .or_else(|| item.fields.get("planMarkdown"))
                .and_then(Value::as_str)
                .unwrap_or("");
            Some(format!("[plan] {}", md.trim()))
        }
        "compaction" => {
            let summary = item
                .fields
                .get("summary")
                .and_then(Value::as_str)
                .unwrap_or("Conversation compacted.");
            Some(format!("[compaction] {}", summary.trim()))
        }
        _ => None,
    }
}

/// Renders the newest suffix of visible items within `byte_cap`, preserving chronological order.
pub fn render_bounded_handoff_history(
    items: &[&OrchestrationV2TurnItem],
    byte_cap: usize,
) -> (String, usize, bool) {
    let entries: Vec<String> = items.iter().filter_map(|i| render_item_entry(i)).collect();
    if entries.is_empty() {
        return (String::new(), 0, false);
    }

    let mut chosen_rev: Vec<String> = Vec::new();
    let mut used = 0usize;
    let mut truncated = false;

    for entry in entries.iter().rev() {
        let sep = if chosen_rev.is_empty() { 0 } else { 2 };
        if used + sep + entry.len() <= byte_cap {
            used += sep + entry.len();
            chosen_rev.push(entry.clone());
        } else {
            if chosen_rev.is_empty() && byte_cap > 0 {
                let (clipped, _) = truncate_utf8_with_ellipsis(entry, byte_cap);
                chosen_rev.push(clipped);
            }
            truncated = true;
            break;
        }
    }

    if chosen_rev.len() < entries.len() {
        truncated = true;
    }

    chosen_rev.reverse();
    let included = chosen_rev.len();
    (chosen_rev.join("\n\n"), included, truncated)
}

#[derive(Clone, Debug)]
pub struct ContextHandoffService {
    byte_cap: usize,
}

impl Default for ContextHandoffService {
    fn default() -> Self {
        Self::new(None)
    }
}

impl ContextHandoffService {
    pub fn new(token_cap: Option<usize>) -> Self {
        Self {
            byte_cap: clamped_handoff_byte_cap(token_cap),
        }
    }

    pub fn byte_cap(&self) -> usize {
        self.byte_cap
    }

    #[allow(clippy::too_many_arguments)]
    pub fn prepare_handoff(
        &self,
        id: ContextHandoffId,
        thread_id: ThreadId,
        target_run_id: RunId,
        transfer_id: Option<ContextTransferId>,
        from_provider_thread_ids: Vec<ProviderThreadId>,
        to_provider_thread_id: ProviderThreadId,
        from_provider_instance_id: Option<ProviderInstanceId>,
        to_provider_instance_id: ProviderInstanceId,
        strategy: HandoffStrategy,
        runs: &[DeciderRunState],
        items: &[OrchestrationV2TurnItem],
        context_boundary_ordinal: u64,
        created_at: IsoDateTime,
    ) -> PreparedContextHandoff {
        let visible = visible_conversation_items(runs, items, context_boundary_ordinal);
        let owned_visible: Vec<OrchestrationV2TurnItem> =
            visible.iter().map(|i| (*i).clone()).collect();
        let covered = visible_delta_run_ordinals(runs, &owned_visible);
        let (rendered_history, included_items, truncated) =
            render_bounded_handoff_history(&visible, self.byte_cap);
        PreparedContextHandoff {
            id,
            thread_id,
            target_run_id,
            transfer_id,
            from_provider_thread_ids,
            to_provider_thread_id,
            from_provider_instance_id,
            to_provider_instance_id,
            strategy,
            covered_run_ordinals: covered,
            rendered_history,
            included_items,
            truncated,
            created_at,
        }
    }
}
