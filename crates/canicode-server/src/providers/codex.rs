#![forbid(unsafe_code)]

//! Codex (`codex`) stdio JSON-RPC app-server driver and stateful JSONL usage reader.
//!
//! Protocol:
//! - Spawns `codex app-server` in an isolated process group.
//! - Speaks JSON-RPC 2.0: `initialize` -> `thread/start` or `thread/resume` -> `turn/start`.
//! - Routes server approval requests (`item/commandExecution/requestApproval`,
//!   `item/fileChange/requestApproval`) through [`PermissionGate`].
//! - Supports `turn/interrupt` + process-group reaping on cancellation.
//! - Captures `executedModel` from `turn/started` / `turn/completed` / `turn_context`.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use canicode_protocol::primitives::ProviderDriverKind;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::Mutex as AsyncMutex;
use walkdir::WalkDir;

use crate::providers::claude::which_in_path;
use crate::providers::stdio_stream::{
    AllowAllPermissionGate, DEFAULT_REAP_GRACE, DriverStreamEvent, ExecutedModelRecorder,
    JsonRpcEnvelope, PaidProbeGuard, PermissionGate, RedactedTraceBuffer, StdioJsonSession,
    ToolPermissionDecision, ToolPermissionRequest, TurnExecutionOutcome, UsageRecord, UsageSpeed,
    UsageTokenTotals, aggregate_usage_records, is_auth_error_text, parse_timestamp_ms,
};
use crate::traits::{
    ProviderCapabilitiesSnapshot, ProviderRuntime, ProviderRuntimeHealth, ProviderTurnHandle,
    ProviderTurnRequest, RunId, TraitError, WorkspaceHandle,
};

pub const CODEX_DRIVER_KIND: &str = "codex";

#[derive(Clone, Debug)]
pub struct CodexDriverConfig {
    pub binary: String,
    pub extra_args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub advertised_models: Vec<String>,
    pub cli_version: Option<String>,
    pub reap_grace: Duration,
}

impl Default for CodexDriverConfig {
    fn default() -> Self {
        Self {
            binary: "codex".to_string(),
            extra_args: vec!["app-server".to_string()],
            env: BTreeMap::new(),
            advertised_models: vec![
                "gpt-6.3-astra".to_string(),
                "gpt-6.2-sol".to_string(),
                "gpt-5.4".to_string(),
            ],
            cli_version: None,
            reap_grace: DEFAULT_REAP_GRACE,
        }
    }
}

struct ActiveCodexTurn {
    session: Arc<StdioJsonSession>,
    thread_id: String,
    turn_id: Option<String>,
    cancelled: bool,
}

pub struct CodexDriver {
    config: CodexDriverConfig,
    permission_gate: Arc<dyn PermissionGate>,
    executed_models: ExecutedModelRecorder,
    paid_probes: PaidProbeGuard,
    trace: Arc<RedactedTraceBuffer>,
    active_turns: Arc<AsyncMutex<HashMap<RunId, ActiveCodexTurn>>>,
    outcomes: Arc<AsyncMutex<HashMap<RunId, TurnExecutionOutcome>>>,
}

impl CodexDriver {
    pub fn new(config: CodexDriverConfig) -> Self {
        Self::with_permission_gate(config, Arc::new(AllowAllPermissionGate))
    }

    pub fn with_permission_gate(
        config: CodexDriverConfig,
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
            .map_err(|e| TraitError::Unavailable(format!("failed to spawn codex: {e}")))?,
        );

        let resume_thread_id = request
            .resume_cursor
            .as_ref()
            .and_then(|c| c.get("threadId").or_else(|| c.get("sessionId")))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(ToOwned::to_owned);

        let mut thread_id = resume_thread_id
            .clone()
            .unwrap_or_else(|| format!("codex-thread-{}", request.run_id));
        let mut turn_id: Option<String> = None;

        {
            self.active_turns.lock().await.insert(
                request.run_id.clone(),
                ActiveCodexTurn {
                    session: Arc::clone(&session),
                    thread_id: thread_id.clone(),
                    turn_id: None,
                    cancelled: false,
                },
            );
        }

        // 1. initialize
        let init_req = JsonRpcEnvelope::request(
            1,
            "initialize",
            json!({ "clientInfo": { "name": "canicode-server", "version": "1.0.0" } }),
        );
        self.send_rpc(&session, &init_req, &request.run_id).await?;
        self.await_response(&session, &json!(1), &request.run_id)
            .await?;

