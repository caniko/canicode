use anyhow::{Context as _, Result, bail};
use futures::StreamExt;
use libp2p::{
    Multiaddr, PeerId, Swarm, SwarmBuilder,
    allow_block_list::{AllowedPeers, Behaviour as Admission},
    identity::Keypair,
    multiaddr::Protocol,
    swarm::{NetworkBehaviour, SwarmEvent, dial_opts::DialOpts},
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
use std::{net::IpAddr, path::PathBuf, time::Duration};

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
    // libp2p runs all authenticated connection hooks before starting protocol handlers.
    admission: Admission<AllowedPeers>,
    messages: remote::Behaviour<PiyingRkyvCodec>,
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshStatus {
    pub peer_id: String,
    pub listen_addrs: Vec<String>,
    pub allowlist: Vec<String>,
}

pub struct PeerMesh {
    local_id: ActorId,
    control: ActorRef<ControlActor>,
    swarm: Swarm<MeshBehaviour>,
}

impl PeerMesh {
    pub async fn bind(
        key: Keypair,
        interface: Option<&str>,
        port: u16,
        allowlist: impl IntoIterator<Item = PeerId>,
    ) -> Result<Self> {
        let ips = crate::wg_route::wireguard_addresses(interface)?;
        Self::listen(
            key,
            ips.first()
                .copied()
                .context("WireGuard has no bind address")?,
            port,
            allowlist,
        )
        .await
    }

    async fn listen(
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
                admission,
                messages,
            })?
            .with_swarm_config(|config| {
                config.with_idle_connection_timeout(Duration::from_secs(30))
            })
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
            swarm,
        })
    }

    pub fn from_env() -> Result<Option<impl Future<Output = Result<Self>>>> {
        let Some(path) = std::env::var_os("CANICODE_MESH_KEY") else {
            return Ok(None);
        };
        let port = std::env::var("CANICODE_MESH_PORT")
            .ok()
            .map_or(Ok(3774), |port| port.parse())?;
        let interface = std::env::var("CANICODE_WG_INTERFACE").ok();
        let allowlist = std::env::var("CANICODE_MESH_PEERS")
            .unwrap_or_default()
            .split(|c: char| c == ',' || c.is_whitespace())
            .filter(|s| !s.is_empty())
            .map(str::parse)
            .collect::<Result<Vec<PeerId>, _>>()?;
        Ok(Some(async move {
            let key = tokio::task::spawn_blocking(move || -> Result<Keypair> {
                let bytes = zeroize::Zeroizing::new(std::fs::read(PathBuf::from(path))?);
                Ok(Keypair::from_protobuf_encoding(&bytes)?)
            })
            .await??;
            Self::bind(key, interface.as_deref(), port, allowlist).await
        }))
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

    pub fn dial_allowed_peer(&mut self, peer: PeerId, address: Multiaddr) -> Result<()> {
        self.require_allowed(peer)?;
        self.swarm
            .dial(DialOpts::peer_id(peer).addresses(vec![address]).build())?;
        Ok(())
    }

    pub fn control(&self, peer: PeerId) -> Result<PeerControl> {
        self.require_allowed(peer)?;
        Ok(PeerControl(RemoteActorRef::for_peer_with_sender(
            peer,
            self.swarm.behaviour().messages.swarm_sender(),
        )))
    }

    pub async fn run(mut self, status: tokio::sync::watch::Sender<MeshStatus>) -> Result<()> {
        status.send_replace(self.status());
        while let Some(event) = self.swarm.next().await {
            match event {
                SwarmEvent::NewListenAddr { .. } | SwarmEvent::ExpiredListenAddr { .. } => {
                    status.send_replace(self.status());
                }
                SwarmEvent::ListenerClosed { reason, .. } => {
                    reason?;
                    return Ok(());
                }
                SwarmEvent::ListenerError { error, .. } => return Err(error.into()),
                _ => {}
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

    async fn listening(node: &mut PeerMesh) -> Multiaddr {
        loop {
            if let SwarmEvent::NewListenAddr { address, .. } = node.swarm.next().await.unwrap() {
                return address;
            }
        }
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
            let address = listening(&mut b).await;
            assert!(a.dial_allowed_peer(c_id, address.clone()).is_err());
            a.dial_allowed_peer(b_id, address.clone())?;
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
            c.dial_allowed_peer(b_id, address)?;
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
