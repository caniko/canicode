//! Desktop runtime bootstrap, live bridge RPC (`server.getConfig` / `subscribeServerConfig` /
//! `executionPlans.commissioning`), theme synchronization, shortcuts, and `gpui_kit::open_window`.

use std::{
    borrow::Cow,
    collections::HashMap,
    ffi::OsString,
    path::PathBuf,
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicI64, Ordering},
    },
    time::{Duration, Instant},
};

use anyhow::{Context as _, Result, anyhow, bail};
use canicode_protocol::{
    composer_draft::{
        SyncedComposerDraftDeleteReason, SyncedComposerDraftKey, SyncedComposerDraftKind,
        SyncedComposerDraftPayload,
    },
    execution_plans::PolicyCommissioningReport,
    primitives::{EnvironmentId, ProjectId, ThreadId},
    rpc::{
        RpcExit, RpcFromClient, RpcFromServer, RpcRequestId, ServerConfig, ServerConfigStreamEvent,
        SubscribeServerConfigInput, WS_METHOD_EXECUTION_PLANS_COMMISSIONING,
        WS_METHOD_SERVER_GET_CONFIG, WS_METHOD_SUBSCRIBE_SERVER_CONFIG,
    },
};
use canicode_ui::{
    CanicodeWorkspaceView, DesktopWorkspaceModel, WorkspaceCallbacks,
    timeline_projector::{Platform, TimelineProjector},
    timeline_view::TimelineView,
};
use futures::Stream;
use gpui_kit::{self, App, AppContext as _, Entity, Focusable, WindowOptions, div, prelude::*, rgb};
use serde_json::{Value, json};
use t3_client::{
    LocalDraftEdit, LocalDraftTombstone,
    draft_sync::ComposerDraftSyncEngine,
    native_transport::NativeTransport,
    theme::{ThemePreset, default_dark_theme, parse_theme_presets},
    transport::{
        HttpRequest, Transport, WebSocketConnectRequest, WebSocketMessage,
        WebSocketPurpose, WebSocketStream,
    },
};
use tokio::sync::{mpsc, oneshot};

use crate::{
    catalog,
    client_cache::ClientCache,
    lifecycle::{self, Activation, Connections, DesktopHost, Instance, Loopback, QuitShortcut},
    tauri_import::{self, Import},
};

pub const INTER_VARIABLE_TTF: &[u8] = include_bytes!("../assets/InterVariable.ttf");
pub const SETTINGS_THEMES_JSON: &str = include_str!("../assets/settings-themes.json");

#[derive(Clone, Debug)]
pub struct PreGuiCliOutcome {
    pub handled: bool,
    pub output: Option<String>,
}

