#![forbid(unsafe_code)]

//! MCP HTTP transport (`McpHttpServer`), stateless & sessionful protocol support,
//! `tool_call` proxy execution, Paperclip dispatch binding, and SEP-3415 milestone events.
//!
//! Parity with `apps/server/src/mcp/McpHttpServer.ts` and `MilestoneEvents.ts`:
//! - Protocols: `2025-06-18` (sessionful with `Mcp-Session-Id` + `DELETE` termination) and
//!   `2026-07-28` (stateless; unknown `notifications/*` return HTTP 202 instead of 400).
//! - Rejects browser `Origin` headers with 403 before checking credentials.
//! - Enforces `McpToolAccess`, `T3-Mode-Limit` (narrowing only), `T3-Tool-Exposure`,
//!   and Paperclip Ed25519 admission (`canicode-paperclip-admission: v1` / `rejected`) with
//!   full checkout, primary selection, thread selection, and child delegation binding.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE, URL_SAFE_NO_PAD};
use bytes::Bytes;
use canicode_protocol::orchestration::OrchestrationV2PaperclipPolicy;
use canicode_protocol::primitives::{
    ModelSelection, ProjectId, ProviderDriverKind, ProviderInstanceId, ProviderInteractionMode,
    RuntimeMode, ThreadId,
};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{broadcast, watch};
use tokio_stream::wrappers::ReceiverStream;
use url::Url;
use uuid::Uuid;

use crate::mcp::access::{
    LINK_EXPIRES_AT_HEADER, MODE_LIMIT_HEADER, McpCapability, McpClientAccess, McpInvocationScope,
    McpToolExposureMode, TOOL_EXPOSURE_HEADER, allows_tool, authorize_tool_call,
    effective_caller_modes, is_operator_request_tool, is_tool_discoverable_for_scope,
    narrow_client_mode_limit, parse_mode_limit, with_runtime_mode_ceiling,
};
use crate::mcp::exposure::McpToolExposure;
use crate::mcp::toolkits::{McpToolkitRegistry, TOOL_CALL_NAME, TOOL_SEARCH_NAME};
use crate::policy::paperclip::{
    ADMISSION_HEADER, ADMITTED_LAUNCH_TOOL, PaperclipAdmission, PaperclipDispatchPolicy,
    allowed_child, allowed_thread_selection, matches_checkout, matches_primary, pinned_runtime_mode,
};

pub const MCP_HTTP_PATH: &str = "/mcp";
pub const MCP_PROTOCOL_SESSIONFUL: &str = "2025-06-18";
pub const MCP_PROTOCOL_STATELESS: &str = "2026-07-28";
pub const MILESTONE_DEFAULT_EVENTS: usize = 100;
pub const MILESTONE_MAX_EVENTS: usize = 1_000;
const MILESTONE_IDS_KEPT: usize = 4 * MILESTONE_MAX_EVENTS;
const MILESTONE_STREAM_BACKLOG: usize = 256;
const MCP_NAME_HEADER: &str = "mcp-name";

/// Thread milestone types (SEP-3415, hidden from threads, visible to outside clients).
pub const THREAD_MILESTONE_TYPES: [&str; 6] = [
    "thread.run_settled",
    "thread.needs_input",
    "thread.input_resolved",
    "thread.guest_request",
    "thread.guest_request_resolved",
    "pr.watch_wake",
];

/// Workflow milestone types (SEP-3415, visible only when Labs -> Workflows is enabled).
pub const WORKFLOW_MILESTONE_TYPES: [&str; 6] = [
    "workflow.run_started",
    "workflow.needs_input",
    "workflow.input_resolved",
    "workflow.run_paused",
    "workflow.run_resumed",
    "workflow.run_ended",
];

/// Computes the deterministic SEP-3415 event ID matching `MilestoneEvents.ts`.
pub fn milestone_event_id(raw_id: &str) -> String {
    let hash = Sha256::digest(raw_id.as_bytes());
    let encoded = URL_SAFE_NO_PAD.encode(hash);
    format!("evt_{}", &encoded[..22])
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneRecord {
    pub cursor: String,
    pub event_id: String,
    pub milestone_type: String,
    pub timestamp: String,
    pub data: Value,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MilestoneFilterArgs {
    pub project_ids: Option<Vec<String>>,
    pub thread_ids: Option<Vec<String>>,
    pub workflow_run_ids: Option<Vec<String>>,
    pub workflows: Option<Vec<String>>,
    pub include_subagent_children: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MilestonePollPage {
    pub events: Vec<MilestoneRecord>,
    pub cursor: String,
    pub truncated: bool,
    pub has_more: bool,
}

#[derive(Clone, Debug)]
struct KeptMilestone {
    seq: u64,
    record: MilestoneRecord,
}

struct MilestoneHubInner {
    epoch: String,
    seq: u64,
    kept: VecDeque<KeptMilestone>,
    seen_ids: HashSet<String>,
    seen_order: VecDeque<String>,
}

#[derive(Clone)]
pub struct MilestoneEventHub {
    inner: Arc<Mutex<MilestoneHubInner>>,
    tx: broadcast::Sender<KeptMilestone>,
}

impl Default for MilestoneEventHub {
    fn default() -> Self {
        let epoch = format!("{:x}", Utc::now().timestamp_millis().max(0));
        let (tx, _) = broadcast::channel(MILESTONE_STREAM_BACKLOG);
        Self {
            inner: Arc::new(Mutex::new(MilestoneHubInner {
                epoch,
                seq: 0,
                kept: VecDeque::new(),
                seen_ids: HashSet::new(),
                seen_order: VecDeque::new(),
            })),
            tx,
        }
    }
}

impl MilestoneEventHub {
    fn cursor_at(epoch: &str, seq: u64) -> String {
        format!("{epoch}.{seq}")
    }

    fn parse_seq(epoch: &str, current_seq: u64, cursor: &str) -> Option<u64> {
        let (c_epoch, raw_seq) = cursor.split_once('.')?;
        if c_epoch != epoch {
            return None;
        }
        let seq: u64 = raw_seq.parse().ok()?;
        (seq <= current_seq).then_some(seq)
    }

    pub fn push(&self, raw_id: &str, milestone_type: &str, data: Value) -> MilestoneRecord {
        let timestamp = data
            .get("occurredAt")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| Utc::now().to_rfc3339());
        let mut guard = self.inner.lock().expect("milestone hub lock");
        if guard.seen_ids.contains(raw_id)
            && let Some(existing) = guard
                .kept
                .iter()
                .find(|k| k.record.event_id == milestone_event_id(raw_id))
        {
            return existing.record.clone();
        }
        guard.seen_ids.insert(raw_id.to_string());
        guard.seen_order.push_back(raw_id.to_string());
        while guard.seen_order.len() > MILESTONE_IDS_KEPT {
            if let Some(old) = guard.seen_order.pop_front() {
                guard.seen_ids.remove(&old);
            }
        }
        guard.seq += 1;
        let seq = guard.seq;
        let cursor = Self::cursor_at(&guard.epoch, seq);
        let record = MilestoneRecord {
            cursor,
            event_id: milestone_event_id(raw_id),
            milestone_type: milestone_type.to_string(),
            timestamp,
            data,
        };
        let entry = KeptMilestone {
            seq,
            record: record.clone(),
        };
        while guard.kept.len() >= MILESTONE_MAX_EVENTS {
            guard.kept.pop_front();
        }
        guard.kept.push_back(entry.clone());
        let _ = self.tx.send(entry);
        drop(guard);
        record
    }

    pub fn current_cursor(&self) -> String {
        let guard = self.inner.lock().expect("milestone hub lock");
        Self::cursor_at(&guard.epoch, guard.seq)
    }

    /// SEP-3415 `events/poll` parity with `MilestoneHub.ts:read`.
    pub fn poll_page(
        &self,
        milestone_type: &str,
        cursor: Option<&str>,
        filter: &MilestoneFilterArgs,
        max_events: Option<usize>,
        max_age_ms: Option<u64>,
    ) -> MilestonePollPage {
        let limit = max_events
            .unwrap_or(MILESTONE_DEFAULT_EVENTS)
            .clamp(1, MILESTONE_MAX_EVENTS);
        let guard = self.inner.lock().expect("milestone hub lock");
        let head_cursor = Self::cursor_at(&guard.epoch, guard.seq);
        let Some(cursor_str) = cursor else {
            return MilestonePollPage {
                events: Vec::new(),
                cursor: head_cursor,
                truncated: false,
                has_more: false,
            };
        };

        let from = Self::parse_seq(&guard.epoch, guard.seq, cursor_str);
        let oldest = guard.kept.front().map_or(guard.seq + 1, |k| k.seq);
        let mut truncated = from.is_none() || from.is_some_and(|f| f + 1 < oldest);

        let mut candidates: Vec<&KeptMilestone> = match from {
            None => guard.kept.iter().collect(),
            Some(f) => guard.kept.iter().filter(|k| k.seq > f).collect(),
        };

        if let Some(age_ms) = max_age_ms {
            let floor_ms = Utc::now().timestamp_millis() - (age_ms as i64);
            let before = candidates.len();
            candidates.retain(|entry| {
                DateTime::parse_from_rfc3339(&entry.record.timestamp)
                    .map(|dt| dt.timestamp_millis() >= floor_ms)
                    .unwrap_or(true)
            });
            if candidates.len() < before {
                truncated = true;
            }
        }

        let matching: Vec<&KeptMilestone> = candidates
            .into_iter()
            .filter(|entry| milestone_matches(&entry.record, milestone_type, filter))
            .collect();
        let has_more = matching.len() > limit;
        let selected: Vec<MilestoneRecord> = matching
            .iter()
            .take(limit)
            .map(|e| e.record.clone())
            .collect();
        let next_cursor = if has_more {
            matching[limit - 1].record.cursor.clone()
        } else {
            head_cursor
        };

        MilestonePollPage {
            events: selected,
            cursor: next_cursor,
            truncated,
            has_more,
        }
    }

    fn subscribe_live(&self) -> broadcast::Receiver<KeptMilestone> {
        self.tx.subscribe()
    }
}

fn milestone_matches(
    record: &MilestoneRecord,
    milestone_type: &str,
    filter: &MilestoneFilterArgs,
) -> bool {
    if record.milestone_type != milestone_type {
        return false;
    }
    if !filter.include_subagent_children
        && (record
            .data
            .get("isSubagentChild")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || record
                .data
                .get("parentThreadId")
                .is_some_and(|v| !v.is_null()))
    {
        return false;
    }
    if let Some(projects) = &filter.project_ids {
        let pid = record.data.get("projectId").and_then(Value::as_str);
        if !pid.is_some_and(|p| projects.iter().any(|allowed| allowed == p)) {
            return false;
        }
    }
    if let Some(threads) = &filter.thread_ids {
        let tid = record.data.get("threadId").and_then(Value::as_str);
        if !tid.is_some_and(|t| threads.iter().any(|allowed| allowed == t)) {
            return false;
        }
    }
    if let Some(runs) = &filter.workflow_run_ids {
        let rid = record.data.get("workflowRunId").and_then(Value::as_str);
        if !rid.is_some_and(|r| runs.iter().any(|allowed| allowed == r)) {
            return false;
        }
    }
    if let Some(workflows) = &filter.workflows {
        let wf = record.data.get("workflow").and_then(Value::as_str);
        if !wf.is_some_and(|w| workflows.iter().any(|allowed| allowed == w)) {
            return false;
        }
    }
    true
}

fn parse_string_array_field(
    obj: &serde_json::Map<String, Value>,
    key: &str,
) -> Result<Option<Vec<String>>, String> {
    let Some(val) = obj.get(key) else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let Some(arr) = val.as_array() else {
        return Err(format!("arguments.{key} must be an array of strings."));
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(s) = item.as_str() else {
            return Err(format!("arguments.{key} entries must be strings."));
        };
        if s.trim().is_empty() {
            return Err(format!("arguments.{key} entries must be non-empty."));
        }
        out.push(s.to_string());
    }
    Ok(Some(out))
}

fn parse_milestone_filter_args(params: &Value) -> Result<MilestoneFilterArgs, String> {
    let Some(raw) = params.get("arguments") else {
        return Ok(MilestoneFilterArgs::default());
    };
    if raw.is_null() {
        return Ok(MilestoneFilterArgs::default());
    }
    let Some(obj) = raw.as_object() else {
        return Err("arguments must be a JSON object.".to_string());
    };
    let include_subagent_children = match obj.get("includeSubagentChildren") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err("arguments.includeSubagentChildren must be a boolean.".to_string()),
    };
    Ok(MilestoneFilterArgs {
        project_ids: parse_string_array_field(obj, "projectIds")?,
        thread_ids: parse_string_array_field(obj, "threadIds")?,
        workflow_run_ids: parse_string_array_field(obj, "workflowRunIds")?,
        workflows: parse_string_array_field(obj, "workflows")?,
        include_subagent_children,
    })
}

#[derive(Clone)]
struct MilestoneWebhookSubscription {
    id: String,
    principal: String,
    event_name: String,
    url: String,
    secret: Vec<u8>,
    cancel_tx: watch::Sender<bool>,
}

struct ActiveCounterGuard {
    counter: Arc<AtomicUsize>,
}

impl ActiveCounterGuard {
    fn new(counter: Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::SeqCst);
        Self { counter }
    }
}

