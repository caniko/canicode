#![forbid(unsafe_code)]

//! Concrete shared utilities for provider drivers:
//! - Process-group reaper (`ProcessGroupReaper` / `ManagedChildProcess`)
//! - LF-delimited line & JSON-RPC framer (`JsonLineFramer`, `StdioJsonSession`)
//! - `executedModel` evidence recorder (`ExecutedModelRecorder`, `PaidProbeGuard`)
//! - Redacted trace buffer (`RedactedTraceBuffer`, `redact_sensitive_text`)
//! - Shared permission gate (`PermissionGate` / `canUseTool`) & usage record aggregation.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io;
use std::path::Path;
use std::process::{ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::LazyLock;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex as AsyncMutex;

use crate::traits::{ProviderTurnHandle, RunId};

/// Default per-line record ceiling (16 MiB) preventing OOM on unbounded provider output.
pub const DEFAULT_MAX_RECORD_BYTES: usize = 16 * 1024 * 1024;

/// Default graceful termination window before escalating from `SIGTERM` to `SIGKILL`.
pub const DEFAULT_REAP_GRACE: Duration = Duration::from_millis(500);

// ---------------------------------------------------------------------------
// Process-group reaper
// ---------------------------------------------------------------------------

/// Signals an entire Unix process group (`-pgid`), falling back gracefully if already gone.
#[cfg(unix)]
pub fn signal_process_group(pgid: u32, force_kill: bool) {
    use nix::sys::signal::{Signal, killpg};
    use nix::unistd::Pid;

    let Ok(raw_pid) = i32::try_from(pgid) else {
        return;
    };
    if raw_pid <= 0 {
        return;
    }
    let sig = if force_kill {
        Signal::SIGKILL
    } else {
        Signal::SIGTERM
    };
    let _ = killpg(Pid::from_raw(raw_pid), sig);
}

#[cfg(not(unix))]
pub fn signal_process_group(_pgid: u32, _force_kill: bool) {}

/// Guard that guarantees a spawned process group is reaped if dropped without explicit shutdown.
pub struct ProcessGroupReaper {
    pgid: Option<u32>,
    reaped: AtomicBool,
}

impl ProcessGroupReaper {
    pub fn new(pgid: Option<u32>) -> Self {
        Self {
            pgid,
            reaped: AtomicBool::new(false),
        }
    }

    pub fn pgid(&self) -> Option<u32> {
        self.pgid
    }

    pub fn mark_reaped(&self) {
        self.reaped.store(true, Ordering::SeqCst);
    }

    pub fn is_reaped(&self) -> bool {
        self.reaped.load(Ordering::SeqCst)
    }

    pub fn signal_terminate(&self) {
        if let Some(pgid) = self.pgid
            && !self.is_reaped()
        {
            signal_process_group(pgid, false);
        }
    }

    pub fn signal_kill(&self) {
        if let Some(pgid) = self.pgid
            && !self.is_reaped()
        {
            signal_process_group(pgid, true);
        }
    }
}

impl Drop for ProcessGroupReaper {
    fn drop(&mut self) {
        if !self.reaped.swap(true, Ordering::SeqCst)
            && let Some(pgid) = self.pgid
        {
            signal_process_group(pgid, true);
        }
    }
}

/// A spawned child process isolated in its own Unix process group with guaranteed group reaping.
pub struct ManagedChildProcess {
    child: Child,
    reaper: ProcessGroupReaper,
    stdin: Option<ChildStdin>,
    stdout: Option<ChildStdout>,
    stderr: Option<ChildStderr>,
}

impl ManagedChildProcess {
    pub fn spawn(
        program: &str,
        args: &[String],
        cwd: Option<&Path>,
        env_overrides: &BTreeMap<String, String>,
    ) -> io::Result<Self> {
        let mut cmd = Command::new(program);
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        for (k, v) in env_overrides {
            cmd.env(k, v);
        }
        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = {
            let mut attempts = 0u8;
            loop {
                match cmd.spawn() {
                    Ok(c) => break c,
                    Err(err)
                        if err.kind() == io::ErrorKind::ExecutableFileBusy && attempts < 5 =>
                    {
                        attempts += 1;
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(err) => return Err(err),
                }
            }
        };
        let pgid = child.id();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        Ok(Self {
            child,
            reaper: ProcessGroupReaper::new(pgid),
            stdin,
            stdout,
            stderr,
        })
    }

    pub fn pgid(&self) -> Option<u32> {
        self.reaper.pgid()
    }

    pub fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.stdin.take()
    }

    pub fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.stdout.take()
    }

    pub fn take_stderr(&mut self) -> Option<ChildStderr> {
        self.stderr.take()
    }

    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        let status = self.child.try_wait()?;
        if status.is_some() {
            self.reaper.mark_reaped();
        }
        Ok(status)
    }

    pub async fn wait(&mut self) -> io::Result<ExitStatus> {
        let status = self.child.wait().await?;
        self.reaper.mark_reaped();
        Ok(status)
    }

    /// Gracefully terminates the entire process group (`SIGTERM`, grace window, then `SIGKILL`)
    /// and reaps the child exit status to avoid zombies.
    pub async fn terminate_and_reap(&mut self, grace: Duration) -> io::Result<ExitStatus> {
        if let Some(status) = self.try_wait()? {
            return Ok(status);
        }
        self.reaper.signal_terminate();
        match tokio::time::timeout(grace, self.child.wait()).await {
            Ok(res) => {
                self.reaper.mark_reaped();
                res
            }
            Err(_) => {
                self.reaper.signal_kill();
                let _ = self.child.start_kill();
                let status = self.child.wait().await?;
                self.reaper.mark_reaped();
                Ok(status)
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Line & JSON-RPC framer
// ---------------------------------------------------------------------------

/// Output returned by feeding a chunk into [`JsonLineFramer`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FramerOutput {
    pub lines: Vec<String>,
    pub dropped_lengths: Vec<usize>,
}

/// LF-delimited line framer stripping only trailing `\r` (preserving U+2028/U+2029 verbatim)
/// and capping memory usage per record at `max_record_bytes`.
#[derive(Clone, Debug)]
pub struct JsonLineFramer {
    max_record_bytes: usize,
    buffer: Vec<u8>,
    dropping: bool,
    dropped_len: usize,
}

impl Default for JsonLineFramer {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_RECORD_BYTES)
    }
}