/// Runs non-GUI CLI operations (`catalog::run` and `--version`) strictly before GUI initialization.
pub fn run_pre_gui_cli(args: impl IntoIterator<Item = OsString>) -> Result<PreGuiCliOutcome> {
    let collected: Vec<OsString> = args.into_iter().collect();
    if collected
        .get(1)
        .and_then(|s| s.to_str())
        .is_some_and(|arg| arg == "--version" || arg == "-V")
    {
        return Ok(PreGuiCliOutcome {
            handled: true,
            output: Some(format!(
                "canicode-desktop {}",
                option_env!("APP_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))
            )),
        });
    }
    if catalog::run(collected.into_iter().skip(1))? {
        return Ok(PreGuiCliOutcome {
            handled: true,
            output: None,
        });
    }
    Ok(PreGuiCliOutcome {
        handled: false,
        output: None,
    })
}

pub fn load_embedded_themes() -> Vec<ThemePreset> {
    parse_theme_presets(SETTINGS_THEMES_JSON).unwrap_or_else(|_| vec![default_dark_theme()])
}

pub fn register_embedded_fonts(cx: &mut App) {
    let _ = cx
        .text_system()
        .add_fonts(vec![Cow::Borrowed(INTER_VARIABLE_TTF)]);
}

#[derive(Clone, Debug)]
pub struct BridgeTarget {
    pub label: String,
    pub origin: String,
    pub bearer_token: Option<String>,
}

#[derive(Clone, Debug)]
pub struct BridgeProbeSummary {
    pub origin: String,
    pub reachable: bool,
    pub authenticated: bool,
    pub rtt_ms: f64,
    pub server_config: Option<ServerConfig>,
    pub commissioning: Option<PolicyCommissioningReport>,
    pub environment_themes: Vec<Value>,
    pub error: Option<String>,
}

/// Multiplexed Effect RPC v4.2.0 client speaking the frozen P0 bridge protocol over `NativeTransport`.
pub struct BridgeRpcClient {
    next_id: AtomicI64,
    tx: mpsc::UnboundedSender<RpcFromClient>,
    unary: Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value>>>>>,
    streams: Arc<Mutex<HashMap<i64, mpsc::UnboundedSender<Result<Value>>>>>,
    socket_task: tokio::task::JoinHandle<()>,
}

impl Drop for BridgeRpcClient {
    fn drop(&mut self) {
        // The socket task owns an ACK sender, so dropping the client cannot close its receiver.
        self.socket_task.abort();
    }
}

impl BridgeRpcClient {
    pub async fn connect(origin: &str, bearer_token: Option<&str>) -> Result<Self> {
        let transport = NativeTransport::new()
            .map_err(|e| anyhow!("transport init failed: {e}"))?
            .with_base_origin(origin);

        let ws_url = origin_to_ws_url(origin)?;
        let mut connect_req = WebSocketConnectRequest::new(ws_url)
            .with_purpose(WebSocketPurpose::Rpc)
            .with_header("x-t3-orchestration-protocol", "2");

        if let Some(token) = bearer_token.filter(|t| !t.trim().is_empty()) {
            connect_req = connect_req.with_header("authorization", format!("Bearer {token}"));
        }
        let stream = transport
            .open_websocket(connect_req)
            .await
            .map_err(|e| anyhow!("bridge websocket connect failed: {e}"))?;
        Ok(Self::from_stream(stream))
    }

    pub fn from_stream(mut stream: Box<dyn WebSocketStream>) -> Self {
        let (tx, mut rx) = mpsc::unbounded_channel::<RpcFromClient>();
        let unary: Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let streams: Arc<Mutex<HashMap<i64, mpsc::UnboundedSender<Result<Value>>>>> =
            Arc::new(Mutex::new(HashMap::new()));

        let unary_r = unary.clone();
        let streams_r = streams.clone();
        let ack_tx = tx.clone();

        let reader = tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    outbound = rx.recv() => {
                        let Some(frame) = outbound else {
                            let _ = stream.close(None).await;
                            break;
                        };
                        if let Ok(text) = serde_json::to_string(&frame)
                            && stream.send(WebSocketMessage::Text(text)).await.is_err()
                        {
                            break;
                        }
                    }
                    inbound = stream.recv() => {
                        let Some(Ok(msg)) = inbound else {
                            break;
                        };
                        let text = match msg {
                            WebSocketMessage::Text(t) => t,
                            WebSocketMessage::Binary(b) => String::from_utf8_lossy(&b).into_owned(),
                            WebSocketMessage::Close(_) => break,
                        };
                        handle_server_frame(&text, &ack_tx, &unary_r, &streams_r);
                    }
                }
            }
            for (_, wait) in unary_r.lock().unwrap_or_else(|e| e.into_inner()).drain() {
                let _ = wait.send(Err(anyhow!("bridge websocket closed")));
            }
            streams_r.lock().unwrap_or_else(|e| e.into_inner()).clear();
        });

        Self {
            next_id: AtomicI64::new(1),
            tx,
            unary,
            streams,
            socket_task: reader,
        }
    }

    pub async fn call(&self, method: &str, payload: Value) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (done_tx, done_rx) = oneshot::channel();
        self.unary
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, done_tx);
        let req = RpcFromClient::Request {
            id: RpcRequestId::Number(id),
            tag: method.to_string(),
            payload,
            headers: vec![("x-t3-orchestration-protocol".to_string(), "2".to_string())],
            is_notification: None,
            discard: None,
            trace_id: None,
            span_id: None,
            sampled: None,
        };
        if self.tx.send(req).is_err() {
            self.unary
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id);
            bail!("bridge rpc writer closed");
        }
        tokio::time::timeout(Duration::from_secs(15), done_rx)
            .await
            .context("bridge rpc call timed out")?
            .context("bridge rpc response dropped")?
    }

    pub fn subscribe_raw(&self, method: &str, payload: Value) -> Result<mpsc::UnboundedReceiver<Result<Value>>> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (chunk_tx, chunk_rx) = mpsc::unbounded_channel();
        self.streams
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, chunk_tx);
        let req = RpcFromClient::Request {
            id: RpcRequestId::Number(id),
            tag: method.to_string(),
            payload,
            headers: vec![("x-t3-orchestration-protocol".to_string(), "2".to_string())],
            is_notification: None,
            discard: None,
            trace_id: None,
            span_id: None,
            sampled: None,
        };
        if self.tx.send(req).is_err() {
            self.streams
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id);
            bail!("bridge rpc writer closed");
        }
        Ok(chunk_rx)
    }

    pub async fn subscribe_server_config(
        &self,
        input: SubscribeServerConfigInput,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<ServerConfigStreamEvent>> + Send>>> {
        let rx = self.subscribe_raw(WS_METHOD_SUBSCRIBE_SERVER_CONFIG, serde_json::to_value(input)?)?;
        let stream = futures::stream::unfold(rx, |mut rx| async move {
            let next = rx.recv().await?;
            let mapped = next.and_then(|val| {
                serde_json::from_value::<ServerConfigStreamEvent>(val)
                    .context("invalid serverConfig stream event")
            });
            Some((mapped, rx))
        });
        Ok(Box::pin(stream))
    }
}

