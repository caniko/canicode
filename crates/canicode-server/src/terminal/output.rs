#![forbid(unsafe_code)]

//! Terminal output ring buffer, output ACK backpressure window, resync-on-overflow protocol,
//! and OSC 9;4 status sequence parser forwarding to `traits::OscStatusSink`.
//!
//! Mirrors `apps/server/src/terminal/OutputProtocol.ts` and `Manager.ts`:
//! - `DEFAULT_HISTORY_LINE_LIMIT` = 5,000, `DEFAULT_HISTORY_BYTE_LIMIT` = 2 MiB
//! - `MAX_INACTIVE_HISTORY_BYTES` = 16 MiB, `MAX_HISTORY_CHUNK_LENGTH` = 16 KiB
//! - `MAX_PENDING_CHUNKS` = 8, `MAX_PENDING_BYTES` = 64 KiB, `EVENT_OVERHEAD` = 128
//! - `MAX_QUEUED_OUTPUT` = 8 MiB (overflow transitions viewer to snapshot resync)

use std::collections::VecDeque;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::traits::{OscStatusKind, OscStatusSink, OscStatusUpdate, RunId};

pub const DEFAULT_HISTORY_LINE_LIMIT: usize = 5_000;
pub const DEFAULT_HISTORY_BYTE_LIMIT: usize = 2 * 1024 * 1024;
pub const MAX_INACTIVE_HISTORY_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_HISTORY_CHUNK_LENGTH: usize = 16 * 1024;

pub const MAX_PENDING_CHUNKS: usize = 8;
pub const MAX_PENDING_BYTES: usize = 64 * 1024;
pub const EVENT_OVERHEAD: usize = 128;
pub const MAX_QUEUED_OUTPUT: usize = 8 * 1024 * 1024;

/// Bounded UTF-8 terminal history buffer with line & byte caps.
#[derive(Clone, Debug)]
pub struct TerminalHistoryBuffer {
    chunks: VecDeque<String>,
    total_bytes: usize,
    total_lines: usize,
    max_lines: usize,
    max_bytes: usize,
}

impl Default for TerminalHistoryBuffer {
    fn default() -> Self {
        Self::new(DEFAULT_HISTORY_LINE_LIMIT, DEFAULT_HISTORY_BYTE_LIMIT)
    }
}

impl TerminalHistoryBuffer {
    pub fn new(max_lines: usize, max_bytes: usize) -> Self {
        Self {
            chunks: VecDeque::new(),
            total_bytes: 0,
            total_lines: 0,
            max_lines: max_lines.max(1),
            max_bytes: max_bytes.max(1024),
        }
    }

    pub fn push(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        let mut offset = 0usize;
        while offset < text.len() {
            let mut end = (offset + MAX_HISTORY_CHUNK_LENGTH).min(text.len());
            while end > offset && !text.is_char_boundary(end) {
                end -= 1;
            }
            if end == offset {
                end = text.len();
            }
            let slice = &text[offset..end];
            self.push_chunk(slice);
            offset = end;
        }
        self.evict_overflow();
    }

    fn push_chunk(&mut self, slice: &str) {
        let nl = slice.bytes().filter(|&b| b == b'\n').count();
        if let Some(last) = self.chunks.back_mut()
            && last.len() + slice.len() <= MAX_HISTORY_CHUNK_LENGTH
        {
            last.push_str(slice);
        } else {
            self.chunks.push_back(slice.to_owned());
        }
        self.total_bytes += slice.len();
        self.total_lines += nl;
    }

