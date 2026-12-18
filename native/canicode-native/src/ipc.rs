use crate::{
    hard_delete_thread::{HardDeleteThread, ScrubSearch},
    pairing::PairingRequest,
    peer_mesh::{MeshClient, MeshStatus, PeerMesh},
    process_monitor::{Snapshot, SnapshotRequest},
    pty::{self, ClosePty, PtyEvent, PtySignal, ResizePty, SpawnPty, WritePty},
    sqlite_maint::Vacuum,
    supervisor::{GetActors, RestartPolicy, RootSupervisor},
    wg_edge::{PeerProxy, StatusRequest, VerifyPeerUrl},
    workspace,
};
use anyhow::{Result, bail};
use futures::StreamExt;
use piying::actor::ActorRef;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt, BufWriter},
    sync::{broadcast, mpsc, watch},
    task::JoinHandle,
};
use tokio_util::{codec::{FramedRead, LinesCodec}, sync::CancellationToken};

const MAX_FRAME: usize = 16 * 1024 * 1024;
const MAX_PENDING_REQUESTS: usize = 256;
const MAX_SESSIONS: usize = 32;

#[derive(Deserialize)]
struct Envelope {
    id: String,
    #[serde(flatten)]
    request: Request,
}

#[derive(Deserialize)]
#[serde(tag = "op", content = "params")]
enum Request {
    #[serde(rename = "core.invoke")]
    Core(Box<crate::orchestration::Invocation>),
    #[cfg(feature = "policy-openai")]
    #[serde(rename = "policy.evaluate")]
    Policy(Value),
    #[cfg(feature = "wire-guard")]
    #[serde(rename = "acp.openWire")]
    OpenWire(crate::policy::wire_guard::Open),
    #[cfg(feature = "wire-guard")]
    #[serde(rename = "acp.wireTurn")]
    WireTurn(crate::policy::wire_guard::Turn),
    #[serde(rename = "health")]
    Health(Empty),
    #[serde(rename = "wg.verifyPeerUrl")]
    Verify(VerifyPeerUrl),
    #[serde(rename = "wg.peerProxy")]
    PeerProxy(Empty),
    #[serde(rename = "wg.status")]
    WgStatus(StatusRequest),
    #[serde(rename = "wg.pairingInfo")]
    Pairing(PairingRequest),
    #[serde(rename = "pty.spawn")]
    PtySpawn(SpawnRequest),
    #[serde(rename = "pty.write")]
    PtyWrite(WriteRequest),
    #[serde(rename = "pty.resize")]
    PtyResize(ResizeRequest),
    #[serde(rename = "pty.signal")]
    PtySignal(SignalRequest),
    #[serde(rename = "pty.close")]
    PtyClose(PtyKey),
    #[serde(rename = "process.snapshot")]
    Snapshot(SnapshotRequest),
    #[serde(rename = "workspace.list")]
    List(workspace::List),
    #[serde(rename = "workspace.search")]
    Search(workspace::Search),
    #[serde(rename = "workspace.watch")]
    Watch(WatchRequest),
    #[serde(rename = "workspace.unwatch")]
    Unwatch(WatchKey),
    #[serde(rename = "workspace.gitStatus")]
    Git(workspace::GitStatus),
    #[serde(rename = "sqlite.hardDeleteThread")]
    HardDelete(HardDeleteThread),
    #[serde(rename = "sqlite.scrubSearch")]
    ScrubSearch(ScrubSearch),
    #[serde(rename = "sqlite.vacuum")]
    Vacuum(VacuumRequest),
    #[serde(rename = "peerMesh.status")]
    MeshStatus(Empty),
    #[serde(rename = "peerMesh.ping")]
    MeshPing(MeshPingRequest),
}

#[derive(Deserialize)]
struct Empty {}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MeshPingRequest {
    peer_id: String,
    #[serde(alias = "multiaddr")]
    address: String,
    nonce: Option<u64>,
}

#[derive(Clone)]
struct MeshIpc {
    status: watch::Receiver<MeshStatus>,
    client: Option<MeshClient>,
}

