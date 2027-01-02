//! Single-writer projections. Network tasks hold only an ingress for their current subscription.
use std::{
    collections::{HashMap, HashSet},
    fmt,
    sync::Arc,
    time::Duration,
};

use arc_swap::ArcSwap;
use async_channel::{Receiver, Sender};
use canicode_protocol::{
    environment::{
        EnvironmentOrchestrationShellSnapshotQuery,
        EnvironmentOrchestrationThreadBoundedSnapshotQuery,
        EnvironmentOrchestrationThreadHistoryQuery, ThreadHistoryView,
    },
    orchestration::{
        OrchestrationV2ProjectedTurnItem as Item, OrchestrationV2ShellThreadStatus as Status,
        OrchestrationV2SubscribeShellInput, OrchestrationV2SubscribeThreadInput,
        OrchestrationV2ThreadBoundedSnapshot, OrchestrationV2ThreadHistoryPage as HistoryPage,
        OrchestrationV2ThreadShell as Shell, ProjectedTurnItemVisibility,
        ThreadRelationshipToParent, ThreadSettledOverride,
    },
    primitives::{EnvironmentId, ThreadId, TrimmedNonEmptyString, TurnItemId},
};
use imbl::Vector;
use indexmap::IndexMap;
use serde::{
    Deserialize,
    de::{IgnoredAny, SeqAccess, Visitor},
};
use thiserror::Error;

use crate::perf_metrics::probe;

#[derive(Debug, Error)]
pub enum ProjectionError {
    #[error("transfer exceeds row or byte limit")]
    Limit,
    #[error("stale snapshot, history cursor or incompatible ancestry")]
    Stale,
    #[error(transparent)]
    Decode(#[from] serde_json::Error),
}

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub limit: usize,
    pub max_bytes: usize,
}

// Probe the wire arrays without expanding the compact ID table or allocating records.
struct Count(usize);
impl<'de> Deserialize<'de> for Count {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Counter;
        impl<'de> Visitor<'de> for Counter {
            type Value = Count;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an array of rows")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Count, A::Error> {
                let mut n = 0;
                while seq.next_element::<IgnoredAny>()?.is_some() {
                    n += 1;
                }
                Ok(Count(n))
            }
        }
        d.deserialize_seq(Counter)
    }
}

impl Limits {
    pub const RUNNING: Self = Self {
        limit: 75,
        max_bytes: 310_000,
    };
    pub const FINISHED: Self = Self {
        limit: 151,
        max_bytes: 420_000,
    };
    pub const HISTORY: Self = Self {
        limit: 845,
        max_bytes: 1_250_000,
    };
    pub const WORK: Self = Self {
        limit: 150,
        max_bytes: 205_000,
    };
    pub const SHELL: Self = Self {
        limit: 27,
        max_bytes: 55_000,
    };
    pub const JUMP: Self = Self {
        limit: 4_000,
        max_bytes: 8 * 1_048_576,
    };

    fn preflight<T: for<'a> Deserialize<'a>>(
        self,
        bytes: &[u8],
        count: impl FnOnce(T) -> usize,
    ) -> Result<(), ProjectionError> {
        if bytes.len() > self.max_bytes || count(serde_json::from_slice(bytes)?) > self.limit {
            return Err(ProjectionError::Limit);
        }
        Ok(())
    }