impl JsonLineFramer {
    pub fn new(max_record_bytes: usize) -> Self {
        Self {
            max_record_bytes: max_record_bytes.max(64),
            buffer: Vec::new(),
            dropping: false,
            dropped_len: 0,
        }
    }

    pub fn push_bytes(&mut self, chunk: &[u8]) -> FramerOutput {
        let mut out = FramerOutput::default();
        let mut start = 0usize;
        while start < chunk.len() {
            let nl = chunk[start..].iter().position(|&b| b == b'\n');
            let end = match nl {
                Some(rel) => start + rel,
                None => chunk.len(),
            };
            let segment = &chunk[start..end];
            if self.dropping {
                self.dropped_len = self.dropped_len.saturating_add(segment.len());
            } else if self.buffer.len().saturating_add(segment.len()) > self.max_record_bytes {
                self.dropped_len = self.buffer.len().saturating_add(segment.len());
                out.dropped_lengths.push(self.dropped_len);
                self.buffer.clear();
                self.dropping = true;
            } else {
                self.buffer.extend_from_slice(segment);
            }

            let Some(_) = nl else {
                break;
            };
            if !self.dropping && !self.buffer.is_empty() {
                if self.buffer.last() == Some(&b'\r') {
                    self.buffer.pop();
                }
                if !self.buffer.is_empty() {
                    let line = String::from_utf8_lossy(&self.buffer).into_owned();
                    out.lines.push(line);
                }
            }
            self.buffer.clear();
            self.dropping = false;
            self.dropped_len = 0;
            start = end + 1;
        }
        out
    }

    /// Flushes any remaining unterminated record on EOF.
    pub fn finish(&mut self) -> Option<String> {
        if self.dropping || self.buffer.is_empty() {
            self.buffer.clear();
            self.dropping = false;
            self.dropped_len = 0;
            return None;
        }
        if self.buffer.last() == Some(&b'\r') {
            self.buffer.pop();
        }
        if self.buffer.is_empty() {
            return None;
        }
        let line = String::from_utf8_lossy(&self.buffer).into_owned();
        self.buffer.clear();
        Some(line)
    }
}