impl Drop for ActiveCounterGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::SeqCst);
    }
}

fn parse_cursor_seq(cursor: &str) -> u64 {
    cursor
        .split_once('.')
        .and_then(|(_, s)| s.parse().ok())
        .unwrap_or(0)
}

fn cursor_before_first_or(first: Option<&MilestoneRecord>, fallback: &str) -> String {
    let Some(rec) = first else {
        return fallback.to_string();
    };
    let Some((epoch, raw_seq)) = rec.cursor.split_once('.') else {
        return fallback.to_string();
    };
    let Ok(seq) = raw_seq.parse::<u64>() else {
        return fallback.to_string();
    };
    format!("{epoch}.{}", seq.saturating_sub(1))
}

fn decode_webhook_secret(secret: &str) -> Option<Vec<u8>> {
    let rest = secret.strip_prefix("whsec_")?;
    let bytes = STANDARD
        .decode(rest)
        .or_else(|_| URL_SAFE.decode(rest))
        .or_else(|_| URL_SAFE_NO_PAD.decode(rest))
        .ok()?;
    (bytes.len() >= 24).then_some(bytes)
}

fn sign_standard_webhook(
    secrets: &[Vec<u8>],
    webhook_id: &str,
    timestamp: i64,
    raw_body: &str,
) -> String {
    let payload = format!("{webhook_id}.{timestamp}.{raw_body}");
    secrets
        .iter()
        .map(|secret| {
            let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(secret)
                .expect("HMAC-SHA256 accepts any key length");
            mac.update(payload.as_bytes());
            let tag = mac.finalize().into_bytes();
            format!("v1,{}", STANDARD.encode(tag))
        })
        .collect::<Vec<_>>()
        .join(" ")
}

async fn deliver_webhook_event(
    client: &reqwest::Client,
    url: &str,
    sub_id: &str,
    event_name: &str,
    secrets: &[Vec<u8>],
    record: &MilestoneRecord,
    cancel_rx: &mut watch::Receiver<bool>,
) -> bool {
    if *cancel_rx.borrow() {
        return false;
    }
    let body_value = json!({
        "eventId": record.event_id,
        "name": event_name,
        "timestamp": record.timestamp,
        "cursor": record.cursor,
        "data": record.data,
    });
    let Ok(raw_body) = serde_json::to_string(&body_value) else {
        return true;
    };
    let timestamp = Utc::now().timestamp();
    let signature = sign_standard_webhook(secrets, &record.event_id, timestamp, &raw_body);
    let send_fut = client
        .post(url)
        .header("content-type", "application/json")
        .header("webhook-id", &record.event_id)
        .header("webhook-timestamp", timestamp.to_string())
        .header("webhook-signature", signature)
        .header("x-mcp-subscription-id", sub_id)
        .body(raw_body)
        .send();
    tokio::select! {
        biased;
        changed = cancel_rx.changed() => {
            !(changed.is_err() || *cancel_rx.borrow())
        }
        _ = send_fut => true,
    }
}

fn is_private_or_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 0
                || v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_multicast()
                || (o[0] == 100 && (o[1] & 0b1100_0000) == 64)
                || (o[0] == 192 && o[1] == 0 && (o[2] == 0 || o[2] == 2))
                || (o[0] == 192 && o[1] == 88 && o[2] == 99)
                || (o[0] == 198 && (o[1] & 0b1111_1110) == 18)
                || (o[0] == 198 && o[1] == 51 && o[2] == 100)
                || (o[0] == 203 && o[1] == 0 && o[2] == 113)
                || o[0] >= 240
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_private_or_loopback_ip(IpAddr::V4(v4));
            }
            let s = v6.segments();
            // Require global unicast (2000::/3) minus non-global IANA special ranges.
            (s[0] & 0xe000) != 0x2000
                || (s[0] == 0x2001 && (s[1] & 0xfe00) == 0)
                || (s[0] == 0x2001 && s[1] == 0x0db8)
                || s[0] == 0x2002
                || (s[0] == 0x3fff && (s[1] & 0xf000) == 0)
        }
    }
}

fn validate_webhook_url(raw_url: &str, allowlisted_hosts: &HashSet<String>) -> Result<Url, String> {
    let parsed = Url::parse(raw_url).map_err(|_| "Invalid webhook URL.".to_string())?;
    let host = parsed
        .host_str()
        .ok_or_else(|| "Webhook URL must include a host.".to_string())?;
    let host_norm = host.trim_matches(['[', ']']).to_ascii_lowercase();
    let allowlisted = allowlisted_hosts.contains(&host_norm);
    if parsed.scheme() != "https" && !allowlisted {
        return Err("Webhook URL must use https unless host is allowlisted.".to_string());
    }
    if !allowlisted {
        if host_norm == "localhost"
            || host_norm.ends_with(".localhost")
            || host_norm.ends_with(".local")
        {
            return Err("Webhook URL host cannot target loopback/local addresses.".to_string());
        }
        if let Ok(ip) = host_norm.parse::<IpAddr>()
            && is_private_or_loopback_ip(ip)
        {
            return Err("Webhook URL cannot target private or loopback IP addresses.".to_string());
        }
    }
    Ok(parsed)
}

/// Checkout state required to verify `PaperclipDispatchPolicy::matches_checkout` during dispatch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PaperclipProjectCheckout {
    pub project_id: ProjectId,
    pub project_updated_at: String,
    pub workspace_root: PathBuf,
}

/// Persisted Paperclip thread state required to verify `matches_primary`, `matches_checkout`,
/// `allowed_thread_selection`, and `allowed_child` during dispatch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PaperclipThreadDispatchState {
    pub thread_id: ThreadId,
    pub checkout: PaperclipProjectCheckout,
    pub policy: OrchestrationV2PaperclipPolicy,
    pub model_selection: ModelSelection,
}

/// Pluggable lookup used by `McpHttpServer` to enforce Paperclip checkout/primary/selection bindings.
#[async_trait]
pub trait PaperclipDispatchResolver: Send + Sync {
    async fn resolve_project_checkout(
        &self,
        project_id: &ProjectId,
    ) -> Option<PaperclipProjectCheckout>;
    async fn resolve_thread_state(
        &self,
        thread_id: &ThreadId,
    ) -> Option<PaperclipThreadDispatchState>;
    async fn resolve_driver_kind(
        &self,
        instance_id: &ProviderInstanceId,
    ) -> Option<ProviderDriverKind>;
}

/// In-memory fail-closed `PaperclipDispatchResolver` for embedded servers and tests.
#[derive(Clone, Default)]
pub struct StaticPaperclipDispatchResolver {
    projects: Arc<Mutex<HashMap<String, PaperclipProjectCheckout>>>,
    threads: Arc<Mutex<HashMap<String, PaperclipThreadDispatchState>>>,
    drivers: Arc<Mutex<HashMap<String, ProviderDriverKind>>>,
}

impl StaticPaperclipDispatchResolver {
    pub fn insert_project(&self, checkout: PaperclipProjectCheckout) {
        self.projects
            .lock()
            .expect("paperclip projects lock")
            .insert(checkout.project_id.as_str().to_string(), checkout);
    }

    pub fn insert_thread(&self, state: PaperclipThreadDispatchState) {
        self.threads
            .lock()
            .expect("paperclip threads lock")
            .insert(state.thread_id.as_str().to_string(), state);
    }

    pub fn insert_driver_kind(&self, instance_id: impl Into<String>, driver: ProviderDriverKind) {
        self.drivers
            .lock()
            .expect("paperclip drivers lock")
            .insert(instance_id.into(), driver);
    }
}

#[async_trait]
impl PaperclipDispatchResolver for StaticPaperclipDispatchResolver {
    async fn resolve_project_checkout(
        &self,
        project_id: &ProjectId,
    ) -> Option<PaperclipProjectCheckout> {
        self.projects
            .lock()
            .expect("paperclip projects lock")
            .get(project_id.as_str())
            .cloned()
    }

