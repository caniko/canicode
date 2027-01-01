#![forbid(unsafe_code)]

//! Pi (`pi`) stdio JSONL RPC driver plus both Pi and OhMyPi (`omp`) transcript usage readers.
//!
//! Protocol:
//! - Spawns `pi --mode rpc` (plus `--session <path>` when resuming) in an isolated process group.
//! - Uses LF-only framing preserving U+2028/U+2029 verbatim (`JsonLineFramer`).
//! - Routes interactive `extension_ui_request` prompts through [`PermissionGate`].
//! - Sends `{"type":"abort"}` and reaps the process group on cancellation.
//! - Resolves `<provider>/<modelId>` slugs and captures `responseModel ?? model` as `executedModel`.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use canicode_protocol::primitives::ProviderDriverKind;
use serde_json::{Value, json};
use tokio::sync::Mutex as AsyncMutex;
use walkdir::WalkDir;

use crate::providers::claude::which_in_path;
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

pub const PI_DRIVER_KIND: &str = "pi";

#[derive(Clone, Debug)]
pub struct PiDriverConfig {
    pub binary: String,
    pub extra_args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub advertised_models: Vec<String>,
    pub cli_version: Option<String>,
    pub reap_grace: Duration,
}

impl Default for PiDriverConfig {
    fn default() -> Self {
        Self {
            binary: "pi".to_string(),
            extra_args: vec!["--mode".to_string(), "rpc".to_string()],
            env: BTreeMap::new(),
            advertised_models: vec![
                "anthropic/claude-sonnet-4-6".to_string(),
                "openai/gpt-6.2-sol".to_string(),
            ],
            cli_version: None,
            reap_grace: DEFAULT_REAP_GRACE,
        }
    }
}

/// Resolves a `<provider>/<modelId>` Pi model slug, matching `packages/provider-pi/src/server/rpc.ts`.
pub fn resolve_pi_model_slug(slug: &str, reported_models: &[Value]) -> Option<(String, String)> {
    for entry in reported_models {
        if let (Some(provider), Some(id)) = (
            entry.get("provider").and_then(Value::as_str),
            entry.get("id").and_then(Value::as_str),
        ) && format!("{provider}/{id}") == slug
        {
            return Some((provider.to_string(), id.to_string()));
        }
    }
    let sep = slug.find('/')?;
    if sep == 0 || sep + 1 >= slug.len() {
        return None;
    }
    Some((slug[..sep].to_string(), slug[sep + 1..].to_string()))
}

struct ActivePiTurn {
    session: Arc<StdioJsonSession>,
    cancelled: bool,
}

pub struct PiDriver {
    config: PiDriverConfig,
    permission_gate: Arc<dyn PermissionGate>,
    executed_models: ExecutedModelRecorder,
    paid_probes: PaidProbeGuard,
    trace: Arc<RedactedTraceBuffer>,
    active_turns: Arc<AsyncMutex<HashMap<RunId, ActivePiTurn>>>,
    outcomes: Arc<AsyncMutex<HashMap<RunId, TurnExecutionOutcome>>>,
}

impl PiDriver {
    pub fn new(config: PiDriverConfig) -> Self {
        Self::with_permission_gate(config, Arc::new(AllowAllPermissionGate))
    }

