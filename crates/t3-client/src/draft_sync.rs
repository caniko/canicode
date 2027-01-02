use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

use canicode_protocol::composer_draft::{
    ComposerDraftsStreamEvent, SyncedComposerDraftAttachment, SyncedComposerDraftAttachmentType,
    SyncedComposerDraftDeleteReason, SyncedComposerDraftKey, SyncedComposerDraftKind,
    SyncedComposerDraftPayload, SyncedComposerDraftRecord,
};
use canicode_protocol::environment::ScopedThreadRef;
use canicode_protocol::primitives::{
    EnvironmentId, ExtraFields, OptionalNullable, ThreadId, TrimmedNonEmptyString, cmp_js_utf16,
};
use serde::{Deserialize, Serialize};

use crate::cache_store::{CacheError, CacheScope, CacheStore, CacheWriteOp};

pub use canicode_protocol::composer_draft::{
    COMPOSER_DRAFT_SYNC_BATCH_LIMIT, COMPOSER_DRAFT_TOMBSTONE_TTL_MS,
    MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES, MAX_SYNCED_COMPOSER_DRAFTS, canonical_json_value,
};

const PERSISTED_ENGINE_STATE_KEY: &str = "draft_sync_engine_state_v1";

/// Compares two strings using JavaScript UTF-16 code-unit order (`a < b` in ECMAScript),
/// NOT Rust UTF-8 scalar/byte lexical order.
///
/// For example, `U+E000` (`[0xE000]`) sorts **after** `U+10000` (`[0xD800, 0xDC00]`) in UTF-16,
/// whereas UTF-8 orders `U+E000` before `U+10000`.
pub fn cmp_utf16(left: &str, right: &str) -> Ordering {
    cmp_js_utf16(left, right)
}

/// Canonical JSON string for a draft record with UTF-16-sorted object keys and ECMAScript number formatting.
pub fn canonical_record_json(record: &SyncedComposerDraftRecord) -> String {
    let value = serde_json::to_value(record).unwrap_or(serde_json::Value::Null);
    canonical_json_value(&value)
}

/// Total deterministic order over draft revisions matching `composerDraft.ts`:
/// 1. Effective timestamp (`max(updatedAtMs, deletedAtMs ?? 0)`) — higher wins
/// 2. Deleted/tombstone wins over active on equal timestamp
/// 3. `originClientId` via JavaScript UTF-16 code-unit order
/// 4. Canonical JSON via JavaScript UTF-16 code-unit order
pub fn compare_draft_records(
    left: &SyncedComposerDraftRecord,
    right: &SyncedComposerDraftRecord,
) -> Ordering {
    canicode_protocol::composer_draft::compare_composer_draft_records(left, right)
}

#[derive(Clone, Debug, PartialEq)]
pub struct MergeDraftResult {
    pub winner: SyncedComposerDraftRecord,
    pub changed: bool,
}

/// Deterministic LWW + tombstone merge matching `mergeComposerDraftRecord`.
pub fn merge_draft_record(
    existing: Option<&SyncedComposerDraftRecord>,
    incoming: SyncedComposerDraftRecord,
) -> MergeDraftResult {
    let Some(existing) = existing else {
        return MergeDraftResult {
            winner: incoming,
            changed: true,
        };
    };
    if compare_draft_records(&incoming, existing) == Ordering::Greater {
        let changed = existing != &incoming;
        MergeDraftResult {
            winner: incoming,
            changed,
        }
    } else {
        MergeDraftResult {
            winner: existing.clone(),
            changed: false,
        }
    }
}