    async fn resolve_thread_state(
        &self,
        thread_id: &ThreadId,
    ) -> Option<PaperclipThreadDispatchState> {
        self.threads
            .lock()
            .expect("paperclip threads lock")
            .get(thread_id.as_str())
            .cloned()
    }

    async fn resolve_driver_kind(
        &self,
        instance_id: &ProviderInstanceId,
    ) -> Option<ProviderDriverKind> {
        self.drivers
            .lock()
            .expect("paperclip drivers lock")
            .get(instance_id.as_str())
            .cloned()
    }
}

/// Pluggable tool execution handler invoked after `McpToolAccess` authorization succeeds.
#[async_trait]
pub trait McpToolExecutor: Send + Sync {
    async fn execute(
        &self,
        scope: &McpInvocationScope,
        tool_name: &str,
        arguments: Value,
    ) -> Result<Value, McpCallError>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum McpCallError {
    InvalidParams(String),
    Forbidden(String),
    Internal(String),
}

/// Default lightweight executor returning structured echo metadata for tests & standalone runs.
pub struct EchoMcpToolExecutor;

#[async_trait]
impl McpToolExecutor for EchoMcpToolExecutor {
    async fn execute(
        &self,
        _scope: &McpInvocationScope,
        tool_name: &str,
        arguments: Value,
    ) -> Result<Value, McpCallError> {
        Ok(json!({
            "content": [{
                "type": "text",
                "text": serde_json::to_string(&json!({ "tool": tool_name, "arguments": arguments })).unwrap_or_default()
            }],
            "structuredContent": { "tool": tool_name, "arguments": arguments }
        }))
    }
}

/// Resolves a Bearer credential token into an authenticated [`McpInvocationScope`].
#[async_trait]
pub trait McpAuthenticator: Send + Sync {
    async fn authenticate(&self, bearer_token: &str) -> Option<McpInvocationScope>;
}

/// Simple token-map authenticator for embedded servers and tests.
#[derive(Clone, Default)]
pub struct StaticMcpAuthenticator {
    tokens: Arc<Mutex<HashMap<String, McpInvocationScope>>>,
}

impl StaticMcpAuthenticator {
    pub fn insert(&self, token: impl Into<String>, scope: McpInvocationScope) {
        self.tokens
            .lock()
            .expect("auth lock")
            .insert(token.into(), scope);
    }
}

#[async_trait]
impl McpAuthenticator for StaticMcpAuthenticator {
    async fn authenticate(&self, bearer_token: &str) -> Option<McpInvocationScope> {
        self.tokens
            .lock()
            .expect("auth lock")
            .get(bearer_token)
            .cloned()
    }
}

#[derive(Clone)]
pub struct McpHttpServerState {
    pub registry: Arc<McpToolkitRegistry>,
    pub exposure: McpToolExposure,
    pub authenticator: Arc<dyn McpAuthenticator>,
    pub executor: Arc<dyn McpToolExecutor>,
    pub paperclip: PaperclipDispatchPolicy,
    pub paperclip_resolver: Arc<dyn PaperclipDispatchResolver>,
    pub milestones: MilestoneEventHub,
    pub runtime_mode_ceiling: Option<RuntimeMode>,
    pub webhook_allowed_hosts: HashSet<String>,
    webhook_client: reqwest::Client,
    active_streams: Arc<AtomicUsize>,
    sessions: Arc<Mutex<BTreeMap<String, String>>>,
    subscriptions: Arc<Mutex<Vec<MilestoneWebhookSubscription>>>,
}

impl McpHttpServerState {
    pub fn new(
        registry: Arc<McpToolkitRegistry>,
        authenticator: Arc<dyn McpAuthenticator>,
        executor: Arc<dyn McpToolExecutor>,
        paperclip: PaperclipDispatchPolicy,
    ) -> Self {
        let exposure = McpToolExposure::new(Arc::clone(&registry));
        let webhook_client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            registry,
            exposure,
            authenticator,
            executor,
            paperclip,
            paperclip_resolver: Arc::new(StaticPaperclipDispatchResolver::default()),
            milestones: MilestoneEventHub::default(),
            runtime_mode_ceiling: None,
            webhook_allowed_hosts: HashSet::new(),
            webhook_client,
            active_streams: Arc::new(AtomicUsize::new(0)),
            sessions: Arc::new(Mutex::new(BTreeMap::new())),
            subscriptions: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub fn with_runtime_mode_ceiling(mut self, ceiling: Option<RuntimeMode>) -> Self {
        self.runtime_mode_ceiling = ceiling;
        self
    }

    pub fn with_paperclip_resolver(mut self, resolver: Arc<dyn PaperclipDispatchResolver>) -> Self {
        self.paperclip_resolver = resolver;
        self
    }

    pub fn with_webhook_allowed_host(mut self, host: impl Into<String>) -> Self {
        self.webhook_allowed_hosts
            .insert(host.into().to_ascii_lowercase());
        self
    }

    pub fn active_session_count(&self) -> usize {
        self.sessions.lock().expect("sessions lock").len()
    }

    pub fn active_subscription_count(&self) -> usize {
        self.subscriptions.lock().expect("subscriptions lock").len()
    }

    pub fn active_stream_count(&self) -> usize {
        self.active_streams.load(Ordering::SeqCst)
    }
}

/// Builds the Axum router serving `/mcp` (`POST` & `DELETE`) for `McpHttpServer`.
pub fn build_mcp_router(state: McpHttpServerState) -> Router {
    Router::new()
        .route(
            MCP_HTTP_PATH,
            post(handle_mcp_post).delete(handle_mcp_delete),
        )
        .with_state(state)
}

fn attach_admission_v1(mut resp: Response, advertises: bool) -> Response {
    if advertises && resp.headers().get(ADMISSION_HEADER).is_none() {
        resp.headers_mut().insert(
            HeaderName::from_static(ADMISSION_HEADER),
            HeaderValue::from_static("v1"),
        );
    }
    resp
}

fn rejected_admission_response() -> Response {
    let mut resp = StatusCode::FORBIDDEN.into_response();
    resp.headers_mut().insert(
        HeaderName::from_static("cache-control"),
        HeaderValue::from_static("no-store"),
    );
    resp.headers_mut().insert(
        HeaderName::from_static(ADMISSION_HEADER),
        HeaderValue::from_static("rejected"),
    );
    resp
}

fn extract_bearer(headers: &HeaderMap) -> Option<&str> {
    let raw = headers.get("authorization")?.to_str().ok()?;
    let (scheme, token) = raw.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let tok = token.trim();
    if tok.is_empty() { None } else { Some(tok) }
}

fn accepts_sse(headers: &HeaderMap) -> bool {
    headers
        .get("accept")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|raw| raw.to_ascii_lowercase().contains("text/event-stream"))
}

fn unknown_session_response(advertises: bool) -> Response {
    attach_admission_v1(
        (
            StatusCode::NOT_FOUND,
            Json(json!({
                "error": "unknown_mcp_session",
                "message": "The presented MCP session ID is unknown or terminated."
            })),
        )
            .into_response(),
        advertises,
    )
}

async fn authenticate_http_request(
    state: &McpHttpServerState,
    headers: &HeaderMap,
) -> Result<McpInvocationScope, Response> {
    let advertises_admission = state.paperclip.admission_status().admission_required;

    // Browser Origin check runs BEFORE inspecting credentials (CSRF protection).
    if headers.contains_key("origin") {
        if headers.contains_key(ADMISSION_HEADER) {
            return Err(rejected_admission_response());
        }
        return Err(attach_admission_v1(
            (
                StatusCode::FORBIDDEN,
                Json(json!({
                    "error": "forbidden_origin",
                    "message": "Browser origins cannot access the T3 Code MCP endpoint."
                })),
            )
                .into_response(),
            advertises_admission,
        ));
    }

    let admission_hdr = headers.get(ADMISSION_HEADER).and_then(|v| v.to_str().ok());
    let token = extract_bearer(headers);
    let Some(mut scope) = (match token {
        Some(tok) => state.authenticator.authenticate(tok).await,
        None => None,
    }) else {
        if admission_hdr.is_some() {
            return Err(rejected_admission_response());
        }
        return Err(attach_admission_v1(
            (
                StatusCode::UNAUTHORIZED,
                [(
                    HeaderName::from_static("www-authenticate"),
                    HeaderValue::from_static("Bearer realm=\"T3 Code MCP\""),
                )],
                Json(json!({ "error": "unauthorized" })),
            )
                .into_response(),
            advertises_admission,
        ));
    };

    if let Some(mode_raw) = headers
        .get(MODE_LIMIT_HEADER)
        .and_then(|v| v.to_str().ok())
        && scope.client.is_some()
    {
        let Some(limit) = parse_mode_limit(mode_raw) else {
            if admission_hdr.is_some() {
                return Err(rejected_admission_response());
            }
            return Err(attach_admission_v1(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({
                        "error": "invalid_mode_limit",
                        "message": "T3-Mode-Limit must be <runtimeMode>/<interactionMode>, e.g. auto/default."
                    })),
                )
                    .into_response(),
                advertises_admission,
            ));
        };
        scope = narrow_client_mode_limit(scope, limit);
    }

    scope = with_runtime_mode_ceiling(scope, state.runtime_mode_ceiling);
    scope.paperclip_admission_enabled = advertises_admission;

    if let Some(raw_admission) = admission_hdr {
        let eligible_for_admission = scope.thread.is_none()
            && scope
                .client
                .as_ref()
                .is_some_and(|c| !c.linked && c.access != McpClientAccess::ReadOnly)
            && scope.capabilities.contains(&McpCapability::Orchestration);
        let now_secs = Utc::now().timestamp();
        let verified = if eligible_for_admission {
            state.paperclip.authenticate(raw_admission, now_secs)
        } else {
            None
        };
        let Some(admitted) = verified else {
            return Err(rejected_admission_response());
        };
        if admitted
            .environment_id()
            .is_some_and(|eid| eid.as_str() != scope.environment_id)
        {
            return Err(rejected_admission_response());
        }
        scope.paperclip_admission = Some(admitted);
    }

    if scope.client.as_ref().is_some_and(|c| c.linked) && !scope.linked_environments {
        return Err(attach_admission_v1(
            (
                StatusCode::FORBIDDEN,
                Json(json!({
                    "error": "linked_environments_off",
                    "message": "Linked environments is off on this machine."
                })),
            )
                .into_response(),
            advertises_admission,
        ));
    }

    if let Some(exp_raw) = headers
        .get(TOOL_EXPOSURE_HEADER)
        .and_then(|v| v.to_str().ok())
    {
        scope.tool_exposure = McpToolExposureMode::parse(exp_raw);
    }

    Ok(scope)
}

