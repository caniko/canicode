#[cfg(test)]
mod tests;

use super::*;
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{Request as HttpRequest, Response, body::{Bytes, Incoming}, service::service_fn};
use hyper_util::rt::TokioIo;
use std::{convert::Infallible, sync::{Arc, Mutex}, time::{Duration, Instant}};
use subtle::ConstantTimeEq;
use tokio::{net::{TcpListener, TcpStream}, time::timeout};
use tokio_rustls::{TlsConnector, rustls::{ClientConfig, RootCertStore}};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

const MAX_BODY: usize = 16 * 1024 * 1024;
const HOST: &str = "api.openai.com";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Open {
    binary: String,
    runtime_mode: String,
    effort: Option<String>,
    model: Option<String>,
    admission: Option<String>,
}

impl Open {
    fn bind_profile(&self, mut profile: Profile, governed: bool) -> Result<Profile> {
        #[cfg(feature="policy-openai")]
        if governed {
            return bind(
                crate::policy::openai::active()?,
                profile,
                self.model.as_deref().context("missing model")?,
                self.effort.as_deref(),
                self.admission.as_deref(),
            );
        }
        ensure!(!governed && self.model.is_none() && self.admission.is_none(), "policy host mismatch");
        if let Some(effort) = self.effort.as_deref() {
            select_effort(&mut profile, effort)?;
        }
        Ok(profile)
    }
}

fn select_effort(profile: &mut Profile, effort: &str) -> Result<()> {
    ensure!(profile.allowed_efforts.iter().any(|e| e == effort), "UNAUTHORIZED_EFFORT");
    profile.effort.replace_range(.., effort);
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Turn { session_id: String, action: String }

#[derive(Default)]
pub(crate) struct Sessions(BTreeMap<String, Session>);

struct Session {
    state: Arc<Mutex<State>>,
    listener: tokio::task::JoinHandle<()>,
}

impl Drop for Session {
    fn drop(&mut self) { self.listener.abort(); }
}

#[derive(Default)]
struct State {
    active: bool,
    in_flight: bool,
    pending_tool: bool,
    failure: Option<&'static str>,
    usage: Option<Usage>,
    requests: Vec<Value>,
    seen_requests: BTreeSet<String>,
    effective: Option<String>,
    hint: Option<&'static str>,
    cancel: CancellationToken,
}

impl State {
    fn transition(&mut self, action: &str) -> Result<Value> {
        match action {
            "begin" if !self.active && !self.in_flight && self.failure.is_none() => {
                if self.cancel.is_cancelled() { self.cancel = CancellationToken::new(); }
                self.active = true;
                self.pending_tool = false;
                self.usage = None;
                self.hint = None;
            }
            "cancel" if !self.active => {}
            "cancel" | "finish_cancelled" if self.active => {
                if action == "finish_cancelled" { self.active = false; }
                self.failure.get_or_insert("CANCELLED");
                self.cancel.cancel();
            }
            "finish" if self.active => {
                self.active = false;
                if self.in_flight || self.usage.is_none() || self.pending_tool {
                    self.failure.get_or_insert("UNVERIFIED_ROUTE");
                    self.cancel.cancel();
                }
            }
            "close" => self.cancel.cancel(),
            _ => anyhow::bail!("invalid or retired wire turn"),
        }
        let mut reply = json!({"failure":self.failure, "usage":self.usage, "effectiveEffort":self.effective, "visualHeuristic": self.hint});
        reply["requests"] = Value::Array(std::mem::take(&mut self.requests));
        // Only a terminal ACP cancellation releases the fence, never a masked end_turn.
        if action == "finish_cancelled" && self.failure == Some("CANCELLED") {
            self.failure = None;
        }
        Ok(reply)
    }
}

fn capability() -> Result<String> {
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(|_| anyhow::anyhow!("session entropy unavailable"))?;
    Ok(URL_SAFE_NO_PAD.encode(random))
}

impl Sessions {

    pub(crate) async fn open(&mut self, input: Open) -> Result<Value> {
        ensure!(self.0.len() < 64, "wire session limit");
        let (profile, upstream) = tokio::task::spawn_blocking(move || {
            let profile: Profile = serde_json::from_slice(&std::fs::read(std::env::var_os("CANICODE_OMP_WIRE_PROFILE").context("wire profile unavailable")?)?)?;
            let profile = input.bind_profile(profile, std::env::var_os("CANICODE_POLICY_PACK").is_some())?;
            profile.verify(&input.binary, &input.runtime_mode).map_err(anyhow::Error::msg)?;
            Ok::<_, anyhow::Error>((profile, Provider::load()?))
        }).await??;
        self.listen(profile, upstream).await
    }

    async fn listen(&mut self, profile: Profile, upstream: impl Upstream + Send + Sync + 'static) -> Result<Value> {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let host = listener.local_addr()?.to_string();
        let id = capability()?;
        let token = capability()?;
        let endpoint = json!({"sessionId":id,"token":token,"baseUrl":format!("http://{host}/v1"),
            "version":profile.version, "config":profile.session_config().map_err(anyhow::Error::msg)?.to_string()});
        let state = Arc::new(Mutex::new(State::default()));
        let guard = Guard { host, bearer: Zeroizing::new(format!("Bearer {token}")), profile, upstream,
            state: Arc::clone(&state), history: tokio::sync::Mutex::new((History::default(), Phase::default(), Hints::default())) };
        // One connection at a time; dropping the IPC owner also drops the in-flight exchange.
        let listener = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let service = service_fn(|request| guard.handle(request));
                let connection = hyper::server::conn::http1::Builder::new().keep_alive(false)
                    .timer(hyper_util::rt::TokioTimer::new()).header_read_timeout(Duration::from_secs(10))
                    .serve_connection(TokioIo::new(socket), service);
                let _ = timeout(Duration::from_secs(8 * 3600 + 60), connection).await;
            }
        });
        self.0.insert(id, Session { state, listener });
        Ok(endpoint)
    }

    pub(crate) fn turn(&mut self, input: Turn) -> Result<Value> {
        let session = self.0.get(&input.session_id).context("unknown wire session")?;
        let result = session.state.lock().map_err(|_| anyhow::anyhow!("wire unavailable"))?.transition(&input.action)?;
        if input.action == "close" { self.0.remove(&input.session_id); }
        Ok(result)
    }
}

