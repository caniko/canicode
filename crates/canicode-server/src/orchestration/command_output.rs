#![forbid(unsafe_code)]

//! `CommandOutputHub` — live command output tail streaming that bypasses orchestration
//! event persistence while bounding server memory, per-subscriber append buffers, and
//! final settled output size.
//!
//! Mirrors `apps/server/src/orchestration-v2/CommandOutputHub.ts`:
//! - `TERMINAL_OUTPUT_TAIL_CHARS` = 64 KiB
//! - `COMMAND_OUTPUT_MAX_APPEND_CHARS` = 16 KiB (falling behind promotes to a full tail replace)
//! - `COMMAND_OUTPUT_FRAME_INTERVAL_MS` = 100 ms, `COMMAND_OUTPUT_REPLACE_INTERVAL_MS` = 500 ms
//! - `MAX_LIVE_COMMANDS` = 64 (LRU eviction), `MAX_FINISHED_COMMANDS` = 16
//! - `MAX_FINAL_SOURCE_CHARS` = 256 KiB (newline-aligned cut so escapes are never split)

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::sync::Notify;

pub const TERMINAL_OUTPUT_TAIL_CHARS: usize = 64 * 1024;
pub const COMMAND_OUTPUT_FRAME_INTERVAL_MS: u64 = 100;
pub const COMMAND_OUTPUT_REPLACE_INTERVAL_MS: u64 = 500;
pub const COMMAND_OUTPUT_MAX_APPEND_CHARS: usize = 16 * 1024;
pub const MAX_LIVE_COMMANDS: usize = 64;
pub const MAX_FINISHED_COMMANDS: usize = 16;
pub const MAX_FINAL_SOURCE_CHARS: usize = TERMINAL_OUTPUT_TAIL_CHARS * 4;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct CommandOutputTarget {
    pub thread_id: String,
    pub item_id: String,
}