fn session_principal_key(scope: &McpInvocationScope) -> String {
    if let Some(t) = &scope.thread {
        format!("thread:{}:{}", scope.environment_id, t.provider_session_id)
    } else if let Some(c) = &scope.client {
        format!("client:{}:{}", scope.environment_id, c.session_id)
    } else {
        format!("env:{}", scope.environment_id)
    }
}

async fn handle_mcp_delete(
    State(state): State<McpHttpServerState>,
    headers: HeaderMap,
) -> Response {
    let advertises = state.paperclip.admission_status().admission_required;
    let scope = match authenticate_http_request(&state, &headers).await {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let Some(sid) = headers
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return attach_admission_v1(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "error": "missing_mcp_session",
                    "message": "DELETE /mcp requires an Mcp-Session-Id header."
                })),
            )
                .into_response(),
            advertises,
        );
    };
    let principal = session_principal_key(&scope);
    let mut sessions = state.sessions.lock().expect("sessions lock");
    let owned = sessions.get(sid).is_some_and(|owner| owner == &principal);
    if !owned {
        return unknown_session_response(advertises);
    }
    sessions.remove(sid);
    attach_admission_v1(StatusCode::ACCEPTED.into_response(), advertises)
}

enum ToolCallOutcome {
    Json(Value),
    SseEvents(Vec<Value>),
}

async fn handle_mcp_post(
    State(state): State<McpHttpServerState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let advertises = state.paperclip.admission_status().admission_required;
    let scope = match authenticate_http_request(&state, &headers).await {
        Ok(s) => s,
        Err(resp) => return resp,
    };

    let protocol_hdr = headers
        .get("mcp-protocol-version")
        .and_then(|v| v.to_str().ok());
    let is_stateless = protocol_hdr == Some(MCP_PROTOCOL_STATELESS);
    let method = body.get("method").and_then(Value::as_str).unwrap_or("");
    let id = body.get("id").cloned();
    let params = body.get("params").cloned().unwrap_or(json!({}));

    // Consistently validate ANY presented `Mcp-Session-Id` header across sessionful,
    // stateless, and initialize requests: unknown, terminated, or cross-principal IDs return 404.
    if let Some(sid_hdr) = headers.get("mcp-session-id") {
        let sid = sid_hdr.to_str().ok().map(str::trim).unwrap_or("");
        let principal = session_principal_key(&scope);
        let active = !sid.is_empty()
            && state
                .sessions
                .lock()
                .expect("sessions lock")
                .get(sid)
                .is_some_and(|owner| owner == &principal);
        if !active {
            return unknown_session_response(advertises);
        }
    }

    // Notifications (no `id`) return HTTP 202 (including unknown notifications on stateless protocol).
    if id.is_none() && method.starts_with("notifications/") {
        return attach_admission_v1(StatusCode::ACCEPTED.into_response(), advertises);
    }
    if is_stateless && id.is_none() {
        return attach_admission_v1(StatusCode::ACCEPTED.into_response(), advertises);
    }

    let req_id = id.unwrap_or(Value::Null);
    let mut resp_headers = HeaderMap::new();
    if let Some(exp) = scope
        .client
        .as_ref()
        .and_then(|c| c.link_expires_at.as_deref())
        && let Ok(hv) = HeaderValue::from_str(exp)
    {
        resp_headers.insert(HeaderName::from_static(LINK_EXPIRES_AT_HEADER), hv);
    }

    match method {
        "initialize" => {
            let requested_version = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or(MCP_PROTOCOL_SESSIONFUL);
            let negotiated = if requested_version == MCP_PROTOCOL_STATELESS {
                MCP_PROTOCOL_STATELESS
            } else {
                MCP_PROTOCOL_SESSIONFUL
            };
            if negotiated == MCP_PROTOCOL_SESSIONFUL {
                let sid = format!("mcp-sess-{}", Uuid::new_v4());
                let principal = session_principal_key(&scope);
                state
                    .sessions
                    .lock()
                    .expect("sessions lock")
                    .insert(sid.clone(), principal);
                if let Ok(hv) = HeaderValue::from_str(&sid) {
                    resp_headers.insert(HeaderName::from_static("mcp-session-id"), hv);
                }
            }
            if let Ok(hv) = HeaderValue::from_str(negotiated) {
                resp_headers.insert(HeaderName::from_static("mcp-protocol-version"), hv);
            }
            let rpc_body = json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": negotiated,
                    "capabilities": {
                        "tools": { "listChanged": true },
                        "events": { "poll": true, "stream": true, "subscribe": true }
                    },
                    "serverInfo": { "name": "T3 Code", "version": env!("CARGO_PKG_VERSION") }
                }
            });
            attach_admission_v1(
                (StatusCode::OK, resp_headers, Json(rpc_body)).into_response(),
                advertises,
            )
        }
        "ping" => attach_admission_v1(
            (
                StatusCode::OK,
                resp_headers,
                Json(json!({ "jsonrpc": "2.0", "id": req_id, "result": {} })),
            )
                .into_response(),
            advertises,
        ),
        "tools/list" => {
            let names = state.exposure.listed_tool_names(&scope);
            let tools: Vec<Value> = names
                .into_iter()
                .filter_map(|name| state.registry.get_tool(&name))
                .map(|t| {
                    json!({
                        "name": t.name,
                        "description": t.description,
                        "inputSchema": t.input_schema,
                        "annotations": {
                            "readOnlyHint": t.read_only_hint,
                            "destructiveHint": t.destructive_hint
                        }
                    })
                })
                .collect();
            attach_admission_v1(
                (
                    StatusCode::OK,
                    resp_headers,
                    Json(json!({ "jsonrpc": "2.0", "id": req_id, "result": { "tools": tools } })),
                )
                    .into_response(),
                advertises,
            )
        }
        "tools/call" => {
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            match dispatch_tool_call(&state, &scope, req_id, name, args, accepts_sse(&headers))
                .await
            {
                ToolCallOutcome::Json(rpc_body) => attach_admission_v1(
                    (StatusCode::OK, resp_headers, Json(rpc_body)).into_response(),
                    advertises,
                ),
                ToolCallOutcome::SseEvents(frames) => {
                    let mut sse_body = String::new();
                    for frame in frames {
                        sse_body.push_str("data: ");
                        sse_body.push_str(&serde_json::to_string(&frame).unwrap_or_default());
                        sse_body.push_str("\n\n");
                    }
                    resp_headers.insert(
                        HeaderName::from_static("content-type"),
                        HeaderValue::from_static("text/event-stream"),
                    );
                    resp_headers.insert(
                        HeaderName::from_static("cache-control"),
                        HeaderValue::from_static("no-cache"),
                    );
                    attach_admission_v1(
                        (StatusCode::OK, resp_headers, sse_body).into_response(),
                        advertises,
                    )
                }
            }
        }
        "events/list" => {
            let mut events = Vec::new();
            // Milestones are protocol-level for outside clients (hidden from threads).
            if scope.thread.is_none() {
                for ev in THREAD_MILESTONE_TYPES {
                    events.push(json!({ "name": ev }));
                }
                if scope.workflows {
                    for ev in WORKFLOW_MILESTONE_TYPES {
                        events.push(json!({ "name": ev }));
                    }
                }
            }
            attach_admission_v1(
                (
                    StatusCode::OK,
                    resp_headers,
                    Json(json!({ "jsonrpc": "2.0", "id": req_id, "result": { "events": events } })),
                )
                    .into_response(),
                advertises,
            )
        }
        "events/poll" => {
            handle_events_poll(
                &state,
                &scope,
                &headers,
                is_stateless,
                req_id,
                &params,
                resp_headers,
                advertises,
            )
        }
        "events/stream" => {
            handle_events_stream(
                &state,
                &scope,
                &headers,
                is_stateless,
                req_id,
                &params,
                resp_headers,
                advertises,
            )
        }
        "events/subscribe" => {
            handle_events_subscribe(
                &state,
                &scope,
                &headers,
                req_id,
                &params,
                resp_headers,
                advertises,
            )
        }
        "events/unsubscribe" => {
            handle_events_unsubscribe(&state, &scope, req_id, &params, resp_headers, advertises)
        }
        _ => attach_admission_v1(
            (
                StatusCode::OK,
                resp_headers,
                Json(rpc_error(
                    req_id,
                    -32601,
                    &format!("Method not found: {method}"),
                )),
            )
                .into_response(),
            advertises,
        ),
    }
}

fn check_milestone_event_available(scope: &McpInvocationScope, name: &str) -> Result<(), Value> {
    if scope.thread.is_some() {
        return Err(json!({
            "code": -32023,
            "message": format!("Unknown milestone event '{name}'."),
            "data": { "kind": "event" }
        }));
    }
    let is_thread_ev = THREAD_MILESTONE_TYPES.contains(&name);
    let is_workflow_ev = WORKFLOW_MILESTONE_TYPES.contains(&name);
    if !is_thread_ev && !(is_workflow_ev && scope.workflows) {
        return Err(json!({
            "code": -32023,
            "message": format!("Unknown or unavailable milestone event '{name}'."),
            "data": { "kind": "event" }
        }));
    }
    Ok(())
}

