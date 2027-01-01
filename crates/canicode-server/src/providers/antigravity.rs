#![forbid(unsafe_code)]

//! Antigravity (`antigravity`) binary/goals/probes driver and protobuf conversation usage reader.
//!
//! Protocol:
//! - Binary & installation probes inspect local executable/version (`OPEN_MODEL_ACCESS_RELEASE`)
//!   and remembered runtime modes without opening browsers or sending paid inference probes.
//! - Runs goals over Antigravity's stdio JSON-RPC ACP session (`initialize`, `session/new` or
//!   `session/load` resume, `session/prompt`, `session/cancel` + process-group reap).
//! - Routes `session/request_permission` callbacks through [`PermissionGate`].
//! - Reads `executedModel` from RPC result metadata or Antigravity protobuf trajectory stores.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use canicode_protocol::primitives::ProviderDriverKind;
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use tokio::sync::Mutex as AsyncMutex;
use walkdir::WalkDir;

use crate::providers::claude::which_in_path;
use crate::providers::stdio_stream::{
    AllowAllPermissionGate, DEFAULT_REAP_GRACE, DriverStreamEvent, ExecutedModelRecorder,
    JsonRpcEnvelope, PaidProbeGuard, PermissionGate, RedactedTraceBuffer, StdioJsonSession,
    ToolPermissionDecision, ToolPermissionRequest, TurnExecutionOutcome, UsageRecord, UsageSpeed,
    UsageTokenTotals, aggregate_usage_records, is_auth_error_text,
};
use crate::traits::{
    ProviderCapabilitiesSnapshot, ProviderRuntime, ProviderRuntimeHealth, ProviderTurnHandle,
    ProviderTurnRequest, RunId, TraitError, WorkspaceHandle,
};

pub const ANTIGRAVITY_DRIVER_KIND: &str = "antigravity";
pub const OPEN_MODEL_ACCESS_RELEASE: &str = "0.2.0";

#[derive(Clone, Debug)]
pub struct AntigravityDriverConfig {
    pub binary: String,
    pub extra_args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub profile_dir: Option<std::path::PathBuf>,
    pub advertised_models: Vec<String>,
    pub cli_version: Option<String>,
    pub authenticated: bool,
    pub reap_grace: Duration,
}

impl Default for AntigravityDriverConfig {
    fn default() -> Self {
        Self {
            binary: "antigravity".to_string(),
            extra_args: vec!["--acp".to_string()],
            env: BTreeMap::new(),
            profile_dir: None,
            advertised_models: vec![
                "gemini-4-neon".to_string(),
                "gemini-4-argon".to_string(),
                "gemini-4-carbon".to_string(),
            ],
            cli_version: None,
            authenticated: true,
            reap_grace: DEFAULT_REAP_GRACE,
        }
    }
}

struct ActiveAntigravityTurn {
    session: Arc<StdioJsonSession>,
    session_id: String,
    cancelled: bool,
}

pub struct AntigravityDriver {
    config: AntigravityDriverConfig,
    permission_gate: Arc<dyn PermissionGate>,
    executed_models: ExecutedModelRecorder,
    paid_probes: PaidProbeGuard,
    trace: Arc<RedactedTraceBuffer>,
    active_turns: Arc<AsyncMutex<HashMap<RunId, ActiveAntigravityTurn>>>,
    outcomes: Arc<AsyncMutex<HashMap<RunId, TurnExecutionOutcome>>>,
}

impl AntigravityDriver {
    pub fn new(config: AntigravityDriverConfig) -> Self {
        Self::with_permission_gate(config, Arc::new(AllowAllPermissionGate))
    }

