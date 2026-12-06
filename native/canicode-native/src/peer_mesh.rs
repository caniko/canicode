use crate::wg_route::{self, RouteOptions, Transport};
use anyhow::{Context as _, Result, bail};
use futures::StreamExt;
use libp2p::{
    Multiaddr, PeerId, Swarm, SwarmBuilder,
    allow_block_list::{AllowedPeers, Behaviour as Admission},
    core::{Endpoint, transport::PortUse},
    identity::Keypair,
    multiaddr::Protocol,
    swarm::{
        ConnectionDenied, ConnectionId, FromSwarm, NetworkBehaviour, SwarmEvent, ToSwarm,
        dial_opts::DialOpts, dummy,
    },
};
use piying::{
    Actor, RemoteActor,
    actor::{ActorId, ActorRef, RemoteActorRef, Spawn},
    mailbox,
    message::{Context, Message},
    remote::{self, messaging},
    remote_message,
};
use serde::Serialize;
use std::{
    convert::Infallible,
    ffi::OsString,
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    task::{Context as TaskContext, Poll},
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot, watch},
    time::{Instant, timeout},
};

pub use piying::remote::codec::PiyingRkyvCodec;

#[derive(Actor, RemoteActor)]
#[remote_actor(id = "canicode.native.control.v1")]
struct ControlActor {
    peer_id: String,
}

#[derive(Debug, rkyv::Archive, rkyv::Serialize, rkyv::Deserialize)]
pub struct Ping(pub u64);

#[remote_message("canicode.native.control.ping.v1")]
impl Message<Ping> for ControlActor {
    type Reply = u64;
    async fn handle(&mut self, ping: Ping, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
        ping.0
    }
}

#[derive(Debug, rkyv::Archive, rkyv::Serialize, rkyv::Deserialize)]
pub struct Status;

#[remote_message("canicode.native.control.status.v1")]
impl Message<Status> for ControlActor {
    type Reply = String;
    async fn handle(&mut self, _: Status, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
        self.peer_id.clone()
    }
}

#[derive(NetworkBehaviour)]
struct MeshBehaviour {
    route_guard: RouteGuard,
    admission: Admission<AllowedPeers>,
    messages: remote::Behaviour<PiyingRkyvCodec>,
}

struct RouteGuard(Option<RouteOptions>);

impl RouteGuard {
    fn check(&self, remote_addr: &Multiaddr) -> Result<(), ConnectionDenied> {
        let Some(route) = &self.0 else {
            return Ok(());
        };
        let Some(ip) = remote_addr.iter().next().and_then(protocol_ip) else {
            return Err(ConnectionDenied::new("peer mesh needs a literal IP address"));
        };
        if !has_wireguard_route(ip, route) {
            return Err(ConnectionDenied::new(
                "peer mesh target has no verified route through the bound WireGuard interface",
            ));
        }
        Ok(())
    }
}

impl NetworkBehaviour for RouteGuard {
    type ConnectionHandler = dummy::ConnectionHandler;
    type ToSwarm = Infallible;

    fn handle_pending_inbound_connection(
        &mut self,
        _: ConnectionId,
        _: &Multiaddr,
        remote_addr: &Multiaddr,
    ) -> Result<(), ConnectionDenied> {
        self.check(remote_addr)
    }

    fn handle_established_inbound_connection(
        &mut self,
        _: ConnectionId,
        _: PeerId,
        _: &Multiaddr,
        remote_addr: &Multiaddr,
    ) -> Result<Self::ConnectionHandler, ConnectionDenied> {
        self.check(remote_addr)?;
        Ok(dummy::ConnectionHandler)
    }

    fn handle_established_outbound_connection(
        &mut self,
        _: ConnectionId,
        _: PeerId,
        remote_addr: &Multiaddr,
        _: Endpoint,
        _: PortUse,
    ) -> Result<Self::ConnectionHandler, ConnectionDenied> {
        self.check(remote_addr)?;
        Ok(dummy::ConnectionHandler)
    }