fn check_mcp_name_header(
    headers: &HeaderMap,
    event_name: &str,
    required_when_stateless: bool,
    is_stateless: bool,
) -> Result<(), &'static str> {
    let hdr = headers
        .get(MCP_NAME_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim);
    match hdr {
        Some(h) if h != event_name => Err("Mcp-Name header does not match params.name."),
        None if required_when_stateless && is_stateless => {
            Err("Stateless milestone requests require a matching Mcp-Name header.")
        }
        _ => Ok(()),
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_events_poll(
    state: &McpHttpServerState,
    scope: &McpInvocationScope,
    headers: &HeaderMap,
    is_stateless: bool,
    req_id: Value,
    params: &Value,
    resp_headers: HeaderMap,
    advertises: bool,
) -> Response {
    let Some(ev_name) = params
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return attach_admission_v1(
            (
                StatusCode::OK,
                resp_headers,
                Json(rpc_error(req_id, -32602, "params.name is required.")),
            )
                .into_response(),
            advertises,
        );
    };
    if let Err(msg) = check_mcp_name_header(headers, ev_name, true, is_stateless) {
        return attach_admission_v1(
            (
                StatusCode::BAD_REQUEST,
                resp_headers,
                Json(rpc_error(req_id, -32020, msg)),
            )
                .into_response(),
            advertises,
        );
    }
    if let Err(err_obj) = check_milestone_event_available(scope, ev_name) {
        return attach_admission_v1(
            (
                StatusCode::OK,
                resp_headers,
                Json(json!({ "jsonrpc": "2.0", "id": req_id, "error": err_obj })),
            )
                .into_response(),
            advertises,
        );
    }
    let filter = match parse_milestone_filter_args(params) {
        Ok(f) => f,
        Err(msg) => {
            return attach_admission_v1(
                (
                    StatusCode::OK,
                    resp_headers,
                    Json(rpc_error(req_id, -32602, &msg)),
                )
                    .into_response(),
                advertises,
            );
        }
    };
    let cursor = match params.get("cursor") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => {
            return attach_admission_v1(
                (
                    StatusCode::OK,
                    resp_headers,
                    Json(rpc_error(req_id, -32602, "params.cursor must be a string or null.")),
                )
                    .into_response(),
                advertises,
            );
        }
    };
    let max_events = params
        .get("maxEvents")
        .and_then(Value::as_u64)
        .map(|n| n as usize);
    let max_age_ms = params.get("maxAgeMs").and_then(Value::as_u64);

    let page = state
        .milestones
        .poll_page(ev_name, cursor, &filter, max_events, max_age_ms);
    let events_json: Vec<Value> = page
        .events
        .into_iter()
        .map(|rec| {
            json!({
                "eventId": rec.event_id,
                "timestamp": rec.timestamp,
                "data": rec.data
            })
        })
        .collect();
    attach_admission_v1(
        (
            StatusCode::OK,
            resp_headers,
            Json(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "events": events_json,
                    "cursor": page.cursor,
                    "truncated": page.truncated,
                    "hasMore": page.has_more
                }
            })),
        )
            .into_response(),
        advertises,
    )
}