    pub fn with_permission_gate(
        config: AntigravityDriverConfig,
        permission_gate: Arc<dyn PermissionGate>,
    ) -> Self {
        Self {
            config,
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

    pub async fn run_turn_to_completion(
        &self,
        request: ProviderTurnRequest,
    ) -> Result<TurnExecutionOutcome, TraitError> {
        if !self.config.authenticated {
            return Err(TraitError::Unauthorized(
                "Antigravity sign-in required before running goals".to_string(),
            ));
        }

        let cwd = request.workspace.effective_root();
        let cwd_opt = if cwd.exists() { Some(cwd) } else { None };
        let session = Arc::new(
            StdioJsonSession::spawn(
                &self.config.binary,
                &self.config.extra_args,
                cwd_opt,
                &self.config.env,
                Arc::clone(&self.trace),
            )
            .map_err(|e| TraitError::Unavailable(format!("failed to spawn antigravity: {e}")))?,
        );

        let resume_session_id = request
            .resume_cursor
            .as_ref()
            .and_then(|c| c.get("sessionId").or_else(|| c.get("trajectoryId")))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(ToOwned::to_owned);

        let mut session_id = resume_session_id
            .clone()
            .unwrap_or_else(|| format!("agy-session-{}", request.run_id));

        self.active_turns.lock().await.insert(
            request.run_id.clone(),
            ActiveAntigravityTurn {
                session: Arc::clone(&session),
                session_id: session_id.clone(),
                cancelled: false,
            },
        );

        // 1. initialize
        let init = JsonRpcEnvelope::request(
            1,
            "initialize",
            json!({ "protocolVersion": 1, "clientInfo": { "name": "canicode-server" } }),
        );
        self.send_rpc(&session, &init, &request.run_id).await?;
        self.await_response(&session, &json!(1), &request.run_id)
            .await?;

        // 2. session/load (resume) or session/new
        let open_rpc = if let Some(existing) = &resume_session_id {
            JsonRpcEnvelope::request(
                2,
                "session/load",
                json!({
                    "sessionId": existing,
                    "cwd": cwd.to_string_lossy(),
                    "model": request.model,
                }),
            )
        } else {
            JsonRpcEnvelope::request(
                2,
                "session/new",
                json!({
                    "cwd": cwd.to_string_lossy(),
                    "model": request.model,
                    "options": request.options,
                }),
            )
        };
        self.send_rpc(&session, &open_rpc, &request.run_id).await?;
        let open_res = self
            .await_response(&session, &json!(2), &request.run_id)
            .await?;
        if let Some(sid) = open_res
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            session_id = sid.to_string();
        }
        if let Some(entry) = self.active_turns.lock().await.get_mut(&request.run_id) {
            entry.session_id = session_id.clone();
        }

        // 3. session/prompt (goal dispatch)
        let prompt_rpc = JsonRpcEnvelope::request(
            3,
            "session/prompt",
            json!({
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": request.prompt }],
                "model": request.model,
            }),
        );
        self.send_rpc(&session, &prompt_rpc, &request.run_id).await?;

        let mut events = vec![DriverStreamEvent::SessionStarted {
            provider_session_id: session_id.clone(),
            model: Some(request.model.clone()),
        }];
        let mut full_text = String::new();
        let mut executed_model: Option<String> = None;
        let mut observed_usage: Option<UsageRecord> = None;
        let mut auth_failure: Option<String> = None;
        let mut cancelled = false;

        loop {
            let Some(raw) = (match session.next_json().await {
                Ok(v) => v,
                Err(err) => {
                    let was_cancelled = self
                        .active_turns
                        .lock()
                        .await
                        .get(&request.run_id)
                        .is_some_and(|t| t.cancelled);
                    if was_cancelled {
                        cancelled = true;
                        break;
                    }
                    let _ = session.terminate_and_reap(self.config.reap_grace).await;
                    self.active_turns.lock().await.remove(&request.run_id);
                    return Err(TraitError::Internal(format!(
                        "antigravity stream read error: {err}"
                    )));
                }
            }) else {
                break;
            };

            let Ok(env) = serde_json::from_value::<JsonRpcEnvelope>(raw) else {
                continue;
            };

            if env.is_server_request() {
                let req_id = env.id.clone().unwrap_or(Value::Null);
                let method = env.method.as_deref().unwrap_or("");
                let params = env.params.clone().unwrap_or(json!({}));
                if method == "session/request_permission" {
                    let tool_name = params
                        .pointer("/toolCall/title")
                        .or_else(|| params.get("tool"))
                        .and_then(Value::as_str)
                        .unwrap_or("antigravity_tool")
                        .to_string();
                    let decision = self
                        .permission_gate
                        .can_use_tool(ToolPermissionRequest {
                            run_id: request.run_id.clone(),
                            tool_name: tool_name.clone(),
                            input: params.clone(),
                            call_id: params
                                .pointer("/toolCall/toolCallId")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned),
                            reason: params
                                .get("reason")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned),
                        })
                        .await;
                    let (reply_result, allowed, msg) = match decision {
                        ToolPermissionDecision::Allow { .. } => (
                            json!({ "outcome": { "outcome": "selected", "optionId": "allow_once" } }),
                            true,
                            None,
                        ),
                        ToolPermissionDecision::Deny { message, .. } => (
                            json!({ "outcome": { "outcome": "cancelled", "message": message } }),
                            false,
                            Some(message),
                        ),
                    };
                    events.push(DriverStreamEvent::PermissionResolved {
                        tool_name,
                        allowed,
                        message: msg,
                    });
                    let reply = JsonRpcEnvelope::result_response(req_id, reply_result);
                    let _ = session
                        .send_json(&serde_json::to_value(reply).unwrap_or(Value::Null))
                        .await;
                } else {
                    let reply = JsonRpcEnvelope::error_response(req_id, -32601, "Method not found");
                    let _ = session
                        .send_json(&serde_json::to_value(reply).unwrap_or(Value::Null))
                        .await;
                }
                continue;
            }

            if env.is_notification() && env.method.as_deref() == Some("session/update") {
                let params = env.params.unwrap_or(Value::Null);
                let update = params.get("update").unwrap_or(&params);
                let update_kind = update
                    .get("sessionUpdate")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                match update_kind {
                    "agent_message_chunk" => {
                        if let Some(text) = update
                            .pointer("/content/text")
                            .or_else(|| update.get("text"))
                            .and_then(Value::as_str)
                        {
                            full_text.push_str(text);
                            events.push(DriverStreamEvent::TextDelta {
                                text: text.to_string(),
                            });
                        }
                    }
                    "tool_call" => {
                        let tool_name = update
                            .get("title")
                            .or_else(|| update.get("tool"))
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_string();
                        let input = update.get("rawInput").cloned().unwrap_or(Value::Null);
                        events.push(DriverStreamEvent::ToolCall { tool_name, input });
                    }
                    _ => {}
                }
                continue;
            }

            if env.is_response() && env.id.as_ref() == Some(&json!(3)) {
                if let Some(err) = env.error {
                    if is_antigravity_sign_in_required(&err.message) || err.code == 401 {
                        auth_failure = Some(err.message);
                        events.push(DriverStreamEvent::AuthError {
                            message: auth_failure.clone().unwrap_or_default(),
                        });
                        break;
                    }
                    let _ = session.terminate_and_reap(self.config.reap_grace).await;
                    self.active_turns.lock().await.remove(&request.run_id);
                    return Err(TraitError::Internal(format!(
                        "antigravity prompt error {}: {}",
                        err.code, err.message
                    )));
                }
                if let Some(res) = env.result {
                    if let Some(model) = res
                        .get("executedModel")
                        .or_else(|| res.pointer("/_meta/executedModel"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        executed_model = Some(model.to_string());
                        self.executed_models.record(
                            request.run_id.clone(),
                            ANTIGRAVITY_DRIVER_KIND,
                            session_id.clone(),
                            None,
                            request.model.clone(),
                            model,
                            "prompt_result",
                        );
                        events.push(DriverStreamEvent::ModelExecuted {
                            executed_model: model.to_string(),
                            source: "prompt_result".to_string(),
                        });
                    }
                    let stop_reason = res
                        .get("stopReason")
                        .and_then(Value::as_str)
                        .unwrap_or("end_turn");
                    if stop_reason == "cancelled" {
                        cancelled = true;
                        events.push(DriverStreamEvent::TurnCancelled {
                            reason: "cancelled".to_string(),
                        });
                    } else {
                        events.push(DriverStreamEvent::TurnCompleted {
                            text: if full_text.is_empty() {
                                None
                            } else {
                                Some(full_text.clone())
                            },
                        });
                    }
                }
                break;
            }
        }

        // Fallback: inspect local trajectory protobuf store for executedModel & usage if configured.
        if let Some(profile_dir) = &self.config.profile_dir {
            let records = read_antigravity_usage_dir(profile_dir);
            if let Some(matching) = records
                .iter()
                .rev()
                .find(|r| r.session_id == session_id || !r.model.is_empty())
            {
                if executed_model.is_none() {
                    executed_model = Some(matching.model.clone());
                    self.executed_models.record(
                        request.run_id.clone(),
                        ANTIGRAVITY_DRIVER_KIND,
                        session_id.clone(),
                        None,
                        request.model.clone(),
                        matching.model.clone(),
                        "trajectory_protobuf",
                    );
                    events.push(DriverStreamEvent::ModelExecuted {
                        executed_model: matching.model.clone(),
                        source: "trajectory_protobuf".to_string(),
                    });
                }
                if observed_usage.is_none() {
                    observed_usage = Some(matching.clone());
                    events.push(DriverStreamEvent::UsageObserved {
                        usage: matching.clone(),
                    });
                }
            }
        }

        let was_cancelled = self
            .active_turns
            .lock()
            .await
            .remove(&request.run_id)
            .is_some_and(|t| t.cancelled);
        cancelled |= was_cancelled;
        let _ = session.terminate_and_reap(self.config.reap_grace).await;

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

    async fn send_rpc(
        &self,
        session: &StdioJsonSession,
        envelope: &JsonRpcEnvelope,
        run_id: &RunId,
    ) -> Result<(), TraitError> {
        let val = serde_json::to_value(envelope)
            .map_err(|e| TraitError::Internal(format!("serialize antigravity rpc: {e}")))?;
        if let Err(err) = session.send_json(&val).await {
            let _ = session.terminate_and_reap(self.config.reap_grace).await;
            self.active_turns.lock().await.remove(run_id);
            return Err(TraitError::Internal(format!(
                "failed sending antigravity rpc: {err}"
            )));
        }
        Ok(())
    }

    async fn await_response(
        &self,
        session: &StdioJsonSession,
        expected_id: &Value,
        run_id: &RunId,
    ) -> Result<Value, TraitError> {
        loop {
            let Some(raw) = session.next_json().await.map_err(|e| {
                TraitError::Internal(format!("antigravity handshake read error: {e}"))
            })?
            else {
                self.active_turns.lock().await.remove(run_id);
                return Err(TraitError::Unavailable(
                    "antigravity process exited before handshake".to_string(),
                ));
            };
            let Ok(env) = serde_json::from_value::<JsonRpcEnvelope>(raw) else {
                continue;
            };
            if env.is_response() && env.id.as_ref() == Some(expected_id) {
                if let Some(err) = env.error {
                    let _ = session.terminate_and_reap(self.config.reap_grace).await;
                    self.active_turns.lock().await.remove(run_id);
                    if is_antigravity_sign_in_required(&err.message) || err.code == 401 {
                        return Err(TraitError::Unauthorized(err.message));
                    }
                    return Err(TraitError::Internal(format!(
                        "antigravity rpc error {}: {}",
                        err.code, err.message
                    )));
                }
                return Ok(env.result.unwrap_or(Value::Null));
            }
        }
    }
}

pub fn is_antigravity_sign_in_required(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    is_auth_error_text(message)
        || lower.contains("not signed in")
        || lower.contains("google login")
        || lower.contains("antigravity auth")
}

#[async_trait]
impl ProviderRuntime for AntigravityDriver {
    fn driver_kind(&self) -> ProviderDriverKind {
        ProviderDriverKind::new(ANTIGRAVITY_DRIVER_KIND).expect("valid antigravity driver slug")
    }

