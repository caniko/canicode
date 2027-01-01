#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use canicode_protocol::auth::{
    AuthAccessTokenResult, AuthAccessTokenTypeLiteral, AuthClientMetadataDeviceType,
    AuthSubjectTokenType, AuthTokenExchangeGrantTypeLiteral, AuthTokenExchangeRequest,
    AuthTokenType,
};
use canicode_protocol::composer_draft::{
    ComposerDraftsStreamEvent, ComposerDraftsSyncInput, ComposerDraftsSyncResult,
    SyncedComposerDraftDeleteReason, SyncedComposerDraftKey, SyncedComposerDraftPayload,
};
use canicode_protocol::environment::{
    ExecutionEnvironmentDescriptor, ROUTE_ENVIRONMENT_DESCRIPTOR, ROUTE_OAUTH_TOKEN,
    ROUTE_ORCHESTRATION_SHELL, ROUTE_ORCHESTRATION_THREAD, ROUTE_WEBSOCKET, ScopedThreadRef,
};
use canicode_protocol::orchestration::{
    OrchestrationV2ShellHttpSnapshot, OrchestrationV2ThreadDetailSnapshot,
};
use canicode_protocol::primitives::{EnvironmentId, ThreadId, TrimmedNonEmptyString};
use canicode_protocol::rpc::{RpcFromClient, RpcFromServer};
use canicode_protocol::{PROTOCOL_HEADER, PROTOCOL_VERSION, PROTOCOL_VERSION_TEXT};
use serde::Serialize;
use serde::de::DeserializeOwned;
use t3_client::native_transport::NativeTransport;
use t3_client::{
    ComposerDraftSyncEngine, HttpMethod, HttpRequest, LocalDraftEdit, LocalDraftTombstone,
    Transport, WebSocketConnectRequest, WebSocketMessage, WebSocketPurpose, WebSocketStream,
};
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;
use url::Url;

mod qr_ffi;
mod terminal_ffi;

pub use qr_ffi::*;
pub use terminal_ffi::*;

uniffi::setup_scaffolding!();

#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum MobileError {
    #[error("Invalid pairing link or server origin")]
    InvalidPairing,
    #[error("Invalid camera frame")]
    InvalidFrame,
    #[error("Invalid protocol data")]
    InvalidData,
    #[error("Environment mismatch")]
    WrongEnvironment,
    #[error("Unsupported orchestration protocol")]
    IncompatibleProtocol,
    #[error("Request failed with HTTP {status}")]
    Http { status: u16 },
    #[error("Transport unavailable")]
    Transport,
    #[error("Closed")]
    Closed,
    #[error("Size limit exceeded")]
    Limit,
    #[error("Read-only terminal")]
    ReadOnly,
    #[error("Terminal operation failed")]
    Terminal,
}

type Result<T, E = MobileError> = std::result::Result<T, E>;

fn decode<T: DeserializeOwned>(json: &str) -> Result<T> {
    serde_json::from_str(json).map_err(|_| MobileError::InvalidData)
}

fn encode<T: Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|_| MobileError::InvalidData)
}

#[derive(uniffi::Record)]
pub struct PairingTarget {
    pub origin: String,
    pub token: String,
}

fn origin(endpoint: &str) -> Result<String> {
    let url = Url::parse(endpoint).map_err(|_| MobileError::InvalidPairing)?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.query().is_some()
    {
        return Err(MobileError::InvalidPairing);
    }
    Ok(url.origin().ascii_serialization())
}

#[uniffi::export]
pub fn parse_pairing_uri(uri: String) -> Result<PairingTarget> {
    let url = Url::parse(&uri).map_err(|_| MobileError::InvalidPairing)?;
    if url.scheme() != "canicode"
        || url.host_str() != Some("pair")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !matches!(url.path(), "" | "/")
        || url.fragment().is_some()
    {
        return Err(MobileError::InvalidPairing);
    }
    let mut endpoint = None;
    let mut token = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "url" if endpoint.is_none() => endpoint = Some(origin(&value)?),
            "token" if token.is_none() && !value.trim().is_empty() => {
                token = Some(value.into_owned());
            }
            _ => return Err(MobileError::InvalidPairing),
        }
    }
    Ok(PairingTarget {
        origin: endpoint.ok_or(MobileError::InvalidPairing)?,
        token: token.ok_or(MobileError::InvalidPairing)?,
    })
}

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