fn rpc_id_to_i64(id: &RpcRequestId) -> Option<i64> {
    match id {
        RpcRequestId::Number(n) => Some(*n),
        RpcRequestId::String(s) => s.parse().ok(),
    }
}

fn handle_server_frame(
    text: &str,
    ack_tx: &mpsc::UnboundedSender<RpcFromClient>,
    unary: &Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value>>>>>,
    streams: &Arc<Mutex<HashMap<i64, mpsc::UnboundedSender<Result<Value>>>>>,
) {
    let Ok(frame) = serde_json::from_str::<Value>(text) else {
        return;
    };
    let frames: Vec<Value> = if let Some(arr) = frame.as_array() {
        arr.clone()
    } else {
        vec![frame]
    };
    for raw in frames {
        let Ok(parsed) = serde_json::from_value::<RpcFromServer>(raw) else {
            continue;
        };
        match parsed {
            RpcFromServer::Exit { request_id, exit } => {
                if let Some(id) = rpc_id_to_i64(&request_id) {
                    let result = match exit {
                        RpcExit::Success { value } => Ok(value),
                        RpcExit::Failure { cause } => Err(anyhow!("rpc failure: {cause:?}")),
                    };
                    if let Some(tx) = unary.lock().unwrap_or_else(|e| e.into_inner()).remove(&id) {
                        let _ = tx.send(result);
                    } else if let Some(tx) =
                        streams.lock().unwrap_or_else(|e| e.into_inner()).remove(&id)
                        && let Err(err) = result
                    {
                        let _ = tx.send(Err(err));
                    }
                }
            }
            RpcFromServer::Chunk { request_id, values } => {
                if let Some(id) = rpc_id_to_i64(&request_id) {
                    let _ = ack_tx.send(RpcFromClient::Ack { request_id });
                    if let Some(tx) = streams
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .get(&id)
                        .cloned()
                    {
                        for value in values {
                            let _ = tx.send(Ok(value));
                        }
                    }
                }
            }
            RpcFromServer::Pong {}
            | RpcFromServer::Defect { .. }
            | RpcFromServer::ClientProtocolError { .. }
            | RpcFromServer::Request { .. } => {}
        }
    }
}

pub fn origin_to_ws_url(origin: &str) -> Result<String> {
    let mut url = url::Url::parse(origin).context("invalid server origin URL")?;
    let scheme = match url.scheme() {
        "http" => "ws",
        "https" => "wss",
        "ws" | "wss" => url.scheme(),
        other => bail!("unsupported origin scheme: {other}"),
    };
    let scheme = scheme.to_string();
    url.set_scheme(&scheme)
        .map_err(|_| anyhow!("failed to set websocket scheme"))?;
    if url.path().is_empty() || url.path() == "/" {
        url.set_path("/ws");
    }
    Ok(url.to_string())
}

/// Probes a live Canicode bridge server over HTTP `/api/auth/session` and, when authenticated,
/// fetches `server.getConfig` (including `environmentThemes`) and optional `executionPlans.commissioning`.
pub async fn probe_bridge_server(target: &BridgeTarget) -> BridgeProbeSummary {
    let started = Instant::now();
    let Ok(transport) = NativeTransport::new().map(|t| t.with_base_origin(&target.origin)) else {
        return BridgeProbeSummary {
            origin: target.origin.clone(),
            reachable: false,
            authenticated: false,
            rtt_ms: started.elapsed().as_secs_f64() * 1_000.0,
            server_config: None,
            commissioning: None,
            environment_themes: Vec::new(),
            error: Some("failed to initialize NativeTransport".to_string()),
        };
    };

    let mut req = HttpRequest::get("/api/auth/session").with_timeout_ms(10_000);
    if let Some(token) = target.bearer_token.as_deref().filter(|t| !t.is_empty()) {
        req = req.with_header("authorization", format!("Bearer {token}"));
    }

    let resp = match transport.http_request(req).await {
        Ok(r) => r,
        Err(err) => {
            return BridgeProbeSummary {
                origin: target.origin.clone(),
                reachable: false,
                authenticated: false,
                rtt_ms: started.elapsed().as_secs_f64() * 1_000.0,
                server_config: None,
                commissioning: None,
                environment_themes: Vec::new(),
                error: Some(err.to_string()),
            };
        }
    };
    let rtt_ms = started.elapsed().as_secs_f64() * 1_000.0;
    let body_json: Value = serde_json::from_slice(&resp.body).unwrap_or(Value::Null);
    let authenticated = body_json["authenticated"].as_bool().unwrap_or(false);

    let mut server_config = None;
    let mut commissioning = None;
    let mut environment_themes = Vec::new();
    let mut rpc_err = None;

    if authenticated || target.bearer_token.is_some() {
        match BridgeRpcClient::connect(&target.origin, target.bearer_token.as_deref()).await {
            Ok(rpc) => match rpc.call(WS_METHOD_SERVER_GET_CONFIG, json!({})).await {
                Ok(raw_cfg) => {
                    if let Some(arr) = raw_cfg["environmentThemes"].as_array() {
                        environment_themes = arr.clone();
                    }
                    if let Ok(cfg) = serde_json::from_value::<ServerConfig>(raw_cfg) {
                        let wants_commissioning = cfg.execution_plans_v1 == Some(true);
                        server_config = Some(cfg);
                        if wants_commissioning
                            && let Ok(raw_comm) =
                                rpc.call(WS_METHOD_EXECUTION_PLANS_COMMISSIONING, json!({})).await
                            && let Ok(parsed) =
                                serde_json::from_value::<PolicyCommissioningReport>(raw_comm)
                        {
                            commissioning = Some(parsed);
                        }
                    }
                }
                Err(err) => rpc_err = Some(err.to_string()),
            },
            Err(err) => rpc_err = Some(err.to_string()),
        }
    }

    BridgeProbeSummary {
        origin: target.origin.clone(),
        reachable: (200..300).contains(&resp.status),
        authenticated,
        rtt_ms,
        server_config,
        commissioning,
        environment_themes,
        error: rpc_err,
    }
}