    async fn start_turn(
        &self,
        request: ProviderTurnRequest,
    ) -> Result<ProviderTurnHandle, TraitError> {
        let outcome = self.run_turn_to_completion(request).await?;
        Ok(outcome.handle)
    }

    async fn interrupt_turn(&self, run_id: &RunId) -> Result<(), TraitError> {
        let (session, session_id) = {
            let mut active = self.active_turns.lock().await;
            let Some(entry) = active.get_mut(run_id) else {
                return Err(TraitError::NotFound(format!(
                    "no active antigravity turn for run {run_id}"
                )));
            };
            entry.cancelled = true;
            (Arc::clone(&entry.session), entry.session_id.clone())
        };
        let cancel_msg =
            JsonRpcEnvelope::notification("session/cancel", json!({ "sessionId": session_id }));
        if let Ok(v) = serde_json::to_value(cancel_msg) {
            let _ = session.send_json(&v).await;
        }
        let _ = session.terminate_and_reap(self.config.reap_grace).await;
        Ok(())
    }

    async fn capabilities(
        &self,
        _workspace: &WorkspaceHandle,
    ) -> Result<ProviderCapabilitiesSnapshot, TraitError> {
        // Strictly local binary/profile metadata — zero paid probes or browser openings.
        let mut metadata = BTreeMap::new();
        metadata.insert("protocol".to_string(), json!("antigravity_binary_acp"));
        metadata.insert("minRelease".to_string(), json!(OPEN_MODEL_ACCESS_RELEASE));
        metadata.insert("authenticated".to_string(), json!(self.config.authenticated));
        metadata.insert("paidProbesIssued".to_string(), json!(self.paid_probes.count()));
        metadata.insert("thoughtLevels".to_string(), json!(["low", "medium", "high", "xhigh"]));
        Ok(ProviderCapabilitiesSnapshot {
            driver: self.driver_kind(),
            models: self.config.advertised_models.clone(),
            supports_read_only_scope: false,
            supports_supplied_only: false,
            metadata,
        })
    }