async fn request<T: DeserializeOwned>(transport: &NativeTransport, req: HttpRequest) -> Result<T> {
    let response = transport
        .http_request(req.with_header(PROTOCOL_HEADER, PROTOCOL_VERSION_TEXT))
        .await
        .map_err(|_| MobileError::Transport)?;
    if !response.is_success() {
        return Err(MobileError::Http {
            status: response.status,
        });
    }
    response.json().map_err(|_| MobileError::InvalidData)
}

async fn descriptor(
    transport: &NativeTransport,
    origin: &str,
) -> Result<ExecutionEnvironmentDescriptor> {
    let value: ExecutionEnvironmentDescriptor = request(
        transport,
        HttpRequest::get(format!("{origin}{ROUTE_ENVIRONMENT_DESCRIPTOR}")),
    )
    .await?;
    if value
        .orchestration_protocol_version
        .is_some_and(|v| v != PROTOCOL_VERSION as i64)
    {
        return Err(MobileError::IncompatibleProtocol);
    }
    Ok(value)
}

#[derive(uniffi::Record)]
pub struct ServerRoute {
    pub origin: String,
    pub access_token: String,
}

#[derive(uniffi::Record)]
pub struct PairedEnvironment {
    pub environment_id: String,
    pub label: String,
    pub route: ServerRoute,
    pub scope: String,
    pub expires_in: f64,
}

#[derive(uniffi::Object)]
pub struct ClientSession {
    transport: NativeTransport,
    client_id: TrimmedNonEmptyString,
    environments: Mutex<BTreeMap<EnvironmentId, Arc<EnvironmentSession>>>,
}

#[uniffi::export(async_runtime = "tokio")]
impl ClientSession {
    #[uniffi::constructor]
    pub fn new(client_id: String) -> Result<Arc<Self>> {
        // Never follow a redirect with the form containing the one-time pairing credential.
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(REQUEST_TIMEOUT)
            .build()
            .map_err(|_| MobileError::Transport)?;
        Ok(Arc::new(Self {
            transport: NativeTransport::from_client(client, None),
            client_id: TrimmedNonEmptyString::new(client_id)
                .map_err(|_| MobileError::InvalidData)?,
            environments: Mutex::default(),
        }))
    }

    pub async fn pair(&self, target: PairingTarget) -> Result<PairedEnvironment> {
        let origin = origin(&target.origin)?;
        let descriptor = descriptor(&self.transport, &origin).await?;
        let form = AuthTokenExchangeRequest {
            grant_type: AuthTokenExchangeGrantTypeLiteral::TokenExchange,
            subject_token: TrimmedNonEmptyString::new(target.token)
                .map_err(|_| MobileError::InvalidPairing)?,
            subject_token_type: AuthSubjectTokenType::EnvironmentBootstrap,
            requested_token_type: AuthAccessTokenTypeLiteral::AccessToken,
            scope: None,
            client_label: None,
            client_device_type: Some(AuthClientMetadataDeviceType::Mobile),
            client_os: Some(
                TrimmedNonEmptyString::new("Android").map_err(|_| MobileError::InvalidData)?,
            ),
        };
        let mut req = HttpRequest::get(format!("{origin}{ROUTE_OAUTH_TOKEN}"))
            .with_header("content-type", "application/x-www-form-urlencoded");
        req.method = HttpMethod::Post;
        req.body = Some(
            serde_urlencoded::to_string(form)
                .map_err(|_| MobileError::InvalidData)?
                .into_bytes(),
        );
        let result: AuthAccessTokenResult = request(&self.transport, req).await?;
        if result.token_type != AuthTokenType::Bearer {
            return Err(MobileError::InvalidData);
        }
        Ok(PairedEnvironment {
            environment_id: descriptor.environment_id.to_string(),
            label: descriptor.label.to_string(),
            route: ServerRoute {
                origin,
                access_token: result.access_token.to_string(),
            },
            scope: result.scope.to_string(),
            expires_in: result.expires_in,
        })
    }