/// Runs `lifecycle::sync_themes` against a live `BridgeRpcClient` and delivers theme updates
/// asynchronously into the UI channel without polling.
pub fn spawn_theme_subscription(
    handle: &tokio::runtime::Handle,
    rpc: Arc<BridgeRpcClient>,
    theme_tx: async_channel::Sender<Vec<Value>>,
) -> tokio::task::JoinHandle<()> {
    handle.spawn(async move {
        let rpc_get = rpc.clone();
        let rpc_sub = rpc.clone();
        let _ = lifecycle::sync_themes(
            move |method, payload| async move { rpc_get.call(method, payload).await },
            move |_method, input| async move { rpc_sub.subscribe_server_config(input).await },
            move |themes| {
                let _ = theme_tx.try_send(themes.to_vec());
            },
        )
        .await;
    })
}

/// Extracts connection targets from a migrated `desktop-connection-catalog.json` v1 document.
pub fn targets_from_catalog(catalog: &Value) -> Vec<BridgeTarget> {
    let mut out = Vec::new();
    let profiles = catalog["profiles"].as_array();
    let targets = catalog["targets"].as_array();
    let credentials = catalog["credentials"].as_array();

    if let Some(profiles) = profiles {
        for profile in profiles {
            let Some(origin) = profile["httpBaseUrl"].as_str() else {
                continue;
            };
            let conn_id = profile["connectionId"].as_str();
            let label = profile["label"]
                .as_str()
                .or_else(|| {
                    conn_id.and_then(|cid| {
                        targets.and_then(|ts| {
                            ts.iter()
                                .find(|t| t["connectionId"].as_str() == Some(cid))
                                .and_then(|t| t["label"].as_str())
                        })
                    })
                })
                .unwrap_or(origin)
                .to_string();
            let bearer_token = conn_id.and_then(|cid| {
                credentials.and_then(|cs| {
                    cs.iter()
                        .find(|c| c["connectionId"].as_str() == Some(cid))
                        .and_then(|c| {
                            c["credential"]["token"]
                                .as_str()
                                .or_else(|| c["token"].as_str())
                        })
                        .map(str::to_string)
                })
            });
            out.push(BridgeTarget {
                label,
                origin: origin.to_string(),
                bearer_token,
            });
        }
    }
    out
}

pub struct BootstrappedDesktop {
    pub home: PathBuf,
    pub host: Arc<DesktopHost>,
    pub cache: Arc<ClientCache>,
    pub connections: Connections,
    pub loopback: Option<Loopback>,
    pub draft_engine: ComposerDraftSyncEngine,
    pub tauri_import: Import,
    pub recovery_rows: Vec<Value>,
    pub activation_rx: async_channel::Receiver<Activation>,
    pub instance_task: tokio::task::JoinHandle<()>,
}