    fn on_swarm_event(&mut self, _: FromSwarm<'_>) {}

    fn on_connection_handler_event(&mut self, _: PeerId, _: ConnectionId, event: Infallible) {
        match event {}
    }

    fn poll(&mut self, _: &mut TaskContext<'_>) -> Poll<ToSwarm<Infallible, Infallible>> {
        Poll::Pending
    }
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshStatus {
    pub peer_id: String,
    pub listen_addrs: Vec<String>,
    pub allowlist: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl MeshStatus {
    pub(crate) fn unavailable(error: impl Into<String>) -> Self {
        Self {
            error: Some(error.into()),
            ..Self::default()
        }
    }
}

#[derive(Debug)]
struct MeshConfig {
    key: PathBuf,
    port: u16,
    interface: Option<String>,
    allowlist: Vec<PeerId>,
}

impl MeshConfig {
    fn read(get: impl Fn(&str) -> Option<OsString>) -> Result<Option<Self>> {
        let enabled = match get("CANICODE_PEER_MESH_ENABLED").as_deref() {
            None => false,
            Some(value) if value == "0" || value == "false" => return Ok(None),
            Some(value) if value == "1" || value == "true" => true,
            Some(_) => bail!("CANICODE_PEER_MESH_ENABLED must be 0, 1, false, or true"),
        };
        let alias = |preferred, legacy| get(preferred).or_else(|| get(legacy));
        let Some(key) = alias("CANICODE_PEER_MESH_KEY", "CANICODE_MESH_KEY") else {
            if enabled {
                bail!("peer mesh requires CANICODE_PEER_MESH_KEY (or CANICODE_MESH_KEY)");
            }
            return Ok(None);
        };
        if key.is_empty() {
            bail!("peer mesh key path is empty");
        }
        let text = |value: OsString| {
            value
                .into_string()
                .map_err(|_| anyhow::anyhow!("peer mesh configuration is not valid UTF-8"))
        };
        let port = alias("CANICODE_PEER_MESH_PORT", "CANICODE_MESH_PORT")
            .map(&text)
            .transpose()?
            .map_or(Ok(3774), |port| port.parse())
            .context("invalid peer mesh port")?;
        let allowlist = alias("CANICODE_PEER_MESH_PEERS", "CANICODE_MESH_PEERS")
            .map(&text)
            .transpose()?
            .unwrap_or_default()
            .split(|c: char| c == ',' || c.is_whitespace())
            .filter(|s| !s.is_empty())
            .map(str::parse)
            .collect::<Result<Vec<PeerId>, _>>()
            .context("invalid peer mesh allowlist")?;
        Ok(Some(Self {
            key: key.into(),
            port,
            interface: get("CANICODE_WG_INTERFACE").map(text).transpose()?,
            allowlist,
        }))
    }
}

#[derive(Clone)]
pub(crate) struct MeshClient {
    dials: mpsc::Sender<MeshDial>,
}

pub(crate) struct MeshDial {
    peer: PeerId,
    address: Multiaddr,
    reply: oneshot::Sender<Result<PeerControl>>,
}

pub(crate) struct MeshPing {
    pub(crate) rtt_ms: u64,
    pub(crate) peer_status: String,
}

impl MeshClient {
    pub(crate) async fn ping(&self, peer: PeerId, address: Multiaddr, nonce: u64) -> Result<MeshPing> {
        timeout(Duration::from_secs(3), async {
            let (reply, result) = oneshot::channel();
            self.dials
                .send(MeshDial { peer, address, reply })
                .await
                .context("peer mesh stopped")?;
            let control = result.await.context("peer mesh stopped")??;
            let start = Instant::now();
            if control.ping(nonce).await? != nonce {
                bail!("peer mesh ping returned the wrong nonce");
            }
            let rtt_ms = start.elapsed().as_millis() as u64;
            let peer_status = control.status().await?;
            if peer_status != peer.to_string() {
                bail!("peer mesh status returned the wrong peer ID");
            }
            Ok(MeshPing {
                rtt_ms,
                peer_status,
            })
        })
        .await
        .context("peer mesh ping timed out")?
    }
}

fn protocol_ip(protocol: Protocol<'_>) -> Option<IpAddr> {
    match protocol {
        Protocol::Ip4(ip) => Some(ip.into()),
        Protocol::Ip6(ip) => Some(ip.into()),
        _ => None,
    }
}

fn has_wireguard_route(ip: IpAddr, route: &RouteOptions) -> bool {
    let target = SocketAddr::new(wg_route::canonical(ip), 80);
    wg_route::verify_peer_url(&format!("http://{target}"), route).transport == Transport::Wireguard
}

pub struct PeerMesh {
    local_id: ActorId,
    control: ActorRef<ControlActor>,
    bind_ip: IpAddr,
    swarm: Swarm<MeshBehaviour>,
}

impl PeerMesh {
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    pub async fn bind(
        _: Keypair,
        _: Option<&str>,
        _: u16,
        _: impl IntoIterator<Item = PeerId>,
    ) -> Result<Self> {
        bail!("WireGuard peer mesh is unsupported on this platform")
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub async fn bind(
        key: Keypair,
        interface: Option<&str>,
        port: u16,
        allowlist: impl IntoIterator<Item = PeerId>,
    ) -> Result<Self> {
        let interface = interface.map(str::to_owned);
        let (ip, route) = tokio::task::spawn_blocking(move || -> Result<_> {
            let (ip, interface) = wg_route::wireguard_bind_addresses(interface.as_deref())?
                .into_iter()
                .find(|(ip, _)| !ip.is_loopback() && !ip.is_unspecified())
                .context("WireGuard has no usable bind address")?;
            let mut route = RouteOptions::from_env()?;
            route.interface = Some(interface);
            Ok((ip, route))
        })
        .await??;
        let mut mesh = Self::listen(key, ip, port, allowlist).await?;
        mesh.swarm.behaviour_mut().route_guard = RouteGuard(Some(route));
        Ok(mesh)
    }

    pub(crate) async fn listen(
        key: Keypair,
        ip: IpAddr,
        port: u16,
        allowlist: impl IntoIterator<Item = PeerId>,
    ) -> Result<Self> {
        let peer = key.public().to_peer_id();
        let mut admission = Admission::<AllowedPeers>::default();
        for id in allowlist {
            admission.allow_peer(id);
        }
        let config = messaging::Config::default()
            .with_request_size_maximum(65_536)
            .with_response_size_maximum(65_536);
        let messages = remote::Behaviour::with_codec(peer, config, PiyingRkyvCodec::new(&config));
        let mut swarm = SwarmBuilder::with_existing_identity(key)
            .with_tokio()
            .with_quic()
            .with_behaviour(|_| MeshBehaviour {
                route_guard: RouteGuard(None),
                admission,
                messages,
            })?
            .with_swarm_config(|config| config.with_idle_connection_timeout(Duration::from_secs(30)))
            .build();
        let proto = match ip {
            IpAddr::V4(ip) => Protocol::Ip4(ip),
            IpAddr::V6(ip) => Protocol::Ip6(ip),
        };
        swarm.listen_on(
            Multiaddr::empty()
                .with(proto)
                .with(Protocol::Udp(port))
                .with(Protocol::QuicV1),
        )?;
        let control = ControlActor::spawn_with_mailbox(
            ControlActor {
                peer_id: peer.to_string(),
            },
            mailbox::bounded(32),
        );
        let local_id = ActorId::new_with_peer_id(0, peer);
        remote::register_actor_local(&control, local_id).await;
        Ok(Self {
            local_id,
            control,
            bind_ip: ip,
            swarm,
        })
    }

    pub async fn from_env() -> Result<Option<Self>> {
        let Some(config) = MeshConfig::read(|name| std::env::var_os(name))? else {
            return Ok(None);
        };
        let key = tokio::task::spawn_blocking(move || -> Result<Keypair> {
            let bytes = zeroize::Zeroizing::new(
                std::fs::read(config.key).context("could not read peer mesh key")?,
            );
            Keypair::from_protobuf_encoding(&bytes).context("invalid peer mesh key")
        })
        .await??;
        Self::bind(key, config.interface.as_deref(), config.port, config.allowlist)
            .await
            .map(Some)
    }

    pub fn status(&self) -> MeshStatus {
        let mut allowlist: Vec<_> = self
            .swarm
            .behaviour()
            .admission
            .allowed_peers()
            .iter()
            .map(PeerId::to_string)
            .collect();
        allowlist.sort_unstable();
        MeshStatus {
            peer_id: self.swarm.local_peer_id().to_string(),
            listen_addrs: self.swarm.listeners().map(ToString::to_string).collect(),
            allowlist,
            error: None,
        }
    }

    fn require_allowed(&self, peer: PeerId) -> Result<()> {
        if !self
            .swarm
            .behaviour()
            .admission
            .allowed_peers()
            .contains(&peer)
        {
            bail!("peer is not allowlisted");
        }
        Ok(())
    }

    async fn dial_allowed_peer(&mut self, peer: PeerId, address: Multiaddr) -> Result<()> {
        self.require_allowed(peer)?;
        let mut protocols = address.iter();
        let Some(ip) = protocols.next().and_then(protocol_ip) else {
            bail!("peer mesh needs a literal IP address");
        };
        let (Some(Protocol::Udp(1..)), Some(Protocol::QuicV1)) =
            (protocols.next(), protocols.next())
        else {
            bail!("peer mesh needs a nonzero UDP port and QUIC v1");
        };
        match (protocols.next(), protocols.next()) {
            (None, None) => {}
            (Some(Protocol::P2p(id)), None) if id == peer => {}
            _ => bail!("peer mesh multiaddress does not match the requested peer"),
        }
        // QUIC falls back to a wildcard dial socket if it cannot reuse a same-family listener.
        if ip.is_ipv4() != self.bind_ip.is_ipv4()
            || ip.is_unspecified()
            || ip.is_multicast()
            || ip.is_loopback() != self.bind_ip.is_loopback()
            || self.swarm.listeners().next().is_none()
        {
            bail!("peer mesh target cannot use the bound QUIC listener");
        }
        if let Some(route) = self.swarm.behaviour().route_guard.0.clone()
            && !tokio::task::spawn_blocking(move || has_wireguard_route(ip, &route)).await?
        {
            bail!("peer mesh target has no verified route through the bound WireGuard interface");
        }
        if !self.swarm.is_connected(&peer) {
            match self.swarm.dial(DialOpts::peer_id(peer).addresses(vec![address]).build()) {
                Ok(()) | Err(libp2p::swarm::DialError::DialPeerConditionFalse(_)) => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(())
    }

    pub fn control(&self, peer: PeerId) -> Result<PeerControl> {
        self.require_allowed(peer)?;
        Ok(PeerControl(RemoteActorRef::for_peer_with_sender(
            peer,
            self.swarm.behaviour().messages.swarm_sender(),
        )))
    }

    pub(crate) fn channel() -> (MeshClient, mpsc::Receiver<MeshDial>) {
        let (dials, requests) = mpsc::channel(32);
        (MeshClient { dials }, requests)
    }

    pub(crate) async fn run(
        mut self,
        status: watch::Sender<MeshStatus>,
        mut requests: mpsc::Receiver<MeshDial>,
    ) -> Result<()> {
        status.send_replace(self.status());
        loop {
            tokio::select! {
                event = self.swarm.next() => match event {
                    Some(SwarmEvent::NewListenAddr { .. } | SwarmEvent::ExpiredListenAddr { .. }) => {
                        status.send_replace(self.status());
                    }
                    Some(SwarmEvent::ListenerClosed { reason, .. }) => {
                        reason?;
                        break;
                    }
                    Some(SwarmEvent::ListenerError { error, .. }) => return Err(error.into()),
                    None => break,
                    _ => {}
                },
                request = requests.recv() => {
                    let Some(MeshDial { peer, address, reply }) = request else { break };
                    if !reply.is_closed() {
                        let dial = self.dial_allowed_peer(peer, address).await;
                        let _ = reply.send(dial.and_then(|()| self.control(peer)));
                    }
                },
            }
        }
        Ok(())
    }
}

impl Drop for PeerMesh {
    fn drop(&mut self) {
        remote::unregister_actor_local(&self.local_id);
        self.control.kill();
    }
}

pub struct PeerControl(RemoteActorRef<ControlActor>);

impl PeerControl {
    pub async fn ping(&self, nonce: u64) -> Result<u64> {
        self.0
            .ask(&Ping(nonce))
            .await
            .map_err(|err| anyhow::anyhow!("remote ping: {err}"))
    }
    pub async fn status(&self) -> Result<String> {
        self.0
            .ask(&Status)
            .await
            .map_err(|err| anyhow::anyhow!("remote status: {err}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peer_mesh_environment_prefers_aliases_and_falls_back_to_legacy() -> Result<()> {
        let preferred = PeerId::random().to_string();
        let legacy = PeerId::random().to_string();
        let mut env = std::collections::HashMap::from([
            ("CANICODE_PEER_MESH_KEY", "/preferred"),
            ("CANICODE_MESH_KEY", "/legacy"),
            ("CANICODE_PEER_MESH_PORT", "4321"),
            ("CANICODE_MESH_PORT", "1234"),
            ("CANICODE_PEER_MESH_PEERS", preferred.as_str()),
            ("CANICODE_MESH_PEERS", legacy.as_str()),
        ]);
        let read = |env: &std::collections::HashMap<&str, &str>| {
            MeshConfig::read(|name| env.get(name).map(OsString::from))
        };
        let config = read(&env)?.context("key alias should enable mesh")?;
        assert_eq!(
            (config.key, config.port, config.allowlist),
            (PathBuf::from("/preferred"), 4321, vec![preferred.parse()?]),
        );
        env.remove("CANICODE_PEER_MESH_KEY");
        env.remove("CANICODE_PEER_MESH_PORT");
        env.remove("CANICODE_PEER_MESH_PEERS");
        let config = read(&env)?.context("legacy key should enable mesh")?;
        assert_eq!(
            (config.key, config.port, config.allowlist),
            (PathBuf::from("/legacy"), 1234, vec![legacy.parse()?]),
        );
        Ok(())
    }

    #[test]
    fn peer_mesh_environment_disable_wins_and_explicit_enable_needs_a_key() -> Result<()> {
        for flag in ["0", "false"] {
            assert!(MeshConfig::read(|name| match name {
                "CANICODE_PEER_MESH_ENABLED" => Some(flag.into()),
                "CANICODE_MESH_KEY" => Some("/legacy".into()),
                "CANICODE_PEER_MESH_PORT" => Some("invalid".into()),
                _ => None,
            })?.is_none());
        }
        for flag in ["1", "true"] {
            let error = MeshConfig::read(|name| {
                (name == "CANICODE_PEER_MESH_ENABLED").then(|| flag.into())
            })
            .unwrap_err();
            assert!(error.to_string().contains("requires CANICODE_PEER_MESH_KEY"));
        }
        Ok(())
    }

    async fn listening(node: &mut PeerMesh) -> Multiaddr {
        loop {
            if let SwarmEvent::NewListenAddr { address, .. } = node.swarm.next().await.unwrap() {
                return address;
            }
        }
    }

    #[tokio::test]
    async fn rejects_an_allowlisted_connection_outside_wireguard() -> Result<()> {
        timeout(Duration::from_secs(5), async {
            let a = Keypair::generate_ed25519();
            let b = Keypair::generate_ed25519();
            let (a_id, b_id) = (a.public().to_peer_id(), b.public().to_peer_id());
            let ip = "127.0.0.1".parse()?;
            let mut a = PeerMesh::listen(a, ip, 0, [b_id]).await?;
            let mut b = PeerMesh::listen(b, ip, 0, [a_id]).await?;
            b.swarm.behaviour_mut().route_guard = RouteGuard(Some(RouteOptions {
                interface: Some("wg-test".into()),
                cidrs: vec!["10.50.0.0/24".parse()?],
            }));
            listening(&mut a).await;
            let address = listening(&mut b).await;
            a.dial_allowed_peer(b_id, address).await?;

            loop {
                tokio::select! {
                    _ = a.swarm.next() => {},
                    event = b.swarm.next() => match event {
                        Some(SwarmEvent::IncomingConnectionError {
                            peer_id: None,
                            error: libp2p::swarm::ListenError::Denied { .. },
                            ..
                        }) => return Ok(()),
                        Some(SwarmEvent::IncomingConnection { .. } | SwarmEvent::ConnectionEstablished { .. }) => {
                            bail!("unverified connection passed pending inbound admission");
                        }
                        Some(SwarmEvent::IncomingConnectionError { error, .. }) => return Err(error.into()),
                        None => bail!("peer mesh stopped instead of rejecting the connection"),
                        _ => {},
                    },
                }
            }
        })
        .await?
    }

    #[tokio::test]
    async fn authenticates_before_dispatch_and_exchanges_rkyv_messages() -> Result<()> {
        tokio::time::timeout(Duration::from_secs(10), async {
            let a = Keypair::generate_ed25519();
            let b = Keypair::generate_ed25519();
            let c = Keypair::generate_ed25519();
            let (a_id, b_id, c_id) = (a.public().to_peer_id(), b.public().to_peer_id(), c.public().to_peer_id());
            let ip = "127.0.0.1".parse()?;
            let mut a = PeerMesh::listen(a, ip, 0, [b_id]).await?;
            let mut b = PeerMesh::listen(b, ip, 0, [a_id]).await?;
            let mut c = PeerMesh::listen(c, ip, 0, [b_id]).await?;
            listening(&mut a).await;
            listening(&mut c).await;
            let address = listening(&mut b).await;
            assert!(a.dial_allowed_peer(c_id, address.clone()).await.is_err());
            let family_error = a
                .dial_allowed_peer(b_id, "/ip6/::1/udp/3774/quic-v1".parse()?)
                .await
                .unwrap_err();
            assert!(family_error.to_string().contains("cannot use the bound QUIC listener"));
            assert!(a.dial_allowed_peer(b_id, "/dns4/localhost/udp/3774/quic-v1".parse()?).await.is_err());
            a.dial_allowed_peer(b_id, address.clone()).await?;
            let remote = a.control(b_id)?;
            let exchange = async { assert_eq!(remote.ping(43).await?, 43); assert_eq!(remote.status().await?, b_id.to_string()); Ok::<_, anyhow::Error>(()) };
            tokio::pin!(exchange);
            loop {
                tokio::select! {
                    result = &mut exchange => { result?; break; },
                    _ = a.swarm.next() => {},
                    _ = b.swarm.next() => {},
                }
            }
            c.dial_allowed_peer(b_id, address).await?;
            loop {
                tokio::select! {
                    _ = c.swarm.next() => {},
                    event = b.swarm.next() => match event.unwrap() {
                        SwarmEvent::IncomingConnectionError { peer_id: Some(peer), .. } if peer == c_id => break,
                        SwarmEvent::ConnectionEstablished { peer_id, .. } if peer_id == c_id => bail!("unlisted peer passed inbound admission"),
                        _ => {},
                    },
                }
            }
            Ok(())
        }).await?
    }
}