    pub fn environment(&self, environment_id: String) -> Result<Arc<EnvironmentSession>> {
        let id = EnvironmentId::new(environment_id).map_err(|_| MobileError::InvalidData)?;
        let mut environments = self.environments.lock().map_err(|_| MobileError::Closed)?;
        if let Some(session) = environments.get(&id) {
            return Ok(Arc::clone(session));
        }
        let session = Arc::new(EnvironmentSession {
            transport: self.transport.clone(),
            id: id.clone(),
            preferred: Mutex::default(),
            drafts: Mutex::new(
                ComposerDraftSyncEngine::new(self.client_id.as_str())
                    .map_err(|_| MobileError::InvalidData)?,
            ),
        });
        environments.insert(id, session.clone());
        Ok(session)
    }

    pub fn forget_environment(&self, environment_id: String) -> Result<()> {
        let id = EnvironmentId::new(environment_id).map_err(|_| MobileError::InvalidData)?;
        self.environments
            .lock()
            .map_err(|_| MobileError::Closed)?
            .remove(&id);
        Ok(())
    }
}

#[derive(uniffi::Object)]
pub struct EnvironmentSession {
    transport: NativeTransport,
    id: EnvironmentId,
    preferred: Mutex<Option<String>>,
    drafts: Mutex<ComposerDraftSyncEngine>,
}

impl EnvironmentSession {
    async fn open(&self, route: &ServerRoute) -> Result<Box<dyn WebSocketStream>> {
        if descriptor(&self.transport, &route.origin)
            .await?
            .environment_id
            != self.id
        {
            return Err(MobileError::WrongEnvironment);
        }
        let req = WebSocketConnectRequest::new(format!("{}{ROUTE_WEBSOCKET}", route.origin))
            .with_header("authorization", format!("Bearer {}", route.access_token))
            .with_header(PROTOCOL_HEADER, PROTOCOL_VERSION_TEXT)
            .with_purpose(WebSocketPurpose::Rpc);
        self.transport
            .open_websocket(req)
            .await
            .map_err(|_| MobileError::Transport)
    }