    pub fn with_permission_gate(
        config: PiDriverConfig,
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
        if let Some(session_file) = request
            .resume_cursor
            .as_ref()
            .and_then(|c| c.get("sessionFile").or_else(|| c.get("sessionId")))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            args.push("--session".to_string());
            args.push(session_file.to_string());
        }
        args
    }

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
            .map_err(|e| TraitError::Unavailable(format!("failed to spawn pi: {e}")))?,
        );

        let mut session_id = request
            .resume_cursor
            .as_ref()
            .and_then(|c| c.get("sessionId").or_else(|| c.get("sessionFile")))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("pi-session-{}", request.run_id));

        self.active_turns.lock().await.insert(
            request.run_id.clone(),
            ActivePiTurn {
                session: Arc::clone(&session),
                cancelled: false,
            },
        );

        // Select model if `<provider>/<model>` slug is given.
        if let Some((provider, model_id)) = resolve_pi_model_slug(&request.model, &[]) {
            let _ = session
                .send_json(&json!({
                    "id": "set-model",
                    "type": "set_model",
                    "provider": provider,
                    "modelId": model_id,
                }))
                .await;
        }

        if let Err(err) = session
            .send_json(&json!({
                "id": "prompt-1",
                "type": "prompt",
                "message": request.prompt,
            }))
            .await
        {
            let _ = session.terminate_and_reap(self.config.reap_grace).await;
            self.active_turns.lock().await.remove(&request.run_id);
            return Err(TraitError::Internal(format!(
                "failed sending prompt to pi: {err}"
            )));
        }

        let mut events = Vec::new();
        let mut full_text = String::new();
        let mut executed_model: Option<String> = None;
        let mut observed_usage: Option<UsageRecord> = None;
        let mut auth_failure: Option<String> = None;
        let mut cancelled = false;

        loop {
            let Some(frame) = (match session.next_json().await {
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
                    return Err(TraitError::Internal(format!("pi stream read error: {err}")));
                }
            }) else {
                break;
            };

            let kind = frame.get("type").and_then(Value::as_str).unwrap_or("");
            match kind {
                "session" => {
                    if let Some(id) = frame.get("id").and_then(Value::as_str)
                        && !id.is_empty()
                    {
                        session_id = id.to_string();
                    }
                    events.push(DriverStreamEvent::SessionStarted {
                        provider_session_id: session_id.clone(),
                        model: Some(request.model.clone()),
                    });
                }
                "response" => {
                    if frame.get("success").and_then(Value::as_bool) == Some(false) {
                        let msg = frame
                            .get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("pi command failed");
                        if is_auth_error_text(msg) {
                            auth_failure = Some(msg.to_string());
                            events.push(DriverStreamEvent::AuthError {
                                message: msg.to_string(),
                            });
                            break;
                        }
                    }
                }
                "message_update" => {
                    let delta = frame
                        .pointer("/assistantMessageEvent/delta")
                        .or_else(|| frame.get("delta"))
                        .and_then(Value::as_str);
                    if let Some(text) = delta {
                        full_text.push_str(text);
                        events.push(DriverStreamEvent::TextDelta {
                            text: text.to_string(),
                        });
                    }
                }
                "tool_execution_start" => {
                    let tool_name = frame
                        .get("toolName")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                        .to_string();
                    let input = frame.get("args").cloned().unwrap_or(Value::Null);
                    events.push(DriverStreamEvent::ToolCall { tool_name, input });
                }
                "extension_ui_request" => {
                    let req_id = frame
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("ui-0")
                        .to_string();
                    let tool_name = frame
                        .get("title")
                        .or_else(|| frame.get("toolName"))
                        .and_then(Value::as_str)
                        .unwrap_or("extension_ui")
                        .to_string();
                    let decision = self
                        .permission_gate
                        .can_use_tool(ToolPermissionRequest {
                            run_id: request.run_id.clone(),
                            tool_name: tool_name.clone(),
                            input: frame.clone(),
                            call_id: Some(req_id.clone()),
                            reason: frame
                                .get("message")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned),
                        })
                        .await;
                    let (reply, allowed, msg) = match decision {
                        ToolPermissionDecision::Allow { .. } => (
                            json!({
                                "type": "extension_ui_response",
                                "id": req_id,
                                "confirmed": true,
                                "cancelled": false,
                            }),
                            true,
                            None,
                        ),
                        ToolPermissionDecision::Deny { message, .. } => (
                            json!({
                                "type": "extension_ui_response",
                                "id": req_id,
                                "confirmed": false,
                                "cancelled": true,
                                "message": message,
                            }),
                            false,
                            Some(message),
                        ),
                    };
                    events.push(DriverStreamEvent::PermissionResolved {
                        tool_name,
                        allowed,
                        message: msg,
                    });
                    let _ = session.send_json(&reply).await;
                }
                "turn_end" | "message_end" => {
                    let msg = frame.get("message").unwrap_or(&frame);
                    let provider = msg.get("provider").and_then(Value::as_str);
                    let resp_model = msg
                        .get("responseModel")
                        .or_else(|| msg.get("model"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty());
                    if let Some(m) = resp_model {
                        let qualified = match provider {
                            Some(p) if !m.contains('/') => format!("{p}/{m}"),
                            _ => m.to_string(),
                        };
                        executed_model = Some(qualified.clone());
                        self.executed_models.record(
                            request.run_id.clone(),
                            PI_DRIVER_KIND,
                            session_id.clone(),
                            None,
                            request.model.clone(),
                            qualified.clone(),
                            kind,
                        );
                        events.push(DriverStreamEvent::ModelExecuted {
                            executed_model: qualified,
                            source: kind.to_string(),
                        });
                    }
                    if let Some(err_msg) = msg.get("errorMessage").and_then(Value::as_str)
                        && is_auth_error_text(err_msg)
                    {
                        auth_failure = Some(err_msg.to_string());
                        events.push(DriverStreamEvent::AuthError {
                            message: err_msg.to_string(),
                        });
                        break;
                    }
                    let mut scan = PiScanState {
                        session_id: session_id.clone(),
                    };
                    let wrapped = json!({
                        "type": "message",
                        "id": frame.get("id").and_then(Value::as_str).unwrap_or("turn-msg"),
                        "timestamp": frame.get("timestamp").and_then(Value::as_str).unwrap_or("2026-12-27T00:00:00Z"),
                        "message": msg,
                    });
                    if let Some(rec) = parse_pi_record(&wrapped, &mut scan, "pi").into_iter().next() {
                        events.push(DriverStreamEvent::UsageObserved { usage: rec.clone() });
                        observed_usage = Some(rec);
                    }
                }
                "agent_end" => {
                    let stop_reason = frame
                        .get("stopReason")
                        .and_then(Value::as_str)
                        .unwrap_or("completed");
                    if stop_reason == "aborted" || stop_reason == "cancelled" {
                        cancelled = true;
                        events.push(DriverStreamEvent::TurnCancelled {
                            reason: stop_reason.to_string(),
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
                    break;
                }
                "error" => {
                    let msg = frame
                        .get("message")
                        .or_else(|| frame.get("error"))
                        .and_then(Value::as_str)
                        .unwrap_or("pi error");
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
impl ProviderRuntime for PiDriver {
    fn driver_kind(&self) -> ProviderDriverKind {
        ProviderDriverKind::new(PI_DRIVER_KIND).expect("valid pi driver slug")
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
                    "no active pi turn for run {run_id}"
                )));
            };
            entry.cancelled = true;
            Arc::clone(&entry.session)
        };
        let _ = session.send_json(&json!({ "type": "abort" })).await;
        let _ = session.terminate_and_reap(self.config.reap_grace).await;
        Ok(())
    }

    async fn capabilities(
        &self,
        _workspace: &WorkspaceHandle,
    ) -> Result<ProviderCapabilitiesSnapshot, TraitError> {
        let mut metadata = BTreeMap::new();
        metadata.insert("protocol".to_string(), json!("stdio_jsonl_rpc"));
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
                Some(format!("Pi binary '{}' not found", self.config.binary))
            },
        })
    }
}

