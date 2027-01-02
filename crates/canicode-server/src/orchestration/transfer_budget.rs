#![forbid(unsafe_code)]

//! P3 `transferBudgetV2` server-side byte & row bounds:
//! - Bounded thread snapshots (`OrchestrationV2ThreadBoundedSnapshot`) with `compactTurnItems`,
//!   `dedupeBodies`, `compactIds` (`idTable`), `deferWork`, and stale finished-run record pruning.
//! - Thread history paging (`THREAD_HISTORY_PAGE_POLICY`, `OLDER_THREAD_HISTORY_PAGE_POLICY`,
//!   `THREAD_HISTORY_JUMP_PAGE_POLICY`) with base64url cursor encoding/validation.
//! - `LiveStreamBudget` (`LIVE_STREAM_MAX_ITEMS = 1_000`, `LIVE_STREAM_MAX_SERIALIZED_BYTES = 8 MiB`).
//! - Fleet shell snapshot filtering (`omitIdleSubagents`, `omitOlderSettled`).
//! - Streaming thread snapshot chunk encoder (`THREAD_SNAPSHOT_CHUNK_BYTES = 256 KiB`).

use std::collections::{HashMap, HashSet};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use canicode_protocol::orchestration::{
    OrchestrationV2ProjectedTurnItem, OrchestrationV2ThreadBoundedSnapshot,
    OrchestrationV2ThreadHistoryPage, OrchestrationV2ThreadProjection, OrchestrationV2ThreadShell,
    OrchestrationV2TurnItem, ProjectedTurnItemVisibility, ThreadRelationshipToParent,
};
use canicode_protocol::primitives::{TrimmedNonEmptyString, parse_iso_datetime_utc_ms};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

/// Cold-open thread snapshot window policy (exact match to `THREAD_HISTORY_PAGE_POLICY`).
pub const COLD_OPEN_POLICY: ThreadHistoryPagePolicy = ThreadHistoryPagePolicy {
    max_user_turns: Some(10),
    max_items: 75,
    max_turn_items: 500,
    max_encoded_bytes: 1_048_576,
    trim_unmatched_turn: true,
};

/// Older history page policy (exact match to `OLDER_THREAD_HISTORY_PAGE_POLICY`).
pub const OLDER_PAGE_POLICY: ThreadHistoryPagePolicy = ThreadHistoryPagePolicy {
    max_user_turns: Some(40),
    max_items: 150,
    max_turn_items: 1_000,
    max_encoded_bytes: 2 * 1_048_576,
    trim_unmatched_turn: false,
};

/// Jump-to-entry history page policy (`THREAD_HISTORY_JUMP_PAGE_POLICY`).
pub const JUMP_PAGE_POLICY: ThreadHistoryPagePolicy = ThreadHistoryPagePolicy {
    max_user_turns: None,
    max_items: 4_000,
    max_turn_items: 4_000,
    max_encoded_bytes: 8 * 1_048_576,
    trim_unmatched_turn: false,
};