    async fn health(&self) -> Result<ProviderRuntimeHealth, TraitError> {
        let installed = !self.config.binary.trim().is_empty()
            && (Path::new(&self.config.binary).exists()
                || which_in_path(&self.config.binary).is_some());
        let available = installed && self.config.authenticated;
        let diagnostic = if !installed {
            Some(format!(
                "Antigravity binary '{}' not found",
                self.config.binary
            ))
        } else if !self.config.authenticated {
            Some("Antigravity sign-in required".to_string())
        } else {
            None
        };
        Ok(ProviderRuntimeHealth {
            available,
            version: self.config.cli_version.clone(),
            diagnostic,
        })
    }
}

// ---------------------------------------------------------------------------
// Antigravity protobuf wire decoder & SQLite conversation usage reader
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
enum ProtoFieldValue<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
}

type ProtoFields<'a> = HashMap<u32, Vec<ProtoFieldValue<'a>>>;

fn decode_varint(bytes: &[u8], offset: &mut usize) -> Result<u64, &'static str> {
    let mut value = 0u64;
    let mut shift = 0u32;
    loop {
        let &byte = bytes.get(*offset).ok_or("truncated varint")?;
        *offset += 1;
        if shift >= 64 || (shift == 63 && byte > 1) {
            return Err("varint overflow");
        }
        value |= u64::from(byte & 0x7f) << shift;
        if byte < 0x80 {
            return Ok(value);
        }
        shift += 7;
    }
}

fn parse_proto_fields<'a>(bytes: &'a [u8]) -> Result<ProtoFields<'a>, &'static str> {
    let mut offset = 0usize;
    let mut out: ProtoFields<'a> = HashMap::new();
    while offset < bytes.len() {
        let tag = decode_varint(bytes, &mut offset)?;
        let field_number = u32::try_from(tag >> 3).map_err(|_| "invalid field number")?;
        let wire_type = tag & 0x7;
        if field_number == 0 {
            return Err("zero protobuf field number");
        }
        match wire_type {
            0 => {
                let v = decode_varint(bytes, &mut offset)?;
                out.entry(field_number)
                    .or_default()
                    .push(ProtoFieldValue::Varint(v));
            }
            1 => {
                if offset + 8 > bytes.len() {
                    return Err("truncated fixed64");
                }
                offset += 8;
            }
            2 => {
                let len = usize::try_from(decode_varint(bytes, &mut offset)?)
                    .map_err(|_| "invalid length")?;
                if offset + len > bytes.len() {
                    return Err("truncated length-delimited field");
                }
                let slice = &bytes[offset..offset + len];
                offset += len;
                out.entry(field_number)
                    .or_default()
                    .push(ProtoFieldValue::Bytes(slice));
            }
            5 => {
                if offset + 4 > bytes.len() {
                    return Err("truncated fixed32");
                }
                offset += 4;
            }
            _ => return Err("unsupported protobuf wire type"),
        }
    }
    Ok(out)
}