#[allow(clippy::too_many_arguments)]
fn handle_events_stream(
    state: &McpHttpServerState,
    scope: &McpInvocationScope,
    headers: &HeaderMap,
    is_stateless: bool,
    req_id: Value,
    params: &Value,
    mut resp_headers: HeaderMap,
    advertises: bool,
) -> Response {
    let Some(ev_name) = params
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return attach_admission_v1(
            (
                StatusCode::OK,
                resp_headers,
                Json(rpc_error(req_id, -32602, "params.name is required.")),
            )
                .into_response(),
            advertises,
        );
    };
    if let Err(msg) = check_mcp_name_header(headers, ev_name, true, is_stateless) {
        return attach_admission_v1(
            (
                StatusCode::BAD_REQUEST,
                resp_headers,
                Json(rpc_error(req_id, -32020, msg)),
            )
                .into_response(),
            advertises,
        );
    }
    if let Err(err_obj) = check_milestone_event_available(scope, ev_name) {
        return attach_admission_v1(
            (
                StatusCode::OK,
                resp_headers,
                Json(json!({ "jsonrpc": "2.0", "id": req_id, "error": err_obj })),
            )
                .into_response(),
            advertises,
        );
    }
    let filter = match parse_milestone_filter_args(params) {
        Ok(f) => f,
        Err(msg) => {
            return attach_admission_v1(
                (
                    StatusCode::OK,
                    resp_headers,
                    Json(rpc_error(req_id, -32602, &msg)),
                )
                    .into_response(),
                advertises,
            );
        }
    };
    let cursor = match params.get("cursor") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => {
            return attach_admission_v1(
                (
                    StatusCode::OK,
                    resp_headers,
                    Json(rpc_error(req_id, -32602, "params.cursor must be a string or null.")),
                )
                    .into_response(),
                advertises,
            );
        }
    };
    let max_age_ms = params.get("maxAgeMs").and_then(Value::as_u64);
    let heartbeat_ms = params.get("heartbeatMs").and_then(Value::as_u64);

    // Subscribe BEFORE reading backlog so live events published concurrently are never dropped.
    let mut live_rx = state.milestones.subscribe_live();
    let caught = state.milestones.poll_page(
        ev_name,
        cursor,
        &filter,
        Some(MILESTONE_MAX_EVENTS),
        max_age_ms,
    );
    let milestones = state.milestones.clone();
    let ev_name_owned = ev_name.to_string();
    let active_cursor = cursor_before_first_or(caught.events.first(), &caught.cursor);
    let initial_seq = parse_cursor_seq(&caught.cursor);
    let stream_guard = ActiveCounterGuard::new(Arc::clone(&state.active_streams));

    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(64);
    tokio::spawn(async move {
        let _stream_guard = stream_guard;
        let mut active_params = json!({
            "cursor": active_cursor,
            "truncated": caught.truncated,
            "_meta": { "io.modelcontextprotocol/subscriptionId": req_id }
        });
        if let Some(hb) = heartbeat_ms {
            active_params["heartbeatMs"] = json!(hb);
        }
        let active_frame = json!({
            "jsonrpc": "2.0",
            "method": "notifications/events/active",
            "params": active_params
        });
        if tx
            .send(Ok(Bytes::from(format!("data: {active_frame}\n\n"))))
            .await
            .is_err()
        {
            return;
        }
        for rec in caught.events {
            let ev_frame = json!({
                "jsonrpc": "2.0",
                "method": "notifications/events/event",
                "params": {
                    "eventId": rec.event_id,
                    "name": ev_name_owned,
                    "timestamp": rec.timestamp,
                    "cursor": rec.cursor,
                    "data": rec.data,
                    "_meta": { "io.modelcontextprotocol/subscriptionId": req_id }
                }
            });
            if tx
                .send(Ok(Bytes::from(format!("data: {ev_frame}\n\n"))))
                .await
                .is_err()
            {
                return;
            }
        }
        let mut last_seq = initial_seq;
        let mut last_cursor = caught.cursor;
        let hb_dur = heartbeat_ms.map(|ms| Duration::from_millis(ms.max(50)));
        let mut next_hb = hb_dur.map(|d| tokio::time::Instant::now() + d);
        loop {
            let item = if let Some(deadline) = next_hb {
                tokio::select! {
                    biased;
                    _ = tx.closed() => break,
                    _ = tokio::time::sleep_until(deadline) => {
                        let hb_frame = json!({
                            "jsonrpc": "2.0",
                            "method": "notifications/events/heartbeat",
                            "params": {
                                "cursor": last_cursor,
                                "_meta": { "io.modelcontextprotocol/subscriptionId": req_id }
                            }
                        });
                        if tx
                            .send(Ok(Bytes::from(format!("data: {hb_frame}\n\n"))))
                            .await
                            .is_err()
                        {
                            break;
                        }
                        next_hb = hb_dur.map(|d| tokio::time::Instant::now() + d);
                        continue;
                    }
                    item = live_rx.recv() => item,
                }
            } else {
                tokio::select! {
                    biased;
                    _ = tx.closed() => break,
                    item = live_rx.recv() => item,
                }
            };
            match item {
                Ok(entry) => {
                    if entry.seq <= last_seq {
                        continue;
                    }
                    if entry.seq > last_seq + 1 {
                        let resync = milestones.poll_page(
                            &ev_name_owned,
                            Some(&last_cursor),
                            &filter,
                            Some(MILESTONE_MAX_EVENTS),
                            max_age_ms,
                        );
                        if resync.truncated {
                            let gap_cursor =
                                cursor_before_first_or(resync.events.first(), &resync.cursor);
                            let gap_frame = json!({
                                "jsonrpc": "2.0",
                                "method": "notifications/events/gap",
                                "params": {
                                    "cursor": gap_cursor,
                                    "_meta": { "io.modelcontextprotocol/subscriptionId": req_id }
                                }
                            });
                            if tx
                                .send(Ok(Bytes::from(format!("data: {gap_frame}\n\n"))))
                                .await
                                .is_err()
                            {
                                break;
                            }
                            next_hb = hb_dur.map(|d| tokio::time::Instant::now() + d);
                        }
                        for rec in resync.events {
                            let rec_seq = parse_cursor_seq(&rec.cursor);
                            if rec_seq <= last_seq {
                                continue;
                            }
                            last_seq = rec_seq;
                            last_cursor = rec.cursor.clone();
                            let ev_frame = json!({
                                "jsonrpc": "2.0",
                                "method": "notifications/events/event",
                                "params": {
                                    "eventId": rec.event_id,
                                    "name": ev_name_owned,
                                    "timestamp": rec.timestamp,
                                    "cursor": rec.cursor,
                                    "data": rec.data,
                                    "_meta": { "io.modelcontextprotocol/subscriptionId": req_id }
                                }
                            });
                            if tx
                                .send(Ok(Bytes::from(format!("data: {ev_frame}\n\n"))))
                                .await
                                .is_err()
                            {
                                return;
                            }
                            next_hb = hb_dur.map(|d| tokio::time::Instant::now() + d);
                        }
                        let resync_seq = parse_cursor_seq(&resync.cursor);
                        if resync_seq >= last_seq {
                            last_seq = resync_seq;
                            last_cursor = resync.cursor;
                        }
                        if entry.seq <= last_seq {
                            continue;
                        }
                    }
                    last_seq = entry.seq;
                    last_cursor = entry.record.cursor.clone();
                    if !milestone_matches(&entry.record, &ev_name_owned, &filter) {
                        continue;
                    }
                    let ev_frame = json!({
                        "jsonrpc": "2.0",
                        "method": "notifications/events/event",
                        "params": {
                            "eventId": entry.record.event_id,
                            "name": ev_name_owned,
                            "timestamp": entry.record.timestamp,
                            "cursor": entry.record.cursor,
                            "data": entry.record.data,
                            "_meta": { "io.modelcontextprotocol/subscriptionId": req_id }
                        }
                    });
                    if tx
                        .send(Ok(Bytes::from(format!("data: {ev_frame}\n\n"))))
                        .await
                        .is_err()
                    {
                        break;
                    }
                    next_hb = hb_dur.map(|d| tokio::time::Instant::now() + d);
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    let resync = milestones.poll_page(
                        &ev_name_owned,
                        Some(&last_cursor),
                        &filter,
                        Some(MILESTONE_MAX_EVENTS),
                        max_age_ms,
                    );
                    if resync.truncated {
                        let gap_cursor =
                            cursor_before_first_or(resync.events.first(), &resync.cursor);
                        let gap_frame = json!({
                            "jsonrpc": "2.0",
                            "method": "notifications/events/gap",
                            "params": {
                                "cursor": gap_cursor,
                                "_meta": { "io.modelcontextprotocol/subscriptionId": req_id }
                            }
                        });
                        if tx
                            .send(Ok(Bytes::from(format!("data: {gap_frame}\n\n"))))
                            .await
                            .is_err()
                        {
                            break;
                        }
                        next_hb = hb_dur.map(|d| tokio::time::Instant::now() + d);
                    }
                    for rec in resync.events {
                        let rec_seq = parse_cursor_seq(&rec.cursor);
                        if rec_seq <= last_seq {
                            continue;
                        }
                        last_seq = rec_seq;
                        last_cursor = rec.cursor.clone();
                        let ev_frame = json!({
                            "jsonrpc": "2.0",
                            "method": "notifications/events/event",
                            "params": {
                                "eventId": rec.event_id,
                                "name": ev_name_owned,
                                "timestamp": rec.timestamp,
                                "cursor": rec.cursor,
                                "data": rec.data,
                                "_meta": { "io.modelcontextprotocol/subscriptionId": req_id }
                            }
                        });
                        if tx
                            .send(Ok(Bytes::from(format!("data: {ev_frame}\n\n"))))
                            .await
                            .is_err()
                        {
                            return;
                        }
                        next_hb = hb_dur.map(|d| tokio::time::Instant::now() + d);
                    }
                    let resync_seq = parse_cursor_seq(&resync.cursor);
                    if resync_seq >= last_seq {
                        last_seq = resync_seq;
                        last_cursor = resync.cursor;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    resp_headers.insert(
        HeaderName::from_static("content-type"),
        HeaderValue::from_static("text/event-stream"),
    );
    resp_headers.insert(
        HeaderName::from_static("cache-control"),
        HeaderValue::from_static("no-cache"),
    );
    attach_admission_v1(
        (
            StatusCode::OK,
            resp_headers,
            Body::from_stream(ReceiverStream::new(rx)),
        )
            .into_response(),
        advertises,
    )
}

fn handle_events_subscribe(
    state: &McpHttpServerState,
    scope: &McpInvocationScope,
    headers: &HeaderMap,
    req_id: Value,
    params: &Value,
    resp_headers: HeaderMap,
    advertises: bool,
) -> Response {
    let Some(ev_name) = params
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return attach_admission_v1(
            (
                StatusCode::OK,
                resp_headers,
                Json(rpc_error(req_id, -32602, "params.name is required.")),
            )
                .into_response(),
            advertises,
        );
    };
    if let Err(msg) = check_mcp_name_header(headers, ev_name, false, false) {
        return attach_admission_v1(
            (
                StatusCode::BAD_REQUEST,
                resp_headers,
                Json(rpc_error(req_id, -32020, msg)),
            )
                .into_response(),
            advertises,
        );
    }
    if let Err(err_obj) = check_milestone_event_available(scope, ev_name) {
        return attach_admission_v1(
            (
                StatusCode::OK,
                resp_headers,
                Json(json!({ "jsonrpc": "2.0", "id": req_id, "error": err_obj })),
            )
                .into_response(),
            advertises,
        );
    }
    let Some(client) = &scope.client else {
        return attach_admission_v1(
            (
                StatusCode::OK,
                resp_headers,
                Json(rpc_error(
                    req_id,
                    -32024,
                    "Webhook delivery needs an outside client's sign-in.",
                )),
            )
                .into_response(),
            advertises,
        );
    };
    let filter = match parse_milestone_filter_args(params) {
        Ok(f) => f,
        Err(msg) => {
            return attach_admission_v1(
                (
                    StatusCode::OK,
                    resp_headers,
                    Json(rpc_error(req_id, -32602, &msg)),
                )
                    .into_response(),
                advertises,
            );
        }
    };
    let Some(delivery) = params.get("delivery").and_then(Value::as_object) else {
        return attach_admission_v1(
            (
                StatusCode::OK,
                resp_headers,
                Json(rpc_error(req_id, -32602, "params.delivery object is required.")),
            )
                .into_response(),
            advertises,
        );
    };
    if delivery.get("mode").and_then(Value::as_str) != Some("webhook") {
        return attach_admission_v1(
            (
                StatusCode::OK,
                resp_headers,
                Json(rpc_error(
                    req_id,
                    -32602,
                    "params.delivery.mode must be 'webhook'.",
                )),
            )
                .into_response(),
            advertises,
        );
    }
    let Some(url_raw) = delivery.get("url").and_then(Value::as_str) else {
        return attach_admission_v1(
            (
                StatusCode::OK,
                resp_headers,
                Json(rpc_error(req_id, -32602, "params.delivery.url must be a string.")),
            )
                .into_response(),
            advertises,
        );
    };
    let parsed_url = match validate_webhook_url(url_raw, &state.webhook_allowed_hosts) {
        Ok(u) => u,
        Err(msg) => {
            return attach_admission_v1(
                (
                    StatusCode::OK,
                    resp_headers,
                    Json(rpc_error(req_id, -32602, &msg)),
                )
                    .into_response(),
                advertises,
            );
        }
    };
    let Some(secret) = delivery.get("secret").and_then(Value::as_str) else {
        return attach_admission_v1(
            (
                StatusCode::OK,
                resp_headers,
                Json(rpc_error(req_id, -32602, "params.delivery.secret must be a string.")),
            )
                .into_response(),
            advertises,
        );
    };
    let Some(secret_bytes) = decode_webhook_secret(secret) else {
        return attach_admission_v1(
            (
                StatusCode::OK,
                resp_headers,
                Json(rpc_error(
                    req_id,
                    -32602,
                    "params.delivery.secret must be whsec_<base64> with at least 24 bytes.",
                )),
            )
                .into_response(),
            advertises,
        );
    };
    let cursor = match params.get("cursor") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => {
            return attach_admission_v1(
                (
                    StatusCode::OK,
                    resp_headers,
                    Json(rpc_error(req_id, -32602, "params.cursor must be a string or null.")),
                )
                    .into_response(),
                advertises,
            );
        }
    };
    let max_age_ms = params.get("maxAgeMs").and_then(Value::as_u64);

    // Subscribe BEFORE reading backlog so concurrent publishes are never missed.
    let mut live_rx = state.milestones.subscribe_live();
    let caught = state.milestones.poll_page(
        ev_name,
        cursor,
        &filter,
        Some(MILESTONE_MAX_EVENTS),
        max_age_ms,
    );

    let (cancel_tx, mut cancel_rx) = watch::channel(false);
    let url_string = parsed_url.to_string();
    let ev_name_owned = ev_name.to_string();
    let resp_cursor = caught.cursor.clone();
    let resp_truncated = caught.truncated;
    let initial_seq = parse_cursor_seq(&caught.cursor);

    let mut signing_secrets = vec![secret_bytes.clone()];
    let sub_id = {
        let mut subs = state.subscriptions.lock().expect("subscriptions lock");
        let existing_pos = subs.iter().position(|s| {
            s.principal == client.session_id
                && s.event_name == ev_name_owned
                && s.url == url_string
        });
        let reused_id = if let Some(pos) = existing_pos {
            let old = subs.remove(pos);
            let _ = old.cancel_tx.send(true);
            if old.secret != secret_bytes {
                signing_secrets.push(old.secret);
            }
            old.id
        } else {
            format!("sub_{}", Uuid::new_v4().simple())
        };
        subs.push(MilestoneWebhookSubscription {
            id: reused_id.clone(),
            principal: client.session_id.clone(),
            event_name: ev_name_owned.clone(),
            url: url_string.clone(),
            secret: secret_bytes,
            cancel_tx,
        });
        reused_id
    };

    let milestones = state.milestones.clone();
    let webhook_client = state.webhook_client.clone();
    let sub_id_task = sub_id.clone();
    tokio::spawn(async move {
        for rec in caught.events {
            if !deliver_webhook_event(
                &webhook_client,
                &url_string,
                &sub_id_task,
                &ev_name_owned,
                &signing_secrets,
                &rec,
                &mut cancel_rx,
            )
            .await
            {
                return;
            }
        }
        let mut last_seq = initial_seq;
        let mut last_cursor = caught.cursor;
        loop {
            let item = tokio::select! {
                biased;
                changed = cancel_rx.changed() => {
                    if changed.is_err() || *cancel_rx.borrow() {
                        break;
                    }
                    continue;
                }
                item = live_rx.recv() => item,
            };
            match item {
                Ok(entry) => {
                    if entry.seq <= last_seq {
                        continue;
                    }
                    if entry.seq > last_seq + 1 {
                        let resync = milestones.poll_page(
                            &ev_name_owned,
                            Some(&last_cursor),
                            &filter,
                            Some(MILESTONE_MAX_EVENTS),
                            max_age_ms,
                        );
                        for rec in resync.events {
                            let rec_seq = parse_cursor_seq(&rec.cursor);
                            if rec_seq <= last_seq {
                                continue;
                            }
                            last_seq = rec_seq;
                            last_cursor = rec.cursor.clone();
                            if !deliver_webhook_event(
                                &webhook_client,
                                &url_string,
                                &sub_id_task,
                                &ev_name_owned,
                                &signing_secrets,
                                &rec,
                                &mut cancel_rx,
                            )
                            .await
                            {
                                return;
                            }
                        }
                        let resync_seq = parse_cursor_seq(&resync.cursor);
                        if resync_seq >= last_seq {
                            last_seq = resync_seq;
                            last_cursor = resync.cursor;
                        }
                        if entry.seq <= last_seq {
                            continue;
                        }
                    }
                    last_seq = entry.seq;
                    last_cursor = entry.record.cursor.clone();
                    if !milestone_matches(&entry.record, &ev_name_owned, &filter) {
                        continue;
                    }
                    if !deliver_webhook_event(
                        &webhook_client,
                        &url_string,
                        &sub_id_task,
                        &ev_name_owned,
                        &signing_secrets,
                        &entry.record,
                        &mut cancel_rx,
                    )
                    .await
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    let resync = milestones.poll_page(
                        &ev_name_owned,
                        Some(&last_cursor),
                        &filter,
                        Some(MILESTONE_MAX_EVENTS),
                        max_age_ms,
                    );
                    for rec in resync.events {
                        let rec_seq = parse_cursor_seq(&rec.cursor);
                        if rec_seq <= last_seq {
                            continue;
                        }
                        last_seq = rec_seq;
                        last_cursor = rec.cursor.clone();
                        if !deliver_webhook_event(
                            &webhook_client,
                            &url_string,
                            &sub_id_task,
                            &ev_name_owned,
                            &signing_secrets,
                            &rec,
                            &mut cancel_rx,
                        )
                        .await
                        {
                            return;
                        }
                    }
                    let resync_seq = parse_cursor_seq(&resync.cursor);
                    if resync_seq >= last_seq {
                        last_seq = resync_seq;
                        last_cursor = resync.cursor;
                    }
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    attach_admission_v1(
        (
            StatusCode::OK,
            resp_headers,
            Json(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": { "id": sub_id, "cursor": resp_cursor, "truncated": resp_truncated }
            })),
        )
            .into_response(),
        advertises,
    )
}

fn handle_events_unsubscribe(
    state: &McpHttpServerState,
    scope: &McpInvocationScope,
    req_id: Value,
    params: &Value,
    resp_headers: HeaderMap,
    advertises: bool,
) -> Response {
    let Some(client) = &scope.client else {
        return attach_admission_v1(
            (
                StatusCode::OK,
                resp_headers,
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": -32023, "message": "Subscription not found.", "data": { "kind": "subscription" } }
                })),
            )
                .into_response(),
            advertises,
        );
    };
    let sub_id = params.get("id").and_then(Value::as_str);
    let ev_name = params.get("name").and_then(Value::as_str);
    let url = params
        .pointer("/delivery/url")
        .and_then(Value::as_str)
        .and_then(|u| Url::parse(u).ok())
        .map(|u| u.to_string());

    let mut subs = state.subscriptions.lock().expect("subscriptions lock");
    let before = subs.len();
    subs.retain(|s| {
        if s.principal != client.session_id {
            return true;
        }
        let remove = if let Some(target_id) = sub_id {
            s.id == target_id
        } else if let (Some(name), Some(target_url)) = (ev_name, url.as_deref()) {
            s.event_name == name && s.url == target_url
        } else {
            false
        };
        if remove {
            let _ = s.cancel_tx.send(true);
            return false;
        }
        true
    });
    if subs.len() == before {
        return attach_admission_v1(
            (
                StatusCode::OK,
                resp_headers,
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": -32023, "message": "Subscription not found.", "data": { "kind": "subscription" } }
                })),
            )
                .into_response(),
            advertises,
        );
    }
    attach_admission_v1(
        (
            StatusCode::OK,
            resp_headers,
            Json(json!({ "jsonrpc": "2.0", "id": req_id, "result": {} })),
        )
            .into_response(),
        advertises,
    )
}