// ---------------------------------------------------------------------------
// Pi & OhMyPi (`omp`) transcript usage readers
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default)]
pub struct PiScanState {
    pub session_id: String,
}

fn parse_pi_record(parsed: &Value, state: &mut PiScanState, provider_label: &str) -> Vec<UsageRecord> {
    let entry_type = parsed.get("type").and_then(Value::as_str).unwrap_or("");
    if entry_type == "session" {
        if let Some(id) = parsed
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            state.session_id = id.to_string();
        }
        return Vec::new();
    }

    let Some(entry_id) = parsed
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return Vec::new();
    };
    let Some(timestamp_str) = parsed.get("timestamp").and_then(Value::as_str) else {
        return Vec::new();
    };
    let Some(timestamp_ms) = parse_timestamp_ms(parsed.get("timestamp")) else {
        return Vec::new();
    };

    let source = match entry_type {
        "message" => {
            let Some(msg) = parsed.get("message").filter(|v| v.is_object()) else {
                return Vec::new();
            };
            let role = msg.get("role").and_then(Value::as_str).unwrap_or("");
            if role != "assistant" && role != "toolResult" {
                return Vec::new();
            }
            msg
        }
        "usage" | "compaction" | "branch_summary" => parsed,
        _ => return Vec::new(),
    };

    let Some(usage) = source.get("usage").filter(|v| v.is_object()) else {
        return Vec::new();
    };

    let rate_model = source
        .get("responseModel")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            source
                .get("model")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        })
        .map(ToOwned::to_owned);

    let model = match (
        source
            .get("provider")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
        rate_model.as_deref(),
    ) {
        (Some(p), Some(rm)) => format!("{p}/{rm}"),
        _ => "Tools/summaries".to_string(),
    };

    let output_tokens = token_count(usage.get("output"));
    let totals = UsageTokenTotals {
        uncached_input_tokens: token_count(usage.get("input")),
        cached_input_tokens: token_count(usage.get("cacheRead")),
        cache_creation_tokens: token_count(usage.get("cacheWrite")),
        output_tokens,
        reasoning_tokens: output_tokens.min(token_count(usage.get("reasoning"))),
    };

    let reported_cost_usd = usage
        .pointer("/cost/total")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v > 0.0);

    if totals.total_tokens() == 0 && reported_cost_usd.is_none() {
        return Vec::new();
    }

    let dedupe_key = serde_json::to_string(&json!(["pi", entry_id, timestamp_str, &model])).ok();
    vec![UsageRecord {
        provider: provider_label.to_string(),
        timestamp_ms,
        model,
        rate_model,
        session_id: state.session_id.clone(),
        totals,
        cache_creation_1h_tokens: None,
        reported_cost_usd,
        speed: UsageSpeed::Standard,
        dedupe_key,
    }]
}

