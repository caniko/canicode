#![forbid(unsafe_code)]

//! Terminal service built directly over `canicode_native::pty` (keeping `canicode-native::pty`
//! intact — never swapped for `herdr-core`).
//!
//! Capabilities:
//! - Workspace & Git registered-worktree validation before every PTY spawn (`WorkspaceAdmitter`)
//! - `open` / `restart` / `attach` (read-write) / `resume` (live or retained inactive) /
//!   `observe` (strictly read-only: rejects write, resize, signal, clear, close)
//! - Per-viewer `OutputAckWindow` backpressure & automatic snapshot resync on overflow
//! - Clean teardown (`close`, `close_thread_terminals`, `cleanup_all`) waiting on PTY actor shutdown
//! - OSC 9;4 status forwarding to `traits::OscStatusSink`

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;

use canicode_native::pty::{
    ClosePty, PtyEvent, PtySignal, PtySupervisor, ResizePty, SpawnPty, WritePty,
};
use canicode_protocol::rpc::{
    TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS, TERMINAL_WRITE_MAX_LENGTH,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::{Mutex, Notify, broadcast, mpsc, oneshot};
use tokio::task::JoinHandle;

use crate::terminal::output::{
    OscStatusParser, OutputAckWindow, TerminalHistoryBuffer, TerminalSnapshotPayload,
    TerminalStreamEvent,
};
use crate::terminal::worktree::{WorkspaceAdmitter, WorktreeError};
use crate::traits::{OscStatusSink, RunId};

#[derive(Debug, Error)]
pub enum TerminalError {
    #[error("workspace rejected: {0}")]
    Worktree(#[from] WorktreeError),
    #[error("terminal not found: {thread_id}/{terminal_id}")]
    NotFound {
        thread_id: String,
        terminal_id: String,
    },
    #[error("viewer `{0}` is read-only and cannot mutate terminal state")]
    ReadOnly(String),
    #[error("viewer not found: {0}")]
    ViewerNotFound(String),
    #[error("invalid terminal dimensions: {cols}x{rows}")]
    InvalidDimensions { cols: u16, rows: u16 },
    #[error("terminal write exceeds max length ({TERMINAL_WRITE_MAX_LENGTH} bytes)")]
    WriteTooLarge,
    #[error("terminal is not running: {thread_id}/{terminal_id}")]
    NotRunning {
        thread_id: String,
        terminal_id: String,
    },
    #[error("pty error: {0}")]
    Pty(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ViewerAccessMode {
    ReadWrite,
    ReadOnly,
}

#[derive(Clone, Debug)]
pub struct TerminalOpenRequest {
    pub thread_id: String,
    pub terminal_id: String,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub worktree_path: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
    pub replace_env: bool,
    pub cols: u16,
    pub rows: u16,
    pub run_id: Option<RunId>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalMetadata {
    pub thread_id: String,
    pub terminal_id: String,
    pub cwd: PathBuf,
    pub pid: Option<u32>,
    pub cols: u16,
    pub rows: u16,
    pub running: bool,
    pub exit_code: Option<u32>,
    pub viewer_count: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct SessionKey {
    thread_id: String,
    terminal_id: String,
}

enum PtyActorCmd {
    Write(Vec<u8>, oneshot::Sender<Result<(), String>>),
    Resize(u16, u16, oneshot::Sender<Result<(), String>>),
    Signal(PtySignal, oneshot::Sender<Result<(), String>>),
    Close(oneshot::Sender<()>),
}

/// Thin async handle driving a single live `canicode_native::pty::PtySession`.
#[derive(Clone)]
struct LivePtyHandle {
    tx: mpsc::Sender<PtyActorCmd>,
}

impl LivePtyHandle {
    async fn write(&self, data: Vec<u8>) -> Result<(), TerminalError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(PtyActorCmd::Write(data, reply_tx))
            .await
            .map_err(|_| TerminalError::Pty("PTY actor driver stopped".to_owned()))?;
        reply_rx
            .await
            .map_err(|_| TerminalError::Pty("PTY write cancelled".to_owned()))?
            .map_err(TerminalError::Pty)
    }

    async fn resize(&self, cols: u16, rows: u16) -> Result<(), TerminalError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(PtyActorCmd::Resize(cols, rows, reply_tx))
            .await
            .map_err(|_| TerminalError::Pty("PTY actor driver stopped".to_owned()))?;
        reply_rx
            .await
            .map_err(|_| TerminalError::Pty("PTY resize cancelled".to_owned()))?
            .map_err(TerminalError::Pty)
    }

    async fn signal(&self, signal: PtySignal) -> Result<(), TerminalError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(PtyActorCmd::Signal(signal, reply_tx))
            .await
            .map_err(|_| TerminalError::Pty("PTY actor driver stopped".to_owned()))?;
        reply_rx
            .await
            .map_err(|_| TerminalError::Pty("PTY signal cancelled".to_owned()))?
            .map_err(TerminalError::Pty)
    }

    async fn close(&self) {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self.tx.send(PtyActorCmd::Close(reply_tx)).await.is_ok() {
            let _ = reply_rx.await;
        }
    }
}

struct SpawnedPty {
    pid: u32,
    events: broadcast::Receiver<PtyEvent>,
    handle: LivePtyHandle,
}

enum SupervisorCmd {
    Spawn(SpawnPty, oneshot::Sender<Result<SpawnedPty, String>>),
    Shutdown(oneshot::Sender<()>),
}

#[derive(Clone)]
struct SupervisorHandle {
    tx: mpsc::Sender<SupervisorCmd>,
}

impl SupervisorHandle {
    fn start() -> Self {
        let (tx, mut rx) = mpsc::channel::<SupervisorCmd>(32);
        tokio::spawn(async move {
            let supervisor = PtySupervisor::start();
            while let Some(cmd) = rx.recv().await {
                match cmd {
                    SupervisorCmd::Spawn(spec, reply) => {
                        let res = supervisor
                            .ask(spec)
                            .await
                            .map_err(|e| e.to_string())
                            .map(|mut session| {
                                let pid = session.pid;
                                let rx_events = session.events.resubscribe();
                                let events = std::mem::replace(&mut session.events, rx_events);
                                let (cmd_tx, mut cmd_rx) = mpsc::channel::<PtyActorCmd>(32);
                                tokio::spawn(async move {
                                    // Own `session` for its entire lifetime so Drop never prematurely kills it.
                                    let _session_guard = session;
                                    let actor = _session_guard.actor.clone();
                                    while let Some(acmd) = cmd_rx.recv().await {
                                        match acmd {
                                            PtyActorCmd::Write(bytes, r) => {
                                                let out = actor
                                                    .ask(WritePty(bytes))
                                                    .await
                                                    .map_err(|e| e.to_string());
                                                let _ = r.send(out);
                                            }
                                            PtyActorCmd::Resize(cols, rows, r) => {
                                                let out = actor
                                                    .ask(ResizePty { cols, rows })
                                                    .await
                                                    .map_err(|e| e.to_string());
                                                let _ = r.send(out);
                                            }
                                            PtyActorCmd::Signal(sig, r) => {
                                                let out = actor
                                                    .ask(sig)
                                                    .await
                                                    .map_err(|e| e.to_string());
                                                let _ = r.send(out);
                                            }
                                            PtyActorCmd::Close(r) => {
                                                let _ = actor.ask(ClosePty).await;
                                                actor.wait_for_shutdown().await;
                                                let _ = r.send(());
                                                break;
                                            }
                                        }
                                    }
                                });
                                SpawnedPty {
                                    pid,
                                    events,
                                    handle: LivePtyHandle { tx: cmd_tx },
                                }
                            });
                        let _ = reply.send(res);
                    }
                    SupervisorCmd::Shutdown(reply) => {
                        let _ = supervisor.stop_gracefully().await;
                        let _ = reply.send(());
                        break;
                    }
                }
            }
        });
        Self { tx }
    }

    async fn spawn(&self, spec: SpawnPty) -> Result<SpawnedPty, TerminalError> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(SupervisorCmd::Spawn(spec, reply_tx))
            .await
            .map_err(|_| TerminalError::Pty("PTY supervisor stopped".to_owned()))?;
        reply_rx
            .await
            .map_err(|_| TerminalError::Pty("PTY spawn cancelled".to_owned()))?
            .map_err(TerminalError::Pty)
    }

    async fn shutdown(&self) {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self.tx.send(SupervisorCmd::Shutdown(reply_tx)).await.is_ok() {
            let _ = reply_rx.await;
        }
    }
}

struct ViewerState {
    mode: ViewerAccessMode,
    max_history_bytes: Option<usize>,
    ack_window: OutputAckWindow,
    wake: Arc<Notify>,
}

struct ManagedTerminal {
    key: SessionKey,
    cwd: PathBuf,
    worktree_path: Option<PathBuf>,
    cols: u16,
    rows: u16,
    pid: Option<u32>,
    running: bool,
    exit_code: Option<u32>,
    pty_handle: Option<LivePtyHandle>,
    pump_task: Option<JoinHandle<()>>,
    history: TerminalHistoryBuffer,
    viewers: HashMap<String, ViewerState>,
}

impl ManagedTerminal {
    fn snapshot_payload(
        &self,
        mode: ViewerAccessMode,
        max_history_bytes: Option<usize>,
    ) -> TerminalSnapshotPayload {
        TerminalSnapshotPayload {
            thread_id: self.key.thread_id.clone(),
            terminal_id: self.key.terminal_id.clone(),
            cwd: self.cwd.clone(),
            worktree_path: self.worktree_path.clone(),
            pid: self.pid,
            history: self.history.snapshot(max_history_bytes),
            cols: self.cols,
            rows: self.rows,
            running: self.running,
            exit_code: self.exit_code,
            read_only: mode == ViewerAccessMode::ReadOnly,
        }
    }

    fn metadata(&self) -> TerminalMetadata {
        TerminalMetadata {
            thread_id: self.key.thread_id.clone(),
            terminal_id: self.key.terminal_id.clone(),
            cwd: self.cwd.clone(),
            pid: self.pid,
            cols: self.cols,
            rows: self.rows,
            running: self.running,
            exit_code: self.exit_code,
            viewer_count: self.viewers.len(),
        }
    }

    fn broadcast(&mut self, event: TerminalStreamEvent) {
        for viewer in self.viewers.values_mut() {
            viewer.ack_window.push(event.clone());
            viewer.wake.notify_one();
        }
    }
}

/// Handle bound to one attached/resumed/observed terminal viewer.
/// Enforces read-only isolation and output ACK flow control.
#[derive(Clone)]
pub struct TerminalViewerHandle {
    service: TerminalService,
    thread_id: String,
    terminal_id: String,
    viewer_id: String,
    mode: ViewerAccessMode,
    wake: Arc<Notify>,
}

impl TerminalViewerHandle {
    pub fn viewer_id(&self) -> &str {
        &self.viewer_id
    }

    pub fn mode(&self) -> ViewerAccessMode {
        self.mode
    }

    pub fn is_read_only(&self) -> bool {
        self.mode == ViewerAccessMode::ReadOnly
    }

    /// Pulls currently sendable events up to the viewer's ACK window budget.
    pub async fn pull_events(&self) -> Result<Vec<TerminalStreamEvent>, TerminalError> {
        self.service
            .pull_viewer_events(&self.thread_id, &self.terminal_id, &self.viewer_id)
            .await
    }

    /// Waits until at least one event is available within the viewer's ACK window.
    pub async fn next_events(&self) -> Result<Vec<TerminalStreamEvent>, TerminalError> {
        loop {
            let batch = self.pull_events().await?;
            if !batch.is_empty() {
                return Ok(batch);
            }
            self.wake.notified().await;
        }
    }

    /// Acknowledges `count` delivered frames to release ACK window credit.
    pub async fn ack(&self, count: usize) -> Result<(), TerminalError> {
        self.service
            .ack_viewer_output(&self.thread_id, &self.terminal_id, &self.viewer_id, count)
            .await
    }

    pub async fn write(&self, data: &[u8]) -> Result<(), TerminalError> {
        if self.mode == ViewerAccessMode::ReadOnly {
            return Err(TerminalError::ReadOnly(self.viewer_id.clone()));
        }
        self.service
            .write(&self.thread_id, &self.terminal_id, data)
            .await
    }

    pub async fn resize(&self, cols: u16, rows: u16) -> Result<(), TerminalError> {
        if self.mode == ViewerAccessMode::ReadOnly {
            return Err(TerminalError::ReadOnly(self.viewer_id.clone()));
        }
        self.service
            .resize(&self.thread_id, &self.terminal_id, cols, rows)
            .await
    }

    pub async fn signal(&self, signal: PtySignal) -> Result<(), TerminalError> {
        if self.mode == ViewerAccessMode::ReadOnly {
            return Err(TerminalError::ReadOnly(self.viewer_id.clone()));
        }
        self.service
            .signal(&self.thread_id, &self.terminal_id, signal)
            .await
    }

    pub async fn clear(&self) -> Result<(), TerminalError> {
        if self.mode == ViewerAccessMode::ReadOnly {
            return Err(TerminalError::ReadOnly(self.viewer_id.clone()));
        }
        self.service
            .clear(&self.thread_id, &self.terminal_id)
            .await
    }

    pub async fn detach(&self) {
        self.service
            .detach_viewer(&self.thread_id, &self.terminal_id, &self.viewer_id)
            .await;
    }
}

struct ServiceInner {
    supervisor: Mutex<Option<SupervisorHandle>>,
    admitter: Mutex<WorkspaceAdmitter>,
    sessions: Mutex<HashMap<SessionKey, ManagedTerminal>>,
    osc_sink: Option<Arc<dyn OscStatusSink>>,
    next_viewer_seq: std::sync::atomic::AtomicU64,
}

#[derive(Clone)]
pub struct TerminalService {
    inner: Arc<ServiceInner>,
}

impl TerminalService {
    pub fn new(admitter: WorkspaceAdmitter, osc_sink: Option<Arc<dyn OscStatusSink>>) -> Self {
        Self {
            inner: Arc::new(ServiceInner {
                supervisor: Mutex::new(None),
                admitter: Mutex::new(admitter),
                sessions: Mutex::new(HashMap::new()),
                osc_sink,
                next_viewer_seq: std::sync::atomic::AtomicU64::new(1),
            }),
        }
    }

    async fn ensure_supervisor(&self) -> SupervisorHandle {
        let mut guard = self.inner.supervisor.lock().await;
        if let Some(sup) = guard.as_ref() {
            return sup.clone();
        }
        let sup = SupervisorHandle::start();
        *guard = Some(sup.clone());
        sup
    }

    pub async fn update_admitter(&self, f: impl FnOnce(&mut WorkspaceAdmitter)) {
        let mut guard = self.inner.admitter.lock().await;
        f(&mut guard);
    }

    fn validate_dimensions(cols: u16, rows: u16) -> Result<(), TerminalError> {
        if !(1..=TERMINAL_MAX_COLS).contains(&cols) || !(1..=TERMINAL_MAX_ROWS).contains(&rows) {
            return Err(TerminalError::InvalidDimensions { cols, rows });
        }
        Ok(())
    }

    /// Opens a new PTY session (or returns metadata if already running) after verifying the
    /// workspace/worktree with `WorkspaceAdmitter`.
    pub async fn open(&self, req: TerminalOpenRequest) -> Result<TerminalMetadata, TerminalError> {
        self.open_for_project(req, None).await
    }

    pub(crate) async fn open_for_project(
        &self,
        req: TerminalOpenRequest,
        project: Option<PathBuf>,
    ) -> Result<TerminalMetadata, TerminalError> {
        Self::validate_dimensions(req.cols, req.rows)?;
        let canonical_cwd = if let Some(root) = project {
            WorkspaceAdmitter::new()
                .add_project_root(root)
                .admit_terminal_cwd(&req.cwd, req.worktree_path.as_deref())?
        } else {
            let admitter = self.inner.admitter.lock().await;
            admitter.admit_terminal_cwd(&req.cwd, req.worktree_path.as_deref())?
        };
        let key = SessionKey {
            thread_id: req.thread_id.clone(),
            terminal_id: req.terminal_id.clone(),
        };

        {
            let sessions = self.inner.sessions.lock().await;
            if let Some(existing) = sessions.get(&key)
                && existing.running
            {
                return Ok(existing.metadata());
            }
        }

        self.spawn_into_slot(key, canonical_cwd, req).await
    }

    /// Restarts an existing terminal (closing any live PTY first while preserving attached viewers).
    pub async fn restart(
        &self,
        req: TerminalOpenRequest,
    ) -> Result<TerminalMetadata, TerminalError> {
        Self::validate_dimensions(req.cols, req.rows)?;
        let canonical_cwd = {
            let admitter = self.inner.admitter.lock().await;
            admitter.admit_terminal_cwd(&req.cwd, req.worktree_path.as_deref())?
        };
        let key = SessionKey {
            thread_id: req.thread_id.clone(),
            terminal_id: req.terminal_id.clone(),
        };

        let old_handle = {
            let mut sessions = self.inner.sessions.lock().await;
            if let Some(existing) = sessions.get_mut(&key) {
                if let Some(task) = existing.pump_task.take() {
                    task.abort();
                }
                existing.running = false;
                existing.pty_handle.take()
            } else {
                None
            }
        };
        if let Some(handle) = old_handle {
            handle.close().await;
        }

        self.spawn_into_slot(key, canonical_cwd, req).await
    }

    async fn spawn_into_slot(
        &self,
        key: SessionKey,
        canonical_cwd: PathBuf,
        req: TerminalOpenRequest,
    ) -> Result<TerminalMetadata, TerminalError> {
        let supervisor = self.ensure_supervisor().await;
        let spawn_spec = SpawnPty {
            command: req.command,
            args: req.args,
            cwd: Some(canonical_cwd.clone()),
            env: req.env,
            replace_env: req.replace_env,
            cols: req.cols,
            rows: req.rows,
        };
        let SpawnedPty {
            pid,
            mut events,
            handle,
        } = supervisor.spawn(spawn_spec).await?;

        let service_clone = self.clone();
        let key_clone = key.clone();
        let scope_id = format!("{}:{}", key.thread_id, key.terminal_id);
        let run_id = req.run_id.clone();
        let osc_sink = self.inner.osc_sink.clone();

        let pump_task = tokio::spawn(async move {
            let mut osc_parser = OscStatusParser::new(scope_id, run_id);
            loop {
                match events.recv().await {
                    Ok(PtyEvent::Output(bytes)) => {
                        osc_parser.feed(&bytes, osc_sink.as_ref());
                        let text = String::from_utf8_lossy(&bytes).into_owned();
                        let mut sessions = service_clone.inner.sessions.lock().await;
                        if let Some(term) = sessions.get_mut(&key_clone) {
                            term.history.push(&text);
                            term.broadcast(TerminalStreamEvent::Output {
                                thread_id: key_clone.thread_id.clone(),
                                terminal_id: key_clone.terminal_id.clone(),
                                data: text,
                            });
                        } else {
                            break;
                        }
                    }
                    Ok(PtyEvent::Exit(code)) => {
                        if let Some(sink) = &osc_sink {
                            sink.clear_status(&format!(
                                "{}:{}",
                                key_clone.thread_id, key_clone.terminal_id
                            ));
                        }
                        let mut sessions = service_clone.inner.sessions.lock().await;
                        if let Some(term) = sessions.get_mut(&key_clone) {
                            term.running = false;
                            term.exit_code = Some(code);
                            term.pid = None;
                            term.pty_handle = None;
                            term.broadcast(TerminalStreamEvent::Exited {
                                thread_id: key_clone.thread_id.clone(),
                                terminal_id: key_clone.terminal_id.clone(),
                                exit_code: code,
                            });
                        }
                        break;
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        });

        let mut sessions = self.inner.sessions.lock().await;
        let entry = sessions
            .entry(key.clone())
            .or_insert_with(|| ManagedTerminal {
                key: key.clone(),
                cwd: canonical_cwd.clone(),
                worktree_path: None,
                cols: req.cols,
                rows: req.rows,
                pid: Some(pid),
                running: true,
                exit_code: None,
                pty_handle: None,
                pump_task: None,
                history: TerminalHistoryBuffer::default(),
                viewers: HashMap::new(),
            });
        entry.cwd = canonical_cwd;
        entry.worktree_path = req.worktree_path;
        entry.cols = req.cols;
        entry.rows = req.rows;
        entry.pid = Some(pid);
        entry.running = true;
        entry.exit_code = None;
        entry.pty_handle = Some(handle);
        entry.pump_task = Some(pump_task);

        let mut viewer_snapshots = Vec::new();
        for (vid, viewer) in &entry.viewers {
            viewer_snapshots.push((
                vid.clone(),
                entry.snapshot_payload(viewer.mode, viewer.max_history_bytes),
            ));
        }
        for (vid, snap) in viewer_snapshots {
            if let Some(viewer) = entry.viewers.get_mut(&vid) {
                viewer
                    .ack_window
                    .push(TerminalStreamEvent::Snapshot { snapshot: snap });
                viewer.wake.notify_one();
            }
        }

        Ok(entry.metadata())
    }

    /// Attaches a read-write viewer, delivering an initial history snapshot and live output.
    pub async fn attach(
        &self,
        thread_id: &str,
        terminal_id: &str,
        viewer_id: Option<String>,
        max_history_bytes: Option<usize>,
    ) -> Result<TerminalViewerHandle, TerminalError> {
        self.register_viewer(
            thread_id,
            terminal_id,
            viewer_id,
            ViewerAccessMode::ReadWrite,
            max_history_bytes,
            OutputAckWindow::default(),
        )
        .await
    }

    /// Resumes an existing live or retained inactive session (identical snapshot + live follow).
    pub async fn resume(
        &self,
        thread_id: &str,
        terminal_id: &str,
        viewer_id: Option<String>,
        max_history_bytes: Option<usize>,
    ) -> Result<TerminalViewerHandle, TerminalError> {
        self.attach(thread_id, terminal_id, viewer_id, max_history_bytes)
            .await
    }

    /// Attaches a strictly read-only observer viewer (cannot write, resize, signal, or clear).
    pub async fn observe(
        &self,
        thread_id: &str,
        terminal_id: &str,
        viewer_id: Option<String>,
        max_history_bytes: Option<usize>,
    ) -> Result<TerminalViewerHandle, TerminalError> {
        self.register_viewer(
            thread_id,
            terminal_id,
            viewer_id,
            ViewerAccessMode::ReadOnly,
            max_history_bytes,
            OutputAckWindow::default(),
        )
        .await
    }

    /// Attaches a viewer with custom `OutputAckWindow` bounds.
    pub async fn attach_with_window(
        &self,
        thread_id: &str,
        terminal_id: &str,
        viewer_id: Option<String>,
        mode: ViewerAccessMode,
        max_history_bytes: Option<usize>,
        ack_window: OutputAckWindow,
    ) -> Result<TerminalViewerHandle, TerminalError> {
        self.register_viewer(
            thread_id,
            terminal_id,
            viewer_id,
            mode,
            max_history_bytes,
            ack_window,
        )
        .await
    }

    async fn register_viewer(
        &self,
        thread_id: &str,
        terminal_id: &str,
        viewer_id: Option<String>,
        mode: ViewerAccessMode,
        max_history_bytes: Option<usize>,
        mut ack_window: OutputAckWindow,
    ) -> Result<TerminalViewerHandle, TerminalError> {
        let key = SessionKey {
            thread_id: thread_id.to_owned(),
            terminal_id: terminal_id.to_owned(),
        };
        let vid = viewer_id.unwrap_or_else(|| {
            let seq = self
                .inner
                .next_viewer_seq
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            format!("viewer:{seq}")
        });
        let wake = Arc::new(Notify::new());

        let mut sessions = self.inner.sessions.lock().await;
        let term = sessions.get_mut(&key).ok_or_else(|| TerminalError::NotFound {
            thread_id: thread_id.to_owned(),
            terminal_id: terminal_id.to_owned(),
        })?;
        let snap = term.snapshot_payload(mode, max_history_bytes);
        ack_window.push(TerminalStreamEvent::Snapshot { snapshot: snap });
        wake.notify_one();
        term.viewers.insert(
            vid.clone(),
            ViewerState {
                mode,
                max_history_bytes,
                ack_window,
                wake: Arc::clone(&wake),
            },
        );
        Ok(TerminalViewerHandle {
            service: self.clone(),
            thread_id: thread_id.to_owned(),
            terminal_id: terminal_id.to_owned(),
            viewer_id: vid,
            mode,
            wake,
        })
    }

    async fn pull_viewer_events(
        &self,
        thread_id: &str,
        terminal_id: &str,
        viewer_id: &str,
    ) -> Result<Vec<TerminalStreamEvent>, TerminalError> {
        let key = SessionKey {
            thread_id: thread_id.to_owned(),
            terminal_id: terminal_id.to_owned(),
        };
        let mut sessions = self.inner.sessions.lock().await;
        let term = sessions.get_mut(&key).ok_or_else(|| TerminalError::NotFound {
            thread_id: thread_id.to_owned(),
            terminal_id: terminal_id.to_owned(),
        })?;
        let mut resync = {
            let v = term
                .viewers
                .get(viewer_id)
                .ok_or_else(|| TerminalError::ViewerNotFound(viewer_id.to_owned()))?;
            v.ack_window.needs_resync().then(|| term.snapshot_payload(v.mode, v.max_history_bytes))
        };
        let viewer = term
            .viewers
            .get_mut(viewer_id)
            .ok_or_else(|| TerminalError::ViewerNotFound(viewer_id.to_owned()))?;
        Ok(viewer.ack_window.drain_sendable(|| {
            resync.take().expect("drain requests one snapshot only on overflow")
        }))
    }

    async fn ack_viewer_output(
        &self,
        thread_id: &str,
        terminal_id: &str,
        viewer_id: &str,
        count: usize,
    ) -> Result<(), TerminalError> {
        let key = SessionKey {
            thread_id: thread_id.to_owned(),
            terminal_id: terminal_id.to_owned(),
        };
        let mut sessions = self.inner.sessions.lock().await;
        let term = sessions.get_mut(&key).ok_or_else(|| TerminalError::NotFound {
            thread_id: thread_id.to_owned(),
            terminal_id: terminal_id.to_owned(),
        })?;
        let viewer = term
            .viewers
            .get_mut(viewer_id)
            .ok_or_else(|| TerminalError::ViewerNotFound(viewer_id.to_owned()))?;
        viewer.ack_window.ack(count);
        viewer.wake.notify_one();
        Ok(())
    }

    async fn detach_viewer(&self, thread_id: &str, terminal_id: &str, viewer_id: &str) {
        let key = SessionKey {
            thread_id: thread_id.to_owned(),
            terminal_id: terminal_id.to_owned(),
        };
        let mut sessions = self.inner.sessions.lock().await;
        if let Some(term) = sessions.get_mut(&key) {
            term.viewers.remove(viewer_id);
        }
    }

    async fn active_handle(
        &self,
        thread_id: &str,
        terminal_id: &str,
    ) -> Result<LivePtyHandle, TerminalError> {
        let key = SessionKey {
            thread_id: thread_id.to_owned(),
            terminal_id: terminal_id.to_owned(),
        };
        let sessions = self.inner.sessions.lock().await;
        let term = sessions.get(&key).ok_or_else(|| TerminalError::NotFound {
            thread_id: thread_id.to_owned(),
            terminal_id: terminal_id.to_owned(),
        })?;
        term.pty_handle
            .clone()
            .filter(|_| term.running)
            .ok_or_else(|| TerminalError::NotRunning {
                thread_id: thread_id.to_owned(),
                terminal_id: terminal_id.to_owned(),
            })
    }

    pub async fn write(
        &self,
        thread_id: &str,
        terminal_id: &str,
        data: &[u8],
    ) -> Result<(), TerminalError> {
        if data.len() > TERMINAL_WRITE_MAX_LENGTH {
            return Err(TerminalError::WriteTooLarge);
        }
        let handle = self.active_handle(thread_id, terminal_id).await?;
        handle.write(data.to_vec()).await
    }

    pub async fn resize(
        &self,
        thread_id: &str,
        terminal_id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<(), TerminalError> {
        Self::validate_dimensions(cols, rows)?;
        let handle = self.active_handle(thread_id, terminal_id).await?;
        handle.resize(cols, rows).await?;
        let key = SessionKey {
            thread_id: thread_id.to_owned(),
            terminal_id: terminal_id.to_owned(),
        };
        let mut sessions = self.inner.sessions.lock().await;
        if let Some(term) = sessions.get_mut(&key) {
            term.cols = cols;
            term.rows = rows;
        }
        Ok(())
    }

    pub async fn signal(
        &self,
        thread_id: &str,
        terminal_id: &str,
        signal: PtySignal,
    ) -> Result<(), TerminalError> {
        let handle = self.active_handle(thread_id, terminal_id).await?;
        handle.signal(signal).await
    }

    pub async fn clear(&self, thread_id: &str, terminal_id: &str) -> Result<(), TerminalError> {
        let key = SessionKey {
            thread_id: thread_id.to_owned(),
            terminal_id: terminal_id.to_owned(),
        };
        let mut sessions = self.inner.sessions.lock().await;
        let term = sessions.get_mut(&key).ok_or_else(|| TerminalError::NotFound {
            thread_id: thread_id.to_owned(),
            terminal_id: terminal_id.to_owned(),
        })?;
        term.history.clear();
        term.broadcast(TerminalStreamEvent::Cleared {
            thread_id: thread_id.to_owned(),
            terminal_id: terminal_id.to_owned(),
        });
        Ok(())
    }

    pub async fn metadata(
        &self,
        thread_id: &str,
        terminal_id: &str,
    ) -> Result<TerminalMetadata, TerminalError> {
        let key = SessionKey {
            thread_id: thread_id.to_owned(),
            terminal_id: terminal_id.to_owned(),
        };
        let sessions = self.inner.sessions.lock().await;
        sessions
            .get(&key)
            .map(ManagedTerminal::metadata)
            .ok_or_else(|| TerminalError::NotFound {
                thread_id: thread_id.to_owned(),
                terminal_id: terminal_id.to_owned(),
            })
    }

    /// Closes one terminal session and reaps its `canicode_native::pty` actor cleanly.
    pub async fn close(&self, thread_id: &str, terminal_id: &str) -> Result<(), TerminalError> {
        let key = SessionKey {
            thread_id: thread_id.to_owned(),
            terminal_id: terminal_id.to_owned(),
        };
        let removed = {
            let mut sessions = self.inner.sessions.lock().await;
            sessions.remove(&key)
        };
        let Some(mut term) = removed else {
            return Ok(());
        };
        for viewer in term.viewers.values() {
            viewer.wake.notify_one();
        }
        if let Some(sink) = &self.inner.osc_sink {
            sink.clear_status(&format!("{thread_id}:{terminal_id}"));
        }
        if let Some(task) = term.pump_task.take() {
            task.abort();
        }
        if let Some(handle) = term.pty_handle.take() {
            handle.close().await;
        }
        Ok(())
    }

    /// Closes all terminal sessions belonging to `thread_id` (used by `terminal.cleanup` outbox effect).
    pub async fn close_thread_terminals(&self, thread_id: &str) -> usize {
        let terminal_ids: Vec<String> = {
            let sessions = self.inner.sessions.lock().await;
            sessions
                .keys()
                .filter(|k| k.thread_id == thread_id)
                .map(|k| k.terminal_id.clone())
                .collect()
        };
        let count = terminal_ids.len();
        for tid in terminal_ids {
            let _ = self.close(thread_id, &tid).await;
        }
        count
    }

    /// Stops every managed PTY session and shuts down the `PtySupervisor`.
    pub async fn shutdown(&self) {
        let keys: Vec<SessionKey> = {
            let sessions = self.inner.sessions.lock().await;
            sessions.keys().cloned().collect()
        };
        for key in keys {
            let _ = self.close(&key.thread_id, &key.terminal_id).await;
        }
        let sup = self.inner.supervisor.lock().await.take();
        if let Some(sup) = sup {
            sup.shutdown().await;
        }
    }
}