        // 2. thread/resume or thread/start
        let thread_rpc = if let Some(existing) = &resume_thread_id {
            JsonRpcEnvelope::request(
                2,
                "thread/resume",
                json!({ "threadId": existing, "cwd": cwd.to_string_lossy() }),
            )
        } else {
            JsonRpcEnvelope::request(
                2,
                "thread/start",
                json!({ "model": request.model, "cwd": cwd.to_string_lossy() }),
            )
        };
        self.send_rpc(&session, &thread_rpc, &request.run_id).await?;
        let thread_res = self
            .await_response(&session, &json!(2), &request.run_id)
            .await?;
        if let Some(tid) = thread_res
            .pointer("/thread/id")
            .or_else(|| thread_res.get("threadId"))
            .and_then(Value::as_str)
            && !tid.is_empty()
        {
            thread_id = tid.to_string();
        }
        if let Some(entry) = self.active_turns.lock().await.get_mut(&request.run_id) {
            entry.thread_id = thread_id.clone();
        }

        // 3. turn/start
        let turn_rpc = JsonRpcEnvelope::request(
            3,
            "turn/start",
            json!({
                "threadId": thread_id,
                "model": request.model,
                "input": [{ "type": "text", "text": request.prompt }],
                "options": request.options,
            }),
        );
        self.send_rpc(&session, &turn_rpc, &request.run_id).await?;