/// Minimal JSON-RPC 2.0 envelope representation for stdio JSON-RPC providers.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcEnvelope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jsonrpc: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcErrorObject>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcErrorObject {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl JsonRpcEnvelope {
    pub fn request(id: impl Into<Value>, method: impl Into<String>, params: Value) -> Self {
        Self {
            jsonrpc: Some("2.0".to_string()),
            id: Some(id.into()),
            method: Some(method.into()),
            params: Some(params),
            result: None,
            error: None,
        }
    }

    pub fn notification(method: impl Into<String>, params: Value) -> Self {
        Self {
            jsonrpc: Some("2.0".to_string()),
            id: None,
            method: Some(method.into()),
            params: Some(params),
            result: None,
            error: None,
        }
    }

    pub fn result_response(id: Value, result: Value) -> Self {
        Self {
            jsonrpc: Some("2.0".to_string()),
            id: Some(id),
            method: None,
            params: None,
            result: Some(result),
            error: None,
        }
    }

    pub fn error_response(id: Value, code: i64, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: Some("2.0".to_string()),
            id: Some(id),
            method: None,
            params: None,
            result: None,
            error: Some(JsonRpcErrorObject {
                code,
                message: message.into(),
                data: None,
            }),
        }
    }

    pub fn is_server_request(&self) -> bool {
        self.id.is_some() && self.method.is_some()
    }

    pub fn is_notification(&self) -> bool {
        self.id.is_none() && self.method.is_some()
    }

    pub fn is_response(&self) -> bool {
        self.id.is_some() && self.method.is_none()
    }
}

/// Thin stdio JSON-line session owning a [`ManagedChildProcess`] with redacted tracing.
pub struct StdioJsonSession {
    child: AsyncMutex<ManagedChildProcess>,
    stdin: AsyncMutex<Option<ChildStdin>>,
    stdout: AsyncMutex<ChildStdout>,
    framer: AsyncMutex<JsonLineFramer>,
    buffered_lines: AsyncMutex<VecDeque<String>>,
    trace: Arc<RedactedTraceBuffer>,
    pgid: Option<u32>,
}

impl StdioJsonSession {
    pub fn spawn(
        program: &str,
        args: &[String],
        cwd: Option<&Path>,
        env_overrides: &BTreeMap<String, String>,
        trace: Arc<RedactedTraceBuffer>,
    ) -> io::Result<Self> {
        let mut managed = ManagedChildProcess::spawn(program, args, cwd, env_overrides)?;
        let pgid = managed.pgid();
        let stdin = managed.take_stdin();
        let stdout = managed
            .take_stdout()
            .ok_or_else(|| io::Error::other("child stdout unavailable"))?;
        if let Some(mut stderr) = managed.take_stderr() {
            let stderr_trace = Arc::clone(&trace);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let mut framer = JsonLineFramer::new(64 * 1024);
                while let Ok(n) = stderr.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    for line in framer.push_bytes(&buf[..n]).lines {
                        stderr_trace.record("stderr", "log", Value::String(line));
                    }
                }
                if let Some(tail) = framer.finish() {
                    stderr_trace.record("stderr", "log", Value::String(tail));
                }
            });
        }
        Ok(Self {
            child: AsyncMutex::new(managed),
            stdin: AsyncMutex::new(stdin),
            stdout: AsyncMutex::new(stdout),
            framer: AsyncMutex::new(JsonLineFramer::default()),
            buffered_lines: AsyncMutex::new(VecDeque::new()),
            trace,
            pgid,
        })
    }

    pub fn pgid(&self) -> Option<u32> {
        self.pgid
    }

    pub async fn send_json(&self, value: &Value) -> io::Result<()> {
        self.trace.record("outbound", "json", value.clone());
        let mut payload = serde_json::to_vec(value)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
        payload.push(b'\n');
        let mut guard = self.stdin.lock().await;
        let stdin = guard
            .as_mut()
            .ok_or_else(|| io::Error::new(io::ErrorKind::BrokenPipe, "stdin closed"))?;
        stdin.write_all(&payload).await?;
        stdin.flush().await
    }

    pub async fn close_stdin(&self) {
        let mut guard = self.stdin.lock().await;
        if let Some(mut stdin) = guard.take() {
            let _ = stdin.shutdown().await;
        }
    }

    pub async fn next_json(&self) -> io::Result<Option<Value>> {
        loop {
            if let Some(line) = self.buffered_lines.lock().await.pop_front() {
                if let Ok(val) = serde_json::from_str::<Value>(&line) {
                    self.trace.record("inbound", "json", val.clone());
                    return Ok(Some(val));
                }
                self.trace.record("inbound", "non_json", Value::String(line));
                continue;
            }

            let mut buf = [0u8; 8192];
            let read = self.stdout.lock().await.read(&mut buf).await?;
            if read == 0 {
                if let Some(tail) = self.framer.lock().await.finish()
                    && let Ok(val) = serde_json::from_str::<Value>(&tail)
                {
                    self.trace.record("inbound", "json", val.clone());
                    return Ok(Some(val));
                }
                return Ok(None);
            }

            let framed = self.framer.lock().await.push_bytes(&buf[..read]);
            if !framed.dropped_lengths.is_empty() {
                self.trace.record(
                    "inbound",
                    "dropped_oversize",
                    serde_json::json!({ "lengths": framed.dropped_lengths }),
                );
            }
            if !framed.lines.is_empty() {
                self.buffered_lines.lock().await.extend(framed.lines);
            }
        }
    }

    pub async fn terminate_and_reap(&self, grace: Duration) -> io::Result<ExitStatus> {
        self.close_stdin().await;
        self.child.lock().await.terminate_and_reap(grace).await
    }
}