    fn evict_overflow(&mut self) {
        while (self.total_bytes > self.max_bytes || self.total_lines > self.max_lines)
            && self.chunks.len() > 1
        {
            if let Some(front) = self.chunks.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(front.len());
                self.total_lines = self
                    .total_lines
                    .saturating_sub(front.bytes().filter(|&b| b == b'\n').count());
            }
        }
        if self.total_bytes > self.max_bytes
            && let Some(only) = self.chunks.front_mut()
        {
            let mut drop_len = only.len().saturating_sub(self.max_bytes);
            while drop_len < only.len() && !only.is_char_boundary(drop_len) {
                drop_len += 1;
            }
            only.drain(..drop_len);
            self.total_bytes = only.len();
            self.total_lines = only.bytes().filter(|&b| b == b'\n').count();
        }
    }

    pub fn clear(&mut self) {
        self.chunks.clear();
        self.total_bytes = 0;
        self.total_lines = 0;
    }

    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    /// Concatenates the retained history bounded to `max_bytes` (newest suffix).
    pub fn snapshot(&self, max_bytes: Option<usize>) -> String {
        let mut full = String::with_capacity(self.total_bytes);
        for c in &self.chunks {
            full.push_str(c);
        }
        let Some(limit) = max_bytes else {
            return full;
        };
        if full.len() <= limit {
            return full;
        }
        let mut start = full.len().saturating_sub(limit);
        while start < full.len() && !full.is_char_boundary(start) {
            start += 1;
        }
        full[start..].to_owned()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSnapshotPayload {
    pub thread_id: String,
    pub terminal_id: String,
    pub cwd: std::path::PathBuf,
    pub worktree_path: Option<std::path::PathBuf>,
    pub pid: Option<u32>,
    pub history: String,
    pub cols: u16,
    pub rows: u16,
    pub running: bool,
    pub exit_code: Option<u32>,
    pub read_only: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TerminalStreamEvent {
    Snapshot {
        snapshot: TerminalSnapshotPayload,
    },
    Output {
        thread_id: String,
        terminal_id: String,
        data: String,
    },
    Cleared {
        thread_id: String,
        terminal_id: String,
    },
    Exited {
        thread_id: String,
        terminal_id: String,
        exit_code: u32,
    },
    Error {
        thread_id: String,
        terminal_id: String,
        message: String,
    },
}

impl TerminalStreamEvent {
    pub fn charged_bytes(&self) -> usize {
        EVENT_OVERHEAD
            + match self {
                Self::Snapshot { snapshot } => {
                    snapshot.thread_id.len() + snapshot.terminal_id.len() + snapshot.history.len()
                        + snapshot.cwd.as_os_str().len()
                        + snapshot.worktree_path.as_ref().map_or(0, |p| p.as_os_str().len())
                }
                Self::Output {
                    thread_id,
                    terminal_id,
                    data,
                } => thread_id.len() + terminal_id.len() + data.len(),
                Self::Cleared {
                    thread_id,
                    terminal_id,
                }
                | Self::Exited {
                    thread_id,
                    terminal_id,
                    ..
                } => thread_id.len() + terminal_id.len(),
                Self::Error {
                    thread_id,
                    terminal_id,
                    message,
                } => thread_id.len() + terminal_id.len() + message.len(),
            }
    }
}

/// Per-viewer output ACK window & bounded queue enforcing `OutputProtocol.ts` backpressure.
#[derive(Debug)]
pub struct OutputAckWindow {
    max_pending_chunks: usize,
    max_pending_bytes: usize,
    max_queued_bytes: usize,
    in_flight_sizes: VecDeque<usize>,
    in_flight_bytes: usize,
    queued: VecDeque<(TerminalStreamEvent, usize)>,
    queued_bytes: usize,
    needs_resync: bool,
}

impl Default for OutputAckWindow {
    fn default() -> Self {
        Self::new(MAX_PENDING_CHUNKS, MAX_PENDING_BYTES, MAX_QUEUED_OUTPUT)
    }
}

impl OutputAckWindow {
    pub fn new(max_pending_chunks: usize, max_pending_bytes: usize, max_queued_bytes: usize) -> Self {
        Self {
            max_pending_chunks: max_pending_chunks.max(1),
            max_pending_bytes: max_pending_bytes.max(EVENT_OVERHEAD),
            max_queued_bytes: max_queued_bytes.max(EVENT_OVERHEAD * 2),
            in_flight_sizes: VecDeque::new(),
            in_flight_bytes: 0,
            queued: VecDeque::new(),
            queued_bytes: 0,
            needs_resync: false,
        }
    }

    pub fn is_window_full(&self) -> bool {
        self.in_flight_sizes.len() >= self.max_pending_chunks
            || self.in_flight_bytes >= self.max_pending_bytes
    }

    pub fn needs_resync(&self) -> bool {
        self.needs_resync
    }

    pub fn in_flight_count(&self) -> usize {
        self.in_flight_sizes.len()
    }

    pub fn queued_count(&self) -> usize {
        self.queued.len()
    }

    /// Enqueues an event for delivery. If the viewer's queued budget overflows on live output,
    /// drops stale output and flags `needs_resync = true` so the viewer receives a clean snapshot.
    pub fn push(&mut self, event: TerminalStreamEvent) {
        let size = event.charged_bytes();
        let is_snapshot = matches!(event, TerminalStreamEvent::Snapshot { .. });
        if self.needs_resync && !is_snapshot && matches!(event, TerminalStreamEvent::Output { .. }) {
            return;
        }
        if !is_snapshot
            && self.queued_bytes.saturating_add(size) > self.max_queued_bytes
            && !self.queued.is_empty()
        {
            self.queued.clear();
            self.queued_bytes = 0;
            self.needs_resync = true;
            if matches!(event, TerminalStreamEvent::Output { .. }) {
                return;
            }
        }
        self.queued.push_back((event, size));
        self.queued_bytes = self.queued_bytes.saturating_add(size);
    }

    /// Drains ready frames up to the ACK window limit. If `needs_resync` is active and the
    /// window has room, invokes `snapshot_builder` to emit a fresh snapshot and clear overflow.
    pub fn drain_sendable(
        &mut self,
        mut snapshot_builder: impl FnMut() -> TerminalSnapshotPayload,
    ) -> Vec<TerminalStreamEvent> {
        let mut ready = Vec::new();
        if self.needs_resync && !self.is_window_full() {
            let snap = TerminalStreamEvent::Snapshot {
                snapshot: snapshot_builder(),
            };
            let size = snap.charged_bytes();
            self.in_flight_sizes.push_back(size);
            self.in_flight_bytes = self.in_flight_bytes.saturating_add(size);
            self.needs_resync = false;
            ready.push(snap);
        }
        while !self.is_window_full() {
            let Some((ev, size)) = self.queued.pop_front() else {
                break;
            };
            self.queued_bytes = self.queued_bytes.saturating_sub(size);
            self.in_flight_sizes.push_back(size);
            self.in_flight_bytes = self.in_flight_bytes.saturating_add(size);
            ready.push(ev);
        }
        ready
    }

    /// Acknowledges `count` previously delivered frames, opening window credit.
    pub fn ack(&mut self, count: usize) {
        for _ in 0..count {
            let Some(size) = self.in_flight_sizes.pop_front() else {
                break;
            };
            self.in_flight_bytes = self.in_flight_bytes.saturating_sub(size);
        }
    }
}

/// Incremental OSC 9;4 progress/status parser forwarding updates to frozen `traits::OscStatusSink`.
///
/// Format: `ESC ] 9 ; 4 ; <state> [ ; <progress> ] (BEL | ESC \)`, where:
/// - `0` = Idle / clear
/// - `1` = Progress (`0..=100`)
/// - `2` = Error
/// - `3` = Running (indeterminate)
/// - `4` = Attention / paused
pub struct OscStatusParser {
    scope_id: String,
    run_id: Option<RunId>,
    buf: Vec<u8>,
    in_osc: bool,
    saw_esc: bool,
}

impl OscStatusParser {
    pub fn new(scope_id: impl Into<String>, run_id: Option<RunId>) -> Self {
        Self {
            scope_id: scope_id.into(),
            run_id,
            buf: Vec::new(),
            in_osc: false,
            saw_esc: false,
        }
    }

    pub fn feed(&mut self, bytes: &[u8], sink: Option<&Arc<dyn OscStatusSink>>) {
        for &b in bytes {
            if self.in_osc {
                if self.saw_esc {
                    self.saw_esc = false;
                    if b == b'\\' {
                        self.flush_osc(sink);
                        self.in_osc = false;
                        continue;
                    } else {
                        self.buf.clear();
                        self.in_osc = false;
                    }
                } else if b == 0x07 {
                    self.flush_osc(sink);
                    self.in_osc = false;
                    continue;
                } else if b == 0x1b {
                    self.saw_esc = true;
                    continue;
                } else if self.buf.len() < 256 {
                    self.buf.push(b);
                } else {
                    self.buf.clear();
                    self.in_osc = false;
                }
            } else if self.saw_esc {
                self.saw_esc = false;
                if b == b']' {
                    self.in_osc = true;
                    self.buf.clear();
                }
            } else if b == 0x1b {
                self.saw_esc = true;
            }
        }
    }

    fn flush_osc(&mut self, sink: Option<&Arc<dyn OscStatusSink>>) {
        let Some(sink) = sink else {
            self.buf.clear();
            return;
        };
        let Ok(payload) = std::str::from_utf8(&self.buf) else {
            self.buf.clear();
            return;
        };
        let parts: Vec<&str> = payload.split(';').collect();
        if parts.len() >= 3 && parts[0] == "9" && parts[1] == "4" {
            let state = parts[2];
            let progress = parts
                .get(3)
                .and_then(|p| p.parse::<u8>().ok())
                .map(|p| p.min(100));
            match state {
                "0" => sink.clear_status(&self.scope_id),
                "1" => sink.emit_status(OscStatusUpdate {
                    scope_id: self.scope_id.clone(),
                    run_id: self.run_id.clone(),
                    kind: OscStatusKind::Progress,
                    progress_percent: progress,
                    message: None,
                }),
                "2" => sink.emit_status(OscStatusUpdate {
                    scope_id: self.scope_id.clone(),
                    run_id: self.run_id.clone(),
                    kind: OscStatusKind::Error,
                    progress_percent: progress,
                    message: None,
                }),
                "3" => sink.emit_status(OscStatusUpdate {
                    scope_id: self.scope_id.clone(),
                    run_id: self.run_id.clone(),
                    kind: OscStatusKind::Running,
                    progress_percent: None,
                    message: None,
                }),
                "4" => sink.emit_status(OscStatusUpdate {
                    scope_id: self.scope_id.clone(),
                    run_id: self.run_id.clone(),
                    kind: OscStatusKind::Attention,
                    progress_percent: progress,
                    message: None,
                }),
                _ => {}
            }
        }
        self.buf.clear();
    }
}