pub const THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT: usize = 150;
pub const THREAD_HISTORY_CURSOR_MAX_LENGTH: usize = 4_096;
pub const LIVE_STREAM_MAX_ITEMS: usize = 1_000;
pub const LIVE_STREAM_MAX_SERIALIZED_BYTES: usize = 8 * 1024 * 1024;
pub const THREAD_SNAPSHOT_CHUNK_BYTES: usize = 256 * 1024;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum TransferBudgetError {
    #[error("invalid thread history cursor: {0}")]
    InvalidCursor(String),
    #[error("The live event buffer is full. Resume from the last received sequence.")]
    LiveStreamBufferFull,
    #[error("serialization error: {0}")]
    Serialization(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ThreadHistoryPagePolicy {
    pub max_user_turns: Option<usize>,
    pub max_items: usize,
    pub max_turn_items: usize,
    pub max_encoded_bytes: usize,
    pub trim_unmatched_turn: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadHistoryCursor {
    pub v: u8,
    pub seq: u64,
    pub st: String,
    pub si: String,
    pub p: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub o: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inclusive: Option<bool>,
}

pub fn encode_history_cursor(cursor: &ThreadHistoryCursor) -> Result<String, TransferBudgetError> {
    let raw = serde_json::to_vec(cursor)
        .map_err(|e| TransferBudgetError::Serialization(e.to_string()))?;
    let encoded = URL_SAFE_NO_PAD.encode(raw);
    if encoded.len() > THREAD_HISTORY_CURSOR_MAX_LENGTH {
        return Err(TransferBudgetError::InvalidCursor(
            "encoded cursor exceeds max length".to_owned(),
        ));
    }
    Ok(encoded)
}

pub fn decode_history_cursor(encoded: &str) -> Result<ThreadHistoryCursor, TransferBudgetError> {
    if encoded.is_empty() || encoded.len() > THREAD_HISTORY_CURSOR_MAX_LENGTH {
        return Err(TransferBudgetError::InvalidCursor(
            "cursor length out of bounds".to_owned(),
        ));
    }
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| TransferBudgetError::InvalidCursor("invalid base64url".to_owned()))?;
    let cursor: ThreadHistoryCursor = serde_json::from_slice(&bytes)
        .map_err(|_| TransferBudgetError::InvalidCursor("malformed cursor JSON".to_owned()))?;
    if cursor.v != 1 || cursor.st.is_empty() || cursor.si.is_empty() {
        return Err(TransferBudgetError::InvalidCursor(
            "unsupported cursor version or empty ids".to_owned(),
        ));
    }
    Ok(cursor)
}

pub fn is_conversation_history_item(item: &OrchestrationV2TurnItem) -> bool {
    !matches!(
        item.kind.as_str(),
        "command_execution" | "reasoning" | "file_change" | "dynamic_tool"
    )
}

fn json_byte_len<T: Serialize>(value: &T) -> usize {
    serde_json::to_vec(value).map_or(0, |v| v.len())
}

/// Charges local items twice when `compact_turn_items` is false because `projection.turnItems`
/// repeats them; inherited rows appear only once.
pub fn projected_row_encoded_bytes(
    row: &OrchestrationV2ProjectedTurnItem,
    thread_id: &str,
    compact_turn_items: bool,
) -> usize {
    let row_bytes = json_byte_len(row);
    if !compact_turn_items
        && (row.visibility == ProjectedTurnItemVisibility::Local
            || row.source_thread_id.as_str() == thread_id)
    {
        row_bytes.saturating_add(json_byte_len(&row.item))
    } else {
        row_bytes
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct SelectedTimelinePage {
    pub items: Vec<OrchestrationV2ProjectedTurnItem>,
    pub next_cursor: Option<TrimmedNonEmptyString>,
    pub has_more_history: bool,
    pub has_earlier_user_message: bool,
    pub estimated_bytes: usize,
}

/// Selects the newest page of `rows` (or the page ending before `before_cursor`) strictly
/// adhering to `policy`'s row count, user-turn, and encoded JSON byte bounds.
pub fn select_timeline_page(
    rows: &[OrchestrationV2ProjectedTurnItem],
    snapshot_sequence: u64,
    thread_id: &str,
    policy: ThreadHistoryPagePolicy,
    before_cursor: Option<&ThreadHistoryCursor>,
    compact_turn_items: bool,
) -> Result<SelectedTimelinePage, TransferBudgetError> {
    let end_idx = match before_cursor {
        None => rows.len(),
        Some(cursor) => rows
            .iter()
            .position(|r| {
                r.source_thread_id.as_str() == cursor.st && r.source_item_id.as_str() == cursor.si
            })
            .map(|idx| if cursor.inclusive == Some(true) { idx + 1 } else { idx })
            .unwrap_or_else(|| (cursor.p as usize).min(rows.len())),
    };

    let slice = &rows[..end_idx];
    if slice.is_empty() {
        return Ok(SelectedTimelinePage {
            items: Vec::new(),
            next_cursor: None,
            has_more_history: false,
            has_earlier_user_message: false,
            estimated_bytes: 0,
        });
    }

    let mut chosen_rev: Vec<OrchestrationV2ProjectedTurnItem> = Vec::new();
    let mut total_bytes = 0usize;
    let mut user_turns = 0usize;
    let mut saw_user_turn = false;
    let mut start_idx = slice.len();

    for idx in (0..slice.len()).rev() {
        let row = &slice[idx];
        let row_bytes = projected_row_encoded_bytes(row, thread_id, compact_turn_items);
        let row_limit = if saw_user_turn {
            policy.max_turn_items
        } else {
            policy.max_turn_items.max(policy.max_items)
        };

        if !chosen_rev.is_empty() {
            if chosen_rev.len() >= row_limit {
                break;
            }
            if total_bytes.saturating_add(row_bytes) > policy.max_encoded_bytes {
                break;
            }
        }

        let is_user = row.item.kind == "user_message";
        if is_user
            && let Some(max_turns) = policy.max_user_turns
            && user_turns >= max_turns
        {
            break;
        }

        chosen_rev.push(row.clone());
        total_bytes = total_bytes.saturating_add(row_bytes);
        start_idx = idx;
        if is_user {
            user_turns += 1;
            saw_user_turn = true;
        }
    }

    chosen_rev.reverse();

    // If cold open scanned past `max_items` looking for a user turn and never reached one,
    // trim back to the newest `max_items` rows (`trimUnmatchedTurn`).
    if policy.trim_unmatched_turn && !saw_user_turn && chosen_rev.len() > policy.max_items {
        let drop_count = chosen_rev.len() - policy.max_items;
        chosen_rev.drain(..drop_count);
        start_idx += drop_count;
        total_bytes = chosen_rev
            .iter()
            .map(|r| projected_row_encoded_bytes(r, thread_id, compact_turn_items))
            .sum();
    }

    // Renumber positions sequentially within the selected page.
    for (pos, row) in chosen_rev.iter_mut().enumerate() {
        row.position = pos as u64;
    }

    let has_more_history = start_idx > 0;
    let has_earlier_user_message = slice[..start_idx]
        .iter()
        .any(|r| r.item.kind == "user_message");

    let next_cursor = if has_more_history {
        chosen_rev.first().map(|oldest| {
            let cur = ThreadHistoryCursor {
                v: 1,
                seq: snapshot_sequence,
                st: oldest.source_thread_id.as_str().to_owned(),
                si: oldest.source_item_id.as_str().to_owned(),
                p: start_idx as u64,
                o: Some(oldest.item.base.ordinal),
                inclusive: None,
            };
            encode_history_cursor(&cur).and_then(|s| {
                TrimmedNonEmptyString::new(s)
                    .map_err(|e| TransferBudgetError::InvalidCursor(e.to_owned()))
            })
        })
    } else {
        None
    }
    .transpose()?;

    Ok(SelectedTimelinePage {
        items: chosen_rev,
        next_cursor,
        has_more_history,
        has_earlier_user_message,
        estimated_bytes: total_bytes,
    })
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BoundedSnapshotOptions {
    pub compact_turn_items: bool,
    pub dedupe_bodies: bool,
    pub compact_ids: bool,
    pub defer_work: bool,
}

impl BoundedSnapshotOptions {
    /// All P3 client opt-ins enabled (matches `CLIENT_BOUNDED_OPT_INS`).
    pub const fn full() -> Self {
        Self {
            compact_turn_items: true,
            dedupe_bodies: true,
            compact_ids: true,
            defer_work: true,
        }
    }
}

fn active_run_ids(runs: &[Value]) -> HashSet<String> {
    runs.iter()
        .filter(|r| {
            matches!(
                r.get("status").and_then(Value::as_str),
                Some("queued" | "preparing" | "starting" | "running" | "waiting")
            )
        })
        .filter_map(|r| r.get("id").and_then(Value::as_str).map(ToOwned::to_owned))
        .collect()
}

/// Builds a server-side bounded `OrchestrationV2ThreadBoundedSnapshot` respecting all P3
/// transfer-budget controls (`compactTurnItems`, `dedupeBodies`, `compactIds`, `deferWork`,
/// and pruning stale finished-run side records).
pub fn build_bounded_thread_snapshot(
    mut projection: OrchestrationV2ThreadProjection,
    snapshot_sequence: u64,
    policy: ThreadHistoryPagePolicy,
    options: BoundedSnapshotOptions,
) -> Result<OrchestrationV2ThreadBoundedSnapshot, TransferBudgetError> {
    let thread_id = projection.thread.id.as_str().to_owned();
    let active_runs = active_run_ids(&projection.runs);

    // Defer finished turns' verbose work items (`command_execution`, `reasoning`, `file_change`,
    // `dynamic_tool`) when `defer_work` is requested, keeping active runs and conversation items.
    let candidate_rows: Vec<OrchestrationV2ProjectedTurnItem> = if options.defer_work {
        projection
            .visible_turn_items
            .iter()
            .filter(|row| {
                if is_conversation_history_item(&row.item) {
                    return true;
                }
                row.item
                    .base
                    .run_id
                    .as_ref()
                    .is_some_and(|rid| active_runs.contains(rid.as_str()))
            })
            .cloned()
            .collect()
    } else {
        projection.visible_turn_items.clone()
    };

    let page = select_timeline_page(
        &candidate_rows,
        snapshot_sequence,
        &thread_id,
        policy,
        None,
        options.compact_turn_items,
    )?;

    // Dedupe message bodies already carried in `visible_turn_items` when `dedupe_bodies` is set.
    if options.dedupe_bodies {
        let shown_message_ids: HashSet<String> = page
            .items
            .iter()
            .filter_map(|r| {
                r.item
                    .fields
                    .get("messageId")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            })
            .collect();
        for msg in &mut projection.messages {
            if let Some(obj) = msg.as_object_mut()
                && obj
                    .get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| shown_message_ids.contains(id))
            {
                obj.insert("text".to_owned(), Value::String(String::new()));
            }
        }
        // Strip heavy ready handoff history bodies for non-pending handoffs.
        for handoff in &mut projection.context_handoffs {
            if let Some(obj) = handoff.as_object_mut()
                && obj.get("status").and_then(Value::as_str) == Some("ready")
            {
                obj.remove("renderedHistory");
                obj.remove("history");
            }
        }
    }

    // Prune stale finished-run side records outside the visible page / active runs (matches
    // `STALE_TODO_BUDGET`: keeps active runs + the latest finished checkpoint).
    let referenced_runs: HashSet<String> = page
        .items
        .iter()
        .filter_map(|r| r.item.base.run_id.as_ref().map(|id| id.as_str().to_owned()))
        .chain(active_runs.iter().cloned())
        .collect();

    let keep_by_run = |val: &Value| -> bool {
        match val.get("runId").and_then(Value::as_str) {
            Some(rid) => referenced_runs.contains(rid),
            None => true,
        }
    };
    projection.nodes.retain(keep_by_run);
    projection.subagents.retain(keep_by_run);
    projection.plans.retain(keep_by_run);
    if projection.checkpoints.len() > 2 {
        let last_cp = projection.checkpoints.last().cloned();
        projection.checkpoints.retain(keep_by_run);
        if let Some(cp) = last_cp
            && !projection.checkpoints.iter().any(|c| c.get("id") == cp.get("id"))
        {
            projection.checkpoints.push(cp);
        }
    }

    let latest_local_turn_ordinal = projection.turn_items.iter().map(|i| i.base.ordinal).max();

    // Omit local turn items already present in `visible_turn_items` when `compact_turn_items` is set.
    if options.compact_turn_items {
        projection.turn_items.clear();
    } else {
        let visible_ids: HashSet<&str> = page
            .items
            .iter()
            .filter(|r| r.visibility == ProjectedTurnItemVisibility::Local)
            .map(|r| r.item.base.id.as_str())
            .collect();
        projection
            .turn_items
            .retain(|i| visible_ids.contains(i.base.id.as_str()));
    }

    projection.visible_turn_items = page.items;

    Ok(OrchestrationV2ThreadBoundedSnapshot {
        snapshot_sequence,
        projection,
        history_cursor: page.next_cursor,
        has_more_history: page.has_more_history,
        latest_local_turn_ordinal,
        turn_items_omit_local_visible: options.compact_turn_items.then_some(true),
        id_table: options.compact_ids.then_some(true),
    })
}

/// Builds a bounded older history page (`OrchestrationV2ThreadHistoryPage`).
pub fn build_thread_history_page(
    rows: &[OrchestrationV2ProjectedTurnItem],
    snapshot_sequence: u64,
    thread_id: &str,
    cursor: Option<&str>,
    policy: ThreadHistoryPagePolicy,
    compact_ids: bool,
    defer_work: bool,
) -> Result<OrchestrationV2ThreadHistoryPage, TransferBudgetError> {
    let decoded_cursor = cursor.map(decode_history_cursor).transpose()?;
    let filtered: Vec<OrchestrationV2ProjectedTurnItem> = if defer_work {
        rows.iter()
            .filter(|r| is_conversation_history_item(&r.item))
            .cloned()
            .collect()
    } else {
        rows.to_vec()
    };
    let selected = select_timeline_page(
        &filtered,
        snapshot_sequence,
        thread_id,
        policy,
        decoded_cursor.as_ref(),
        true,
    )?;
    Ok(OrchestrationV2ThreadHistoryPage {
        snapshot_sequence,
        items: selected.items,
        next_cursor: selected.next_cursor,
        has_more_history: selected.has_more_history,
        subagents: None,
        detached: None,
        has_earlier_user_message: selected.has_earlier_user_message.then_some(true),
        id_table: compact_ids.then_some(true),
    })
}

/// Encodes a bounded snapshot as UTF-8 chunks bounded to `THREAD_SNAPSHOT_CHUNK_BYTES` (256 KiB).
pub fn encode_snapshot_chunks(
    snapshot: &OrchestrationV2ThreadBoundedSnapshot,
) -> Result<Vec<Vec<u8>>, TransferBudgetError> {
    let json = serde_json::to_vec(snapshot)
        .map_err(|e| TransferBudgetError::Serialization(e.to_string()))?;
    if json.is_empty() {
        return Ok(Vec::new());
    }
    let mut chunks = Vec::with_capacity(json.len().div_ceil(THREAD_SNAPSHOT_CHUNK_BYTES));
    let mut offset = 0usize;
    while offset < json.len() {
        let mut end = (offset + THREAD_SNAPSHOT_CHUNK_BYTES).min(json.len());
        // Never split in the middle of a multi-byte UTF-8 sequence.
        while end > offset && end < json.len() && (json[end] & 0b1100_0000) == 0b1000_0000 {
            end -= 1;
        }
        if end == offset {
            end = (offset + THREAD_SNAPSHOT_CHUNK_BYTES).min(json.len());
        }
        chunks.push(json[offset..end].to_vec());
        offset = end;
    }
    Ok(chunks)
}

/// Fleet shell snapshot filtering (`omitIdleSubagents`, `omitOlderSettled`).
pub fn filter_shell_threads(
    threads: Vec<OrchestrationV2ThreadShell>,
    omit_idle_subagents: bool,
    omit_older_settled: bool,
    settled_cutoff_ms: Option<i64>,
) -> Vec<OrchestrationV2ThreadShell> {
    threads
        .into_iter()
        .filter(|shell| {
            if omit_idle_subagents
                && shell.lineage.relationship_to_parent == Some(ThreadRelationshipToParent::Subagent)
                && shell.active_run_id.is_none()
            {
                return false;
            }
            if omit_older_settled
                && let (Some(settled_at), Some(cutoff)) = (&shell.settled_at, settled_cutoff_ms)
                && let Some(ms) = parse_iso_datetime_utc_ms(settled_at.as_str())
                && (ms as i64) < cutoff
            {
                return false;
            }
            true
        })
        .collect()
}

/// Server-side live event stream budget (`LIVE_STREAM_MAX_ITEMS = 1_000`,
/// `LIVE_STREAM_MAX_SERIALIZED_BYTES = 8 MiB`). Fails closed on overflow so slow subscribers
/// reconnect and resume from their last persisted sequence.
#[derive(Debug)]
pub struct LiveStreamBudget {
    max_items: usize,
    max_serialized_bytes: usize,
    retained: HashMap<u64, usize>,
    retained_bytes: usize,
    next_token: u64,
    overflowed: bool,
}

impl Default for LiveStreamBudget {
    fn default() -> Self {
        Self::new(LIVE_STREAM_MAX_ITEMS, LIVE_STREAM_MAX_SERIALIZED_BYTES)
    }
}

impl LiveStreamBudget {
    pub fn new(max_items: usize, max_serialized_bytes: usize) -> Self {
        Self {
            max_items: max_items.max(1),
            max_serialized_bytes: max_serialized_bytes.max(1),
            retained: HashMap::new(),
            retained_bytes: 0,
            next_token: 1,
            overflowed: false,
        }
    }

    pub fn retain_bytes(&mut self, serialized_bytes: usize) -> Result<u64, TransferBudgetError> {
        if self.overflowed {
            return Err(TransferBudgetError::LiveStreamBufferFull);
        }
        let next_items = self.retained.len() + 1;
        let next_bytes = self.retained_bytes.saturating_add(serialized_bytes);
        if next_items > self.max_items || next_bytes > self.max_serialized_bytes {
            self.overflowed = true;
            return Err(TransferBudgetError::LiveStreamBufferFull);
        }
        let token = self.next_token;
        self.next_token += 1;
        self.retained.insert(token, serialized_bytes);
        self.retained_bytes = next_bytes;
        Ok(token)
    }

    pub fn retain<T: Serialize>(&mut self, value: &T) -> Result<u64, TransferBudgetError> {
        let size = json_byte_len(value);
        self.retain_bytes(size)
    }

    pub fn release(&mut self, token: u64) {
        if let Some(bytes) = self.retained.remove(&token) {
            self.retained_bytes = self.retained_bytes.saturating_sub(bytes);
        }
    }

    pub fn retained_items(&self) -> usize {
        self.retained.len()
    }

    pub fn retained_bytes(&self) -> usize {
        self.retained_bytes
    }

    pub fn is_overflowed(&self) -> bool {
        self.overflowed
    }
}
