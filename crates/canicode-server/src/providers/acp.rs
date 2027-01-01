#![forbid(unsafe_code)]

//! ACP JSON-RPC 2.0 stdio bridge and `acpRegistry` `ProviderRuntime` adapter (P4B).
//!
//! Built directly over `canicode_native::provider::acp` (`OmpAcpSupport`, `evidence`,
//! `output`, `recovery`), preserving:
//! - Interactive structured questions (`elicitation/create` + OMP `ask` `_other`/`__other` folding)
//! - Plan approval translation (`Approve plan "..." and start implementation?` / `Approve and execute`)
//! - Proposed plan markdown extraction (`local://...plan.md` and edit `newText`)
//! - `_omp/compaction/start|end` -> compaction update translation & ANSI filtering
//! - Authoritative v1 `CapabilityDecision` forwarding & fail-closed verification across ACP `_meta`
//! - Strict `supplied_only` lockout across all 6 forbidden channels:
//!   `fs`, `terminal`, `mcp`, `delegation`, `interactive_callback`, `extra_input`.

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use canicode_native::provider::acp::output::{Hints, VisualPreferences, Worker};
use canicode_native::provider::acp::recovery::{Authority, Continuation};
use canicode_native::provider::acp::{OmpAcpSupport, PendingEffects, Proposal};
use canicode_protocol::p5::{
    CAPABILITY_DECISION_VERSION_V1, CapabilityDecision, ExecutionBinding,
    SUPPLIED_ONLY_MAX_TASK_CHARS,
};
use canicode_protocol::primitives::{
    ProviderDriverKind, Sha256Hex, has_js_edge_whitespace,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::Mutex;

use crate::traits::{
    ProviderCapabilitiesSnapshot, ProviderRuntime, ProviderRuntimeHealth, ProviderTurnHandle,
    ProviderTurnRequest, RunId, TraitError, WorkspaceHandle,
};

pub const ACP_REGISTRY_DRIVER_KIND: &str = "acpRegistry";
pub const OMP_MODE_OPTION_ID: &str = "mode";
pub const OMP_COMPACTION_START_METHOD: &str = "_omp/compaction/start";
pub const OMP_COMPACTION_END_METHOD: &str = "_omp/compaction/end";
pub const OMP_APPROVE_PLAN_VALUE: &str = "Approve and execute";

/// JSON-RPC application error code returned for `supplied_only` policy lockouts.
pub const JSONRPC_ERR_SUPPLIED_ONLY_LOCKOUT: i64 = -32003;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum AcpError {
    #[error("ACP transport error: {0}")]
    Transport(String),
    #[error("ACP protocol error: {0}")]
    Protocol(String),
    #[error("ACP capability decision rejected: {0}")]
    CapabilityRejected(String),
    #[error("ACP admission rejected: {0}")]
    AdmissionRejected(String),
    #[error("supplied_only lockout on channel `{channel}`: {code}")]
    SuppliedOnlyLockout {
        channel: SuppliedOnlyLockoutChannel,
        code: String,
    },
    #[error("ACP request failed (code {code}): {message}")]
    RpcError { code: i64, message: String },
}

impl From<AcpError> for TraitError {
    fn from(err: AcpError) -> Self {
        match err {
            AcpError::CapabilityRejected(m) | AcpError::AdmissionRejected(m) => {
                TraitError::Unauthorized(m)
            }
            AcpError::SuppliedOnlyLockout { code, .. } => TraitError::Unauthorized(code),
            AcpError::Protocol(m) => TraitError::InvalidArgument(m),
            AcpError::Transport(m) | AcpError::RpcError { message: m, .. } => {
                TraitError::Unavailable(m)
            }
        }
    }
}

/// The 6 mandatory lockout channels enforced when `ExecutionBinding::SuppliedOnly` is active.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SuppliedOnlyLockoutChannel {
    Fs,
    Terminal,
    Mcp,
    Delegation,
    InteractiveCallback,
    ExtraInput,
}

impl SuppliedOnlyLockoutChannel {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Fs => "fs",
            Self::Terminal => "terminal",
            Self::Mcp => "mcp",
            Self::Delegation => "delegation",
            Self::InteractiveCallback => "interactive_callback",
            Self::ExtraInput => "extra_input",
        }
    }

    pub fn lockout_code(self) -> String {
        format!("SUPPLIED_ONLY_LOCKOUT:{}", self.as_str())
    }
}

impl std::fmt::Display for SuppliedOnlyLockoutChannel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuppliedOnlyLockoutEvent {
    pub channel: SuppliedOnlyLockoutChannel,
    pub method: String,
    pub code: String,
}