    fn drafts(&self) -> Result<std::sync::MutexGuard<'_, ComposerDraftSyncEngine>> {
        self.drafts.lock().map_err(|_| MobileError::Closed)
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl EnvironmentSession {
    /// Tries the last working route first. A new connection never replays requests from an old one.
    pub async fn connect(&self, mut routes: Vec<ServerRoute>) -> Result<Arc<RpcConnection>> {
        let preferred = self
            .preferred
            .lock()
            .map_err(|_| MobileError::Closed)?
            .clone();
        routes.retain_mut(|route| {
            let Ok(normalized) = origin(&route.origin) else {
                return false;
            };
            route.origin = normalized;
            true
        });
        if let Some(index) = routes
            .iter()
            .position(|r| Some(&r.origin) == preferred.as_ref())
        {
            routes[..=index].rotate_right(1);
        }
        let mut failure = MobileError::InvalidPairing;
        for route in routes {
            match timeout(REQUEST_TIMEOUT, self.open(&route)).await {
                Ok(Ok(stream)) => {
                    *self.preferred.lock().map_err(|_| MobileError::Closed)? =
                        Some(route.origin.clone());
                    return Ok(RpcConnection::start(self.transport.clone(), route, stream));
                }
                Ok(Err(err)) => failure = err,
                Err(_) => failure = MobileError::Transport,
            }
        }
        Err(failure)
    }

    /// Takes the protocol payload, not a Kotlin-ordered revision or a UTF-8-sorted map.
    pub fn edit_draft(&self, payload_json: String, now_ms: u64) -> Result<String> {
        let payload: SyncedComposerDraftPayload = decode(&payload_json)?;
        let (key, thread_id) = match (&payload.thread_target, &payload.new_target) {
            (Some(t), None) if t.environment_id == self.id => (
                SyncedComposerDraftKey::existing_thread(&self.id, &t.thread_id),
                &t.thread_id,
            ),
            (None, Some(t)) if t.environment_id == self.id => (
                SyncedComposerDraftKey::new_thread(t.draft_id.as_str()),
                &t.thread_id,
            ),
            _ => return Err(MobileError::WrongEnvironment),
        };
        if payload
            .attachments
            .iter()
            .any(|a| a.environment_id != self.id)
        {
            return Err(MobileError::WrongEnvironment);
        }
        let edit = LocalDraftEdit {
            draft_key: key.map_err(|_| MobileError::InvalidData)?,
            kind: payload.kind,
            environment_id: self.id.clone(),
            thread_id: thread_id.clone(),
            payload,
            now_ms,
        };
        let result = self.drafts()?.record_local_edit(edit);
        if !result.payload_status.is_within_limit() {
            return Err(MobileError::Limit);
        }
        encode(&result.record)
    }

    pub fn delete_draft(
        &self,
        key: String,
        executed: bool,
        promoted_thread_id: Option<String>,
        now_ms: u64,
    ) -> Result<String> {
        let draft_key = SyncedComposerDraftKey::new(key).map_err(|_| MobileError::InvalidData)?;
        let mut drafts = self.drafts()?;
        let existing = drafts
            .get_record(&self.id, &draft_key)
            .ok_or(MobileError::InvalidData)?;
        let deletion = LocalDraftTombstone {
            draft_key,
            environment_id: self.id.clone(),
            thread_id: existing.thread_id.clone(),
            kind: existing.kind,
            reason: if executed {
                SyncedComposerDraftDeleteReason::Executed
            } else {
                SyncedComposerDraftDeleteReason::Deleted
            },
            promoted_to: promoted_thread_id
                .map(ThreadId::new)
                .transpose()
                .map_err(|_| MobileError::InvalidData)?
                .map(|thread_id| ScopedThreadRef {
                    environment_id: self.id.clone(),
                    thread_id,
                }),
            now_ms,
        };
        encode(
            &drafts
                .record_local_tombstone(deletion, &BTreeSet::new())
                .record,
        )
    }

    pub fn apply_draft_event(&self, event_json: String, now_ms: u64) -> Result<()> {
        let event: ComposerDraftsStreamEvent = decode(&event_json)?;
        let mut drafts = self.drafts()?;
        match event {
            ComposerDraftsStreamEvent::Snapshot { records } => {
                let state = records
                    .into_iter()
                    .map(|r| (r.draft_key.clone(), r))
                    .collect();
                drafts.apply_environment_state(&self.id, &state, &BTreeSet::new(), now_ms);
            }
            ComposerDraftsStreamEvent::Delta { records } => {
                drafts.acknowledge_sync_result(&self.id, &[], &records, now_ms);
            }
        }
        Ok(())
    }

    pub fn draft_snapshot(&self) -> Result<String> {
        encode(&self.drafts()?.get_all_records())
    }

    /// Non-destructive until the corresponding sync result arrives.
    pub fn pending_draft_batches(&self) -> Result<Vec<String>> {
        self.drafts()?
            .collect_outbound_batches_for_environment(&self.id)
            .into_iter()
            .map(|records| encode(&ComposerDraftsSyncInput { records }))
            .collect()
    }

    pub fn acknowledge_drafts(
        &self,
        batch_json: String,
        result_json: String,
        now_ms: u64,
    ) -> Result<()> {
        let batch: ComposerDraftsSyncInput = decode(&batch_json)?;
        let result: ComposerDraftsSyncResult = decode(&result_json)?;
        self.drafts()?
            .acknowledge_sync_result(&self.id, &batch.records, &result.records, now_ms);
        Ok(())
    }
}

struct Write {
    text: String,
    done: oneshot::Sender<Result<()>>,
}

#[derive(uniffi::Object)]
pub struct RpcConnection {
    transport: NativeTransport,
    route: ServerRoute,
    outgoing: mpsc::Sender<Write>,
    incoming: tokio::sync::Mutex<mpsc::Receiver<String>>,
    disconnected: AtomicBool,
    worker: tokio::task::JoinHandle<()>,
}

impl RpcConnection {
    fn start(
        transport: NativeTransport,
        route: ServerRoute,
        mut stream: Box<dyn WebSocketStream>,
    ) -> Arc<Self> {
        let (outgoing, mut writes) = mpsc::channel::<Write>(8);
        let (reads, incoming) = mpsc::channel(8);
        // The socket has one owner. A waiting reader must never hold a lock needed by a writer.
        let worker = tokio::spawn(async move {
            loop {
                let full = reads.capacity() == 0;
                tokio::select! {
                    _ = reads.reserve(), if full => continue,
                    next = writes.recv() => {
                        let Some(write) = next else { break };
                        let sent = timeout(REQUEST_TIMEOUT, stream.send(WebSocketMessage::Text(write.text))).await;
                        if !matches!(sent, Ok(Ok(()))) {
                            let _ = write.done.send(Err(MobileError::Transport));
                            break;
                        }
                        let _ = write.done.send(Ok(()));
                    }
                    frame = stream.recv(), if !full => {
                        let text = match frame {
                            Some(Ok(WebSocketMessage::Text(text))) => text,
                            Some(Ok(WebSocketMessage::Binary(bytes))) => {
                                let Ok(text) = String::from_utf8(bytes) else { break };
                                text
                            }
                            _ => break,
                        };
                        if reads.try_send(text).is_err() { break; }
                    }
                }
            }
        });
        Arc::new(Self {
            transport,
            route,
            outgoing,
            incoming: incoming.into(),
            disconnected: AtomicBool::new(false),
            worker,
        })
    }

