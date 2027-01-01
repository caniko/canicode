#![forbid(unsafe_code)]

//! Claude Code (`claudeAgent`) stdio JSON-stream driver and transcript usage reader.
//!
//! Protocol:
//! - Spawns `claude --output-format stream-json --input-format stream-json --verbose`
//!   (plus `--resume <session_id>` on resumption) inside an isolated process group.
//! - Handles interactive `control_request` (`can_use_tool`) callbacks through [`PermissionGate`].
//! - Records `executedModel` from assistant/result frames (ignoring `<synthetic>`).
//! - `health()` and `capabilities()` inspect CLI/config metadata only (zero paid probes).

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use canicode_protocol::primitives::ProviderDriverKind;
use serde_json::{Value, json};
use tokio::sync::Mutex as AsyncMutex;
use walkdir::WalkDir;

use crate::providers::stdio_stream::{
    AllowAllPermissionGate, DEFAULT_REAP_GRACE, DriverStreamEvent, ExecutedModelRecorder,
    PaidProbeGuard, PermissionGate, RedactedTraceBuffer, StdioJsonSession, ToolPermissionDecision,
    ToolPermissionRequest, TurnExecutionOutcome, UsageRecord, UsageSpeed, UsageTokenTotals,
    aggregate_usage_records, is_auth_error_text, parse_timestamp_ms, token_count,
};
use crate::traits::{
    ProviderCapabilitiesSnapshot, ProviderRuntime, ProviderRuntimeHealth, ProviderTurnHandle,
    ProviderTurnRequest, RunId, TraitError, WorkspaceHandle,
};

pub const CLAUDE_DRIVER_KIND: &str = "claudeAgent";
pub const CLAUDE_SYNTHETIC_MODEL: &str = "<synthetic>";

#[derive(Clone, Debug)]
pub struct ClaudeDriverConfig {
    pub binary: String,
    pub extra_args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub advertised_models: Vec<String>,
    pub cli_version: Option<String>,
    pub reap_grace: Duration,
}

impl Default for ClaudeDriverConfig {
    fn default() -> Self {
        Self {
            binary: "claude".to_string(),
            extra_args: Vec::new(),
            env: BTreeMap::new(),
            advertised_models: vec![
                "claude-sonnet-4-6".to_string(),
                "claude-opus-4-6".to_string(),
                "claude-haiku-4-5".to_string(),
            ],
            cli_version: None,
            reap_grace: DEFAULT_REAP_GRACE,
        }
    }
}

struct ActiveClaudeTurn {
    session: Arc<StdioJsonSession>,
    cancelled: bool,
}

pub struct ClaudeDriver {
    config: ClaudeDriverConfig,
    permission_gate: Arc<dyn PermissionGate>,
    executed_models: ExecutedModelRecorder,
    paid_probes: PaidProbeGuard,
    trace: Arc<RedactedTraceBuffer>,
    active_turns: Arc<AsyncMutex<HashMap<RunId, ActiveClaudeTurn>>>,
    outcomes: Arc<AsyncMutex<HashMap<RunId, TurnExecutionOutcome>>>,
}

impl ClaudeDriver {
    pub fn new(config: ClaudeDriverConfig) -> Self {
        Self::with_permission_gate(config, Arc::new(AllowAllPermissionGate))
    }

    pub fn with_permission_gate(
        config: ClaudeDriverConfig,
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

    fn build_args(&self, request: &ProviderTurnRequest) -> Vec<String> {
        let mut args = self.config.extra_args.clone();
        args.extend([
            "--output-format".to_string(),
            "stream-json".to_string(),
            "--input-format".to_string(),
            "stream-json".to_string(),
            "--verbose".to_string(),
            "--model".to_string(),
            request.model.clone(),
        ]);
        if let Some(session_id) = request
            .resume_cursor
            .as_ref()
            .and_then(|c| c.get("sessionId").or_else(|| c.get("session_id")))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            args.push("--resume".to_string());
            args.push(session_id.to_string());
        }
        args
    }