/// Returns the encoded UTF-8 JSON byte length of a draft payload using JavaScript number
/// formatting to match the server's `TextEncoder().encode(JSON.stringify(payload)).byteLength`.
pub fn payload_utf8_bytes(payload: &SyncedComposerDraftPayload) -> usize {
    serde_json::to_value(payload).map_or(usize::MAX, |value| canonical_json_value(&value).len())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PayloadLimitStatus {
    WithinLimit { bytes: usize },
    ExceedsLimit { bytes: usize, max_bytes: usize },
}

impl PayloadLimitStatus {
    pub fn is_within_limit(self) -> bool {
        matches!(self, Self::WithinLimit { .. })
    }
}

pub fn check_payload_limit(record: &SyncedComposerDraftRecord) -> PayloadLimitStatus {
    let Some(payload) = &record.payload else {
        return PayloadLimitStatus::WithinLimit { bytes: 0 };
    };
    let bytes = payload_utf8_bytes(payload);
    if bytes <= MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES {
        PayloadLimitStatus::WithinLimit { bytes }
    } else {
        PayloadLimitStatus::ExceedsLimit {
            bytes,
            max_bytes: MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES,
        }
    }
}

/// Returns `true` if `record` is a tombstone or its UTF-8 JSON payload fits within 256 KiB.
pub fn is_within_payload_limit(record: &SyncedComposerDraftRecord) -> bool {
    check_payload_limit(record).is_within_limit()
}

/// Splits outbound draft records into wire batches of at most [`COMPOSER_DRAFT_SYNC_BATCH_LIMIT`] (100).
pub fn chunk_sync_batches(
    records: &[SyncedComposerDraftRecord],
) -> Vec<Vec<SyncedComposerDraftRecord>> {
    if records.is_empty() {
        return Vec::new();
    }
    records
        .chunks(COMPOSER_DRAFT_SYNC_BATCH_LIMIT)
        .map(|chunk| chunk.to_vec())
        .collect()
}

/// Returns `true` when a tombstone is strictly older than the 30-day retention window.
/// Tombstones at the exact boundary (`deleted_at_ms == now_ms - TTL`) are retained.
pub fn is_tombstone_expired(deleted_at_ms: u64, now_ms: u64) -> bool {
    let cutoff = now_ms.saturating_sub(COMPOSER_DRAFT_TOMBSTONE_TTL_MS);
    deleted_at_ms < cutoff
}

fn strictly_dominates(
    candidate: &SyncedComposerDraftRecord,
    known: Option<&SyncedComposerDraftRecord>,
) -> bool {
    match known {
        None => true,
        Some(known) => compare_draft_records(candidate, known) == Ordering::Greater,
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct EnvironmentComposerDraftsState {
    pub initialized: bool,
    pub revision: u64,
    pub records: BTreeMap<SyncedComposerDraftKey, SyncedComposerDraftRecord>,
}

/// Pure reducer applying `snapshot` / `delta` stream events for a single environment.
pub fn apply_stream_event(
    state: &EnvironmentComposerDraftsState,
    event: ComposerDraftsStreamEvent,
) -> EnvironmentComposerDraftsState {
    match event {
        ComposerDraftsStreamEvent::Snapshot { records } => {
            let mut next = BTreeMap::new();
            for record in records {
                next.insert(record.draft_key.clone(), record);
            }
            EnvironmentComposerDraftsState {
                initialized: true,
                revision: state.revision + 1,
                records: next,
            }
        }
        ComposerDraftsStreamEvent::Delta { records } => {
            let mut next_records: Option<
                BTreeMap<SyncedComposerDraftKey, SyncedComposerDraftRecord>,
            > = None;
            for incoming in records {
                let existing = next_records
                    .as_ref()
                    .unwrap_or(&state.records)
                    .get(&incoming.draft_key);
                let merged = merge_draft_record(existing, incoming);
                if !merged.changed {
                    continue;
                }
                let map = next_records.get_or_insert_with(|| state.records.clone());
                map.insert(merged.winner.draft_key.clone(), merged.winner);
            }
            match next_records {
                None => state.clone(),
                Some(records) => EnvironmentComposerDraftsState {
                    initialized: true,
                    revision: state.revision + 1,
                    records,
                },
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct LocalDraftEdit {
    pub draft_key: SyncedComposerDraftKey,
    pub kind: SyncedComposerDraftKind,
    pub environment_id: EnvironmentId,
    pub thread_id: ThreadId,
    pub payload: SyncedComposerDraftPayload,
    pub now_ms: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct LocalDraftTombstone {
    pub draft_key: SyncedComposerDraftKey,
    pub kind: SyncedComposerDraftKind,
    pub environment_id: EnvironmentId,
    pub thread_id: ThreadId,
    pub reason: SyncedComposerDraftDeleteReason,
    pub promoted_to: Option<ScopedThreadRef>,
    pub now_ms: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct LocalEditOutcome {
    pub record: SyncedComposerDraftRecord,
    pub payload_status: PayloadLimitStatus,
    pub evicted_active_keys: Vec<SyncedComposerDraftKey>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct LocalTombstoneOutcome {
    pub record: SyncedComposerDraftRecord,
    pub outbound_by_env: BTreeMap<EnvironmentId, Vec<SyncedComposerDraftRecord>>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct SeedLocalResult {
    pub superseded: Vec<SyncedComposerDraftRecord>,
    pub has_pending_outbound: bool,
    pub pruned_tombstones: usize,
    pub evicted_active_keys: Vec<SyncedComposerDraftKey>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct DraftConvergenceStep {
    pub remote_updates: Vec<SyncedComposerDraftRecord>,
    pub outbound_by_env: BTreeMap<EnvironmentId, Vec<SyncedComposerDraftRecord>>,
    pub pruned_tombstones: usize,
    pub evicted_active_keys: Vec<SyncedComposerDraftKey>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PruneSummary {
    pub pruned_tombstones: usize,
    pub evicted_active_keys: Vec<SyncedComposerDraftKey>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PendingUploadStatus {
    Uploading,
    Interrupted,
    Uploaded { attachment_id: TrimmedNonEmptyString },
    Failed { reason: String },
}

/// Tracks a local attachment upload so remote edits or offline disconnects never lose in-flight
/// or interrupted uploads.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingAttachmentUpload {
    pub local_id: TrimmedNonEmptyString,
    pub kind: SyncedComposerDraftAttachmentType,
    pub name: TrimmedNonEmptyString,
    pub mime_type: TrimmedNonEmptyString,
    pub size_bytes: u64,
    pub environment_id: EnvironmentId,
    pub status: PendingUploadStatus,
}

#[derive(Clone, Debug, PartialEq)]
pub struct AttachmentReconciliationResult {
    pub synced_attachments: Vec<SyncedComposerDraftAttachment>,
    pub retained_pending_uploads: Vec<PendingAttachmentUpload>,
    pub invalidated_local_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeferredLaunchState {
    pub draft_key: SyncedComposerDraftKey,
    pub environment_id: EnvironmentId,
    pub thread_id: ThreadId,
    pub promoted_to: ScopedThreadRef,
    pub max_updated_at_ms: u64,
    pub origin_client_id: Option<String>,
    pub superseded: bool,
}

impl DeferredLaunchState {
    fn is_own_executed_tombstone(&self, record: &SyncedComposerDraftRecord) -> bool {
        record.deleted_at_ms.is_some()
            && record.deleted_reason == Some(SyncedComposerDraftDeleteReason::Executed)
            && matches!(
                &record.promoted_to,
                OptionalNullable::Value(target) if target == &self.promoted_to
            )
    }

    fn is_superseded_by(&self, record: &SyncedComposerDraftRecord) -> bool {
        if record.environment_id != self.environment_id || self.is_own_executed_tombstone(record) {
            return false;
        }
        if record.updated_at_ms > self.max_updated_at_ms {
            return true;
        }
        record.updated_at_ms == self.max_updated_at_ms
            && self.max_updated_at_ms > 0
            && self
                .origin_client_id
                .as_deref()
                .is_some_and(|origin| record.origin_client_id.as_str() != origin)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedEnvDraftState {
    records: Vec<SyncedComposerDraftRecord>,
    #[serde(default)]
    known_records: Vec<SyncedComposerDraftRecord>,
    dirty_keys: Vec<SyncedComposerDraftKey>,
    promoted_redirects: BTreeMap<String, ScopedThreadRef>,
    pending_uploads: BTreeMap<String, Vec<PendingAttachmentUpload>>,
}

/// Pure, deterministic per-environment convergence engine for shared composer drafts.
///
/// Enforces:
/// - Strict per-environment isolation (never relays drafts across environments)
/// - Total LWW + tombstone ordering using JavaScript UTF-16 code-unit tie-breaking
/// - 500 active drafts per environment, 100 records per outbound batch, 256 KiB UTF-8 payload cap,
///   and 30-day tombstone retention
/// - Preservation of pending deletes, promotions, interrupted uploads, and offline work.
#[derive(Clone, Debug)]
pub struct ComposerDraftSyncEngine {
    origin_client_id: TrimmedNonEmptyString,
    records_by_env: BTreeMap<EnvironmentId, BTreeMap<SyncedComposerDraftKey, SyncedComposerDraftRecord>>,
    known_by_env: BTreeMap<EnvironmentId, BTreeMap<SyncedComposerDraftKey, SyncedComposerDraftRecord>>,
    /// Environments that have received authoritative server state during this live session.
    live_server_known_envs: BTreeSet<EnvironmentId>,
    dirty_keys_by_env: BTreeMap<EnvironmentId, BTreeSet<SyncedComposerDraftKey>>,
    active_owner_by_draft_key: BTreeMap<SyncedComposerDraftKey, EnvironmentId>,
    promoted_redirects: BTreeMap<SyncedComposerDraftKey, ScopedThreadRef>,
    deferred_launches: BTreeMap<SyncedComposerDraftKey, DeferredLaunchState>,
    pending_uploads: BTreeMap<(EnvironmentId, SyncedComposerDraftKey), Vec<PendingAttachmentUpload>>,
}

impl ComposerDraftSyncEngine {
    pub fn new(origin_client_id: impl Into<String>) -> Result<Self, &'static str> {
        let origin_client_id = TrimmedNonEmptyString::new(origin_client_id)?;
        Ok(Self {
            origin_client_id,
            records_by_env: BTreeMap::new(),
            known_by_env: BTreeMap::new(),
            live_server_known_envs: BTreeSet::new(),
            dirty_keys_by_env: BTreeMap::new(),
            active_owner_by_draft_key: BTreeMap::new(),
            promoted_redirects: BTreeMap::new(),
            deferred_launches: BTreeMap::new(),
            pending_uploads: BTreeMap::new(),
        })
    }

    pub fn origin_client_id(&self) -> &str {
        self.origin_client_id.as_str()
    }

    pub fn get_record(
        &self,
        environment_id: &EnvironmentId,
        draft_key: &SyncedComposerDraftKey,
    ) -> Option<&SyncedComposerDraftRecord> {
        self.records_by_env
            .get(environment_id)
            .and_then(|env| env.get(draft_key))
    }

    pub fn get_all_records(&self) -> Vec<SyncedComposerDraftRecord> {
        let mut records: Vec<SyncedComposerDraftRecord> = self
            .records_by_env
            .values()
            .flat_map(|env| env.values().cloned())
            .collect();
        records.sort_by(|left, right| {
            cmp_utf16(left.environment_id.as_str(), right.environment_id.as_str())
                .then_with(|| cmp_utf16(left.draft_key.as_str(), right.draft_key.as_str()))
        });
        records
    }

    pub fn active_count(&self, environment_id: &EnvironmentId) -> usize {
        self.records_by_env
            .get(environment_id)
            .map_or(0, |env| env.values().filter(|r| r.deleted_at_ms.is_none()).count())
    }

    pub fn promoted_redirect(&self, draft_key: &SyncedComposerDraftKey) -> Option<&ScopedThreadRef> {
        if self.active_owner_by_draft_key.contains_key(draft_key) {
            return None;
        }
        self.promoted_redirects.get(draft_key)
    }
    pub fn promoted_redirects(&self) -> &BTreeMap<SyncedComposerDraftKey, ScopedThreadRef> {
        &self.promoted_redirects
    }

    /// Returns all unacknowledged tombstones sorted deterministically in UTF-16 order.
    pub fn pending_tombstones(&self) -> Vec<SyncedComposerDraftRecord> {
        let mut pending = Vec::new();
        for (env_id, env_records) in &self.records_by_env {
            let dirty = self.dirty_keys_by_env.get(env_id);
            let known = self.known_by_env.get(env_id);
            for record in env_records.values() {
                if record.deleted_at_ms.is_none() {
                    continue;
                }
                let is_dirty = dirty.is_some_and(|set| set.contains(&record.draft_key));
                let unacked = is_dirty
                    || strictly_dominates(record, known.and_then(|m| m.get(&record.draft_key)));
                if unacked {
                    pending.push(record.clone());
                }
            }
        }
        pending.sort_by(|left, right| {
            cmp_utf16(left.environment_id.as_str(), right.environment_id.as_str())
                .then_with(|| cmp_utf16(left.draft_key.as_str(), right.draft_key.as_str()))
        });
        pending
    }

    /// Seeds locally persisted drafts and pending tombstones on startup or cache hydration.
    pub fn seed_local(
        &mut self,
        records: impl IntoIterator<Item = SyncedComposerDraftRecord>,
        now_ms: u64,
    ) -> SeedLocalResult {
        let mut superseded = Vec::new();
        let mut has_pending_outbound = false;
        let mut touched_envs = BTreeSet::new();
        let mut pruned_tombstones = 0;

        for record in records {
            if !record.is_scoped_to_environment(&record.environment_id) {
                continue;
            }
            if let Some(deleted_at_ms) = record.deleted_at_ms
                && is_tombstone_expired(deleted_at_ms, now_ms)
            {
                pruned_tombstones += 1;
                continue;
            }
            let env_id = record.environment_id.clone();
            touched_envs.insert(env_id.clone());

            let existing = self
                .records_by_env
                .get(&env_id)
                .and_then(|m| m.get(&record.draft_key))
                .cloned();
            let merged = merge_draft_record(existing.as_ref(), record.clone());
            if merged.changed {
                let winner = merged.winner;
                self.update_deferred_launch(&winner);
                self.records_by_env
                    .entry(env_id.clone())
                    .or_default()
                    .insert(winner.draft_key.clone(), winner.clone());

                if winner.deleted_at_ms.is_none() {
                    self.promoted_redirects.remove(&winner.draft_key);
                    self.active_owner_by_draft_key
                        .entry(winner.draft_key.clone())
                        .or_insert_with(|| env_id.clone());
                } else {
                    self.pending_uploads
                        .remove(&(env_id.clone(), winner.draft_key.clone()));
                    self.record_promotion_if_present(&winner);
                    if self.active_owner_by_draft_key.get(&winner.draft_key) == Some(&env_id) {
                        self.active_owner_by_draft_key.remove(&winner.draft_key);
                    }
                }
                let dirty = self.dirty_keys_by_env.entry(env_id).or_default();
                if is_within_payload_limit(&winner) {
                    dirty.insert(winner.draft_key.clone());
                    has_pending_outbound = true;
                } else {
                    dirty.remove(&winner.draft_key);
                }

                if existing.as_ref().is_some_and(|e| e.deleted_at_ms.is_none())
                    && winner.deleted_at_ms.is_some()
                {
                    superseded.push(winner);
                }
            } else if let Some(existing) = existing
                && existing != record
            {
                superseded.push(existing);
            }
        }

        let mut evicted_active_keys = Vec::new();
        for env_id in touched_envs {
            evicted_active_keys.extend(self.enforce_active_limit(&env_id));
        }

        SeedLocalResult {
            superseded,
            has_pending_outbound,
            pruned_tombstones,
            evicted_active_keys,
        }
    }

    /// Records a local draft edit (including offline edits) with monotonic revision timestamps.
    pub fn record_local_edit(&mut self, input: LocalDraftEdit) -> LocalEditOutcome {
        let prev_ts = self
            .records_by_env
            .get(&input.environment_id)
            .and_then(|env| env.get(&input.draft_key))
            .map_or(0, SyncedComposerDraftRecord::effective_timestamp_ms);
        let updated_at_ms = input.now_ms.max(prev_ts.saturating_add(1));
        let record = SyncedComposerDraftRecord {
            draft_key: input.draft_key.clone(),
            kind: input.kind,
            environment_id: input.environment_id.clone(),
            thread_id: input.thread_id,
            updated_at_ms,
            origin_client_id: self.origin_client_id.clone(),
            deleted_at_ms: None,
            deleted_reason: None,
            promoted_to: OptionalNullable::Absent,
            payload: Some(input.payload),
            extra: ExtraFields::default(),
        };
        let payload_status = check_payload_limit(&record);

        self.update_deferred_launch(&record);
        self.records_by_env
            .entry(input.environment_id.clone())
            .or_default()
            .insert(record.draft_key.clone(), record.clone());
        self.promoted_redirects.remove(&record.draft_key);
        self.active_owner_by_draft_key
            .insert(record.draft_key.clone(), input.environment_id.clone());
        let dirty = self
            .dirty_keys_by_env
            .entry(input.environment_id.clone())
            .or_default();
        if payload_status.is_within_limit() {
            dirty.insert(record.draft_key.clone());
        } else {
            // Isolate oversized drafts so valid drafts continue syncing.
            dirty.remove(&record.draft_key);
        }

        let evicted_active_keys = self.enforce_active_limit(&input.environment_id);
        LocalEditOutcome {
            record,
            payload_status,
            evicted_active_keys,
        }
    }

    /// Records a local deletion or execution tombstone (with optional promotion redirect).
    pub fn record_local_tombstone(
        &mut self,
        input: LocalDraftTombstone,
        operable_envs: &BTreeSet<EnvironmentId>,
    ) -> LocalTombstoneOutcome {
        let prev_ts = self
            .records_by_env
            .get(&input.environment_id)
            .and_then(|env| env.get(&input.draft_key))
            .map_or(0, SyncedComposerDraftRecord::effective_timestamp_ms);
        let deleted_at_ms = input.now_ms.max(prev_ts.saturating_add(1));
        let promoted_to = match input.promoted_to {
            Some(target) => OptionalNullable::Value(target),
            None => OptionalNullable::Absent,
        };
        let record = SyncedComposerDraftRecord {
            draft_key: input.draft_key.clone(),
            kind: input.kind,
            environment_id: input.environment_id.clone(),
            thread_id: input.thread_id,
            updated_at_ms: deleted_at_ms,
            origin_client_id: self.origin_client_id.clone(),
            deleted_at_ms: Some(deleted_at_ms),
            deleted_reason: Some(input.reason),
            promoted_to,
            payload: None,
            extra: ExtraFields::default(),
        };

        self.update_deferred_launch(&record);
        self.pending_uploads
            .remove(&(input.environment_id.clone(), input.draft_key.clone()));
        self.records_by_env
            .entry(input.environment_id.clone())
            .or_default()
            .insert(record.draft_key.clone(), record.clone());
        self.record_promotion_if_present(&record);
        if self.active_owner_by_draft_key.get(&record.draft_key) == Some(&input.environment_id) {
            self.active_owner_by_draft_key.remove(&record.draft_key);
        }

        let mut outbound_by_env = BTreeMap::new();
        let owner_operable = operable_envs.contains(&input.environment_id);
        if owner_operable {
            if let Some(dirty) = self.dirty_keys_by_env.get_mut(&input.environment_id) {
                dirty.remove(&record.draft_key);
            }
            let known = self
                .known_by_env
                .get(&input.environment_id)
                .and_then(|m| m.get(&record.draft_key));
            if strictly_dominates(&record, known) {
                outbound_by_env.insert(input.environment_id, vec![record.clone()]);
            }
        } else {
            // Preserve undelivered offline delete in dirty set until environment reconnects.
            self.dirty_keys_by_env
                .entry(input.environment_id)
                .or_default()
                .insert(record.draft_key.clone());
        }

        LocalTombstoneOutcome {
            record,
            outbound_by_env,
        }
    }

    /// Reconciles an incoming snapshot/state from a connected environment with local state.
    pub fn apply_environment_state(
        &mut self,
        env_id: &EnvironmentId,
        incoming_records: &BTreeMap<SyncedComposerDraftKey, SyncedComposerDraftRecord>,
        operable_envs: &BTreeSet<EnvironmentId>,
        now_ms: u64,
    ) -> DraftConvergenceStep {
        let mut scoped_incoming = BTreeMap::new();
        for (key, incoming) in incoming_records {
            if key != &incoming.draft_key || !incoming.is_scoped_to_environment(env_id) {
                continue;
            }
            if let Some(deleted_at_ms) = incoming.deleted_at_ms
                && is_tombstone_expired(deleted_at_ms, now_ms)
            {
                continue;
            }
            scoped_incoming.insert(key.clone(), incoming.clone());
        }
        self.live_server_known_envs.insert(env_id.clone());
        self.known_by_env
            .insert(env_id.clone(), scoped_incoming.clone());
        let mut remote_updates = Vec::new();
        let mut incoming_sorted: Vec<&SyncedComposerDraftRecord> =
            scoped_incoming.values().collect();
        incoming_sorted.sort_by(|a, b| cmp_utf16(a.draft_key.as_str(), b.draft_key.as_str()));

        for incoming in incoming_sorted {
            let existing = self
                .records_by_env
                .get(env_id)
                .and_then(|m| m.get(&incoming.draft_key))
                .cloned();
            let merged = merge_draft_record(existing.as_ref(), incoming.clone());
            if !merged.changed {
                continue;
            }
            let winner = merged.winner;
            self.update_deferred_launch(&winner);
            self.records_by_env
                .entry(env_id.clone())
                .or_default()
                .insert(winner.draft_key.clone(), winner.clone());
            if winner.deleted_at_ms.is_some() {
                self.pending_uploads
                    .remove(&(env_id.clone(), winner.draft_key.clone()));
            }

            if winner.origin_client_id != self.origin_client_id {
                if let Some(dirty) = self.dirty_keys_by_env.get_mut(env_id) {
                    dirty.remove(&winner.draft_key);
                }
                self.collect_remote_update(env_id, existing.as_ref(), &winner, &mut remote_updates);
            } else if winner.deleted_at_ms.is_some() {
                self.record_promotion_if_present(&winner);
                if self.active_owner_by_draft_key.get(&winner.draft_key) == Some(env_id) {
                    self.active_owner_by_draft_key.remove(&winner.draft_key);
                }
            } else {
                self.promoted_redirects.remove(&winner.draft_key);
                self.active_owner_by_draft_key
                    .entry(winner.draft_key.clone())
                    .or_insert_with(|| env_id.clone());
            }
        }

        let pruned_tombstones = self.prune_expired_tombstones_for_env(env_id, now_ms);
        let evicted_active_keys = self.enforce_active_limit(env_id);
        self.prune_acknowledged_dirty_keys(env_id);

        let mut outbound_by_env = BTreeMap::new();
        if operable_envs.contains(env_id)
            && let Some(env_records) = self.records_by_env.get(env_id)
        {
            let mut records: Vec<SyncedComposerDraftRecord> = env_records
                .values()
                .filter(|record| {
                    is_within_payload_limit(record)
                        && strictly_dominates(record, scoped_incoming.get(&record.draft_key))
                })
                .cloned()
                .collect();
            records.sort_by(|a, b| cmp_utf16(a.draft_key.as_str(), b.draft_key.as_str()));
            if !records.is_empty() {
                outbound_by_env.insert(env_id.clone(), records);
            }
        }

        DraftConvergenceStep {
            remote_updates,
            outbound_by_env,
            pruned_tombstones,
            evicted_active_keys,
        }
    }

    /// Takes dirty outbound records for operable environments, draining their dirty sets.
    pub fn take_pending_outbound(
        &mut self,
        operable_envs: &BTreeSet<EnvironmentId>,
    ) -> BTreeMap<EnvironmentId, Vec<SyncedComposerDraftRecord>> {
        let mut outbound_by_env = BTreeMap::new();
        for env_id in operable_envs {
            let Some(dirty) = self.dirty_keys_by_env.get_mut(env_id) else {
                continue;
            };
            if dirty.is_empty() {
                continue;
            }
            let keys: Vec<SyncedComposerDraftKey> = std::mem::take(dirty).into_iter().collect();
            let env_records = self.records_by_env.get(env_id);
            let env_known = self.known_by_env.get(env_id);
            let mut records = Vec::new();
            for key in keys {
                let Some(record) = env_records.and_then(|m| m.get(&key)) else {
                    continue;
                };
                if !is_within_payload_limit(record) {
                    continue;
                }
                if strictly_dominates(record, env_known.and_then(|m| m.get(&key))) {
                    records.push(record.clone());
                }
            }
            records.sort_by(|a, b| cmp_utf16(a.draft_key.as_str(), b.draft_key.as_str()));
            if !records.is_empty() {
                outbound_by_env.insert(env_id.clone(), records);
            }
        }
        outbound_by_env
    }

    /// Takes dirty outbound records already split into `<= 100`-record RPC batches per environment.
    pub fn take_pending_outbound_batches(
        &mut self,
        operable_envs: &BTreeSet<EnvironmentId>,
    ) -> BTreeMap<EnvironmentId, Vec<Vec<SyncedComposerDraftRecord>>> {
        self.take_pending_outbound(operable_envs)
            .into_iter()
            .map(|(env_id, records)| (env_id, chunk_sync_batches(&records)))
            .collect()
    }

    /// Collects all records for `env_id` that strictly dominate the last known server state.
    pub fn collect_outbound_for_environment(
        &self,
        env_id: &EnvironmentId,
    ) -> Vec<SyncedComposerDraftRecord> {
        let Some(env_records) = self.records_by_env.get(env_id) else {
            return Vec::new();
        };
        let env_known = self.known_by_env.get(env_id);
        let mut records: Vec<SyncedComposerDraftRecord> = env_records
            .iter()
            .filter(|(key, record)| {
                is_within_payload_limit(record)
                    && strictly_dominates(record, env_known.and_then(|m| m.get(*key)))
            })
            .map(|(_, record)| record.clone())
            .collect();
        records.sort_by(|a, b| cmp_utf16(a.draft_key.as_str(), b.draft_key.as_str()));
        records
    }

    pub fn collect_outbound_batches_for_environment(
        &self,
        env_id: &EnvironmentId,
    ) -> Vec<Vec<SyncedComposerDraftRecord>> {
        chunk_sync_batches(&self.collect_outbound_for_environment(env_id))
    }

    /// Re-queues failed or interrupted outbound records so offline/transient errors retry cleanly.
    pub fn requeue_outbound(
        &mut self,
        env_id: &EnvironmentId,
        records: &[SyncedComposerDraftRecord],
    ) -> bool {
        let Some(env_records) = self.records_by_env.get(env_id) else {
            return false;
        };
        let env_known = self.known_by_env.get(env_id);
        let mut requeued_keys = Vec::new();
        for record in records {
            if &record.environment_id != env_id {
                continue;
            }
            let Some(current) = env_records.get(&record.draft_key) else {
                continue;
            };
            if !is_within_payload_limit(current) {
                continue;
            }
            if strictly_dominates(current, env_known.and_then(|m| m.get(&record.draft_key))) {
                requeued_keys.push(record.draft_key.clone());
            }
        }
        if requeued_keys.is_empty() {
            return false;
        }
        let dirty = self.dirty_keys_by_env.entry(env_id.clone()).or_default();
        for key in requeued_keys {
            dirty.insert(key);
        }
        true
    }

    /// Acknowledges a completed `composerDrafts.sync` batch and merges any server-returned winners.
    pub fn acknowledge_sync_result(
        &mut self,
        env_id: &EnvironmentId,
        sent_records: &[SyncedComposerDraftRecord],
        returned_records: &[SyncedComposerDraftRecord],
        now_ms: u64,
    ) -> DraftConvergenceStep {
        self.live_server_known_envs.insert(env_id.clone());
        {
            let env_known = self.known_by_env.entry(env_id.clone()).or_default();
            for sent in sent_records {
                if !sent.is_scoped_to_environment(env_id) {
                    continue;
                }
                let merged = merge_draft_record(env_known.get(&sent.draft_key), sent.clone());
                env_known.insert(merged.winner.draft_key.clone(), merged.winner);
            }
        }

        let mut remote_updates = Vec::new();
        for returned in returned_records {
            if !returned.is_scoped_to_environment(env_id) {
                continue;
            }
            {
                let env_known = self.known_by_env.entry(env_id.clone()).or_default();
                let merged_known =
                    merge_draft_record(env_known.get(&returned.draft_key), returned.clone());
                env_known.insert(merged_known.winner.draft_key.clone(), merged_known.winner);
            }

            let existing = self
                .records_by_env
                .get(env_id)
                .and_then(|m| m.get(&returned.draft_key))
                .cloned();
            let merged = merge_draft_record(existing.as_ref(), returned.clone());
            if !merged.changed {
                continue;
            }
            let winner = merged.winner;
            self.update_deferred_launch(&winner);
            self.records_by_env
                .entry(env_id.clone())
                .or_default()
                .insert(winner.draft_key.clone(), winner.clone());
            if winner.deleted_at_ms.is_some() {
                self.pending_uploads
                    .remove(&(env_id.clone(), winner.draft_key.clone()));
            }
            if winner.origin_client_id != self.origin_client_id {
                if let Some(dirty) = self.dirty_keys_by_env.get_mut(env_id) {
                    dirty.remove(&winner.draft_key);
                }
                self.collect_remote_update(env_id, existing.as_ref(), &winner, &mut remote_updates);
            } else if winner.deleted_at_ms.is_some() {
                self.record_promotion_if_present(&winner);
                if self.active_owner_by_draft_key.get(&winner.draft_key) == Some(env_id) {
                    self.active_owner_by_draft_key.remove(&winner.draft_key);
                }
            } else {
                self.promoted_redirects.remove(&winner.draft_key);
                self.active_owner_by_draft_key
                    .entry(winner.draft_key.clone())
                    .or_insert_with(|| env_id.clone());
            }
        }

        let pruned_tombstones = self.prune_expired_tombstones_for_env(env_id, now_ms);
        let evicted_active_keys = self.enforce_active_limit(env_id);
        self.prune_acknowledged_dirty_keys(env_id);

        DraftConvergenceStep {
            remote_updates,
            outbound_by_env: BTreeMap::new(),
            pruned_tombstones,
            evicted_active_keys,
        }
    }

    /// Prunes expired tombstones (`deleted_at_ms < now_ms - 30d`) across all environments.
    pub fn prune_expired_tombstones(&mut self, now_ms: u64) -> usize {
        let env_ids: Vec<EnvironmentId> = self.records_by_env.keys().cloned().collect();
        let mut total = 0;
        for env_id in env_ids {
            total += self.prune_expired_tombstones_for_env(&env_id, now_ms);
        }
        total
    }

    /// Enforces the 500 active drafts per-environment limit, evicting oldest active drafts
    /// deterministically by `(updated_at_ms ASC, cmp_utf16(draft_key) ASC)`.
    /// Tombstones never count against the active limit.
    pub fn enforce_active_limit(&mut self, env_id: &EnvironmentId) -> Vec<SyncedComposerDraftKey> {
        let Some(env_records) = self.records_by_env.get_mut(env_id) else {
            return Vec::new();
        };
        let mut active: Vec<(u64, SyncedComposerDraftKey)> = env_records
            .values()
            .filter(|r| r.deleted_at_ms.is_none())
            .map(|r| (r.updated_at_ms, r.draft_key.clone()))
            .collect();
        if active.len() <= MAX_SYNCED_COMPOSER_DRAFTS {
            return Vec::new();
        }
        active.sort_by(|left, right| {
            left.0
                .cmp(&right.0)
                .then_with(|| cmp_utf16(left.1.as_str(), right.1.as_str()))
        });
        let excess = active.len() - MAX_SYNCED_COMPOSER_DRAFTS;
        let mut evicted = Vec::with_capacity(excess);
        for (_, key) in active.into_iter().take(excess) {
            env_records.remove(&key);
            if let Some(dirty) = self.dirty_keys_by_env.get_mut(env_id) {
                dirty.remove(&key);
            }
            if self.active_owner_by_draft_key.get(&key) == Some(env_id) {
                self.active_owner_by_draft_key.remove(&key);
            }
            self.pending_uploads.remove(&(env_id.clone(), key.clone()));
            evicted.push(key);
        }
        evicted
    }

    /// Starts tracking an in-flight deferred thread launch so remote superseding edits/tombstones
    /// are detected without double-creating threads.
    pub fn begin_deferred_launch(&mut self, launch: DeferredLaunchState) {
        self.deferred_launches
            .insert(launch.draft_key.clone(), launch);
    }

    pub fn is_deferred_launch_superseded(&self, draft_key: &SyncedComposerDraftKey) -> bool {
        self.deferred_launches.get(draft_key).is_some_and(|launch| {
            if launch.superseded {
                return true;
            }
            self.records_by_env
                .get(&launch.environment_id)
                .and_then(|env| env.get(draft_key))
                .is_some_and(|latest| launch.is_superseded_by(latest))
        })
    }

    pub fn complete_deferred_launch(
        &mut self,
        draft_key: &SyncedComposerDraftKey,
    ) -> Option<DeferredLaunchState> {
        self.deferred_launches.remove(draft_key)
    }

    /// Registers a local attachment upload before it has a server-side `attachment_id`.
    pub fn register_pending_upload(
        &mut self,
        draft_key: SyncedComposerDraftKey,
        upload: PendingAttachmentUpload,
    ) {
        let key = (upload.environment_id.clone(), draft_key);
        let list = self.pending_uploads.entry(key).or_default();
        if let Some(existing) = list.iter_mut().find(|u| u.local_id == upload.local_id) {
            *existing = upload;
        } else {
            list.push(upload);
        }
    }

    /// Marks all in-flight uploads for `env_id` as interrupted (e.g. on disconnect/app pause) so
    /// they survive remote text updates and can resume upon reconnect.
    pub fn mark_environment_uploads_interrupted(&mut self, env_id: &EnvironmentId) -> usize {
        let mut count = 0;
        for ((upload_env, _), uploads) in &mut self.pending_uploads {
            if upload_env != env_id {
                continue;
            }
            for upload in uploads.iter_mut() {
                if matches!(upload.status, PendingUploadStatus::Uploading) {
                    upload.status = PendingUploadStatus::Interrupted;
                    count += 1;
                }
            }
        }
        count
    }

    pub fn pending_uploads_for_draft(
        &self,
        env_id: &EnvironmentId,
        draft_key: &SyncedComposerDraftKey,
    ) -> &[PendingAttachmentUpload] {
        self.pending_uploads
            .get(&(env_id.clone(), draft_key.clone()))
            .map_or(&[], Vec::as_slice)
    }

    /// Completes a previously pending or interrupted upload, binding its `attachment_id` into the
    /// active draft payload and queuing an outbound sync update.
    pub fn complete_pending_upload(
        &mut self,
        env_id: &EnvironmentId,
        draft_key: &SyncedComposerDraftKey,
        local_id: &str,
        uploaded_attachment_id: TrimmedNonEmptyString,
        now_ms: u64,
    ) -> Option<SyncedComposerDraftRecord> {
        let key = (env_id.clone(), draft_key.clone());
        let upload = {
            let uploads = self.pending_uploads.get_mut(&key)?;
            let idx = uploads.iter().position(|u| u.local_id.as_str() == local_id)?;
            uploads.remove(idx)
        };
        if self.pending_uploads.get(&key).is_some_and(Vec::is_empty) {
            self.pending_uploads.remove(&key);
        }

        let current = self.records_by_env.get(env_id)?.get(draft_key)?.clone();
        if current.deleted_at_ms.is_some() {
            return None;
        }
        let mut payload = current.payload.clone()?;
        let bound = SyncedComposerDraftAttachment {
            id: upload.local_id,
            kind: upload.kind,
            name: upload.name,
            mime_type: upload.mime_type,
            size_bytes: upload.size_bytes,
            attachment_id: uploaded_attachment_id,
            environment_id: env_id.clone(),
            source: None,
            uploaded_descriptor: None,
        };
        if let Some(existing) = payload.attachments.iter_mut().find(|a| a.id == bound.id) {
            *existing = bound;
        } else {
            payload.attachments.push(bound);
        }

        let outcome = self.record_local_edit(LocalDraftEdit {
            draft_key: current.draft_key,
            kind: current.kind,
            environment_id: current.environment_id,
            thread_id: current.thread_id,
            payload,
            now_ms,
        });
        Some(outcome.record)
    }

    /// Reconciles incoming remote attachments with local pending/interrupted uploads so remote
    /// text edits never clobber in-flight local uploads while conflicting local upload caches are
    /// flagged for invalidation.
    pub fn reconcile_remote_attachments(
        &mut self,
        env_id: &EnvironmentId,
        draft_key: &SyncedComposerDraftKey,
        remote_payload: &SyncedComposerDraftPayload,
    ) -> AttachmentReconciliationResult {
        let synced_ids: BTreeSet<&str> = remote_payload
            .attachments
            .iter()
            .map(|a| a.id.as_str())
            .collect();
        let mut retained_pending_uploads = Vec::new();
        let mut invalidated_local_ids = Vec::new();

        if let Some(uploads) = self
            .pending_uploads
            .get_mut(&(env_id.clone(), draft_key.clone()))
        {
            uploads.retain(|upload| {
                if synced_ids.contains(upload.local_id.as_str()) {
                    // Server already has a synced descriptor for this local id: check for conflict.
                    let matches_remote = remote_payload.attachments.iter().any(|remote| {
                        remote.id == upload.local_id
                            && remote.environment_id == upload.environment_id
                            && matches!(
                                &upload.status,
                                PendingUploadStatus::Uploaded { attachment_id }
                                    if *attachment_id == remote.attachment_id
                            )
                    });
                    if !matches_remote {
                        invalidated_local_ids.push(upload.local_id.as_str().to_owned());
                    }
                    return false;
                }
                match &upload.status {
                    PendingUploadStatus::Uploading | PendingUploadStatus::Interrupted => {
                        retained_pending_uploads.push(upload.clone());
                        true
                    }
                    PendingUploadStatus::Uploaded { .. } | PendingUploadStatus::Failed { .. } => {
                        invalidated_local_ids.push(upload.local_id.as_str().to_owned());
                        false
                    }
                }
            });
            if uploads.is_empty() {
                self.pending_uploads
                    .remove(&(env_id.clone(), draft_key.clone()));
            }
        }

        AttachmentReconciliationResult {
            synced_attachments: remote_payload.attachments.clone(),
            retained_pending_uploads,
            invalidated_local_ids,
        }
    }

    /// Forgets all local state for an unpaired environment without emitting tombstones.
    pub fn forget_environment(&mut self, env_id: &EnvironmentId) {
        self.known_by_env.remove(env_id);
        self.live_server_known_envs.remove(env_id);
        self.records_by_env.remove(env_id);
        self.dirty_keys_by_env.remove(env_id);
        self.active_owner_by_draft_key
            .retain(|_, owner| owner != env_id);
        self.deferred_launches
            .retain(|_, launch| &launch.environment_id != env_id);
        self.pending_uploads
            .retain(|(upload_env, _), _| upload_env != env_id);
        self.promoted_redirects
            .retain(|_, target| &target.environment_id != env_id);
    }

    /// Persists an environment's drafts, pending deletes, promotions, and interrupted uploads into
    /// a platform [`CacheStore`].
    pub async fn persist_to_cache<S: CacheStore + ?Sized>(
        &self,
        env_id: &EnvironmentId,
        store: &S,
        now_ms: u64,
    ) -> Result<(), CacheError> {
        let records: Vec<SyncedComposerDraftRecord> = self
            .records_by_env
            .get(env_id)
            .map(|m| m.values().cloned().collect())
            .unwrap_or_default();
        let known_records: Vec<SyncedComposerDraftRecord> = self
            .known_by_env
            .get(env_id)
            .map(|m| m.values().cloned().collect())
            .unwrap_or_default();
        let mut dirty_set: BTreeSet<SyncedComposerDraftKey> = self
            .dirty_keys_by_env
            .get(env_id)
            .cloned()
            .unwrap_or_default();
        if let Some(env_records) = self.records_by_env.get(env_id) {
            let env_known = self.known_by_env.get(env_id);
            for (key, record) in env_records {
                if is_within_payload_limit(record)
                    && strictly_dominates(record, env_known.and_then(|m| m.get(key)))
                {
                    dirty_set.insert(key.clone());
                }
            }
        }
        let dirty_keys: Vec<SyncedComposerDraftKey> = dirty_set.into_iter().collect();
        let promoted_redirects: BTreeMap<String, ScopedThreadRef> = self
            .promoted_redirects
            .iter()
            .filter(|(_, target)| &target.environment_id == env_id)
            .map(|(k, v)| (k.as_str().to_owned(), v.clone()))
            .collect();
        let pending_uploads: BTreeMap<String, Vec<PendingAttachmentUpload>> = self
            .pending_uploads
            .iter()
            .filter(|((upload_env, _), _)| upload_env == env_id)
            .map(|((_, draft_key), uploads)| (draft_key.as_str().to_owned(), uploads.clone()))
            .collect();

        let state = PersistedEnvDraftState {
            records,
            known_records,
            dirty_keys,
            promoted_redirects,
            pending_uploads,
        };
        let encoded =
            serde_json::to_vec(&state).map_err(|e| CacheError::Serialization(e.to_string()))?;
        store
            .enqueue_write(CacheWriteOp::Put {
                scope: CacheScope::ComposerDrafts(env_id.clone()),
                key: PERSISTED_ENGINE_STATE_KEY.to_owned(),
                value: encoded,
                updated_at_ms: now_ms,
            })
            .await?;
        store.flush().await
    }

    /// Hydrates an environment's persisted drafts, pending deletes, promotions, and interrupted
    /// uploads from a platform [`CacheStore`].
    pub async fn hydrate_from_cache<S: CacheStore + ?Sized>(
        &mut self,
        env_id: &EnvironmentId,
        store: &S,
        now_ms: u64,
    ) -> Result<SeedLocalResult, CacheError> {
        let entries = store
            .load_scope(&CacheScope::ComposerDrafts(env_id.clone()))
            .await?;
        let Some(entry) = entries
            .into_iter()
            .find(|e| e.key == PERSISTED_ENGINE_STATE_KEY)
        else {
            return Ok(SeedLocalResult::default());
        };
        let persisted: PersistedEnvDraftState = serde_json::from_slice(&entry.value)
            .map_err(|e| CacheError::Serialization(e.to_string()))?;

        let has_live_server_state = self.live_server_known_envs.contains(env_id);
        if !has_live_server_state {
            for known_record in persisted.known_records {
                if !known_record.is_scoped_to_environment(env_id) {
                    continue;
                }
                if let Some(deleted_at_ms) = known_record.deleted_at_ms
                    && is_tombstone_expired(deleted_at_ms, now_ms)
                {
                    continue;
                }
                let env_known = self.known_by_env.entry(env_id.clone()).or_default();
                let merged = merge_draft_record(env_known.get(&known_record.draft_key), known_record);
                env_known.insert(merged.winner.draft_key.clone(), merged.winner);
            }
        }

        let persisted_dirty: BTreeSet<SyncedComposerDraftKey> =
            persisted.dirty_keys.into_iter().collect();
        let mut active_hydrated_keys = BTreeSet::new();
        let mut superseded = Vec::new();
        let mut pruned_tombstones = 0;

        for record in persisted.records {
            if !record.is_scoped_to_environment(env_id) {
                continue;
            }
            if let Some(deleted_at_ms) = record.deleted_at_ms
                && is_tombstone_expired(deleted_at_ms, now_ms)
            {
                pruned_tombstones += 1;
                continue;
            }
            let existing = self
                .records_by_env
                .get(env_id)
                .and_then(|m| m.get(&record.draft_key))
                .cloned();
            let merged = merge_draft_record(existing.as_ref(), record.clone());
            if merged.changed {
                let winner = merged.winner;
                self.update_deferred_launch(&winner);
                self.records_by_env
                    .entry(env_id.clone())
                    .or_default()
                    .insert(winner.draft_key.clone(), winner.clone());
                if winner.deleted_at_ms.is_none() {
                    active_hydrated_keys.insert(winner.draft_key.clone());
                    self.promoted_redirects.remove(&winner.draft_key);
                    self.active_owner_by_draft_key
                        .entry(winner.draft_key.clone())
                        .or_insert_with(|| env_id.clone());
                } else {
                    self.pending_uploads
                        .remove(&(env_id.clone(), winner.draft_key.clone()));
                    self.record_promotion_if_present(&winner);
                    if self.active_owner_by_draft_key.get(&winner.draft_key) == Some(env_id) {
                        self.active_owner_by_draft_key.remove(&winner.draft_key);
                    }
                }
                if existing.as_ref().is_some_and(|e| e.deleted_at_ms.is_none())
                    && winner.deleted_at_ms.is_some()
                {
                    superseded.push(winner);
                }
            } else if let Some(existing) = existing {
                if existing == record && record.deleted_at_ms.is_none() {
                    active_hydrated_keys.insert(record.draft_key.clone());
                } else if existing != record {
                    superseded.push(existing);
                }
            }
        }

        for key in persisted_dirty {
            let current = self.records_by_env.get(env_id).and_then(|m| m.get(&key));
            let known = self.known_by_env.get(env_id).and_then(|m| m.get(&key));
            if current.is_some_and(|r| is_within_payload_limit(r) && strictly_dominates(r, known)) {
                self.dirty_keys_by_env
                    .entry(env_id.clone())
                    .or_default()
                    .insert(key);
            }
        }
        if has_live_server_state
            && let Some(env_records) = self.records_by_env.get(env_id)
        {
            let env_known = self.known_by_env.get(env_id);
            let to_replay: Vec<SyncedComposerDraftKey> = env_records
                .iter()
                .filter(|(key, record)| {
                    is_within_payload_limit(record)
                        && strictly_dominates(record, env_known.and_then(|m| m.get(*key)))
                })
                .map(|(key, _)| key.clone())
                .collect();
            if !to_replay.is_empty() {
                self.dirty_keys_by_env
                    .entry(env_id.clone())
                    .or_default()
                    .extend(to_replay);
            }
        }

        let evicted_active_keys = self.enforce_active_limit(env_id);
        self.prune_acknowledged_dirty_keys(env_id);
        let has_pending_outbound = self
            .dirty_keys_by_env
            .get(env_id)
            .is_some_and(|keys| !keys.is_empty());
        let result = SeedLocalResult {
            superseded,
            has_pending_outbound,
            pruned_tombstones,
            evicted_active_keys,
        };

        for (raw_key, target) in persisted.promoted_redirects {
            if &target.environment_id == env_id
                && let Ok(key) = SyncedComposerDraftKey::new(raw_key)
                && !self.active_owner_by_draft_key.contains_key(&key)
                && self.find_other_active_record(env_id, &key).is_none()
            {
                self.promoted_redirects.entry(key).or_insert(target);
            }
        }
        for (raw_key, uploads) in persisted.pending_uploads {
            if let Ok(key) = SyncedComposerDraftKey::new(raw_key) {
                if !active_hydrated_keys.contains(&key) {
                    continue;
                }
                let is_active = self
                    .records_by_env
                    .get(env_id)
                    .and_then(|m| m.get(&key))
                    .is_some_and(|r| r.deleted_at_ms.is_none());
                if !is_active {
                    continue;
                }
                for mut upload in uploads {
                    if &upload.environment_id != env_id {
                        continue;
                    }
                    if matches!(upload.status, PendingUploadStatus::Uploading) {
                        upload.status = PendingUploadStatus::Interrupted;
                    }
                    self.register_pending_upload(key.clone(), upload);
                }
            }
        }
        Ok(result)
    }

    fn record_promotion_if_present(&mut self, record: &SyncedComposerDraftRecord) {
        if record.deleted_at_ms.is_some()
            && record.deleted_reason == Some(SyncedComposerDraftDeleteReason::Executed)
            && let OptionalNullable::Value(target) = &record.promoted_to
            && target.environment_id == record.environment_id
            && !self
                .active_owner_by_draft_key
                .get(&record.draft_key)
                .is_some_and(|owner| owner != &record.environment_id)
            && self
                .find_other_active_record(&record.environment_id, &record.draft_key)
                .is_none()
        {
            self.promoted_redirects
                .insert(record.draft_key.clone(), target.clone());
        }
    }

    fn update_deferred_launch(&mut self, record: &SyncedComposerDraftRecord) {
        if let Some(launch) = self.deferred_launches.get_mut(&record.draft_key)
            && launch.is_superseded_by(record)
        {
            launch.superseded = true;
        }
    }

    fn prune_expired_tombstones_for_env(&mut self, env_id: &EnvironmentId, now_ms: u64) -> usize {
        let Some(env_records) = self.records_by_env.get_mut(env_id) else {
            return 0;
        };
        let expired_keys: Vec<SyncedComposerDraftKey> = env_records
            .iter()
            .filter_map(|(key, record)| {
                record
                    .deleted_at_ms
                    .filter(|&deleted_at_ms| is_tombstone_expired(deleted_at_ms, now_ms))
                    .map(|_| key.clone())
            })
            .collect();
        for key in &expired_keys {
            env_records.remove(key);
            if let Some(dirty) = self.dirty_keys_by_env.get_mut(env_id) {
                dirty.remove(key);
            }
            if let Some(known) = self.known_by_env.get_mut(env_id) {
                known.remove(key);
            }
        }
        expired_keys.len()
    }

    fn prune_acknowledged_dirty_keys(&mut self, env_id: &EnvironmentId) {
        let Some(dirty) = self.dirty_keys_by_env.get_mut(env_id) else {
            return;
        };
        let env_records = self.records_by_env.get(env_id);
        let env_known = self.known_by_env.get(env_id);
        dirty.retain(|key| {
            let Some(current) = env_records.and_then(|m| m.get(key)) else {
                return false;
            };
            strictly_dominates(current, env_known.and_then(|m| m.get(key)))
        });
    }

    fn find_other_active_record(
        &self,
        exclude_env_id: &EnvironmentId,
        draft_key: &SyncedComposerDraftKey,
    ) -> Option<SyncedComposerDraftRecord> {
        let mut best: Option<&SyncedComposerDraftRecord> = None;
        for (other_env_id, other_records) in &self.records_by_env {
            if other_env_id == exclude_env_id {
                continue;
            }
            let Some(candidate) = other_records.get(draft_key) else {
                continue;
            };
            if candidate.deleted_at_ms.is_some() {
                continue;
            }
            if best.is_none_or(|b| compare_draft_records(candidate, b) == Ordering::Greater) {
                best = Some(candidate);
            }
        }
        best.cloned()
    }

    fn collect_remote_update(
        &mut self,
        env_id: &EnvironmentId,
        existing: Option<&SyncedComposerDraftRecord>,
        winner: &SyncedComposerDraftRecord,
        remote_updates: &mut Vec<SyncedComposerDraftRecord>,
    ) {
        let current_owner = self.active_owner_by_draft_key.get(&winner.draft_key).cloned();
        if current_owner.as_ref().is_some_and(|owner| owner != env_id) {
            // Another environment currently owns this active draft key: block cross-env hijack.
            return;
        }
        if winner.deleted_at_ms.is_none() {
            self.promoted_redirects.remove(&winner.draft_key);
            self.active_owner_by_draft_key
                .insert(winner.draft_key.clone(), env_id.clone());
            remote_updates.push(winner.clone());
            return;
        }
        let other_active = self.find_other_active_record(env_id, &winner.draft_key);
        if other_active.is_none() {
            self.record_promotion_if_present(winner);
        }
        if current_owner.as_ref() == Some(env_id) {
            self.active_owner_by_draft_key.remove(&winner.draft_key);
        }
        if let Some(other) = &other_active
            && winner.deleted_reason == Some(SyncedComposerDraftDeleteReason::Deleted)
            && existing.is_some_and(|e| e.deleted_at_ms.is_none())
        {
            self.active_owner_by_draft_key
                .insert(winner.draft_key.clone(), other.environment_id.clone());
            remote_updates.push(other.clone());
            return;
        }
        if other_active.is_none() {
            remote_updates.push(winner.clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cache_store::MemoryCacheStore;
    use canicode_protocol::composer_draft::{
        SyncedExistingThreadDraftTarget, SyncedNewThreadDraftTarget,
    };
    use canicode_protocol::environment::ThreadEnvMode;
    use canicode_protocol::primitives::{IsoDateTime, ProjectId};

    fn env(id: &str) -> EnvironmentId {
        EnvironmentId::new(id).expect("valid env id")
    }

    fn thread(id: &str) -> ThreadId {
        ThreadId::new(id).expect("valid thread id")
    }

    fn project(id: &str) -> ProjectId {
        ProjectId::new(id).expect("valid project id")
    }

    fn new_payload(
        env_id: &EnvironmentId,
        thread_id: &ThreadId,
        draft_id: &str,
        prompt: &str,
    ) -> SyncedComposerDraftPayload {
        SyncedComposerDraftPayload {
            kind: SyncedComposerDraftKind::New,
            thread_target: None,
            new_target: Some(SyncedNewThreadDraftTarget {
                draft_id: TrimmedNonEmptyString::new(draft_id).expect("draft id"),
                thread_id: thread_id.clone(),
                environment_id: env_id.clone(),
                project_id: project("proj-a"),
                logical_project_key: Some(format!("{}:proj-a", env_id.as_str())),
                repository_key: None,
                created_at: IsoDateTime::new("2026-12-27T00:00:00.000Z").expect("iso"),
                environment_selection: None,
                load_balanced_environment_id: OptionalNullable::Absent,
                env_mode: ThreadEnvMode::Local,
                branch: Some("main".to_owned()),
                worktree_path: None,
                start_from_origin: false,
                workspace_explicit: None,
                checkout_pull_request: None,
                pull_request_reference: None,
                worktree_repositories: None,
                extra: ExtraFields::default(),
            }),
            prompt: prompt.to_owned(),
            attachments: Vec::new(),
            context: None,
            model_selection: OptionalNullable::Absent,
            model_selection_explicit: None,
            runtime_mode: OptionalNullable::Absent,
            interaction_mode: OptionalNullable::Absent,
            fresh_context: None,
            extra: ExtraFields::default(),
        }
    }

    fn thread_payload(
        env_id: &EnvironmentId,
        thread_id: &ThreadId,
        prompt: &str,
    ) -> SyncedComposerDraftPayload {
        SyncedComposerDraftPayload {
            kind: SyncedComposerDraftKind::Thread,
            thread_target: Some(SyncedExistingThreadDraftTarget {
                environment_id: env_id.clone(),
                thread_id: thread_id.clone(),
            }),
            new_target: None,
            prompt: prompt.to_owned(),
            attachments: Vec::new(),
            context: None,
            model_selection: OptionalNullable::Absent,
            model_selection_explicit: None,
            runtime_mode: OptionalNullable::Absent,
            interaction_mode: OptionalNullable::Absent,
            fresh_context: None,
            extra: ExtraFields::default(),
        }
    }

    fn active_record(
        env_id: &EnvironmentId,
        thread_id: &ThreadId,
        draft_id: &str,
        updated_at_ms: u64,
        origin: &str,
        prompt: &str,
    ) -> SyncedComposerDraftRecord {
        SyncedComposerDraftRecord {
            draft_key: SyncedComposerDraftKey::new_thread(draft_id).expect("draft key"),
            kind: SyncedComposerDraftKind::New,
            environment_id: env_id.clone(),
            thread_id: thread_id.clone(),
            updated_at_ms,
            origin_client_id: TrimmedNonEmptyString::new(origin).expect("origin"),
            deleted_at_ms: None,
            deleted_reason: None,
            promoted_to: OptionalNullable::Absent,
            payload: Some(new_payload(env_id, thread_id, draft_id, prompt)),
            extra: ExtraFields::default(),
        }
    }

    #[test]
    fn utf16_tie_breaking_diverges_from_utf8_on_supplementary_unicode() {
        // Prove Rust UTF-8 lexical order disagrees with JS UTF-16 code-unit order:
        // U+E000 -> UTF-16 [0xE000]; U+10000 -> UTF-16 [0xD800, 0xDC00].
        // UTF-8:  "\u{E000}" < "\u{10000}"
        // UTF-16: "\u{E000}" > "\u{10000}" (0xE000 > 0xD800)
        assert!("\u{E000}" < "\u{10000}", "Rust UTF-8 orders BMP PUA before supplementary");
        assert_eq!(cmp_utf16("\u{E000}", "\u{10000}"), Ordering::Greater);
        assert_eq!(cmp_utf16("\u{FFFD}", "\u{1F600}"), Ordering::Greater);

        let e = env("env-unicode");
        let t = thread("thread-unicode");

        // 1. Origin ID tie-break: U+E000 must beat U+10000 in UTF-16.
        let rec_e000_origin = active_record(&e, &t, "d1", 5_000, "client-\u{E000}", "same");
        let rec_10000_origin = active_record(&e, &t, "d1", 5_000, "client-\u{10000}", "same");
        assert_eq!(
            compare_draft_records(&rec_e000_origin, &rec_10000_origin),
            Ordering::Greater
        );
        assert_eq!(
            compare_draft_records(&rec_10000_origin, &rec_e000_origin),
            Ordering::Less
        );
        assert_eq!(
            merge_draft_record(Some(&rec_10000_origin), rec_e000_origin.clone()).winner,
            rec_e000_origin
        );
        assert_eq!(
            merge_draft_record(Some(&rec_e000_origin), rec_10000_origin.clone()).winner,
            rec_e000_origin
        );

        // 2. Canonical JSON value tie-break (same ts, active, same origin): U+E000 beats U+10000.
        let rec_e000_prompt = active_record(&e, &t, "d1", 5_000, "same-origin", "p-\u{E000}");
        let rec_10000_prompt = active_record(&e, &t, "d1", 5_000, "same-origin", "p-\u{10000}");
        assert_eq!(
            compare_draft_records(&rec_e000_prompt, &rec_10000_prompt),
            Ordering::Greater
        );
        assert_eq!(
            merge_draft_record(Some(&rec_10000_prompt), rec_e000_prompt.clone()).winner,
            rec_e000_prompt
        );

        // 3. Canonical JSON object key sorting uses UTF-16 order: U+10000 key appears before U+E000.
        let mut obj = serde_json::Map::new();
        obj.insert("\u{E000}".to_owned(), serde_json::json!(1));
        obj.insert("\u{10000}".to_owned(), serde_json::json!(2));
        let canonical = canonical_json_value(&serde_json::Value::Object(obj));
        assert_eq!(canonical, "{\"𐀀\":2,\"\u{E000}\":1}");

        // 4. Effective timestamp > tombstone > origin > canonical JSON precedence.
        let active_ts = active_record(&e, &t, "d1", 5_000, "zzz", "prompt");
        let tombstone_ts = SyncedComposerDraftRecord {
            draft_key: active_ts.draft_key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: e.clone(),
            thread_id: t.clone(),
            updated_at_ms: 4_000,
            origin_client_id: TrimmedNonEmptyString::new("aaa").expect("origin"),
            deleted_at_ms: Some(5_000),
            deleted_reason: Some(SyncedComposerDraftDeleteReason::Deleted),
            promoted_to: OptionalNullable::Absent,
            payload: None,
            extra: ExtraFields::default(),
        };
        assert_eq!(
            compare_draft_records(&tombstone_ts, &active_ts),
            Ordering::Greater
        );
    }

    #[test]
    fn enforces_500_active_draft_limit_at_and_over_boundary_without_counting_tombstones() {
        let e = env("env-cap");
        let t = thread("thread-cap");
        let mut engine = ComposerDraftSyncEngine::new("client-cap").expect("engine");
        let operable = BTreeSet::from([e.clone()]);

        // Add 5 tombstones first — tombstones must not count against the 500 active limit.
        for i in 0..5 {
            let key = SyncedComposerDraftKey::new_thread(&format!("tomb-{i}")).expect("key");
            engine.record_local_tombstone(
                LocalDraftTombstone {
                    draft_key: key,
                    kind: SyncedComposerDraftKind::New,
                    environment_id: e.clone(),
                    thread_id: t.clone(),
                    reason: SyncedComposerDraftDeleteReason::Deleted,
                    promoted_to: None,
                    now_ms: 100 + i as u64,
                },
                &operable,
            );
        }

        // At exactly 500 active drafts: zero evicted.
        for i in 0..MAX_SYNCED_COMPOSER_DRAFTS {
            let draft_id = format!("draft-{i:04}");
            let outcome = engine.record_local_edit(LocalDraftEdit {
                draft_key: SyncedComposerDraftKey::new_thread(&draft_id).expect("key"),
                kind: SyncedComposerDraftKind::New,
                environment_id: e.clone(),
                thread_id: t.clone(),
                payload: new_payload(&e, &t, &draft_id, "body"),
                now_ms: 1_000 + i as u64,
            });
            assert!(outcome.evicted_active_keys.is_empty());
        }
        assert_eq!(engine.active_count(&e), 500);

        // At 501st active draft: oldest active draft (`new:draft-0000`) is evicted; tombstones remain.
        let overflow = engine.record_local_edit(LocalDraftEdit {
            draft_key: SyncedComposerDraftKey::new_thread("draft-0500").expect("key"),
            kind: SyncedComposerDraftKind::New,
            environment_id: e.clone(),
            thread_id: t.clone(),
            payload: new_payload(&e, &t, "draft-0500", "overflow"),
            now_ms: 9_999,
        });
        assert_eq!(
            overflow.evicted_active_keys,
            vec![SyncedComposerDraftKey::new_thread("draft-0000").expect("key")]
        );
        assert_eq!(engine.active_count(&e), 500);
        assert!(engine
            .get_record(&e, &SyncedComposerDraftKey::new_thread("draft-0000").expect("key"))
            .is_none());
        assert!(engine
            .get_record(&e, &SyncedComposerDraftKey::new_thread("tomb-0").expect("key"))
            .is_some());
    }

    #[test]
    fn chunks_sync_batches_at_and_over_100_records() {
        let e = env("env-batch");
        let t = thread("thread-batch");
        let operable = BTreeSet::from([e.clone()]);

        // Exactly 100 records -> 1 batch of 100.
        let mut engine_100 = ComposerDraftSyncEngine::new("client-100").expect("engine");
        for i in 0..COMPOSER_DRAFT_SYNC_BATCH_LIMIT {
            let draft_id = format!("b-{i:03}");
            engine_100.record_local_edit(LocalDraftEdit {
                draft_key: SyncedComposerDraftKey::new_thread(&draft_id).expect("key"),
                kind: SyncedComposerDraftKind::New,
                environment_id: e.clone(),
                thread_id: t.clone(),
                payload: new_payload(&e, &t, &draft_id, "ok"),
                now_ms: 1_000 + i as u64,
            });
        }
        let batches_100 = engine_100.take_pending_outbound_batches(&operable);
        let sizes_100: Vec<usize> = batches_100[&e].iter().map(Vec::len).collect();
        assert_eq!(sizes_100, vec![100]);

        // 101 records -> 2 batches: [100, 1].
        let mut engine_101 = ComposerDraftSyncEngine::new("client-101").expect("engine");
        for i in 0..=COMPOSER_DRAFT_SYNC_BATCH_LIMIT {
            let draft_id = format!("b-{i:03}");
            engine_101.record_local_edit(LocalDraftEdit {
                draft_key: SyncedComposerDraftKey::new_thread(&draft_id).expect("key"),
                kind: SyncedComposerDraftKind::New,
                environment_id: e.clone(),
                thread_id: t.clone(),
                payload: new_payload(&e, &t, &draft_id, "ok"),
                now_ms: 1_000 + i as u64,
            });
        }
        let batches_101 = engine_101.take_pending_outbound_batches(&operable);
        let sizes_101: Vec<usize> = batches_101[&e].iter().map(Vec::len).collect();
        assert_eq!(sizes_101, vec![100, 1]);
    }

    #[test]
    fn enforces_256_kib_payload_limit_at_exact_boundary_and_isolates_oversized_drafts() {
        let e = env("env-size");
        let t = thread("thread-size");
        let mut engine = ComposerDraftSyncEngine::new("client-size").expect("engine");
        let operable = BTreeSet::from([e.clone()]);

        let base_payload = thread_payload(&e, &t, "");
        let base_bytes = payload_utf8_bytes(&base_payload);
        let remaining_exact = MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES - base_bytes;

        // Exact 256 KiB payload: allowed and queued for sync.
        let exact_key = SyncedComposerDraftKey::existing_thread(&e, &t).expect("key");
        let exact_payload = thread_payload(&e, &t, &"a".repeat(remaining_exact));
        assert_eq!(
            payload_utf8_bytes(&exact_payload),
            MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES
        );
        let exact_outcome = engine.record_local_edit(LocalDraftEdit {
            draft_key: exact_key.clone(),
            kind: SyncedComposerDraftKind::Thread,
            environment_id: e.clone(),
            thread_id: t.clone(),
            payload: exact_payload,
            now_ms: 2_000,
        });
        assert_eq!(
            exact_outcome.payload_status,
            PayloadLimitStatus::WithinLimit {
                bytes: MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES
            }
        );

        // 256 KiB + 1 byte: kept locally, excluded from outbound without blocking `exact_key`.
        let t2 = thread("thread-over");
        let over_key = SyncedComposerDraftKey::existing_thread(&e, &t2).expect("key");
        let over_base = payload_utf8_bytes(&thread_payload(&e, &t2, ""));
        let over_payload = thread_payload(
            &e,
            &t2,
            &"b".repeat(MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES - over_base + 1),
        );
        assert_eq!(
            payload_utf8_bytes(&over_payload),
            MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES + 1
        );
        let over_outcome = engine.record_local_edit(LocalDraftEdit {
            draft_key: over_key.clone(),
            kind: SyncedComposerDraftKind::Thread,
            environment_id: e.clone(),
            thread_id: t2,
            payload: over_payload,
            now_ms: 2_001,
        });
        assert_eq!(
            over_outcome.payload_status,
            PayloadLimitStatus::ExceedsLimit {
                bytes: MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES + 1,
                max_bytes: MAX_SYNCED_COMPOSER_DRAFT_PAYLOAD_BYTES,
            }
        );

        assert!(engine.get_record(&e, &over_key).is_some(), "oversized draft stays local");
        let outbound = engine.take_pending_outbound(&operable);
        let sent_keys: Vec<SyncedComposerDraftKey> = outbound[&e]
            .iter()
            .map(|r| r.draft_key.clone())
            .collect();
        assert_eq!(sent_keys, vec![exact_key]);
    }

    #[test]
    fn prunes_tombstones_strictly_over_30_days_while_retaining_exact_boundary() {
        let e = env("env-ttl");
        let t = thread("thread-ttl");
        let mut engine = ComposerDraftSyncEngine::new("client-ttl").expect("engine");
        let operable = BTreeSet::from([e.clone()]);

        let now_ms = 10_000_000_000_u64;
        let exact_cutoff = now_ms - COMPOSER_DRAFT_TOMBSTONE_TTL_MS;
        let expired_ts = exact_cutoff - 1;

        let exact_key = SyncedComposerDraftKey::new_thread("exact-30d").expect("key");
        let expired_key = SyncedComposerDraftKey::new_thread("over-30d").expect("key");

        assert!(!is_tombstone_expired(exact_cutoff, now_ms));
        assert!(is_tombstone_expired(expired_ts, now_ms));

        engine.record_local_tombstone(
            LocalDraftTombstone {
                draft_key: exact_key.clone(),
                kind: SyncedComposerDraftKind::New,
                environment_id: e.clone(),
                thread_id: t.clone(),
                reason: SyncedComposerDraftDeleteReason::Deleted,
                promoted_to: None,
                now_ms: exact_cutoff,
            },
            &operable,
        );
        engine.record_local_tombstone(
            LocalDraftTombstone {
                draft_key: expired_key.clone(),
                kind: SyncedComposerDraftKind::New,
                environment_id: e.clone(),
                thread_id: t.clone(),
                reason: SyncedComposerDraftDeleteReason::Deleted,
                promoted_to: None,
                now_ms: expired_ts,
            },
            &operable,
        );

        let pruned = engine.prune_expired_tombstones(now_ms);
        assert_eq!(pruned, 1);
        assert!(engine.get_record(&e, &exact_key).is_some());
        assert!(engine.get_record(&e, &expired_key).is_none());
    }

    fn poll_ready<F: std::future::Future>(future: F) -> F::Output {
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        let mut pinned = std::pin::pin!(future);
        match pinned.as_mut().poll(&mut cx) {
            std::task::Poll::Ready(out) => out,
            std::task::Poll::Pending => panic!("MemoryCacheStore futures must resolve immediately"),
        }
    }

    #[test]
    fn preserves_offline_deletes_promotions_interrupted_uploads_and_reconnect_conflicts() {
        let e_atlas = env("env-atlas");
        let e_other = env("env-other");
        let t = thread("thread-1");
        let draft_key = SyncedComposerDraftKey::new_thread("draft-1").expect("key");
        let cache = MemoryCacheStore::new();

        // 1. Offline session: seed draft, register upload, interrupt upload, and delete another draft offline.
        let mut client1 = ComposerDraftSyncEngine::new("client-1").expect("client1");
        let offline_envs = BTreeSet::new();

        let seeded = active_record(&e_atlas, &t, "draft-1", 1_000, "client-remote", "initial");
        let edit_key = SyncedComposerDraftKey::new_thread("draft-edit").expect("edit key");
        client1.seed_local([seeded.clone()], 1_500);
        client1.record_local_edit(LocalDraftEdit {
            draft_key: edit_key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: e_atlas.clone(),
            thread_id: t.clone(),
            payload: new_payload(&e_atlas, &t, "draft-edit", "offline edit"),
            now_ms: 1_800,
        });
        client1.register_pending_upload(
            edit_key.clone(),
            PendingAttachmentUpload {
                local_id: TrimmedNonEmptyString::new("img-1").expect("id"),
                kind: SyncedComposerDraftAttachmentType::Image,
                name: TrimmedNonEmptyString::new("shot.png").expect("name"),
                mime_type: TrimmedNonEmptyString::new("image/png").expect("mime"),
                size_bytes: 2048,
                environment_id: e_atlas.clone(),
                status: PendingUploadStatus::Uploading,
            },
        );
        assert_eq!(client1.mark_environment_uploads_interrupted(&e_atlas), 1);

        let promoted_target = ScopedThreadRef {
            environment_id: e_atlas.clone(),
            thread_id: thread("thread-promoted"),
        };
        let tomb = client1.record_local_tombstone(
            LocalDraftTombstone {
                draft_key: draft_key.clone(),
                kind: SyncedComposerDraftKind::New,
                environment_id: e_atlas.clone(),
                thread_id: t.clone(),
                reason: SyncedComposerDraftDeleteReason::Executed,
                promoted_to: Some(promoted_target.clone()),
                now_ms: 2_000,
            },
            &offline_envs,
        );
        assert!(tomb.outbound_by_env.is_empty(), "offline tombstone waits for reconnect");
        assert_eq!(client1.pending_tombstones().len(), 1);
        assert_eq!(client1.promoted_redirect(&draft_key), Some(&promoted_target));

        // Persist across restart via CacheStore.
        poll_ready(client1.persist_to_cache(&e_atlas, &cache, 2_100)).expect("persist cache");

        // 2. Restarted client hydrates from cache and reconnects to stale server snapshot.
        let mut client2 = ComposerDraftSyncEngine::new("client-2").expect("client2");
        poll_ready(client2.hydrate_from_cache(&e_atlas, &cache, 2_200)).expect("hydrate cache");
        assert_eq!(client2.pending_tombstones().len(), 1);
        assert_eq!(client2.promoted_redirect(&draft_key), Some(&promoted_target));
        assert_eq!(
            client2.pending_uploads_for_draft(&e_atlas, &edit_key).len(),
            1
        );

        // Server still holds stale `draft-1` active record AND a newer remote edit for `draft-edit`.
        let remote_edit = active_record(
            &e_atlas,
            &t,
            "draft-edit",
            2_500,
            "client-remote",
            "remote text while upload interrupted",
        );
        let server_snapshot = BTreeMap::from([
            (draft_key.clone(), seeded),
            (edit_key.clone(), remote_edit.clone()),
        ]);
        let online_envs = BTreeSet::from([e_atlas.clone(), e_other.clone()]);
        let step = client2.apply_environment_state(&e_atlas, &server_snapshot, &online_envs, 2_600);

        // Stale server draft-1 must NOT resurrect local tombstone; tombstone must replay outbound!
        assert_eq!(
            step.remote_updates
                .iter()
                .map(|r| r.draft_key.clone())
                .collect::<Vec<_>>(),
            vec![edit_key.clone()]
        );
        assert_eq!(
            step.outbound_by_env[&e_atlas]
                .iter()
                .map(|r| r.draft_key.clone())
                .collect::<Vec<_>>(),
            vec![draft_key.clone()]
        );
        assert!(
            !step.outbound_by_env.contains_key(&e_other),
            "never relay drafts across environments"
        );

        // Reconciling remote text update retains the interrupted local upload!
        let reconciled = client2.reconcile_remote_attachments(
            &e_atlas,
            &edit_key,
            remote_edit.payload.as_ref().expect("payload"),
        );
        assert_eq!(reconciled.retained_pending_uploads.len(), 1);
        assert_eq!(
            reconciled.retained_pending_uploads[0].status,
            PendingUploadStatus::Interrupted
        );

        // Interrupted upload resumes and completes -> binds attachment and queues outbound sync.
        let bound_record = client2
            .complete_pending_upload(
                &e_atlas,
                &edit_key,
                "img-1",
                TrimmedNonEmptyString::new("att-srv-42").expect("att"),
                2_700,
            )
            .expect("upload completes");
        assert_eq!(
            bound_record.payload.as_ref().expect("p").attachments[0]
                .attachment_id
                .as_str(),
            "att-srv-42"
        );

        // Acknowledge replayed tombstone -> pending_tombstones clears cleanly.
        let sent_tomb = step.outbound_by_env[&e_atlas].clone();
        client2.acknowledge_sync_result(&e_atlas, &sent_tomb, &sent_tomb, 2_800);
        assert!(client2.pending_tombstones().is_empty());
    }

    #[test]
    fn requeues_failed_sync_batches_and_tracks_deferred_launch_supersession() {
        let e = env("env-requeue");
        let t = thread("thread-r");
        let key = SyncedComposerDraftKey::new_thread("launch-1").expect("key");
        let mut engine = ComposerDraftSyncEngine::new("client-a").expect("engine");
        let operable = BTreeSet::from([e.clone()]);

        let edit = engine.record_local_edit(LocalDraftEdit {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: e.clone(),
            thread_id: t.clone(),
            payload: new_payload(&e, &t, "launch-1", "retry me"),
            now_ms: 1_000,
        });
        let taken = engine.take_pending_outbound(&operable);
        assert_eq!(taken[&e].len(), 1);
        assert!(engine.take_pending_outbound(&operable).is_empty());

        // Failed upload requeues cleanly.
        assert!(engine.requeue_outbound(&e, &taken[&e]));
        let retried = engine.take_pending_outbound(&operable);
        assert_eq!(retried[&e], vec![edit.record.clone()]);

        // Deferred launch supersession: remote edit with newer ts supersedes in-flight launch.
        engine.begin_deferred_launch(DeferredLaunchState {
            draft_key: key.clone(),
            environment_id: e.clone(),
            thread_id: t.clone(),
            promoted_to: ScopedThreadRef {
                environment_id: e.clone(),
                thread_id: t.clone(),
            },
            max_updated_at_ms: 1_000,
            origin_client_id: Some("client-a".to_owned()),
            superseded: false,
        });
        assert!(!engine.is_deferred_launch_superseded(&key));

        let remote_newer = active_record(&e, &t, "launch-1", 1_005, "client-b", "edited elsewhere");
        engine.apply_environment_state(
            &e,
            &BTreeMap::from([(key.clone(), remote_newer)]),
            &operable,
            1_010,
        );
        assert!(engine.is_deferred_launch_superseded(&key));
    }

    #[test]
    fn reconnect_conflicts_converge_deterministically_across_utf16_ties_and_deletion_replay() {
        let e = env("env-conflict");
        let t = thread("thread-c");
        let key = SyncedComposerDraftKey::new_thread("shared-1").expect("key");
        let operable = BTreeSet::from([e.clone()]);

        // Two offline clients edit the exact same draft at the exact same timestamp, with
        // supplementary Unicode origin IDs where UTF-16 (`\u{E000}` > `\u{10000}`) disagrees
        // with UTF-8 (`\u{E000}` < `\u{10000}`).
        let mut client_bmp = ComposerDraftSyncEngine::new("dev-\u{E000}").expect("bmp");
        let mut client_supp = ComposerDraftSyncEngine::new("dev-\u{10000}").expect("supp");

        let bmp_edit = client_bmp
            .record_local_edit(LocalDraftEdit {
                draft_key: key.clone(),
                kind: SyncedComposerDraftKind::New,
                environment_id: e.clone(),
                thread_id: t.clone(),
                payload: new_payload(&e, &t, "shared-1", "bmp-wins-in-utf16"),
                now_ms: 5_000,
            })
            .record;
        let supp_edit = client_supp
            .record_local_edit(LocalDraftEdit {
                draft_key: key.clone(),
                kind: SyncedComposerDraftKind::New,
                environment_id: e.clone(),
                thread_id: t.clone(),
                payload: new_payload(&e, &t, "shared-1", "supp-loses-in-utf16"),
                now_ms: 5_000,
            })
            .record;

        // Server first receives `supp_edit`, then `client_bmp` reconnects.
        let mut stream = EnvironmentComposerDraftsState::default();
        stream = apply_stream_event(
            &stream,
            ComposerDraftsStreamEvent::Snapshot {
                records: vec![supp_edit.clone()],
            },
        );
        let bmp_step = client_bmp.apply_environment_state(&e, &stream.records, &operable, 5_100);
        assert!(bmp_step.remote_updates.is_empty());
        assert_eq!(bmp_step.outbound_by_env[&e], vec![bmp_edit.clone()]);

        // Server applies `bmp_edit` delta and streams it to `client_supp`.
        stream = apply_stream_event(
            &stream,
            ComposerDraftsStreamEvent::Delta {
                records: vec![bmp_edit.clone()],
            },
        );
        let supp_step = client_supp.apply_environment_state(&e, &stream.records, &operable, 5_200);
        assert_eq!(supp_step.remote_updates, vec![bmp_edit.clone()]);
        assert_eq!(
            client_supp.get_record(&e, &key),
            client_bmp.get_record(&e, &key)
        );

        // Now `client_supp` deletes offline while server still holds `bmp_edit`; on reconnect
        // deletion replays even if a concurrent edit lands at the same timestamp.
        let offline = BTreeSet::new();
        let tomb = client_supp
            .record_local_tombstone(
                LocalDraftTombstone {
                    draft_key: key.clone(),
                    kind: SyncedComposerDraftKind::New,
                    environment_id: e.clone(),
                    thread_id: t.clone(),
                    reason: SyncedComposerDraftDeleteReason::Deleted,
                    promoted_to: None,
                    now_ms: 6_000,
                },
                &offline,
            )
            .record;
        let concurrent_active = active_record(&e, &t, "shared-1", 6_000, "dev-zzz", "concurrent");
        stream = apply_stream_event(
            &stream,
            ComposerDraftsStreamEvent::Delta {
                records: vec![concurrent_active],
            },
        );
        let replay_step =
            client_supp.apply_environment_state(&e, &stream.records, &operable, 6_100);
        assert!(replay_step.remote_updates.is_empty());
        assert_eq!(replay_step.outbound_by_env[&e], vec![tomb.clone()]);

        let first_ack = client_supp.acknowledge_sync_result(
            &e,
            std::slice::from_ref(&tomb),
            std::slice::from_ref(&tomb),
            6_200,
        );
        assert!(first_ack.remote_updates.is_empty());
        assert!(client_supp.pending_tombstones().is_empty());
    }

    #[test]
    fn out_of_order_cache_hydration_never_resurrects_server_tombstone_or_stale_dirty_key() {
        let e = env("env-ooo");
        let t = thread("thread-ooo");
        let key = SyncedComposerDraftKey::new_thread("stale-1").expect("key");
        let cache = MemoryCacheStore::new();

        // Client 1 saves an active local draft + pending upload at t=1000 into cache.
        let mut old_client = ComposerDraftSyncEngine::new("client-old").expect("old");
        old_client.record_local_edit(LocalDraftEdit {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: e.clone(),
            thread_id: t.clone(),
            payload: new_payload(&e, &t, "stale-1", "stale local text"),
            now_ms: 1_000,
        });
        old_client.register_pending_upload(
            key.clone(),
            PendingAttachmentUpload {
                local_id: TrimmedNonEmptyString::new("up-stale").expect("id"),
                kind: SyncedComposerDraftAttachmentType::Image,
                name: TrimmedNonEmptyString::new("old.png").expect("name"),
                mime_type: TrimmedNonEmptyString::new("image/png").expect("mime"),
                size_bytes: 512,
                environment_id: e.clone(),
                status: PendingUploadStatus::Uploading,
            },
        );
        poll_ready(old_client.persist_to_cache(&e, &cache, 1_100)).expect("persist");

        // Client 2 connects FIRST and receives server executed tombstone at t=5000.
        let mut fresh_client = ComposerDraftSyncEngine::new("client-new").expect("new");
        let tombstone = SyncedComposerDraftRecord {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: e.clone(),
            thread_id: t,
            updated_at_ms: 5_000,
            origin_client_id: TrimmedNonEmptyString::new("other-device").expect("origin"),
            deleted_at_ms: Some(5_000),
            deleted_reason: Some(SyncedComposerDraftDeleteReason::Executed),
            promoted_to: OptionalNullable::Absent,
            payload: None,
            extra: ExtraFields::default(),
        };
        let operable = BTreeSet::from([e.clone()]);
        fresh_client.apply_environment_state(
            &e,
            &BTreeMap::from([(key.clone(), tombstone.clone())]),
            &operable,
            5_100,
        );

        // Async cache hydration completes AFTER server snapshot with stale draft (t=1000).
        let hydrated =
            poll_ready(fresh_client.hydrate_from_cache(&e, &cache, 5_200)).expect("hydrate");
        assert_eq!(hydrated.superseded, vec![tombstone.clone()]);
        assert_eq!(fresh_client.get_record(&e, &key), Some(&tombstone));
        assert!(
            fresh_client.pending_tombstones().is_empty(),
            "already-acknowledged server tombstone must not be falsely re-marked dirty"
        );
        assert!(
            fresh_client.pending_uploads_for_draft(&e, &key).is_empty(),
            "pending uploads for tombstoned drafts must not be resurrected"
        );
    }

    #[test]
    fn remote_deletion_clears_pending_uploads_preventing_reattachment_on_recreate() {
        let e = env("env-del-up");
        let t = thread("thread-del-up");
        let key = SyncedComposerDraftKey::new_thread("up-key").expect("key");
        let operable = BTreeSet::from([e.clone()]);

        let mut engine = ComposerDraftSyncEngine::new("client-a").expect("engine");
        engine.record_local_edit(LocalDraftEdit {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: e.clone(),
            thread_id: t.clone(),
            payload: new_payload(&e, &t, "up-key", "original"),
            now_ms: 1_000,
        });
        engine.register_pending_upload(
            key.clone(),
            PendingAttachmentUpload {
                local_id: TrimmedNonEmptyString::new("up-1").expect("id"),
                kind: SyncedComposerDraftAttachmentType::Image,
                name: TrimmedNonEmptyString::new("a.png").expect("name"),
                mime_type: TrimmedNonEmptyString::new("image/png").expect("mime"),
                size_bytes: 256,
                environment_id: e.clone(),
                status: PendingUploadStatus::Uploading,
            },
        );

        // Receive winning remote tombstone.
        let remote_tomb = SyncedComposerDraftRecord {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: e.clone(),
            thread_id: t.clone(),
            updated_at_ms: 2_000,
            origin_client_id: TrimmedNonEmptyString::new("client-b").expect("origin"),
            deleted_at_ms: Some(2_000),
            deleted_reason: Some(SyncedComposerDraftDeleteReason::Deleted),
            promoted_to: OptionalNullable::Absent,
            payload: None,
            extra: ExtraFields::default(),
        };
        engine.apply_environment_state(
            &e,
            &BTreeMap::from([(key.clone(), remote_tomb)]),
            &operable,
            2_100,
        );
        assert!(engine.pending_uploads_for_draft(&e, &key).is_empty());

        // Recreate draft with the same key and attempt to complete the old upload.
        engine.record_local_edit(LocalDraftEdit {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: e.clone(),
            thread_id: t,
            payload: new_payload(&e, &thread("thread-del-up"), "up-key", "replacement"),
            now_ms: 3_000,
        });
        let attached = engine.complete_pending_upload(
            &e,
            &key,
            "up-1",
            TrimmedNonEmptyString::new("srv-att-1").expect("att"),
            3_100,
        );
        assert!(attached.is_none());
        let rec = engine.get_record(&e, &key).expect("replacement exists");
        assert!(rec.payload.as_ref().expect("payload").attachments.is_empty());
    }

    #[test]
    fn local_edit_supersedes_in_flight_deferred_launch() {
        let e = env("env-launch");
        let t = thread("thread-launch");
        let key = SyncedComposerDraftKey::new_thread("launch-1").expect("key");
        let mut engine = ComposerDraftSyncEngine::new("client-local").expect("engine");

        engine.record_local_edit(LocalDraftEdit {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: e.clone(),
            thread_id: t.clone(),
            payload: new_payload(&e, &t, "launch-1", "v1"),
            now_ms: 1_000,
        });
        engine.begin_deferred_launch(DeferredLaunchState {
            draft_key: key.clone(),
            environment_id: e.clone(),
            thread_id: t.clone(),
            promoted_to: ScopedThreadRef {
                environment_id: e.clone(),
                thread_id: thread("thread-dest"),
            },
            max_updated_at_ms: 1_000,
            origin_client_id: Some("client-local".to_owned()),
            superseded: false,
        });
        assert!(!engine.is_deferred_launch_superseded(&key));

        engine.record_local_edit(LocalDraftEdit {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: e.clone(),
            thread_id: t,
            payload: new_payload(&e, &thread("thread-launch"), "launch-1", "v2"),
            now_ms: 1_001,
        });
        assert!(engine.is_deferred_launch_superseded(&key));
    }

    #[test]
    fn promotion_redirect_respects_environment_ownership() {
        let env_a = env("env-a");
        let env_b = env("env-b");
        let thread_a = thread("thread-a");
        let thread_b = thread("thread-b");
        let key = SyncedComposerDraftKey::new_thread("shared-new").expect("key");
        let operable = BTreeSet::from([env_a.clone(), env_b.clone()]);

        let mut engine = ComposerDraftSyncEngine::new("client-a").expect("engine");
        // Environment A owns active draft `new:shared-new`.
        engine.record_local_edit(LocalDraftEdit {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: env_a.clone(),
            thread_id: thread_a,
            payload: new_payload(&env_a, &thread("thread-a"), "shared-new", "owned by A"),
            now_ms: 1_000,
        });

        // Environment B receives an executed tombstone for `new:shared-new`.
        let env_b_exec = SyncedComposerDraftRecord {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: env_b.clone(),
            thread_id: thread_b.clone(),
            updated_at_ms: 2_000,
            origin_client_id: TrimmedNonEmptyString::new("client-b").expect("origin"),
            deleted_at_ms: Some(2_000),
            deleted_reason: Some(SyncedComposerDraftDeleteReason::Executed),
            promoted_to: OptionalNullable::Value(ScopedThreadRef {
                environment_id: env_b.clone(),
                thread_id: thread("promoted-on-b"),
            }),
            payload: None,
            extra: ExtraFields::default(),
        };
        let step = engine.apply_environment_state(
            &env_b,
            &BTreeMap::from([(key.clone(), env_b_exec)]),
            &operable,
            2_100,
        );
        assert!(step.remote_updates.is_empty());
        assert_eq!(
            engine.promoted_redirect(&key),
            None,
            "non-owning environment must not install a promotion redirect over env A's active draft"
        );
    }

    #[test]
    fn acknowledged_tombstone_does_not_become_pending_after_cache_restart() {
        let e = env("env-ack");
        let t = thread("thread-ack");
        let key = SyncedComposerDraftKey::new_thread("ack-del").expect("key");
        let operable = BTreeSet::from([e.clone()]);
        let cache = MemoryCacheStore::new();

        let mut engine1 = ComposerDraftSyncEngine::new("client-1").expect("e1");
        let outcome = engine1.record_local_tombstone(
            LocalDraftTombstone {
                draft_key: key.clone(),
                kind: SyncedComposerDraftKind::New,
                environment_id: e.clone(),
                thread_id: t,
                reason: SyncedComposerDraftDeleteReason::Deleted,
                promoted_to: None,
                now_ms: 5_000,
            },
            &operable,
        );
        let tomb = outcome.record;
        engine1.acknowledge_sync_result(
            &e,
            std::slice::from_ref(&tomb),
            std::slice::from_ref(&tomb),
            5_100,
        );
        assert!(engine1.pending_tombstones().is_empty());
        poll_ready(engine1.persist_to_cache(&e, &cache, 5_200)).expect("persist");

        let mut engine2 = ComposerDraftSyncEngine::new("client-1").expect("e2");
        let hydrated =
            poll_ready(engine2.hydrate_from_cache(&e, &cache, 5_300)).expect("hydrate");
        assert!(!hydrated.has_pending_outbound);
        assert!(engine2.pending_tombstones().is_empty());
        assert!(engine2.take_pending_outbound(&operable).is_empty());
    }

    #[test]
    fn canonical_json_and_payload_bytes_match_javascript_number_formatting() {
        assert_eq!(
            canonical_json_value(&serde_json::json!({ "x": 1.0 })),
            r#"{"x":1}"#
        );
        assert_eq!(
            canonical_json_value(&serde_json::json!({ "x": -0.0 })),
            r#"{"x":0}"#
        );
        assert_eq!(
            canonical_json_value(&serde_json::json!(1e20)),
            "100000000000000000000"
        );
        assert_eq!(canonical_json_value(&serde_json::json!(1e21)), "1e+21");
        assert_eq!(canonical_json_value(&serde_json::json!(1e-6)), "0.000001");
        assert_eq!(canonical_json_value(&serde_json::json!(1e-7)), "1e-7");
        assert_eq!(canonical_json_value(&serde_json::json!(1.5e-7)), "1.5e-7");

        let e = env("env-num");
        let t = thread("thread-num");
        let key = SyncedComposerDraftKey::new_thread("num-tie").expect("key");
        let ctx_one: canicode_protocol::composer_draft::OrchestrationMessageContext =
            serde_json::from_value(serde_json::json!({
                "version": 1,
                "records": [{
                    "version": 1,
                    "contextId": "ctx-1",
                    "label": "num",
                    "kind": "custom-metric",
                    "payload": { "x": 1.0 }
                }]
            }))
            .expect("valid context 1.0");
        assert_eq!(ctx_one.records.len(), 1);
        let ctx_one_point_one: canicode_protocol::composer_draft::OrchestrationMessageContext =
            serde_json::from_value(serde_json::json!({
                "version": 1,
                "records": [{
                    "version": 1,
                    "contextId": "ctx-1",
                    "label": "num",
                    "kind": "custom-metric",
                    "payload": { "x": 1.1 }
                }]
            }))
            .expect("valid context 1.1");
        assert_eq!(ctx_one_point_one.records.len(), 1);
        let mut p1 = new_payload(&e, &t, "num-tie", "same");
        p1.context = Some(ctx_one);
        let mut p2 = new_payload(&e, &t, "num-tie", "same");
        p2.context = Some(ctx_one_point_one);

        // JS serializes `1.0` as `1`, so `{"x":1}` (`}` = 0x7D) beats `{"x":1.1}` (`.` = 0x2E).
        assert_eq!(payload_utf8_bytes(&p1) + 2, payload_utf8_bytes(&p2));

        let rec_one = SyncedComposerDraftRecord {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: e.clone(),
            thread_id: t.clone(),
            updated_at_ms: 9_000,
            origin_client_id: TrimmedNonEmptyString::new("same-origin").expect("origin"),
            deleted_at_ms: None,
            deleted_reason: None,
            promoted_to: OptionalNullable::Absent,
            payload: Some(p1),
            extra: ExtraFields::default(),
        };
        let rec_one_point_one = SyncedComposerDraftRecord {
            payload: Some(p2),
            ..rec_one.clone()
        };
        assert_eq!(
            compare_draft_records(&rec_one, &rec_one_point_one),
            Ordering::Greater
        );
        assert_eq!(
            canicode_protocol::composer_draft::compare_composer_draft_records(
                &rec_one,
                &rec_one_point_one,
            ),
            Ordering::Greater
        );
    }

    #[test]
    fn late_cache_hydration_never_reattaches_stale_upload_to_recreated_draft() {
        let e = env("env-late-up");
        let t = thread("thread-late-up");
        let key = SyncedComposerDraftKey::new_thread("recreate-1").expect("key");
        let operable = BTreeSet::from([e.clone()]);
        let cache = MemoryCacheStore::new();

        // Persist active draft + pending upload at t=1000.
        let mut cached_engine = ComposerDraftSyncEngine::new("client-1").expect("e1");
        cached_engine.record_local_edit(LocalDraftEdit {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: e.clone(),
            thread_id: t.clone(),
            payload: new_payload(&e, &t, "recreate-1", "old"),
            now_ms: 1_000,
        });
        cached_engine.register_pending_upload(
            key.clone(),
            PendingAttachmentUpload {
                local_id: TrimmedNonEmptyString::new("up-old").expect("id"),
                kind: SyncedComposerDraftAttachmentType::Image,
                name: TrimmedNonEmptyString::new("old.png").expect("name"),
                mime_type: TrimmedNonEmptyString::new("image/png").expect("mime"),
                size_bytes: 128,
                environment_id: e.clone(),
                status: PendingUploadStatus::Uploading,
            },
        );
        poll_ready(cached_engine.persist_to_cache(&e, &cache, 1_100)).expect("persist");

        // Live engine receives remote delete at t=2000, then recreates draft at t=3000.
        let mut live = ComposerDraftSyncEngine::new("client-1").expect("live");
        let remote_del = SyncedComposerDraftRecord {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: e.clone(),
            thread_id: t.clone(),
            updated_at_ms: 2_000,
            origin_client_id: TrimmedNonEmptyString::new("client-2").expect("origin"),
            deleted_at_ms: Some(2_000),
            deleted_reason: Some(SyncedComposerDraftDeleteReason::Deleted),
            promoted_to: OptionalNullable::Absent,
            payload: None,
            extra: ExtraFields::default(),
        };
        live.apply_environment_state(
            &e,
            &BTreeMap::from([(key.clone(), remote_del)]),
            &operable,
            2_100,
        );
        live.record_local_edit(LocalDraftEdit {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: e.clone(),
            thread_id: t,
            payload: new_payload(&e, &thread("thread-late-up"), "recreate-1", "replacement"),
            now_ms: 3_000,
        });

        // Late cache hydration with stale t=1000 snapshot must NOT restore up-old.
        poll_ready(live.hydrate_from_cache(&e, &cache, 3_100)).expect("hydrate");
        assert!(live.pending_uploads_for_draft(&e, &key).is_empty());
        assert!(
            live.complete_pending_upload(
                &e,
                &key,
                "up-old",
                TrimmedNonEmptyString::new("srv-att").expect("att"),
                3_200,
            )
            .is_none()
        );
    }

    #[test]
    fn promotion_ownership_is_independent_of_arrival_order() {
        let env_a = env("env-order-a");
        let env_b = env("env-order-b");
        let key = SyncedComposerDraftKey::new_thread("order-key").expect("key");
        let operable = BTreeSet::from([env_a.clone(), env_b.clone()]);

        let mut engine = ComposerDraftSyncEngine::new("client-a").expect("engine");
        // Env B executed tombstone arrives FIRST.
        let env_b_exec = SyncedComposerDraftRecord {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: env_b.clone(),
            thread_id: thread("thread-b"),
            updated_at_ms: 1_000,
            origin_client_id: TrimmedNonEmptyString::new("client-b").expect("origin"),
            deleted_at_ms: Some(1_000),
            deleted_reason: Some(SyncedComposerDraftDeleteReason::Executed),
            promoted_to: OptionalNullable::Value(ScopedThreadRef {
                environment_id: env_b.clone(),
                thread_id: thread("promoted-b"),
            }),
            payload: None,
            extra: ExtraFields::default(),
        };
        engine.apply_environment_state(
            &env_b,
            &BTreeMap::from([(key.clone(), env_b_exec)]),
            &operable,
            1_100,
        );
        assert!(engine.promoted_redirect(&key).is_some());

        // Env A then becomes the active owner of `new:order-key`.
        engine.record_local_edit(LocalDraftEdit {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: env_a.clone(),
            thread_id: thread("thread-a"),
            payload: new_payload(&env_a, &thread("thread-a"), "order-key", "active on A"),
            now_ms: 2_000,
        });
        assert_eq!(engine.promoted_redirect(&key), None);
    }

    #[test]
    fn late_hydration_does_not_overwrite_stale_live_server_snapshot_and_replays_tombstone() {
        let e = env("env-stale-srv");
        let t = thread("thread-stale-srv");
        let key = SyncedComposerDraftKey::new_thread("replay-del").expect("key");
        let operable = BTreeSet::from([e.clone()]);
        let cache = MemoryCacheStore::new();

        // Client 1 acknowledges tombstone at t=5000 and persists.
        let mut c1 = ComposerDraftSyncEngine::new("client-1").expect("c1");
        let tomb = c1
            .record_local_tombstone(
                LocalDraftTombstone {
                    draft_key: key.clone(),
                    kind: SyncedComposerDraftKind::New,
                    environment_id: e.clone(),
                    thread_id: t.clone(),
                    reason: SyncedComposerDraftDeleteReason::Deleted,
                    promoted_to: None,
                    now_ms: 5_000,
                },
                &operable,
            )
            .record;
        c1.acknowledge_sync_result(
            &e,
            std::slice::from_ref(&tomb),
            std::slice::from_ref(&tomb),
            5_100,
        );
        poll_ready(c1.persist_to_cache(&e, &cache, 5_200)).expect("persist");

        // Restarted client receives stale server snapshot (active at t=1000) BEFORE cache hydrates.
        let mut c2 = ComposerDraftSyncEngine::new("client-1").expect("c2");
        let stale_server_active = SyncedComposerDraftRecord {
            draft_key: key.clone(),
            kind: SyncedComposerDraftKind::New,
            environment_id: e.clone(),
            thread_id: t.clone(),
            updated_at_ms: 1_000,
            origin_client_id: TrimmedNonEmptyString::new("client-1").expect("origin"),
            deleted_at_ms: None,
            deleted_reason: None,
            promoted_to: OptionalNullable::Absent,
            payload: Some(new_payload(&e, &t, "replay-del", "stale active")),
            extra: ExtraFields::default(),
        };
        c2.apply_environment_state(
            &e,
            &BTreeMap::from([(key.clone(), stale_server_active)]),
            &operable,
            5_300,
        );

        // Late hydration must NOT overwrite live server knowledge with cached known_records.
        let hydrated = poll_ready(c2.hydrate_from_cache(&e, &cache, 5_400)).expect("hydrate");
        assert!(hydrated.has_pending_outbound);
        assert_eq!(c2.collect_outbound_for_environment(&e), vec![tomb.clone()]);
        assert_eq!(c2.take_pending_outbound(&operable)[&e], vec![tomb]);
    }

    #[test]
    fn interrupted_outbound_write_preserves_retry_queue_across_restart() {
        let e = env("env-retry");
        let t = thread("thread-retry");
        let key = SyncedComposerDraftKey::new_thread("retry-del").expect("key");
        let offline = BTreeSet::new();
        let operable = BTreeSet::from([e.clone()]);
        let cache = MemoryCacheStore::new();

        let mut c1 = ComposerDraftSyncEngine::new("client-1").expect("c1");
        let tomb = c1
            .record_local_tombstone(
                LocalDraftTombstone {
                    draft_key: key.clone(),
                    kind: SyncedComposerDraftKind::New,
                    environment_id: e.clone(),
                    thread_id: t,
                    reason: SyncedComposerDraftDeleteReason::Deleted,
                    promoted_to: None,
                    now_ms: 4_000,
                },
                &offline,
            )
            .record;
        // Drain outbound to send, then persist before server acknowledges (interrupted upload).
        let drained = c1.take_pending_outbound(&operable);
        assert_eq!(drained[&e], vec![tomb.clone()]);
        poll_ready(c1.persist_to_cache(&e, &cache, 4_100)).expect("persist");

        // Restart into fresh engine: retry queue must still be populated!
        let mut c2 = ComposerDraftSyncEngine::new("client-1").expect("c2");
        let hydrated = poll_ready(c2.hydrate_from_cache(&e, &cache, 4_200)).expect("hydrate");
        assert!(hydrated.has_pending_outbound);
        assert_eq!(c2.pending_tombstones(), vec![tomb.clone()]);
        assert_eq!(c2.take_pending_outbound(&operable)[&e], vec![tomb]);
    }
}
