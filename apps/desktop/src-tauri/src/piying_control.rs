use crate::{
    oauth,
    server_lifecycle::{Lifecycle, ServerState},
};
use anyhow::{Context as _, Result};
use canicode_native::{
    pairing::{self, PairingInfo, PairingRequest},
    peer_mesh::PiyingRkyvCodec,
    wg_edge::{Edge, EdgeOptions},
    wg_route::{self, WireguardStatus},
};
use futures::StreamExt;
use libp2p::{
    Multiaddr, PeerId, SwarmBuilder,
    allow_block_list::{AllowedPeers, Behaviour as Admission},
    identity::Keypair,
    multiaddr::Protocol,
    swarm::{NetworkBehaviour, SwarmEvent},
};
use piying::{
    Actor, RemoteActor, Reply,
    actor::{ActorId, ActorRef, Spawn},
    mailbox,
    message::{Context, Message},
    remote::{self, messaging},
    remote_message,
};
use serde::Serialize;
use std::{
    env,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Reply, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    pub(crate) connected: bool,
    pub(crate) pid: Option<u32>,
    pub(crate) version: Option<String>,
    pub(crate) wireguard_interface: Option<String>,
    pub(crate) wireguard_ip: Option<IpAddr>,
}

#[derive(Actor, RemoteActor)]
#[remote_actor(id = "canicode.desktop.control.v1")]
pub(crate) struct Controller {
    lifecycle: Arc<Lifecycle>,
    flows: oauth::Flows,
    server: Option<(ServerState, String)>,
    last_status: Option<Status>,
    interface: Option<String>,
    edge: Option<PairingEdge>,
}