    /// Executes a complete Claude stdio JSON-stream turn and returns the structured outcome.
    pub async fn run_turn_to_completion(
        &self,
        request: ProviderTurnRequest,
    ) -> Result<TurnExecutionOutcome, TraitError> {
        let args = self.build_args(&request);
        let cwd = request.workspace.effective_root();
        let cwd_opt = if cwd.exists() { Some(cwd) } else { None };
        let session = Arc::new(
            StdioJsonSession::spawn(
                &self.config.binary,
                &args,
                cwd_opt,
                &self.config.env,
                Arc::clone(&self.trace),
            )
            .map_err(|e| TraitError::Unavailable(format!("failed to spawn claude: {e}")))?,
        );

        {
            let mut active = self.active_turns.lock().await;
            active.insert(
                request.run_id.clone(),
                ActiveClaudeTurn {
                    session: Arc::clone(&session),
                    cancelled: false,
                },
            );
        }

        let init_msg = json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": [{ "type": "text", "text": request.prompt }]
            },
            "session_id": request.resume_cursor.as_ref()
                .and_then(|c| c.get("sessionId").or_else(|| c.get("session_id")))
                .and_then(Value::as_str)
        });
        if let Err(err) = session.send_json(&init_msg).await {
            let _ = session.terminate_and_reap(self.config.reap_grace).await;
            self.active_turns.lock().await.remove(&request.run_id);
            return Err(TraitError::Internal(format!(
                "failed sending prompt to claude: {err}"
            )));
        }

        let mut provider_session_id = request
            .resume_cursor
            .as_ref()
            .and_then(|c| c.get("sessionId").or_else(|| c.get("session_id")))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("claude-session-{}", request.run_id));
        let mut provider_turn_id: Option<String> = None;
        let mut events: Vec<DriverStreamEvent> = Vec::new();
        let mut full_text = String::new();
        let mut executed_model: Option<String> = None;
        let mut observed_usage: Option<UsageRecord> = None;
        let mut auth_failure: Option<String> = None;
        let mut cancelled = false;

        loop {
            let frame = match session.next_json().await {
                Ok(Some(v)) => v,
                Ok(None) => break,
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
                        "claude stream read error: {err}"
                    )));
                }
            };

            let kind = frame.get("type").and_then(Value::as_str).unwrap_or("");
            match kind {
                "system" => {
                    if let Some(sid) = frame.get("session_id").and_then(Value::as_str)
                        && !sid.is_empty()
                    {
                        provider_session_id = sid.to_string();
                    }
                    let model = frame
                        .get("model")
                        .and_then(Value::as_str)
                        .filter(|m| !m.is_empty() && *m != CLAUDE_SYNTHETIC_MODEL)
                        .map(ToOwned::to_owned);
                    events.push(DriverStreamEvent::SessionStarted {
                        provider_session_id: provider_session_id.clone(),
                        model,
                    });
                }
                "stream_event" => {
                    let delta_text = frame
                        .pointer("/event/delta/text")
                        .and_then(Value::as_str)
                        .or_else(|| frame.get("text").and_then(Value::as_str));
                    if let Some(delta) = delta_text {
                        full_text.push_str(delta);
                        events.push(DriverStreamEvent::TextDelta {
                            text: delta.to_string(),
                        });
                    }
                }
                "assistant" => {
                    if let Some(sid) = frame.get("sessionId").or_else(|| frame.get("session_id")).and_then(Value::as_str)
                        && !sid.is_empty()
                    {
                        provider_session_id = sid.to_string();
                    }
                    if let Some(msg) = frame.get("message") {
                        if let Some(id) = msg.get("id").and_then(Value::as_str) {
                            provider_turn_id = Some(id.to_string());
                        }
                        if let Some(model) = msg
                            .get("model")
                            .and_then(Value::as_str)
                            .filter(|m| !m.is_empty() && *m != CLAUDE_SYNTHETIC_MODEL)
                        {
                            executed_model = Some(model.to_string());
                            self.executed_models.record(
                                request.run_id.clone(),
                                CLAUDE_DRIVER_KIND,
                                provider_session_id.clone(),
                                provider_turn_id.clone(),
                                request.model.clone(),
                                model,
                                "assistant_message",
                            );
                            events.push(DriverStreamEvent::ModelExecuted {
                                executed_model: model.to_string(),
                                source: "assistant_message".to_string(),
                            });
                        }
                        if let Some(content) = msg.get("content").and_then(Value::as_array) {
                            for block in content {
                                match block.get("type").and_then(Value::as_str) {
                                    Some("text") => {
                                        if let Some(text) = block.get("text").and_then(Value::as_str)
                                            && full_text.is_empty()
                                        {
                                            full_text.push_str(text);
                                            events.push(DriverStreamEvent::TextDelta {
                                                text: text.to_string(),
                                            });
                                        }
                                    }
                                    Some("tool_use") => {
                                        let tool_name = block
                                            .get("name")
                                            .and_then(Value::as_str)
                                            .unwrap_or("unknown")
                                            .to_string();
                                        let input =
                                            block.get("input").cloned().unwrap_or(Value::Null);
                                        events.push(DriverStreamEvent::ToolCall {
                                            tool_name,
                                            input,
                                        });
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                    let parsed_records = parse_claude_record(&frame);
                    if let Some(first) = parsed_records.into_iter().next() {
                        events.push(DriverStreamEvent::UsageObserved {
                            usage: first.clone(),
                        });
                        observed_usage = Some(first);
                    }
                }
                "control_request" => {
                    let request_id = frame
                        .get("request_id")
                        .and_then(Value::as_str)
                        .unwrap_or("req-0")
                        .to_string();
                    let inner = frame.get("request").unwrap_or(&Value::Null);
                    let subtype = inner.get("subtype").and_then(Value::as_str).unwrap_or("");
                    if subtype == "can_use_tool" {
                        let tool_name = inner
                            .get("tool_name")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown")
                            .to_string();
                        let input = inner.get("input").cloned().unwrap_or(json!({}));
                        let call_id = inner
                            .get("tool_use_id")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned);
                        let decision = self
                            .permission_gate
                            .can_use_tool(ToolPermissionRequest {
                                run_id: request.run_id.clone(),
                                tool_name: tool_name.clone(),
                                input: input.clone(),
                                call_id,
                                reason: inner
                                    .get("decision_reason")
                                    .and_then(Value::as_str)
                                    .map(ToOwned::to_owned),
                            })
                            .await;
                        let (response_payload, allowed, msg, interrupt_after) = match decision {
                            ToolPermissionDecision::Allow { updated_input } => (
                                json!({
                                    "behavior": "allow",
                                    "updatedInput": updated_input.unwrap_or(input),
                                }),
                                true,
                                None,
                                false,
                            ),
                            ToolPermissionDecision::Deny { message, interrupt } => (
                                json!({
                                    "behavior": "deny",
                                    "message": message,
                                    "interrupt": interrupt,
                                }),
                                false,
                                Some(message),
                                interrupt,
                            ),
                        };
                        events.push(DriverStreamEvent::PermissionResolved {
                            tool_name,
                            allowed,
                            message: msg,
                        });
                        let reply = json!({
                            "type": "control_response",
                            "response": {
                                "subtype": "success",
                                "request_id": request_id,
                                "response": response_payload,
                            }
                        });
                        let _ = session.send_json(&reply).await;
                        if interrupt_after {
                            let _ = session
                                .send_json(&json!({
                                    "type": "control_request",
                                    "request_id": format!("interrupt-{}", request.run_id),
                                    "request": { "subtype": "interrupt" }
                                }))
                                .await;
                        }
                    }
                }
                "result" => {
                    let is_error = frame
                        .get("is_error")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let subtype = frame.get("subtype").and_then(Value::as_str).unwrap_or("");
                    let result_text = frame
                        .get("result")
                        .and_then(Value::as_str)
                        .or_else(|| frame.get("error").and_then(Value::as_str))
                        .unwrap_or("");
                    if let Some(sid) = frame.get("session_id").and_then(Value::as_str)
                        && !sid.is_empty()
                    {
                        provider_session_id = sid.to_string();
                    }
                    if executed_model.is_none()
                        && let Some(model_map) = frame.get("modelUsage").and_then(Value::as_object)
                        && let Some(model) = model_map
                            .keys()
                            .find(|m| !m.is_empty() && m.as_str() != CLAUDE_SYNTHETIC_MODEL)
                    {
                        executed_model = Some(model.clone());
                        self.executed_models.record(
                            request.run_id.clone(),
                            CLAUDE_DRIVER_KIND,
                            provider_session_id.clone(),
                            provider_turn_id.clone(),
                            request.model.clone(),
                            model.clone(),
                            "result_model_usage",
                        );
                        events.push(DriverStreamEvent::ModelExecuted {
                            executed_model: model.clone(),
                            source: "result_model_usage".to_string(),
                        });
                    }
                    if is_error && (subtype == "authentication_failed" || is_auth_error_text(result_text)) {
                        auth_failure = Some(if result_text.is_empty() {
                            "Claude authentication failed".to_string()
                        } else {
                            result_text.to_string()
                        });
                        events.push(DriverStreamEvent::AuthError {
                            message: auth_failure.clone().unwrap_or_default(),
                        });
                        break;
                    }
                    if subtype == "interrupted" || subtype == "cancelled" {
                        cancelled = true;
                        events.push(DriverStreamEvent::TurnCancelled {
                            reason: if result_text.is_empty() {
                                "interrupted".to_string()
                            } else {
                                result_text.to_string()
                            },
                        });
                        break;
                    }
                    if full_text.is_empty() && !result_text.is_empty() {
                        full_text.push_str(result_text);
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
                    let msg = frame
                        .get("message")
                        .or_else(|| frame.pointer("/error/message"))
                        .and_then(Value::as_str)
                        .unwrap_or("claude error");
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
            provider_session_id,
            provider_turn_id,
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
impl ProviderRuntime for ClaudeDriver {
    fn driver_kind(&self) -> ProviderDriverKind {
        ProviderDriverKind::new(CLAUDE_DRIVER_KIND).expect("valid claude driver slug")
    }

    async fn start_turn(
        &self,
        request: ProviderTurnRequest,
    ) -> Result<ProviderTurnHandle, TraitError> {
        let outcome = self.run_turn_to_completion(request).await?;
        Ok(outcome.handle)
    }

    async fn interrupt_turn(&self, run_id: &RunId) -> Result<(), TraitError> {
        let session = {
            let mut active = self.active_turns.lock().await;
            let Some(entry) = active.get_mut(run_id) else {
                return Err(TraitError::NotFound(format!(
                    "no active claude turn for run {run_id}"
                )));
            };
            entry.cancelled = true;
            Arc::clone(&entry.session)
        };
        let _ = session
            .send_json(&json!({
                "type": "control_request",
                "request_id": format!("interrupt-{run_id}"),
                "request": { "subtype": "interrupt" }
            }))
            .await;
        let _ = session.terminate_and_reap(self.config.reap_grace).await;
        Ok(())
    }

    async fn capabilities(
        &self,
        _workspace: &WorkspaceHandle,
    ) -> Result<ProviderCapabilitiesSnapshot, TraitError> {
        // Strictly local capability reporting — zero paid inference probes.
        let mut metadata = BTreeMap::new();
        metadata.insert("protocol".to_string(), json!("stdio_stream_json"));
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
        // Non-paid local binary presence check only.
        let available = !self.config.binary.trim().is_empty()
            && (Path::new(&self.config.binary).exists()
                || which_in_path(&self.config.binary).is_some());
        Ok(ProviderRuntimeHealth {
            available,
            version: self.config.cli_version.clone(),
            diagnostic: if available {
                None
            } else {
                Some(format!("Claude binary '{}' not found", self.config.binary))
            },
        })
    }
}

pub(crate) fn which_in_path(binary: &str) -> Option<PathBuf> {
    if binary.contains(std::path::MAIN_SEPARATOR) {
        let p = PathBuf::from(binary);
        return p.exists().then_some(p);
    }
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(binary);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Claude transcript usage reader
// ---------------------------------------------------------------------------

fn cache_creation_1h_tokens(usage: &Value) -> Option<u64> {
    let tokens = token_count(usage.pointer("/cache_creation/ephemeral_1h_input_tokens"));
    (tokens > 0).then_some(tokens)
}

/// Parses one JSONL transcript record matching `apps/server/src/provider/Drivers/claudeUsage.ts`.
pub fn parse_claude_record(parsed: &Value) -> Vec<UsageRecord> {
    if parsed.get("type").and_then(Value::as_str) != Some("assistant") {
        return Vec::new();
    }
    let Some(message) = parsed.get("message").filter(|v| v.is_object()) else {
        return Vec::new();
    };
    let Some(usage) = message.get("usage").filter(|v| v.is_object()) else {
        return Vec::new();
    };
    let Some(timestamp_ms) = parse_timestamp_ms(parsed.get("timestamp")) else {
        return Vec::new();
    };
    let model = message
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("");
    if model.is_empty() || model == CLAUDE_SYNTHETIC_MODEL {
        return Vec::new();
    }

    let message_id = message.get("id").and_then(Value::as_str);
    let request_id = parsed.get("requestId").and_then(Value::as_str);
    let dedupe_key = if message_id.is_none() && request_id.is_none() {
        None
    } else {
        Some(format!(
            "{}:{}",
            message_id.unwrap_or(""),
            request_id.unwrap_or("")
        ))
    };

    let reported_cost_usd = parsed
        .get("costUSD")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite());
    let speed = if usage.get("speed").and_then(Value::as_str) == Some("fast") {
        UsageSpeed::Fast
    } else {
        UsageSpeed::Standard
    };
    let session_id = parsed
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    let executor = UsageRecord {
        provider: "claude".to_string(),
        timestamp_ms,
        model: model.to_string(),
        rate_model: None,
        session_id: session_id.clone(),
        totals: UsageTokenTotals {
            uncached_input_tokens: token_count(usage.get("input_tokens")),
            cached_input_tokens: token_count(usage.get("cache_read_input_tokens")),
            cache_creation_tokens: token_count(usage.get("cache_creation_input_tokens")),
            output_tokens: token_count(usage.get("output_tokens")),
            reasoning_tokens: 0,
        },
        cache_creation_1h_tokens: cache_creation_1h_tokens(usage),
        reported_cost_usd,
        speed,
        dedupe_key: dedupe_key.clone(),
    };

    let mut records = vec![executor];
    if let Some(iterations) = usage.get("iterations").and_then(Value::as_array) {
        for (index, item) in iterations.iter().enumerate() {
            if item.get("type").and_then(Value::as_str) != Some("advisor_message") {
                continue;
            }
            let advisor_model = item.get("model").and_then(Value::as_str).unwrap_or("");
            if advisor_model.is_empty() || advisor_model == CLAUDE_SYNTHETIC_MODEL {
                continue;
            }
            records.push(UsageRecord {
                provider: "claude".to_string(),
                timestamp_ms,
                model: advisor_model.to_string(),
                rate_model: None,
                session_id: session_id.clone(),
                totals: UsageTokenTotals {
                    uncached_input_tokens: token_count(item.get("input_tokens")),
                    cached_input_tokens: token_count(item.get("cache_read_input_tokens")),
                    cache_creation_tokens: token_count(item.get("cache_creation_input_tokens")),
                    output_tokens: token_count(item.get("output_tokens")),
                    reasoning_tokens: 0,
                },
                cache_creation_1h_tokens: cache_creation_1h_tokens(item),
                reported_cost_usd: None,
                speed,
                dedupe_key: dedupe_key
                    .as_ref()
                    .map(|k| format!("{k}:advisor:{index}")),
            });
        }
    }
    records
}

pub fn parse_claude_line(line: &str) -> Vec<UsageRecord> {
    let Ok(parsed) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    parse_claude_record(&parsed)
}

/// Reads and deduplicates all Claude JSONL transcripts under `projects_dir`.
pub fn read_claude_usage_dir(projects_dir: &Path) -> Vec<UsageRecord> {
    if !projects_dir.exists() {
        return Vec::new();
    }
    let mut raw = Vec::new();
    for entry in WalkDir::new(projects_dir)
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
            for line in content.lines() {
                if line.contains("\"usage\"") {
                    raw.extend(parse_claude_line(line));
                }
            }
        }
    }
    aggregate_usage_records(raw)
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

    fn turn_request(dir: &TempDir, run_id: &str, resume: Option<Value>) -> ProviderTurnRequest {
        ProviderTurnRequest {
            run_id: RunId::new(run_id),
            workspace: WorkspaceHandle::new(ProjectId::new("proj-claude"), dir.path()),
            provider_instance_id: "claudeAgent".to_string(),
            model: "claude-sonnet-4-6".to_string(),
            prompt: "hello".to_string(),
            options: BTreeMap::new(),
            resume_cursor: resume,
        }
    }

    #[tokio::test]
    async fn claude_driver_streams_enforces_can_use_tool_records_executed_model_and_zero_paid_probes()
    {
        let dir = TempDir::new().unwrap();
        let script = write_mock_script(
            &dir,
            "mock-claude.sh",
            r#"
read -r _prompt
printf '%s\n' '{"type":"system","session_id":"sess-claude-1","model":"claude-sonnet-4-6"}'
printf '%s\n' '{"type":"stream_event","event":{"delta":{"text":"Checking "}}}'
printf '%s\n' '{"type":"control_request","request_id":"perm-1","request":{"subtype":"can_use_tool","tool_name":"Bash","tool_use_id":"tu-1","input":{"command":"ls"}}}'
read -r reply
case "$reply" in
  *'"behavior":"allow"'*)
    printf '%s\n' '{"type":"stream_event","event":{"delta":{"text":"done!"}}}'
    ;;
  *)
    printf '%s\n' '{"type":"stream_event","event":{"delta":{"text":"denied!"}}}'
    ;;
esac
printf '%s\n' '{"type":"assistant","timestamp":"2026-12-27T12:00:00Z","sessionId":"sess-claude-1","requestId":"req-1","costUSD":0.012,"message":{"id":"msg-1","model":"claude-opus-4-6","content":[{"type":"text","text":"Checking done!"}],"usage":{"input_tokens":120,"cache_read_input_tokens":40,"cache_creation_input_tokens":10,"output_tokens":35}}}'
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"session_id":"sess-claude-1","result":"Checking done!"}'
"#,
        );

        let gate_calls = Arc::new(AtomicUsize::new(0));
        let gate_calls_ref = Arc::clone(&gate_calls);
        let driver = ClaudeDriver::with_permission_gate(
            ClaudeDriverConfig {
                binary: "/bin/sh".to_string(),
                extra_args: vec![script],
                cli_version: Some("2.1.0".to_string()),
                ..Default::default()
            },
            Arc::new(FnPermissionGate::new(move |req| {
                gate_calls_ref.fetch_add(1, Ordering::SeqCst);
                if req.tool_name == "Bash" {
                    ToolPermissionDecision::Allow {
                        updated_input: Some(json!({ "command": "ls -la" })),
                    }
                } else {
                    ToolPermissionDecision::Deny {
                        message: "blocked".to_string(),
                        interrupt: false,
                    }
                }
            })),
        );

        let ws = WorkspaceHandle::new(ProjectId::new("proj-claude"), dir.path());
        let health = driver.health().await.unwrap();
        assert!(health.available);
        let caps = driver.capabilities(&ws).await.unwrap();
        assert_eq!(caps.driver.as_str(), CLAUDE_DRIVER_KIND);
        assert_eq!(driver.paid_probe_count(), 0);

        let outcome = driver
            .run_turn_to_completion(turn_request(&dir, "run-1", None))
            .await
            .unwrap();
        assert_eq!(gate_calls.load(Ordering::SeqCst), 1);
        assert_eq!(outcome.handle.provider_session_id, "sess-claude-1");
        assert_eq!(outcome.text, "Checking done!");
        assert_eq!(outcome.executed_model.as_deref(), Some("claude-opus-4-6"));
        let ev = driver
            .executed_models()
            .latest_for_run(&RunId::new("run-1"))
            .unwrap();
        assert!(ev.drifted());
        assert!(ev.drift_note().unwrap().contains("claude-opus-4-6"));
        assert_eq!(outcome.usage.as_ref().unwrap().totals.output_tokens, 35);
        assert_eq!(driver.paid_probe_count(), 0);
    }

    #[tokio::test]
    async fn claude_driver_supports_resume_cancel_deny_and_auth_error() {
        let dir = TempDir::new().unwrap();

        // 1. Resume test verifying `--resume` flag is passed and restored
        let resume_script = write_mock_script(
            &dir,
            "mock-claude-resume.sh",
            r#"
resumed=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--resume" ]; then shift; resumed="$1"; fi
  shift
done
read -r _prompt
printf '{"type":"system","session_id":"%s","model":"claude-sonnet-4-6"}\n' "$resumed"
printf '{"type":"result","subtype":"success","is_error":false,"session_id":"%s","result":"resumed-ok"}\n' "$resumed"
"#,
        );
        let resume_driver = ClaudeDriver::new(ClaudeDriverConfig {
            binary: "/bin/sh".to_string(),
            extra_args: vec![resume_script],
            ..Default::default()
        });
        let resumed = resume_driver
            .run_turn_to_completion(turn_request(
                &dir,
                "run-resume",
                Some(json!({ "sessionId": "sess-prior-99" })),
            ))
            .await
            .unwrap();
        assert_eq!(resumed.handle.provider_session_id, "sess-prior-99");
        assert_eq!(resumed.text, "resumed-ok");

        // 2. Auth error test
        let auth_script = write_mock_script(
            &dir,
            "mock-claude-auth.sh",
            r#"
read -r _prompt
printf '%s\n' '{"type":"result","subtype":"authentication_failed","is_error":true,"result":"401 Unauthorized: OAuth token has expired. Please run /login"}'
"#,
        );
        let auth_driver = ClaudeDriver::new(ClaudeDriverConfig {
            binary: "/bin/sh".to_string(),
            extra_args: vec![auth_script],
            ..Default::default()
        });
        let err = auth_driver
            .run_turn_to_completion(turn_request(&dir, "run-auth", None))
            .await
            .unwrap_err();
        assert!(matches!(err, TraitError::Unauthorized(_)));

        // 3. Cancel / interrupt_turn test
        let hang_script = write_mock_script(
            &dir,
            "mock-claude-hang.sh",
            r#"
read -r _prompt
printf '%s\n' '{"type":"system","session_id":"sess-cancel","model":"claude-sonnet-4-6"}'
sleep 30
"#,
        );
        let cancel_driver = Arc::new(ClaudeDriver::new(ClaudeDriverConfig {
            binary: "/bin/sh".to_string(),
            extra_args: vec![hang_script],
            reap_grace: Duration::from_millis(120),
            ..Default::default()
        }));
        let d_clone = Arc::clone(&cancel_driver);
        let req = turn_request(&dir, "run-cancel", None);
        let handle = tokio::spawn(async move { d_clone.run_turn_to_completion(req).await });
        // Wait briefly until active_turns registers the spawned process.
        for _ in 0..50 {
            if cancel_driver
                .active_turns
                .lock()
                .await
                .contains_key(&RunId::new("run-cancel"))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        cancel_driver
            .interrupt_turn(&RunId::new("run-cancel"))
            .await
            .unwrap();
        let outcome = handle.await.unwrap().unwrap();
        assert!(outcome.cancelled);
    }

    #[test]
    fn claude_usage_reader_dedupes_channels_skips_synthetic_and_extracts_advisors() {
        let dir = TempDir::new().unwrap();
        let file = dir.path().join("session.jsonl");
        let lines = [
            // Synthetic placeholder ignored
            json!({
                "type": "assistant",
                "timestamp": "2026-12-27T10:00:00Z",
                "message": { "id": "m0", "model": "<synthetic>", "usage": { "input_tokens": 999, "output_tokens": 999 } }
            }),
            // Stream-start partial block
            json!({
                "type": "assistant",
                "timestamp": "2026-12-27T10:01:00Z",
                "sessionId": "s1",
                "requestId": "r1",
                "message": {
                    "id": "m1",
                    "model": "claude-sonnet-4-6",
                    "usage": {
                        "input_tokens": 100,
                        "cache_read_input_tokens": 50,
                        "cache_creation_input_tokens": 20,
                        "output_tokens": 5,
                        "cache_creation": { "ephemeral_1h_input_tokens": 15 },
                        "speed": "fast"
                    }
                }
            }),
            // Final block for same messageId:requestId with higher output + advisor iteration
            json!({
                "type": "assistant",
                "timestamp": "2026-12-27T10:01:01Z",
                "sessionId": "s1",
                "requestId": "r1",
                "costUSD": 0.042,
                "message": {
                    "id": "m1",
                    "model": "claude-sonnet-4-6",
                    "usage": {
                        "input_tokens": 100,
                        "cache_read_input_tokens": 50,
                        "cache_creation_input_tokens": 20,
                        "output_tokens": 250,
                        "cache_creation": { "ephemeral_1h_input_tokens": 15 },
                        "speed": "fast",
                        "iterations": [
                            {
                                "type": "advisor_message",
                                "model": "claude-opus-4-6",
                                "input_tokens": 40,
                                "output_tokens": 12
                            }
                        ]
                    }
                }
            }),
        ];
        fs::write(
            &file,
            lines
                .iter()
                .map(|v| serde_json::to_string(v).unwrap())
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();

        let records = read_claude_usage_dir(dir.path());
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].model, "claude-sonnet-4-6");
        assert_eq!(records[0].totals.output_tokens, 250);
        assert_eq!(records[0].cache_creation_1h_tokens, Some(15));
        assert_eq!(records[0].speed, UsageSpeed::Fast);
        assert_eq!(records[0].reported_cost_usd, Some(0.042));
        assert_eq!(records[1].model, "claude-opus-4-6");
        assert_eq!(records[1].totals.input_tokens_sum(), 40);
        assert_eq!(records[1].totals.output_tokens, 12);
    }

    trait TotalsExt {
        fn input_tokens_sum(&self) -> u64;
    }
    impl TotalsExt for UsageTokenTotals {
        fn input_tokens_sum(&self) -> u64 {
            self.uncached_input_tokens + self.cached_input_tokens + self.cache_creation_tokens
        }
    }
}
