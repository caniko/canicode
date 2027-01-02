#![forbid(unsafe_code)]

//! OpenCode (`opencode`) HTTP/SSE v1 & v2 driver and SQLite/JSON usage reader.
//!
//! Protocol:
//! - Speaks HTTP/SSE directly (not forced into stdio JSON-RPC).
//! - Supports OpenCode v1 (`/session`, `/session/:id/message`, `/session/:id/abort`,
//!   `/session/:id/permissions/:perm_id`, `/event`) and OpenCode v2 (`/v2/session`,
//!   `/v2/session/:id/prompt`, `/v2/session/:id/abort`, `/v2/permission/:id/reply`,
//!   `/v2/event`) with fixed Basic auth username `"opencode"`.
//! - Routes `permission.updated` / `permission.asked` SSE events through [`PermissionGate`].
//! - `health()` and `capabilities()` query only non-paid server metadata endpoints.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use canicode_protocol::primitives::ProviderDriverKind;
use futures_util::StreamExt;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;
use walkdir::WalkDir;

use crate::providers::stdio_stream::{
    AllowAllPermissionGate, DriverStreamEvent, ExecutedModelRecorder, PaidProbeGuard,
    PermissionGate, RedactedTraceBuffer, ToolPermissionDecision, ToolPermissionRequest,
    TurnExecutionOutcome, UsageRecord, UsageSpeed, UsageTokenTotals, aggregate_usage_records,
    is_auth_error_text, token_count,
};
use crate::traits::{
    ProviderCapabilitiesSnapshot, ProviderRuntime, ProviderRuntimeHealth, ProviderTurnHandle,
    ProviderTurnRequest, RunId, TraitError, WorkspaceHandle,
};

pub const OPENCODE_DRIVER_KIND: &str = "opencode";
pub const OPENCODE_BASIC_USERNAME: &str = "opencode";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OpenCodeProtocolVersion {
    V1,
    V2,
}

#[derive(Clone, Debug)]
pub struct OpenCodeDriverConfig {
    pub base_url: String,
    pub protocol: OpenCodeProtocolVersion,
    pub password: Option<String>,
    pub advertised_models: Vec<String>,
}

impl Default for OpenCodeDriverConfig {
    fn default() -> Self {
        Self {
            base_url: "http://127.0.0.1:4096".to_string(),
            protocol: OpenCodeProtocolVersion::V2,
            password: None,
            advertised_models: vec![
                "opencode/claude-sonnet-4-6".to_string(),
                "opencode-go/gemini-3-flash".to_string(),
            ],
        }
    }
}

struct ActiveOpenCodeTurn {
    session_id: String,
    cancel: CancellationToken,
}

pub struct OpenCodeDriver {
    config: OpenCodeDriverConfig,
    http: reqwest::Client,
    permission_gate: Arc<dyn PermissionGate>,
    executed_models: ExecutedModelRecorder,
    paid_probes: PaidProbeGuard,
    trace: Arc<RedactedTraceBuffer>,
    active_turns: Arc<AsyncMutex<HashMap<RunId, ActiveOpenCodeTurn>>>,
    outcomes: Arc<AsyncMutex<HashMap<RunId, TurnExecutionOutcome>>>,
}

impl OpenCodeDriver {
    pub fn new(config: OpenCodeDriverConfig) -> Self {
        Self::with_permission_gate(config, Arc::new(AllowAllPermissionGate))
    }

    pub fn with_permission_gate(
        config: OpenCodeDriverConfig,
        permission_gate: Arc<dyn PermissionGate>,
    ) -> Self {
        Self {
            config,
            http: reqwest::Client::new(),
            permission_gate,
            executed_models: ExecutedModelRecorder::new(),
            paid_probes: PaidProbeGuard::new(),
            trace: Arc::new(RedactedTraceBuffer::default()),
            active_turns: Arc::new(AsyncMutex::new(HashMap::new())),
            outcomes: Arc::new(AsyncMutex::new(HashMap::new())),
        }
    }

    pub fn executed_models(&self) -> &ExecutedModelRecorder {
        &self.executed_models
    }

    pub fn paid_probe_count(&self) -> u64 {
        self.paid_probes.count()
    }

    pub fn trace_buffer(&self) -> &RedactedTraceBuffer {
        &self.trace
    }

    pub async fn last_outcome(&self, run_id: &RunId) -> Option<TurnExecutionOutcome> {
        self.outcomes.lock().await.get(run_id).cloned()
    }

    fn endpoint(&self, suffix: &str) -> String {
        let base = self.config.base_url.trim_end_matches('/');
        let prefix = match self.config.protocol {
            OpenCodeProtocolVersion::V1 => "",
            OpenCodeProtocolVersion::V2 => "/v2",
        };
        format!("{base}{prefix}{suffix}")
    }

    fn apply_auth(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        if let Some(password) = &self.config.password {
            req.basic_auth(OPENCODE_BASIC_USERNAME, Some(password))
        } else {
            req
        }
    }