async fn dispatch_tool_call(
    state: &McpHttpServerState,
    scope: &McpInvocationScope,
    req_id: Value,
    name: &str,
    args: Value,
    client_accepts_sse: bool,
) -> ToolCallOutcome {
    if name == TOOL_SEARCH_NAME {
        let Some(thread) = &scope.thread else {
            return ToolCallOutcome::Json(rpc_error(
                req_id,
                -32602,
                "tool_search requires an active T3 thread session.",
            ));
        };
        if !allows_tool(scope, TOOL_SEARCH_NAME) {
            return ToolCallOutcome::Json(rpc_error(
                req_id,
                -32602,
                "tool_search is not permitted under this invocation policy.",
            ));
        }
        if let Some(tool_def) = state.registry.get_tool(TOOL_SEARCH_NAME)
            && let Err(bad_msg) = validate_required_args(&tool_def.input_schema, &args)
        {
            return ToolCallOutcome::Json(rpc_error(req_id, -32602, &bad_msg));
        }
        let Some(query) = args.get("query").and_then(Value::as_str) else {
            return ToolCallOutcome::Json(rpc_error(req_id, -32602, "query must be a string."));
        };
        if query.encode_utf16().count() > 500 {
            return ToolCallOutcome::Json(rpc_error(
                req_id,
                -32602,
                "query exceeds 500 characters.",
            ));
        }
        let mode = scope
            .tool_exposure
            .unwrap_or(McpToolExposureMode::Deferred);
        let search_res = state
            .exposure
            .search(scope, &thread.provider_session_id, query, mode);
        let payload = json!({ "tools": search_res.tools });
        let response_frame = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "content": [{ "type": "text", "text": serde_json::to_string(&payload).unwrap_or_default() }],
                "structuredContent": payload
            }
        });
        if search_res.announce_list_changed && client_accepts_sse {
            let notif = json!({
                "jsonrpc": "2.0",
                "method": "notifications/tools/list_changed",
                "params": {}
            });
            return ToolCallOutcome::SseEvents(vec![notif, response_frame]);
        }
        return ToolCallOutcome::Json(response_frame);
    }

    if name == TOOL_CALL_NAME {
        if scope.thread.is_none() {
            return ToolCallOutcome::Json(rpc_error(
                req_id,
                -32602,
                "tool_call requires an active T3 thread session.",
            ));
        }
        let target_name = args
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if target_name.is_empty() {
            return ToolCallOutcome::Json(rpc_error(req_id, -32602, "name is required."));
        }
        if !allows_tool(scope, TOOL_CALL_NAME)
            || is_operator_request_tool(target_name)
            || target_name == TOOL_CALL_NAME
            || target_name == TOOL_SEARCH_NAME
        {
            return ToolCallOutcome::Json(rpc_error(
                req_id,
                -32602,
                &format!("Cannot invoke '{target_name}' via tool_call."),
            ));
        }
        let target_args = match args.get("arguments") {
            None => json!({}),
            Some(v) if v.is_object() => v.clone(),
            Some(_) => {
                return ToolCallOutcome::Json(rpc_error(
                    req_id,
                    -32602,
                    "arguments must be a JSON object.",
                ));
            }
        };

        let Some(target_tool) = state.registry.get_tool(target_name) else {
            return ToolCallOutcome::Json(rpc_error(
                req_id,
                -32602,
                &format!("Unknown tool '{target_name}'."),
            ));
        };
        let Some(meta) = &target_tool.capability else {
            return ToolCallOutcome::Json(rpc_error(
                req_id,
                -32603,
                &format!("Tool '{target_name}' missing capability metadata."),
            ));
        };
        // Enforce authorization BEFORE schema validation so disabled/forbidden tools never leak schemas.
        if let Err(denial) = authorize_tool_call(
            scope,
            target_name,
            meta.access_class,
            meta.visibility,
            meta.required_capability,
        ) {
            return ToolCallOutcome::Json(rpc_error(
                req_id,
                -32602,
                &format!("Cannot invoke '{target_name}' via tool_call: {}", denial.message),
            ));
        }
        if let Err(bad_msg) = validate_required_args(&target_tool.input_schema, &target_args) {
            return ToolCallOutcome::Json(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "isError": true,
                    "content": [{
                        "type": "text",
                        "text": format!(
                            "{bad_msg}\nExpected inputSchema: {}",
                            serde_json::to_string(&target_tool.input_schema).unwrap_or_default()
                        )
                    }]
                }
            }));
        }
        return ToolCallOutcome::Json(
            invoke_registered_tool(state, scope, req_id, target_name, target_args).await,
        );
    }

    ToolCallOutcome::Json(invoke_registered_tool(state, scope, req_id, name, args).await)
}

async fn invoke_registered_tool(
    state: &McpHttpServerState,
    scope: &McpInvocationScope,
    req_id: Value,
    name: &str,
    args: Value,
) -> Value {
    let Some(tool) = state.registry.get_tool(name) else {
        return rpc_error(req_id, -32602, &format!("Unknown tool '{name}'."));
    };
    let Some(meta) = &tool.capability else {
        return rpc_error(
            req_id,
            -32603,
            &format!("Tool '{name}' missing capability metadata."),
        );
    };
    if let Err(denial) = authorize_tool_call(
        scope,
        name,
        meta.access_class,
        meta.visibility,
        meta.required_capability,
    ) {
        return json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "isError": true,
                "content": [{
                    "type": "text",
                    "text": format!("{}: {}", denial.code, denial.message)
                }]
            }
        });
    }
    if let Err(bad_msg) = validate_required_args(&tool.input_schema, &args) {
        return rpc_error(req_id, -32602, &bad_msg);
    }
    if let Err(mode_err) = validate_requested_mode_ceiling(scope, name, &args) {
        return json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "isError": true,
                "content": [{
                    "type": "text",
                    "text": format!("capability_denied: {mode_err}")
                }]
            }
        });
    }
    if let Err(admission_err) =
        validate_paperclip_admission_binding(state, scope, name, &args).await
    {
        return json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "isError": true,
                "content": [{
                    "type": "text",
                    "text": format!("capability_denied: {admission_err}")
                }]
            }
        });
    }
    match state.executor.execute(scope, name, args).await {
        Ok(result) => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": normalize_mcp_tool_result(result),
        }),
        Err(McpCallError::InvalidParams(msg)) => rpc_error(req_id, -32602, &msg),
        Err(McpCallError::Forbidden(msg)) => rpc_error(req_id, -32003, &msg),
        Err(McpCallError::Internal(msg)) => rpc_error(req_id, -32603, &msg),
    }
}

/// Ensures every MCP `tools/call` response conforms to the MCP `CallToolResult`
/// envelope (`content` + `structuredContent`) expected by the held Node CLI and
/// standard MCP clients, while passing through pre-wrapped envelopes and errors.
fn normalize_mcp_tool_result(result: Value) -> Value {
    if result.get("isError").and_then(Value::as_bool) == Some(true)
        || result.get("structuredContent").is_some()
        || result.get("content").is_some_and(Value::is_array)
    {
        return result;
    }
    let text = serde_json::to_string(&result).unwrap_or_default();
    json!({
        "content": [{ "type": "text", "text": text }],
        "structuredContent": result,
    })
}

fn validate_requested_mode_ceiling(
    scope: &McpInvocationScope,
    tool_name: &str,
    args: &Value,
) -> Result<(), String> {
    if !matches!(
        tool_name,
        "t3_thread_launch"
            | ADMITTED_LAUNCH_TOOL
            | "t3_thread_import"
            | "t3_thread_configure"
            | "delegate_task"
            | "create_threads"
    ) {
        return Ok(());
    }
    let limits = effective_caller_modes(scope);
    let rank_rt = |m: RuntimeMode| match m {
        RuntimeMode::ApprovalRequired => 0u8,
        RuntimeMode::AutoAcceptEdits => 1,
        RuntimeMode::Auto => 2,
        RuntimeMode::FullAccess => 3,
    };
    let rank_int = |m: ProviderInteractionMode| match m {
        ProviderInteractionMode::Plan => 0u8,
        ProviderInteractionMode::Default => 1,
    };
    if let Some(rt_val) = args.get("runtimeMode").filter(|v| !v.is_null())
        && rt_val.as_str() != Some("inherit")
    {
        let requested: RuntimeMode = serde_json::from_value(rt_val.clone())
            .map_err(|_| "Invalid runtimeMode parameter.".to_string())?;
        if rank_rt(requested) > rank_rt(limits.runtime_mode) {
            return Err(format!(
                "Requested runtimeMode {requested:?} exceeds caller ceiling {:?}.",
                limits.runtime_mode
            ));
        }
    }
    if let Some(int_val) = args.get("interactionMode").filter(|v| !v.is_null())
        && int_val.as_str() != Some("inherit")
    {
        let requested: ProviderInteractionMode = serde_json::from_value(int_val.clone())
            .map_err(|_| "Invalid interactionMode parameter.".to_string())?;
        if rank_int(requested) > rank_int(limits.interaction_mode) {
            return Err(format!(
                "Requested interactionMode {requested:?} exceeds caller ceiling {:?}.",
                limits.interaction_mode
            ));
        }
    }
    Ok(())
}