// ---------------------------------------------------------------------------
// executedModel evidence recorder & paid-probe guard
// ---------------------------------------------------------------------------

/// Recorded runtime evidence of the model a provider actually executed for a turn.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutedModelEvidence {
    pub run_id: RunId,
    pub provider_driver: String,
    pub provider_session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_turn_id: Option<String>,
    pub requested_model: String,
    pub executed_model: String,
    pub source: String,
    pub observed_at: String,
}

impl ExecutedModelEvidence {
    pub fn drifted(&self) -> bool {
        self.requested_model != self.executed_model
    }

    /// Formats the user-visible drift note matching `subagentProjection.ts:withExecutedModelNote`.
    pub fn drift_note(&self) -> Option<String> {
        if !self.drifted() {
            return None;
        }
        Some(format!(
            "Requested model {}; the provider reported running {}.",
            self.requested_model, self.executed_model
        ))
    }
}

/// Thread-safe recorder for `executedModel` evidence across turns.
#[derive(Clone, Debug, Default)]
pub struct ExecutedModelRecorder {
    records: Arc<Mutex<Vec<ExecutedModelEvidence>>>,
}

impl ExecutedModelRecorder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record(
        &self,
        run_id: RunId,
        provider_driver: impl Into<String>,
        provider_session_id: impl Into<String>,
        provider_turn_id: Option<String>,
        requested_model: impl Into<String>,
        executed_model: impl Into<String>,
        source: impl Into<String>,
    ) -> ExecutedModelEvidence {
        let evidence = ExecutedModelEvidence {
            run_id,
            provider_driver: provider_driver.into(),
            provider_session_id: provider_session_id.into(),
            provider_turn_id,
            requested_model: requested_model.into(),
            executed_model: executed_model.into(),
            source: source.into(),
            observed_at: Utc::now().to_rfc3339(),
        };
        if let Ok(mut guard) = self.records.lock() {
            guard.push(evidence.clone());
        }
        evidence
    }

    pub fn latest_for_run(&self, run_id: &RunId) -> Option<ExecutedModelEvidence> {
        self.records
            .lock()
            .ok()?
            .iter()
            .rev()
            .find(|r| &r.run_id == run_id)
            .cloned()
    }

    pub fn all(&self) -> Vec<ExecutedModelEvidence> {
        self.records
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }
}

/// Tracks whether any paid inference probe was ever issued during health/capability checks.
#[derive(Clone, Debug, Default)]
pub struct PaidProbeGuard {
    paid_probes: Arc<AtomicU64>,
}

impl PaidProbeGuard {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record_paid_probe(&self) {
        self.paid_probes.fetch_add(1, Ordering::SeqCst);
    }

    pub fn count(&self) -> u64 {
        self.paid_probes.load(Ordering::SeqCst)
    }
}

// ---------------------------------------------------------------------------
// Redacted trace helper
// ---------------------------------------------------------------------------