        let mut events = vec![DriverStreamEvent::SessionStarted {
            provider_session_id: thread_id.clone(),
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
                        "codex stream read error: {err}"
                    )));
                }
            }) else {
                break;
            };

            let Ok(env) = serde_json::from_value::<JsonRpcEnvelope>(raw) else {
                continue;
            };

            // Response to turn/start (id == 3)
            if env.is_response() && env.id.as_ref() == Some(&json!(3)) {
                if let Some(err) = env.error {
                    if is_auth_error_text(&err.message) || err.code == 401 {
                        auth_failure = Some(err.message);
                        events.push(DriverStreamEvent::AuthError {
                            message: auth_failure.clone().unwrap_or_default(),
                        });
                        break;
                    }
                    let _ = session.terminate_and_reap(self.config.reap_grace).await;
                    self.active_turns.lock().await.remove(&request.run_id);
                    return Err(TraitError::Internal(format!(
                        "codex turn/start error {}: {}",
                        err.code, err.message
                    )));
                }
                if let Some(res) = env.result {
                    if let Some(tid) = res
                        .pointer("/turn/id")
                        .or_else(|| res.get("turnId"))
                        .and_then(Value::as_str)
                    {
                        turn_id = Some(tid.to_string());
                        if let Some(entry) =
                            self.active_turns.lock().await.get_mut(&request.run_id)
                        {
                            entry.turn_id = turn_id.clone();
                        }
                    }
                    if let Some(model) = res
                        .pointer("/turn/model")
                        .or_else(|| res.get("model"))
                        .and_then(Value::as_str)
                        .filter(|m| !m.is_empty())
                    {
                        executed_model = Some(model.to_string());
                        self.executed_models.record(
                            request.run_id.clone(),
                            CODEX_DRIVER_KIND,
                            thread_id.clone(),
                            turn_id.clone(),
                            request.model.clone(),
                            model,
                            "turn_start_response",
                        );
                        events.push(DriverStreamEvent::ModelExecuted {
                            executed_model: model.to_string(),
                            source: "turn_start_response".to_string(),
                        });
                    }
                }
                continue;
            }

            // Server -> client approval requests routed through canUseTool
            if env.is_server_request() {
                let req_id = env.id.clone().unwrap_or(Value::Null);
                let method = env.method.as_deref().unwrap_or("");
                let params = env.params.clone().unwrap_or(json!({}));
                if matches!(
                    method,
                    "item/commandExecution/requestApproval" | "item/fileChange/requestApproval"
                ) {
                    let tool_name = if method.contains("commandExecution") {
                        "CommandExecution".to_string()
                    } else {
                        "FileChange".to_string()
                    };
                    let decision = self
                        .permission_gate
                        .can_use_tool(ToolPermissionRequest {
                            run_id: request.run_id.clone(),
                            tool_name: tool_name.clone(),
                            input: params.clone(),
                            call_id: params
                                .get("itemId")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned),
                            reason: params
                                .get("reason")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned),
                        })
                        .await;
                    let (reply_result, allowed, msg) = match decision {
                        ToolPermissionDecision::Allow { .. } => {
                            (json!({ "decision": "accept" }), true, None)
                        }
                        ToolPermissionDecision::Deny { message, .. } => (
                            json!({ "decision": "decline", "message": message }),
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

            if !env.is_notification() {
                continue;
            }
            let method = env.method.as_deref().unwrap_or("");
            let params = env.params.unwrap_or(Value::Null);
            match method {
                "turn/started" => {
                    if let Some(tid) = params
                        .pointer("/turn/id")
                        .or_else(|| params.get("turnId"))
                        .and_then(Value::as_str)
                    {
                        turn_id = Some(tid.to_string());
                    }
                    if let Some(model) = params
                        .pointer("/turn/model")
                        .or_else(|| params.get("model"))
                        .and_then(Value::as_str)
                        .filter(|m| !m.is_empty())
                    {
                        executed_model = Some(model.to_string());
                        self.executed_models.record(
                            request.run_id.clone(),
                            CODEX_DRIVER_KIND,
                            thread_id.clone(),
                            turn_id.clone(),
                            request.model.clone(),
                            model,
                            "turn_started",
                        );
                        events.push(DriverStreamEvent::ModelExecuted {
                            executed_model: model.to_string(),
                            source: "turn_started".to_string(),
                        });
                    }
                }
                "item/agentMessage/delta" => {
                    if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                        full_text.push_str(delta);
                        events.push(DriverStreamEvent::TextDelta {
                            text: delta.to_string(),
                        });
                    }
                }
                "thread/tokenUsage/updated" => {
                    if let Some(usage) = read_codex_token_usage(
                        params
                            .pointer("/tokenUsage/last")
                            .or_else(|| params.get("last"))
                            .unwrap_or(&Value::Null),
                    ) {
                        let rec = UsageRecord {
                            provider: "codex".to_string(),
                            timestamp_ms: chrono::Utc::now().timestamp_millis(),
                            model: executed_model
                                .clone()
                                .unwrap_or_else(|| request.model.clone()),
                            rate_model: None,
                            session_id: thread_id.clone(),
                            totals: codex_usage_to_totals(&usage),
                            cache_creation_1h_tokens: None,
                            reported_cost_usd: None,
                            speed: UsageSpeed::Standard,
                            dedupe_key: turn_id
                                .as_ref()
                                .map(|tid| format!("codex:{thread_id}:{tid}")),
                        };
                        events.push(DriverStreamEvent::UsageObserved { usage: rec.clone() });
                        observed_usage = Some(rec);
                    }
                }
                "turn/completed" => {
                    let status = params
                        .pointer("/turn/status")
                        .or_else(|| params.get("status"))
                        .and_then(Value::as_str)
                        .unwrap_or("completed");
                    if let Some(model) = params
                        .pointer("/turn/model")
                        .or_else(|| params.get("model"))
                        .and_then(Value::as_str)
                        .filter(|m| !m.is_empty())
                    {
                        executed_model = Some(model.to_string());
                        self.executed_models.record(
                            request.run_id.clone(),
                            CODEX_DRIVER_KIND,
                            thread_id.clone(),
                            turn_id.clone(),
                            request.model.clone(),
                            model,
                            "turn_completed",
                        );
                        events.push(DriverStreamEvent::ModelExecuted {
                            executed_model: model.to_string(),
                            source: "turn_completed".to_string(),
                        });
                    }
                    let err_msg = params
                        .pointer("/turn/error/message")
                        .or_else(|| params.pointer("/error/message"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if status == "failed" && is_auth_error_text(err_msg) {
                        auth_failure = Some(err_msg.to_string());
                        events.push(DriverStreamEvent::AuthError {
                            message: err_msg.to_string(),
                        });
                        break;
                    }
                    if status == "interrupted" || status == "cancelled" {
                        cancelled = true;
                        events.push(DriverStreamEvent::TurnCancelled {
                            reason: status.to_string(),
                        });
                        break;
                    }
                    events.push(DriverStreamEvent::TurnCompleted {
                        text: if full_text.is_empty() {
                            None
                        } else {
                            Some(full_text.clone())
                        },
                    });
                    break;
                }
                "error" => {
                    let msg = params
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("codex error");
                    if is_auth_error_text(msg) {
                        auth_failure = Some(msg.to_string());
                        events.push(DriverStreamEvent::AuthError {
                            message: msg.to_string(),
                        });
                        break;
                    }
                }
                _ => {}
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
            provider_session_id: thread_id,
            provider_turn_id: turn_id,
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
            .map_err(|e| TraitError::Internal(format!("serialize codex rpc: {e}")))?;
        if let Err(err) = session.send_json(&val).await {
            let _ = session.terminate_and_reap(self.config.reap_grace).await;
            self.active_turns.lock().await.remove(run_id);
            return Err(TraitError::Internal(format!(
                "failed sending codex rpc: {err}"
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
            let Some(raw) = session
                .next_json()
                .await
                .map_err(|e| TraitError::Internal(format!("codex handshake read error: {e}")))?
            else {
                self.active_turns.lock().await.remove(run_id);
                return Err(TraitError::Unavailable(
                    "codex process exited before completing RPC handshake".to_string(),
                ));
            };
            let Ok(env) = serde_json::from_value::<JsonRpcEnvelope>(raw) else {
                continue;
            };
            if env.is_response() && env.id.as_ref() == Some(expected_id) {
                if let Some(err) = env.error {
                    let _ = session.terminate_and_reap(self.config.reap_grace).await;
                    self.active_turns.lock().await.remove(run_id);
                    if is_auth_error_text(&err.message) || err.code == 401 {
                        return Err(TraitError::Unauthorized(err.message));
                    }
                    return Err(TraitError::Internal(format!(
                        "codex rpc error {}: {}",
                        err.code, err.message
                    )));
                }
                return Ok(env.result.unwrap_or(Value::Null));
            }
        }
    }
}

#[async_trait]
impl ProviderRuntime for CodexDriver {
    fn driver_kind(&self) -> ProviderDriverKind {
        ProviderDriverKind::new(CODEX_DRIVER_KIND).expect("valid codex driver slug")
    }

    async fn start_turn(
        &self,
        request: ProviderTurnRequest,
    ) -> Result<ProviderTurnHandle, TraitError> {
        let outcome = self.run_turn_to_completion(request).await?;
        Ok(outcome.handle)
    }

    async fn interrupt_turn(&self, run_id: &RunId) -> Result<(), TraitError> {
        let (session, thread_id, turn_id) = {
            let mut active = self.active_turns.lock().await;
            let Some(entry) = active.get_mut(run_id) else {
                return Err(TraitError::NotFound(format!(
                    "no active codex turn for run {run_id}"
                )));
            };
            entry.cancelled = true;
            (
                Arc::clone(&entry.session),
                entry.thread_id.clone(),
                entry.turn_id.clone(),
            )
        };
        let interrupt = JsonRpcEnvelope::request(
            999,
            "turn/interrupt",
            json!({ "threadId": thread_id, "turnId": turn_id }),
        );
        if let Ok(v) = serde_json::to_value(interrupt) {
            let _ = session.send_json(&v).await;
        }
        let _ = session.terminate_and_reap(self.config.reap_grace).await;
        Ok(())
    }

    async fn capabilities(
        &self,
        _workspace: &WorkspaceHandle,
    ) -> Result<ProviderCapabilitiesSnapshot, TraitError> {
        // Local capabilities only — zero paid probes.
        let mut metadata = BTreeMap::new();
        metadata.insert("protocol".to_string(), json!("stdio_jsonrpc_app_server"));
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
        let available = !self.config.binary.trim().is_empty()
            && (Path::new(&self.config.binary).exists()
                || which_in_path(&self.config.binary).is_some());
        Ok(ProviderRuntimeHealth {
            available,
            version: self.config.cli_version.clone(),
            diagnostic: if available {
                None
            } else {
                Some(format!("Codex binary '{}' not found", self.config.binary))
            },
        })
    }
}

// ---------------------------------------------------------------------------
// Codex stateful JSONL usage reader (parity with codexUsage.ts)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodexTokenUsage {
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub cache_write_input_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_output_tokens: u64,
    pub total_tokens: u64,
}

impl CodexTokenUsage {
    fn is_valid(&self) -> bool {
        self.cached_input_tokens
            .saturating_add(self.cache_write_input_tokens)
            <= self.input_tokens
            && self.reasoning_output_tokens <= self.output_tokens
            && self.total_tokens >= self.input_tokens.saturating_add(self.output_tokens)
    }

    fn is_zero(&self) -> bool {
        self.input_tokens == 0 && self.output_tokens == 0
    }

    fn delta_from(&self, prev: &Self) -> Option<Self> {
        let d = Self {
            input_tokens: self.input_tokens.checked_sub(prev.input_tokens)?,
            cached_input_tokens: self
                .cached_input_tokens
                .checked_sub(prev.cached_input_tokens)?,
            cache_write_input_tokens: self
                .cache_write_input_tokens
                .checked_sub(prev.cache_write_input_tokens)?,
            output_tokens: self.output_tokens.checked_sub(prev.output_tokens)?,
            reasoning_output_tokens: self
                .reasoning_output_tokens
                .checked_sub(prev.reasoning_output_tokens)?,
            total_tokens: self.total_tokens.checked_sub(prev.total_tokens)?,
        };
        d.is_valid().then_some(d)
    }

    fn signature(&self) -> String {
        format!(
            "{}:{}:{}:{}:{}:{}",
            self.input_tokens,
            self.cached_input_tokens,
            self.cache_write_input_tokens,
            self.output_tokens,
            self.reasoning_output_tokens,
            self.total_tokens
        )
    }
}

fn read_codex_token_usage(value: &Value) -> Option<CodexTokenUsage> {
    let obj = value.as_object()?;
    let input = obj.get("input_tokens")?.as_u64()?;
    let output = obj.get("output_tokens")?.as_u64()?;
    let cached = obj
        .get("cached_input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_write = obj
        .get("cache_write_input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let reasoning = obj
        .get("reasoning_output_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let total = obj
        .get("total_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(input.saturating_add(output));
    let usage = CodexTokenUsage {
        input_tokens: input,
        cached_input_tokens: cached,
        cache_write_input_tokens: cache_write,
        output_tokens: output,
        reasoning_output_tokens: reasoning,
        total_tokens: total,
    };
    usage.is_valid().then_some(usage)
}

fn codex_usage_to_totals(u: &CodexTokenUsage) -> UsageTokenTotals {
    let uncached = u
        .input_tokens
        .saturating_sub(u.cached_input_tokens)
        .saturating_sub(u.cache_write_input_tokens);
    UsageTokenTotals {
        uncached_input_tokens: uncached,
        cached_input_tokens: u.cached_input_tokens,
        cache_creation_tokens: u.cache_write_input_tokens,
        output_tokens: u.output_tokens,
        reasoning_tokens: u.reasoning_output_tokens,
    }
}

#[derive(Clone, Debug)]
pub struct CodexScanState {
    pub model: String,
    pub speed: UsageSpeed,
    pub session_id: String,
    pub turn_id: String,
    pub last_usage_signature: Option<String>,
    pub last_cumulative_usage: Option<CodexTokenUsage>,
    pub latest_cumulative_at_ms: Option<i64>,
    pub malformed_records: u64,
    pub suppressing_fork_copies: bool,
    pub fork_copy_anchor_ms: i64,
}

impl Default for CodexScanState {
    fn default() -> Self {
        Self {
            model: String::new(),
            speed: UsageSpeed::Standard,
            session_id: String::new(),
            turn_id: String::new(),
            last_usage_signature: None,
            last_cumulative_usage: None,
            latest_cumulative_at_ms: None,
            malformed_records: 0,
            suppressing_fork_copies: false,
            fork_copy_anchor_ms: 0,
        }
    }
}

const FORK_COPY_MAX_GAP_MS: i64 = 100;

/// Parses one line of a Codex JSONL transcript updating stateful carry-forward context.
pub fn parse_codex_line(line: &str, state: &mut CodexScanState) -> Vec<UsageRecord> {
    let Ok(parsed) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    let record_type = parsed.get("type").and_then(Value::as_str).unwrap_or("");
    let payload = parsed.get("payload").unwrap_or(&Value::Null);
    let ts_ms = parse_timestamp_ms(parsed.get("timestamp"));

    match record_type {
        "session_meta" => {
            if let Some(id) = payload.get("id").and_then(Value::as_str) {
                state.session_id = id.to_string();
            }
            if payload.get("forked_from_id").and_then(Value::as_str).is_some()
                && let Some(ts) = ts_ms
            {
                state.suppressing_fork_copies = true;
                state.fork_copy_anchor_ms = ts;
            }
            Vec::new()
        }
        "turn_context" => {
            if let Some(model) = payload.get("model").and_then(Value::as_str)
                && !model.is_empty()
            {
                state.model = model.to_string();
            }
            if let Some(tid) = payload.get("turn_id").and_then(Value::as_str) {
                state.turn_id = tid.to_string();
            }
            Vec::new()
        }
        "event_msg" => {
            let msg_type = payload.get("type").and_then(Value::as_str).unwrap_or("");
            if msg_type == "thread_settings_applied" {
                let tier = payload
                    .get("service_tier")
                    .or_else(|| payload.get("speed"))
                    .and_then(Value::as_str)
                    .unwrap_or("standard");
                state.speed = match tier {
                    "fast" | "priority" => UsageSpeed::Fast,
                    "ultrafast" => UsageSpeed::Ultrafast,
                    _ => UsageSpeed::Standard,
                };
                return Vec::new();
            }
            if msg_type != "token_count" {
                return Vec::new();
            }
            let Some(timestamp_ms) = ts_ms else {
                return Vec::new();
            };

            if state.suppressing_fork_copies {
                if timestamp_ms.saturating_sub(state.fork_copy_anchor_ms) <= FORK_COPY_MAX_GAP_MS {
                    state.fork_copy_anchor_ms = timestamp_ms;
                    if let Some(cum) = payload
                        .pointer("/info/total_token_usage")
                        .and_then(read_codex_token_usage)
                    {
                        state.last_cumulative_usage = Some(cum);
                        state.latest_cumulative_at_ms = Some(timestamp_ms);
                    }
                    return Vec::new();
                }
                state.suppressing_fork_copies = false;
            }

            let info = payload.get("info").unwrap_or(&Value::Null);
            let Some(cumulative) = info
                .get("total_token_usage")
                .and_then(read_codex_token_usage)
            else {
                if !info.is_null() {
                    state.malformed_records += 1;
                }
                return Vec::new();
            };
            let last = info.get("last_token_usage").and_then(read_codex_token_usage);

            if cumulative.is_zero() {
                state.last_cumulative_usage = Some(cumulative);
                state.latest_cumulative_at_ms = Some(timestamp_ms);
                return Vec::new();
            }

            let sig = format!(
                "{}:{}",
                cumulative.signature(),
                last.map(|l| l.signature()).unwrap_or_default()
            );
            if state.last_usage_signature.as_deref() == Some(sig.as_str()) {
                return Vec::new();
            }

            let delta = match state.last_cumulative_usage {
                Some(prev) => {
                    if let Some(diff) = cumulative.delta_from(&prev) {
                        diff
                    } else if state
                        .latest_cumulative_at_ms
                        .is_some_and(|prev_ts| timestamp_ms < prev_ts)
                    {
                        // Out-of-order older snapshot: never treat as rewind.
                        return Vec::new();
                    } else {
                        last.unwrap_or(cumulative)
                    }
                }
                None => last.unwrap_or(cumulative),
            };

            state.last_usage_signature = Some(sig.clone());
            state.last_cumulative_usage = Some(cumulative);
            state.latest_cumulative_at_ms = Some(
                state
                    .latest_cumulative_at_ms
                    .map_or(timestamp_ms, |prev| prev.max(timestamp_ms)),
            );

            if delta.is_zero() || state.model.is_empty() {
                return Vec::new();
            }

            vec![UsageRecord {
                provider: "codex".to_string(),
                timestamp_ms,
                model: state.model.clone(),
                rate_model: None,
                session_id: state.session_id.clone(),
                totals: codex_usage_to_totals(&delta),
                cache_creation_1h_tokens: None,
                reported_cost_usd: None,
                speed: state.speed,
                dedupe_key: Some(format!("codex:{}:{}:{sig}", state.session_id, timestamp_ms)),
            }]
        }
        _ => Vec::new(),
    }
}

pub fn read_codex_usage_dir(sessions_dir: &Path) -> Vec<UsageRecord> {
    if !sessions_dir.exists() {
        return Vec::new();
    }
    let mut records = Vec::new();
    for entry in WalkDir::new(sessions_dir)
        .into_iter()
        .filter_map(Result::ok)
    {
        if !entry.file_type().is_file() {
            continue;
        }
        if entry.path().extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        if let Ok(content) = fs::read_to_string(entry.path()) {
            let mut state = CodexScanState::default();
            for line in content.lines() {
                records.extend(parse_codex_line(line, &mut state));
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

    fn codex_req(dir: &TempDir, run_id: &str, resume: Option<Value>) -> ProviderTurnRequest {
        ProviderTurnRequest {
            run_id: RunId::new(run_id),
            workspace: WorkspaceHandle::new(ProjectId::new("proj-codex"), dir.path()),
            provider_instance_id: "codex".to_string(),
            model: "gpt-6.3-astra".to_string(),
            prompt: "implement feature".to_string(),
            options: BTreeMap::new(),
            resume_cursor: resume,
        }
    }

    #[tokio::test]
    async fn codex_driver_handles_permissions_streaming_executed_model_usage_and_zero_paid_probes()
    {
        let dir = TempDir::new().unwrap();
        let script = write_mock_script(
            &dir,
            "mock-codex.sh",
            r#"
read -r _init
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"codex"}}}'
read -r _thread
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"thr-codex-1"}}}'
read -r _turn
printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"turn":{"id":"trn-1","model":"gpt-6.3-astra-2026"}}}'
printf '%s\n' '{"jsonrpc":"2.0","method":"turn/started","params":{"turn":{"id":"trn-1","model":"gpt-6.3-astra-2026"}}}'
printf '%s\n' '{"jsonrpc":"2.0","id":"srv-1","method":"item/commandExecution/requestApproval","params":{"itemId":"cmd-1","command":"cargo test"}}'
read -r approval
case "$approval" in
  *'"decision":"accept"'*)
    printf '%s\n' '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"delta":"All tests green."}}'
    ;;
  *)
    printf '%s\n' '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"delta":"Command declined."}}'
    ;;
esac
printf '%s\n' '{"jsonrpc":"2.0","method":"thread/tokenUsage/updated","params":{"tokenUsage":{"last":{"input_tokens":200,"cached_input_tokens":50,"output_tokens":40,"reasoning_output_tokens":10,"total_tokens":240}}}}'
printf '%s\n' '{"jsonrpc":"2.0","method":"turn/completed","params":{"turn":{"id":"trn-1","status":"completed","model":"gpt-6.3-astra-2026"}}}'
"#,
        );

        let approvals = Arc::new(AtomicUsize::new(0));
        let approvals_ref = Arc::clone(&approvals);
        let driver = CodexDriver::with_permission_gate(
            CodexDriverConfig {
                binary: "/bin/sh".to_string(),
                extra_args: vec![script],
                cli_version: Some("0.55.0".to_string()),
                ..Default::default()
            },
            Arc::new(FnPermissionGate::new(move |req| {
                approvals_ref.fetch_add(1, Ordering::SeqCst);
                assert_eq!(req.tool_name, "CommandExecution");
                ToolPermissionDecision::Allow {
                    updated_input: None,
                }
            })),
        );

        let ws = WorkspaceHandle::new(ProjectId::new("proj-codex"), dir.path());
        assert!(driver.health().await.unwrap().available);
        assert_eq!(
            driver.capabilities(&ws).await.unwrap().driver.as_str(),
            CODEX_DRIVER_KIND
        );
        assert_eq!(driver.paid_probe_count(), 0);

        let outcome = driver
            .run_turn_to_completion(codex_req(&dir, "run-codex-1", None))
            .await
            .unwrap();
        assert_eq!(approvals.load(Ordering::SeqCst), 1);
        assert_eq!(outcome.handle.provider_session_id, "thr-codex-1");
        assert_eq!(outcome.handle.provider_turn_id.as_deref(), Some("trn-1"));
        assert_eq!(outcome.text, "All tests green.");
        assert_eq!(outcome.executed_model.as_deref(), Some("gpt-6.3-astra-2026"));
        assert_eq!(
            outcome.usage.as_ref().unwrap().totals.uncached_input_tokens,
            150
        );
        assert_eq!(driver.paid_probe_count(), 0);
    }

    #[tokio::test]
    async fn codex_driver_supports_resume_cancel_and_auth_error() {
        let dir = TempDir::new().unwrap();

        // 1. Resume
        let resume_script = write_mock_script(
            &dir,
            "mock-codex-resume.sh",
            r#"
read -r _init
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{}}'
read -r thread_req
case "$thread_req" in
  *'"method":"thread/resume"'*)
    printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"thr-resumed-7"}}}'
    ;;
  *)
    printf '%s\n' '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"expected resume"}}'
    exit 1
    ;;