    pub fn snapshot(
        self,
        bytes: &[u8],
    ) -> Result<OrchestrationV2ThreadBoundedSnapshot, ProjectionError> {
        #[derive(Deserialize)]
        struct Envelope {
            projection: Rows,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Rows {
            visible_turn_items: Count,
            turn_items: Count,
        }
        self.preflight(bytes, |e: Envelope| {
            e.projection
                .visible_turn_items
                .0
                .max(e.projection.turn_items.0)
        })?;
        Ok(serde_json::from_slice(bytes)?)
    }

    pub fn history(self, bytes: &[u8]) -> Result<HistoryPage, ProjectionError> {
        #[derive(Deserialize)]
        struct Rows {
            items: Count,
        }
        self.preflight(bytes, |r: Rows| r.items.0)?;
        Ok(serde_json::from_slice(bytes)?)
    }

    pub fn shell(self, bytes: &[u8], now_ms: i128) -> Result<InitialShell, ProjectionError> {
        #[derive(Deserialize)]
        struct Rows {
            threads: Count,
        }
        self.preflight(bytes, |r: Rows| r.threads.0)?;
        let mut shell: InitialShell = serde_json::from_slice(bytes)?;
        trim_shell(&mut shell.threads, now_ms);
        Ok(shell)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitialShell {
    pub snapshot_sequence: u64,
    pub threads: Vec<Shell>,
    pub project_identities: Option<String>,
    pub projects: Vec<canicode_protocol::orchestration::OrchestrationProjectShell>,
    pub older_settled: Option<serde_json::Value>,
}

fn trim_shell(threads: &mut Vec<Shell>, now: i128) {
    threads.retain(|t| t.archived_at.is_none());
    let mut ancestors = HashSet::new();
    let mut times = Vec::new();
    let child =
        |t: &Shell| t.lineage.relationship_to_parent == Some(ThreadRelationshipToParent::Subagent);
    for t in threads.iter() {
        if child(t) || t.lineage.side_chat == Some(true) || t.lineage.workflow_step == Some(true) {
            ancestors.extend(t.lineage.parent_thread_id.iter().cloned());
            ancestors.insert(t.lineage.root_thread_id.clone());
        } else if t.settled_override == Some(ThreadSettledOverride::Settled)
            && let Some(at) = &t.settled_at
        {
            times.push(at.utc_ms());
        }
    }
    let cutoff = (times.len() >= 25).then(|| *times.select_nth_unstable_by(24, |a, b| b.cmp(a)).1);
    threads.retain(|t| {
        let present = |name| t.extra.get(name).is_some_and(|v| !v.is_null());
        if matches!(
            t.status,
            Status::Queued
                | Status::Preparing
                | Status::Starting
                | Status::Running
                | Status::Waiting
                | Status::Interrupting
        ) || t.pending_runtime_request.is_some()
            || !t.pending_background_tasks.is_empty()
            || present("activityRunStatus")
            || ancestors.contains(&t.id)
        {
            return true;
        }
        if child(t) {
            return false;
        }
        t.settled_override != Some(ThreadSettledOverride::Settled)
            || !t
                .settled_at
                .as_ref()
                .zip(cutoff)
                .is_some_and(|(at, cut)| at.utc_ms() < cut)
            || present("pinnedAt")
            || present("delegatedFrom")
            || t.extra
                .get("snoozedUntil")
                .and_then(|v| v.as_str())
                .and_then(|s| canicode_protocol::primitives::IsoDateTime::new(s).ok())
                .is_some_and(|at| at.utc_ms() > now)
    });
}

pub fn shell_query(after: Option<u64>) -> EnvironmentOrchestrationShellSnapshotQuery {
    EnvironmentOrchestrationShellSnapshotQuery {
        omit_idle_subagents: Some("1".into()),
        omit_older_settled: Some("1".into()),
        resume_from: after.map(|s| s.to_string()),
    }
}

pub fn bounded_query() -> EnvironmentOrchestrationThreadBoundedSnapshotQuery {
    EnvironmentOrchestrationThreadBoundedSnapshotQuery {
        compact_turn_items: Some("1".into()),
        dedupe_bodies: Some("1".into()),
        compact_ids: Some("1".into()),
        defer_work: Some("1".into()),
    }
}

pub fn shell_subscription(
    after: Option<u64>,
    identities: Option<String>,
) -> OrchestrationV2SubscribeShellInput {
    OrchestrationV2SubscribeShellInput {
        after_sequence: after,
        http_snapshot_fallback: Some(true),
        known_project_identities: identities,
        request_completion_marker: Some(true),
        omit_idle_subagents: Some(true),
        omit_older_settled: Some(true),
    }
}

pub fn thread_subscription(
    thread_id: ThreadId,
    after: Option<u64>,
) -> OrchestrationV2SubscribeThreadInput {
    OrchestrationV2SubscribeThreadInput {
        thread_id,
        after_sequence: after,
        request_completion_marker: Some(true),
        accept_bounded_snapshot: Some(true),
        accept_deferred_work: Some(true),
        accept_compact_turn_items: Some(true),
        accept_deduped_bodies: Some(true),
        accept_compact_ids: Some(true),
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
pub struct RowKey {
    pub source: ThreadId,
    pub item: TurnItemId,
}

impl From<&Item> for RowKey {
    fn from(row: &Item) -> Self {
        Self {
            source: row.source_thread_id.clone(),
            item: row.source_item_id.clone(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ThreadHistoryGap {
    pub cursor: TrimmedNonEmptyString,
    pub seam: RowKey,
    pub ordinal: u64,
    /// None denotes the open stretch above the first loaded row.
    pub after_ordinal: Option<u64>,
}

#[derive(Default, Debug)]
pub struct Continuation {
    pages: usize,
    items: usize,
    bytes: usize,
}

impl Continuation {
    pub fn next_limits(&self, mut limits: Limits) -> Option<Limits> {
        limits.limit = limits
            .limit
            .min(Limits::JUMP.limit.saturating_sub(self.items));
        limits.max_bytes = limits
            .max_bytes
            .min(Limits::JUMP.max_bytes.saturating_sub(self.bytes));
        (self.pages < 16 && limits.limit > 0 && limits.max_bytes > 0).then_some(limits)
    }

    pub fn advance(&mut self, page: &HistoryPage, bytes: usize) -> bool {
        self.pages = self.pages.saturating_add(1);
        self.items = self.items.saturating_add(page.items.len());
        self.bytes = self.bytes.saturating_add(bytes);
        page.detached != Some(true)
            && page.has_more_history
            && page.next_cursor.is_some()
            && self.next_limits(Limits::HISTORY).is_some()
            && (page.has_earlier_user_message == Some(true)
                || !page.items.iter().any(|r| {
                    let field = |key| r.item.fields.get(key).and_then(|v| v.as_str());
                    r.item.kind == "notification"
                        || (r.item.kind == "user_message"
                            && (field("createdBy") == Some("user")
                                || !matches!(
                                    field("inputIntent"),
                                    Some("steer" | "promoted_queued_to_steer")
                                )))
                }))
    }
}

#[derive(Clone, Default, Debug)]
pub struct History {
    pub cursor: Option<TrimmedNonEmptyString>,
    pub gaps: Vec<ThreadHistoryGap>,
    pub fork_ancestry: bool,
    top: Option<(RowKey, u64)>,
    hidden: Arc<HashSet<TurnItemId>>,
    rolled_back: Arc<HashSet<String>>,
}

impl History {
    pub fn query(
        &self,
        cursor: TrimmedNonEmptyString,
        through_entry_id: Option<TrimmedNonEmptyString>,
        view: ThreadHistoryView,
        renders_gaps: bool,
    ) -> EnvironmentOrchestrationThreadHistoryQuery {
        let work = view == ThreadHistoryView::Work;
        let detach = renders_gaps && through_entry_id.is_some() && !self.fork_ancestry && !work;
        EnvironmentOrchestrationThreadHistoryQuery {
            cursor,
            through_entry_id,
            view: Some(view),
            compact_ids: Some("1".into()),
            defer_work: (!work).then(|| "1".into()),
            detach: detach.then(|| "1".into()),
        }
    }

    fn advance(&mut self, request: &TrimmedNonEmptyString, page: &HistoryPage) {
        let next = page.next_cursor.as_ref().filter(|_| page.has_more_history);
        let range = || {
            page.items
                .iter()
                .filter(|r| r.item.kind != "run_interrupt_request")
        };
        let first = range().next();
        let last = range().next_back();
        if self.fork_ancestry {
            self.cursor = next.cloned();
            if let Some(first) = first {
                self.top = Some(seam(first));
            }
            return;
        }
        let top = self
            .cursor
            .clone()
            .zip(self.top.clone())
            .map(|(cursor, (seam, ordinal))| ThreadHistoryGap {
                cursor,
                seam,
                ordinal,
                after_ordinal: None,
            });
        if top.is_none() && self.cursor.as_ref() == Some(request) {
            self.cursor = next.cloned();
            self.top = first.map(seam);
        }
        for gap in top.into_iter().chain(std::mem::take(&mut self.gaps)) {
            let requested = &gap.cursor == request && page.detached != Some(true);
            let start = next.is_none()
                || first.is_some_and(|r| Some(r.item.base.ordinal) <= gap.after_ordinal);
            let end = requested || last.is_some_and(|r| r.item.base.ordinal >= gap.ordinal);
            let inside = |r: &&Item| {
                Some(r.item.base.ordinal) > gap.after_ordinal && r.item.base.ordinal < gap.ordinal
            };
            let from = range().find(inside);
            if gap.after_ordinal.is_none() {
                if next.is_none() || requested || from.is_some() {
                    self.cursor = next.cloned();
                    self.top = next.and_then(|_| from.map(seam).or_else(|| self.top.take()));
                }
            } else if let Some(row) = from {
                if !start && let Some(cursor) = next {
                    self.gaps.push(ThreadHistoryGap {
                        cursor: cursor.clone(),
                        seam: row.into(),
                        ordinal: row.item.base.ordinal,
                        after_ordinal: gap.after_ordinal,
                    });
                }
            } else if !start || !end {
                let mut keep = gap.clone();
                if requested && let Some(cursor) = next {
                    keep.cursor = cursor.clone();
                }
                self.gaps.push(keep);
            }
            if !end && let Some(row) = range().rfind(inside) {
                self.gaps.push(ThreadHistoryGap {
                    after_ordinal: Some(row.item.base.ordinal),
                    ..gap
                });
            }
        }
    }
}

fn seam(row: &Item) -> (RowKey, u64) {
    (row.into(), row.item.base.ordinal)
}

#[derive(Clone)]
pub struct Snapshot<Entity> {
    pub sequence: u64,
    pub rows: Vector<Arc<Entity>>,
    pub history: Arc<History>,
}

pub struct Reader<T>(Arc<ArcSwap<Snapshot<T>>>);
impl<T> Reader<T> {
    pub fn load(&self) -> Arc<Snapshot<T>> {
        self.0.load_full()
    }
}

pub enum Change<K, T> {
    Put(Arc<T>),
    Remove(K),
}

type Delta<K, T> = (u64, u64, Change<K, T>);

pub struct Ingress<K, T>(Sender<Delta<K, T>>);
impl<K, T> Ingress<K, T> {
    /// A closed channel invalidates the entire subscription, including all its old senders.
    pub fn submit(&self, sequence: u64, change: Change<K, T>) -> bool {
        self.submit_after(sequence.saturating_sub(1), sequence, change)
    }

    /// Only for a coalesced stream that certifies full coverage of `(after, sequence]`.
    pub fn submit_after(&self, after: u64, sequence: u64, change: Change<K, T>) -> bool {
        if self.0.try_send((after, sequence, change)).is_err() {
            self.0.close();
            return false;
        }
        true
    }
}

pub struct Projection<EntityId, Entity> {
    entities: IndexMap<EntityId, Arc<Entity>>,
    published: Arc<ArcSwap<Snapshot<Entity>>>,
    receiver: Receiver<Delta<EntityId, Entity>>,
    key: fn(&Entity) -> EntityId,
    limit: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Drain {
    Applied(usize),
    ResumeAfter(u64),
}

impl<K: Eq + std::hash::Hash, T> Projection<K, T> {
    fn new(key: fn(&T) -> K, limit: usize) -> Self {
        let snapshot = Snapshot {
            sequence: 0,
            rows: Vector::new(),
            history: Arc::default(),
        };
        Self {
            entities: IndexMap::new(),
            published: Arc::new(ArcSwap::from_pointee(snapshot)),
            receiver: async_channel::bounded(256).1,
            key,
            limit,
        }
    }

    pub fn reader(&self) -> Reader<T> {
        Reader(self.published.clone())
    }

    pub fn resume(&mut self) -> (u64, Ingress<K, T>) {
        self.receiver.close();
        let (tx, rx) = async_channel::bounded(256);
        self.receiver = rx;
        (self.published.load().sequence, Ingress(tx))
    }

    fn install(
        &mut self,
        sequence: u64,
        entities: IndexMap<K, Arc<T>>,
        history: History,
    ) -> Result<(), ProjectionError> {
        if entities.len() > self.limit {
            return Err(ProjectionError::Limit);
        }
        if sequence < self.published.load().sequence {
            return Err(ProjectionError::Stale);
        }
        let rows = entities.values().cloned().collect();
        self.entities = entities;
        self.published.store(Arc::new(Snapshot {
            sequence,
            rows,
            history: Arc::new(history),
        }));
        Ok(())
    }

    pub fn drain(&mut self) -> Drain {
        let current = self.published.load_full();
        let mut sequence = current.sequence;
        let mut rows = current.rows.clone(); // persistent vector: only the touched branch is copied
        let mut applied = 0;
        for _ in 0..256 {
            if self.receiver.is_closed() {
                break;
            }
            let Ok((after, seq, change)) = self.receiver.try_recv() else {
                break;
            };
            if seq <= sequence {
                continue;
            }
            if after != sequence {
                self.receiver.close();
                break;
            }
            match change {
                Change::Put(row) => {
                    let key = (self.key)(&row);
                    if let Some(i) = self.entities.get_index_of(&key) {
                        rows.set(i, row.clone());
                    } else if rows.len() < self.limit {
                        rows.push_back(row.clone());
                    } else {
                        self.receiver.close();
                        break;
                    }
                    self.entities.insert(key, row);
                }
                Change::Remove(key) => {
                    if let Some((i, _, _)) = self.entities.shift_remove_full(&key) {
                        rows.remove(i);
                    }
                }
            }
            sequence = seq;
            applied += 1;
        }
        if applied > 0 {
            self.published.store(Arc::new(Snapshot {
                sequence,
                rows,
                history: current.history.clone(),
            }));
        }
        if self.receiver.is_closed() {
            probe!("resume_after", sequence);
            Drain::ResumeAfter(sequence)
        } else {
            Drain::Applied(applied)
        }
    }
}

pub struct ShellMetadata {
    pub project_identities: Option<String>,
    pub projects: Vec<canicode_protocol::orchestration::OrchestrationProjectShell>,
    pub older_settled: Option<serde_json::Value>,
}

impl Projection<ThreadId, Shell> {
    pub fn open(
        &mut self,
        bytes: &[u8],
        limits: Limits,
        now_ms: i128,
    ) -> Result<ShellMetadata, ProjectionError> {
        let shell = limits.shell(bytes, now_ms)?;
        let entities = shell
            .threads
            .into_iter()
            .map(|row| (row.id.clone(), Arc::new(row)))
            .collect();
        self.install(shell.snapshot_sequence, entities, History::default())?;
        self.receiver.close();
        Ok(ShellMetadata {
            project_identities: shell.project_identities,
            projects: shell.projects,
            older_settled: shell.older_settled,
        })
    }
}

impl Projection<RowKey, Item> {
    pub fn open(&mut self, bytes: &[u8], limits: Limits) -> Result<(), ProjectionError> {
        let snapshot = limits.snapshot(bytes)?;
        let p = snapshot.projection;
        let hidden = p
            .turn_items
            .into_iter()
            .filter(|item| {
                !matches!(
                    item.kind.as_str(),
                    "run_interrupt_request" | "approval_request" | "user_input_request"
                )
            })
            .map(|item| item.base.id)
            .collect();
        let rolled_back = p
            .runs
            .iter()
            .filter(|run| run["status"] == "rolled_back")
            .filter_map(|run| run["id"].as_str().map(str::to_owned))
            .collect();
        let history = History {
            cursor: snapshot
                .history_cursor
                .filter(|_| snapshot.has_more_history),
            top: p
                .visible_turn_items
                .iter()
                .find(|r| r.item.kind != "run_interrupt_request")
                .map(seam),
            fork_ancestry: p.thread.forked_from.is_some()
                || p.thread.lineage.relationship_to_parent
                    == Some(ThreadRelationshipToParent::Fork)
                || p.visible_turn_items
                    .iter()
                    .any(|r| r.visibility == ProjectedTurnItemVisibility::Inherited),
            gaps: Vec::new(),
            hidden: Arc::new(hidden),
            rolled_back: Arc::new(rolled_back),
        };
        let entities = p
            .visible_turn_items
            .into_iter()
            .map(|r| (RowKey::from(&r), Arc::new(r)))
            .collect();
        self.install(snapshot.snapshot_sequence, entities, history)?;
        self.receiver.close();
        Ok(())
    }

    fn work_section(
        &self,
        request: &EnvironmentOrchestrationThreadHistoryQuery,
        page: HistoryPage,
    ) -> Result<IndexMap<RowKey, Arc<Item>>, ProjectionError> {
        let id = request
            .through_entry_id
            .as_ref()
            .ok_or(ProjectionError::Stale)?;
        let (start, key, anchor) = self
            .entities
            .iter()
            .enumerate()
            .find_map(|(i, (k, r))| {
                (k.item.as_str() == id.as_str()
                    && r.item.fields.get("deferredWork")?.get("cursor")?.as_str()?
                        == request.cursor.as_str())
                .then_some((i, k, r))
            })
            .ok_or(ProjectionError::Stale)?;
        let mut updated = (**anchor).clone();
        let deferred = updated
            .item
            .fields
            .get_mut("deferredWork")
            .ok_or(ProjectionError::Stale)?;
        let last = deferred["lastOrdinal"]
            .as_u64()
            .ok_or(ProjectionError::Stale)?;
        if let Some(cursor) = page.next_cursor {
            deferred["cursor"] = cursor.as_str().into();
        } else {
            updated.item.fields.remove("deferredWork");
        }
        let mut held = self.entities.iter();
        let mut merged: IndexMap<_, _> = held
            .by_ref()
            .take(start)
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        held.next();
        let mut section = vec![(key.clone(), Arc::new(updated))];
        let mut held = held.peekable();
        while held.peek().is_some_and(|(k, r)| {
            k.source == key.source
                && r.visibility != ProjectedTurnItemVisibility::Synthetic
                && r.item.base.ordinal <= last
        }) {
            if let Some((k, v)) = held.next() {
                section.push((k.clone(), v.clone()));
            }
        }
        for row in page.items {
            if row.source_thread_id == key.source
                && (anchor.item.base.ordinal..=last).contains(&row.item.base.ordinal)
            {
                let k = RowKey::from(&row);
                if !self.entities.contains_key(&k) {
                    section.push((k, Arc::new(row)));
                }
            }
        }
        section.sort_by_key(|(_, row)| row.item.base.ordinal);
        for (k, row) in section {
            merged.entry(k).or_insert(row);
        }
        merged.extend(held.map(|(k, v)| (k.clone(), v.clone())));
        Ok(merged)
    }

    pub fn merge(
        &mut self,
        request: &EnvironmentOrchestrationThreadHistoryQuery,
        bytes: &[u8],
        limits: Limits,
        continuation: &mut Continuation,
    ) -> Result<bool, ProjectionError> {
        let current = self.published.load_full();
        let mut history = (*current.history).clone();
        let work = request.view == Some(ThreadHistoryView::Work);
        if !work
            && history.cursor.as_ref() != Some(&request.cursor)
            && !history.gaps.iter().any(|g| g.cursor == request.cursor)
        {
            return Err(ProjectionError::Stale);
        }
        let mut page = continuation
            .next_limits(limits)
            .ok_or(ProjectionError::Limit)?
            .history(bytes)?;
        if (page.detached == Some(true)
            && (work || history.fork_ancestry || request.detach.as_deref() != Some("1")))
            || page.next_cursor.as_ref() == Some(&request.cursor)
        {
            return Err(ProjectionError::Stale);
        }
        let gap = history.gaps.iter().find(|g| g.cursor == request.cursor);
        let ordinal = !history.fork_ancestry && (page.detached == Some(true) || gap.is_some());
        if ordinal
            && page
                .items
                .iter()
                .any(|r| r.visibility == ProjectedTurnItemVisibility::Inherited)
        {
            return Err(ProjectionError::Stale);
        }
        let mut budget = Continuation { ..*continuation };
        let earlier = budget.advance(&page, bytes.len());
        let room = budget.next_limits(limits).is_some();
        let more = if work {
            room && page.next_cursor.is_some()
        } else if let Some(target) = &request.through_entry_id {
            room && page.detached != Some(true)
                && page.has_more_history
                && page.next_cursor.is_some()
                && !page.items.iter().any(|r| {
                    r.item.base.id.as_str() == target.as_str()
                        || r.item.fields.get("messageId").and_then(|v| v.as_str())
                            == Some(target.as_str())
                })
        } else {
            earlier
                && !gap.is_some_and(|g| {
                    page.items.iter().any(|r| {
                        r.item.kind != "run_interrupt_request"
                            && Some(r.item.base.ordinal) <= g.after_ordinal
                    })
                })
        };
        if !work {
            history.advance(&request.cursor, &page);
        }
        page.items.retain(|row| {
            row.visibility != ProjectedTurnItemVisibility::Local
                || self.entities.contains_key(&RowKey::from(row))
                || (!history.hidden.contains(&row.source_item_id)
                    && !row
                        .item
                        .base
                        .run_id
                        .as_ref()
                        .is_some_and(|id| history.rolled_back.contains(id.as_str())))
        });
        if work {
            let merged = self.work_section(request, page)?;
            self.install(current.sequence, merged, history)?;
            *continuation = budget;
            return Ok(more);
        }
        let mut merged = IndexMap::new();
        let mut held = self.entities.iter().peekable();
        let mut pending = Vec::new();
        for row in page.items {
            let key = RowKey::from(&row);
            if let Some(live) = self.entities.get(&key) {
                if ordinal || merged.contains_key(&key) {
                    continue;
                }
                while held.peek().is_some_and(|(k, _)| **k != key) {
                    if let Some((k, v)) = held.next() {
                        merged.insert(k.clone(), v.clone());
                    }
                }
                held.next();
                merged.extend(pending.drain(..));
                merged.insert(key, live.clone());
            } else if ordinal {
                while held
                    .peek()
                    .is_some_and(|(_, r)| r.item.base.ordinal <= row.item.base.ordinal)
                {
                    if let Some((k, v)) = held.next() {
                        merged.insert(k.clone(), v.clone());
                    }
                }
                merged.entry(key).or_insert_with(|| Arc::new(row));
            } else {
                pending.push((key, Arc::new(row)));
            }
        }
        merged.extend(pending);
        merged.extend(held.map(|(k, v)| (k.clone(), v.clone())));
        self.install(current.sequence, merged, history)?;
        *continuation = budget;
        Ok(more)
    }
}

#[derive(Default)]
pub struct Environments(HashMap<EnvironmentId, Environment>);
impl Environments {
    pub fn owner(&mut self, id: EnvironmentId) -> &mut Environment {
        self.0.entry(id).or_insert_with(|| Environment {
            shell: Projection::new(|s: &Shell| s.id.clone(), 4_000),
            threads: HashMap::new(),
            retries: 0,
        })
    }
    pub fn disconnect(&mut self, id: &EnvironmentId) {
        self.0.remove(id);
    }
}

pub struct Environment {
    pub shell: Projection<ThreadId, Shell>,
    threads: HashMap<ThreadId, Projection<RowKey, Item>>,
    retries: u32,
}
impl Environment {
    pub fn thread(&mut self, id: ThreadId) -> &mut Projection<RowKey, Item> {
        self.threads
            .entry(id)
            .or_insert_with(|| Projection::new(|r| RowKey::from(r), 4_000))
    }
    pub fn release(&mut self, id: &ThreadId) {
        self.threads.remove(id);
    }
    pub fn reconnect_delay(&mut self) -> Duration {
        let delay = Duration::from_secs((1u64 << self.retries).min(30));
        self.retries = (self.retries + 1).min(5);
        delay
    }
    pub fn connection_stable(&mut self) {
        self.retries = 0;
    }
}

/// The transport subscription is an RAII handle; collapsing/unmounting drops it immediately.
pub struct CommandOutputHub<S> {
    expanded: HashMap<RowKey, S>,
}
impl<S> Default for CommandOutputHub<S> {
    fn default() -> Self {
        Self {
            expanded: HashMap::new(),
        }
    }
}
impl<S> CommandOutputHub<S> {
    pub fn expand<E>(
        &mut self,
        key: RowKey,
        subscribe: impl FnOnce(&RowKey) -> Result<S, E>,
    ) -> Result<&mut S, E> {
        use std::collections::hash_map::Entry;
        Ok(match self.expanded.entry(key) {
            Entry::Occupied(e) => e.into_mut(),
            Entry::Vacant(e) => {
                let stream = subscribe(e.key())?;
                e.insert(stream)
            }
        })
    }
    pub fn collapse(&mut self, key: &RowKey) {
        self.expanded.remove(key);
    }
    pub fn close_all(&mut self) {
        self.expanded.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row(n: u64) -> Item {
        serde_json::from_value(json!({
            "position": n, "visibility": "local", "sourceThreadId": "t", "sourceItemId": n.to_string(),
            "item": { "id": n.to_string(), "threadId": "t", "runId": "running", "nodeId": null,
                "providerThreadId": null, "providerTurnId": null, "nativeItemRef": null,
                "parentItemId": null, "ordinal": n, "status": "completed", "title": null,
                "startedAt": null, "completedAt": null, "updatedAt": "2026-01-01T00:00:00Z",
                "type": "system_notice", "message": "mid-run" }
        })).unwrap()
    }

    #[test]
    fn transfer_caps_precede_materialization_and_auto_continuation_is_bounded() {
        let limits = Limits {
            limit: 1,
            max_bytes: 128,
        };
        assert!(matches!(
            limits.history(br#"{"items":[{},{}]}"#),
            Err(ProjectionError::Limit)
        ));
        assert!(matches!(
            limits.snapshot(br#"{"projection":{"visibleTurnItems":[{},{}],"turnItems":[]}}"#),
            Err(ProjectionError::Limit)
        ));
        assert!(matches!(
            limits.shell(br#"{"threads":[{},{}]}"#, 0),
            Err(ProjectionError::Limit)
        ));
        assert!(matches!(
            limits.history(&[0; 129]),
            Err(ProjectionError::Limit)
        ));
        let mut page = Limits::HISTORY
            .history(br#"{"items":[],"nextCursor":"p","snapshotSequence":9,"hasMoreHistory":true}"#)
            .unwrap();
        let mut budget = Continuation::default();
        for _ in 1..16 {
            assert!(budget.advance(&page, 100));
        }
        assert!(!budget.advance(&page, 100));
        assert!(budget.next_limits(limits).is_none());
        assert!(!Continuation::default().advance(&page, 8 * 1_048_576));
        let mut notification = row(9);
        notification.item.kind = "notification".into();
        page.items.push(notification);
        assert!(!Continuation::default().advance(&page, 100));
        page.items[0].item.kind = "user_message".into();
        page.items[0]
            .item
            .fields
            .insert("inputIntent".into(), json!("promoted_queued_to_steer"));
        assert!(Continuation::default().advance(&page, 100));
        page.items[0]
            .item
            .fields
            .insert("createdBy".into(), json!("user"));
        assert!(!Continuation::default().advance(&page, 100));
        page.has_earlier_user_message = Some(true);
        assert!(
            !Continuation {
                items: 3999,
                ..Default::default()
            }
            .advance(&page, 100)
        );
    }

    #[test]
    fn shell_excludes_idle_children_archived_and_only_older_settled() {
        let mut threads: Vec<_> = (1..=28).map(|d| json!({
            "id": format!("t{d}"), "createdBy":"user", "creationSource":"web", "projectId":"p",
            "title":"chat", "providerInstanceId":"pi", "modelSelection":{"instanceId":"pi","model":"m"},
            "runtimeMode":"auto", "interactionMode":"default", "branch":null, "worktreePath":null,
            "lineage":{"parentThreadId":null,"relationshipToParent":null,"rootThreadId":format!("t{d}")},
            "forkedFrom":null,"activeProviderThreadId":null,"latestRunId":null,"activeRunId":null,
            "status":"idle","pendingRuntimeRequest":null,"latestVisibleMessage":null,
            "latestUserMessageAt":null,"hasActionableProposedPlan":false,"itemCount":0,"visibleItemCount":0,
            "createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z",
            "archivedAt":null,"settledOverride":"settled","settledAt":format!("2026-01-{d:02}T00:00:00Z")
        })).collect();
        threads[26]["archivedAt"] = json!("2026-02-01T00:00:00Z");
        threads[27]["lineage"] =
            json!({"parentThreadId":"t26","relationshipToParent":"subagent","rootThreadId":"t26"});
        let bytes = serde_json::to_vec(
            &json!({"snapshotSequence":33,"threads":threads,"projects":[],"archivedThreads":[{}]}),
        )
        .unwrap();
        let mut registry = Environments::default();
        let env = registry.owner(EnvironmentId::new("one").unwrap());
        env.shell
            .open(
                &bytes,
                Limits {
                    limit: 28,
                    ..Limits::SHELL
                },
                0,
            )
            .unwrap();
        let snap = env.shell.reader().load();
        assert_eq!(snap.sequence, 33);
        assert_eq!(snap.rows.len(), 25);
        assert_eq!(snap.rows.front().unwrap().id.as_str(), "t2");
        assert_eq!(snap.rows.back().unwrap().id.as_str(), "t26");
    }

    #[test]
    fn overflow_and_missing_sequence_resume_at_atomic_commit_and_retire_old_senders() {
        let mut p = Projection::new(|r: &Item| RowKey::from(r), 500);
        let read = p.reader();
        let (_, tx) = p.resume();
        let live = Arc::new(row(1));
        assert!(tx.submit(1, Change::Put(live.clone())));
        assert_eq!(p.drain(), Drain::Applied(1));
        let before = read.load();
        for seq in 2..258 {
            assert!(tx.submit(seq, Change::Put(live.clone())));
        }
        assert!(!tx.submit(258, Change::Put(live.clone())));
        assert_eq!(p.drain(), Drain::ResumeAfter(1));
        let (after, fresh) = p.resume();
        assert_eq!(after, 1);
        assert!(!tx.submit(2, Change::Put(live.clone())));
        assert!(fresh.submit(2, Change::Put(Arc::new(row(2)))));
        assert!(fresh.submit(4, Change::Remove(RowKey::from(live.as_ref()))));
        assert_eq!(p.drain(), Drain::ResumeAfter(2));
        let after = read.load();
        assert_eq!((after.sequence, after.rows.len()), (2, 2));
        assert_eq!(before.rows.len(), 1);
        assert!(Arc::ptr_eq(&before.rows[0], &after.rows[0]));
        let (_, coalesced) = p.resume();
        assert!(coalesced.submit_after(2, 7, Change::Put(live.clone())));
        assert!(coalesced.submit_after(8, 10, Change::Put(live)));
        assert_eq!(p.drain(), Drain::ResumeAfter(7));
    }

    #[test]
    fn detached_middle_of_run_splits_gap_and_keeps_live_identity() {
        let mut p = Projection::new(|r: &Item| RowKey::from(r), 500);
        let cursor = TrimmedNonEmptyString::new("old").unwrap();
        let live = Arc::new(row(20));
        p.install(
            40,
            [(RowKey::from(&*live), live.clone())].into_iter().collect(),
            History {
                cursor: Some(cursor.clone()),
                top: Some(seam(&live)),
                ..Default::default()
            },
        )
        .unwrap();
        let read = p.reader();
        let query = |renders| {
            read.load().history.query(
                cursor.clone(),
                Some(TrimmedNonEmptyString::new("5").unwrap()),
                ThreadHistoryView::Activity,
                renders,
            )
        };
        assert!(query(false).detach.is_none());
        let request = query(true);
        assert_eq!(request.detach.as_deref(), Some("1"));
        let bytes = |n| {
            serde_json::to_vec(&json!({
                "items":[row(n),row(n+1)], "nextCursor":format!("p{n}"), "snapshotSequence":42,
                "hasMoreHistory":true,"detached":true
            }))
            .unwrap()
        };
        for n in [5, 10] {
            assert!(
                !p.merge(
                    &request,
                    &bytes(n),
                    Limits::HISTORY,
                    &mut Continuation::default()
                )
                .unwrap()
            );
        }
        let snapshot = read.load();
        assert_eq!(snapshot.sequence, 40);
        assert_eq!(
            snapshot
                .history
                .gaps
                .iter()
                .map(|g| (g.after_ordinal, g.ordinal))
                .collect::<Vec<_>>(),
            [(Some(6), 10), (Some(11), 20)]
        );
        let fill = serde_json::to_vec(&json!({
            "items":[row(11), row(16),row(16),row(20)],"nextCursor":"rest","snapshotSequence":43,"hasMoreHistory":true
        })).unwrap();
        p.merge(
            &request,
            &fill,
            Limits::HISTORY,
            &mut Continuation::default(),
        )
        .unwrap();
        let snapshot = read.load();
        assert_eq!(
            snapshot
                .rows
                .iter()
                .map(|r| r.item.base.ordinal)
                .collect::<Vec<_>>(),
            [5, 6, 10, 11, 16, 20]
        );
        assert_eq!(snapshot.history.gaps.len(), 1);
        assert!(Arc::ptr_eq(snapshot.rows.back().unwrap(), &live));
        assert!(matches!(
            p.merge(
                &request,
                &fill,
                Limits::HISTORY,
                &mut Continuation::default()
            ),
            Err(ProjectionError::Stale)
        ));
        let fork = History {
            fork_ancestry: true,
            ..Default::default()
        };
        assert!(
            fork.query(
                cursor.clone(),
                Some(cursor),
                ThreadHistoryView::Activity,
                true
            )
            .detach
            .is_none()
        );
    }

    #[test]
    fn work_is_confined_to_its_anchor_and_does_not_consume_history() {
        let mut p = Projection::new(|r: &Item| RowKey::from(r), 500);
        let mut anchor = row(10);
        anchor.item.fields.insert(
            "deferredWork".into(),
            json!({"cursor":"work","lastOrdinal":14}),
        );
        let live = Arc::new(row(12));
        let top = TrimmedNonEmptyString::new("top").unwrap();
        p.install(
            40,
            [Arc::new(anchor), live.clone(), Arc::new(row(20))]
                .into_iter()
                .map(|r| (RowKey::from(&*r), r))
                .collect(),
            History {
                cursor: Some(top.clone()),
                ..Default::default()
            },
        )
        .unwrap();
        let request = p.reader().load().history.query(
            TrimmedNonEmptyString::new("work").unwrap(),
            Some(TrimmedNonEmptyString::new("10").unwrap()),
            ThreadHistoryView::Work,
            true,
        );
        assert!(request.detach.is_none());
        let page = serde_json::to_vec(
            &json!({"snapshotSequence":41,"items":[row(9),row(11),row(12),row(14),row(15)],
            "hasMoreHistory":false,"nextCursor":null}),
        )
        .unwrap();
        let mut budget = Continuation::default();
        assert!(!p.merge(&request, &page, Limits::WORK, &mut budget).unwrap());
        let snapshot = p.reader().load();
        assert_eq!(snapshot.history.cursor, Some(top));
        assert_eq!(
            snapshot
                .rows
                .iter()
                .map(|r| r.item.base.ordinal)
                .collect::<Vec<_>>(),
            [10, 11, 12, 14, 20]
        );
        assert!(!snapshot.rows[0].item.fields.contains_key("deferredWork"));
        assert!(Arc::ptr_eq(&snapshot.rows[2], &live));
        assert!(matches!(
            p.merge(&request, &page, Limits::WORK, &mut budget),
            Err(ProjectionError::Stale)
        ));
    }

    #[test]
    fn subscription_is_shared_until_collapse_and_retries_are_environment_scoped() {
        let key = RowKey::from(&row(2));
        let mut hub = CommandOutputHub::default();
        let handle = Arc::new(());
        hub.expand(key.clone(), |_| Ok::<_, ()>(handle.clone()))
            .unwrap();
        hub.expand(key.clone(), |_| -> Result<_, ()> {
            panic!("duplicate subscription")
        })
        .unwrap();
        assert_eq!(Arc::strong_count(&handle), 2);
        hub.collapse(&key);
        assert_eq!(Arc::strong_count(&handle), 1);
        let mut envs = Environments::default();
        for id in ["one", "two"] {
            let env = envs.owner(EnvironmentId::new(id).unwrap());
            assert_eq!(
                std::array::from_fn(|_| env.reconnect_delay().as_secs()),
                [1, 2, 4, 8, 16, 30, 30]
            );
            env.connection_stable();
            assert_eq!(env.reconnect_delay().as_secs(), 1);
        }
    }
}