/// Full non-GUI desktop bootstrap strictly obeying Thread 16's handoff order:
/// 1. Claim single-instance socket (returns `Ok(None)` if forwarded to an active instance).
/// 2. Open off-thread WAL SQLite `ClientCache` and arm `on_sigterm()` before edits.
/// 3. Run `tauri_import::import(&cache)` before draft hydration and read `recovery_rows`.
/// 4. Construct `DesktopHost`, inspect `connections()`, and attach standalone server if unmanaged.
pub async fn bootstrap_desktop(
    home_override: Option<PathBuf>,
    args: &[OsString],
    cwd: &std::path::Path,
) -> Result<Option<BootstrappedDesktop>> {
    let home = lifecycle::home_with_override(home_override)?;
    let activation_req = lifecycle::activation(args, cwd)?;
    let Some(instance) = Instance::claim(&home, &activation_req).await? else {
        return Ok(None);
    };

    let cache = Arc::new(ClientCache::open(home.clone()).await?);
    let sigterm = cache.on_sigterm()?;
    tokio::spawn(sigterm);

    let tauri_import = tauri_import::import(&cache).await?;
    let recovery_rows = tauri_import::recovery_rows(&cache).await?;

    let mut draft_engine = ComposerDraftSyncEngine::new(format!("desktop-{}", uuid::Uuid::new_v4()))
        .map_err(|e| anyhow!("draft engine init failed: {e}"))?;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let host = Arc::new(DesktopHost::new(home.clone()));
    let connections = host.connections().await?;

    let mut env_ids = std::collections::BTreeSet::<String>::new();
    env_ids.insert("local".to_string());
    for row in &recovery_rows {
        if let Some(env) = row["draftThread"]["environmentId"].as_str() {
            env_ids.insert(env.to_string());
        } else if let Some(key) = row["threadKey"].as_str()
            && let Some((env, _)) = key.split_once(':')
        {
            env_ids.insert(env.to_string());
        }
    }
    if let Some(targets) = connections.catalog.as_ref().and_then(|c| c["targets"].as_array()) {
        for target in targets {
            if let Some(env) = target["environmentId"].as_str().or_else(|| target["id"].as_str()) {
                env_ids.insert(env.to_string());
            }
        }
    }
    for raw_env in env_ids {
        if let Ok(env_id) = EnvironmentId::new(&raw_env) {
            draft_engine
                .hydrate_from_cache(&env_id, cache.as_ref(), now_ms)
                .await
                .context("failed to restore cached drafts")?;
        }
    }
    let loopback = if !host.managed() {
        host.attach().await.ok().flatten()
    } else {
        None
    };

    let (tokio_act_tx, mut tokio_act_rx) = mpsc::channel::<Activation>(16);
    let (act_tx, act_rx) = async_channel::bounded::<Activation>(16);
    tokio::spawn(async move {
        while let Some(ev) = tokio_act_rx.recv().await {
            if act_tx.send(ev).await.is_err() {
                break;
            }
        }
    });

    if !args.is_empty() {
        let initial_host = host.clone();
        let initial_tx = tokio_act_tx.clone();
        tokio::spawn(async move {
            initial_host.dispatch(activation_req, &initial_tx).await;
        });
    }
    let serve_host = host.clone();
    let instance_task = tokio::spawn(async move {
        let _ = instance.serve(serve_host, tokio_act_tx).await;
    });

    Ok(Some(BootstrappedDesktop {
        home,
        host,
        cache,
        connections,
        loopback,
        draft_engine,
        tauri_import,
        recovery_rows,
        activation_rx: act_rx,
        instance_task,
    }))
}

type PendingDrafts = HashMap<(EnvironmentId, ThreadId), String>;

#[derive(Clone)]
pub struct DraftWriter {
    pending: Arc<Mutex<PendingDrafts>>,
    wake: async_channel::Sender<()>,
}

impl DraftWriter {
    pub fn start(
        handle: &tokio::runtime::Handle,
        cache: Arc<ClientCache>,
    ) -> (Self, tokio::task::JoinHandle<Result<()>>) {
        let pending = Arc::new(Mutex::new(PendingDrafts::new()));
        let updates = pending.clone();
        let (wake, rx) = async_channel::bounded(1);
        let task = handle.spawn(async move {
            let mut engine = ComposerDraftSyncEngine::new(format!("desktop-{}", uuid::Uuid::new_v4()))
                .map_err(anyhow::Error::msg)?;
            let mut hydrated = std::collections::HashSet::new();
            while rx.recv().await.is_ok() {
                if !rx.is_closed() {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
                let batch = std::mem::take(&mut *updates.lock().unwrap());
                let now_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)?.as_millis() as u64;
                let mut changed = std::collections::HashSet::new();
                for ((environment_id, thread_id), prompt) in batch {
                    if hydrated.insert(environment_id.clone()) {
                        engine.hydrate_from_cache(&environment_id, cache.as_ref(), now_ms).await?;
                    }
                    let draft_key = SyncedComposerDraftKey::existing_thread(&environment_id, &thread_id)
                        .map_err(anyhow::Error::msg)?;
                    let previous = engine.get_record(&environment_id, &draft_key)
                        .filter(|record| record.deleted_at_ms.is_none())
                        .and_then(|record| record.payload.as_ref());
                    if previous.map_or("", |p| p.prompt.as_str()) == prompt {
                        continue;
                    }
                    changed.insert(environment_id.clone());
                    if prompt.is_empty() && previous.is_none_or(|p| p.attachments.is_empty()) {
                        engine.record_local_tombstone(LocalDraftTombstone {
                            draft_key,
                            kind: SyncedComposerDraftKind::Thread,
                            environment_id,
                            thread_id,
                            reason: SyncedComposerDraftDeleteReason::Deleted,
                            promoted_to: None,
                            now_ms,
                        }, &Default::default());
                    } else {
                        let mut payload: SyncedComposerDraftPayload = match previous {
                            Some(existing) => existing.clone(),
                            None => serde_json::from_value(json!({
                                "kind": "thread",
                                "threadTarget": {"environmentId": environment_id, "threadId": thread_id},
                                "prompt": "", "attachments": [],
                            }))?,
                        };
                        payload.prompt = prompt;
                        engine.record_local_edit(LocalDraftEdit {
                            draft_key,
                            kind: SyncedComposerDraftKind::Thread,
                            environment_id,
                            thread_id,
                            payload,
                            now_ms,
                        });
                    }
                }
                for env in changed {
                    engine.persist_to_cache(&env, cache.as_ref(), now_ms).await?;
                }
            }
            Ok(())
        });
        (Self { pending, wake }, task)
    }