esac
read -r _turn
printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"turn":{"id":"trn-r","model":"gpt-6.3-astra"}}}'
printf '%s\n' '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"delta":"resumed"}}'
printf '%s\n' '{"jsonrpc":"2.0","method":"turn/completed","params":{"turn":{"id":"trn-r","status":"completed"}}}'
"#,
        );
        let d_resume = CodexDriver::new(CodexDriverConfig {
            binary: "/bin/sh".to_string(),
            extra_args: vec![resume_script],
            ..Default::default()
        });
        let res = d_resume
            .run_turn_to_completion(codex_req(
                &dir,
                "run-r",
                Some(json!({ "threadId": "thr-resumed-7" })),
            ))
            .await
            .unwrap();
        assert_eq!(res.handle.provider_session_id, "thr-resumed-7");
        assert_eq!(res.text, "resumed");

        // 2. Auth error
        let auth_script = write_mock_script(
            &dir,
            "mock-codex-auth.sh",
            r#"
read -r _init
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{}}'
read -r _thread
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"thr-a"}}}'
read -r _turn
printf '%s\n' '{"jsonrpc":"2.0","id":3,"error":{"code":401,"message":"refresh_token_reused: Unauthorized"}}'
"#,
        );
        let d_auth = CodexDriver::new(CodexDriverConfig {
            binary: "/bin/sh".to_string(),
            extra_args: vec![auth_script],
            ..Default::default()
        });
        let err = d_auth
            .run_turn_to_completion(codex_req(&dir, "run-a", None))
            .await
            .unwrap_err();
        assert!(matches!(err, TraitError::Unauthorized(_)));

        // 3. Cancel
        let hang_script = write_mock_script(
            &dir,
            "mock-codex-hang.sh",
            r#"
read -r _init
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{}}'
read -r _thread
printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"thr-c"}}}'
read -r _turn
printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"turn":{"id":"trn-c"}}}'
sleep 30
"#,
        );
        let d_cancel = Arc::new(CodexDriver::new(CodexDriverConfig {
            binary: "/bin/sh".to_string(),
            extra_args: vec![hang_script],
            reap_grace: Duration::from_millis(120),
            ..Default::default()
        }));
        let d_clone = Arc::clone(&d_cancel);
        let req = codex_req(&dir, "run-c", None);
        let task = tokio::spawn(async move { d_clone.run_turn_to_completion(req).await });
        for _ in 0..50 {
            if d_cancel
                .active_turns
                .lock()
                .await
                .contains_key(&RunId::new("run-c"))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        d_cancel
            .interrupt_turn(&RunId::new("run-c"))
            .await
            .unwrap();
        let outcome = task.await.unwrap().unwrap();
        assert!(outcome.cancelled);
    }

    #[test]
    fn codex_usage_reader_handles_deltas_fork_suppression_and_speed_carry_forward() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("codex.jsonl");
        let lines = [
            json!({ "type": "session_meta", "timestamp": "2026-12-27T10:00:00.000Z", "payload": { "id": "sess-fork", "forked_from_id": "parent-1" } }),
            json!({ "type": "turn_context", "timestamp": "2026-12-27T10:00:00.005Z", "payload": { "model": "gpt-6.3-astra", "turn_id": "t0" } }),
            // Copied parent usage within 40ms burst -> suppressed, sets baseline
            json!({
                "type": "event_msg",
                "timestamp": "2026-12-27T10:00:00.020Z",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": { "input_tokens": 500, "cached_input_tokens": 100, "output_tokens": 50, "reasoning_output_tokens": 10, "total_tokens": 550 },
                        "last_token_usage": { "input_tokens": 500, "cached_input_tokens": 100, "output_tokens": 50, "reasoning_output_tokens": 10, "total_tokens": 550 }
                    }
                }
            }),
            json!({ "type": "event_msg", "timestamp": "2026-12-27T10:00:05.000Z", "payload": { "type": "thread_settings_applied", "service_tier": "fast" } }),
            // Genuine child turn 6 seconds later -> billed only for delta (300 in, 100 cached, 30 out)
            json!({
                "type": "event_msg",
                "timestamp": "2026-12-27T10:00:06.000Z",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": { "input_tokens": 800, "cached_input_tokens": 200, "output_tokens": 80, "reasoning_output_tokens": 25, "total_tokens": 880 },
                        "last_token_usage": { "input_tokens": 300, "cached_input_tokens": 100, "output_tokens": 30, "reasoning_output_tokens": 15, "total_tokens": 330 }
                    }
                }
            }),
        ];
        fs::write(
            &path,
            lines
                .iter()
                .map(|v| serde_json::to_string(v).unwrap())
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();

        let records = read_codex_usage_dir(dir.path());
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].model, "gpt-6.3-astra");
        assert_eq!(records[0].speed, UsageSpeed::Fast);
        assert_eq!(records[0].totals.uncached_input_tokens, 200);
        assert_eq!(records[0].totals.cached_input_tokens, 100);
        assert_eq!(records[0].totals.output_tokens, 30);
        assert_eq!(records[0].totals.reasoning_tokens, 15);
    }
}