struct Provider { tls: TlsConnector, key: Zeroizing<String> }

impl Provider {
    fn load() -> Result<Self> {
        let pem = std::fs::read(std::env::var_os("SSL_CERT_FILE").context("wire trust roots unavailable")?)?;
        let mut roots = RootCertStore::empty();
        for cert in rustls_pemfile::certs(&mut pem.as_slice()) { roots.add(cert?)?; }
        ensure!(!roots.is_empty(), "wire trust roots empty");
        let tls = ClientConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()?.with_root_certificates(roots).with_no_client_auth();
        let key = Zeroizing::new(std::fs::read_to_string(std::env::var_os("CANICODE_OMP_WIRE_KEY_FILE").context("wire credential unavailable")?)?);
        ensure!(!key.trim().is_empty(), "wire credential unavailable");
        Ok(Self { tls: TlsConnector::from(Arc::new(tls)), key })
    }
}

trait Upstream {
    fn request(&self, path: &str, body: Option<&Value>) -> impl Future<Output = Check<Bytes>> + Send;
}

impl Upstream for Provider {
    async fn request(&self, path: &str, body: Option<&Value>) -> Check<Bytes> {
        let socket = TcpStream::connect((HOST, 443)).await.map_err(|_| "PROVIDER_CONNECTION")?;
        let tls = self.tls.connect(HOST.try_into().map_err(|_| "UNVERIFIED_ROUTE")?, socket).await.map_err(|_| "PROVIDER_TLS")?;
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(tls)).await.map_err(|_| "PROVIDER_PROTOCOL")?;
        let mut key = hyper::header::HeaderValue::try_from(format!("Bearer {}", self.key.trim())).map_err(|_| "INVALID_CREDENTIAL")?;
        key.set_sensitive(true);
        let (builder, payload) = match body {
            Some(body) => (HttpRequest::post(path), serde_json::to_vec(body).map_err(|_| "INVALID_REQUEST")?),
            None => (HttpRequest::get(path), Vec::new()),
        };
        let request = builder.header("host", HOST).header("authorization", key)
            .header("content-type", "application/json").body(Full::new(Bytes::from(payload))).map_err(|_| "INVALID_REQUEST")?;
        let exchange = async {
            let response = sender.send_request(request).await.map_err(|_| "PROVIDER_CONNECTION")?;
            match response.status().as_u16() {
                200 => (), 401 | 403 => return Err("PROVIDER_ACCESS_BLOCKED"), 429 => return Err("PROVIDER_RATE_LIMIT"),
                _ => return Err("PROVIDER_REJECTED"),
            }
            Limited::new(response.into_body(), MAX_BODY).collect().await.map(|b| b.to_bytes()).map_err(|_| "TRUNCATED_TRANSPORT")
        };
        tokio::pin!(exchange);
        tokio::select! { biased; result = &mut exchange => result, result = connection => {
            result.map_err(|_| "TRUNCATED_TRANSPORT")?;
            exchange.await
        }}
    }
}