    fn save(&self, env: &EnvironmentId, thread: &ThreadId, text: &str) {
        let mut pending = self.pending.lock().unwrap();
        text.clone_into(pending.entry((env.clone(), thread.clone())).or_default());
        // One wake covers all pending threads, including edits made during a write.
        let _ = self.wake.try_send(());
    }

    pub fn close(&self) {
        self.wake.close();
    }
}

/// Builds a default GPUI desktop window via `gpui_kit::open_window` hosting `CanicodeWorkspaceView`.
pub fn open_desktop_window(
    model: DesktopWorkspaceModel,
    host: Arc<DesktopHost>,
    drafts: DraftWriter,
    tokio_handle: tokio::runtime::Handle,
    initial_target: Option<BridgeTarget>,
    activation_rx: async_channel::Receiver<Activation>,
    cx: &mut App,
) -> gpui_kit::Task<Result<(gpui_kit::AnyWindowHandle, Entity<CanicodeWorkspaceView>)>> {
    let quit_shortcut = Arc::new(Mutex::new(QuitShortcut::default()));
    let host_quit = host.clone();

    let callbacks = WorkspaceCallbacks {
        on_draft_change: Some(std::rc::Rc::new(move |env, thread, text| {
            drafts.save(env, thread, text);
        })),
        on_quit_shortcut: Some(std::rc::Rc::new(move |pressed, now| {
            let mode = host_quit.quit_mode();
            quit_shortcut
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .update(mode, pressed, now)
        })),
        ..Default::default()
    };

    let options = WindowOptions {
        ..Default::default()
    };

    gpui_kit::open_window(options, cx, move |window, cx| {
        let projector = TimelineProjector::new(Platform::Desktop)
            .expect("timeline projector worker thread failed to start");
        let timeline = cx.new(|cx| {
            TimelineView::new(
                projector,
                |gap, _, _| {
                    div()
                        .id(format!("history-gap-{}", gap.ordinal))
                        .px_2()
                        .py_1()
                        .rounded_sm()
                        .bg(rgb(0x282d3a))
                        .child(format!("History gap at ordinal {}", gap.ordinal))
                        .into_any_element()
                },
                window,
                cx,
            )
        });

        let view = cx.new(|cx| CanicodeWorkspaceView::new(model, timeline, callbacks, cx));
        window.focus(&view.read(cx).focus_handle(cx), cx);

        if let Some(target) = initial_target {
            let initial_env = view.read(cx).model.active_environment_id.clone();
            let view_themes = view.downgrade();
            let (theme_tx, theme_rx) = async_channel::bounded(16);
            let probe = tokio_handle.spawn(async move {
                let probe = probe_bridge_server(&target).await;
                if probe.server_config.is_some() {
                    tokio::spawn(async move {
                        if let Ok(rpc) = BridgeRpcClient::connect(
                            &target.origin, target.bearer_token.as_deref(),
                        ).await {
                            let _ = spawn_theme_subscription(
                                &tokio::runtime::Handle::current(), Arc::new(rpc), theme_tx,
                            ).await;
                        }
                    });
                }
                probe
            });
            cx.spawn(async move |cx| {
                let Ok(probe) = probe.await else { return };
                let Some(config) = probe.server_config else { return };
                let source = config.environment.environment_id.clone();
                let applied = view_themes.update(cx, |this, cx| {
                    let model = this.model_mut();
                    if model.active_environment_id != source && (
                        model.active_environment_id != initial_env || model.active_thread_id.is_some()
                        || !model.composer_text.is_empty()
                    ) {
                        return false;
                    }
                    model.apply_server_config(&config, probe.commissioning);
                    cx.notify();
                    true
                });
                if !matches!(applied, Ok(true)) {
                    return;
                }
                while let Ok(themes) = theme_rx.recv().await {
                    if view_themes.update(cx, |this, cx| {
                        if this.model.active_environment_id == source {
                            this.model_mut().apply_environment_themes(&themes);
                            cx.notify();
                        }
                    }).is_err() {
                        break;
                    }
                }
            }).detach();
        }

        // Handle single-instance deep-link activations asynchronously (zero idle polling).
        let view_act = view.downgrade();
        let handle = window.window_handle();
        cx.spawn(async move |cx| {
            while let Ok(act) = activation_rx.recv().await {
                if handle.update(cx, |_, window, cx| {
                    window.activate_window();
                    let _ = view_act.update(cx, |this, cx| {
                        let model = this.model_mut();
                        match act {
                            Activation::Reveal => return,
                            Activation::Link(url) => {
                                let thread = url.path().strip_prefix('/')
                                    .and_then(|path| path.split_once('/'))
                                    .filter(|(_, id)| url.host_str() == Some("threads") && !id.contains('/'))
                                    .and_then(|(env, id)| Some((EnvironmentId::new(env).ok()?, ThreadId::new(id).ok()?)));
                                if let Some((env, id)) = thread {
                                    model.select_thread(env, id);
                                } else {
                                    model.composer_status_notice = Some("Unsupported desktop link".into());
                                }
                            }
                            Activation::Workspace { reply, .. } => {
                                let _ = reply.send(false);
                                model.composer_status_notice = Some("Workspace unavailable".into());
                            }
                        }
                        cx.notify();
                    });
                }).is_err() {
                    break;
                }
            }
        })
        .detach();

        view
    })
}