fn varint_at(fields: &ProtoFields<'_>, key: u32) -> u64 {
    match fields.get(&key).and_then(|v| v.first()) {
        Some(ProtoFieldValue::Varint(n)) => *n,
        _ => 0,
    }
}

fn bytes_at<'a>(fields: &ProtoFields<'a>, key: u32) -> Option<&'a [u8]> {
    match fields.get(&key).and_then(|v| v.first()) {
        Some(ProtoFieldValue::Bytes(b)) => Some(*b),
        _ => None,
    }
}

fn text_at(fields: &ProtoFields<'_>, key: u32) -> String {
    bytes_at(fields, key)
        .and_then(|b| std::str::from_utf8(b).ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

fn proto_timestamp_ms(bytes: &[u8]) -> Option<i64> {
    let f = parse_proto_fields(bytes).ok()?;
    let seconds = varint_at(&f, 1) as i64;
    if seconds <= 0 {
        return None;
    }
    let nanos = varint_at(&f, 2) as i64;
    Some(seconds.saturating_mul(1000).saturating_add(nanos / 1_000_000))
}

/// Offline fallback model ID table matching `antigravityUsageReader.ts:MODEL_IDS`.
pub fn antigravity_model_id_name(id: u64) -> Option<&'static str> {
    Some(match id {
        246 => "gemini-2.5-pro",
        312 => "gemini-2.5-flash",
        313 | 329 => "gemini-2.5-flash-thinking",
        330 => "gemini-2.5-flash-lite",
        281 | 282 => "claude-sonnet-4",
        290 | 291 => "claude-opus-4",
        333 | 334 => "claude-sonnet-4-5",
        340 | 341 => "claude-haiku-4-5",
        342 => "gpt-oss-120b-medium",
        1026 => "claude-opus-4-6",
        1035 => "claude-sonnet-4-6",
        1016 | 1036 | 1037 => "gemini-3.1-pro",
        1018 | 1047 | 1084 => "gemini-3-flash-preview",
        1020 => "gemini-3.5-flash-medium",
        1021 => "gemini-3.1-flash-image",
        1050 => "gemini-3.1-flash-lite",
        1071 => "gemini-3.6-flash-high",
        1072 => "gemini-3.6-flash-medium",
        1073 => "gemini-3.6-flash-low",
        1132 | 1133 => "gemini-3.5-flash-high",
        1187 => "gemini-3.5-flash-extra-low",
        1196 | 1266 => "gemini-3.6-flash",
        1298 => "gemini-3.7-flash-high",
        1299 => "gemini-3.7-flash-medium",
        1300 => "gemini-3.7-flash-low",
        1301 => "gemini-3.7-flash-tiered",
        1318 => "gemini-3.8-flash-high",
        1319 => "gemini-3.8-flash-medium",
        1320 => "gemini-3.8-flash-low",
        1322 => "gemini-3.8-flash-tiered",
        1402 => "claude-opus-5-5",
        1417..=1419 => "gemini-4-argon",
        1427 | 1437 => "gemini-4-carbon",
        1525..=1527 => "gemini-4-hydrogen",
        1532 | 1533 => "gemini-4-neon",
        1537 => "gemini-pro-orchestrator-neon",
        1667 => "gemini-pro-orchestrator",
        1669 => "gemini-4-hydrogen-orchestrator",
        1681 => "gemini-pro-orchestrator-argon",
        _ => return None,
    })
}

/// Normalizes Antigravity effort/routing variants to their base pricing model.
pub fn antigravity_rate_model(model: &str) -> String {
    match model {
        "gemini-3.7-flash-safety-le" => return "gemini-3.7-flash".to_string(),
        "gemini-pro-orchestrator-neon" => return "gemini-4-neon".to_string(),
        "gemini-pro-orchestrator-argon" | "gemini-pro-orchestrator-g1-pro" => {
            return "gemini-4-argon".to_string();
        }
        "gemini-pro-orchestrator" => return "gemini-4-carbon".to_string(),
        _ => {}
    }
    let suffixes = [
        "-extra-low",
        "-low",
        "-medium",
        "-high",
        "-tiered",
        "-control",
        "-thinking",
        "-agent",
        "-orchestrator",
        "-trial",
        "-n",
        "-r",
    ];
    let mut base = model;
    for s in suffixes {
        if let Some(stripped) = base.strip_suffix(s) {
            base = stripped;
            break;
        }
    }
    if base == "gemini-3-flash" {
        "gemini-3.5-flash".to_string()
    } else {
        base.to_string()
    }
}

/// Decodes one Antigravity `steps.metadata` or `gen_metadata.data` protobuf blob into usage records.
pub fn parse_antigravity_metadata_blob(
    blob: &[u8],
    is_step: bool,
    session_id: &str,
    idx: i64,
    fallback_timestamp_ms: i64,
) -> Result<Vec<UsageRecord>, &'static str> {
    let root = parse_proto_fields(blob)?;
    let data = if is_step {
        root
    } else {
        let gen_bytes = bytes_at(&root, 1).ok_or("missing gen_metadata field 1")?;
        parse_proto_fields(gen_bytes)?
    };
    let model_fields = if is_step {
        match bytes_at(&data, 24) {
            Some(b) => parse_proto_fields(b)?,
            None => HashMap::new(),
        }
    } else {
        data.clone()
    };

    let explicit_name = {
        let a = text_at(&model_fields, if is_step { 12 } else { 19 });
        let b = text_at(&model_fields, if is_step { 8 } else { 21 });
        if !a.is_empty() {
            a.to_ascii_lowercase().replace(' ', "-")
        } else {
            b.to_ascii_lowercase().replace(' ', "-")
        }
    };
    let meta_model_id = varint_at(&model_fields, if is_step { 1 } else { 3 });

    let timestamp_ms = if is_step {
        bytes_at(&data, 8)
            .and_then(proto_timestamp_ms)
            .or_else(|| bytes_at(&data, 1).and_then(proto_timestamp_ms))
    } else {
        bytes_at(&data, 9)
            .and_then(|w| parse_proto_fields(w).ok())
            .and_then(|wf| bytes_at(&wf, 4).and_then(proto_timestamp_ms))
    }
    .unwrap_or(fallback_timestamp_ms);

    let mut usage_blobs: Vec<&[u8]> = Vec::new();
    if let Some(primary) = bytes_at(&data, if is_step { 9 } else { 4 }) {
        usage_blobs.push(primary);
    }
    if let Some(retries) = data.get(if is_step { &28 } else { &17 }) {
        for item in retries {
            if let ProtoFieldValue::Bytes(rb) = item
                && let Ok(rf) = parse_proto_fields(rb)
                && let Some(ru) = bytes_at(&rf, 2)
            {
                usage_blobs.push(ru);
            }
        }
    }

    let mut out = Vec::new();
    for (usage_idx, ubytes) in usage_blobs.into_iter().enumerate() {
        let uf = parse_proto_fields(ubytes)?;
        let model_id = {
            let u_mid = varint_at(&uf, 1);
            if u_mid > 0 { u_mid } else { meta_model_id }
        };
        let model = if !explicit_name.is_empty() {
            explicit_name.clone()
        } else if let Some(known) = antigravity_model_id_name(model_id) {
            known.to_string()
        } else {
            format!("model-{model_id}")
        };

        let out_raw = varint_at(&uf, 3);
        let reasoning_raw = varint_at(&uf, 9);
        let visible_out = varint_at(&uf, 10);
        let output_tokens = out_raw.max(reasoning_raw.saturating_add(visible_out));
        let totals = UsageTokenTotals {
            uncached_input_tokens: varint_at(&uf, 2),
            cached_input_tokens: varint_at(&uf, 5),
            cache_creation_tokens: varint_at(&uf, 4),
            output_tokens,
            reasoning_tokens: output_tokens.min(reasoning_raw),
        };
        if totals.total_tokens() == 0 {
            continue;
        }
        let rate = antigravity_rate_model(&model);
        let rate_model = (rate != model).then_some(rate);
        out.push(UsageRecord {
            provider: "antigravity".to_string(),
            timestamp_ms,
            model,
            rate_model,
            session_id: session_id.to_string(),
            totals,
            cache_creation_1h_tokens: None,
            reported_cost_usd: None,
            speed: UsageSpeed::Standard,
            dedupe_key: Some(format!("antigravity:{session_id}:{idx}:{usage_idx}")),
        });
    }
    Ok(out)
}