struct Guard<U> {
    host: String,
    bearer: Zeroizing<String>,
    profile: Profile,
    upstream: U,
    state: Arc<Mutex<State>>,
    history: tokio::sync::Mutex<(History, Phase, Hints)>,
}

fn error(status: u16, code: &'static str) -> Response<Full<Bytes>> {
    Response::builder().status(status).header("content-type", "application/json")
        .body(Full::new(Bytes::from(json!({"error":{"code":code,"message":code}}).to_string()))).unwrap()
}

// Hyper can drop the handler when the agent disconnects during cancellation.
struct InFlight<'a>(&'a Mutex<State>);

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        if let Ok(mut state) = self.0.lock() { state.in_flight = false; }
    }
}

impl<U: Upstream> Guard<U> {
    async fn handle(&self, req: HttpRequest<Incoming>) -> Result<Response<Full<Bytes>>, Infallible> {
        if req.headers().get_all("authorization").iter().count() != 1 || !req.headers().get("authorization")
            .is_some_and(|h| bool::from(self.bearer.as_bytes().ct_eq(h.as_bytes()))) {
            return Ok(error(401, "UNAUTHORIZED"));
        }
        let cancel = {
            let Ok(mut state) = self.state.lock() else { return Ok(error(503, "WIRE_UNAVAILABLE")); };
            if state.in_flight || state.failure.is_some() { return Ok(error(409, "WIRE_INACTIVE")); }
            if let Err(code) = self.profile.admit_call(state.active, state.usage.is_some(), state.pending_tool) {
                if state.active { state.failure = Some(code); }
                return Ok(error(409, code));
            }
            state.in_flight = true;
            state.cancel.clone()
        };
        let _in_flight = InFlight(&self.state);
        let result = tokio::select! { biased;
            _ = cancel.cancelled() => Err("CANCELLED"),
            result = self.exchange(req) => result,
        };
        let Ok(mut state) = self.state.lock() else { return Ok(error(503, "WIRE_UNAVAILABLE")); };
        if state.cancel.is_cancelled() { return Ok(error(409, "CANCELLED")); }
        match result {
            Ok(response) => Ok(response),
            Err(code) => { state.failure = Some(code); Ok(error(400, code)) }
        }
    }