impl CommandOutputTarget {
    pub fn new(thread_id: impl Into<String>, item_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            item_id: item_id.into(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CommandOutputFrame {
    Replace {
        text: String,
        truncated: bool,
        #[serde(rename = "final")]
        is_final: bool,
    },
    Append {
        chunk: String,
    },
}

/// Bounded tail buffer that tracks line-aligned truncation and carriage-return overwrites.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TerminalOutputTail {
    pub text: String,
    pub truncated: bool,
}

impl TerminalOutputTail {
    pub fn append(&mut self, chunk: &str, max_bytes: usize) {
        if chunk.is_empty() {
            return;
        }
        // Normalize CRLF and bare CR line overwrites (progress bars) cleanly.
        for ch in chunk.chars() {
            if ch == '\r' {
                if let Some(last_nl) = self.text.rfind('\n') {
                    self.text.truncate(last_nl + 1);
                } else {
                    self.text.clear();
                }
            } else {
                self.text.push(ch);
            }
        }
        self.enforce_bound(max_bytes);
    }

    pub fn enforce_bound(&mut self, max_bytes: usize) {
        if self.text.len() <= max_bytes {
            return;
        }
        let target_start = self.text.len().saturating_sub(max_bytes);
        let mut start = target_start;
        while start < self.text.len() && !self.text.is_char_boundary(start) {
            start += 1;
        }
        // Align to next newline when doing so retains at least half the tail window
        // so escape sequences or partial lines aren't sheared mid-token.
        if let Some(rel_nl) = self.text[start..].find('\n') {
            let nl_after = start + rel_nl + 1;
            if self.text.len().saturating_sub(nl_after) >= max_bytes / 2 {
                start = nl_after;
            }
        }
        self.text.drain(..start);
        self.truncated = true;
    }
}

/// Bounds persisted command output on settlement (up to `MAX_FINAL_SOURCE_CHARS`, then tail cap).
pub fn persisted_command_output(output: Option<&str>) -> TerminalOutputTail {
    let Some(raw) = output else {
        return TerminalOutputTail::default();
    };
    let mut source = raw;
    let mut pre_truncated = false;
    if raw.len() > MAX_FINAL_SOURCE_CHARS {
        let mut start = raw.len() - MAX_FINAL_SOURCE_CHARS;
        while start < raw.len() && !raw.is_char_boundary(start) {
            start += 1;
        }
        if let Some(rel_nl) = raw[start..].find('\n') {
            let after = start + rel_nl + 1;
            if raw.len().saturating_sub(after) >= TERMINAL_OUTPUT_TAIL_CHARS {
                start = after;
            }
        }
        source = &raw[start..];
        pre_truncated = true;
    }
    let mut tail = TerminalOutputTail::default();
    tail.append(source, TERMINAL_OUTPUT_TAIL_CHARS);
    tail.truncated |= pre_truncated;
    tail
}

struct BoundedLru<K, V> {
    order: VecDeque<K>,
    map: HashMap<K, V>,
    max_entries: usize,
}

impl<K: Eq + std::hash::Hash + Clone, V> BoundedLru<K, V> {
    fn new(max_entries: usize) -> Self {
        Self {
            order: VecDeque::new(),
            map: HashMap::new(),
            max_entries: max_entries.max(1),
        }
    }

    fn get(&self, key: &K) -> Option<&V> {
        self.map.get(key)
    }

    fn remove(&mut self, key: &K) -> Option<V> {
        if let Some(val) = self.map.remove(key) {
            self.order.retain(|k| k != key);
            Some(val)
        } else {
            None
        }
    }

    fn upsert(&mut self, key: K, value: V) -> Option<K> {
        if self.map.contains_key(&key) {
            self.order.retain(|k| k != &key);
        }
        self.order.push_back(key.clone());
        self.map.insert(key, value);
        if self.map.len() > self.max_entries
            && let Some(evicted) = self.order.pop_front()
        {
            self.map.remove(&evicted);
            return Some(evicted);
        }
        None
    }

    fn len(&self) -> usize {
        self.map.len()
    }
}

struct SubscriberState {
    pending_append: String,
    needs_replace: bool,
    overflowed: bool,
    settled_output: Option<TerminalOutputTail>,
    last_sent: Option<Instant>,
    wake: Arc<Notify>,
}

struct HubInner {
    live: BoundedLru<CommandOutputTarget, TerminalOutputTail>,
    finished: BoundedLru<CommandOutputTarget, TerminalOutputTail>,
    subscribers: HashMap<CommandOutputTarget, HashMap<u64, SubscriberState>>,
    next_sub_id: u64,
}

#[derive(Clone)]
pub struct CommandOutputHub {
    inner: Arc<Mutex<HubInner>>,
    tail_cap: usize,
    max_append_chars: usize,
}

impl Default for CommandOutputHub {
    fn default() -> Self {
        Self::new()
    }
}

impl CommandOutputHub {
    pub fn new() -> Self {
        Self::with_limits(
            TERMINAL_OUTPUT_TAIL_CHARS,
            COMMAND_OUTPUT_MAX_APPEND_CHARS,
            MAX_LIVE_COMMANDS,
            MAX_FINISHED_COMMANDS,
        )
    }

    pub fn with_limits(
        tail_cap: usize,
        max_append_chars: usize,
        max_live: usize,
        max_finished: usize,
    ) -> Self {
        Self {
            inner: Arc::new(Mutex::new(HubInner {
                live: BoundedLru::new(max_live),
                finished: BoundedLru::new(max_finished),
                subscribers: HashMap::new(),
                next_sub_id: 1,
            })),
            tail_cap: tail_cap.max(64),
            max_append_chars: max_append_chars.max(64),
        }
    }

    /// Appends a live stdout/stderr chunk to the command's bounded tail and notifies viewers.
    pub fn append(&self, target: &CommandOutputTarget, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        let mut guard = self.inner.lock().expect("CommandOutputHub mutex poisoned");
        let mut tail = guard.live.get(target).cloned().unwrap_or_default();
        tail.append(chunk, self.tail_cap);
        if let Some(evicted) = guard.live.upsert(target.clone(), tail)
            && let Some(subs) = guard.subscribers.get_mut(&evicted)
        {
            for sub in subs.values_mut() {
                sub.needs_replace = true;
                sub.pending_append.clear();
                sub.wake.notify_one();
            }
        }
        if let Some(subs) = guard.subscribers.get_mut(target) {
            for sub in subs.values_mut() {
                if !sub.needs_replace {
                    sub.pending_append.push_str(chunk);
                    if sub.pending_append.len() > self.max_append_chars {
                        sub.needs_replace = true;
                        sub.overflowed = true;
                        sub.pending_append.clear();
                    }
                }
                sub.wake.notify_one();
            }
        }
    }

    /// Moves a command's live tail into the bounded `finished` cache and optionally delivers
    /// the final persisted output to active subscribers.
    pub fn finish(&self, target: &CommandOutputTarget, persisted_output: Option<&str>) {
        let mut guard = self.inner.lock().expect("CommandOutputHub mutex poisoned");
        let live_tail = guard.live.remove(target);
        let final_tail = match persisted_output {
            Some(raw) => persisted_command_output(Some(raw)),
            None => live_tail.clone().unwrap_or_default(),
        };
        if let Some(tail) = live_tail {
            guard.finished.upsert(target.clone(), tail);
        }
        if let Some(subs) = guard.subscribers.get_mut(target) {
            for sub in subs.values_mut() {
                sub.settled_output = Some(final_tail.clone());
                sub.needs_replace = true;
                sub.pending_append.clear();
                sub.wake.notify_one();
            }
        }
    }

    pub fn live_count(&self) -> usize {
        self.inner.lock().expect("mutex").live.len()
    }

    pub fn finished_count(&self) -> usize {
        self.inner.lock().expect("mutex").finished.len()
    }

    pub fn snapshot(&self, target: &CommandOutputTarget) -> Option<TerminalOutputTail> {
        let guard = self.inner.lock().expect("mutex");
        guard
            .live
            .get(target)
            .or_else(|| guard.finished.get(target))
            .cloned()
    }

    pub fn subscribe(&self, target: CommandOutputTarget) -> CommandOutputSubscription {
        let wake = Arc::new(Notify::new());
        let mut guard = self.inner.lock().expect("mutex");
        let id = guard.next_sub_id;
        guard.next_sub_id += 1;
        let has_initial = guard.live.get(&target).is_some() || guard.finished.get(&target).is_some();
        guard.subscribers.entry(target.clone()).or_default().insert(
            id,
            SubscriberState {
                pending_append: String::new(),
                needs_replace: true,
                overflowed: false,
                settled_output: None,
                last_sent: None,
                wake: Arc::clone(&wake),
            },
        );
        if has_initial {
            wake.notify_one();
        }
        CommandOutputSubscription {
            hub: self.clone(),
            target,
            id,
            wake,
            done: false,
        }
    }
}

pub struct CommandOutputSubscription {
    hub: CommandOutputHub,
    target: CommandOutputTarget,
    id: u64,
    wake: Arc<Notify>,
    done: bool,
}

impl CommandOutputSubscription {
    /// Polls the next coalesced frame immediately if available without sleeping.
    pub fn try_next_frame(&mut self) -> Option<CommandOutputFrame> {
        if self.done {
            return None;
        }
        let mut guard = self.hub.inner.lock().expect("mutex");
        let live_tail = guard.live.get(&self.target).cloned();
        let fin_tail = guard.finished.get(&self.target).cloned();
        let sub = guard.subscribers.get_mut(&self.target)?.get_mut(&self.id)?;

        if let Some(settled) = sub.settled_output.take() {
            sub.needs_replace = false;
            sub.pending_append.clear();
            sub.last_sent = Some(Instant::now());
            self.done = true;
            return Some(CommandOutputFrame::Replace {
                text: settled.text,
                truncated: settled.truncated,
                is_final: true,
            });
        }

        if sub.needs_replace {
            let tail = live_tail.or(fin_tail)?;
            sub.needs_replace = false;
            sub.overflowed = false;
            sub.pending_append.clear();
            sub.last_sent = Some(Instant::now());
            return Some(CommandOutputFrame::Replace {
                text: tail.text,
                truncated: tail.truncated,
                is_final: false,
            });
        }

        if !sub.pending_append.is_empty() {
            let chunk = std::mem::take(&mut sub.pending_append);
            sub.last_sent = Some(Instant::now());
            return Some(CommandOutputFrame::Append { chunk });
        }

        None
    }

    /// Waits for the next coalesced frame honoring frame/replace pacing intervals.
    pub async fn next_frame(&mut self) -> Option<CommandOutputFrame> {
        if self.done {
            return None;
        }
        loop {
            let wait_delay = {
                let guard = self.hub.inner.lock().expect("mutex");
                let Some(sub) = guard
                    .subscribers
                    .get(&self.target)
                    .and_then(|m| m.get(&self.id))
                else {
                    return None;
                };
                if sub.settled_output.is_some() {
                    Duration::ZERO
                } else if let Some(last) = sub.last_sent {
                    let interval = Duration::from_millis(if sub.overflowed {
                        COMMAND_OUTPUT_REPLACE_INTERVAL_MS
                    } else {
                        COMMAND_OUTPUT_FRAME_INTERVAL_MS
                    });
                    interval.saturating_sub(last.elapsed())
                } else {
                    Duration::ZERO
                }
            };
            if !wait_delay.is_zero() {
                tokio::time::sleep(wait_delay).await;
            }
            if let Some(frame) = self.try_next_frame() {
                return Some(frame);
            }
            self.wake.notified().await;
        }
    }
}

impl Drop for CommandOutputSubscription {
    fn drop(&mut self) {
        let mut guard = self.hub.inner.lock().expect("mutex");
        if let Some(subs) = guard.subscribers.get_mut(&self.target) {
            subs.remove(&self.id);
            if subs.is_empty() {
                guard.subscribers.remove(&self.target);
            }
        }
    }
}