struct PairingEdge {
    backend_port: u16,
    advertised: SocketAddr,
    cancel: CancellationToken,
    tls: bool,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for PairingEdge {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

pub(crate) type Control = ActorRef<Controller>;

impl Controller {
    pub(crate) fn start(lifecycle: Arc<Lifecycle>) -> Control {
        Self::spawn_with_mailbox(
            Self {
                lifecycle,
                flows: oauth::Flows::default(),
                server: None,
                last_status: None,
                interface: env::var("CANICODE_WG_INTERFACE")
                    .ok()
                    .filter(|s| !s.is_empty()),
                edge: None,
            },
            mailbox::bounded(32),
        )
    }

    async fn wireguard(&self) -> Result<WireguardStatus> {
        let interface = self.interface.clone();
        tokio::task::spawn_blocking(move || wg_route::wireguard_status(interface.as_deref()))
            .await?
    }

    async fn status(&mut self) -> Status {
        let connected = match &self.server {
            Some((state, _)) => self.lifecycle.live(state).await,
            None => false,
        };
        if !connected {
            self.edge = None;
        }
        let wireguard = self.wireguard().await.ok();
        let ip = wireguard.as_ref().and_then(|wg| wg.recommended_bind_ip);
        let interface = wireguard.as_ref().and_then(|wg| {
            wg.interfaces
                .iter()
                .find(|iface| ip.is_some_and(|ip| iface.addresses.contains(&ip)))
                .map(|iface| iface.name.clone())
        });
        let state = self
            .server
            .as_ref()
            .filter(|_| connected)
            .map(|(state, _)| state);
        let status = Status {
            connected,
            pid: state.map(|state| state.pid),
            version: state.map(|state| state.version.clone()),
            wireguard_interface: interface,
            wireguard_ip: ip,
        };
        self.last_status = Some(status.clone());
        status
    }
}

pub(crate) struct Attach;
impl Message<Attach> for Controller {
    type Reply = Result<(ServerState, String)>;
    async fn handle(&mut self, _: Attach, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
        let result = self.lifecycle.attach_or_start().await?;
        self.server = Some(result.clone());
        Ok(result)
    }
}

pub(crate) struct Stop;
impl Message<Stop> for Controller {
    type Reply = Result<()>;
    async fn handle(&mut self, _: Stop, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
        self.lifecycle.stop().await?;
        self.last_status = None;
        self.server = None;
        self.edge = None;
        Ok(())
    }
}

pub(crate) struct ReadStatus;
impl Message<ReadStatus> for Controller {
    type Reply = Status;
    async fn handle(&mut self, _: ReadStatus, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
        self.status().await
    }
}

#[derive(rkyv::Archive, rkyv::Serialize, rkyv::Deserialize)]
struct PeerStatus;

// Remote callers can read status, but never start/stop a server, mint a link or receive OAuth data.
#[remote_message("canicode.desktop.control.status.v1")]
impl Message<PeerStatus> for Controller {
    type Reply = Option<String>;
    async fn handle(&mut self, _: PeerStatus, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
        self.last_status
            .as_ref()
            .and_then(|status| serde_json::to_string(status).ok())
    }
}

pub(crate) struct ReadWireguard;
impl Message<ReadWireguard> for Controller {
    type Reply = Result<WireguardStatus>;
    async fn handle(
        &mut self,
        _: ReadWireguard,
        _: &mut Context<Self, Self::Reply>,
    ) -> Self::Reply {
        self.wireguard().await
    }
}

pub(crate) struct Pair;
impl Message<Pair> for Controller {
    type Reply = Result<PairingInfo>;
    async fn handle(&mut self, _: Pair, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
        let (state, _) = self
            .server
            .as_ref()
            .context("No local Canicode server is attached")?;
        let wg = self.wireguard().await?;
        let ip = wg
            .recommended_bind_ip
            .context("No active WireGuard address for pairing")?;
        let iface = wg
            .interfaces
            .into_iter()
            .find(|iface| iface.addresses.contains(&ip))
            .context("No WireGuard interface owns the pairing address")?;
        if !self.lifecycle.live(state).await {
            anyhow::bail!("The local Canicode server is offline");
        }
        if self.edge.as_ref().is_none_or(|edge| {
            edge.backend_port != state.port || edge.advertised.ip() != ip || edge.task.is_finished()
        }) {
            self.edge = None;
            let cert = env::var_os("CANICODE_TLS_CERT").map(PathBuf::from);
            let key = env::var_os("CANICODE_TLS_KEY").map(PathBuf::from);
            let port = env::var("CANICODE_WG_PAIRING_PORT")
                .ok()
                .map_or(Ok(0), |value| value.parse())?;
            let tls = cert.is_some() && key.is_some();
            let edge = Edge::bind(EdgeOptions {
                upstream: SocketAddr::new(Ipv4Addr::LOCALHOST.into(), state.port),
                interface: Some(iface.name.clone()),
                port,
                lan: false,
                tls_cert: cert,
                tls_key: key,
            })
            .await?;
            let advertised = edge
                .local_addrs()?
                .into_iter()
                .find(|addr| addr.ip() == ip)
                .context("Could not bind the WireGuard pairing address")?;
            let cancel = CancellationToken::new();
            let shutdown = cancel.clone();
            let task = tokio::spawn(async move {
                if let Err(error) = edge.run(shutdown).await {
                    tracing::warn!(%error, "WireGuard pairing listener stopped");
                }
            });
            self.edge = Some(PairingEdge {
                backend_port: state.port,
                advertised,
                cancel,
                tls,
                task,
            });
        }
        let edge = self
            .edge
            .as_ref()
            .context("WireGuard pairing listener is unavailable")?;
        let token = self.lifecycle.pairing_credential(state).await?;
        pairing::generate(
            PairingRequest {
                token,
                port: edge.advertised.port(),
                tls: edge.tls,
                wg_interface: None,
                host_override: None,
            },
            ip,
            Some(iface.name),
        )
    }
}

pub(crate) struct StartOAuth {
    pub(crate) id: String,
    pub(crate) state: Option<String>,
    pub(crate) ip: std::net::IpAddr,
    pub(crate) port: u16,
    pub(crate) path: String,
}
impl Message<StartOAuth> for Controller {
    type Reply = Result<oauth::Flow>;
    async fn handle(
        &mut self,
        request: StartOAuth,
        _: &mut Context<Self, Self::Reply>,
    ) -> Self::Reply {
        self.flows
            .start(request.id, request.state, request.ip, request.port, &request.path)
            .await
    }
}

pub(crate) struct CancelOAuth(pub(crate) String);
impl Message<CancelOAuth> for Controller {
    type Reply = ();
    async fn handle(&mut self, request: CancelOAuth, _: &mut Context<Self, Self::Reply>) {
        self.flows.cancel(&request.0);
    }
}

#[derive(NetworkBehaviour)]
struct Mesh {
    admission: Admission<AllowedPeers>,
    control: remote::Behaviour<PiyingRkyvCodec>,
}

pub(crate) async fn serve_allowed_peers(control: Control) -> Result<()> {
    let Some(key_path) = env::var_os("CANICODE_DESKTOP_MESH_KEY") else {
        return Ok(());
    };
    let peers = env::var("CANICODE_MESH_PEERS")
        .unwrap_or_default()
        .split(|c: char| c == ',' || c.is_whitespace())
        .filter(|s| !s.is_empty())
        .map(str::parse)
        .collect::<Result<Vec<PeerId>, _>>()?;
    if peers.is_empty() {
        return Ok(());
    }
    let port = env::var("CANICODE_DESKTOP_MESH_PORT")
        .ok()
        .map_or(Ok(0), |value| value.parse())?;
    let (key, address) = tokio::task::spawn_blocking(move || -> Result<_> {
        let iface = env::var("CANICODE_WG_INTERFACE").ok();
        let address = wg_route::wireguard_addresses(iface.as_deref())?
            .into_iter()
            .next()
            .context("The desktop mesh requires a WireGuard address")?;
        let key = zeroize::Zeroizing::new(std::fs::read(key_path)?);
        Ok((Keypair::from_protobuf_encoding(&key)?, address))
    })
    .await??;
    let peer = key.public().to_peer_id();
    let mut admission = Admission::<AllowedPeers>::default();
    for id in peers {
        admission.allow_peer(id);
    }
    let config = messaging::Config::default()
        .with_request_size_maximum(8_192)
        .with_response_size_maximum(8_192);
    let behaviour = remote::Behaviour::with_codec(peer, config, PiyingRkyvCodec::new(&config));
    let mut swarm = SwarmBuilder::with_existing_identity(key)
        .with_tokio()
        .with_quic()
        .with_behaviour(|_| Mesh {
            admission,
            control: behaviour,
        })?
        .with_swarm_config(|config| config.with_idle_connection_timeout(Duration::from_secs(30)))
        .build();
    let address = match address {
        IpAddr::V4(ip) => Protocol::Ip4(ip),
        IpAddr::V6(ip) => Protocol::Ip6(ip),
    };
    swarm.listen_on(
        Multiaddr::empty()
            .with(address)
            .with(Protocol::Udp(port))
            .with(Protocol::QuicV1),
    )?;
    let actor_id = ActorId::new_with_peer_id(0, peer);
    remote::register_actor_local(&control, actor_id).await;
    struct Registration(ActorId);
    impl Drop for Registration {
        fn drop(&mut self) {
            remote::unregister_actor_local(&self.0);
        }
    }
    let _registration = Registration(actor_id);
    while let Some(event) = swarm.next().await {
        match event {
            SwarmEvent::NewListenAddr { address, .. } => {
                tracing::info!(%peer, %address, "Desktop control is listening")
            }
            SwarmEvent::ListenerClosed { reason, .. } => {
                reason?;
                break;
            }
            SwarmEvent::ListenerError { error, .. } => return Err(error.into()),
            _ => {}
        }
    }
    Ok(())
}
