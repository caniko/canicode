//! Managed sessions only. Neither ACP nor the workspace chooses the upstream, profile or grant.
mod job;
pub use job::Job;
mod transport;
pub(crate) use transport::{Open, Sessions, Turn};
pub use transport::terminal;

use crate::contracts::canicode_policy::{EffortLevel, Role, authorize_effort};
use crate::provider::acp::recovery::Authority;
use crate::provider::acp::{OmpAcpSupport, Phase, PhaseBudget};
use crate::provider::acp::output::{Hints, VisualPreferences, Worker};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

type Check<T> = Result<T, &'static str>;

const ABSOLUTE_HARD_INPUT_TOKENS: u64 = 272_000;
const ABSOLUTE_SOFT_INPUT_TOKENS: u64 = 210_000;

struct InputBudget {
    hard_tokens: u64,
    soft_tokens: u64,
    output_reserve: u64,
    checkpoint_reserve: u64,
}

impl Default for InputBudget {
    fn default() -> Self {
        Self {
            hard_tokens: ABSOLUTE_HARD_INPUT_TOKENS,
            soft_tokens: ABSOLUTE_SOFT_INPUT_TOKENS,
            output_reserve: 0,
            checkpoint_reserve: 8192,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Profile {
    binary: String,
    version: String,
    runtime_mode: String,
    approvals: BTreeMap<String, String>,
    model: String,
    effort: String,
    allowed_efforts: Vec<String>,
    windows: Vec<String>,
    batch: bool,
    configuration_update: bool,
    developer: String,
    cache_key: String,
    route_max_input: u64,
    context_window: u64,
    reserved_output: u64,
    tools: Vec<String>,
    worker: Option<Worker>,
    visual_preferences: Option<VisualPreferences>,
    #[serde(skip)]
    role: Option<Role>,
    #[serde(skip)]
    phase_budget: PhaseBudget,
    #[serde(skip)]
    input_budget: InputBudget,
}

impl Profile {
    pub fn verify(&self, binary: &str, mode: &str) -> Check<()> {
        OmpAcpSupport::check_mode(mode, &self.runtime_mode)?;
        if !std::path::Path::new(binary).is_absolute() || binary != self.binary || self.version.trim().is_empty()
            || self.model.is_empty() || self.developer.trim().is_empty() || self.cache_key.trim().is_empty()
            || self.reserved_output == 0 || self.context_window <= self.reserved_output || self.route_max_input == 0
            || !self.allowed_efforts.contains(&self.effort) || self.allowed_efforts.iter().any(|e| !matches!(e.as_str(), "low" | "medium" | "high" | "xhigh"))
            || self.windows.iter().any(|w| !matches!(w.as_str(), "2h" | "8h"))
            || self.approvals.is_empty() || self.approvals.values().any(|v| !matches!(v.as_str(), "allow" | "ask" | "deny"))
            || (mode == "approval-required" && self.approvals.values().any(|v| v == "allow"))
            || self.tools.iter().any(|t| self.tool_forbidden(t) || !self.approvals.contains_key(t)) {
            return Err("UNVERIFIED_ROUTE");
        }
        Ok(())
    }

    pub fn session_config(&self) -> Check<Value> {
        self.verify(&self.binary, &self.runtime_mode)?;
        let mut approval = self.approvals.clone();
        approval.insert("task".into(), "deny".into());
        Ok(json!({
            "modelRoles":{"default":format!("openai/{}:{}", self.model, self.effort)},
            "defaultThinkingLevel":self.effort,
            "tier":{"openai":"default","subagent":"default"},
            "compaction":{"enabled":false},"advisor":{"enabled":false},
            "retry":{"enabled":false,"modelFallback":false,"fallbackChains":{"default":[]}},
            "task":{"maxRecursionDepth":0},"tools":{"approval":approval}
        }))
    }

    fn tool_forbidden(&self, name: &str) -> bool {
        if name == T3_DELEGATE {
            return self.worker.is_some()
                || !matches!(self.role, Some(Role::Main | Role::Coordinator))
                || !self.approvals.get(name).is_some_and(|approval| matches!(approval.as_str(), "ask" | "allow"));
        }
        forbidden(name)
    }

    fn permits_tool(&self, name: &str) -> bool {
        !self.tool_forbidden(name) && self.tools.iter().any(|t| t == name)
            && self.approvals.get(name).is_some_and(|approval| matches!(approval.as_str(), "ask" | "allow"))
    }

    pub fn admit_call(&self, active: bool, already_answered: bool, pending_tool: bool) -> Check<()> {
        if !active || (already_answered && !pending_tool) {
            return Err("UNREGISTERED_INFERENCE");
        }
        Ok(())
    }

    pub fn admit_count(&self, phase: Phase, tokens: u64) -> Check<()> {
        let budget = &self.input_budget;
        // Route and policy caps already count input only; only the total window needs an output deduction.
        let output_reserve = self.reserved_output.max(budget.output_reserve);
        let hard = budget.hard_tokens.min(self.route_max_input).min(self.context_window.saturating_sub(output_reserve));
        let soft = budget.soft_tokens.min(hard.saturating_sub(budget.checkpoint_reserve));
        self.phase_budget.admit(phase, tokens, hard, soft)
    }

    pub fn inspect_output(&self, hints: &mut Hints, response: &Value) -> Check<Option<&'static str>> {
        if self.worker.is_none() && self.visual_preferences.is_none() { return Ok(None); }
        let output = response["output"].as_array().ok_or("INCOMPLETE_OUTPUT")?;
        if output.iter().any(|item| item["type"] == "function_call") { return Ok(None); }
        let mut text = String::new();
        for item in output.iter().filter(|item| item["type"] == "message") {
            for part in item["content"].as_array().ok_or("INCOMPLETE_OUTPUT")? {
                if part["type"] != "output_text" { return Err("UNVERIFIED_OUTPUT"); }
                let chunk = part["text"].as_str().ok_or("INCOMPLETE_OUTPUT")?;
                if text.len() + chunk.len() > 64 * 1024 {
                    return if self.worker.is_some() { Err("INVALID_WORKER_RESULT") } else { Ok(None) };
                }
                text.push_str(chunk);
            }
        }
        if let Some(worker) = &self.worker {
            worker.validate(text.as_bytes())?;
            return Ok(None);
        }
        Ok(hints.inspect(self.visual_preferences.as_ref(), &text))
    }
}

// OMP 19.4 mints mcp__<sanitized server>_<tool> for the host-injected t3-code server.
const T3_DELEGATE: &str = "mcp__t3_code_delegate_task";

fn forbidden(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name == "task" || ["delegate", "spawn", "subagent", "thread_launch", "create_threads", "run_scheduled_task"]
        .iter().any(|key| name.contains(key))
}

fn fields(value: &Value, allowed: &[&str]) -> Check<()> {
    if !value.as_object().is_some_and(|obj| obj.keys().all(|key| allowed.contains(&key.as_str()))) {
        return Err("UNAPPROVED_FIELD");
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode { Standard, Background2h, Background8h, Batch, Persistent }


#[derive(Default)]
pub struct History {
    response_id: Option<String>,
    prefix: Vec<[u8; 32]>,
    tools: Option<[u8; 32]>,
    pub effective_effort: Option<String>,
}

pub struct Request {
    body: Value,
    pub mode: Mode,
    pub effective_effort: Option<String>,
    pub digest: [u8; 32],
}

impl Request {
    /// Project only input-affecting fields from the same immutable object sent upstream.
    pub fn count_input(&self) -> Value {
        let mut count = serde_json::Map::new();
        for key in ["model", "input", "instructions", "tools", "tool_choice", "parallel_tool_calls", "previous_response_id", "reasoning", "text", "truncation"] {
            if let Some(value) = self.body.get(key) { count.insert(key.to_owned(), value.clone()); }
        }
        Value::Object(count)
    }
}

fn hash(value: &Value) -> [u8; 32] {
    let mut digest = Sha256::new();
    serde_json::to_writer(&mut digest, value).expect("hashing JSON values is infallible");
    digest.finalize().into()
}

impl History {
    pub fn compile(&self, profile: &Profile, body: Value, authority: Option<&Authority<'_>>) -> Check<Request> {
        fields(&body, &["model", "input", "reasoning", "service_tier", "background", "background_options", "stream", "store",
            "prompt_cache_key", "previous_response_id", "truncation", "tools", "tool_choice", "parallel_tool_calls", "max_output_tokens", "include", "instructions", "text", "stream_options"])?;
        if body.get("stream_options").is_some_and(|options| body["stream"] != true || options != &json!({"include_obfuscation":false}))
            || body.get("include").is_some_and(|include| include != &json!(["reasoning.encrypted_content"]))
            || ["store", "stream", "parallel_tool_calls"].iter().any(|key| body.get(key).is_some_and(|v| !v.is_boolean())) {
            return Err("UNAPPROVED_FIELD");
        }
        if body["model"] != profile.model || body["service_tier"] != "default" || body["prompt_cache_key"] != profile.cache_key {
            return Err("UNVERIFIED_ROUTE");
        }
        if body.get("truncation").is_some_and(|v| v != "disabled") || body.get("max_output_tokens").is_some_and(|v| !v.as_u64().is_some_and(|n| n > 0 && n <= profile.reserved_output)) {
            return Err("UNSAFE_LIMIT");
        }
        let persistent = body["reasoning"].get("experimental").is_some();
        let mode = if persistent {
            if body["reasoning"] != json!({"experimental":{"persistent":{"deadline":"24h"}}}) || body["tools"] != json!([{"type":"clock"}])
                || body["background"] != true || body["stream"] != false || body.get("background_options").is_some() {
                return Err("INVALID_PERSISTENT_MODE");
            }
            let auth = authority.ok_or("AUTHORIZATION_REQUIRED")?;
            authorize_effort(EffortLevel::Persistent, auth.capability, Some(auth.grant_ref), &auth.context, auth.store)?;
            Mode::Persistent
        } else {
            fields(&body["reasoning"], &["effort", "summary"])?;
            if body["reasoning"]["effort"] != profile.effort { return Err("UNAUTHORIZED_EFFORT"); }
            if let Some(tools) = body.get("tools") {
                for tool in tools.as_array().ok_or("INVALID_TOOLS")? {
                    fields(tool, &["type", "name", "description", "parameters", "strict"])?;
                    let name = tool["name"].as_str().ok_or("INVALID_TOOLS")?;
                    if tool["type"] != "function" || !profile.permits_tool(name) {
                        return Err("TOOL_DENIED");
                    }
                }
            }
            match body.get("background") {
                None | Some(Value::Bool(false)) if body.get("background_options").is_none() => Mode::Standard,
                Some(Value::Bool(true)) if body["stream"] == false => {
                    fields(&body["background_options"], &["completion_window"])?;
                    let window = body["background_options"]["completion_window"].as_str().ok_or("UNVERIFIED_WINDOW")?;
                    if !profile.windows.iter().any(|w| w == window) { return Err("UNVERIFIED_WINDOW"); }
                    match window { "2h" => Mode::Background2h, "8h" => Mode::Background8h, _ => return Err("UNVERIFIED_WINDOW") }
                }
                _ => return Err("UNVERIFIED_MODE"),
            }
        };
        let input = body["input"].as_array().filter(|a| !a.is_empty()).ok_or("MISSING_INPUT")?;
        let stored = body.get("previous_response_id").is_some();
        let offset = if stored {
            if self.response_id.is_none() || body["previous_response_id"].as_str() != self.response_id.as_deref() || body["store"] != true {
                return Err("UNVERIFIED_CONTINUATION");
            }
            0
        } else {
            if input[0]["role"] != "developer" || input[0]["content"] != profile.developer { return Err("DEVELOPER_PREFIX_REQUIRED"); }
            if input.len() <= self.prefix.len() || !self.prefix.iter().zip(input).all(|(expected, item)| *expected == hash(item)) {
                return Err("HISTORY_CHANGED");
            }
            self.prefix.len().max(1)
        };
        if self.tools.is_some_and(|digest| digest != hash(&body["tools"])) { return Err("TOOLS_CHANGED"); }
        if input.len() <= offset { return Err("MISSING_INPUT"); }
        let mut effective = self.effective_effort.clone().or_else(|| (!persistent).then(|| profile.effort.clone()));
        for (index, item) in input.iter().enumerate().skip(offset) {
            match item["type"].as_str() {
                Some("configuration_update") => {
                    let effort = item["reasoning"]["effort"].as_str().ok_or("INVALID_UPDATE")?;
                    if !profile.configuration_update || persistent || self.prefix.is_empty() || body["truncation"] != "disabled"
                        || item != &json!({"type":"configuration_update", "reasoning":{"effort":effort}})
                        || !input.get(index+1).is_some_and(|next| next["role"] == "user")
                        || !profile.allowed_efforts.iter().any(|e| e == effort) || effective.as_deref() == Some(effort) {
                        return Err("INVALID_UPDATE");
                    }
                    effective = Some(effort.to_owned());
                }
                Some("function_call_output") => (),
                Some("message") | None if matches!(item["role"].as_str(), Some("user" | "assistant")) => (),
                _ => return Err("UNVERIFIED_INPUT_ITEM"),
            }
        }
        Ok(Request { digest: hash(&body), body, mode, effective_effort: effective })
    }

    pub fn commit(&mut self, request: &Request, response: &Value) -> Check<Usage> {
        completed(response, &request.body)?;
        let id = response_identity(response, &request.body)?;
        self.accept(request, response, id);
        Ok(response_usage(response))
    }

    fn accept(&mut self, request: &Request, response: &Value, id: &str) {
        self.response_id = (request.body["store"] == true).then(|| id.to_owned());
        self.tools = Some(hash(&request.body["tools"]));
        self.effective_effort.clone_from(&request.effective_effort);
        if request.body.get("previous_response_id").is_none() { self.prefix.clear(); }
        self.prefix.extend(request.body["input"].as_array().unwrap().iter().map(hash));
        self.prefix.extend(response["output"].as_array().unwrap().iter().map(hash));
    }
}

/// The upload receipt binds the reviewed JSONL bytes, not a caller-supplied file id alone.
pub struct BatchUpload<'a> {
    pub file_id: &'a str,
    pub digest: [u8; 32],
    pub input_tokens: &'a BTreeMap<String, u64>,
}

pub fn validate_batch(profile: &Profile, submission: &Value, rows: &str, upload: BatchUpload<'_>) -> Check<Mode> {
    if !profile.batch || upload.file_id.is_empty() || upload.digest != <[u8; 32]>::from(Sha256::digest(rows.as_bytes()))
        || submission != &json!({"input_file_id":upload.file_id,"endpoint":"/v1/responses","completion_window":"24h"}) {
        return Err("UNVERIFIED_BATCH");
    }
    let mut seen = BTreeSet::new();
    for line in rows.lines() {
        let row: Value = serde_json::from_str(line).map_err(|_| "INVALID_BATCH_ROW")?;
        fields(&row, &["custom_id", "method", "url", "body"])?;
        let id = row["custom_id"].as_str().filter(|v| !v.is_empty()).ok_or("INVALID_BATCH_ID")?;
        let body = &row["body"];
        fields(body, &["model", "input", "reasoning", "max_output_tokens"])?;
        if !seen.insert(id.to_owned()) || row["method"] != "POST" || row["url"] != "/v1/responses" || body["model"] != profile.model
            || body["reasoning"] != json!({"effort":profile.effort}) || body["input"][0]["role"] != "developer"
            || body["input"][0]["content"] != profile.developer || !body["input"].as_array().is_some_and(|a| a.len() >= 2 && a[1..].iter().all(|v| v["role"] == "user"))
            || body.get("max_output_tokens").is_some_and(|v| v.as_u64().is_none_or(|n| n == 0 || n > profile.reserved_output)) {
            return Err("INVALID_BATCH_ROW");
        }
        profile.admit_count(Phase::default(), *upload.input_tokens.get(id).ok_or("COUNT_UNAVAILABLE")?)?;
    }
    if seen.is_empty() || seen.len() != upload.input_tokens.len() { return Err("INVALID_BATCH"); }
    Ok(Mode::Batch)
}

#[derive(Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cached_read_tokens: Option<u64>,
    pub cached_write_tokens: Option<u64>,
    pub thought_tokens: Option<u64>,
}

impl Usage {
    fn add(&mut self, sample: Self) {
        fn sum(a: Option<u64>, b: Option<u64>) -> Option<u64> { a?.checked_add(b?) }
        self.input_tokens = sum(self.input_tokens, sample.input_tokens);
        self.output_tokens = sum(self.output_tokens, sample.output_tokens);
        self.cached_read_tokens = sum(self.cached_read_tokens, sample.cached_read_tokens);
        self.cached_write_tokens = sum(self.cached_write_tokens, sample.cached_write_tokens);
        self.thought_tokens = sum(self.thought_tokens, sample.thought_tokens);
    }
}

fn response_identity<'a>(response: &'a Value, body: &Value) -> Check<&'a str> {
    if response.get("service_tier").is_some_and(|v| v != "default") || response.get("model").is_some_and(|v| v != &body["model"]) {
        return Err("ROUTE_MISMATCH");
    }
    response["id"].as_str().filter(|s| !s.trim().is_empty()).ok_or("UNVERIFIED_RESPONSE")
}