    async fn exchange(&self, req: HttpRequest<Incoming>) -> Check<Response<Full<Bytes>>> {
        if req.method() != "POST" || req.uri() != "/v1/responses" || req.uri().authority().is_some()
            || req.headers().get("host").is_none_or(|h| h != self.host.as_str()) || req.headers().contains_key("content-encoding") {
            return Err("UNVERIFIED_ROUTE");
        }
        let payload = timeout(Duration::from_secs(10), Limited::new(req.into_body(), MAX_BODY).collect()).await
            .map_err(|_| "INPUT_TIMEOUT")?.map_err(|_| "INPUT_LIMIT")?.to_bytes();
        let mut body: Value = serde_json::from_slice(&payload).map_err(|_| "INVALID_REQUEST")?;
        let obj = body.as_object_mut().ok_or("INVALID_REQUEST")?;
        obj.entry("service_tier").or_insert(json!("default"));
        // OMP 19.4 supplies the model's maximum and a fresh ACP session UUID.
        // The authorized reserve and stable prompt namespace belong to the host.
        let output = obj.entry("max_output_tokens").or_insert(json!(self.profile.reserved_output));
        if output.as_u64().is_some_and(|n| n > self.profile.reserved_output) {
            *output = json!(self.profile.reserved_output);
        }
        obj.insert("prompt_cache_key".into(), json!(self.profile.cache_key));
        if !obj.contains_key("previous_response_id") {
            let input = body["input"].as_array_mut().ok_or("MISSING_INPUT")?;
            if input.first().is_none_or(|item| item["role"] != "developer") {
                input.insert(0, json!({"role":"developer","content":self.profile.developer}));
            }
        }
        if let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) {
            tools.retain(|t| t["name"].as_str().is_none_or(|name| self.profile.permits_tool(name)));
        }
        let mut session = self.history.lock().await;
        let (history, phase, hints) = &mut *session;
        let request = history.compile(&self.profile, body, None)?;
        let body = &request.body;
        self.profile.admit_count(*phase, 0)?;
        let remaining = Duration::from_millis(self.profile.phase_budget.remaining_active_ms(*phase));
        let count_limit = Duration::from_secs(30);
        let count_timeout = if remaining <= count_limit { "HARD_CHECKPOINT_REQUIRED" } else { "COUNT_UNAVAILABLE" };
        let start = Instant::now();
        let counted = timeout(remaining.min(count_limit), self.upstream.request("/v1/responses/input_tokens", Some(&request.count_input()))).await.map_err(|_| count_timeout)??;
        let tokens = serde_json::from_slice::<Value>(&counted).ok().and_then(|v| v["input_tokens"].as_u64()).filter(|n| *n > 0).ok_or("COUNT_UNAVAILABLE")?;
        phase.active_ms += start.elapsed().as_millis() as u64;
        self.profile.admit_count(*phase, tokens)?;
        let start = Instant::now();
        phase.turns += 1;
        let remaining = Duration::from_millis(self.profile.phase_budget.remaining_active_ms(*phase));
        let mut bytes = timeout(remaining, self.upstream.request("/v1/responses", Some(body))).await.map_err(|_| "HARD_CHECKPOINT_REQUIRED")??;
        let submission_ms = start.elapsed().as_millis() as u64;
        phase.active_ms += submission_ms;
        let stream = body["stream"] == true;
        let mut response: Value = if stream {
            match terminal(&bytes) {
                Ok(response) => response,
                Err(code) => {
                    if let Some(response) = failed_stream_receipt(&bytes) {
                        if let Ok(id) = response_identity(&response, body) {
                            self.record_receipt(&request, &response, id)?;
                        }
                    }
                    return Err(code);
                }
            }
        } else {
            serde_json::from_slice(&bytes).map_err(|_| "TRUNCATED_TRANSPORT")?
        };
        if matches!(request.mode, Mode::Background2h | Mode::Background8h) {
            let id = response["id"].as_str().ok_or("INVALID_PROVIDER_ID")?.to_owned();
            let mut job = Job::new(request.mode, &id, None)?
                .with_phase_budget(self.profile.phase_budget, submission_ms);
            let path = format!("/v1/responses/{id}");
            while let Some(status @ ("queued" | "in_progress")) = response["status"].as_str() {
                let remaining = self.profile.phase_budget.remaining_active_ms(*phase);
                let poll = async {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    job.observe(phase, &id, status, start.elapsed().as_millis() as u64)?;
                    let bytes = timeout(Duration::from_secs(30), self.upstream.request(&path, None)).await.map_err(|_| "JOB_RECONCILIATION_REQUIRED")??;
                    job.observe(phase, &id, status, start.elapsed().as_millis() as u64)?;
                    Ok::<_, &'static str>(bytes)
                };
                bytes = if status == "in_progress" {
                    timeout(Duration::from_millis(remaining), poll).await.map_err(|_| "HARD_CHECKPOINT_REQUIRED")??
                } else {
                    poll.await?
                };
                response = serde_json::from_slice(&bytes).map_err(|_| "TRUNCATED_TRANSPORT")?;
                if response["id"] != id { return Err("UNVERIFIED_JOB"); }
            }
        }
        let accounting = response_identity(&response, body).and_then(|id| {
            self.record_receipt(&request, &response, id)?;
            Ok(id)
        });
        let hint = self.profile.inspect_output(hints, &response)?;
        completed(&response, body)?;
        history.accept(&request, &response, accounting?);
        {
            let mut state = self.state.lock().map_err(|_| "WIRE_UNAVAILABLE")?;
            state.pending_tool = response["output"].as_array().is_some_and(|items|
                items.iter().any(|item| item["type"] == "function_call"));
            if hint.is_some() { state.hint = hint; }
        }
        let content_type = if stream { "text/event-stream" } else { "application/json" };
        Response::builder().header("content-type", content_type).body(Full::new(bytes)).map_err(|_| "INVALID_RESPONSE")
    }

    fn record_receipt(&self, request: &Request, response: &Value, id: &str) -> Check<()> {
        let usage = response_usage(response);
        let mut state = self.state.lock().map_err(|_| "WIRE_UNAVAILABLE")?;
        if !state.seen_requests.insert(id.to_owned()) {
            return Err("UNVERIFIED_RESPONSE");
        }
        state.requests.push(json!({"requestId":id, "usage":usage}));
        if let Some(total) = &mut state.usage { total.add(usage); } else { state.usage = Some(usage); }
        state.effective.clone_from(&request.effective_effort);
        Ok(())
    }
}