/// Scans Antigravity SQLite conversation stores under `root_dir` (`gen_metadata` / `steps`).
pub fn read_antigravity_usage_dir(root_dir: &Path) -> Vec<UsageRecord> {
    if !root_dir.exists() {
        return Vec::new();
    }
    let mut records = Vec::new();
    for entry in WalkDir::new(root_dir).into_iter().filter_map(Result::ok) {
        if !entry.file_type().is_file() {
            continue;
        }
        let ext = entry.path().extension().and_then(|e| e.to_str());
        if !matches!(ext, Some("db" | "sqlite" | "sqlite3" | "pbdb")) {
            continue;
        }
        let session_id = entry
            .path()
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("unknown");
        let Ok(conn) = Connection::open_with_flags(
            entry.path(),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) else {
            continue;
        };

        let mut tables = Vec::new();
        if let Ok(mut stmt) = conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            && let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0))
        {
            tables.extend(rows.flatten());
        }
        if !tables.iter().any(|t| t == "gen_metadata" || t == "steps") {
            continue;
        }

        let fallback_ts = chrono::Utc::now().timestamp_millis();
        if tables.iter().any(|t| t == "steps")
            && let Ok(mut stmt) = conn.prepare("SELECT idx, metadata FROM steps ORDER BY idx")
            && let Ok(rows) = stmt.query_map([], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, Option<Vec<u8>>>(1)?))
            })
        {
            for (idx, maybe_blob) in rows.flatten() {
                if let Some(blob) = maybe_blob
                    && let Ok(parsed) =
                        parse_antigravity_metadata_blob(&blob, true, session_id, idx, fallback_ts)
                {
                    records.extend(parsed);
                }
            }
        }
        if tables.iter().any(|t| t == "gen_metadata")
            && let Ok(mut stmt) = conn.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx")
            && let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Vec<u8>>(1)?)))
        {
            for (idx, blob) in rows.flatten() {
                if let Ok(parsed) =
                    parse_antigravity_metadata_blob(&blob, false, session_id, idx, fallback_ts)
                {
                    records.extend(parsed);
                }
            }
        }
    }
    aggregate_usage_records(records)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::stdio_stream::FnPermissionGate;
    use crate::traits::ProjectId;
    use std::fs;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::TempDir;

    fn write_mock_script(dir: &TempDir, name: &str, body: &str) -> String {
        let path = dir.path().join(name);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).expect("write script");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&path).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&path, perms).unwrap();
        }
        path.to_string_lossy().into_owned()
    }

    fn push_varint(buf: &mut Vec<u8>, mut val: u64) {
        loop {
            let mut byte = (val & 0x7f) as u8;
            val >>= 7;
            if val != 0 {
                byte |= 0x80;
            }
            buf.push(byte);
            if val == 0 {
                break;
            }
        }
    }

    fn push_proto_varint(buf: &mut Vec<u8>, field: u32, val: u64) {
        push_varint(buf, u64::from(field) << 3);
        push_varint(buf, val);
    }

    fn push_proto_bytes(buf: &mut Vec<u8>, field: u32, data: &[u8]) {
        push_varint(buf, (u64::from(field) << 3) | 2);
        push_varint(buf, data.len() as u64);
        buf.extend_from_slice(data);
    }

    fn build_step_blob(model_id: u64, uncached_in: u64, cached_in: u64, out: u64, reasoning: u64) -> Vec<u8> {
        let mut usage = Vec::new();
        push_proto_varint(&mut usage, 1, model_id);
        push_proto_varint(&mut usage, 2, uncached_in);
        push_proto_varint(&mut usage, 3, out);
        push_proto_varint(&mut usage, 5, cached_in);
        push_proto_varint(&mut usage, 9, reasoning);

        let mut ts = Vec::new();
        push_proto_varint(&mut ts, 1, 1766836800);
        push_proto_varint(&mut ts, 2, 0);

        let mut step = Vec::new();
        push_proto_bytes(&mut step, 8, &ts);
        push_proto_bytes(&mut step, 9, &usage);
        step
    }

    fn agy_req(dir: &TempDir, run_id: &str, resume: Option<Value>) -> ProviderTurnRequest {
        ProviderTurnRequest {
            run_id: RunId::new(run_id),
            workspace: WorkspaceHandle::new(ProjectId::new("proj-agy"), dir.path()),
            provider_instance_id: "antigravity".to_string(),
            model: "gemini-4-neon".to_string(),
            prompt: "execute goal".to_string(),
            options: BTreeMap::new(),
            resume_cursor: resume,
        }
    }

    #[tokio::test]
    async fn antigravity_driver_handles_goals_permissions_streaming_executed_model_and_zero_paid_probes()
    {
        let dir = TempDir::new().unwrap();
        let script = write_mock_script(
            &dir,
            "mock-agy.sh",
            r#"
read -r _init
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
read -r _open
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"agy-sess-1"}}'
read -r _prompt
printf '%s\n' '{"jsonrpc":"2.0","id":"perm-1","method":"session/request_permission","params":{"toolCall":{"toolCallId":"tc-1","title":"WriteFile"}}}'
read -r perm_reply
case "$perm_reply" in
  *'"optionId":"allow_once"'*)
    printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"text":"Goal complete."}}}}'
    ;;
  *)
    printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"text":"Goal denied."}}}}'
    ;;