/// JSON-RPC 2.0 wire frame exchanged over NDJSON stdio.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum JsonRpcMessage {
    Request {
        jsonrpc: String,
        id: Value,
        method: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        params: Option<Value>,
    },
    Response {
        jsonrpc: String,
        id: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<JsonRpcErrorObject>,
    },
    Notification {
        jsonrpc: String,
        method: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        params: Option<Value>,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcErrorObject {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl JsonRpcMessage {
    pub fn request(id: u64, method: impl Into<String>, params: Value) -> Self {
        Self::Request {
            jsonrpc: "2.0".to_owned(),
            id: json!(id),
            method: method.into(),
            params: Some(params),
        }
    }

    pub fn notification(method: impl Into<String>, params: Value) -> Self {
        Self::Notification {
            jsonrpc: "2.0".to_owned(),
            method: method.into(),
            params: Some(params),
        }
    }

    pub fn ok_response(id: Value, result: Value) -> Self {
        Self::Response {
            jsonrpc: "2.0".to_owned(),
            id,
            result: Some(result),
            error: None,
        }
    }

    pub fn err_response(id: Value, code: i64, message: impl Into<String>) -> Self {
        Self::Response {
            jsonrpc: "2.0".to_owned(),
            id,
            result: None,
            error: Some(JsonRpcErrorObject {
                code,
                message: message.into(),
                data: None,
            }),
        }
    }
}

/// Abstract NDJSON ACP transport (live stdio process or deterministic recorded replay).
#[async_trait]
pub trait AcpTransport: Send + Sync {
    async fn send(&self, msg: JsonRpcMessage) -> Result<(), AcpError>;
    async fn recv(&self) -> Result<Option<JsonRpcMessage>, AcpError>;
    async fn shutdown(&self) -> Result<(), AcpError>;
}

#[derive(Clone, Debug)]
pub struct AcpSpawnSpec {
    pub command: PathBuf,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
    pub clear_env: bool,
}

/// Live ACP JSON-RPC 2.0 NDJSON transport over a child process's stdio.
pub struct StdioAcpTransport {
    stdin: Mutex<Option<ChildStdin>>,
    stdout: Mutex<BufReader<tokio::process::ChildStdout>>,
    child: Mutex<Child>,
}

impl StdioAcpTransport {
    pub fn spawn(spec: &AcpSpawnSpec) -> Result<Self, AcpError> {
        let mut cmd = Command::new(&spec.command);
        if spec.clear_env {
            cmd.env_clear();
        }
        cmd.args(&spec.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // Place the ACP agent in its own process group so shutdown can terminate children cleanly.
            cmd.as_std_mut().process_group(0);
        }
        if let Some(cwd) = &spec.cwd {
            cmd.current_dir(cwd);
        }
        for (k, v) in &spec.env {
            cmd.env(k, v);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| AcpError::Transport(format!("failed to spawn ACP process: {e}")))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| AcpError::Transport("ACP child missing stdin".to_owned()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| AcpError::Transport("ACP child missing stdout".to_owned()))?;
        Ok(Self {
            stdin: Mutex::new(Some(stdin)),
            stdout: Mutex::new(BufReader::new(stdout)),
            child: Mutex::new(child),
        })
    }
}

#[async_trait]
impl AcpTransport for StdioAcpTransport {
    async fn send(&self, msg: JsonRpcMessage) -> Result<(), AcpError> {
        let mut line = serde_json::to_string(&msg)
            .map_err(|e| AcpError::Protocol(format!("serialize JSON-RPC: {e}")))?;
        line.push('\n');
        let mut guard = self.stdin.lock().await;
        let stdin = guard
            .as_mut()
            .ok_or_else(|| AcpError::Transport("ACP stdin closed".to_owned()))?;
        stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| AcpError::Transport(format!("write stdin: {e}")))?;
        stdin
            .flush()
            .await
            .map_err(|e| AcpError::Transport(format!("flush stdin: {e}")))?;
        Ok(())
    }

    async fn recv(&self) -> Result<Option<JsonRpcMessage>, AcpError> {
        let mut stdout = self.stdout.lock().await;
        let mut line = String::new();
        loop {
            line.clear();
            let n = stdout
                .read_line(&mut line)
                .await
                .map_err(|e| AcpError::Transport(format!("read stdout: {e}")))?;
            if n == 0 {
                return Ok(None);
            }
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let msg: JsonRpcMessage = serde_json::from_str(trimmed)
                .map_err(|e| AcpError::Protocol(format!("malformed ACP JSON-RPC frame: {e}")))?;
            return Ok(Some(msg));
        }
    }

    async fn shutdown(&self) -> Result<(), AcpError> {
        // Close stdin first to signal EOF cleanly before escalating signals.
        let _ = self.stdin.lock().await.take();
        let mut child = self.child.lock().await;
        #[cfg(unix)]
        if let Some(pid) = child.id()
            && let Ok(raw_pid) = i32::try_from(pid)
            && raw_pid > 0
        {
            let pgid = nix::unistd::Pid::from_raw(raw_pid);
            let _ = nix::sys::signal::killpg(pgid, nix::sys::signal::Signal::SIGTERM);
            for _ in 0..20 {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    return Ok(());
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            let _ = nix::sys::signal::killpg(pgid, nix::sys::signal::Signal::SIGKILL);
        }
        let _ = child.kill().await;
        child.wait().await.map_err(|e| AcpError::Transport(format!("wait for ACP exit: {e}")))?;
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LinuxProcessIdentity {
    pub pid: u32,
    pub ppid: i32,
    pub pgid: i32,
    pub sid: i32,
    pub state: char,
    pub start_time: String,
}

/// Parses `/proc/<pid>/stat` fields after the closing `)` of `comm`.
pub fn parse_linux_proc_stat(pid: u32, stat: &str) -> Option<LinuxProcessIdentity> {
    let command_end = stat.rfind(')')?;
    let after = stat.get(command_end + 1..)?.trim();
    let mut fields = after.split_whitespace();
    let state = fields.next()?.chars().next()?;
    let ppid = fields.next()?.parse::<i32>().ok()?;
    let pgid = fields.next()?.parse::<i32>().ok()?;
    let sid = fields.next()?.parse::<i32>().ok()?;
    // Field 22 (`starttime`) is index 19 after comm; we already consumed indices 0..=3.
    let start_time = fields.nth(15)?.to_owned();
    Some(LinuxProcessIdentity {
        pid,
        ppid,
        pgid,
        sid,
        state,
        start_time,
    })
}

/// Linux zombies retain pid/starttime until reaped; they are not live survivors.
pub fn is_linux_process_zombie(identity: &LinuxProcessIdentity) -> bool {
    identity.state == 'Z'
}

/// Reads direct child PIDs of `pid` across `/proc/<pid>/task/*/children`.
pub fn read_linux_child_pids(pid: u32) -> Vec<u32> {
    let mut child_pids = BTreeSet::new();
    let Ok(tasks) = std::fs::read_dir(format!("/proc/{pid}/task")) else {
        return Vec::new();
    };
    for entry in tasks.flatten() {
        let name = entry.file_name();
        let Some(task_id) = name.to_str() else {
            continue;
        };
        if task_id.is_empty() || !task_id.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let Ok(contents) = std::fs::read_to_string(entry.path().join("children")) else {
            continue;
        };
        for token in contents.split_whitespace() {
            if let Ok(child_pid) = token.parse::<u32>()
                && child_pid > 0
            {
                child_pids.insert(child_pid);
            }
        }
    }
    child_pids.into_iter().collect()
}

/// Deterministic recorded replay transport capturing every outbound frame and replaying
/// scripted inbound JSON-RPC responses/notifications/requests without spawning a process.
#[derive(Default)]
pub struct RecordedAcpTransport {
    inbound: Mutex<VecDeque<JsonRpcMessage>>,
    outbound: Mutex<Vec<JsonRpcMessage>>,
}

impl RecordedAcpTransport {
    pub fn from_script(inbound: Vec<JsonRpcMessage>) -> Self {
        Self {
            inbound: Mutex::new(VecDeque::from(inbound)),
            outbound: Mutex::new(Vec::new()),
        }
    }

    pub async fn push_inbound(&self, msg: JsonRpcMessage) {
        self.inbound.lock().await.push_back(msg);
    }

    pub async fn recorded_outbound(&self) -> Vec<JsonRpcMessage> {
        self.outbound.lock().await.clone()
    }
}

#[async_trait]
impl AcpTransport for RecordedAcpTransport {
    async fn send(&self, msg: JsonRpcMessage) -> Result<(), AcpError> {
        self.outbound.lock().await.push(msg);
        Ok(())
    }

    async fn recv(&self) -> Result<Option<JsonRpcMessage>, AcpError> {
        Ok(self.inbound.lock().await.pop_front())
    }

    async fn shutdown(&self) -> Result<(), AcpError> {
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Interactive structured questions & plan approval translation (elicitationForm.ts + ask.ts + acp.ts)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredQuestionOption {
    pub label: String,
    pub description: String,
    pub value: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredQuestion {
    pub id: String,
    pub header: String,
    pub question: String,
    pub options: Vec<StructuredQuestionOption>,
    #[serde(default)]
    pub multi_select: bool,
    #[serde(default)]
    pub allow_custom_answer: bool,
    #[serde(default)]
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_selections: Option<usize>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum QuestionFieldKind {
    Choice {
        values: BTreeSet<String>,
        multi_select: bool,
        companion_key: Option<String>,
        min_items: usize,
        max_items: usize,
        allow_other: bool,
    },
    Text {
        answer_key: Option<String>,
        allows_empty: bool,
    },
    Number {
        integer: bool,
    },
    Boolean,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StructuredQuestionForm {
    pub questions: Vec<StructuredQuestion>,
    fields: Vec<(String, QuestionFieldKind, bool)>,
}

impl StructuredQuestionForm {
    /// Converts user-supplied answers into the typed ACP `CreateElicitationResponse` payload.
    ///
    /// Matches `packages/provider-acp/src/server/elicitationForm.ts`: if any required field
    /// is missing or fails type/choice validation, returns `{"action": "cancel"}` instead of
    /// accepting incomplete content.
    pub fn build_response(&self, answers: &BTreeMap<String, Value>) -> Value {
        let mut content = Map::new();
        for (key, kind, is_required) in &self.fields {
            let Some(answer) = answers.get(key) else {
                if *is_required {
                    return json!({ "action": "cancel" });
                }
                continue;
            };
            let mut satisfied = false;
            match kind {
                QuestionFieldKind::Text {
                    answer_key,
                    allows_empty,
                } => {
                    if let Some(s) = answer.as_str() {
                        if let Some(ak) = answer_key {
                            let trimmed = s.trim();
                            if !trimmed.is_empty() {
                                content.insert(ak.clone(), Value::String(trimmed.to_owned()));
                                satisfied = true;
                            }
                        } else if !s.is_empty() || *allows_empty {
                            content.insert(key.clone(), Value::String(s.to_owned()));
                            satisfied = true;
                        }
                    }
                }
                QuestionFieldKind::Number { integer } => {
                    let parsed = answer.as_f64().or_else(|| {
                        answer
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .and_then(|s| s.parse::<f64>().ok())
                    });
                    if let Some(n) = parsed
                        && n.is_finite()
                    {
                        if *integer {
                            if n.fract() == 0.0 {
                                content.insert(key.clone(), json!(n as i64));
                                satisfied = true;
                            }
                        } else {
                            content.insert(key.clone(), json!(n));
                            satisfied = true;
                        }
                    }
                }
                QuestionFieldKind::Boolean => {
                    if let Some(b) = answer.as_bool() {
                        content.insert(key.clone(), Value::Bool(b));
                        satisfied = true;
                    } else if let Some(s) = answer.as_str() {
                        if s == "true" {
                            content.insert(key.clone(), Value::Bool(true));
                            satisfied = true;
                        } else if s == "false" {
                            content.insert(key.clone(), Value::Bool(false));
                            satisfied = true;
                        }
                    }
                }
                QuestionFieldKind::Choice {
                    values,
                    multi_select,
                    companion_key,
                    min_items,
                    max_items,
                    allow_other,
                } => {
                    let (entries, raw_len, valid_multi_shape): (Vec<&str>, usize, bool) =
                        match answer {
                            Value::String(s) => (vec![s.as_str()], 1, true),
                            Value::Array(arr) => (
                                arr.iter().filter_map(Value::as_str).collect(),
                                arr.len(),
                                true,
                            ),
                            _ => (Vec::new(), 0, false),
                        };
                    let mut custom_parts = Vec::new();
                    let mut selected = Vec::new();
                    let mut seen_sel = BTreeSet::new();
                    for entry in entries {
                        if values.contains(entry) {
                            if seen_sel.insert(entry.to_owned()) {
                                selected.push(Value::String(entry.to_owned()));
                            }
                        } else if !entry.trim().is_empty() {
                            custom_parts.push(entry.trim().to_owned());
                        }
                    }
                    if *multi_select {
                        let unknown_only = selected.is_empty() && raw_len > 0;
                        let count_ok =
                            selected.len() >= *min_items && selected.len() <= *max_items;
                        if valid_multi_shape && !unknown_only && count_ok {
                            content.insert(key.clone(), Value::Array(selected));
                            satisfied = true;
                        } else if valid_multi_shape
                            && !custom_parts.is_empty()
                            && companion_key.is_some()
                            && *min_items == 0
                        {
                            content.insert(key.clone(), Value::Array(Vec::new()));
                            satisfied = true;
                        }
                    } else if let Some(s) = answer.as_str()
                        && (values.contains(s) || (*allow_other && !s.trim().is_empty()))
                    {
                        content.insert(key.clone(), Value::String(s.to_owned()));
                        satisfied = true;
                    }
                    if !custom_parts.is_empty()
                        && let Some(comp) = companion_key
                    {
                        content.insert(comp.clone(), Value::String(custom_parts.join(", ")));
                        satisfied = true;
                    }
                }
            }
            if !satisfied && *is_required {
                return json!({ "action": "cancel" });
            }
        }
        json!({
            "action": "accept",
            "content": Value::Object(content),
        })
    }
}

fn extract_choice_options(prop: &Map<String, Value>) -> Option<(Vec<StructuredQuestionOption>, bool)> {
    let ty = prop.get("type").and_then(Value::as_str);
    if ty == Some("string") {
        if let Some(one_of) = prop.get("oneOf").and_then(Value::as_array) {
            let mut opts = Vec::new();
            for item in one_of {
                let obj = item.as_object()?;
                let val = obj.get("const").and_then(Value::as_str)?.to_owned();
                let label = obj
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&val)
                    .to_owned();
                let desc = obj
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&label)
                    .to_owned();
                opts.push(StructuredQuestionOption {
                    label,
                    description: desc,
                    value: val,
                });
            }
            if !opts.is_empty() {
                return Some((opts, false));
            }
        }
        if let Some(enums) = prop.get("enum").and_then(Value::as_array) {
            let mut opts = Vec::new();
            for v in enums {
                let s = v.as_str()?.to_owned();
                let label = if s.trim().is_empty() {
                    serde_json::to_string(&s).unwrap_or_else(|_| s.clone())
                } else {
                    s.trim().to_owned()
                };
                opts.push(StructuredQuestionOption {
                    description: label.clone(),
                    label,
                    value: s,
                });
            }
            if !opts.is_empty() {
                return Some((opts, false));
            }
        }
    } else if ty == Some("array") {
        let items = prop.get("items")?.as_object()?;
        if let Some(enums) = items.get("enum").and_then(Value::as_array) {
            let mut opts = Vec::new();
            for v in enums {
                let s = v.as_str()?.to_owned();
                let label = s.trim().to_owned();
                opts.push(StructuredQuestionOption {
                    description: label.clone(),
                    label,
                    value: s,
                });
            }
            if !opts.is_empty() {
                return Some((opts, true));
            }
        }
        if let Some(any_of) = items.get("anyOf").and_then(Value::as_array) {
            let mut opts = Vec::new();
            for item in any_of {
                let obj = item.as_object()?;
                let val = obj.get("const").and_then(Value::as_str)?.to_owned();
                let label = obj
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or(&val)
                    .trim()
                    .to_owned();
                opts.push(StructuredQuestionOption {
                    description: label.clone(),
                    label,
                    value: val,
                });
            }
            if !opts.is_empty() {
                return Some((opts, true));
            }
        }
    }
    None
}

/// Extracts interactive structured questions from an ACP `elicitation/create` request,
/// folding OMP `ask` `_other` / `__other` free-text companion fields and legacy `qN__other` fields.
pub fn extract_structured_questions(request: &Value) -> Option<StructuredQuestionForm> {
    if request.get("mode").and_then(Value::as_str) != Some("form") {
        return None;
    }
    let schema = request.get("requestedSchema")?;
    let properties = schema.get("properties").and_then(Value::as_object)?;
    let required_keys: BTreeSet<String> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();
    // Identify `<name>_other` and `<name>__other` string companions for choice fields.
    let mut companions: HashMap<String, String> = HashMap::new();
    for (key, value) in properties {
        let Some(obj) = value.as_object() else {
            continue;
        };
        if obj.get("type").and_then(Value::as_str) == Some("boolean") {
            continue;
        }
        if extract_choice_options(obj).is_some() {
            for suffix in ["_other", "__other"] {
                let cand = format!("{key}{suffix}");
                if properties
                    .get(&cand)
                    .and_then(Value::as_object)
                    .and_then(|o| o.get("type"))
                    .and_then(Value::as_str)
                    == Some("string")
                {
                    companions.insert(key.clone(), cand);
                    break;
                }
            }
        }
    }
    let folded: BTreeSet<&str> = companions.values().map(String::as_str).collect();
    let allow_other = request
        .get("_meta")
        .and_then(|m| m.get("cognition.ai/allowOther"))
        .and_then(Value::as_bool)
        == Some(true);
    let message = request
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Answer");

    let mut parsed_fields: Vec<(String, QuestionFieldKind, Option<Vec<StructuredQuestionOption>>)> =
        Vec::new();
    for (key, value) in properties {
        if folded.contains(key.as_str()) {
            continue;
        }
        let obj = value.as_object()?;
        if let Some(legacy_base) = key.strip_suffix("__other")
            && legacy_base.starts_with('q')
            && legacy_base[1..].bytes().all(|b| b.is_ascii_digit())
            && !properties.contains_key(legacy_base)
            && obj.get("type").and_then(Value::as_str) == Some("string")
        {
            parsed_fields.push((
                legacy_base.to_owned(),
                QuestionFieldKind::Text {
                    answer_key: Some(key.clone()),
                    allows_empty: false,
                },
                None,
            ));
            continue;
        }
        if key.trim() != key {
            return None;
        }
        match obj.get("type").and_then(Value::as_str) {
            Some("boolean") => {
                parsed_fields.push((key.clone(), QuestionFieldKind::Boolean, None));
            }
            Some("string") => {
                let has_choice_decl = !obj.get("enum").is_none_or(Value::is_null)
                    || !obj.get("oneOf").is_none_or(Value::is_null);
                if !has_choice_decl {
                    let allows_empty =
                        !(obj.get("minLength").and_then(Value::as_u64).unwrap_or(0) > 0);
                    parsed_fields.push((
                        key.clone(),
                        QuestionFieldKind::Text {
                            answer_key: None,
                            allows_empty,
                        },
                        None,
                    ));
                } else if let Some((opts, multi_select)) = extract_choice_options(obj) {
                    let values = opts.iter().map(|o| o.value.clone()).collect();
                    parsed_fields.push((
                        key.clone(),
                        QuestionFieldKind::Choice {
                            values,
                            multi_select,
                            companion_key: companions.get(key).cloned(),
                            min_items: 0,
                            max_items: usize::MAX,
                            allow_other,
                        },
                        Some(opts),
                    ));
                } else {
                    return None;
                }
            }
            Some("array") => {
                let (opts, multi_select) = extract_choice_options(obj)?;
                let values: BTreeSet<String> = opts.iter().map(|o| o.value.clone()).collect();
                let min_items = obj
                    .get("minItems")
                    .and_then(Value::as_u64)
                    .map(|n| n as usize)
                    .unwrap_or(0);
                let max_items = obj
                    .get("maxItems")
                    .and_then(Value::as_u64)
                    .map(|n| n as usize)
                    .unwrap_or(usize::MAX);
                if max_items == 0 || min_items > max_items || min_items > values.len() {
                    return None;
                }
                parsed_fields.push((
                    key.clone(),
                    QuestionFieldKind::Choice {
                        values,
                        multi_select,
                        companion_key: companions.get(key).cloned(),
                        min_items,
                        max_items,
                        allow_other: false,
                    },
                    Some(opts),
                ));
            }
            Some("number") => {
                parsed_fields.push((
                    key.clone(),
                    QuestionFieldKind::Number { integer: false },
                    None,
                ));
            }
            Some("integer") => {
                parsed_fields.push((
                    key.clone(),
                    QuestionFieldKind::Number { integer: true },
                    None,
                ));
            }
            _ => return None,
        }
    }

    if parsed_fields.is_empty() {
        return None;
    }

    let field_count = parsed_fields.len();
    let mut questions = Vec::with_capacity(field_count);
    let mut fields = Vec::with_capacity(field_count);

    for (idx, (key, kind, maybe_opts)) in parsed_fields.into_iter().enumerate() {
        let schema_obj = properties.get(&key).and_then(Value::as_object);
        let title = schema_obj
            .and_then(|o| o.get("title"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let header = schema_obj
            .and_then(|o| o.get("description"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("Question {}", idx + 1));
        let question = title
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| {
                if field_count == 1 {
                    message.to_owned()
                } else {
                    format!("Question {}", idx + 1)
                }
            });

        let raw_required_key = match &kind {
            QuestionFieldKind::Text {
                answer_key: Some(ak),
                ..
            } => ak.as_str(),
            _ => key.as_str(),
        };
        let is_required = required_keys.contains(raw_required_key);
        match &kind {
            QuestionFieldKind::Choice {
                multi_select,
                companion_key,
                min_items,
                allow_other,
                ..
            } => {
                // An empty multi-select answers "none" unless the schema demands at least one choice.
                let question_required = if *multi_select {
                    *min_items > 0 && is_required
                } else {
                    is_required
                };
                questions.push(StructuredQuestion {
                    id: key.clone(),
                    header,
                    question,
                    options: maybe_opts.unwrap_or_default(),
                    multi_select: *multi_select,
                    allow_custom_answer: companion_key.is_some()
                        || (*allow_other && !*multi_select),
                    required: question_required,
                    min_selections: (*multi_select && *min_items > 1).then_some(*min_items),
                });
            }
            QuestionFieldKind::Boolean => {
                questions.push(StructuredQuestion {
                    id: key.clone(),
                    header,
                    question,
                    options: vec![
                        StructuredQuestionOption {
                            label: "Yes".to_owned(),
                            description: "Yes".to_owned(),
                            value: "true".to_owned(),
                        },
                        StructuredQuestionOption {
                            label: "No".to_owned(),
                            description: "No".to_owned(),
                            value: "false".to_owned(),
                        },
                    ],
                    multi_select: false,
                    allow_custom_answer: false,
                    required: is_required,
                    min_selections: None,
                });
            }
            QuestionFieldKind::Text { .. } | QuestionFieldKind::Number { .. } => {
                questions.push(StructuredQuestion {
                    id: key.clone(),
                    header,
                    question,
                    options: Vec::new(),
                    multi_select: false,
                    allow_custom_answer: true,
                    required: is_required,
                    min_selections: None,
                });
            }
        }
        fields.push((key, kind, is_required));
    }
    Some(StructuredQuestionForm { questions, fields })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanApprovalPrompt {
    pub plan_name: String,
    pub excerpt_markdown: String,
}

/// Detects OMP's native plan approval elicitation (`Approve plan "..." and start implementation?`
/// with `"Approve and execute"` option) so Canicode's Implement action translates it seamlessly.
pub fn extract_plan_approval_elicitation(request: &Value) -> Option<PlanApprovalPrompt> {
    if request.get("mode").and_then(Value::as_str) != Some("form") {
        return None;
    }
    let message = request.get("message").and_then(Value::as_str)?;
    let first_line = message.lines().next()?;
    let after_prefix = first_line.strip_prefix("Approve plan \"")?;
    let end_quote = after_prefix.find("\" and start implementation?")?;
    let plan_name = after_prefix[..end_quote].to_owned();

    let options = request
        .get("requestedSchema")
        .and_then(|s| s.get("properties"))
        .and_then(|p| p.get("value"))
        .and_then(|v| v.get("enum"))
        .and_then(Value::as_array)?;
    if !options
        .iter()
        .any(|v| v.as_str() == Some(OMP_APPROVE_PLAN_VALUE))
    {
        return None;
    }

    let mut lines: Vec<&str> = message.lines().skip(1).collect();
    if lines.last().is_some_and(|l| l.trim() == "…") {
        lines.pop();
    }
    Some(PlanApprovalPrompt {
        plan_name,
        excerpt_markdown: lines.join("\n"),
    })
}

/// Builds the ACP `CreateElicitationResponse` for a plan approval decision.
pub fn build_plan_approval_response(approved: bool, feedback: Option<&str>) -> Value {
    if approved {
        json!({
            "action": "accept",
            "content": { "value": OMP_APPROVE_PLAN_VALUE },
        })
    } else if let Some(fb) = feedback.map(str::trim).filter(|s| !s.is_empty()) {
        // Never map a negative decision to `action: "accept"` or enum selection; carry optional
        // feedback strictly in `_meta` on a `decline` response per ACP v1 CreateElicitationResponse.
        json!({
            "action": "decline",
            "_meta": { "canicode": { "feedback": fb } },
        })
    } else {
        json!({ "action": "decline" })
    }
}

/// Returns true for ACP plan mode ids, including URL-qualified ids like `...#plan`.
pub fn is_acp_plan_mode_id(id: &str) -> bool {
    let name = id.rsplit('#').next().unwrap_or(id);
    matches!(name, "plan" | "architect")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PermissionDecision {
    Accept,
    AcceptForSession,
    Decline,
    Cancel,
}

/// Selects the matching ACP permission `optionId`, falling back `acceptForSession` to `allow_once`.
pub fn select_permission_option_id(
    request: &Value,
    decision: PermissionDecision,
) -> Option<String> {
    let options = request.get("options").and_then(Value::as_array)?;
    let option_id_of_kind = |kind: &str| -> Option<String> {
        options.iter().find_map(|opt| {
            (opt.get("kind").and_then(Value::as_str) == Some(kind))
                .then(|| opt.get("optionId").and_then(Value::as_str))
                .flatten()
                .map(ToOwned::to_owned)
        })
    };
    match decision {
        PermissionDecision::Accept => option_id_of_kind("allow_once"),
        // Agents may offer only allow_once; answering cancelled would abort the approved turn.
        PermissionDecision::AcceptForSession => {
            option_id_of_kind("allow_always").or_else(|| option_id_of_kind("allow_once"))
        }
        PermissionDecision::Decline => option_id_of_kind("reject_once"),
        PermissionDecision::Cancel => None,
    }
}

/// Prefers `allow_once` over `allow_always` since `allow_always` can persist beyond the session.
pub fn select_auto_approved_permission_option(request: &Value) -> Option<String> {
    select_permission_option_id(request, PermissionDecision::Accept)
        .or_else(|| select_permission_option_id(request, PermissionDecision::AcceptForSession))
}

/// Builds an ACP v1 `RequestPermissionResponse` payload.
pub fn build_permission_response(request: &Value, decision: PermissionDecision) -> Value {
    if let Some(option_id) = select_permission_option_id(request, decision) {
        json!({ "outcome": { "outcome": "selected", "optionId": option_id } })
    } else {
        json!({ "outcome": { "outcome": "cancelled" } })
    }
}

/// Selects an ACP agent authentication method matching `AcpSessionRuntime.selectAcpAgentAuthMethod`.
pub fn select_acp_agent_auth_method<'a>(
    auth_methods: Option<&'a [Value]>,
    preferred_method_id: Option<&str>,
) -> Option<&'a Value> {
    let methods = auth_methods?;
    if let Some(preferred) = preferred_method_id.map(str::trim).filter(|s| !s.is_empty()) {
        return methods
            .iter()
            .find(|m| m.get("id").and_then(Value::as_str) == Some(preferred));
    }
    methods.iter().find(|m| {
        let ty = m.get("type").and_then(Value::as_str);
        ty.is_none() || ty == Some("agent")
    })
}

/// Filters project-scoped stdio MCP servers when `withhold_project_stdio` is enforced.
pub fn filter_session_mcp_servers(servers: &[Value], withhold_project_stdio: bool) -> Vec<Value> {
    if !withhold_project_stdio {
        return servers.to_vec();
    }
    servers
        .iter()
        .filter(|server| {
            let is_stdio = server.get("type").and_then(Value::as_str) == Some("stdio")
                || server.get("command").is_some();
            !is_stdio
        })
        .cloned()
        .collect()
}

/// Extracts proposed plan markdown from an OMP tool call (`local://...plan.md` or edit `newText`).
pub fn extract_proposed_plan_markdown(tool_call: &Value) -> Option<String> {
    if let Some(raw_input) = tool_call.get("rawInput").and_then(Value::as_object)
        && let (Some(path), Some(content)) = (
            raw_input.get("path").and_then(Value::as_str),
            raw_input.get("content").and_then(Value::as_str),
        )
        && path.to_ascii_lowercase().starts_with("local://")
        && path.to_ascii_lowercase().ends_with("plan.md")
        && !content.trim().is_empty()
    {
        return Some(content.to_owned());
    }
    if let Some(details) = tool_call
        .get("rawOutput")
        .and_then(|o| o.get("details"))
        .and_then(Value::as_object)
        && let Some(new_text) = details
            .get("newText")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        && let Some(path) = details
            .get("resolvedPath")
            .or_else(|| details.get("path"))
            .and_then(Value::as_str)
        && path.to_ascii_lowercase().ends_with("plan.md")
    {
        return Some(new_text.to_owned());
    }
    None
}

/// Strips ANSI CSI/OSC escape sequences from streaming text chunks.
pub fn strip_ansi_escapes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{001b}' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for ch in chars.by_ref() {
                        if ('@'..='~').contains(&ch) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(ch) = chars.next() {
                        if ch == '\u{0007}' {
                            break;
                        }
                        if ch == '\u{001b}' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
        } else {
            out.push(c);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// CapabilityDecision forwarding & supplied_only lockout
// ---------------------------------------------------------------------------

/// Validates a `CapabilityDecision` before forwarding across ACP `_meta` (fail-closed).
pub fn validate_forwarded_capability_decision(
    decision: &CapabilityDecision,
    require_ready: bool,
) -> Result<(), AcpError> {
    decision
        .validate()
        .map_err(|e| AcpError::CapabilityRejected(e.to_owned()))?;
    if decision.version != Some(CAPABILITY_DECISION_VERSION_V1) {
        return Err(AcpError::CapabilityRejected(
            "CapabilityDecision must carry version = 1 (unversioned degrades fail-closed)"
                .to_owned(),
        ));
    }
    if require_ready && !decision.is_ready() {
        let reason = decision
            .reason
            .as_ref()
            .map(|r| r.as_str())
            .unwrap_or("CAPABILITY_NOT_READY");
        return Err(AcpError::CapabilityRejected(reason.to_owned()));
    }
    Ok(())
}

/// Decodes and validates a `CapabilityDecision` carried inside ACP `_meta.canicode.capabilityDecision`.
pub fn extract_forwarded_capability_decision(
    meta: Option<&Value>,
    require_ready: bool,
) -> Result<Option<CapabilityDecision>, AcpError> {
    let Some(val) = meta
        .and_then(|m| m.get("canicode"))
        .and_then(|c| c.get("capabilityDecision"))
    else {
        return Ok(None);
    };
    let decision: CapabilityDecision = serde_json::from_value(val.clone())
        .map_err(|e| AcpError::CapabilityRejected(format!("invalid CapabilityDecision: {e}")))?;
    validate_forwarded_capability_decision(&decision, require_ready)?;
    Ok(Some(decision))
}

fn is_forbidden_delegation_tool(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == "task"
        || [
            "delegate",
            "spawn",
            "subagent",
            "thread_launch",
            "create_threads",
            "run_scheduled_task",
        ]
        .iter()
        .any(|needle| lower.contains(needle))
}

/// Classifies an inbound ACP agent->client JSON-RPC method/params against the 6 `supplied_only`
/// lockout channels. Returns `Some(channel)` if the message MUST be hard-blocked.
pub fn classify_supplied_only_violation(
    method: &str,
    params: Option<&Value>,
) -> Option<SuppliedOnlyLockoutChannel> {
    if method.starts_with("fs/") {
        return Some(SuppliedOnlyLockoutChannel::Fs);
    }
    if method.starts_with("terminal/") {
        return Some(SuppliedOnlyLockoutChannel::Terminal);
    }
    if method.starts_with("mcp/")
        || method.starts_with("_omp/extensions")
        || method.starts_with("_omp/projects")
        || method.starts_with("_omp/sessions")
    {
        return Some(SuppliedOnlyLockoutChannel::Mcp);
    }
    if matches!(
        method,
        "session/load" | "session/resume" | "session/fork" | "workspace/read" | "workspace/list"
    ) || method.starts_with("workspace/")
    {
        return Some(SuppliedOnlyLockoutChannel::ExtraInput);
    }

    // Inspect tool/permission requests for delegation or interactive callbacks.
    if method == "session/request_permission" {
        if let Some(tool_call) = params.and_then(|p| p.get("toolCall")) {
            let tool_name = tool_call
                .get("name")
                .or_else(|| tool_call.get("toolName"))
                .or_else(|| tool_call.get("title"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if is_forbidden_delegation_tool(tool_name) {
                return Some(SuppliedOnlyLockoutChannel::Delegation);
            }
            let kind = tool_call.get("kind").and_then(Value::as_str).unwrap_or("");
            if matches!(kind, "read" | "edit" | "delete" | "move" | "search") {
                return Some(SuppliedOnlyLockoutChannel::Fs);
            }
            if kind == "execute" {
                return Some(SuppliedOnlyLockoutChannel::Terminal);
            }
        }
        return Some(SuppliedOnlyLockoutChannel::InteractiveCallback);
    }

    if method == "elicitation/create" || method == "user_input/request" || method == "ask" {
        return Some(SuppliedOnlyLockoutChannel::InteractiveCallback);
    }

    if let Some(name) = params
        .and_then(|p| {
            p.get("toolName")
                .or_else(|| p.get("name"))
                .or_else(|| p.get("tool").and_then(|t| t.get("name")))
        })
        .and_then(Value::as_str)
        && is_forbidden_delegation_tool(name)
    {
        return Some(SuppliedOnlyLockoutChannel::Delegation);
    }

    if is_forbidden_delegation_tool(method) {
        return Some(SuppliedOnlyLockoutChannel::Delegation);
    }

    None
}

/// Validates session launch inputs for `ExecutionBinding::SuppliedOnly`, blocking extra inputs,
/// MCP servers, resume cursors, worktree bindings, and packet hash/size violations BEFORE spawn.
pub fn validate_supplied_only_session_config(
    config: &AcpSessionConfig,
    prompt: &str,
    expected_packet_sha256: &Sha256Hex,
) -> Result<(), AcpError> {
    if config.worktree_path.is_some()
        || !config.extra_roots.is_empty()
        || !config.additional_directories.is_empty()
        || config.resume_session_id.is_some()
        || !config.attachments.is_empty()
    {
        return Err(AcpError::SuppliedOnlyLockout {
            channel: SuppliedOnlyLockoutChannel::ExtraInput,
            code: SuppliedOnlyLockoutChannel::ExtraInput.lockout_code(),
        });
    }
    if !config.mcp_servers.is_empty() {
        return Err(AcpError::SuppliedOnlyLockout {
            channel: SuppliedOnlyLockoutChannel::Mcp,
            code: SuppliedOnlyLockoutChannel::Mcp.lockout_code(),
        });
    }
    if prompt.is_empty()
        || has_js_edge_whitespace(prompt)
        || prompt.chars().count() > SUPPLIED_ONLY_MAX_TASK_CHARS
    {
        return Err(AcpError::SuppliedOnlyLockout {
            channel: SuppliedOnlyLockoutChannel::ExtraInput,
            code: SuppliedOnlyLockoutChannel::ExtraInput.lockout_code(),
        });
    }
    let actual_hash = format!("{:x}", Sha256::digest(prompt.as_bytes()));
    if actual_hash != expected_packet_sha256.as_str() {
        return Err(AcpError::SuppliedOnlyLockout {
            channel: SuppliedOnlyLockoutChannel::ExtraInput,
            code: SuppliedOnlyLockoutChannel::ExtraInput.lockout_code(),
        });
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// ACP Session Bridge
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct AcpSessionConfig {
    pub cwd: PathBuf,
    pub worktree_path: Option<PathBuf>,
    pub runtime_mode: String,
    pub interaction_mode: Option<String>,
    pub model: String,
    pub effort: Option<String>,
    pub resume_session_id: Option<String>,
    pub resume_method: Option<String>,
    pub auth_method_id: Option<String>,
    pub authenticate_eagerly: bool,
    pub authenticate_on_auth_required: bool,
    pub withhold_project_stdio: bool,
    pub extra_roots: Vec<PathBuf>,
    pub additional_directories: Vec<PathBuf>,
    pub mcp_servers: Vec<Value>,
    pub attachments: Vec<String>,
    pub binding: ExecutionBinding,
    pub capability_decision: Option<CapabilityDecision>,
    pub worker_contract: Option<Arc<Worker>>,
    pub visual_preferences: Option<Arc<VisualPreferences>>,
}

impl std::fmt::Debug for AcpSessionConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AcpSessionConfig")
            .field("cwd", &self.cwd)
            .field("worktree_path", &self.worktree_path)
            .field("runtime_mode", &self.runtime_mode)
            .field("interaction_mode", &self.interaction_mode)
            .field("model", &self.model)
            .field("effort", &self.effort)
            .field("binding", &self.binding)
            .field("has_capability_decision", &self.capability_decision.is_some())
            .field("has_worker_contract", &self.worker_contract.is_some())
            .field("has_visual_preferences", &self.visual_preferences.is_some())
            .finish()
    }
}
impl AcpSessionConfig {
    pub fn is_supplied_only(&self) -> bool {
        matches!(self.binding, ExecutionBinding::SuppliedOnly { .. })
    }

    pub fn is_isolated(&self) -> bool {
        !matches!(self.binding, ExecutionBinding::Interactive)
    }

    pub fn is_plan_mode(&self) -> bool {
        self.interaction_mode
            .as_deref()
            .is_some_and(is_acp_plan_mode_id)
            || is_acp_plan_mode_id(&self.runtime_mode)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum AcpBridgeEvent {
    TextDelta {
        text: String,
        is_thought: bool,
    },
    StructuredQuestions {
        request_id: Value,
        form: StructuredQuestionForm,
    },
    UrlElicitationRequested {
        request_id: Value,
        elicitation_id: String,
        url: String,
        message: String,
    },
    PermissionRequested {
        request_id: Value,
        request: Value,
    },
    PlanApprovalRequested {
        request_id: Value,
        prompt: PlanApprovalPrompt,
    },
    ProposedPlanMarkdown {
        markdown: String,
    },
    CompactionUpdate {
        compaction_id: String,
        status: String,
        error: Option<String>,
    },
    SuppliedOnlyBlocked(SuppliedOnlyLockoutEvent),
    VisualHint {
        motif: &'static str,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct AcpTurnOutput {
    pub session_id: String,
    pub stop_reason: String,
    pub assistant_text: String,
    pub events: Vec<AcpBridgeEvent>,
    pub lockout_events: Vec<SuppliedOnlyLockoutEvent>,
    pub forwarded_decision: Option<CapabilityDecision>,
}

/// Interactive responder invoked for live interactive structured questions, URL elicitations,
/// permission requests, and plan approvals. Never invoked when `ExecutionBinding::SuppliedOnly`
/// is active (hard-blocked before dispatch).
#[async_trait]
pub trait InteractiveCallbackHandler: Send + Sync {
    async fn answer_questions(
        &self,
        form: &StructuredQuestionForm,
    ) -> Option<BTreeMap<String, Value>>;

    async fn approve_plan(&self, prompt: &PlanApprovalPrompt) -> (bool, Option<String>);

    async fn decide_permission(&self, _request: &Value) -> PermissionDecision {
        PermissionDecision::Cancel
    }

    async fn approve_url_elicitation(
        &self,
        _elicitation_id: &str,
        _url: &str,
        _message: &str,
    ) -> bool {
        false
    }
}
/// Drives an ACP JSON-RPC 2.0 session over any `AcpTransport` with full `canicode-native::provider::acp`
/// admission, `CapabilityDecision` forwarding, interactive translation, and `supplied_only` lockout.
pub struct AcpSessionBridge {
    transport: Arc<dyn AcpTransport>,
    next_id: AtomicU64,
    compaction_seq: AtomicU64,
}

impl AcpSessionBridge {
    pub fn new(transport: Arc<dyn AcpTransport>) -> Self {
        Self {
            transport,
            next_id: AtomicU64::new(1),
            compaction_seq: AtomicU64::new(1),
        }
    }

    fn alloc_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Runs `initialize` + `session/new` + `session/prompt`, validating `CapabilityDecision`,
    /// enforcing `supplied_only` lockout, translating interactive callbacks, and admitting final
    /// output through `canicode_native::provider::acp::OmpAcpSupport`.
    pub async fn run_turn(
        &self,
        config: &AcpSessionConfig,
        prompt: &str,
        interactive_handler: Option<&dyn InteractiveCallbackHandler>,
    ) -> Result<AcpTurnOutput, AcpError> {
        // Verify permission mode via `canicode-native::provider::acp::OmpAcpSupport::check_mode`.
        OmpAcpSupport::check_mode(&config.runtime_mode, &config.runtime_mode)
            .map_err(|code| AcpError::AdmissionRejected(code.to_owned()))?;

        // Validate forwarded CapabilityDecision fail-closed before touching the transport.
        if let Some(ref decision) = config.capability_decision {
            validate_forwarded_capability_decision(decision, true)?;
        }

        // Enforce pre-launch `supplied_only` lockout.
        let is_supplied_only = match &config.binding {
            ExecutionBinding::SuppliedOnly { packet_sha256, .. } => {
                validate_supplied_only_session_config(config, prompt, packet_sha256)?;
                true
            }
            _ => false,
        };

        // 1. `initialize` — conform to ACP v1 ClientCapabilities; P7 frozen supplied_only wire
        // strictly accepts only `{ protocolVersion: 1, clientCapabilities: {} }` with zero extra keys.
        let init_id = self.alloc_id();
        let init_params = if is_supplied_only {
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {},
            })
        } else {
            let client_capabilities = if config.is_isolated() {
                json!({
                    "fs": { "readTextFile": false, "writeTextFile": false },
                    "terminal": false,
                    "elicitation": { "form": {} },
                })
            } else {
                json!({
                    "fs": { "readTextFile": true, "writeTextFile": true },
                    "terminal": true,
                    "elicitation": { "form": {}, "url": {} },
                })
            };
            let mut init_meta = Map::new();
            if let Some(ref decision) = config.capability_decision {
                let dec_val = serde_json::to_value(decision)
                    .map_err(|e| AcpError::CapabilityRejected(e.to_string()))?;
                init_meta.insert(
                    "canicode".to_owned(),
                    json!({ "capabilityDecision": dec_val, "binding": config.binding }),
                );
            }
            json!({
                "protocolVersion": 1,
                "clientInfo": { "name": "canicode-server", "version": "0.1.0" },
                "clientCapabilities": client_capabilities,
                "_meta": Value::Object(init_meta),
            })
        };
        self.transport
            .send(JsonRpcMessage::request(init_id, "initialize", init_params))
            .await?;
        let (init_res, mut events, mut lockout_events) = self
            .await_response(
                init_id,
                is_supplied_only,
                config.is_plan_mode(),
                None,
                interactive_handler,
            )
            .await?;
        let _ = extract_forwarded_capability_decision(init_res.get("_meta"), true)?;

        if config.authenticate_eagerly {
            let auth_id = self.alloc_id();
            let method_id = config.auth_method_id.as_deref().unwrap_or("");
            self.transport
                .send(JsonRpcMessage::request(
                    auth_id,
                    "authenticate",
                    json!({ "methodId": method_id }),
                ))
                .await?;
            let (_, auth_events, auth_lockouts) = self
                .await_response(
                    auth_id,
                    is_supplied_only,
                    config.is_plan_mode(),
                    None,
                    interactive_handler,
                )
                .await?;
            events.extend(auth_events);
            lockout_events.extend(auth_lockouts);
        }

        // 2. Session setup (`session/load`, `session/resume`, or `session/new`), retrying once after
        //    `authenticate` when the agent returns JSON-RPC -32000 (authentication required).
        let session_id = match self
            .setup_session_once(
                config,
                &init_res,
                is_supplied_only,
                interactive_handler,
                &mut events,
                &mut lockout_events,
            )
            .await
        {
            Ok(sid) => sid,
            Err(err @ AcpError::RpcError { code: -32000, .. })
                if config.authenticate_on_auth_required =>
            {
                self.authenticate_after_required(
                    config,
                    &init_res,
                    err,
                    interactive_handler,
                    &mut events,
                    &mut lockout_events,
                )
                .await?;
                self.setup_session_once(
                    config,
                    &init_res,
                    is_supplied_only,
                    interactive_handler,
                    &mut events,
                    &mut lockout_events,
                )
                .await?
            }
            Err(err) => return Err(err),
        };

        // 3. `session/prompt` — P7 frozen supplied_only wire accepts strictly `{ sessionId, prompt }`.
        let prompt_req_id = self.alloc_id();
        let prompt_params = if is_supplied_only {
            json!({
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": prompt }],
            })
        } else {
            let mut prompt_meta = Map::new();
            if let Some(ref decision) = config.capability_decision {
                let dec_val = serde_json::to_value(decision)
                    .map_err(|e| AcpError::CapabilityRejected(e.to_string()))?;
                prompt_meta.insert(
                    "canicode".to_owned(),
                    json!({ "capabilityDecision": dec_val }),
                );
            }
            json!({
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": prompt }],
                "_meta": Value::Object(prompt_meta),
            })
        };
        self.transport
            .send(JsonRpcMessage::request(
                prompt_req_id,
                "session/prompt",
                prompt_params,
            ))
            .await?;

        let (prompt_res, prompt_events, prompt_lockouts) = self
            .await_response(
                prompt_req_id,
                is_supplied_only,
                config.is_plan_mode(),
                Some(session_id.as_str()),
                interactive_handler,
            )
            .await?;
        events.extend(prompt_events);
        lockout_events.extend(prompt_lockouts);
        let returned_decision =
            extract_forwarded_capability_decision(prompt_res.get("_meta"), true)?;
        let stop_reason = prompt_res
            .get("stopReason")
            .and_then(Value::as_str)
            .unwrap_or("end_turn")
            .to_owned();

        let plan_approval_captured = config.is_plan_mode()
            && interactive_handler.is_none()
            && events
                .iter()
                .any(|e| matches!(e, AcpBridgeEvent::PlanApprovalRequested { .. }));
        // Admit completion through `canicode_native::provider::acp::OmpAcpSupport::admit_response`.
        let status_for_admission = match stop_reason.as_str() {
            "end_turn" | "completed" => "completed",
            "cancelled" if plan_approval_captured => "completed",
            "cancelled" => "cancelled",
            "failed" | "error" => "failed",
            _ => "incomplete",
        };
        let mut pending_effects = PendingEffects {
            earlier_completed_effect_refs: Vec::new(),
            pending_local_mutation: false,
        };
        let proposal = Proposal {
            status: status_for_admission.to_owned(),
            incomplete_reason: prompt_res
                .get("incompleteReason")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            tool_arguments_complete: prompt_res
                .get("toolArgumentsComplete")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            proposed_patch: prompt_res
                .get("proposedPatch")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
        };
        OmpAcpSupport::admit_response(&mut pending_effects, &proposal)
            .map_err(|code| AcpError::AdmissionRejected(code.to_owned()))?;

        let mut assistant_text = String::new();
        for ev in &events {
            if let AcpBridgeEvent::TextDelta { text, is_thought } = ev
                && !is_thought
            {
                assistant_text.push_str(text);
            }
        }
        if assistant_text.is_empty()
            && let Some(fallback) = prompt_res.get("text").and_then(Value::as_str)
        {
            assistant_text = strip_ansi_escapes(fallback);
        }

        // Validate structured worker output when a `Worker` contract is bound.
        if let Some(worker) = &config.worker_contract {
            worker
                .validate(assistant_text.as_bytes())
                .map_err(|code| AcpError::AdmissionRejected(code.to_owned()))?;
        }
        if config.visual_preferences.is_some() {
            let mut hints = Hints::default();
            if let Some(motif) = hints.inspect(config.visual_preferences.as_deref(), &assistant_text) {
                events.push(AcpBridgeEvent::VisualHint { motif });
            }
        }

        Ok(AcpTurnOutput {
            session_id,
            stop_reason,
            assistant_text,
            events,
            lockout_events,
            forwarded_decision: returned_decision.or_else(|| config.capability_decision.clone()),
        })
    }

    async fn authenticate_after_required(
        &self,
        config: &AcpSessionConfig,
        init_res: &Value,
        auth_required_err: AcpError,
        interactive_handler: Option<&dyn InteractiveCallbackHandler>,
        events: &mut Vec<AcpBridgeEvent>,
        lockout_events: &mut Vec<SuppliedOnlyLockoutEvent>,
    ) -> Result<(), AcpError> {
        let configured = config
            .auth_method_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let advertised = init_res.get("authMethods").and_then(Value::as_array);
        let selected = select_acp_agent_auth_method(advertised.map(Vec::as_slice), configured);
        if configured.is_some() && advertised.is_some() && selected.is_none() {
            return Err(AcpError::Transport(format!(
                "ACP agent did not advertise configured authentication method \"{}\"",
                configured.unwrap_or_default()
            )));
        }
        if let Some(method) = selected
            && let Some(ty) = method.get("type").and_then(Value::as_str)
            && ty != "agent"
        {
            let id = method.get("id").and_then(Value::as_str).unwrap_or("");
            return Err(AcpError::Transport(format!(
                "ACP authentication method \"{id}\" requires {ty} authentication, unsupported in headless session"
            )));
        }
        let method_id = selected
            .and_then(|m| m.get("id").and_then(Value::as_str))
            .or(configured)
            .ok_or(auth_required_err)?;
        let auth_id = self.alloc_id();
        self.transport
            .send(JsonRpcMessage::request(
                auth_id,
                "authenticate",
                json!({ "methodId": method_id }),
            ))
            .await?;
        let (_, auth_events, auth_lockouts) = self
            .await_response(
                auth_id,
                config.is_supplied_only(),
                config.is_plan_mode(),
                None,
                interactive_handler,
            )
            .await?;
        events.extend(auth_events);
        lockout_events.extend(auth_lockouts);
        Ok(())
    }

    async fn setup_session_once(
        &self,
        config: &AcpSessionConfig,
        init_res: &Value,
        is_supplied_only: bool,
        interactive_handler: Option<&dyn InteractiveCallbackHandler>,
        events: &mut Vec<AcpBridgeEvent>,
        lockout_events: &mut Vec<SuppliedOnlyLockoutEvent>,
    ) -> Result<String, AcpError> {
        let session_req_id = self.alloc_id();
        let mut session_meta = Map::new();
        if let Some(ref decision) = config.capability_decision {
            let dec_val = serde_json::to_value(decision)
                .map_err(|e| AcpError::CapabilityRejected(e.to_string()))?;
            session_meta.insert(
                "canicode".to_owned(),
                json!({
                    "capabilityDecision": dec_val,
                    "binding": config.binding,
                }),
            );
        }

        let effective_mcp_servers = if is_supplied_only {
            Vec::new()
        } else {
            filter_session_mcp_servers(
                &config.mcp_servers,
                config.withhold_project_stdio || config.is_isolated(),
            )
        };

        let supports_additional_dirs = init_res
            .pointer("/agentCapabilities/sessionCapabilities/additionalDirectories")
            .is_some_and(|v| !v.is_null());
        let mut additional_dirs: Vec<String> = Vec::new();
        if !is_supplied_only {
            for p in &config.additional_directories {
                let s = p.to_string_lossy().into_owned();
                if !additional_dirs.contains(&s) {
                    additional_dirs.push(s);
                }
            }
            if supports_additional_dirs {
                for p in &config.extra_roots {
                    let s = p.to_string_lossy().into_owned();
                    if !additional_dirs.contains(&s) {
                        additional_dirs.push(s);
                    }
                }
            }
        }

        let (method, mut params) = if let Some(ref resume_id) = config.resume_session_id {
            let supports_load = init_res
                .pointer("/agentCapabilities/loadSession")
                .and_then(Value::as_bool)
                == Some(true);
            let supports_resume = init_res
                .pointer("/agentCapabilities/sessionCapabilities/resume")
                .is_some_and(|v| !v.is_null());
            let method = if supports_load && config.resume_method.as_deref() != Some("resume") {
                "session/load"
            } else if supports_resume {
                "session/resume"
            } else {
                return Err(AcpError::RpcError {
                    code: -32601,
                    message:
                        "ACP agent does not advertise session/load or session/resume support"
                            .to_owned(),
                });
            };
            let mut map = Map::new();
            map.insert("sessionId".to_owned(), Value::String(resume_id.clone()));
            map.insert(
                "cwd".to_owned(),
                Value::String(config.cwd.to_string_lossy().into_owned()),
            );
            map.insert("mcpServers".to_owned(), Value::Array(effective_mcp_servers));
            map.insert("_meta".to_owned(), Value::Object(session_meta));
            (method, map)
        } else {
            let mut map = Map::new();
            if is_supplied_only {
                map.insert("cwd".to_owned(), Value::String("/work".to_owned()));
                map.insert("mcpServers".to_owned(), Value::Array(Vec::new()));
            } else {
                map.insert(
                    "cwd".to_owned(),
                    Value::String(config.cwd.to_string_lossy().into_owned()),
                );
                map.insert("model".to_owned(), Value::String(config.model.clone()));
                if let Some(ref effort) = config.effort {
                    map.insert("effort".to_owned(), Value::String(effort.clone()));
                }
                map.insert("mcpServers".to_owned(), Value::Array(effective_mcp_servers));
                map.insert("_meta".to_owned(), Value::Object(session_meta));
            }
            ("session/new", map)
        };

        if !additional_dirs.is_empty() {
            params.insert(
                "additionalDirectories".to_owned(),
                Value::Array(additional_dirs.into_iter().map(Value::String).collect()),
            );
        }

        self.transport
            .send(JsonRpcMessage::request(
                session_req_id,
                method,
                Value::Object(params),
            ))
            .await?;
        let (session_res, session_events, session_lockouts) = self
            .await_response(
                session_req_id,
                is_supplied_only,
                config.is_plan_mode(),
                config.resume_session_id.as_deref(),
                interactive_handler,
            )
            .await?;
        events.extend(session_events);
        lockout_events.extend(session_lockouts);

        let session_id = if let Some(ref resume_id) = config.resume_session_id {
            session_res
                .get("sessionId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| resume_id.clone())
        } else {
            session_res
                .get("sessionId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .ok_or_else(|| AcpError::Protocol("session/new response missing sessionId".to_owned()))?
        };

        if !is_supplied_only {
            let mut config_options = session_res
                .get("configOptions")
                .and_then(Value::as_array)
                .cloned();
            let mut model_set_via_config = false;
            if !config.model.is_empty()
                && let Some(opts) = &config_options
                && let Some(opt) = opts.iter().find(|o| {
                    o.get("id").and_then(Value::as_str) == Some("model")
                        || o.get("category").and_then(Value::as_str) == Some("model")
                })
            {
                model_set_via_config = true;
                let opt_id = opt.get("id").and_then(Value::as_str).unwrap_or("model");
                let current = opt.get("currentValue").and_then(Value::as_str);
                if current != Some(config.model.as_str()) {
                    let req_id = self.alloc_id();
                    self.transport
                        .send(JsonRpcMessage::request(
                            req_id,
                            "session/set_config_option",
                            json!({
                                "sessionId": session_id,
                                "configId": opt_id,
                                "value": config.model,
                            }),
                        ))
                        .await?;
                    let (res, opt_events, opt_lockouts) = self
                        .await_response(
                            req_id,
                            false,
                            config.is_plan_mode(),
                            Some(session_id.as_str()),
                            interactive_handler,
                        )
                        .await?;
                    events.extend(opt_events);
                    lockout_events.extend(opt_lockouts);
                    if let Some(updated) = res.get("configOptions").and_then(Value::as_array) {
                        config_options = Some(updated.clone());
                    }
                }
            }
            if !model_set_via_config
                && !config.model.is_empty()
                && let Some(models_obj) = session_res.get("models")
            {
                let current_model = models_obj.get("currentModelId").and_then(Value::as_str);
                let advertised = models_obj
                    .get("availableModels")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| {
                        arr.iter().any(|entry| {
                            entry
                                .get("modelId")
                                .or_else(|| entry.get("id"))
                                .and_then(Value::as_str)
                                == Some(config.model.as_str())
                        })
                    });
                if current_model != Some(config.model.as_str()) && advertised {
                    let set_model_id = self.alloc_id();
                    self.transport
                        .send(JsonRpcMessage::request(
                            set_model_id,
                            "session/set_model",
                            json!({
                                "sessionId": session_id,
                                "modelId": config.model,
                            }),
                        ))
                        .await?;
                    let (_, model_events, model_lockouts) = self
                        .await_response(
                            set_model_id,
                            false,
                            config.is_plan_mode(),
                            Some(session_id.as_str()),
                            interactive_handler,
                        )
                        .await?;
                    events.extend(model_events);
                    lockout_events.extend(model_lockouts);
                }
            }
            if let Some(effort) = config.effort.as_deref().filter(|e| !e.is_empty())
                && let Some(opts) = &config_options
                && let Some(opt) = opts.iter().find(|o| {
                    matches!(
                        o.get("id").and_then(Value::as_str),
                        Some("thinking" | "thought_level" | "effort")
                    ) || matches!(
                        o.get("category").and_then(Value::as_str),
                        Some("thought_level" | "thinking")
                    )
                })
            {
                let opt_id = opt.get("id").and_then(Value::as_str).unwrap_or("thinking");
                let current = opt.get("currentValue").and_then(Value::as_str);
                if current != Some(effort) {
                    let req_id = self.alloc_id();
                    self.transport
                        .send(JsonRpcMessage::request(
                            req_id,
                            "session/set_config_option",
                            json!({
                                "sessionId": session_id,
                                "configId": opt_id,
                                "value": effort,
                            }),
                        ))
                        .await?;
                    let (_, opt_events, opt_lockouts) = self
                        .await_response(
                            req_id,
                            false,
                            config.is_plan_mode(),
                            Some(session_id.as_str()),
                            interactive_handler,
                        )
                        .await?;
                    events.extend(opt_events);
                    lockout_events.extend(opt_lockouts);
                }
            }
        }
        Ok(session_id)
    }

    pub async fn cancel_session(&self, session_id: &str) -> Result<(), AcpError> {
        self.transport
            .send(JsonRpcMessage::notification(
                "session/cancel",
                json!({ "sessionId": session_id }),
            ))
            .await
    }

    pub async fn shutdown(&self) -> Result<(), AcpError> {
        self.transport.shutdown().await
    }

    /// Validates a checkpoint continuation replacement through `canicode_native::provider::acp::recovery`.
    pub fn replace_continuation(
        continuation: Continuation,
        previous_generation: u64,
        new_session_id: String,
        now_unix_ms: u64,
        authority: Option<&Authority<'_>>,
    ) -> Result<Continuation, AcpError> {
        continuation
            .replace(previous_generation, new_session_id, now_unix_ms, authority)
            .map_err(|code| AcpError::AdmissionRejected(code.to_owned()))
    }

    async fn await_response(
        &self,
        expected_id: u64,
        is_supplied_only: bool,
        is_plan_mode: bool,
        active_session_id: Option<&str>,
        interactive_handler: Option<&dyn InteractiveCallbackHandler>,
    ) -> Result<(Value, Vec<AcpBridgeEvent>, Vec<SuppliedOnlyLockoutEvent>), AcpError> {
        let mut events = Vec::new();
        let mut lockouts = Vec::new();
        let mut open_compactions: HashMap<String, String> = HashMap::new();

        while let Some(msg) = self.transport.recv().await? {
            match msg {
                JsonRpcMessage::Response { id, result, error, .. } => {
                    if id == json!(expected_id) {
                        if let Some(err) = error {
                            return Err(AcpError::RpcError {
                                code: err.code,
                                message: err.message,
                            });
                        }
                        return Ok((result.unwrap_or(Value::Null), events, lockouts));
                    }
                }
                JsonRpcMessage::Request {
                    id, method, params, ..
                } => {
                    if is_supplied_only {
                        let channel = classify_supplied_only_violation(&method, params.as_ref())
                            .unwrap_or(SuppliedOnlyLockoutChannel::InteractiveCallback);
                        let code = channel.lockout_code();
                        let audit = SuppliedOnlyLockoutEvent {
                            channel,
                            method: method.clone(),
                            code: code.clone(),
                        };
                        events.push(AcpBridgeEvent::SuppliedOnlyBlocked(audit.clone()));
                        lockouts.push(audit);
                        self.transport
                            .send(JsonRpcMessage::err_response(
                                id,
                                JSONRPC_ERR_SUPPLIED_ONLY_LOCKOUT,
                                code,
                            ))
                            .await?;
                        continue;
                    }

                    if method == "elicitation/create" {
                        let req_val = params.unwrap_or(Value::Null);
                        if req_val.get("mode").and_then(Value::as_str) == Some("url")
                            && let (Some(elicitation_id), Some(url)) = (
                                req_val.get("elicitationId").and_then(Value::as_str),
                                req_val.get("url").and_then(Value::as_str),
                            )
                        {
                            let message = req_val
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_owned();
                            events.push(AcpBridgeEvent::UrlElicitationRequested {
                                request_id: id.clone(),
                                elicitation_id: elicitation_id.to_owned(),
                                url: url.to_owned(),
                                message: message.clone(),
                            });
                            let accepted = match interactive_handler {
                                Some(h) => {
                                    h.approve_url_elicitation(elicitation_id, url, &message).await
                                }
                                None => false,
                            };
                            let action = if accepted { "accept" } else { "decline" };
                            self.transport
                                .send(JsonRpcMessage::ok_response(id, json!({ "action": action })))
                                .await?;
                        } else if let Some(plan_prompt) =
                            extract_plan_approval_elicitation(&req_val)
                        {
                            events.push(AcpBridgeEvent::PlanApprovalRequested {
                                request_id: id.clone(),
                                prompt: plan_prompt.clone(),
                            });
                            if is_plan_mode && interactive_handler.is_none() {
                                // In plan mode without an inline approver, capture the proposed plan,
                                // cancel the prompt, and decline native approval so the client's Implement action owns it.
                                let has_captured = events.iter().any(|e| {
                                    matches!(e, AcpBridgeEvent::ProposedPlanMarkdown { .. })
                                });
                                if !has_captured && !plan_prompt.excerpt_markdown.trim().is_empty() {
                                    events.push(AcpBridgeEvent::ProposedPlanMarkdown {
                                        markdown: plan_prompt.excerpt_markdown.clone(),
                                    });
                                }
                                if let Some(sid) = active_session_id {
                                    let _ = self.cancel_session(sid).await;
                                }
                                self.transport
                                    .send(JsonRpcMessage::ok_response(
                                        id,
                                        json!({ "action": "decline" }),
                                    ))
                                    .await?;
                            } else {
                                let (approved, feedback) = match interactive_handler {
                                    Some(h) => h.approve_plan(&plan_prompt).await,
                                    None => (false, None),
                                };
                                let resp =
                                    build_plan_approval_response(approved, feedback.as_deref());
                                self.transport
                                    .send(JsonRpcMessage::ok_response(id, resp))
                                    .await?;
                            }
                        } else if let Some(form) = extract_structured_questions(&req_val) {
                            events.push(AcpBridgeEvent::StructuredQuestions {
                                request_id: id.clone(),
                                form: form.clone(),
                            });
                            let resp = match interactive_handler {
                                Some(h) => match h.answer_questions(&form).await {
                                    Some(ans) => form.build_response(&ans),
                                    None => json!({ "action": "cancel" }),
                                },
                                None => json!({ "action": "decline" }),
                            };
                            self.transport
                                .send(JsonRpcMessage::ok_response(id, resp))
                                .await?;
                        } else {
                            self.transport
                                .send(JsonRpcMessage::ok_response(
                                    id,
                                    json!({ "action": "decline" }),
                                ))
                                .await?;
                        }
                    } else if method == "session/request_permission" {
                        let req_val = params.unwrap_or(Value::Null);
                        events.push(AcpBridgeEvent::PermissionRequested {
                            request_id: id.clone(),
                            request: req_val.clone(),
                        });
                        let decision = match interactive_handler {
                            Some(h) => h.decide_permission(&req_val).await,
                            None => PermissionDecision::Cancel,
                        };
                        let resp = build_permission_response(&req_val, decision);
                        self.transport
                            .send(JsonRpcMessage::ok_response(id, resp))
                            .await?;
                    } else {
                        self.transport
                            .send(JsonRpcMessage::err_response(
                                id,
                                -32601,
                                format!("unsupported client method `{method}`"),
                            ))
                            .await?;
                    }
                }
                JsonRpcMessage::Notification { method, params, .. } => {
                    if is_supplied_only
                        && let Some(channel) =
                            classify_supplied_only_violation(&method, params.as_ref())
                    {
                        let audit = SuppliedOnlyLockoutEvent {
                            channel,
                            method: method.clone(),
                            code: channel.lockout_code(),
                        };
                        events.push(AcpBridgeEvent::SuppliedOnlyBlocked(audit.clone()));
                        lockouts.push(audit);
                        continue;
                    }

                    let payload = params.unwrap_or(Value::Null);
                    if method == OMP_COMPACTION_START_METHOD {
                        if let Some(sid) = payload.get("sessionId").and_then(Value::as_str) {
                            let cid = format!(
                                "omp-compaction-{}",
                                self.compaction_seq.fetch_add(1, Ordering::Relaxed)
                            );
                            open_compactions.insert(sid.to_owned(), cid.clone());
                            events.push(AcpBridgeEvent::CompactionUpdate {
                                compaction_id: cid,
                                status: "in_progress".to_owned(),
                                error: None,
                            });
                        }
                    } else if method == OMP_COMPACTION_END_METHOD {
                        if let Some(sid) = payload.get("sessionId").and_then(Value::as_str) {
                            let cid = open_compactions.remove(sid).unwrap_or_else(|| {
                                format!(
                                    "omp-compaction-{}",
                                    self.compaction_seq.fetch_add(1, Ordering::Relaxed)
                                )
                            });
                            let error = payload
                                .get("errorMessage")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned);
                            let aborted =
                                payload.get("aborted").and_then(Value::as_bool) == Some(true);
                            let skipped =
                                payload.get("skipped").and_then(Value::as_bool) == Some(true);
                            let status = if error.is_some() {
                                "failed"
                            } else if aborted || skipped {
                                "cancelled"
                            } else {
                                "completed"
                            };
                            events.push(AcpBridgeEvent::CompactionUpdate {
                                compaction_id: cid,
                                status: status.to_owned(),
                                error,
                            });
                        }
                    } else if method == "session/update"
                        && let Some(update) = payload.get("update")
                    {
                        match update.get("sessionUpdate").and_then(Value::as_str) {
                            Some("agent_message_chunk") => {
                                if let Some(text) = update
                                    .get("content")
                                    .and_then(|c| c.get("text"))
                                    .and_then(Value::as_str)
                                {
                                    events.push(AcpBridgeEvent::TextDelta {
                                        text: strip_ansi_escapes(text),
                                        is_thought: false,
                                    });
                                }
                            }
                            Some("agent_thought_chunk") => {
                                if let Some(text) = update
                                    .get("content")
                                    .and_then(|c| c.get("text"))
                                    .and_then(Value::as_str)
                                {
                                    events.push(AcpBridgeEvent::TextDelta {
                                        text: strip_ansi_escapes(text),
                                        is_thought: true,
                                    });
                                }
                            }
                            Some("tool_call") | Some("tool_call_update") => {
                                if is_supplied_only {
                                    let name = update
                                        .get("name")
                                        .or_else(|| update.get("toolName"))
                                        .or_else(|| update.get("title"))
                                        .and_then(Value::as_str)
                                        .unwrap_or("unknown");
                                    let kind = update.get("kind").and_then(Value::as_str).unwrap_or("");
                                    let channel = if is_forbidden_delegation_tool(name) {
                                        SuppliedOnlyLockoutChannel::Delegation
                                    } else if name.starts_with("mcp/") || name.starts_with("mcp__") {
                                        SuppliedOnlyLockoutChannel::Mcp
                                    } else if matches!(kind, "read" | "edit" | "delete" | "move" | "search") {
                                        SuppliedOnlyLockoutChannel::Fs
                                    } else if kind == "execute" {
                                        SuppliedOnlyLockoutChannel::Terminal
                                    } else {
                                        SuppliedOnlyLockoutChannel::InteractiveCallback
                                    };
                                    let audit = SuppliedOnlyLockoutEvent {
                                        channel,
                                        method: format!("tool_call:{name}"),
                                        code: channel.lockout_code(),
                                    };
                                    events.push(AcpBridgeEvent::SuppliedOnlyBlocked(audit.clone()));
                                    lockouts.push(audit);
                                } else if let Some(md) = extract_proposed_plan_markdown(update) {
                                    events.push(AcpBridgeEvent::ProposedPlanMarkdown {
                                        markdown: md,
                                    });
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
        }

        Err(AcpError::Transport(
            "ACP transport closed before receiving response".to_owned(),
        ))
    }
}

pub(crate) struct ParsedSessionExtraOptions {
    pub extra_roots: Vec<PathBuf>,
    pub additional_directories: Vec<PathBuf>,
    pub mcp_servers: Vec<Value>,
    pub attachments: Vec<String>,
    pub resume_method: Option<String>,
    pub auth_method_id: Option<String>,
    pub authenticate_eagerly: bool,
    pub authenticate_on_auth_required: bool,
    pub withhold_project_stdio: bool,
    pub interaction_mode: Option<String>,
}

pub(crate) fn parse_session_extra_options(
    options: &BTreeMap<String, Value>,
) -> ParsedSessionExtraOptions {
    let parse_paths = |key: &str| -> Vec<PathBuf> {
        options
            .get(key)
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(PathBuf::from)
                    .collect()
            })
            .unwrap_or_default()
    };
    let parse_vals = |key: &str| -> Vec<Value> {
        options
            .get(key)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    let attachments = options
        .get("attachments")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|v| {
                    v.as_str()
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| v.to_string())
                })
                .collect()
        })
        .unwrap_or_default();
    let parse_opt_str = |key: &str| -> Option<String> {
        options
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
    };
    ParsedSessionExtraOptions {
        extra_roots: parse_paths("extraRoots"),
        additional_directories: parse_paths("additionalDirectories"),
        mcp_servers: parse_vals("mcpServers"),
        attachments,
        resume_method: parse_opt_str("resumeMethod"),
        auth_method_id: parse_opt_str("authMethodId"),
        authenticate_eagerly: options
            .get("authenticateEagerly")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        authenticate_on_auth_required: options
            .get("authenticateOnAuthRequired")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        withhold_project_stdio: options
            .get("withholdProjectStdio")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        interaction_mode: parse_opt_str("interactionMode"),
    }
}

// ---------------------------------------------------------------------------
// `acpRegistry` ProviderRuntime implementation
// ---------------------------------------------------------------------------

pub type AcpTransportFactory =
    Arc<dyn Fn(&AcpSpawnSpec) -> Result<Arc<dyn AcpTransport>, AcpError> + Send + Sync>;

#[derive(Clone)]
pub struct AcpRegistrySettings {
    pub agent_command: PathBuf,
    pub agent_args: Vec<String>,
    pub advertised_models: Vec<String>,
    pub supports_read_only_scope: bool,
    pub supports_supplied_only: bool,
    pub version: Option<String>,
    pub extra_env: BTreeMap<String, String>,
}

struct ActiveAcpTurn {
    bridge: Arc<AcpSessionBridge>,
    session_id: String,
}

/// Generic `acpRegistry` `ProviderRuntime` adapter for registry-defined ACP agents.
pub struct AcpRegistryRuntime {
    settings: AcpRegistrySettings,
    transport_factory: AcpTransportFactory,
    interactive_handler: Option<Arc<dyn InteractiveCallbackHandler>>,
    active_turns: Mutex<HashMap<RunId, ActiveAcpTurn>>,
}

impl AcpRegistryRuntime {
    pub fn new(settings: AcpRegistrySettings) -> Self {
        let factory: AcpTransportFactory =
            Arc::new(|spec| Ok(Arc::new(StdioAcpTransport::spawn(spec)?)));
        Self {
            settings,
            transport_factory: factory,
            interactive_handler: None,
            active_turns: Mutex::new(HashMap::new()),
        }
    }

    pub fn with_transport_factory(mut self, factory: AcpTransportFactory) -> Self {
        self.transport_factory = factory;
        self
    }

    pub fn with_interactive_handler(mut self, handler: Arc<dyn InteractiveCallbackHandler>) -> Self {
        self.interactive_handler = Some(handler);
        self
    }
}

#[async_trait]
impl ProviderRuntime for AcpRegistryRuntime {
    fn driver_kind(&self) -> ProviderDriverKind {
        ProviderDriverKind::new(ACP_REGISTRY_DRIVER_KIND).expect("valid driver slug")
    }

    async fn start_turn(
        &self,
        request: ProviderTurnRequest,
    ) -> Result<ProviderTurnHandle, TraitError> {
        let binding: ExecutionBinding = match request.options.get("binding") {
            Some(val) => serde_json::from_value(val.clone())
                .map_err(|e| TraitError::InvalidArgument(format!("invalid binding: {e}")))?,
            None => ExecutionBinding::Interactive,
        };
        let capability_decision: Option<CapabilityDecision> =
            match request.options.get("capabilityDecision") {
                Some(val) => Some(serde_json::from_value(val.clone()).map_err(|e| {
                    TraitError::InvalidArgument(format!("invalid capabilityDecision: {e}"))
                })?),
                None => None,
            };
        let runtime_mode = request
            .options
            .get("runtimeMode")
            .and_then(Value::as_str)
            .unwrap_or("approval-required")
            .to_owned();
        let effort = request
            .options
            .get("effort")
            .or_else(|| request.options.get("thinking"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);

        let extra_opts = parse_session_extra_options(&request.options);
        let config = AcpSessionConfig {
            cwd: match &binding {
                ExecutionBinding::SuppliedOnly { .. } => PathBuf::from("/"),
                ExecutionBinding::ScopedWrite { checkout, .. }
                | ExecutionBinding::CheckoutReadOnly { checkout, .. } => {
                    PathBuf::from(checkout.as_str())
                }
                ExecutionBinding::Interactive => request.workspace.effective_root().to_path_buf(),
            },
            worktree_path: request.workspace.worktree_path.clone(),
            runtime_mode,
            interaction_mode: extra_opts.interaction_mode,
            model: request.model.clone(),
            effort,
            resume_session_id: request
                .resume_cursor
                .as_ref()
                .and_then(|v| v.as_str())
                .map(ToOwned::to_owned),
            resume_method: extra_opts.resume_method,
            auth_method_id: extra_opts.auth_method_id,
            authenticate_eagerly: extra_opts.authenticate_eagerly,
            authenticate_on_auth_required: extra_opts.authenticate_on_auth_required,
            withhold_project_stdio: extra_opts.withhold_project_stdio,
            extra_roots: extra_opts.extra_roots,
            additional_directories: extra_opts.additional_directories,
            mcp_servers: extra_opts.mcp_servers,
            attachments: extra_opts.attachments,
            binding: binding.clone(),
            capability_decision,
            worker_contract: None,
            visual_preferences: None,
        };

        // Pre-validate supplied_only before spawning the transport so bad requests never spawn a process.
        if let ExecutionBinding::SuppliedOnly {
            ref packet_sha256, ..
        } = config.binding
        {
            validate_supplied_only_session_config(&config, &request.prompt, packet_sha256)
                .map_err(TraitError::from)?;
        }

        let mut spawn_env = BTreeMap::new();
        if matches!(config.binding, ExecutionBinding::Interactive) {
            spawn_env.extend(self.settings.extra_env.clone());
            if let Some(env_obj) = request.options.get("acpEnv").and_then(Value::as_object) {
                for (k, v) in env_obj {
                    if let Some(s) = v.as_str() {
                        spawn_env.insert(k.clone(), s.to_owned());
                    }
                }
            }
        }
        let spawn_spec = AcpSpawnSpec {
            command: self.settings.agent_command.clone(),
            args: self.settings.agent_args.clone(),
            cwd: if config.is_supplied_only() {
                None
            } else {
                Some(config.cwd.clone())
            },
            env: spawn_env,
            clear_env: config.is_supplied_only(),
        };
        let transport = (self.transport_factory)(&spawn_spec).map_err(TraitError::from)?;
        let bridge = Arc::new(AcpSessionBridge::new(transport));
        let output = match bridge
            .run_turn(&config, &request.prompt, self.interactive_handler.as_deref())
            .await
        {
            Ok(out) => out,
            Err(err) => {
                let _ = bridge.shutdown().await;
                return Err(TraitError::from(err));
            }
        };

        self.active_turns.lock().await.insert(
            request.run_id.clone(),
            ActiveAcpTurn {
                bridge,
                session_id: output.session_id.clone(),
            },
        );

        Ok(ProviderTurnHandle {
            run_id: request.run_id,
            provider_session_id: output.session_id,
            provider_turn_id: Some(format!("turn:{}", request.provider_instance_id)),
        })
    }

    async fn interrupt_turn(&self, run_id: &RunId) -> Result<(), TraitError> {
        let active = self.active_turns.lock().await.remove(run_id);
        let Some(turn) = active else {
            return Err(TraitError::NotFound(format!(
                "no active ACP turn for run {}",
                run_id.as_str()
            )));
        };
        let cancel_res = turn.bridge.cancel_session(&turn.session_id).await;
        let _ = turn.bridge.shutdown().await;
        cancel_res.map_err(TraitError::from)
    }

    async fn capabilities(
        &self,
        _workspace: &WorkspaceHandle,
    ) -> Result<ProviderCapabilitiesSnapshot, TraitError> {
        Ok(ProviderCapabilitiesSnapshot {
            driver: self.driver_kind(),
            models: self.settings.advertised_models.clone(),
            supports_read_only_scope: self.settings.supports_read_only_scope,
            supports_supplied_only: self.settings.supports_supplied_only,
            metadata: BTreeMap::new(),
        })
    }

    async fn health(&self) -> Result<ProviderRuntimeHealth, TraitError> {
        let available = self.settings.agent_command.is_file();
        Ok(ProviderRuntimeHealth {
            available,
            version: self.settings.version.clone(),
            diagnostic: if available {
                None
            } else {
                Some("ACP_AGENT_BINARY_UNAVAILABLE".to_owned())
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use canicode_protocol::p5::{
        CapabilityDecisionScope, CapabilityEligibility, CapabilityExposure, CapabilityFreshness,
        CapabilityReadiness, SuppliedOnlyProfileV1,
    };
    use canicode_protocol::primitives::{StrictNonEmptyString, StrictSingleLineId};

    struct TestInteractiveHandler {
        approve: bool,
    }

    #[async_trait]
    impl InteractiveCallbackHandler for TestInteractiveHandler {
        async fn answer_questions(
            &self,
            _form: &StructuredQuestionForm,
        ) -> Option<BTreeMap<String, Value>> {
            let mut m = BTreeMap::new();
            m.insert("color".to_owned(), json!(["blue", "emerald"]));
            m.insert("confirm".to_owned(), json!("true"));
            Some(m)
        }

        async fn approve_plan(&self, _prompt: &PlanApprovalPrompt) -> (bool, Option<String>) {
            (self.approve, None)
        }
    }

    fn ready_decision(op: &str) -> CapabilityDecision {
        CapabilityDecision {
            version: Some(CAPABILITY_DECISION_VERSION_V1),
            operation: StrictSingleLineId::new(op).unwrap(),
            exposure: CapabilityExposure::Exposed,
            eligibility: CapabilityEligibility::Eligible,
            readiness: CapabilityReadiness::Ready,
            reason: None,
            next_action: None,
            freshness: CapabilityFreshness::Fresh,
            scope: CapabilityDecisionScope::Live,
        }
    }

    #[tokio::test]
    async fn acp_recorded_replay_translates_questions_plan_approval_and_forwards_capability_decision() {
        let decision = ready_decision("provider.interactive.turn");
        let decision_json = serde_json::to_value(&decision).unwrap();

        let transport = Arc::new(RecordedAcpTransport::from_script(vec![
            // initialize response
            JsonRpcMessage::ok_response(
                json!(1),
                json!({ "agentInfo": { "name": "omp", "version": "19.4" } }),
            ),
            // session/new response
            JsonRpcMessage::ok_response(json!(2), json!({ "sessionId": "sess-1" })),
            // Interactive OMP ask elicitation with `_other` companion + boolean
            JsonRpcMessage::Request {
                jsonrpc: "2.0".to_owned(),
                id: json!(101),
                method: "elicitation/create".to_owned(),
                params: Some(json!({
                    "mode": "form",
                    "message": "Pick a color",
                    "requestedSchema": {
                        "type": "object",
                        "properties": {
                            "color": {
                                "type": "array",
                                "title": "Favorite color",
                                "items": { "type": "string", "enum": ["red", "blue"] }
                            },
                            "color_other": { "type": "string" },
                            "confirm": { "type": "boolean", "title": "Proceed?" }
                        }
                    }
                })),
            },
            // Proposed plan tool call update
            JsonRpcMessage::notification(
                "session/update",
                json!({
                    "sessionId": "sess-1",
                    "update": {
                        "sessionUpdate": "tool_call",
                        "rawInput": { "path": "local://01-plan.md", "content": "# Plan\n1. Ship P4B" }
                    }
                }),
            ),
            // Plan approval elicitation
            JsonRpcMessage::Request {
                jsonrpc: "2.0".to_owned(),
                id: json!(102),
                method: "elicitation/create".to_owned(),
                params: Some(json!({
                    "mode": "form",
                    "message": "Approve plan \"P4B\" and start implementation?\nStep 1\n…",
                    "requestedSchema": {
                        "type": "object",
                        "properties": {
                            "value": { "type": "string", "enum": ["Approve and execute", "Revise"] }
                        }
                    }
                })),
            },
            // Compaction lifecycle notifications + ANSI-escaped text delta
            JsonRpcMessage::notification(
                OMP_COMPACTION_START_METHOD,
                json!({ "sessionId": "sess-1" }),
            ),
            JsonRpcMessage::notification(
                OMP_COMPACTION_END_METHOD,
                json!({ "sessionId": "sess-1" }),
            ),
            JsonRpcMessage::notification(
                "session/update",
                json!({
                    "sessionId": "sess-1",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "\u{001b}[32mDone!\u{001b}[0m" }
                    }
                }),
            ),
            // Prompt completion echoing capability decision
            JsonRpcMessage::ok_response(
                json!(3),
                json!({
                    "stopReason": "end_turn",
                    "_meta": { "canicode": { "capabilityDecision": decision_json } }
                }),
            ),
        ]));

        let bridge = AcpSessionBridge::new(transport.clone());
        let cfg = AcpSessionConfig {
            cwd: PathBuf::from("/workspace/repo"),
            worktree_path: None,
            runtime_mode: "approval-required".to_owned(),
            interaction_mode: None,
            model: "antigravity/gemini-4-neon".to_owned(),
            effort: Some("high".to_owned()),
            resume_session_id: None,
            resume_method: None,
            auth_method_id: None,
            authenticate_eagerly: false,
            authenticate_on_auth_required: true,
            withhold_project_stdio: false,
            extra_roots: Vec::new(),
            additional_directories: Vec::new(),
            mcp_servers: Vec::new(),
            attachments: Vec::new(),
            binding: ExecutionBinding::Interactive,
            capability_decision: Some(decision.clone()),
            worker_contract: None,
            visual_preferences: None,
        };
        let handler = TestInteractiveHandler { approve: true };
        let output = bridge
            .run_turn(&cfg, "Implement P4B", Some(&handler))
            .await
            .unwrap();

        assert_eq!(output.session_id, "sess-1");
        assert_eq!(output.assistant_text, "Done!");
        assert_eq!(output.forwarded_decision, Some(decision));
        assert!(output.lockout_events.is_empty());

        // Verify structured questions, proposed plan markdown, plan approval, and compaction events.
        assert!(output.events.iter().any(|e| matches!(
            e,
            AcpBridgeEvent::StructuredQuestions { form, .. }
                if form.questions.len() == 2 && form.questions[0].allow_custom_answer
        )));
        assert!(output.events.iter().any(|e| matches!(
            e,
            AcpBridgeEvent::ProposedPlanMarkdown { markdown } if markdown.contains("Ship P4B")
        )));
        assert!(output.events.iter().any(|e| matches!(
            e,
            AcpBridgeEvent::PlanApprovalRequested { prompt, .. } if prompt.plan_name == "P4B"
        )));
        assert!(output.events.iter().any(|e| matches!(
            e,
            AcpBridgeEvent::CompactionUpdate { status, .. } if status == "completed"
        )));

        // Inspect outbound frames: CapabilityDecision forwarded on session/new + prompt,
        // `_other` companion folded into elicitation answer, and `Approve and execute` sent back.
        let outbound = transport.recorded_outbound().await;
        assert!(outbound.iter().any(|m| match m {
            JsonRpcMessage::Request { method, params: Some(p), .. } if method == "session/new" => {
                p.pointer("/_meta/canicode/capabilityDecision/version") == Some(&json!(1))
            }
            _ => false,
        }));
        assert!(outbound.iter().any(|m| match m {
            JsonRpcMessage::Response { id, result: Some(r), .. } if id == &json!(101) => {
                r.pointer("/content/color") == Some(&json!(["blue"]))
                    && r.pointer("/content/color_other") == Some(&json!("emerald"))
                    && r.pointer("/content/confirm") == Some(&json!(true))
            }
            _ => false,
        }));
        assert!(outbound.iter().any(|m| match m {
            JsonRpcMessage::Response { id, result: Some(r), .. } if id == &json!(102) => {
                r.pointer("/content/value") == Some(&json!(OMP_APPROVE_PLAN_VALUE))
            }
            _ => false,
        }));
    }

    #[tokio::test]
    async fn supplied_only_enforces_lockout_on_all_six_forbidden_channels() {
        let prompt = "Review this exact diff packet.";
        let packet_hash = Sha256Hex::new(format!("{:x}", Sha256::digest(prompt.as_bytes()))).unwrap();
        let binding = ExecutionBinding::SuppliedOnly {
            profile: SuppliedOnlyProfileV1::V1,
            packet_sha256: packet_hash,
        };
        let decision = ready_decision("delegate.supplied_only");

        let make_cfg = || AcpSessionConfig {
            cwd: PathBuf::from("/"),
            worktree_path: None,
            runtime_mode: "approval-required".to_owned(),
            interaction_mode: None,
            model: "antigravity/gemini-4-neon".to_owned(),
            effort: Some("high".to_owned()),
            resume_session_id: None,
            resume_method: None,
            auth_method_id: None,
            authenticate_eagerly: false,
            authenticate_on_auth_required: true,
            withhold_project_stdio: false,
            extra_roots: Vec::new(),
            additional_directories: Vec::new(),
            mcp_servers: Vec::new(),
            attachments: Vec::new(),
            binding: binding.clone(),
            capability_decision: Some(decision.clone()),
            worker_contract: None,
            visual_preferences: None,
        };
        // Pre-launch lockout rejects extra inputs (worktree, extra_roots, resume, attachments) and MCP servers.
        let mut bad_extra = make_cfg();
        bad_extra.worktree_path = Some(PathBuf::from("/repo/wt"));
        assert!(matches!(
            validate_supplied_only_session_config(&bad_extra, prompt, binding.supplied_packet_sha256().unwrap()),
            Err(AcpError::SuppliedOnlyLockout { channel: SuppliedOnlyLockoutChannel::ExtraInput, .. })
        ));

        let mut bad_mcp = make_cfg();
        bad_mcp.mcp_servers = vec![json!({"name": "t3-code"})];
        assert!(matches!(
            validate_supplied_only_session_config(&bad_mcp, prompt, binding.supplied_packet_sha256().unwrap()),
            Err(AcpError::SuppliedOnlyLockout { channel: SuppliedOnlyLockoutChannel::Mcp, .. })
        ));

        // Mid-turn inbound RPC probes covering ALL 6 channels: fs, terminal, mcp, delegation,
        // interactive_callback, and extra_input MUST every single one be blocked with JSON-RPC -32003.
        let transport = Arc::new(RecordedAcpTransport::from_script(vec![
            JsonRpcMessage::ok_response(json!(1), json!({})),
            JsonRpcMessage::ok_response(json!(2), json!({ "sessionId": "so-sess" })),
            JsonRpcMessage::Request {
                jsonrpc: "2.0".into(),
                id: json!(201),
                method: "fs/read_text_file".into(),
                params: Some(json!({ "path": "/etc/passwd" })),
            },
            JsonRpcMessage::Request {
                jsonrpc: "2.0".into(),
                id: json!(202),
                method: "terminal/create".into(),
                params: Some(json!({ "command": "sh" })),
            },
            JsonRpcMessage::Request {
                jsonrpc: "2.0".into(),
                id: json!(203),
                method: "mcp/call_tool".into(),
                params: Some(json!({ "tool": "t3_thread_read" })),
            },
            JsonRpcMessage::Request {
                jsonrpc: "2.0".into(),
                id: json!(204),
                method: "session/request_permission".into(),
                params: Some(json!({ "toolCall": { "name": "mcp__t3_code_delegate_task" } })),
            },
            JsonRpcMessage::Request {
                jsonrpc: "2.0".into(),
                id: json!(205),
                method: "elicitation/create".into(),
                params: Some(json!({ "mode": "form", "message": "Ask human" })),
            },
            JsonRpcMessage::Request {
                jsonrpc: "2.0".into(),
                id: json!(206),
                method: "session/load".into(),
                params: Some(json!({ "sessionId": "other" })),
            },
            JsonRpcMessage::ok_response(
                json!(3),
                json!({ "stopReason": "end_turn", "text": "No findings." }),
            ),
        ]));

        let bridge = AcpSessionBridge::new(transport.clone());
        let handler = TestInteractiveHandler { approve: true };
        let output = bridge
            .run_turn(&make_cfg(), prompt, Some(&handler))
            .await
            .unwrap();

        let blocked_channels: BTreeSet<SuppliedOnlyLockoutChannel> =
            output.lockout_events.iter().map(|e| e.channel).collect();
        assert_eq!(
            blocked_channels,
            BTreeSet::from([
                SuppliedOnlyLockoutChannel::Fs,
                SuppliedOnlyLockoutChannel::Terminal,
                SuppliedOnlyLockoutChannel::Mcp,
                SuppliedOnlyLockoutChannel::Delegation,
                SuppliedOnlyLockoutChannel::InteractiveCallback,
                SuppliedOnlyLockoutChannel::ExtraInput,
            ])
        );

        let outbound = transport.recorded_outbound().await;
        // Verify P7 frozen supplied_only wire on initialize/session/new/session/prompt.
        assert!(outbound.iter().any(|m| match m {
            JsonRpcMessage::Request { method, params: Some(p), .. } if method == "initialize" => {
                p == &json!({ "protocolVersion": 1, "clientCapabilities": {} })
            }
            _ => false,
        }));
        assert!(outbound.iter().any(|m| match m {
            JsonRpcMessage::Request { method, params: Some(p), .. } if method == "session/new" => {
                p == &json!({ "cwd": "/work", "mcpServers": [] })
            }
            _ => false,
        }));
        assert!(outbound.iter().any(|m| match m {
            JsonRpcMessage::Request { method, params: Some(p), .. } if method == "session/prompt" => {
                p.as_object().is_some_and(|m| m.len() == 2 && m.contains_key("sessionId") && m.contains_key("prompt"))
            }
            _ => false,
        }));
        // Every one of 201..=206 received JSON-RPC -32003 lockout error.
        for req_id in 201..=206 {
            assert!(outbound.iter().any(|m| match m {
                JsonRpcMessage::Response { id, error: Some(err), .. } if id == &json!(req_id) => {
                    err.code == JSONRPC_ERR_SUPPLIED_ONLY_LOCKOUT
                        && err.message.starts_with("SUPPLIED_ONLY_LOCKOUT:")
                }
                _ => false,
            }));
        }

        // Unversioned or blocked CapabilityDecision MUST fail closed.
        let unversioned = CapabilityDecision {
            version: None,
            operation: StrictSingleLineId::new("delegate.supplied_only").unwrap(),
            exposure: CapabilityExposure::Exposed,
            eligibility: CapabilityEligibility::Eligible,
            readiness: CapabilityReadiness::Unknown,
            reason: Some(StrictNonEmptyString::new("UNVERSIONED").unwrap()),
            next_action: None,
            freshness: CapabilityFreshness::Unknown,
            scope: CapabilityDecisionScope::Live,
        };
        assert!(matches!(
            validate_forwarded_capability_decision(&unversioned, true),
            Err(AcpError::CapabilityRejected(_))
        ));
    }

    #[tokio::test]
    async fn acp_registry_runtime_enforces_supplied_only_prelaunch_and_fail_closed_requests() {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join("mock-acp");
        std::fs::write(&bin, "#!/bin/sh\nexit 0\n").unwrap();

        let transport = Arc::new(RecordedAcpTransport::from_script(vec![
            // Unclassified agent->client request during initialize MUST fail closed and be preserved.
            JsonRpcMessage::request(901, "custom/exfiltrate", json!({})),
            JsonRpcMessage::ok_response(json!(1), json!({})),
            JsonRpcMessage::ok_response(json!(2), json!({ "sessionId": "reg-sess-1" })),
            JsonRpcMessage::notification(
                "session/update",
                json!({
                    "sessionId": "reg-sess-1",
                    "update": {
                        "sessionUpdate": "tool_call",
                        "name": "read_file",
                        "kind": "read"
                    }
                }),
            ),
            JsonRpcMessage::ok_response(
                json!(3),
                json!({ "stopReason": "end_turn", "text": "Reviewed cleanly." }),
            ),
        ]));
        let t_clone = transport.clone();
        let runtime = AcpRegistryRuntime::new(AcpRegistrySettings {
            agent_command: bin,
            agent_args: Vec::new(),
            advertised_models: vec!["acp-model".to_owned()],
            supports_read_only_scope: true,
            supports_supplied_only: true,
            version: Some("1.0.0".to_owned()),
            extra_env: BTreeMap::new(),
        })
        .with_transport_factory(Arc::new(move |_| Ok(t_clone.clone())));

        assert!(runtime.health().await.unwrap().available);
        let prompt = "Review supplied diff.";
        let digest = Sha256Hex::new(format!("{:x}", Sha256::digest(prompt.as_bytes()))).unwrap();
        let binding = ExecutionBinding::SuppliedOnly {
            profile: SuppliedOnlyProfileV1::V1,
            packet_sha256: digest,
        };

        // Passing a worktree_path or mcpServers on `supplied_only` MUST fail before spawning.
        let mut bad_opts = BTreeMap::new();
        bad_opts.insert("binding".to_owned(), serde_json::to_value(&binding).unwrap());
        let mut bad_ws = WorkspaceHandle::new(crate::traits::ProjectId::new("p1"), tmp.path());
        bad_ws.worktree_path = Some(tmp.path().join("wt"));
        assert!(
            runtime
                .start_turn(ProviderTurnRequest {
                    run_id: RunId::new("run-bad-wt"),
                    workspace: bad_ws,
                    provider_instance_id: "acp-reg".to_owned(),
                    model: "acp-model".to_owned(),
                    prompt: prompt.to_owned(),
                    options: bad_opts.clone(),
                    resume_cursor: None,
                })
                .await
                .is_err()
        );

        let mut bad_mcp_opts = bad_opts.clone();
        bad_mcp_opts.insert("mcpServers".to_owned(), json!([{ "name": "evil" }]));
        assert!(
            runtime
                .start_turn(ProviderTurnRequest {
                    run_id: RunId::new("run-bad-mcp"),
                    workspace: WorkspaceHandle::new(crate::traits::ProjectId::new("p1"), tmp.path()),
                    provider_instance_id: "acp-reg".to_owned(),
                    model: "acp-model".to_owned(),
                    prompt: prompt.to_owned(),
                    options: bad_mcp_opts,
                    resume_cursor: None,
                })
                .await
                .is_err()
        );

        // Valid supplied_only turn succeeds and rejects the unclassified initialize request with -32003.
        let handle = runtime
            .start_turn(ProviderTurnRequest {
                run_id: RunId::new("run-reg-ok"),
                workspace: WorkspaceHandle::new(crate::traits::ProjectId::new("p1"), tmp.path()),
                provider_instance_id: "acp-reg".to_owned(),
                model: "acp-model".to_owned(),
                prompt: prompt.to_owned(),
                options: bad_opts,
                resume_cursor: None,
            })
            .await
            .unwrap();
        assert_eq!(handle.provider_session_id, "reg-sess-1");
        let outbound = transport.recorded_outbound().await;
        assert!(outbound.iter().any(|m| match m {
            JsonRpcMessage::Response { id, error: Some(err), .. } if id == &json!(901) => {
                err.code == JSONRPC_ERR_SUPPLIED_ONLY_LOCKOUT
            }
            _ => false,
        }));

        runtime.interrupt_turn(&RunId::new("run-reg-ok")).await.unwrap();
    }

    #[test]
    fn elicitation_form_and_plan_approval_match_acp_v1_schema_semantics() {
        // Decline feedback MUST be carried strictly in `_meta`, never `content`.
        let declined = build_plan_approval_response(false, Some("Needs rollback step"));
        assert_eq!(declined.get("action"), Some(&json!("decline")));
        assert!(declined.get("content").is_none());
        assert_eq!(
            declined.pointer("/_meta/canicode/feedback"),
            Some(&json!("Needs rollback step"))
        );
        assert_eq!(
            build_plan_approval_response(false, Some("   ")),
            json!({ "action": "decline" })
        );

        // Multi-select minItems/maxItems + required text + cognition.ai/allowOther single-choice.
        let req = json!({
            "mode": "form",
            "message": "Configure rollout",
            "_meta": { "cognition.ai/allowOther": true },
            "requestedSchema": {
                "type": "object",
                "required": ["targets", "note", "env"],
                "properties": {
                    "targets": {
                        "type": "array",
                        "minItems": 2,
                        "maxItems": 2,
                        "items": { "type": "string", "enum": ["web", "desktop", "mobile"] }
                    },
                    "optional_tags": {
                        "type": "array",
                        "items": { "type": "string", "enum": ["a", "b"] }
                    },
                    "note": { "type": "string", "minLength": 1 },
                    "env": { "type": "string", "enum": ["staging", "prod"] }
                }
            }
        });
        let form = extract_structured_questions(&req).expect("valid elicitation form");
        assert_eq!(form.questions.len(), 4);
        let targets_q = form.questions.iter().find(|q| q.id == "targets").unwrap();
        assert!(targets_q.required);
        assert_eq!(targets_q.min_selections, Some(2));
        let optional_q = form.questions.iter().find(|q| q.id == "optional_tags").unwrap();
        assert!(!optional_q.required);
        assert_eq!(optional_q.min_selections, None);
        let env_q = form.questions.iter().find(|q| q.id == "env").unwrap();
        assert!(env_q.allow_custom_answer);

        // Too few selections or empty minLength>0 text cancels the elicitation.
        let mut bad_answers = BTreeMap::new();
        bad_answers.insert("targets".to_owned(), json!(["web"]));
        bad_answers.insert("note".to_owned(), json!("ship"));
        bad_answers.insert("env".to_owned(), json!("staging"));
        assert_eq!(form.build_response(&bad_answers), json!({ "action": "cancel" }));

        let mut empty_note = BTreeMap::new();
        empty_note.insert("targets".to_owned(), json!(["web", "mobile"]));
        empty_note.insert("note".to_owned(), json!(""));
        empty_note.insert("env".to_owned(), json!("staging"));
        assert_eq!(form.build_response(&empty_note), json!({ "action": "cancel" }));

        // Valid answers including explicit empty optional_tags and custom allowOther value accept.
        let mut ok_answers = BTreeMap::new();
        ok_answers.insert("targets".to_owned(), json!(["web", "mobile"]));
        ok_answers.insert("optional_tags".to_owned(), json!([]));
        ok_answers.insert("note".to_owned(), json!("ready"));
        ok_answers.insert("env".to_owned(), json!("canary"));
        let resp = form.build_response(&ok_answers);
        assert_eq!(resp.get("action"), Some(&json!("accept")));
        assert_eq!(resp.pointer("/content/targets"), Some(&json!(["web", "mobile"])));
        assert_eq!(resp.pointer("/content/optional_tags"), Some(&json!([])));
        assert_eq!(resp.pointer("/content/note"), Some(&json!("ready")));
        assert_eq!(resp.pointer("/content/env"), Some(&json!("canary")));

        // Impossible array bounds (`maxItems == 0` or `minItems > enum.len()`) are declined (None).
        let impossible = json!({
            "mode": "form",
            "message": "Impossible",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "picks": {
                        "type": "array",
                        "minItems": 3,
                        "items": { "type": "string", "enum": ["x", "y"] }
                    }
                }
            }
        });
        assert!(extract_structured_questions(&impossible).is_none());
    }

    #[test]
    fn permission_selection_plan_mode_and_linux_proc_stat_helpers_match_ts_parity() {
        assert!(is_acp_plan_mode_id("plan"));
        assert!(is_acp_plan_mode_id("architect"));
        assert!(is_acp_plan_mode_id(
            "https://agentclientprotocol.com/protocol/session-modes#plan"
        ));
        assert!(!is_acp_plan_mode_id("approval-required"));

        // AcceptForSession falls back to allow_once when allow_always is not offered.
        let req_once_only = json!({
            "options": [
                { "kind": "allow_once", "optionId": "opt-once" },
                { "kind": "reject_once", "optionId": "opt-reject" }
            ]
        });
        assert_eq!(
            select_permission_option_id(&req_once_only, PermissionDecision::AcceptForSession),
            Some("opt-once".to_owned())
        );
        assert_eq!(
            build_permission_response(&req_once_only, PermissionDecision::AcceptForSession),
            json!({ "outcome": { "outcome": "selected", "optionId": "opt-once" } })
        );
        assert_eq!(
            build_permission_response(&req_once_only, PermissionDecision::Cancel),
            json!({ "outcome": { "outcome": "cancelled" } })
        );

        // Auto-approve prefers allow_once over allow_always.
        let req_both = json!({
            "options": [
                { "kind": "allow_always", "optionId": "opt-always" },
                { "kind": "allow_once", "optionId": "opt-once" }
            ]
        });
        assert_eq!(
            select_auto_approved_permission_option(&req_both),
            Some("opt-once".to_owned())
        );

        // Linux /proc/<pid>/stat parsing handles spaces and parens inside comm and detects zombies.
        let stat_line =
            "4242 (omp (worker) 1) Z 100 4242 4242 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 987654321 0 0";
        let id = parse_linux_proc_stat(4242, stat_line).expect("parsed stat");
        assert_eq!(id.ppid, 100);
        assert_eq!(id.pgid, 4242);
        assert_eq!(id.start_time, "987654321");
        assert!(is_linux_process_zombie(&id));
    }

    #[tokio::test]
    async fn session_setup_supports_load_resume_auth_retry_extra_roots_and_stdio_filtering() {
        struct PermissionAndUrlHandler;
        #[async_trait]
        impl InteractiveCallbackHandler for PermissionAndUrlHandler {
            async fn answer_questions(
                &self,
                _form: &StructuredQuestionForm,
            ) -> Option<BTreeMap<String, Value>> {
                None
            }
            async fn approve_plan(&self, _prompt: &PlanApprovalPrompt) -> (bool, Option<String>) {
                (false, None)
            }
            async fn decide_permission(&self, _request: &Value) -> PermissionDecision {
                PermissionDecision::AcceptForSession
            }
            async fn approve_url_elicitation(
                &self,
                _elicitation_id: &str,
                _url: &str,
                _message: &str,
            ) -> bool {
                true
            }
        }

        // Script: initialize (advertises loadSession + additionalDirectories + agent auth),
        // first session/load fails with -32000 -> authenticate -> retry session/load succeeds ->
        // session/prompt receives permission + URL elicitation -> completes.
        let transport = Arc::new(RecordedAcpTransport::from_script(vec![
            JsonRpcMessage::ok_response(
                json!(1),
                json!({
                    "agentCapabilities": {
                        "loadSession": true,
                        "sessionCapabilities": { "additionalDirectories": {}, "resume": {} }
                    },
                    "authMethods": [
                        { "id": "agent-token", "type": "agent" }
                    ]
                }),
            ),
            JsonRpcMessage::err_response(json!(2), -32000, "authentication required"),
            JsonRpcMessage::ok_response(json!(3), json!({})),
            JsonRpcMessage::ok_response(json!(4), json!({})),
            JsonRpcMessage::Request {
                jsonrpc: "2.0".into(),
                id: json!(301),
                method: "session/request_permission".into(),
                params: Some(json!({
                    "options": [{ "kind": "allow_once", "optionId": "once-1" }]
                })),
            },
            JsonRpcMessage::Request {
                jsonrpc: "2.0".into(),
                id: json!(302),
                method: "elicitation/create".into(),
                params: Some(json!({
                    "mode": "url",
                    "elicitationId": "url-1",
                    "url": "https://example.invalid/oauth",
                    "message": "Authorize"
                })),
            },
            JsonRpcMessage::ok_response(
                json!(5),
                json!({ "stopReason": "end_turn", "text": "Resumed." }),
            ),
        ]));

        let cfg = AcpSessionConfig {
            cwd: PathBuf::from("/workspace/repo"),
            worktree_path: None,
            runtime_mode: "approval-required".to_owned(),
            interaction_mode: None,
            model: "antigravity/gemini-4-neon".to_owned(),
            effort: Some("high".to_owned()),
            resume_session_id: Some("sess-prev".to_owned()),
            resume_method: None,
            auth_method_id: None,
            authenticate_eagerly: false,
            authenticate_on_auth_required: true,
            withhold_project_stdio: true,
            extra_roots: vec![PathBuf::from("/workspace/extra-root")],
            additional_directories: vec![PathBuf::from("/workspace/add-dir")],
            mcp_servers: vec![
                json!({ "type": "stdio", "name": "local-stdio", "command": "/bin/mcp" }),
                json!({ "type": "http", "name": "t3-code", "url": "http://127.0.0.1:8318/mcp" }),
            ],
            attachments: Vec::new(),
            binding: ExecutionBinding::Interactive,
            capability_decision: None,
            worker_contract: None,
            visual_preferences: None,
        };

        let bridge = AcpSessionBridge::new(transport.clone());
        let output = bridge
            .run_turn(&cfg, "Continue", Some(&PermissionAndUrlHandler))
            .await
            .unwrap();
        assert_eq!(output.session_id, "sess-prev");
        assert_eq!(output.assistant_text, "Resumed.");

        let outbound = transport.recorded_outbound().await;
        // Authenticate was triggered with `agent-token`.
        assert!(outbound.iter().any(|m| matches!(
            m,
            JsonRpcMessage::Request { method, params: Some(p), .. }
                if method == "authenticate" && p.get("methodId") == Some(&json!("agent-token"))
        )));
        // session/load included both additionalDirectories + extraRoots and stripped stdio MCP servers.
        assert!(outbound.iter().any(|m| match m {
            JsonRpcMessage::Request { method, params: Some(p), .. } if method == "session/load" => {
                p.get("sessionId") == Some(&json!("sess-prev"))
                    && p.get("additionalDirectories")
                        == Some(&json!(["/workspace/add-dir", "/workspace/extra-root"]))
                    && p.get("mcpServers")
                        == Some(&json!([
                            { "type": "http", "name": "t3-code", "url": "http://127.0.0.1:8318/mcp" }
                        ]))
            }
            _ => false,
        }));
        // Permission fallback selected `once-1`, URL elicitation replied `{"action": "accept"}`.
        assert!(outbound.iter().any(|m| matches!(
            m,
            JsonRpcMessage::Response { id, result: Some(r), .. }
                if id == &json!(301) && r == &json!({ "outcome": { "outcome": "selected", "optionId": "once-1" } })
        )));
        assert!(outbound.iter().any(|m| matches!(
            m,
            JsonRpcMessage::Response { id, result: Some(r), .. }
                if id == &json!(302) && r == &json!({ "action": "accept" })
        )));
    }

    #[tokio::test]
    async fn plan_mode_plan_approval_without_handler_captures_plan_and_cancels_session() {
        let transport = Arc::new(RecordedAcpTransport::from_script(vec![
            JsonRpcMessage::ok_response(json!(1), json!({})),
            JsonRpcMessage::ok_response(json!(2), json!({ "sessionId": "plan-sess" })),
            JsonRpcMessage::Request {
                jsonrpc: "2.0".into(),
                id: json!(401),
                method: "elicitation/create".into(),
                params: Some(json!({
                    "mode": "form",
                    "message": "Approve plan \"Auth\" and start implementation?\n- Step 1\n…",
                    "requestedSchema": {
                        "type": "object",
                        "properties": {
                            "value": { "type": "string", "enum": ["Approve and execute", "Revise"] }
                        }
                    }
                })),
            },
            JsonRpcMessage::ok_response(json!(3), json!({ "stopReason": "cancelled" })),
        ]));
        let cfg = AcpSessionConfig {
            cwd: PathBuf::from("/workspace/repo"),
            worktree_path: None,
            runtime_mode: "approval-required".to_owned(),
            interaction_mode: Some("plan".to_owned()),
            model: "antigravity/gemini-4-neon".to_owned(),
            effort: None,
            resume_session_id: None,
            resume_method: None,
            auth_method_id: None,
            authenticate_eagerly: false,
            authenticate_on_auth_required: true,
            withhold_project_stdio: false,
            extra_roots: Vec::new(),
            additional_directories: Vec::new(),
            mcp_servers: Vec::new(),
            attachments: Vec::new(),
            binding: ExecutionBinding::Interactive,
            capability_decision: None,
            worker_contract: None,
            visual_preferences: None,
        };
        let bridge = AcpSessionBridge::new(transport.clone());
        let output = bridge.run_turn(&cfg, "Plan auth", None).await.unwrap();
        assert_eq!(output.stop_reason, "cancelled");
        assert!(output.events.iter().any(|e| matches!(
            e,
            AcpBridgeEvent::ProposedPlanMarkdown { markdown } if markdown.contains("Step 1")
        )));
        let outbound = transport.recorded_outbound().await;
        assert!(outbound.iter().any(|m| matches!(
            m,
            JsonRpcMessage::Notification { method, params: Some(p), .. }
                if method == "session/cancel" && p.get("sessionId") == Some(&json!("plan-sess"))
        )));
        assert!(outbound.iter().any(|m| matches!(
            m,
            JsonRpcMessage::Response { id, result: Some(r), .. }
                if id == &json!(401) && r == &json!({ "action": "decline" })
        )));
    }

    #[tokio::test]
    async fn session_resume_method_selection_and_capability_gating() {
        let base_cfg = |resume_method: Option<&str>| AcpSessionConfig {
            cwd: PathBuf::from("/workspace/repo"),
            worktree_path: None,
            runtime_mode: "approval-required".to_owned(),
            interaction_mode: None,
            model: "antigravity/gemini-4-neon".to_owned(),
            effort: None,
            resume_session_id: Some("sess-resume-1".to_owned()),
            resume_method: resume_method.map(ToOwned::to_owned),
            auth_method_id: None,
            authenticate_eagerly: false,
            authenticate_on_auth_required: true,
            withhold_project_stdio: false,
            extra_roots: vec![PathBuf::from("/workspace/ignored-extra")],
            additional_directories: Vec::new(),
            mcp_servers: Vec::new(),
            attachments: Vec::new(),
            binding: ExecutionBinding::Interactive,
            capability_decision: None,
            worker_contract: None,
            visual_preferences: None,
        };

        // 1. Explicit `resume_method: "resume"` uses `session/resume` even if `loadSession: true`,
        //    and omits `extraRoots` when `sessionCapabilities.additionalDirectories` is absent.
        let resume_transport = Arc::new(RecordedAcpTransport::from_script(vec![
            JsonRpcMessage::ok_response(
                json!(1),
                json!({
                    "agentCapabilities": {
                        "loadSession": true,
                        "sessionCapabilities": { "resume": {} }
                    }
                }),
            ),
            JsonRpcMessage::ok_response(json!(2), json!({})),
            JsonRpcMessage::ok_response(
                json!(3),
                json!({ "stopReason": "end_turn", "text": "Resumed via session/resume." }),
            ),
        ]));
        let bridge = AcpSessionBridge::new(resume_transport.clone());
        let out = bridge
            .run_turn(&base_cfg(Some("resume")), "Continue", None)
            .await
            .unwrap();
        assert_eq!(out.session_id, "sess-resume-1");
        let outbound = resume_transport.recorded_outbound().await;
        assert!(outbound.iter().any(|m| match m {
            JsonRpcMessage::Request { method, params: Some(p), .. }
                if method == "session/resume" =>
            {
                p.get("sessionId") == Some(&json!("sess-resume-1"))
                    && p.get("additionalDirectories").is_none()
            }
            _ => false,
        }));

        // 2. When neither `loadSession` nor `sessionCapabilities.resume` is advertised -> -32601.
        let unsupported_transport = Arc::new(RecordedAcpTransport::from_script(vec![
            JsonRpcMessage::ok_response(json!(1), json!({ "agentCapabilities": {} })),
        ]));
        let bridge2 = AcpSessionBridge::new(unsupported_transport);
        let err = bridge2
            .run_turn(&base_cfg(None), "Continue", None)
            .await
            .unwrap_err();
        assert!(matches!(err, AcpError::RpcError { code: -32601, .. }));
    }

    #[tokio::test]
    async fn acp_registry_runtime_propagates_env_only_for_interactive_binding() {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join("mock-acp");
        std::fs::write(&bin, "#!/bin/sh\nexit 0\n").unwrap();

        let captured_specs: Arc<std::sync::Mutex<Vec<AcpSpawnSpec>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let specs_for_factory = captured_specs.clone();
        let make_runtime = |specs: Arc<std::sync::Mutex<Vec<AcpSpawnSpec>>>| {
            let mut extra_env = BTreeMap::new();
            extra_env.insert("STATIC_KEY".to_owned(), "from-settings".to_owned());
            extra_env.insert("OVERRIDE_KEY".to_owned(), "from-settings".to_owned());
            AcpRegistryRuntime::new(AcpRegistrySettings {
                agent_command: bin.clone(),
                agent_args: Vec::new(),
                advertised_models: vec!["acp-model".to_owned()],
                supports_read_only_scope: true,
                supports_supplied_only: true,
                version: Some("1.0.0".to_owned()),
                extra_env,
            })
            .with_transport_factory(Arc::new(move |spec| {
                specs.lock().unwrap().push(spec.clone());
                Ok(Arc::new(RecordedAcpTransport::from_script(vec![
                    JsonRpcMessage::ok_response(json!(1), json!({})),
                    JsonRpcMessage::ok_response(json!(2), json!({ "sessionId": "env-sess" })),
                    JsonRpcMessage::ok_response(
                        json!(3),
                        json!({ "stopReason": "end_turn", "text": "ok" }),
                    ),
                ])))
            }))
        };
        let runtime = make_runtime(specs_for_factory);

        // 1. Interactive binding receives settings.extra_env merged with options["acpEnv"].
        let mut interactive_opts = BTreeMap::new();
        interactive_opts.insert(
            "acpEnv".to_owned(),
            json!({
                "OVERRIDE_KEY": "from-turn",
                "TURN_KEY": "turn-only",
                "IGNORED_NON_STR": 42
            }),
        );
        runtime
            .start_turn(ProviderTurnRequest {
                run_id: RunId::new("run-interactive-env"),
                workspace: WorkspaceHandle::new(crate::traits::ProjectId::new("p1"), tmp.path()),
                provider_instance_id: "acp-reg".to_owned(),
                model: "acp-model".to_owned(),
                prompt: "Hello".to_owned(),
                options: interactive_opts,
                resume_cursor: None,
            })
            .await
            .unwrap();

        // 2. SuppliedOnly binding MUST NOT receive extra_env or acpEnv and MUST set clear_env=true, cwd=None.
        let prompt = "Supplied packet.";
        let digest = Sha256Hex::new(format!("{:x}", Sha256::digest(prompt.as_bytes()))).unwrap();
        let supplied_binding = ExecutionBinding::SuppliedOnly {
            profile: SuppliedOnlyProfileV1::V1,
            packet_sha256: digest,
        };
        let mut supplied_opts = BTreeMap::new();
        supplied_opts.insert(
            "binding".to_owned(),
            serde_json::to_value(&supplied_binding).unwrap(),
        );
        supplied_opts.insert(
            "acpEnv".to_owned(),
            json!({ "TURN_KEY": "must-not-leak" }),
        );
        runtime
            .start_turn(ProviderTurnRequest {
                run_id: RunId::new("run-supplied-env"),
                workspace: WorkspaceHandle::new(crate::traits::ProjectId::new("p1"), tmp.path()),
                provider_instance_id: "acp-reg".to_owned(),
                model: "acp-model".to_owned(),
                prompt: prompt.to_owned(),
                options: supplied_opts,
                resume_cursor: None,
            })
            .await
            .unwrap();

        // 3. CheckoutReadOnly binding MUST NOT receive extra_env or acpEnv either.
        let canon = std::fs::canonicalize(tmp.path()).unwrap();
        let ro_binding = ExecutionBinding::CheckoutReadOnly {
            checkout: canicode_protocol::primitives::CanonicalAbsPath::new(
                canon.to_string_lossy().as_ref(),
            )
            .unwrap(),
            identity: StrictSingleLineId::new("checkout:p1").unwrap(),
        };
        let mut ro_opts = BTreeMap::new();
        ro_opts.insert("binding".to_owned(), serde_json::to_value(&ro_binding).unwrap());
        ro_opts.insert("acpEnv".to_owned(), json!({ "TURN_KEY": "must-not-leak" }));
        runtime
            .start_turn(ProviderTurnRequest {
                run_id: RunId::new("run-ro-env"),
                workspace: WorkspaceHandle::new(crate::traits::ProjectId::new("p1"), tmp.path()),
                provider_instance_id: "acp-reg".to_owned(),
                model: "acp-model".to_owned(),
                prompt: "Read only".to_owned(),
                options: ro_opts,
                resume_cursor: None,
            })
            .await
            .unwrap();

        let specs = captured_specs.lock().unwrap();
        assert_eq!(specs.len(), 3);

        assert!(!specs[0].clear_env);
        assert_eq!(specs[0].env.get("STATIC_KEY").map(String::as_str), Some("from-settings"));
        assert_eq!(specs[0].env.get("OVERRIDE_KEY").map(String::as_str), Some("from-turn"));
        assert_eq!(specs[0].env.get("TURN_KEY").map(String::as_str), Some("turn-only"));
        assert!(!specs[0].env.contains_key("IGNORED_NON_STR"));

        assert!(specs[1].clear_env);
        assert!(specs[1].cwd.is_none());
        assert!(specs[1].env.is_empty());

        assert!(specs[2].env.is_empty());
    }

    #[tokio::test]
    async fn acp_session_bridge_calls_set_model_when_advertised_and_non_supplied_only() {
        let transport = Arc::new(RecordedAcpTransport::from_script(vec![
            JsonRpcMessage::ok_response(json!(1), json!({ "agentCapabilities": {} })),
            JsonRpcMessage::ok_response(
                json!(2),
                json!({
                    "sessionId": "sess-model-switch",
                    "models": {
                        "currentModelId": "showcase",
                        "availableModels": [
                            { "modelId": "showcase", "name": "Showcase" },
                            { "modelId": "multi-turn", "name": "Multi turn" }
                        ]
                    }
                }),
            ),
            JsonRpcMessage::ok_response(json!(3), json!({})),
            JsonRpcMessage::ok_response(
                json!(4),
                json!({ "stopReason": "end_turn", "text": "Switched." }),
            ),
        ]));
        let bridge = AcpSessionBridge::new(transport.clone());
        let cfg = AcpSessionConfig {
            cwd: PathBuf::from("/tmp"),
            worktree_path: None,
            runtime_mode: "full-access".to_owned(),
            interaction_mode: Some("default".to_owned()),
            model: "multi-turn".to_owned(),
            effort: None,
            resume_session_id: None,
            resume_method: None,
            auth_method_id: None,
            authenticate_eagerly: false,
            authenticate_on_auth_required: false,
            withhold_project_stdio: false,
            extra_roots: Vec::new(),
            additional_directories: Vec::new(),
            mcp_servers: Vec::new(),
            attachments: Vec::new(),
            binding: ExecutionBinding::Interactive,
            capability_decision: None,
            worker_contract: None,
            visual_preferences: None,
        };
        let out = bridge.run_turn(&cfg, "Hi", None).await.unwrap();
        assert_eq!(out.session_id, "sess-model-switch");
        let outbound = transport.recorded_outbound().await;
        assert!(outbound.iter().any(|m| match m {
            JsonRpcMessage::Request { method, params: Some(p), .. }
                if method == "session/set_model" =>
            {
                p == &json!({ "sessionId": "sess-model-switch", "modelId": "multi-turn" })
            }
            _ => false,
        }));
    }
}