    async fn check_status(resp: reqwest::Response) -> Result<reqwest::Response, TraitError> {
        let status = resp.status();
        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
            let body = resp.text().await.unwrap_or_default();
            return Err(TraitError::Unauthorized(format!(
                "opencode HTTP {status}: {body}"
            )));
        }
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            if is_auth_error_text(&body) {
                return Err(TraitError::Unauthorized(body));
            }
            return Err(TraitError::Unavailable(format!(
                "opencode HTTP {status}: {body}"
            )));
        }
        Ok(resp)
    }

    async fn create_or_resume_session(&self, request: &ProviderTurnRequest) -> Result<String, TraitError> {
        if let Some(existing) = request
            .resume_cursor
            .as_ref()
            .and_then(|c| c.get("sessionId").or_else(|| c.get("sessionID")))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            return Ok(existing.to_string());
        }

        let url = self.endpoint("/session");
        let resp = self
            .apply_auth(self.http.post(&url).json(&json!({
                "directory": request.workspace.effective_root().to_string_lossy(),
                "title": format!("run-{}", request.run_id),
            })))
            .send()
            .await
            .map_err(|e| TraitError::Unavailable(format!("opencode session create failed: {e}")))?;
        let resp = Self::check_status(resp).await?;
        let body: Value = resp
            .json()
            .await
            .map_err(|e| TraitError::Internal(format!("invalid opencode session json: {e}")))?;
        let sid = body
            .get("id")
            .or_else(|| body.pointer("/data/id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| TraitError::Internal("opencode session response missing id".to_string()))?;
        Ok(sid.to_string())
    }

    async fn reply_permission(
        &self,
        session_id: &str,
        permission_id: &str,
        decision: &ToolPermissionDecision,
    ) -> Result<(), TraitError> {
        let (url, body) = match self.config.protocol {
            OpenCodeProtocolVersion::V1 => {
                let response = match decision {
                    ToolPermissionDecision::Allow { .. } => "once",
                    ToolPermissionDecision::Deny { .. } => "reject",
                };
                (
                    self.endpoint(&format!("/session/{session_id}/permissions/{permission_id}")),
                    json!({ "response": response }),
                )
            }
            OpenCodeProtocolVersion::V2 => {
                let (reply, msg) = match decision {
                    ToolPermissionDecision::Allow { .. } => ("once", None),
                    ToolPermissionDecision::Deny { message, .. } => ("reject", Some(message.as_str())),
                };
                (
                    self.endpoint(&format!("/permission/{permission_id}/reply")),
                    json!({ "reply": reply, "message": msg }),
                )
            }
        };
        let resp = self
            .apply_auth(self.http.post(&url).json(&body))
            .send()
            .await
            .map_err(|e| TraitError::Unavailable(format!("opencode permission reply failed: {e}")))?;
        let _ = Self::check_status(resp).await?;
        Ok(())
    }

    async fn abort_session(&self, session_id: &str) {
        let url = self.endpoint(&format!("/session/{session_id}/abort"));
        let _ = self.apply_auth(self.http.post(&url)).send().await;
    }

    pub async fn run_turn_to_completion(
        &self,
        request: ProviderTurnRequest,
    ) -> Result<TurnExecutionOutcome, TraitError> {
        let session_id = self.create_or_resume_session(&request).await?;
        let cancel = CancellationToken::new();
        self.active_turns.lock().await.insert(
            request.run_id.clone(),
            ActiveOpenCodeTurn {
                session_id: session_id.clone(),
                cancel: cancel.clone(),
            },
        );

        // Subscribe to SSE before sending prompt because OpenCode's stream is volatile.
        let event_url = self.endpoint("/event");
        let sse_resp = self
            .apply_auth(
                self.http
                    .get(&event_url)
                    .header("accept", "text/event-stream"),
            )
            .send()
            .await
            .map_err(|e| {
                TraitError::Unavailable(format!("opencode SSE subscribe failed: {e}"))
            })?;
        let sse_resp = match Self::check_status(sse_resp).await {
            Ok(r) => r,
            Err(err) => {
                self.active_turns.lock().await.remove(&request.run_id);
                return Err(err);
            }
        };

        // Dispatch turn prompt
        let prompt_suffix = match self.config.protocol {
            OpenCodeProtocolVersion::V1 => format!("/session/{session_id}/message"),
            OpenCodeProtocolVersion::V2 => format!("/session/{session_id}/prompt"),
        };
        let (provider_id, model_id) = split_opencode_model(&request.model);
        let prompt_url = self.endpoint(&prompt_suffix);
        let prompt_body = json!({
            "model": { "providerID": provider_id, "modelID": model_id },
            "parts": [{ "type": "text", "text": request.prompt }],
        });
        self.trace.record("outbound", "prompt", prompt_body.clone());
        let prompt_resp = self
            .apply_auth(self.http.post(&prompt_url).json(&prompt_body))
            .send()
            .await
            .map_err(|e| TraitError::Unavailable(format!("opencode prompt send failed: {e}")))?;
        if let Err(err) = Self::check_status(prompt_resp).await {
            self.active_turns.lock().await.remove(&request.run_id);
            return Err(err);
        }

        let mut events = vec![DriverStreamEvent::SessionStarted {
            provider_session_id: session_id.clone(),
            model: Some(request.model.clone()),
        }];
        let mut full_text = String::new();
        let mut executed_model: Option<String> = None;
        let mut observed_usage: Option<UsageRecord> = None;
        let mut auth_failure: Option<String> = None;
        let mut cancelled = false;

        let mut stream = sse_resp.bytes_stream();
        let mut sse_parser = SseEventParser::default();

        'outer: loop {
            let chunk_opt = tokio::select! {
                _ = cancel.cancelled() => {
                    cancelled = true;
                    break 'outer;
                }
                next = stream.next() => next,
            };
            let Some(chunk_res) = chunk_opt else {
                break;
            };
            let chunk = match chunk_res {
                Ok(b) => b,
                Err(err) => {
                    if cancel.is_cancelled() {
                        cancelled = true;
                        break;
                    }
                    self.active_turns.lock().await.remove(&request.run_id);
                    return Err(TraitError::Internal(format!(
                        "opencode SSE read error: {err}"
                    )));
                }
            };

            for data in sse_parser.push(&chunk) {
                let Ok(ev) = serde_json::from_str::<Value>(&data) else {
                    continue;
                };
                self.trace.record("inbound", "sse", ev.clone());
                let ev_type = ev.get("type").and_then(Value::as_str).unwrap_or("");
                let props = ev.get("properties").unwrap_or(&ev);
                if let Some(ev_sid) = props
                    .get("sessionID")
                    .or_else(|| props.pointer("/info/sessionID"))
                    .and_then(Value::as_str)
                    && ev_sid != session_id
                {
                    continue;
                }

                match ev_type {
                    "message.part.updated" | "session.message.delta" => {
                        let delta = props
                            .get("delta")
                            .or_else(|| props.pointer("/part/text"))
                            .and_then(Value::as_str);
                        if let Some(text) = delta {
                            full_text.push_str(text);
                            events.push(DriverStreamEvent::TextDelta {
                                text: text.to_string(),
                            });
                        }
                    }
                    "message.updated" => {
                        let info = props.get("info").unwrap_or(props);
                        let model = info
                            .pointer("/model/id")
                            .or_else(|| info.get("modelID"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty());
                        let prov = info
                            .pointer("/model/providerID")
                            .or_else(|| info.get("providerID"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty());
                        if let Some(m) = model {
                            let qualified = match prov {
                                Some(p) if !m.contains('/') => format!("{p}/{m}"),
                                _ => m.to_string(),
                            };
                            executed_model = Some(qualified.clone());
                            self.executed_models.record(
                                request.run_id.clone(),
                                OPENCODE_DRIVER_KIND,
                                session_id.clone(),
                                info.get("id").and_then(Value::as_str).map(ToOwned::to_owned),
                                request.model.clone(),
                                qualified.clone(),
                                "message.updated",
                            );
                            events.push(DriverStreamEvent::ModelExecuted {
                                executed_model: qualified,
                                source: "message.updated".to_string(),
                            });
                        }
                        if let Ok(raw) = serde_json::to_string(info)
                            && let Some(rec) = parse_opencode_message(&raw, None, Some(&session_id), None)
                        {
                            events.push(DriverStreamEvent::UsageObserved { usage: rec.clone() });
                            observed_usage = Some(rec);
                        }
                    }
                    "permission.updated" | "permission.asked" => {
                        let perm_id = props
                            .get("id")
                            .or_else(|| props.get("permissionID"))
                            .and_then(Value::as_str)
                            .unwrap_or("perm-0")
                            .to_string();
                        let tool_name = props
                            .get("permission")
                            .or_else(|| props.get("tool"))
                            .or_else(|| props.get("title"))
                            .and_then(Value::as_str)
                            .unwrap_or("permission")
                            .to_string();
                        let decision = self
                            .permission_gate
                            .can_use_tool(ToolPermissionRequest {
                                run_id: request.run_id.clone(),
                                tool_name: tool_name.clone(),
                                input: props.clone(),
                                call_id: Some(perm_id.clone()),
                                reason: props
                                    .get("title")
                                    .and_then(Value::as_str)
                                    .map(ToOwned::to_owned),
                            })
                            .await;
                        let (allowed, msg) = match &decision {
                            ToolPermissionDecision::Allow { .. } => (true, None),
                            ToolPermissionDecision::Deny { message, .. } => {
                                (false, Some(message.clone()))
                            }
                        };
                        events.push(DriverStreamEvent::PermissionResolved {
                            tool_name,
                            allowed,
                            message: msg,
                        });
                        let _ = self.reply_permission(&session_id, &perm_id, &decision).await;
                    }
                    "session.error" | "session.execution.failed" => {
                        let msg = props
                            .pointer("/error/message")
                            .or_else(|| props.get("message"))
                            .and_then(Value::as_str)
                            .unwrap_or("opencode session error");
                        if is_auth_error_text(msg) {
                            auth_failure = Some(msg.to_string());
                            events.push(DriverStreamEvent::AuthError {
                                message: msg.to_string(),
                            });
                            break 'outer;
                        }
                        self.active_turns.lock().await.remove(&request.run_id);
                        return Err(TraitError::Internal(msg.to_string()));
                    }
                    "session.execution.interrupted" | "session.cancelled" => {
                        cancelled = true;
                        events.push(DriverStreamEvent::TurnCancelled {
                            reason: ev_type.to_string(),
                        });
                        break 'outer;
                    }
                    "session.idle" | "session.execution.succeeded" => {
                        events.push(DriverStreamEvent::TurnCompleted {
                            text: if full_text.is_empty() {
                                None
                            } else {
                                Some(full_text.clone())
                            },
                        });
                        break 'outer;
                    }
                    _ => {}
                }
            }
        }

        self.active_turns.lock().await.remove(&request.run_id);
        if let Some(msg) = auth_failure {
            return Err(TraitError::Unauthorized(msg));
        }
        if cancelled && !events.iter().any(|e| matches!(e, DriverStreamEvent::TurnCancelled { .. })) {
            events.push(DriverStreamEvent::TurnCancelled {
                reason: "cancelled".to_string(),
            });
        }

        let handle = ProviderTurnHandle {
            run_id: request.run_id.clone(),
            provider_session_id: session_id,
            provider_turn_id: None,
        };
        let outcome = TurnExecutionOutcome {
            handle,
            text: full_text,
            events,
            executed_model,
            usage: observed_usage,
            cancelled,
        };
        self.outcomes
            .lock()
            .await
            .insert(request.run_id, outcome.clone());
        Ok(outcome)
    }
}

#[async_trait]
impl ProviderRuntime for OpenCodeDriver {
    fn driver_kind(&self) -> ProviderDriverKind {
        ProviderDriverKind::new(OPENCODE_DRIVER_KIND).expect("valid opencode driver slug")
    }

    async fn start_turn(
        &self,
        request: ProviderTurnRequest,
    ) -> Result<ProviderTurnHandle, TraitError> {
        let outcome = self.run_turn_to_completion(request).await?;
        Ok(outcome.handle)
    }

    async fn interrupt_turn(&self, run_id: &RunId) -> Result<(), TraitError> {
        let (session_id, cancel) = {
            let active = self.active_turns.lock().await;
            let Some(entry) = active.get(run_id) else {
                return Err(TraitError::NotFound(format!(
                    "no active opencode turn for run {run_id}"
                )));
            };
            (entry.session_id.clone(), entry.cancel.clone())
        };
        cancel.cancel();
        self.abort_session(&session_id).await;
        Ok(())
    }

    async fn capabilities(
        &self,
        _workspace: &WorkspaceHandle,
    ) -> Result<ProviderCapabilitiesSnapshot, TraitError> {
        let mut metadata = BTreeMap::new();
        metadata.insert("protocol".to_string(), json!("http_sse"));
        metadata.insert("generation".to_string(), json!(self.config.protocol));
        metadata.insert("paidProbesIssued".to_string(), json!(self.paid_probes.count()));
        metadata.insert("supportsCanUseTool".to_string(), json!(true));
        metadata.insert("supportsResume".to_string(), json!(true));
        Ok(ProviderCapabilitiesSnapshot {
            driver: self.driver_kind(),
            models: self.config.advertised_models.clone(),
            supports_read_only_scope: false,
            supports_supplied_only: false,
            metadata,
        })
    }

    async fn health(&self) -> Result<ProviderRuntimeHealth, TraitError> {
        // Non-paid `/global/health` metadata endpoint only.
        let url = format!("{}/global/health", self.config.base_url.trim_end_matches('/'));
        match self.apply_auth(self.http.get(&url)).send().await {
            Ok(resp) if resp.status().is_success() => {
                let body: Value = resp.json().await.unwrap_or(Value::Null);
                let version = body
                    .get("version")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                Ok(ProviderRuntimeHealth {
                    available: true,
                    version,
                    diagnostic: None,
                })
            }
            Ok(resp) => Ok(ProviderRuntimeHealth {
                available: false,
                version: None,
                diagnostic: Some(format!("opencode health HTTP {}", resp.status())),
            }),
            Err(err) => Ok(ProviderRuntimeHealth {
                available: false,
                version: None,
                diagnostic: Some(format!("opencode unreachable: {err}")),
            }),
        }
    }
}

fn split_opencode_model(slug: &str) -> (&str, &str) {
    match slug.split_once('/') {
        Some((p, m)) if !p.is_empty() && !m.is_empty() => (p, m),
        _ => ("opencode", slug),
    }
}

/// Incremental SSE `data:` frame parser.
#[derive(Default)]
struct SseEventParser {
    line_buf: Vec<u8>,
    data_lines: Vec<String>,
}

impl SseEventParser {
    fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut events = Vec::new();
        for &b in bytes {
            if b == b'\n' {
                if self.line_buf.last() == Some(&b'\r') {
                    self.line_buf.pop();
                }
                if self.line_buf.is_empty() {
                    if !self.data_lines.is_empty() {
                        events.push(self.data_lines.join("\n"));
                        self.data_lines.clear();
                    }
                } else {
                    let line = String::from_utf8_lossy(&self.line_buf);
                    if let Some(rest) = line.strip_prefix("data:") {
                        self.data_lines
                            .push(rest.strip_prefix(' ').unwrap_or(rest).to_string());
                    }
                }
                self.line_buf.clear();
            } else {
                self.line_buf.push(b);
            }
        }
        events
    }
}