esac
printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn","executedModel":"gemini-pro-orchestrator-neon"}}'
"#,
        );

        let hits = Arc::new(AtomicUsize::new(0));
        let hits_ref = Arc::clone(&hits);
        let driver = AntigravityDriver::with_permission_gate(
            AntigravityDriverConfig {
                binary: "/bin/sh".to_string(),
                extra_args: vec![script],
                cli_version: Some("0.3.1".to_string()),
                authenticated: true,
                ..Default::default()
            },
            Arc::new(FnPermissionGate::new(move |_| {
                hits_ref.fetch_add(1, Ordering::SeqCst);
                ToolPermissionDecision::Allow {
                    updated_input: None,
                }
            })),
        );

        let ws = WorkspaceHandle::new(ProjectId::new("proj-agy"), dir.path());
        assert!(driver.health().await.unwrap().available);
        assert_eq!(
            driver.capabilities(&ws).await.unwrap().driver.as_str(),
            ANTIGRAVITY_DRIVER_KIND
        );
        assert_eq!(driver.paid_probe_count(), 0);

        let outcome = driver
            .run_turn_to_completion(agy_req(&dir, "run-agy-1", None))
            .await
            .unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        assert_eq!(outcome.handle.provider_session_id, "agy-sess-1");
        assert_eq!(outcome.text, "Goal complete.");
        assert_eq!(
            outcome.executed_model.as_deref(),
            Some("gemini-pro-orchestrator-neon")
        );
        assert_eq!(driver.paid_probe_count(), 0);
    }

    #[tokio::test]
    async fn antigravity_driver_supports_resume_cancel_and_auth_error() {
        let dir = TempDir::new().unwrap();

        // 1. Resume uses session/load
        let resume_script = write_mock_script(
            &dir,
            "mock-agy-resume.sh",
            r#"
read -r _init
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{}}'
read -r open_req
case "$open_req" in
  *'"method":"session/load"'*)
    printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"agy-resumed-5"}}'
    ;;
  *)
    printf '%s\n' '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"expected session/load"}}'
    exit 1
    ;;