// Output validation can stop before the terminal event (e.g. on a refusal delta).
// Recover accounting only from an unambiguous terminal envelope, never from deltas.
fn failed_stream_receipt(bytes: &[u8]) -> Option<Value> {
    let mut response = None;
    for data in std::str::from_utf8(bytes).ok()?.lines().filter_map(|line| line.strip_prefix("data:").map(str::trim)) {
        if data == "[DONE]" && response.is_some() { continue; }
        if response.is_some() { return None; }
        let mut event: Value = serde_json::from_str(data).ok()?;
        let status = match event["type"].as_str() {
            Some("response.completed") => "completed",
            Some("response.incomplete") => "incomplete",
            Some("response.failed") => "failed",
            _ => continue,
        };
        if event["response"]["status"] != status { return None; }
        response = Some(event["response"].take());
    }
    response
}

// No token, patch, or tool delta crosses the boundary before the terminal event.
pub fn terminal(bytes: &[u8]) -> Check<Value> {
    let text = std::str::from_utf8(bytes).map_err(|_| "TRUNCATED_TRANSPORT")?;
    let mut response = None;
    let mut args = BTreeMap::<u64, String>::new();
    let mut calls = BTreeMap::<u64, Value>::new();
    let mut finished = BTreeSet::new();
    for line in text.lines() {
        let Some(data) = line.strip_prefix("data:").map(str::trim) else { continue };
        if data == "[DONE]" && response.is_some() { continue; }
        let event: Value = serde_json::from_str(data).map_err(|_| "TRUNCATED_TRANSPORT")?;
        if response.is_some() { return Err("INVALID_TERMINAL"); }
        match event["type"].as_str() {
            Some("response.completed") => response = Some(event["response"].clone()),
            Some("response.incomplete") => return Err("INCOMPLETE_OUTPUT"),
            Some("response.failed" | "error") => return Err("PROVIDER_FAILURE"),
            Some("response.refusal.delta" | "response.refusal.done") => return Err("PROVIDER_REFUSAL"),
            Some("response.output_item.added" | "response.output_item.done") if event["item"]["type"] == "function_call" => {
                let index = event["output_index"].as_u64().ok_or("INCOMPLETE_OUTPUT")?;
                let item = &event["item"];
                if event["type"] == "response.output_item.added" {
                    if item["arguments"] != "" || calls.insert(index, item.clone()).is_some() {
                        return Err("INVALID_TOOL_STREAM");
                    }
                } else {
                    let start = calls.get(&index).ok_or("INVALID_TOOL_STREAM")?;
                    if !finished.insert(index) || start["name"] != item["name"] || start["call_id"] != item["call_id"]
                        || args.get(&index).map(String::as_str) != item["arguments"].as_str() {
                        return Err("INCOMPLETE_OUTPUT");
                    }
                }
            }
            Some("response.function_call_arguments.delta") => args.entry(event["output_index"].as_u64().ok_or("INCOMPLETE_OUTPUT")?)
                .or_default().push_str(event["delta"].as_str().ok_or("INCOMPLETE_OUTPUT")?),
            Some("response.function_call_arguments.done") => {
                let index = event["output_index"].as_u64().ok_or("INCOMPLETE_OUTPUT")?;
                if args.get(&index).map(String::as_str) != event["arguments"].as_str() { return Err("INCOMPLETE_OUTPUT"); }
            }
            Some(kind) if kind.starts_with("response.") => (),
            _ => return Err("INVALID_STREAM"),
        }
    }
    let response = response.ok_or("TRUNCATED_TRANSPORT")?;
    if calls.len() != finished.len() || calls.len() != args.len() { return Err("INCOMPLETE_OUTPUT"); }
    for (index, value) in args {
        let item = &response["output"][index as usize];
        let call = calls.get(&index).ok_or("INCOMPLETE_OUTPUT")?;
        if item["type"] != "function_call" || item["arguments"] != value || item["name"] != call["name"] || item["call_id"] != call["call_id"] {
            return Err("INCOMPLETE_OUTPUT");
        }
    }
    Ok(response)
}