pub fn default_workspace_model(
    connections: &Connections,
    loopback: Option<&Loopback>,
    imported: &Import,
    recovery_rows: &[Value],
) -> DesktopWorkspaceModel {
    let env_id = loopback
        .and_then(|lb| EnvironmentId::new(&lb.environment_id).ok())
        .unwrap_or_else(|| EnvironmentId::new("local").expect("valid env id"));
    let project_id = ProjectId::new("default").expect("valid project id");
    let mut model = DesktopWorkspaceModel::new(
        canicode_ui::canicode_ext::CanicodeExtensionBundle,
        env_id,
        project_id,
        canicode_ui::canicode_ext::i18n::Locale::En,
    );
    model.available_themes = load_embedded_themes();
    if let Some(first) = model.available_themes.first().cloned() {
        model.theme = first;
    }
    model.connection_banner = connections.banner.map(str::to_string);
    model.enrollment_required = connections.enrollment;
    if let Some(lb) = loopback {
        model.server_label = lb.origin.clone();
    } else if let Some(origin) = &connections.managed_origin {
        model.server_label = origin.to_string();
    }
    let migrated_count = match imported {
        Import::Imported { drafts, .. } => *drafts,
        Import::Absent | Import::AlreadyImported => 0,
    };
    model.set_migration_summary(migrated_count, recovery_rows.len());
    model
}

pub fn make_tray_icon() -> Result<tray_icon::Icon> {
    let rgba = vec![0x4f, 0x46, 0xe5, 0xff].repeat(16 * 16);
    tray_icon::Icon::from_rgba(rgba, 16, 16).context("failed to build tray icon")
}

pub fn parse_env_id(raw: &str) -> EnvironmentId {
    EnvironmentId::new(raw).unwrap_or_else(|_| EnvironmentId::new("local").unwrap())
}