impl MeshIpc {
    async fn ping(&self, request: MeshPingRequest) -> Result<Value> {
        let result = async {
            let Some(client) = &self.client else {
                let status = self.status.borrow();
                bail!("{}", status.error.as_deref().unwrap_or("peer mesh is disabled"));
            };
            let peer = request
                .peer_id
                .parse::<libp2p::PeerId>()
                .map_err(|_| anyhow::anyhow!("invalid peer ID"))?;
            let address = request
                .address
                .parse::<libp2p::Multiaddr>()
                .map_err(|_| anyhow::anyhow!("invalid peer mesh multiaddress"))?;
            client
                .ping(peer, address, request.nonce.unwrap_or_default())
                .await
        }
        .await;
        match result {
            Ok(ping) => Ok(json!({
                "ok": true,
                "peerId": request.peer_id,
                "rttMs": ping.rtt_ms,
                "peerStatus": ping.peer_status,
            })),
            Err(error) => Ok(json!({
                "ok": false,
                "peerId": request.peer_id,
                "error": error.to_string(),
            })),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpawnRequest {
    session_id: String,
    cwd: Option<PathBuf>,
    cols: u16,
    rows: u16,
    shell: Option<String>,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
    #[serde(default)]
    replace_env: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WriteRequest {
    session_id: String,
    data_base64: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResizeRequest {
    session_id: String,
    cols: u16,
    rows: u16,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SignalRequest {
    session_id: String,
    signal: PtySignal,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PtyKey {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WatchRequest {
    watch_id: String,
    roots: Vec<PathBuf>,
    debounce_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WatchKey {
    watch_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VacuumRequest {
    db_path: PathBuf,
}

struct OwnedTask(JoinHandle<()>);
impl Drop for OwnedTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

struct PtyConnection {
    actor: ActorRef<pty::PtyActor>,
    stream: OwnedTask,
}
impl Drop for PtyConnection {
    fn drop(&mut self) {
        self.actor.kill();
    }
}

struct Connection {
    #[cfg(feature = "wire-guard")]
    wires: crate::policy::wire_guard::Sessions,
    root: ActorRef<RootSupervisor>,
    ptys: HashMap<String, PtyConnection>,
    watches: HashMap<String, OwnedTask>,
    events: mpsc::Sender<Value>,
    mesh: MeshIpc,
    cancel: CancellationToken,
    peer_proxy: Option<PeerProxy>,
}

fn actor_error<E: std::fmt::Display>(err: E) -> anyhow::Error {
    anyhow::anyhow!("{err}")
}

fn event(name: &str, payload: Value) -> Value {
    json!({"event":name,"payload":payload})
}

fn default_shell() -> String {
    if cfg!(windows) {
        std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into())
    } else {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into())
    }
}

impl Connection {
    fn pty(&self, id: &str) -> Result<&ActorRef<pty::PtyActor>> {
        self.ptys
            .get(id)
            .map(|s| &s.actor)
            .ok_or_else(|| anyhow::anyhow!("unknown PTY session"))
    }

    async fn dispatch(&mut self, req: Request) -> Result<Value> {
        let actors = self.root.ask(GetActors).await.map_err(actor_error)?;
        Ok(match req {
            Request::Core(input) => crate::orchestration::invoke(*input).await?,
            #[cfg(feature = "policy-openai")]
            Request::Policy(input) => tokio::task::spawn_blocking(move || crate::policy::openai::evaluate(input)).await??,
            #[cfg(feature = "wire-guard")]
            Request::OpenWire(input) => self.wires.open(input).await?,
            #[cfg(feature = "wire-guard")]
            Request::WireTurn(input) => self.wires.turn(input)?,
            Request::Health(_) => {
                let names = actors.names();
                let status = actors
                    .wg_edge
                    .ask(StatusRequest { wg_interface: None })
                    .await
                    .map_err(actor_error)?;
                let interfaces: Vec<_> = status
                    .interfaces
                    .into_iter()
                    .map(|iface| iface.name)
                    .collect();
                json!({"version":env!("CARGO_PKG_VERSION"),"actors":names,"wgInterfaces":interfaces,"sqliteVacuum":true,"sqliteHardDeleteThread":true,"sqliteScrubSearch":true})
            }
            Request::Verify(msg) => {
                serde_json::to_value(actors.wg_edge.ask(msg).await.map_err(actor_error)?)?
            }
            Request::PeerProxy(_) => {
                if let Some(proxy) = &self.peer_proxy {
                    proxy.endpoint()
                } else {
                    let proxy = PeerProxy::start(self.cancel.clone()).await?;
                    let endpoint = proxy.endpoint();
                    self.peer_proxy = Some(proxy);
                    endpoint
                }
            }
            Request::WgStatus(msg) => {
                serde_json::to_value(actors.wg_edge.ask(msg).await.map_err(actor_error)?)?
            }
            Request::Pairing(msg) => {
                serde_json::to_value(actors.wg_edge.ask(msg).await.map_err(actor_error)?)?
            }
            Request::PtySpawn(msg) => {
                self.ptys
                    .retain(|_, owner| owner.actor.is_alive() || !owner.stream.0.is_finished());
                if self.ptys.len() >= MAX_SESSIONS {
                    bail!("too many PTY sessions");
                }
                if msg.session_id.is_empty()
                    || msg.session_id.len() > 128
                    || self.ptys.contains_key(&msg.session_id)
                {
                    bail!("invalid or duplicate PTY session ID");
                }
                let mut session = actors
                    .pty
                    .ask(SpawnPty {
                        command: msg.shell.unwrap_or_else(default_shell),
                        args: msg.args,
                        cwd: msg.cwd,
                        env: msg.env,
                        replace_env: msg.replace_env,
                        cols: msg.cols,
                        rows: msg.rows,
                    })
                    .await
                    .map_err(actor_error)?;
                let pid = session.pid;
                let device = session.device.take();
                let actor = session.actor.clone();
                let out = self.events.clone();
                let id = msg.session_id.clone();
                let stream = tokio::spawn(async move {
                    loop {
                        let (message, exited) = match session.events.recv().await {
                            Ok(PtyEvent::Output(bytes)) => (
                                event(
                                    "pty.output",
                                    json!({"sessionId":id,"dataBase64":pty::encode_base64(&bytes)}),
                                ),
                                false,
                            ),
                            Ok(PtyEvent::Exit(code)) => (
                                event("pty.exit", json!({"sessionId":id,"exitCode":code})),
                                true,
                            ),
                            Err(broadcast::error::RecvError::Lagged(_)) => {
                                session.actor.kill();
                                (
                                    event(
                                        "pty.error",
                                        json!({"sessionId":id,"message":"PTY consumer fell behind; session closed"}),
                                    ),
                                    true,
                                )
                            }
                            Err(broadcast::error::RecvError::Closed) => break,
                        };
                        if out.send(message).await.is_err() || exited {
                            break;
                        }
                    }
                });
                self.ptys.insert(
                    msg.session_id.clone(),
                    PtyConnection {
                        actor,
                        stream: OwnedTask(stream),
                    },
                );
                json!({"sessionId":msg.session_id,"pid":pid,"device":device})
            }
            Request::PtyWrite(msg) => {
                let bytes = pty::decode_base64(&msg.data_base64)?;
                let written = bytes.len();
                self.pty(&msg.session_id)?
                    .ask(WritePty(bytes))
                    .await
                    .map_err(actor_error)?;
                json!({"written":written})
            }
            Request::PtyResize(msg) => {
                self.pty(&msg.session_id)?
                    .ask(ResizePty {
                        cols: msg.cols,
                        rows: msg.rows,
                    })
                    .await
                    .map_err(actor_error)?;
                json!({"resized":true})
            }
            Request::PtySignal(msg) => {
                self.pty(&msg.session_id)?
                    .ask(msg.signal)
                    .await
                    .map_err(actor_error)?;
                json!({"signaled":true})
            }
            Request::PtyClose(msg) => {
                let closed = if let Some(mut session) = self.ptys.remove(&msg.session_id) {
                    if session.actor.is_alive() {
                        let _ = session.actor.ask(ClosePty).await;
                    }
                    session.actor.wait_for_shutdown().await;
                    let _ = (&mut session.stream.0).await;
                    true
                } else {
                    false
                };
                json!({"closed":closed})
            }
            Request::Snapshot(msg) => {
                serde_json::to_value(if let Some(actor) = actors.process_monitor {
                    actor.ask(msg).await.map_err(actor_error)?
                } else {
                    Snapshot {
                        disabled: true,
                        processes: Vec::new(),
                    }
                })?
            }
            Request::List(msg) => {
                json!({"entries":actors.workspace.ask(msg).await.map_err(actor_error)?})
            }
            Request::Search(msg) => {
                json!({"matches":actors.workspace.ask(msg).await.map_err(actor_error)?})
            }
            Request::Watch(msg) => {
                if self.watches.len() >= MAX_SESSIONS {
                    bail!("too many workspace watches");
                }
                if msg.watch_id.is_empty()
                    || msg.watch_id.len() > 128
                    || self.watches.contains_key(&msg.watch_id)
                {
                    bail!("invalid or duplicate workspace watch ID");
                }
                let mut watcher = actors
                    .workspace
                    .ask(workspace::Watch {
                        roots: msg.roots,
                        debounce_ms: msg.debounce_ms,
                    })
                    .await
                    .map_err(actor_error)?;
                let out = self.events.clone();
                let id = msg.watch_id.clone();
                let stream = tokio::spawn(async move {
                    while let Some(changes) = watcher.events.recv().await {
                        if out
                            .send(event(
                                "workspace.changed",
                                json!({"watchId":id,"paths":changes.paths,"rescan":changes.rescan}),
                            ))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                });
                self.watches.insert(msg.watch_id.clone(), OwnedTask(stream));
                json!({"watchId":msg.watch_id,"watching":true})
            }
            Request::Unwatch(msg) => {
                let removed = self.watches.remove(&msg.watch_id).is_some();
                json!({"watchId":msg.watch_id,"unwatched":removed})
            }
            Request::Git(msg) => {
                serde_json::to_value(actors.workspace.ask(msg).await.map_err(actor_error)?)?
            }
            Request::HardDelete(msg) => {
                serde_json::to_value(actors.sqlite.ask(msg).await.map_err(actor_error)?)?
            }
            Request::ScrubSearch(msg) => {
                serde_json::to_value(actors.sqlite.ask(msg).await.map_err(actor_error)?)?
            }
            Request::Vacuum(msg) => {
                actors.sqlite.ask(Vacuum(msg.db_path)).await.map_err(actor_error)?;
                Value::Null
            }
            Request::MeshStatus(_) => serde_json::to_value(&*self.mesh.status.borrow())?,
            Request::MeshPing(msg) => self.mesh.ping(msg).await?,
        })
    }
}

async fn write(out: &mut (impl AsyncWrite + Unpin), message: &Value) -> Result<()> {
    let encoded = serde_json::to_vec(message)?;
    if encoded.len() > MAX_FRAME {
        bail!("IPC response exceeds frame limit");
    }
    out.write_all(&encoded).await?;
    out.write_all(b"\n").await?;
    out.flush().await?;
    Ok(())
}

async fn serve(
    root: ActorRef<RootSupervisor>,
    mesh: MeshIpc,
    input: impl AsyncRead + Unpin,
    out: impl AsyncWrite + Unpin,
    cancel: CancellationToken,
) -> Result<()> {
    let (events, mut pending) = mpsc::channel(128);
    let mut conn = Connection {
        #[cfg(feature = "wire-guard")]
        wires: Default::default(),
        root: root.clone(),
        mesh,
        ptys: HashMap::new(),
        watches: HashMap::new(),
        events: events.clone(),
        cancel: cancel.clone(),
        peer_proxy: None,
    };
    let (requests, mut frames) = mpsc::channel::<String>(MAX_PENDING_REQUESTS);
    let (replies, mut responses) = mpsc::channel(1);
    let mut out = BufWriter::new(out);
    let dispatch = async {
        loop {
            let Some(line) = frames.recv().await else { return Ok(()); };
            let response = match serde_json::from_str::<Envelope>(&line) {
                Ok(msg) => match conn.dispatch(msg.request).await {
                    Ok(result) => json!({"id":msg.id,"ok":true,"result":result}),
                    Err(err) => json!({"id":msg.id,"ok":false,"error":{"code":"native","message":err.to_string()}}),
                },
                Err(_) => request_error(&line, "invalid_request", "Unknown operation or invalid parameters")?,
            };
            replies.send(response).await?;
        }
    };
    let writer = async {
        while let Some(response) = tokio::select! {
            response = responses.recv() => response,
            event = pending.recv() => event,
        } {
            write(&mut out, &response).await?;
        }
        Ok(())
    };
    let result = tokio::select! {
        biased;
        result = until_disconnect(input, requests, events.clone(), cancel.clone(), async {
            tokio::try_join!(dispatch, writer).map(|_| ())
        }) => result,
        () = root.wait_for_shutdown() => Ok(()),
    };
    cancel.cancel();
    if let Some(proxy) = &mut conn.peer_proxy {
        proxy.wait().await;
    }
    for session in conn.ptys.values() {
        session.actor.kill();
    }
    futures::future::join_all(
        conn.ptys
            .values()
            .map(|session| session.actor.wait_for_shutdown()),
    )
    .await;
    result
}

fn request_error(line: &str, code: &str, message: &str) -> Result<Value> {
    #[derive(Deserialize)]
    struct RequestId { id: String }
    let RequestId { id } = serde_json::from_str(line)?;
    Ok(json!({"id":id,"ok":false,"error":{"code":code,"message":message}}))
}

async fn until_disconnect(
    input: impl AsyncRead + Unpin,
    requests: mpsc::Sender<String>,
    events: mpsc::Sender<Value>,
    cancel: CancellationToken,
    dispatch: impl Future<Output = Result<()>>,
) -> Result<()> {
    let read = async {
        let mut lines = FramedRead::new(input, LinesCodec::new_with_max_length(MAX_FRAME));
        while let Some(line) = lines.next().await {
            match requests.try_send(line?) {
                Ok(()) => {}
                Err(mpsc::error::TrySendError::Full(line)) => {
                    let response = request_error(&line, "overloaded", "IPC request queue is full")?;
                    events.send(response).await?;
                }
                Err(mpsc::error::TrySendError::Closed(_)) => return Ok(()),
            }
        }
        Ok(())
    };
    tokio::select! {
        biased;
        () = cancel.cancelled() => Ok(()),
        result = read => { cancel.cancel(); result },
        result = dispatch => result,
    }
}

pub async fn shutdown_signal() -> Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate())?;
        let mut interrupt = signal(SignalKind::interrupt())?;
        tokio::select! { _ = term.recv() => {}, _ = interrupt.recv() => {} }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await?;
    Ok(())
}

pub async fn run(socket: Option<PathBuf>) -> Result<()> {
    let (status, receiver) = watch::channel(MeshStatus::default());
    let mut mesh = MeshIpc {
        status: receiver,
        client: None,
    };
    let _mesh_task = match PeerMesh::from_env().await {
        Ok(Some(node)) => {
            let (client, requests) = PeerMesh::channel();
            mesh.client = Some(client);
            Some(OwnedTask(tokio::spawn(async move {
                let result = node.run(status.clone(), requests).await;
                let error = match result {
                    Ok(()) => "peer mesh stopped".to_owned(),
                    Err(err) => format!("peer mesh stopped: {err}"),
                };
                status.send_replace(MeshStatus::unavailable(error));
            })))
        }
        Ok(None) => None,
        Err(err) => {
            status.send_replace(MeshStatus::unavailable(format!("peer mesh unavailable: {err}")));
            None
        }
    };
    let root = RootSupervisor::start(RestartPolicy::default());
    let cancel = CancellationToken::new();
    let server = async {
        if let Some(path) = socket {
            socket_server(root.clone(), mesh, path, cancel.clone()).await
        } else {
            serve(root.clone(), mesh, tokio::io::stdin(), tokio::io::stdout(), cancel.clone()).await
        }
    };
    tokio::pin!(server);
    let result = tokio::select! {
        biased;
        signal = shutdown_signal() => {
            cancel.cancel();
            let result = server.await;
            signal.and(result)
        }
        result = &mut server => result,
    };
    let _ = root.stop_gracefully().await;
    root.wait_for_shutdown().await;
    result
}

#[cfg(unix)]
async fn socket_server(
    root: ActorRef<RootSupervisor>,
    mesh: MeshIpc,
    path: PathBuf,
    shutdown: CancellationToken,
) -> Result<()> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use tokio::{net::UnixListener, task::JoinSet};
    struct SocketFile {
        path: PathBuf,
        dev: u64,
        ino: u64,
    }
    impl Drop for SocketFile {
        fn drop(&mut self) {
            if self
                .path
                .symlink_metadata()
                .is_ok_and(|meta| meta.dev() == self.dev && meta.ino() == self.ino)
            {
                let _ = std::fs::remove_file(&self.path);
            }
        }
    }
    let listener = UnixListener::bind(&path)?;
    let meta = path.symlink_metadata()?;
    let _cleanup = SocketFile {
        path: path.clone(),
        dev: meta.dev(),
        ino: meta.ino(),
    };
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    let mut clients = JoinSet::new();
    let result = loop {
        tokio::select! {
            () = root.wait_for_shutdown() => break Ok(()),
            () = shutdown.cancelled() => break Ok(()),
            Some(_) = clients.join_next(), if !clients.is_empty() => {},
            stream = listener.accept() => {
                let (stream, _) = match stream {
                    Ok(stream) => stream,
                    Err(err) => break Err(err.into()),
                };
                if clients.len() >= MAX_SESSIONS || !stream.peer_cred().is_ok_and(|cred| cred.uid() == meta.uid()) { continue; }
                let (read, write) = stream.into_split();
                clients.spawn(serve(root.clone(), mesh.clone(), read, write, shutdown.child_token()));
            },
        }
    };
    shutdown.cancel();
    while clients.join_next().await.is_some() {}
    result
}

#[cfg(not(unix))]
async fn socket_server(
    _: ActorRef<RootSupervisor>,
    _: MeshIpc,
    _: PathBuf,
    _: CancellationToken,
) -> Result<()> {
    bail!("Unix IPC sockets are unavailable on this platform; use IPC over stdin/stdout")
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::Context as _;
    use tokio::{sync::oneshot, time::{Duration, timeout}};

    #[tokio::test]
    async fn peer_mesh_ping_over_ipc_enforces_allowlist() -> Result<()> {
        use libp2p::{PeerId, identity::Keypair};
        use tokio::io::AsyncBufReadExt;

        timeout(Duration::from_secs(5), async {
            let a = Keypair::generate_ed25519();
            let b = Keypair::generate_ed25519();
            let (a_id, b_id) = (a.public().to_peer_id(), b.public().to_peer_id());
            let ip = "127.0.0.1".parse()?;
            let a = PeerMesh::listen(a, ip, 0, [b_id]).await?;
            let b = PeerMesh::listen(b, ip, 0, [a_id]).await?;
            let (a_tx, mut a_status) = watch::channel(MeshStatus::default());
            let (b_tx, mut b_status) = watch::channel(MeshStatus::default());
            let (client, a_requests) = PeerMesh::channel();
            let (_b_client, b_requests) = PeerMesh::channel();
            let root = RootSupervisor::start(RestartPolicy::default());
            let (mut client_stream, server_stream) = tokio::io::duplex(8192);
            let (input, output) = tokio::io::split(server_stream);
            let mesh = async {
                a_status.wait_for(|s| !s.listen_addrs.is_empty()).await?;
                let address = b_status
                    .wait_for(|s| !s.listen_addrs.is_empty())
                    .await?
                    .listen_addrs[0]
                    .clone();
                let mesh = MeshIpc {
                    status: a_status,
                    client: Some(client),
                };
                let call = async {
                    let unlisted = PeerId::random().to_string();
                    let expected = b_id.to_string();
                    for (id, peer) in [("1", &unlisted), ("2", &expected)] {
                        let frame = json!({
                            "id": id, "op": "peerMesh.ping",
                            "params": {"peerId": peer, "address": address, "nonce": 42}
                        });
                        client_stream.write_all(format!("{frame}\n").as_bytes()).await?;
                    }
                    let mut lines = tokio::io::BufReader::new(client_stream).lines();
                    let refusal: Value = serde_json::from_str(
                        &lines.next_line().await?.context("missing refusal")?,
                    )?;
                    assert_eq!(refusal, json!({
                        "id": "1", "ok": true,
                        "result": {"peerId": unlisted, "ok": false, "error": "peer is not allowlisted"}
                    }));
                    let success: Value = serde_json::from_str(
                        &lines.next_line().await?.context("missing ping reply")?,
                    )?;
                    assert_eq!(success["result"]["ok"], true, "{success}");
                    assert_eq!(success["result"]["peerId"], expected);
                    assert_eq!(success["result"]["peerStatus"], expected);
                    assert!(success["result"]["rttMs"].is_u64());
                    Ok::<_, anyhow::Error>(())
                };
                tokio::try_join!(serve(root.clone(), mesh, input, output, CancellationToken::new()), call)?;
                Ok(())
            };
            let result = tokio::select! {
                result = mesh => result,
                result = b.run(b_tx, b_requests) => result.and_then(|()| bail!("peer mesh stopped before the test completed")),
                result = a.run(a_tx, a_requests) => result.and_then(|()| bail!("peer mesh stopped before the test completed")),
            };
            root.stop_gracefully().await?;
            root.wait_for_shutdown().await;
            result
        }).await?
    }

    #[tokio::test]
    async fn vacuum_reclaims_pages_without_changing_journal_mode() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let db_path = directory.path().join("vacuum.sqlite");
        let db = rusqlite::Connection::open(&db_path)?;
        db.execute_batch(
            "PRAGMA auto_vacuum = INCREMENTAL;
             PRAGMA journal_mode = WAL;
             CREATE TABLE payload (data BLOB);
             INSERT INTO payload VALUES (zeroblob(32768));
             DELETE FROM payload;",
        )?;
        let free = || db.pragma_query_value(None, "freelist_count", |row| row.get::<_, i64>(0));
        let before = free()?;
        assert!(before > 1);

        let root = RootSupervisor::start(RestartPolicy::default());
        let (_, status) = watch::channel(MeshStatus::default());
        let mesh = MeshIpc { status, client: None };
        let (events, _) = mpsc::channel(1);
        let mut connection = Connection {
            #[cfg(feature = "wire-guard")]
            wires: Default::default(),
            root: root.clone(),
            ptys: HashMap::new(),
            watches: HashMap::new(),
            events,
            mesh,
            cancel: CancellationToken::new(),
            peer_proxy: None,
        };
        let request = json!({"id":"1","op":"sqlite.vacuum","params":{"dbPath":db_path}});
        let envelope = serde_json::from_value::<Envelope>(request)?;
        let result = connection.dispatch(envelope.request).await;
        root.stop_gracefully().await?;
        root.wait_for_shutdown().await;
        assert_eq!(result?, Value::Null);
        assert_eq!(free()?, 0);
        assert_eq!(
            db.pragma_query_value(None, "journal_mode", |row| row.get::<_, String>(0))?,
            "wal"
        );
        Ok(())
    }

    #[tokio::test]
    async fn reader_eof_drops_an_in_flight_dispatch() -> Result<()> {
        #[cfg(not(unix))]
        let (mut client, input) = tokio::io::duplex(128);
        #[cfg(unix)]
        let (mut client, input) = tokio::net::UnixStream::pair()?;
        let (requests, mut frames) = mpsc::channel::<String>(MAX_PENDING_REQUESTS);
        let (events, _output) = mpsc::channel(1);
        let (started, running) = oneshot::channel();
        let (released, dropped) = oneshot::channel::<()>();
        let cancel = CancellationToken::new();
        let dispatch = async move {
            assert_eq!(frames.recv().await.as_deref(), Some("first"));
            let _released = released;
            started.send(()).unwrap();
            std::future::pending::<Result<()>>().await
        };
        timeout(Duration::from_secs(2), async {
            let client = async {
                client.write_all(b"first\n").await?;
                running.await?;
                client.shutdown().await?;
                Ok::<_, anyhow::Error>(())
            };
            let (result, client) = tokio::join!(
                until_disconnect(input, requests, events, cancel.clone(), dispatch),
                client
            );
            result?;
            client?;
            assert!(dropped.await.is_err());
            assert!(cancel.is_cancelled());
            Ok(())
        }).await?
    }

    #[tokio::test]
    async fn full_queue_rejects_excess_requests_without_discarding_admitted_work() -> Result<()> {
        const EXCESS: usize = 16;
        let (mut client, input) = tokio::io::duplex(16 * 1024);
        let (requests, mut frames) = mpsc::channel::<String>(MAX_PENDING_REQUESTS);
        let (events, mut output) = mpsc::channel(1);
        let (release, blocked) = oneshot::channel();
        let cancel = CancellationToken::new();
        let dispatch = async {
            blocked.await?;
            for index in 0..MAX_PENDING_REQUESTS {
                assert_eq!(frames.recv().await, Some(format!("{{\"id\":\"{index}\"}}")));
            }
            assert!(frames.try_recv().is_err());
            Ok(())
        };
        timeout(Duration::from_secs(2), async {
            let client = async {
                for index in 0..MAX_PENDING_REQUESTS + EXCESS {
                    client.write_all(format!("{{\"id\":\"{index}\"}}\n").as_bytes()).await?;
                }
                for index in MAX_PENDING_REQUESTS..MAX_PENDING_REQUESTS + EXCESS {
                    let reply = output.recv().await;
                    assert_eq!(reply, Some(json!({
                        "id": index.to_string(),
                        "ok": false,
                        "error": {"code":"overloaded","message":"IPC request queue is full"}
                    })));
                }
                release.send(()).map_err(|()| anyhow::anyhow!("dispatch stopped"))?;
                Ok(())
            };
            tokio::try_join!(until_disconnect(input, requests, events, cancel, dispatch), client)?;
            Ok(())
        }).await?
    }
}