static BEARER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}").expect("valid"));
static API_KEY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b")
        .expect("valid")
});
static JWT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b").expect("valid")
});
static PEM_PRIVATE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----")
        .expect("valid")
});

const REDACTED: &str = "[REDACTED]";

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.contains("token")
        || lower.contains("secret")
        || lower.contains("password")
        || lower.contains("api_key")
        || lower.contains("apikey")
        || lower == "authorization"
        || lower == "cookie"
        || lower == "set-cookie"
        || lower.contains("private_key")
        || lower.contains("privatekey")
}

pub fn redact_sensitive_text(input: &str) -> String {
    let s = PEM_PRIVATE_RE.replace_all(input, "[REDACTED_PRIVATE_KEY]");
    let s = BEARER_RE.replace_all(&s, "$1 [REDACTED]");
    let s = API_KEY_RE.replace_all(&s, REDACTED);
    JWT_RE.replace_all(&s, REDACTED).into_owned()
}

pub fn redact_json_value(value: &Value) -> Value {
    match value {
        Value::String(s) => Value::String(redact_sensitive_text(s)),
        Value::Array(items) => Value::Array(items.iter().map(redact_json_value).collect()),
        Value::Object(map) => {
            let mut out = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                if is_sensitive_key(k) {
                    out.insert(k.clone(), Value::String(REDACTED.to_string()));
                } else {
                    out.insert(k.clone(), redact_json_value(v));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactedTraceEntry {
    pub timestamp: String,
    pub direction: String,
    pub kind: String,
    pub payload: Value,
}

#[derive(Clone, Debug)]
pub struct RedactedTraceBuffer {
    max_entries: usize,
    entries: Arc<Mutex<VecDeque<RedactedTraceEntry>>>,
}

impl Default for RedactedTraceBuffer {
    fn default() -> Self {
        Self::new(256)
    }
}

impl RedactedTraceBuffer {
    pub fn new(max_entries: usize) -> Self {
        Self {
            max_entries: max_entries.max(1),
            entries: Arc::new(Mutex::new(VecDeque::new())),
        }
    }

    pub fn record(&self, direction: &str, kind: &str, payload: Value) {
        let entry = RedactedTraceEntry {
            timestamp: Utc::now().to_rfc3339(),
            direction: direction.to_string(),
            kind: kind.to_string(),
            payload: redact_json_value(&payload),
        };
        if let Ok(mut guard) = self.entries.lock() {
            while guard.len() >= self.max_entries {
                guard.pop_front();
            }
            guard.push_back(entry);
        }
    }

    pub fn snapshot(&self) -> Vec<RedactedTraceEntry> {
        self.entries
            .lock()
            .map(|g| g.iter().cloned().collect())
            .unwrap_or_default()
    }
}

// ---------------------------------------------------------------------------
// Permission gate (`canUseTool`) & stream/turn outcome records
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolPermissionRequest {
    pub run_id: RunId,
    pub tool_name: String,
    pub input: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "behavior", rename_all = "camelCase")]
pub enum ToolPermissionDecision {
    Allow {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        updated_input: Option<Value>,
    },
    Deny {
        message: String,
        #[serde(default)]
        interrupt: bool,
    },
}

/// Interactive tool permission callback (`canUseTool`) shared across drivers.
#[async_trait]
pub trait PermissionGate: Send + Sync {
    async fn can_use_tool(&self, request: ToolPermissionRequest) -> ToolPermissionDecision;
}

/// Permission gate that allows every tool call unmodified.
pub struct AllowAllPermissionGate;

#[async_trait]
impl PermissionGate for AllowAllPermissionGate {
    async fn can_use_tool(&self, _request: ToolPermissionRequest) -> ToolPermissionDecision {
        ToolPermissionDecision::Allow {
            updated_input: None,
        }
    }
}

/// Permission gate that denies every tool call (fail-closed default for read-only/unattended modes).
pub struct DenyAllPermissionGate {
    pub message: String,
    pub interrupt: bool,
}

#[async_trait]
impl PermissionGate for DenyAllPermissionGate {
    async fn can_use_tool(&self, _request: ToolPermissionRequest) -> ToolPermissionDecision {
        ToolPermissionDecision::Deny {
            message: self.message.clone(),
            interrupt: self.interrupt,
        }
    }
}

/// Closure-backed permission gate for custom policies and tests.
pub struct FnPermissionGate<F> {
    func: F,
}

impl<F> FnPermissionGate<F>
where
    F: Fn(ToolPermissionRequest) -> ToolPermissionDecision + Send + Sync,
{
    pub fn new(func: F) -> Self {
        Self { func }
    }
}

#[async_trait]
impl<F> PermissionGate for FnPermissionGate<F>
where
    F: Fn(ToolPermissionRequest) -> ToolPermissionDecision + Send + Sync,
{
    async fn can_use_tool(&self, request: ToolPermissionRequest) -> ToolPermissionDecision {
        (self.func)(request)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DriverStreamEvent {
    SessionStarted {
        provider_session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
    },
    TextDelta {
        text: String,
    },
    ToolCall {
        tool_name: String,
        input: Value,
    },
    PermissionResolved {
        tool_name: String,
        allowed: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    ModelExecuted {
        executed_model: String,
        source: String,
    },
    UsageObserved {
        usage: UsageRecord,
    },
    TurnCompleted {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
    TurnCancelled {
        reason: String,
    },
    AuthError {
        message: String,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnExecutionOutcome {
    pub handle: ProviderTurnHandle,
    pub text: String,
    pub events: Vec<DriverStreamEvent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executed_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageRecord>,
    pub cancelled: bool,
}

/// Shared detector for provider authentication failures across CLI/HTTP/ACP adapters.
pub fn is_auth_error_text(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("401")
        || lower.contains("unauthorized")
        || lower.contains("authentication_failed")
        || lower.contains("authentication failed")
        || lower.contains("invalid_api_key")
        || lower.contains("invalid api key")
        || lower.contains("no api key")
        || lower.contains("oauth token has expired")
        || lower.contains("refresh_token_reused")
        || lower.contains("not logged in")
        || lower.contains("please run /login")
        || lower.contains("sign in required")
        || lower.contains("sign-in required")
        || lower.contains("unauthenticated")
        || lower.contains("expired token")
}

// ---------------------------------------------------------------------------
// Usage records & canonical cross-provider aggregation
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UsageSpeed {
    Standard,
    Fast,
    Ultrafast,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageTokenTotals {
    pub uncached_input_tokens: u64,
    pub cached_input_tokens: u64,
    pub cache_creation_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_tokens: u64,
}

impl UsageTokenTotals {
    pub fn total_tokens(&self) -> u64 {
        self.uncached_input_tokens
            .saturating_add(self.cached_input_tokens)
            .saturating_add(self.cache_creation_tokens)
            .saturating_add(self.output_tokens)
    }

    pub fn max_channels(&self, other: &Self) -> Self {
        Self {
            uncached_input_tokens: self.uncached_input_tokens.max(other.uncached_input_tokens),
            cached_input_tokens: self.cached_input_tokens.max(other.cached_input_tokens),
            cache_creation_tokens: self.cache_creation_tokens.max(other.cache_creation_tokens),
            output_tokens: self.output_tokens.max(other.output_tokens),
            reasoning_tokens: self.reasoning_tokens.max(other.reasoning_tokens),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRecord {
    pub provider: String,
    pub timestamp_ms: i64,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate_model: Option<String>,
    pub session_id: String,
    pub totals: UsageTokenTotals,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_creation_1h_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reported_cost_usd: Option<f64>,
    pub speed: UsageSpeed,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dedupe_key: Option<String>,
}

/// Parses an ISO-8601 timestamp string or numeric epoch milliseconds into epoch ms.
pub fn parse_timestamp_ms(value: Option<&Value>) -> Option<i64> {
    let val = value?;
    if let Some(n) = val.as_i64() {
        return Some(n);
    }
    if let Some(f) = val.as_f64()
        && f.is_finite()
    {
        return Some(f.trunc() as i64);
    }
    if let Some(s) = val.as_str() {
        return chrono::DateTime::parse_from_rfc3339(s)
            .ok()
            .map(|dt| dt.timestamp_millis());
    }
    None
}

/// Extracts a non-negative integer token count from an arbitrary JSON value.
pub fn token_count(value: Option<&Value>) -> u64 {
    let Some(val) = value else { return 0 };
    if let Some(u) = val.as_u64() {
        return u;
    }
    if let Some(i) = val.as_i64() {
        return i.max(0) as u64;
    }
    if let Some(f) = val.as_f64()
        && f.is_finite()
        && f > 0.0
    {
        return f.trunc() as u64;
    }
    0
}

/// Aggregates usage records across providers in canonical priority order:
/// - Within Claude, duplicate `dedupe_key` blocks merge using the max of each token channel.
/// - Across readers, the first duplicate `dedupe_key` wins (matching `BUILT_IN_USAGE_DRIVERS`).
pub fn aggregate_usage_records(records: impl IntoIterator<Item = UsageRecord>) -> Vec<UsageRecord> {
    let mut out: Vec<UsageRecord> = Vec::new();
    let mut claude_index: HashMap<String, usize> = HashMap::new();
    let mut seen_keys: HashSet<String> = HashSet::new();

    for record in records {
        if let Some(key) = &record.dedupe_key {
            if record.provider == "claude" {
                if let Some(&idx) = claude_index.get(key) {
                    let existing = &mut out[idx];
                    existing.totals = existing.totals.max_channels(&record.totals);
                    existing.cache_creation_1h_tokens = match (
                        existing.cache_creation_1h_tokens,
                        record.cache_creation_1h_tokens,
                    ) {
                        (Some(a), Some(b)) => Some(a.max(b)),
                        (Some(a), None) => Some(a),
                        (None, Some(b)) => Some(b),
                        (None, None) => None,
                    };
                    if existing.reported_cost_usd.is_none() {
                        existing.reported_cost_usd = record.reported_cost_usd;
                    }
                    continue;
                }
                if !seen_keys.insert(key.clone()) {
                    continue;
                }
                claude_index.insert(key.clone(), out.len());
                out.push(record);
            } else {
                if !seen_keys.insert(key.clone()) {
                    continue;
                }
                out.push(record);
            }
        } else {
            out.push(record);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn json_line_framer_preserves_unicode_separators_and_caps_oversize() {
        let mut framer = JsonLineFramer::new(128);
        let input = format!("{{\"text\":\"a\u{2028}b\u{2029}c\"}}\r\n{{\"ok\":true}}\n");
        let out = framer.push_bytes(input.as_bytes());
        assert_eq!(out.dropped_lengths, Vec::<usize>::new());
        assert_eq!(out.lines.len(), 2);
        assert!(out.lines[0].contains('\u{2028}'));
        assert!(out.lines[0].contains('\u{2029}'));
        assert_eq!(out.lines[1], r#"{"ok":true}"#);

        let huge = format!("{}\n{{\"after\":1}}\n", "x".repeat(200));
        let out2 = framer.push_bytes(huge.as_bytes());
        assert_eq!(out2.dropped_lengths, vec![200]);
        assert_eq!(out2.lines, vec![r#"{"after":1}"#]);
    }

    #[test]
    fn redaction_scrubs_secrets_and_bearer_tokens() {
        let trace = RedactedTraceBuffer::new(4);
        trace.record(
            "outbound",
            "req",
            json!({
                "authorization": "Bearer sk-ant-secretvalue1234567890",
                "nested": {
                    "apiKey": "sk-1234567890abcdef123456",
                    "note": "header Bearer abcdef123456 and AIzaSyDummyKey1234567890123456"
                }
            }),
        );
        let snap = trace.snapshot();
        assert_eq!(snap.len(), 1);
        let dumped = serde_json::to_string(&snap[0].payload).unwrap();
        assert!(!dumped.contains("sk-ant-secretvalue"));
        assert!(!dumped.contains("sk-1234567890"));
        assert!(!dumped.contains("AIzaSyDummyKey"));
        assert!(!dumped.contains("abcdef123456"));
    }

    #[tokio::test]
    async fn process_group_reaper_terminates_child_and_grandchild() {
        #[cfg(unix)]
        {
            let mut child = ManagedChildProcess::spawn(
                "sh",
                &["-c".to_string(), "sleep 60 & wait".to_string()],
                None,
                &BTreeMap::new(),
            )
            .expect("spawn sh");
            assert!(child.pgid().is_some());
            let status = child
                .terminate_and_reap(Duration::from_millis(150))
                .await
                .expect("reaped");
            assert!(!status.success());
        }
    }
}