pub fn parse_thread_id(raw: &str) -> ThreadId {
    ThreadId::new(raw).unwrap_or_else(|_| ThreadId::new("thread-0").unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pre_gui_cli_handles_version_without_starting_gui() {
        let out = run_pre_gui_cli([OsString::from("canicode-desktop"), OsString::from("--version")])
            .expect("version cli");
        assert!(out.handled);
        assert!(out.output.unwrap().contains("canicode-desktop"));
    }

    #[test]
    fn embedded_themes_and_ws_url_conversion_work() {
        let themes = load_embedded_themes();
        assert!(!themes.is_empty());
        assert_eq!(
            origin_to_ws_url("https://server.vpn.example.org").unwrap(),
            "wss://server.vpn.example.org/ws"
        );
        assert_eq!(
            origin_to_ws_url("http://127.0.0.1:3794").unwrap(),
            "ws://127.0.0.1:3794/ws"
        );
    }

    #[test]
    fn targets_from_catalog_extracts_endpoints_and_bearer_tokens() {
        let catalog = json!({
            "schemaVersion": 1,
            "targets": [
                {
                    "_tag": "BearerConnectionTarget",
                    "connectionId": "conn-atlas",
                    "environmentId": "env-atlas",
                    "label": "Atlas"
                }
            ],
            "profiles": [
                {
                    "_tag": "BearerConnectionProfile",
                    "connectionId": "conn-atlas",
                    "environmentId": "env-atlas",
                    "label": "Atlas",
                    "httpBaseUrl": "https://server.vpn.example.org",
                    "wsBaseUrl": "wss://server.vpn.example.org"
                }
            ],
            "credentials": [
                {
                    "connectionId": "conn-atlas",
                    "credential": {
                        "_tag": "BearerConnectionCredential",
                        "token": "tok-123"
                    }
                }
            ]
        });
        let targets = targets_from_catalog(&catalog);
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].label, "Atlas");
        assert_eq!(targets[0].origin, "https://server.vpn.example.org");
        assert_eq!(targets[0].bearer_token.as_deref(), Some("tok-123"));
    }

    struct MockWs {
        inbound: tokio::sync::mpsc::UnboundedReceiver<WebSocketMessage>,
        outbound: tokio::sync::mpsc::UnboundedSender<WebSocketMessage>,
    }

    impl WebSocketStream for MockWs {
        fn send<'a>(
            &'a mut self,
            message: WebSocketMessage,
        ) -> t3_client::PlatformFuture<'a, std::result::Result<(), t3_client::transport::TransportError>> {
            let tx = self.outbound.clone();
            t3_client::boxed_platform_future(async move {
                tx.send(message)
                    .map_err(|e| t3_client::transport::TransportError::WebSocket(e.to_string()))
            })
        }

        fn recv<'a>(
            &'a mut self,
        ) -> t3_client::PlatformFuture<'a, Option<std::result::Result<WebSocketMessage, t3_client::transport::TransportError>>> {
            t3_client::boxed_platform_future(async move { self.inbound.recv().await.map(Ok) })
        }

        fn close<'a>(
            &'a mut self,
            _frame: Option<t3_client::transport::WebSocketCloseFrame>,
        ) -> t3_client::PlatformFuture<'a, std::result::Result<(), t3_client::transport::TransportError>> {
            t3_client::boxed_platform_future(async { Ok(()) })
        }
    }

    #[tokio::test]
    async fn bridge_rpc_client_syncs_server_get_config_and_live_theme_updates() {
        let (server_to_client_tx, server_to_client_rx) = tokio::sync::mpsc::unbounded_channel();
        let (client_to_server_tx, mut client_to_server_rx) = tokio::sync::mpsc::unbounded_channel();

        let rpc = Arc::new(BridgeRpcClient::from_stream(Box::new(MockWs {
            inbound: server_to_client_rx,
            outbound: client_to_server_tx,
        })));

        let server_task = tokio::spawn(async move {
            // 1. Expect server.getConfig
            let Some(WebSocketMessage::Text(first)) = client_to_server_rx.recv().await else {
                panic!("expected getConfig request");
            };
            let req1: Value = serde_json::from_str(&first).unwrap();
            assert_eq!(req1["tag"], WS_METHOD_SERVER_GET_CONFIG);
            let id1 = req1["id"].clone();
            let mut dark = default_dark_theme();
            dark.id = "env-custom".to_string();
            dark.label = "Env Custom Initial".to_string();
            let exit1 = json!({
                "_tag": "Exit",
                "requestId": id1,
                "exit": {
                    "_tag": "Success",
                    "value": { "environmentThemes": [dark] }
                }
            });
            server_to_client_tx
                .send(WebSocketMessage::Text(exit1.to_string()))
                .unwrap();

            // 2. Expect subscribeServerConfig
            let Some(WebSocketMessage::Text(second)) = client_to_server_rx.recv().await else {
                panic!("expected subscribeServerConfig request");
            };
            let req2: Value = serde_json::from_str(&second).unwrap();
            assert_eq!(req2["tag"], WS_METHOD_SUBSCRIBE_SERVER_CONFIG);
            let id2 = req2["id"].clone();
            let mut updated = default_dark_theme();
            updated.id = "env-custom".to_string();
            updated.label = "Env Custom Updated".to_string();
            let chunk = json!({
                "_tag": "Chunk",
                "requestId": id2,
                "values": [{
                    "version": 1,
                    "type": "environmentThemesUpdated",
                    "payload": { "themes": [updated] }
                }]
            });
            server_to_client_tx
                .send(WebSocketMessage::Text(chunk.to_string()))
                .unwrap();
            let done = json!({
                "_tag": "Exit",
                "requestId": id2,
                "exit": { "_tag": "Success", "value": null }
            });
            server_to_client_tx
                .send(WebSocketMessage::Text(done.to_string()))
                .unwrap();
        });

        let (tx, rx) = async_channel::bounded::<Vec<Value>>(8);
        let sub_task = spawn_theme_subscription(&tokio::runtime::Handle::current(), rpc, tx);
        let first_themes = rx.recv().await.expect("initial themes from server.getConfig");
        let second_themes = rx
            .recv()
            .await
            .expect("live themes from subscribeServerConfig");

        let mut model = DesktopWorkspaceModel::default();
        model.apply_environment_themes(&first_themes);
        assert!(model.select_theme_by_id("env-custom"));
        assert_eq!(model.theme.label, "Env Custom Initial");

        model.apply_environment_themes(&second_themes);
        assert_eq!(model.theme.label, "Env Custom Updated");

        let _ = server_task.await;
        let _ = sub_task.await;
    }
}