fn completed(response: &Value, body: &Value) -> Check<()> {
    OmpAcpSupport::require_complete(response["status"].as_str().unwrap_or_default(), !response["incomplete_details"].is_null() || !response["error"].is_null(), true)?;
    let output = response["output"].as_array().ok_or("INCOMPLETE_OUTPUT")?;
    let mut deliverable = false;
    for item in output {
        if item.get("status").is_some_and(|status| status != "completed") { return Err("INCOMPLETE_OUTPUT"); }
        match item["type"].as_str() {
            Some("reasoning") => (),
            Some("message") => {
                for part in item["content"].as_array().ok_or("INCOMPLETE_OUTPUT")? {
                    if part["type"] == "refusal" { return Err("PROVIDER_REFUSAL"); }
                    if part["type"] != "output_text" || !part["text"].is_string() { return Err("INCOMPLETE_OUTPUT"); }
                    deliverable |= !part["text"].as_str().unwrap_or_default().is_empty();
                }
            }
            Some("function_call") => {
                let args: Value = serde_json::from_str(item["arguments"].as_str().ok_or("INCOMPLETE_OUTPUT")?).map_err(|_| "INCOMPLETE_OUTPUT")?;
                let tool = body["tools"].as_array().and_then(|tools| tools.iter().find(|t| t["name"] == item["name"]))
                    .ok_or("TOOL_DENIED")?;
                // Every request tool was already checked against the trusted profile.
                if !args.is_object()
                    || tool["parameters"]["required"].as_array().is_some_and(|names| names.iter().any(|name|
                        name.as_str().is_none_or(|key| args.get(key).is_none_or(Value::is_null)))) {
                    return Err("TOOL_DENIED");
                }
                deliverable = true;
            }
            _ => return Err("UNVERIFIED_OUTPUT"),
        }
    }
    if !deliverable { return Err("INCOMPLETE_OUTPUT"); }
    Ok(())
}

fn response_usage(response: &Value) -> Usage {
    let usage = &response["usage"];
    Usage {
        input_tokens: usage["input_tokens"].as_u64(), output_tokens: usage["output_tokens"].as_u64(),
        cached_read_tokens: usage["input_tokens_details"]["cached_tokens"].as_u64(),
        cached_write_tokens: usage["input_tokens_details"]["cache_write_tokens"].as_u64(),
        thought_tokens: usage["output_tokens_details"]["reasoning_tokens"].as_u64(),
    }
}