// ---------------------------------------------------------------------------
// OpenCode SQLite & JSON usage reader (parity with packages/provider-opencode/src/server/usage.ts)
// ---------------------------------------------------------------------------

pub fn parse_opencode_message(
    source: &str,
    fallback_id: Option<&str>,
    fallback_session_id: Option<&str>,
    fallback_timestamp_ms: Option<i64>,
) -> Option<UsageRecord> {
    let parsed: Value = serde_json::from_str(source).ok()?;
    let obj = parsed.as_object()?;
    if let Some(role) = obj.get("role").and_then(Value::as_str)
        && role != "assistant"
    {
        return None;
    }
    let usage = obj.get("tokens").and_then(Value::as_object)?;
    let cache = usage.get("cache").and_then(Value::as_object);
    let model_ref = obj.get("model").and_then(Value::as_object);
    let model = model_ref
        .and_then(|m| m.get("id").or_else(|| m.get("modelID")))
        .or_else(|| obj.get("modelID"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let provider_id = model_ref
        .and_then(|m| m.get("providerID"))
        .or_else(|| obj.get("providerID"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let timestamp_ms = parsed
        .pointer("/time/created")
        .and_then(Value::as_i64)
        .or(fallback_timestamp_ms)?;

    let reasoning_tokens = token_count(usage.get("reasoning"));
    let totals = UsageTokenTotals {
        uncached_input_tokens: token_count(usage.get("input")),
        cached_input_tokens: token_count(cache.and_then(|c| c.get("read"))),
        cache_creation_tokens: token_count(cache.and_then(|c| c.get("write"))),
        output_tokens: token_count(usage.get("output")).saturating_add(reasoning_tokens),
        reasoning_tokens,
    };
    if totals.total_tokens() == 0 {
        return None;
    }

    let id = fallback_id
        .filter(|s| !s.is_empty())
        .or_else(|| obj.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()));
    let session_id = fallback_session_id
        .filter(|s| !s.is_empty())
        .or_else(|| obj.get("sessionID").and_then(Value::as_str))
        .unwrap_or("")
        .to_string();

    let rate_model = if provider_id == "opencode-go" && !model.contains('/') {
        Some(format!("opencode_go/{model}"))
    } else {
        None
    };
    let is_free_gateway =
        matches!(provider_id, "opencode" | "opencode-go") && model.ends_with("-free");
    let reported_cost_usd = obj
        .get("cost")
        .and_then(Value::as_f64)
        .filter(|&c| c.is_finite() && (c > 0.0 || (is_free_gateway && c == 0.0)));

    Some(UsageRecord {
        provider: "opencode".to_string(),
        timestamp_ms,
        model: model.to_string(),
        rate_model,
        session_id,
        totals,
        cache_creation_1h_tokens: None,
        reported_cost_usd,
        speed: UsageSpeed::Standard,
        dedupe_key: id.map(|v| format!("opencode:{v}")),
    })
}

/// Reads OpenCode usage from SQLite (`opencode*.db`) and legacy JSON message files under `root_dir`.
pub fn read_opencode_usage_dir(root_dir: &Path) -> Vec<UsageRecord> {
    if !root_dir.exists() {
        return Vec::new();
    }
    let mut records = Vec::new();
    for entry in WalkDir::new(root_dir).into_iter().filter_map(Result::ok) {
        if !entry.file_type().is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy();
        if name.starts_with("opencode") && name.ends_with(".db") {
            if let Ok(conn) = Connection::open_with_flags(
                entry.path(),
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            ) {
                if let Ok(mut stmt) =
                    conn.prepare("SELECT id, session_id, time_created, data FROM message")
                {
                    if let Ok(rows) = stmt.query_map([], |row| {
                        Ok((
                            row.get::<_, String>(0).ok(),
                            row.get::<_, String>(1).ok(),
                            row.get::<_, i64>(2).ok(),
                            row.get::<_, String>(3)?,
                        ))
                    }) {
                        for row in rows.flatten() {
                            if let Some(rec) = parse_opencode_message(
                                &row.3,
                                row.0.as_deref(),
                                row.1.as_deref(),
                                row.2,
                            ) {
                                records.push(rec);
                            }
                        }
                    }
                }
            }
        } else if name.ends_with(".json")
            && let Ok(raw) = fs::read_to_string(entry.path())
            && let Some(rec) = parse_opencode_message(&raw, None, None, None)
        {
            records.push(rec);
        }
    }
    aggregate_usage_records(records)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::stdio_stream::FnPermissionGate;
    use crate::traits::ProjectId;
    use axum::extract::{Path as AxumPath, State};
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::sse::{Event, Sse};
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use base64::Engine;
    use std::convert::Infallible;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tempfile::TempDir;
    use tokio::sync::broadcast;
    use tokio_stream::wrappers::BroadcastStream;

    #[derive(Clone)]
    struct MockOpenCodeState {
        tx: broadcast::Sender<String>,
        expected_auth: Option<String>,
        permission_replies: Arc<AsyncMutex<Vec<(String, Value)>>>,
        aborted: Arc<AtomicBool>,
        hang: Arc<AtomicBool>,
    }

    fn check_basic_auth(headers: &HeaderMap, expected: &Option<String>) -> Result<(), StatusCode> {
        let Some(pass) = expected else {
            return Ok(());
        };
        let raw = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let expected_hdr = format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode(format!("opencode:{pass}"))
        );
        if raw == expected_hdr {
            Ok(())
        } else {
            Err(StatusCode::UNAUTHORIZED)
        }
    }

    async fn start_mock_opencode(
        expected_password: Option<&str>,
        hang: bool,
    ) -> (String, MockOpenCodeState) {
        let (tx, _) = broadcast::channel(64);
        let state = MockOpenCodeState {
            tx,
            expected_auth: expected_password.map(ToOwned::to_owned),
            permission_replies: Arc::new(AsyncMutex::new(Vec::new())),
            aborted: Arc::new(AtomicBool::new(false)),
            hang: Arc::new(AtomicBool::new(hang)),
        };

        let app = Router::new()
            .route(
                "/global/health",
                get(|headers: HeaderMap, State(s): State<MockOpenCodeState>| async move {
                    check_basic_auth(&headers, &s.expected_auth)?;
                    Ok::<_, StatusCode>(Json(json!({ "healthy": true, "version": "2.4.0" })))
                }),
            )
            .route(
                "/v2/session",
                post(|headers: HeaderMap, State(s): State<MockOpenCodeState>| async move {
                    check_basic_auth(&headers, &s.expected_auth)?;
                    Ok::<_, StatusCode>(Json(json!({ "id": "oc-sess-v2" })))
                }),
            )
            .route(
                "/session",
                post(|headers: HeaderMap, State(s): State<MockOpenCodeState>| async move {
                    check_basic_auth(&headers, &s.expected_auth)?;
                    Ok::<_, StatusCode>(Json(json!({ "id": "oc-sess-v1" })))
                }),
            )
            .route(
                "/v2/event",
                get(|headers: HeaderMap, State(s): State<MockOpenCodeState>| async move {
                    check_basic_auth(&headers, &s.expected_auth)?;
                    let rx = s.tx.subscribe();
                    let stream = BroadcastStream::new(rx).filter_map(|item| async move {
                        item.ok().map(|line| Ok::<Event, Infallible>(Event::default().data(line)))
                    });
                    Ok::<_, StatusCode>(Sse::new(stream))
                }),
            )
            .route(
                "/event",
                get(|headers: HeaderMap, State(s): State<MockOpenCodeState>| async move {
                    check_basic_auth(&headers, &s.expected_auth)?;
                    let rx = s.tx.subscribe();
                    let stream = BroadcastStream::new(rx).filter_map(|item| async move {
                        item.ok().map(|line| Ok::<Event, Infallible>(Event::default().data(line)))
                    });
                    Ok::<_, StatusCode>(Sse::new(stream))
                }),
            )
            .route(
                "/v2/session/{id}/prompt",
                post(
                    |headers: HeaderMap,
                     AxumPath(id): AxumPath<String>,
                     State(s): State<MockOpenCodeState>| async move {
                        check_basic_auth(&headers, &s.expected_auth)?;
                        let tx = s.tx.clone();
                        let hang = s.hang.load(Ordering::SeqCst);
                        tokio::spawn(async move {
                            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
                            let _ = tx.send(
                                json!({
                                    "type": "permission.asked",
                                    "properties": { "id": "perm-7", "sessionID": id, "permission": "bash", "title": "Run tests" }
                                })
                                .to_string(),
                            );
                            if hang {
                                return;
                            }
                            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                            let _ = tx.send(
                                json!({
                                    "type": "message.part.updated",
                                    "properties": { "sessionID": id, "delta": "OpenCode v2 reply" }
                                })
                                .to_string(),
                            );
                            let _ = tx.send(
                                json!({
                                    "type": "message.updated",
                                    "properties": {
                                        "sessionID": id,
                                        "info": {
                                            "id": "msg-oc-1",
                                            "role": "assistant",
                                            "providerID": "opencode-go",
                                            "modelID": "gemini-3-flash-actual",
                                            "time": { "created": 1766836800000i64 },
                                            "tokens": { "input": 90, "output": 20, "reasoning": 5, "cache": { "read": 10, "write": 0 } },
                                            "cost": 0.004
                                        }
                                    }
                                })
                                .to_string(),
                            );
                            let _ = tx.send(
                                json!({
                                    "type": "session.execution.succeeded",
                                    "properties": { "sessionID": id }
                                })
                                .to_string(),
                            );
                        });
                        Ok::<_, StatusCode>(Json(json!({ "accepted": true })))
                    },
                ),
            )
            .route(
                "/session/{id}/message",
                post(
                    |headers: HeaderMap,
                     AxumPath(id): AxumPath<String>,
                     State(s): State<MockOpenCodeState>| async move {
                        check_basic_auth(&headers, &s.expected_auth)?;
                        let tx = s.tx.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
                            let _ = tx.send(
                                json!({
                                    "type": "session.message.delta",
                                    "properties": { "sessionID": id, "delta": "OpenCode v1 resumed" }
                                })
                                .to_string(),
                            );
                            let _ = tx.send(
                                json!({
                                    "type": "session.idle",
                                    "properties": { "sessionID": id }
                                })
                                .to_string(),
                            );
                        });
                        Ok::<_, StatusCode>(Json(json!({ "accepted": true })))
                    },
                ),
            )
            .route(
                "/v2/permission/{id}/reply",
                post(
                    |headers: HeaderMap,
                     AxumPath(id): AxumPath<String>,
                     State(s): State<MockOpenCodeState>,
                     Json(body): Json<Value>| async move {
                        check_basic_auth(&headers, &s.expected_auth)?;
                        s.permission_replies.lock().await.push((id, body));
                        Ok::<_, StatusCode>(Json(json!({ "ok": true })))
                    },
                ),
            )
            .route(
                "/v2/session/{id}/abort",
                post(|headers: HeaderMap, State(s): State<MockOpenCodeState>| async move {
                    check_basic_auth(&headers, &s.expected_auth)?;
                    s.aborted.store(true, Ordering::SeqCst);
                    Ok::<_, StatusCode>(Json(json!({ "aborted": true })))
                }),
            )
            .with_state(state.clone());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), state)
    }

    #[tokio::test]
    async fn opencode_v2_and_v1_cover_permissions_streaming_resume_cancel_auth_and_executed_model()
    {
        let dir = TempDir::new().unwrap();
        let (base_url, state) = start_mock_opencode(Some("secret-pass"), false).await;

        let gate_hits = Arc::new(AtomicUsize::new(0));
        let gate_hits_ref = Arc::clone(&gate_hits);
        let driver = OpenCodeDriver::with_permission_gate(
            OpenCodeDriverConfig {
                base_url: base_url.clone(),
                protocol: OpenCodeProtocolVersion::V2,
                password: Some("secret-pass".to_string()),
                ..Default::default()
            },
            Arc::new(FnPermissionGate::new(move |_| {
                gate_hits_ref.fetch_add(1, Ordering::SeqCst);
                ToolPermissionDecision::Allow {
                    updated_input: None,
                }
            })),
        );

        let ws = WorkspaceHandle::new(ProjectId::new("proj-oc"), dir.path());
        let health = driver.health().await.unwrap();
        assert!(health.available);
        assert_eq!(health.version.as_deref(), Some("2.4.0"));
        assert_eq!(driver.capabilities(&ws).await.unwrap().driver.as_str(), OPENCODE_DRIVER_KIND);
        assert_eq!(driver.paid_probe_count(), 0);

        // V2 streaming + canUseTool + executedModel + usage
        let outcome = driver
            .run_turn_to_completion(ProviderTurnRequest {
                run_id: RunId::new("run-oc-v2"),
                workspace: ws.clone(),
                provider_instance_id: "opencode".to_string(),
                model: "opencode-go/gemini-3-flash".to_string(),
                prompt: "hi".to_string(),
                options: BTreeMap::new(),
                resume_cursor: None,
            })
            .await
            .unwrap();
        assert_eq!(outcome.handle.provider_session_id, "oc-sess-v2");
        assert_eq!(outcome.text, "OpenCode v2 reply");
        assert_eq!(gate_hits.load(Ordering::SeqCst), 1);
        assert_eq!(state.permission_replies.lock().await.len(), 1);
        assert_eq!(
            outcome.executed_model.as_deref(),
            Some("opencode-go/gemini-3-flash-actual")
        );
        assert_eq!(outcome.usage.as_ref().unwrap().totals.output_tokens, 25);

        // V1 resume test
        let v1_driver = OpenCodeDriver::new(OpenCodeDriverConfig {
            base_url: base_url.clone(),
            protocol: OpenCodeProtocolVersion::V1,
            password: Some("secret-pass".to_string()),
            ..Default::default()
        });
        let resumed = v1_driver
            .run_turn_to_completion(ProviderTurnRequest {
                run_id: RunId::new("run-oc-v1"),
                workspace: ws.clone(),
                provider_instance_id: "opencode".to_string(),
                model: "opencode/claude-sonnet-4-6".to_string(),
                prompt: "continue".to_string(),
                options: BTreeMap::new(),
                resume_cursor: Some(json!({ "sessionId": "oc-existing-9" })),
            })
            .await
            .unwrap();
        assert_eq!(resumed.handle.provider_session_id, "oc-existing-9");
        assert_eq!(resumed.text, "OpenCode v1 resumed");

        // Auth error (wrong password -> HTTP 401 -> TraitError::Unauthorized)
        let bad_auth = OpenCodeDriver::new(OpenCodeDriverConfig {
            base_url,
            protocol: OpenCodeProtocolVersion::V2,
            password: Some("wrong-pass".to_string()),
            ..Default::default()
        });
        let err = bad_auth
            .run_turn_to_completion(ProviderTurnRequest {
                run_id: RunId::new("run-oc-auth"),
                workspace: ws.clone(),
                provider_instance_id: "opencode".to_string(),
                model: "opencode/claude-sonnet-4-6".to_string(),
                prompt: "hi".to_string(),
                options: BTreeMap::new(),
                resume_cursor: None,
            })
            .await
            .unwrap_err();
        assert!(matches!(err, TraitError::Unauthorized(_)));

        // Cancel test
        let (hang_url, hang_state) = start_mock_opencode(None, true).await;
        let cancel_driver = Arc::new(OpenCodeDriver::new(OpenCodeDriverConfig {
            base_url: hang_url,
            protocol: OpenCodeProtocolVersion::V2,
            password: None,
            ..Default::default()
        }));
        let d_clone = Arc::clone(&cancel_driver);
        let req = ProviderTurnRequest {
            run_id: RunId::new("run-oc-cancel"),
            workspace: ws,
            provider_instance_id: "opencode".to_string(),
            model: "opencode/claude-sonnet-4-6".to_string(),
            prompt: "hang".to_string(),
            options: BTreeMap::new(),
            resume_cursor: None,
        };
        let task = tokio::spawn(async move { d_clone.run_turn_to_completion(req).await });
        for _ in 0..50 {
            if cancel_driver
                .active_turns
                .lock()
                .await
                .contains_key(&RunId::new("run-oc-cancel"))
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        cancel_driver
            .interrupt_turn(&RunId::new("run-oc-cancel"))
            .await
            .unwrap();
        let cancelled_out = task.await.unwrap().unwrap();
        assert!(cancelled_out.cancelled);
        assert!(hang_state.aborted.load(Ordering::SeqCst));
    }

    #[test]
    fn opencode_usage_reader_scans_sqlite_and_applies_litellm_and_free_gateway_rules() {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("opencode-main.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO message VALUES (?1, ?2, ?3, ?4)",
            (
                "m1",
                "s1",
                1766836800000i64,
                json!({
                    "role": "assistant",
                    "providerID": "opencode-go",
                    "modelID": "gemini-3-flash-free",
                    "tokens": { "input": 100, "output": 30, "reasoning": 10, "cache": { "read": 20, "write": 5 } },
                    "cost": 0.0
                })
                .to_string(),
            ),
        )
        .unwrap();
        conn.execute(
            "INSERT INTO message VALUES (?1, ?2, ?3, ?4)",
            (
                "m2",
                "s1",
                1766836900000i64,
                json!({
                    "role": "assistant",
                    "providerID": "anthropic",
                    "modelID": "claude-sonnet-4-6",
                    "tokens": { "input": 50, "output": 10 },
                    "cost": 0.0
                })
                .to_string(),
            ),
        )
        .unwrap();
        drop(conn);

        let records = read_opencode_usage_dir(dir.path());
        assert_eq!(records.len(), 2);
        assert_eq!(
            records[0].rate_model.as_deref(),
            Some("opencode_go/gemini-3-flash-free")
        );
        assert_eq!(records[0].totals.output_tokens, 40); // output + reasoning
        assert_eq!(records[0].reported_cost_usd, Some(0.0)); // free gateway keeps 0
        assert_eq!(records[1].reported_cost_usd, None); // non-gateway 0 omitted for shared pricing
    }
}