esac
read -r _prompt
printf '%s\n' '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"text":"resumed-agy"}}}}'
printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn","executedModel":"gemini-4-neon"}}'
"#,
        );
        let d_resume = AntigravityDriver::new(AntigravityDriverConfig {
            binary: "/bin/sh".to_string(),
            extra_args: vec![resume_script],
            authenticated: true,
            ..Default::default()
        });
        let res = d_resume
            .run_turn_to_completion(agy_req(
                &dir,
                "run-agy-r",
                Some(json!({ "sessionId": "agy-resumed-5" })),
            ))
            .await
            .unwrap();
        assert_eq!(res.handle.provider_session_id, "agy-resumed-5");
        assert_eq!(res.text, "resumed-agy");

        // 2. Auth error (unauthenticated config + RPC sign-in error)
        let unauth_driver = AntigravityDriver::new(AntigravityDriverConfig {
            binary: "sh".to_string(),
            authenticated: false,
            ..Default::default()
        });
        assert!(!unauth_driver.health().await.unwrap().available);
        assert!(matches!(
            unauth_driver
                .run_turn_to_completion(agy_req(&dir, "run-agy-unauth", None))
                .await,
            Err(TraitError::Unauthorized(_))
        ));

        let auth_rpc_script = write_mock_script(
            &dir,
            "mock-agy-auth.sh",
            r#"
read -r _init
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{}}'
read -r _open
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"agy-auth"}}'
read -r _prompt
printf '%s\n' '{"jsonrpc":"2.0","id":3,"error":{"code":401,"message":"Antigravity sign-in required"}}'
"#,
        );
        let d_auth_rpc = AntigravityDriver::new(AntigravityDriverConfig {
            binary: "/bin/sh".to_string(),
            extra_args: vec![auth_rpc_script],
            authenticated: true,
            ..Default::default()
        });
        assert!(matches!(
            d_auth_rpc
                .run_turn_to_completion(agy_req(&dir, "run-agy-auth2", None))
                .await,
            Err(TraitError::Unauthorized(_))
        ));

        // 3. Cancel
        let hang_script = write_mock_script(
            &dir,
            "mock-agy-hang.sh",
            r#"
read -r _init
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{}}'
read -r _open
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"agy-hang"}}'
read -r _prompt
sleep 30
"#,
        );
        let d_cancel = Arc::new(AntigravityDriver::new(AntigravityDriverConfig {
            binary: "/bin/sh".to_string(),
            extra_args: vec![hang_script],
            authenticated: true,
            reap_grace: Duration::from_millis(120),
            ..Default::default()
        }));
        let d_clone = Arc::clone(&d_cancel);
        let req = agy_req(&dir, "run-agy-cancel", None);
        let task = tokio::spawn(async move { d_clone.run_turn_to_completion(req).await });
        for _ in 0..50 {
            if d_cancel
                .active_turns
                .lock()
                .await
                .contains_key(&RunId::new("run-agy-cancel"))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        d_cancel
            .interrupt_turn(&RunId::new("run-agy-cancel"))
            .await
            .unwrap();
        let outcome = task.await.unwrap().unwrap();
        assert!(outcome.cancelled);
    }

    #[test]
    fn antigravity_usage_reader_decodes_protobuf_steps_and_normalizes_rate_models() {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("agy-conv-1.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute("CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB)", [])
            .unwrap();
        // Model ID 1537 -> "gemini-pro-orchestrator-neon" -> rate model "gemini-4-neon"
        let blob = build_step_blob(1537, 400, 100, 80, 20);
        conn.execute("INSERT INTO steps (idx, metadata) VALUES (1, ?1)", [blob])
            .unwrap();
        drop(conn);

        let records = read_antigravity_usage_dir(dir.path());
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].provider, "antigravity");
        assert_eq!(records[0].model, "gemini-pro-orchestrator-neon");
        assert_eq!(records[0].rate_model.as_deref(), Some("gemini-4-neon"));
        assert_eq!(records[0].totals.uncached_input_tokens, 400);
        assert_eq!(records[0].totals.cached_input_tokens, 100);
        assert_eq!(records[0].totals.output_tokens, 80);
        assert_eq!(records[0].totals.reasoning_tokens, 20);
    }
}