fn parse_strict_model_selection(val: &Value) -> Option<ModelSelection> {
    let obj = val.as_object()?;
    if let Some(opts) = obj.get("options")
        && !opts.is_array()
    {
        return None;
    }
    serde_json::from_value::<ModelSelection>(val.clone()).ok()
}
/// Enforces strict action, primary selection, checkout, thread selection, and child delegation
/// bindings (`PaperclipDispatchPolicy.ts` / `project/handlers.ts` / `McpToolAccess.ts`).
async fn validate_paperclip_admission_binding(
    state: &McpHttpServerState,
    scope: &McpInvocationScope,
    tool_name: &str,
    args: &Value,
) -> Result<(), &'static str> {
    if tool_name == ADMITTED_LAUNCH_TOOL
        || (tool_name == "t3_thread_launch" && scope.paperclip_admission.is_some())
    {
        let Some(admission @ PaperclipAdmission::Start {
            project_id,
            task_snapshot,
            ..
        }) = &scope.paperclip_admission
        else {
            return Err("Starting a Paperclip thread requires its signed 'start' admission.");
        };
        if scope.thread.is_some()
            || !scope.client.as_ref().is_some_and(|c| !c.linked)
            || args.get("scratch").and_then(Value::as_bool) == Some(true)
            || args.get("worktreePath").is_some_and(|path| !path.is_null())
        {
            return Err("Paperclip requires its admitted primary tuple and pinned project checkout.");
        }
        if let Some(rt_val) = args.get("runtimeMode") {
            let Ok(rt) = serde_json::from_value::<RuntimeMode>(rt_val.clone()) else {
                return Err("Invalid runtimeMode for Paperclip launch.");
            };
            if rt != pinned_runtime_mode() {
                return Err("Paperclip launch runtimeMode does not match pinned runtime mode.");
            }
        }
        if let Some(ws) = args.get("workspaceStrategy")
            && ws.get("type").and_then(Value::as_str) != Some("root")
        {
            return Err("Paperclip requires the pinned root project checkout.");
        }
        if task_snapshot.is_some()
            && !args
                .get("message")
                .and_then(Value::as_str)
                .is_some_and(|m| !m.trim().is_empty())
        {
            return Err("A Paperclip implementation launch requires an initial message.");
        }
        let Some(arg_project) = args
            .get("projectId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        else {
            return Err("Paperclip launch requires projectId matching the signed admission.");
        };
        if arg_project != project_id.as_str() {
            return Err("t3_paperclip_thread_launch projectId does not match signed Paperclip admission.");
        }
        let Some(selection) = args
            .get("modelSelection")
            .and_then(parse_strict_model_selection)
        else {
            return Err("Paperclip launch requires modelSelection matching the signed primary tuple.");
        };
        let driver_kind = state
            .paperclip_resolver
            .resolve_driver_kind(&selection.instance_id)
            .await;
        if driver_kind.is_none() || !matches_primary(admission, &selection, driver_kind.as_ref()) {
            return Err("Paperclip launch modelSelection does not match signed primary tuple.");
        }
        let Some(checkout) = state
            .paperclip_resolver
            .resolve_project_checkout(project_id)
            .await
        else {
            return Err("The Paperclip project or checkout could not be verified.");
        };
        if !matches_checkout(
            admission,
            &checkout.project_id,
            &checkout.project_updated_at,
            &checkout.workspace_root,
        ) {
            return Err("The Paperclip project or checkout no longer matches the admission.");
        }
        return Ok(());
    }

    if let Some(admission) = &scope.paperclip_admission {
        match (tool_name, admission) {
            ("t3_thread_send", PaperclipAdmission::Send { thread_id, .. }) => {
                let Some(arg_thread) = args
                    .get("threadId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                else {
                    return Err("t3_thread_send requires threadId matching signed Paperclip admission.");
                };
                if arg_thread != thread_id.as_str() {
                    return Err("t3_thread_send threadId does not match signed Paperclip admission.");
                }
                let Some(thread_state) = state
                    .paperclip_resolver
                    .resolve_thread_state(thread_id)
                    .await
                else {
                    return Err("The Paperclip thread state could not be verified.");
                };
                let driver_kind = state
                    .paperclip_resolver
                    .resolve_driver_kind(&thread_state.model_selection.instance_id)
                    .await;
                if driver_kind.is_none()
                    || !matches_checkout(
                    admission,
                    &thread_state.checkout.project_id,
                    &thread_state.checkout.project_updated_at,
                    &thread_state.checkout.workspace_root,
                ) || !matches_primary(
                    admission,
                    &thread_state.policy.primary,
                    driver_kind.as_ref(),
                ) || !allowed_thread_selection(
                    &thread_state.thread_id,
                    Some(&thread_state.policy),
                    &thread_state.model_selection,
                    driver_kind.as_ref(),
                ) {
                    return Err("Paperclip thread checkout or model selection no longer matches admission.");
                }
            }
            ("t3_thread_send", PaperclipAdmission::Start { .. }) => {
                return Err("Paperclip 'start' admission cannot authorize t3_thread_send.");
            }
            (_, _) => {
                return Err("Signed Paperclip admission is only valid for admitted launch/send tools.");
            }
        }
    } else if matches!(tool_name, "t3_thread_send" | "t3_thread_send_attachments")
        && let Some(tid_str) = args.get("threadId").and_then(Value::as_str)
        && let Ok(tid) = ThreadId::new(tid_str)
        && state.paperclip_resolver.resolve_thread_state(&tid).await.is_some()
    {
        return Err(
            "Paperclip continuations must use the signed thread send operation.",
        );
    }

    // Enforce Paperclip thread selection on `t3_thread_configure` and child bounds on `delegate_task`.
    if tool_name == "t3_thread_configure"
        && let Some(raw_sel) = args.get("modelSelection")
    {
        let Some(tid_str) = args.get("threadId").and_then(Value::as_str) else {
            return Err("threadId is required for t3_thread_configure.");
        };
        if let Ok(tid) = ThreadId::new(tid_str)
            && let Some(thread_state) = state.paperclip_resolver.resolve_thread_state(&tid).await
        {
            let Some(new_sel) = parse_strict_model_selection(raw_sel) else {
                return Err("Invalid modelSelection for Paperclip thread.");
            };
            let driver_kind = state
                .paperclip_resolver
                .resolve_driver_kind(&new_sel.instance_id)
                .await;
            if !allowed_thread_selection(
                &thread_state.thread_id,
                Some(&thread_state.policy),
                &new_sel,
                driver_kind.as_ref(),
            ) {
                return Err("This model selection is not allowed for the Paperclip thread.");
            }
        }
    }

    if tool_name == "delegate_task"
        && let Some(thread) = &scope.thread
        && thread.has_paperclip_policy
    {
        let caller = ThreadId::new(&thread.thread_id).map_err(|_| "Invalid Paperclip caller.")?;
        let Some(parent) = state.paperclip_resolver.resolve_thread_state(&caller).await else {
            return Err("The Paperclip caller checkout could not be verified.");
        };
        if parent.policy.can_delegate == Some(false) {
            return Err("This Paperclip admission forbids delegation.");
        }
        let Some(target_obj) = args.get("target").and_then(Value::as_object) else {
            return Err("A Paperclip delegation requires an explicit target.");
        };
        let instance_id = target_obj
            .get("providerInstanceId")
            .and_then(Value::as_str)
            .unwrap_or(&thread.provider_instance_id);
        let mut selection_json = json!({
            "instanceId": instance_id,
            "model": target_obj.get("model").cloned().unwrap_or(Value::Null),
        });
        if let Some(opts) = target_obj.get("options") {
            let opt_arr: Value = if let Some(map) = opts.as_object() {
                Value::Array(
                    map.iter()
                        .map(|(k, v)| json!({ "id": k, "value": v }))
                        .collect(),
                )
            } else {
                opts.clone()
            };
            selection_json["options"] = opt_arr;
        }
        let Some(sel) = parse_strict_model_selection(&selection_json) else {
            return Err("Invalid delegated target model selection for Paperclip thread.");
        };
        let driver_kind = state
            .paperclip_resolver
            .resolve_driver_kind(&sel.instance_id)
            .await;
        if driver_kind.is_none() || !allowed_child(&sel, driver_kind.as_ref()) {
            return Err("Delegated child model selection is not allowed by Paperclip policy.");
        }
    }

    Ok(())
}

fn validate_required_args(schema: &Value, args: &Value) -> Result<(), String> {
    let Some(obj) = args.as_object() else {
        return Err("arguments must be a JSON object.".to_string());
    };
    let props = schema.get("properties").and_then(Value::as_object);
    if let Some(required) = schema.get("required").and_then(Value::as_array) {
        for req in required {
            let Some(key) = req.as_str() else {
                continue;
            };
            let Some(val) = obj.get(key) else {
                return Err(format!("Missing required parameter '{key}'."));
            };
            if val.is_null() {
                return Err(format!("Required parameter '{key}' must not be null."));
            }
            if let Some(expected_type) = props
                .and_then(|p| p.get(key))
                .and_then(|spec| spec.get("type"))
                .and_then(Value::as_str)
            {
                let valid = match expected_type {
                    "string" => val.as_str().is_some_and(|s| !s.trim().is_empty()),
                    "integer" => val.is_i64() || val.is_u64(),
                    "number" => val.is_number(),
                    "boolean" => val.is_boolean(),
                    "array" => val.is_array(),
                    "object" => val.is_object(),
                    _ => true,
                };
                if !valid {
                    return Err(format!(
                        "Required parameter '{key}' must be a valid non-empty {expected_type}."
                    ));
                }
            }
        }
    }
    Ok(())
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message }
    })
}

/// Checks if a tool is discoverable under `scope` for test assertions and external diagnostics.
pub fn tool_listed_for_scope(state: &McpHttpServerState, scope: &McpInvocationScope, name: &str) -> bool {
    state
        .registry
        .get_tool(name)
        .and_then(|t| t.capability.as_ref())
        .is_some_and(|meta| {
            is_tool_discoverable_for_scope(
                scope,
                name,
                meta.access_class,
                meta.visibility,
                meta.required_capability,
            )
        })
}