#[cfg(feature="policy-openai")]
fn bind(
    pack: &crate::policy::openai::Pack,
    mut profile: Profile,
    model: &str,
    effort: Option<&str>,
    admission: Option<&str>,
) -> Result<Profile> {
    use crate::policy::{openai::RouteRequest, pack_settings::{ExecutionModeBinding, ObservationStatus}};
    let receipt: Option<Value> = admission.map(serde_json::from_str).transpose()?;
    let req: RouteRequest = if let Some(receipt) = &receipt {
        ensure!(receipt["snapshot"] == pack.snapshot, "stale policy");
        serde_json::from_value(receipt["input"].clone())?
    } else {
        let selected = effort.unwrap_or(&profile.effort);
        RouteRequest {
            model: Some(model.to_owned()),
            role: Role::Main,
            effort: serde_json::from_value(json!(selected)).map_err(|_| anyhow::anyhow!("UNAUTHORIZED_EFFORT"))?,
            mode: ExecutionModeBinding::Standard,
            grant: false,
            isolated_read_only: false,
            forecast: None,
        }
    };
    let plan = pack.route(&req).map_err(anyhow::Error::msg)?;
    let selected: String = serde_json::from_value(json!(req.effort))?;
    if let Some(receipt) = receipt {
        ensure!(receipt["plan"] == json!(plan), "stale admission");
        ensure!(effort.is_none_or(|e| e == selected), "UNAUTHORIZED_EFFORT");
    }
    let role = req.role;
    if role == Role::Reviewer {
        ensure!(profile.runtime_mode == "approval-required", "review requires isolation");
        profile.tools.retain(|t| t == "read");
        profile.approvals.retain(|tool, _| tool == "read");
    } else if role == Role::Leaf {
        profile.tools.retain(|t| t != T3_DELEGATE);
        profile.approvals.remove(T3_DELEGATE);
    }
    let prompt_role: String = serde_json::from_value(json!(role))?;
    profile.role = Some(role);
    let binding = pack.binding(&plan.route)?;
    ensure!(pack.supports(binding, &ExecutionModeBinding::Standard)
        && (model == binding.provider_model_id || model == binding.display_model_id), "unverified model");
    profile.model.clone_from(&binding.provider_model_id);
    profile.allowed_efforts.retain(|e| binding.allowed_efforts.iter().any(|a| json!(a) == *e));
    select_effort(&mut profile, &selected)?;
    profile.configuration_update &= matches!(binding.configuration_update, ObservationStatus::Supported);
    profile.batch &= binding.batch_verified;
    profile.windows.retain(|w| binding.discounted_background_windows.iter().any(|v| json!(v) == *w));
    profile.phase_budget = pack.document.settings.phase.budget().context("unsafe phase")?;
    let context = &pack.document.settings.context;
    profile.input_budget = InputBudget {
        hard_tokens: ABSOLUTE_HARD_INPUT_TOKENS.min(context.input_hard_tokens),
        soft_tokens: ABSOLUTE_SOFT_INPUT_TOKENS.min(context.input_soft_tokens),
        output_reserve: profile.reserved_output.max(context.output_reserve_tokens),
        checkpoint_reserve: context.checkpoint_reserve_tokens,
    };
    // Keep a stricter request cap without giving up either side's context headroom.
    profile.reserved_output = profile.reserved_output.min(context.output_reserve_tokens);
    profile.developer.clone_from(pack.prompts.get(&prompt_role).context("unbound prompt")?);
    profile.cache_key.push_str(&format!(":{}:{prompt_role}", pack.snapshot));
    Ok(profile)
}