pub fn parse_pi_line(line: &str, state: &mut PiScanState) -> Vec<UsageRecord> {
    let Ok(parsed) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    parse_pi_record(&parsed, state, "pi")
}

/// OhMyPi (`omp`) uses Pi's JSONL transcript schema under `~/.omp/agent/sessions`.
pub fn parse_omp_line(line: &str, state: &mut PiScanState) -> Vec<UsageRecord> {
    let Ok(parsed) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    parse_pi_record(&parsed, state, "omp")
}

fn read_pi_family_usage_dir(sessions_dir: &Path, provider_label: &str) -> Vec<UsageRecord> {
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
            let mut state = PiScanState::default();
            for line in content.lines() {
                if line.contains("\"usage\"") || line.contains("\"session\"") {
                    if let Ok(parsed) = serde_json::from_str::<Value>(line) {
                        records.extend(parse_pi_record(&parsed, &mut state, provider_label));
                    }
                }
            }
        }
    }
    aggregate_usage_records(records)
}

pub fn read_pi_usage_dir(sessions_dir: &Path) -> Vec<UsageRecord> {
    read_pi_family_usage_dir(sessions_dir, "pi")
}

pub fn read_omp_usage_dir(sessions_dir: &Path) -> Vec<UsageRecord> {
    read_pi_family_usage_dir(sessions_dir, "omp")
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

    fn pi_req(dir: &TempDir, run_id: &str, resume: Option<Value>) -> ProviderTurnRequest {
        ProviderTurnRequest {
            run_id: RunId::new(run_id),
            workspace: WorkspaceHandle::new(ProjectId::new("proj-pi"), dir.path()),
            provider_instance_id: "pi".to_string(),
            model: "anthropic/claude-sonnet-4-6".to_string(),
            prompt: "hello pi".to_string(),
            options: BTreeMap::new(),
            resume_cursor: resume,
        }
    }

    #[tokio::test]
    async fn pi_driver_streams_handles_permissions_records_executed_model_and_zero_paid_probes() {
        let dir = TempDir::new().unwrap();
        let script = write_mock_script(
            &dir,
            "mock-pi.sh",
            r#"
read -r _set_model
read -r _prompt
printf '%s\n' '{"type":"session","id":"pi-sess-1"}'
printf '%s\n' '{"type":"message_update","assistantMessageEvent":{"delta":"Working "}}'
printf '%s\n' '{"type":"extension_ui_request","id":"ui-1","title":"RunShell","message":"Allow bash?"}'
read -r ui_reply
case "$ui_reply" in
  *'"confirmed":true'*)
    printf '%s\n' '{"type":"message_update","assistantMessageEvent":{"delta":"ok!"}}'
    ;;
  *)
    printf '%s\n' '{"type":"message_update","assistantMessageEvent":{"delta":"blocked"}}'
    ;;
esac
printf '%s\n' '{"type":"turn_end","id":"turn-1","timestamp":"2026-12-27T11:00:00Z","message":{"role":"assistant","provider":"anthropic","model":"claude-sonnet-4-6","responseModel":"claude-sonnet-4-6-202612","usage":{"input":80,"cacheRead":20,"cacheWrite":5,"output":30,"reasoning":8,"cost":{"total":0.009}}}}'
printf '%s\n' '{"type":"agent_end","stopReason":"completed"}'
"#,
        );

        let gate_hits = Arc::new(AtomicUsize::new(0));
        let gate_hits_ref = Arc::clone(&gate_hits);
        let driver = PiDriver::with_permission_gate(
            PiDriverConfig {
                binary: "/bin/sh".to_string(),
                extra_args: vec![script],
                cli_version: Some("0.32.0".to_string()),
                ..Default::default()
            },
            Arc::new(FnPermissionGate::new(move |_| {
                gate_hits_ref.fetch_add(1, Ordering::SeqCst);
                ToolPermissionDecision::Allow {
                    updated_input: None,
                }
            })),
        );

        let ws = WorkspaceHandle::new(ProjectId::new("proj-pi"), dir.path());
        assert!(driver.health().await.unwrap().available);
        assert_eq!(
            driver.capabilities(&ws).await.unwrap().driver.as_str(),
            PI_DRIVER_KIND
        );
        assert_eq!(driver.paid_probe_count(), 0);

        let outcome = driver
            .run_turn_to_completion(pi_req(&dir, "run-pi-1", None))
            .await
            .unwrap();
        assert_eq!(gate_hits.load(Ordering::SeqCst), 1);
        assert_eq!(outcome.handle.provider_session_id, "pi-sess-1");
        assert_eq!(outcome.text, "Working ok!");
        assert_eq!(
            outcome.executed_model.as_deref(),
            Some("anthropic/claude-sonnet-4-6-202612")
        );
        assert_eq!(outcome.usage.as_ref().unwrap().totals.output_tokens, 30);
        assert_eq!(driver.paid_probe_count(), 0);
    }

    #[tokio::test]
    async fn pi_driver_supports_resume_cancel_and_auth_error() {
        let dir = TempDir::new().unwrap();

        // 1. Resume passes --session
        let resume_script = write_mock_script(
            &dir,
            "mock-pi-resume.sh",
            r#"
sess=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--session" ]; then shift; sess="$1"; fi
  shift
done
read -r _set_model
read -r _prompt
printf '{"type":"session","id":"%s"}\n' "$sess"
printf '%s\n' '{"type":"message_update","delta":"continued"}'
printf '%s\n' '{"type":"agent_end","stopReason":"completed"}'
"#,
        );
        let d_resume = PiDriver::new(PiDriverConfig {
            binary: "/bin/sh".to_string(),
            extra_args: vec![resume_script],
            ..Default::default()
        });
        let resumed = d_resume
            .run_turn_to_completion(pi_req(
                &dir,
                "run-pi-r",
                Some(json!({ "sessionFile": "pi-sess-42" })),
            ))
            .await
            .unwrap();
        assert_eq!(resumed.handle.provider_session_id, "pi-sess-42");
        assert_eq!(resumed.text, "continued");

        // 2. Auth error
        let auth_script = write_mock_script(
            &dir,
            "mock-pi-auth.sh",
            r#"
read -r _set_model
read -r _prompt
printf '%s\n' '{"type":"response","id":"prompt-1","success":false,"error":"No API key configured for provider anthropic"}'
"#,
        );
        let d_auth = PiDriver::new(PiDriverConfig {
            binary: "/bin/sh".to_string(),
            extra_args: vec![auth_script],
            ..Default::default()
        });
        let err = d_auth
            .run_turn_to_completion(pi_req(&dir, "run-pi-auth", None))
            .await
            .unwrap_err();
        assert!(matches!(err, TraitError::Unauthorized(_)));

        // 3. Cancel
        let hang_script = write_mock_script(
            &dir,
            "mock-pi-hang.sh",
            r#"
read -r _set_model
read -r _prompt
printf '%s\n' '{"type":"session","id":"pi-sess-hang"}'
sleep 30
"#,
        );
        let d_cancel = Arc::new(PiDriver::new(PiDriverConfig {
            binary: "/bin/sh".to_string(),
            extra_args: vec![hang_script],
            reap_grace: Duration::from_millis(120),
            ..Default::default()
        }));
        let d_clone = Arc::clone(&d_cancel);
        let req = pi_req(&dir, "run-pi-cancel", None);
        let task = tokio::spawn(async move { d_clone.run_turn_to_completion(req).await });
        for _ in 0..50 {
            if d_cancel
                .active_turns
                .lock()
                .await
                .contains_key(&RunId::new("run-pi-cancel"))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        d_cancel
            .interrupt_turn(&RunId::new("run-pi-cancel"))
            .await
            .unwrap();
        let outcome = task.await.unwrap().unwrap();
        assert!(outcome.cancelled);
    }

    #[test]
    fn pi_and_omp_usage_readers_parse_messages_clamp_reasoning_and_tag_provider() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("sess.jsonl");
        let lines = [
            json!({ "type": "session", "id": "s-pi-9" }),
            json!({
                "type": "message",
                "id": "e1",
                "timestamp": "2026-12-27T12:00:00Z",
                "message": {
                    "role": "assistant",
                    "provider": "openai-codex",
                    "model": "gpt-6.3-astra",
                    "responseModel": "gpt-6.3-astra-2026",
                    "usage": { "input": 100, "cacheRead": 50, "cacheWrite": 10, "output": 20, "reasoning": 99, "cost": { "total": 0.0 } }
                }
            }),
            json!({
                "type": "compaction",
                "id": "e2",
                "timestamp": "2026-12-27T12:01:00Z",
                "usage": { "input": 30, "output": 10, "cost": { "total": 0.002 } }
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

        let pi_records = read_pi_usage_dir(dir.path());
        assert_eq!(pi_records.len(), 2);
        assert_eq!(pi_records[0].provider, "pi");
        assert_eq!(pi_records[0].model, "openai-codex/gpt-6.3-astra-2026");
        assert_eq!(pi_records[0].totals.reasoning_tokens, 20); // clamped to output
        assert_eq!(pi_records[0].reported_cost_usd, None); // zero cost omitted
        assert_eq!(pi_records[1].model, "Tools/summaries");
        assert_eq!(pi_records[1].reported_cost_usd, Some(0.002));

        let omp_records = read_omp_usage_dir(dir.path());
        assert_eq!(omp_records.len(), 2);
        assert!(omp_records.iter().all(|r| r.provider == "omp"));
    }
}