    async fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        if self.disconnected.load(Ordering::Acquire) || self.worker.is_finished() {
            return Err(MobileError::Closed);
        }
        let req = HttpRequest::get(format!("{}{path}", self.route.origin)).with_header(
            "authorization",
            format!("Bearer {}", self.route.access_token),
        );
        request(&self.transport, req).await
    }
}

#[derive(uniffi::Record)]
pub struct ProjectionSnapshot {
    pub sequence: u64,
    pub json: String,
}

#[uniffi::export(async_runtime = "tokio")]
impl RpcConnection {
    pub fn origin(&self) -> String {
        self.route.origin.clone()
    }

    pub async fn shell_snapshot(&self) -> Result<ProjectionSnapshot> {
        let snapshot: OrchestrationV2ShellHttpSnapshot =
            self.get(ROUTE_ORCHESTRATION_SHELL).await?;
        Ok(ProjectionSnapshot {
            sequence: snapshot.snapshot_sequence,
            json: encode(&snapshot)?,
        })
    }

    pub async fn thread_snapshot(&self, thread_id: String) -> Result<ProjectionSnapshot> {
        let id = ThreadId::new(thread_id).map_err(|_| MobileError::InvalidData)?;
        if matches!(id.as_str(), "." | "..") {
            return Err(MobileError::InvalidData);
        }
        let path = ROUTE_ORCHESTRATION_THREAD.replace(
            ":threadId",
            &url::form_urlencoded::byte_serialize(id.as_str().as_bytes())
                .collect::<String>()
                .replace('+', "%20"),
        );
        let snapshot: OrchestrationV2ThreadDetailSnapshot = self.get(&path).await?;
        if snapshot.projection.thread.id != id {
            return Err(MobileError::InvalidData);
        }
        Ok(ProjectionSnapshot {
            sequence: snapshot.snapshot_sequence,
            json: encode(&snapshot)?,
        })
    }

    pub async fn send(&self, frame_json: String) -> Result<()> {
        if self.disconnected.load(Ordering::Acquire) {
            return Err(MobileError::Closed);
        }
        decode::<RpcFromClient>(&frame_json)?;
        let (done, sent) = oneshot::channel();
        self.outgoing
            .send(Write {
                text: frame_json,
                done,
            })
            .await
            .map_err(|_| MobileError::Closed)?;
        sent.await.map_err(|_| MobileError::Closed)?
    }

    pub async fn receive(&self) -> Result<String> {
        let text = self
            .incoming
            .lock()
            .await
            .recv()
            .await
            .ok_or(MobileError::Closed)?;
        if self.disconnected.load(Ordering::Acquire) {
            return Err(MobileError::Closed);
        }
        if text.trim_start().starts_with('[') {
            decode::<Vec<RpcFromServer>>(&text)?;
        } else {
            decode::<RpcFromServer>(&text)?;
        }
        Ok(text)
    }

    pub fn disconnect(&self) {
        self.disconnected.store(true, Ordering::Release);
        self.worker.abort();
    }
}

impl Drop for RpcConnection {
    fn drop(&mut self) {
        self.disconnect();
    }
}
