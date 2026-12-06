use crate::{
    pairing::{self, PairingInfo, PairingRequest},
    tls,
    wg_route::{self, RouteOptions, Verification, WireguardStatus},
};
use anyhow::{Context as _, Result, bail};
use http_body_util::{BodyExt, Full, combinators::UnsyncBoxBody};
use hyper::{
    Method, Request, Response, StatusCode, Version,
    body::{Body, Bytes, Frame, Incoming, SizeHint},
    client::conn::http1,
    header::{self, HeaderMap, HeaderName, HeaderValue},
    service::service_fn,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use piying::{
    Actor,
    actor::{ActorRef, Spawn},
    mailbox,
    message::{Context, Message},
};
use serde::Deserialize;
use std::{
    convert::Infallible,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::PathBuf,
    pin::Pin,
    sync::Arc,
    task::{Context as TaskContext, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::{TcpListener, TcpStream},
    sync::Semaphore,
    task::{JoinHandle, JoinSet},
};
use tokio_rustls::TlsAcceptor;
use tokio_util::{sync::CancellationToken, task::AbortOnDropHandle};
use zeroize::Zeroizing;

#[derive(Actor, Default)]
pub struct WgEdgeActor {
    cancel: CancellationToken,
}

impl Drop for WgEdgeActor {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

impl EdgeOptions {
    pub async fn start(self, actor: &ActorRef<WgEdgeActor>) -> Result<RunningEdge> {
        EdgeLaunchOptions::from(self).start(actor).await
    }
}

impl EdgeLaunchOptions {
    pub async fn start(self, actor: &ActorRef<WgEdgeActor>) -> Result<RunningEdge> {
        actor
            .ask(self)
            .await
            .map_err(|err| anyhow::anyhow!("{err}"))
    }
}

impl WgEdgeActor {
    pub fn start() -> ActorRef<Self> {
        Self::spawn_with_mailbox(Self::default(), mailbox::bounded(32))
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyPeerUrl {
    pub url: String,
    pub allowed_cidrs: Option<Vec<ipnet::IpNet>>,
    pub wg_interface: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusRequest {
    pub wg_interface: Option<String>,
}

impl Message<VerifyPeerUrl> for WgEdgeActor {
    type Reply = Result<Verification>;
    async fn handle(
        &mut self,
        msg: VerifyPeerUrl,
        _: &mut Context<Self, Self::Reply>,
    ) -> Self::Reply {
        verify_target(msg).await
    }
}

async fn verify_target(msg: VerifyPeerUrl) -> Result<Verification> {
    tokio::task::spawn_blocking(move || {
        let mut opts = RouteOptions::from_env()?;
        if let Some(iface) = msg.wg_interface {
            opts.interface = Some(iface);
        }
        if let Some(cidrs) = msg.allowed_cidrs {
            opts.cidrs = cidrs;
        }
        Ok(wg_route::verify_peer_url(&msg.url, &opts))
    }).await?
}

const PROXY_AUTH: &str = "x-canicode-proxy-auth";
const PROXY_NONCE: &str = "x-canicode-proxy-nonce";
const PROXY_PROOF: &str = "x-canicode-proxy-proof";
const PROXY_CHALLENGE_PATH: &str = "/__canicode_proxy_auth";
const PEER_TARGET: &str = "x-canicode-peer-target";
const WG_INTERFACE: &str = "x-canicode-wg-interface";
const WG_CIDRS: &str = "x-canicode-wg-cidrs";

fn hmac_sha256_hex(key: &[u8], message: &[u8]) -> String {
    use std::fmt::Write as _;

    let sha256 = match rustls::crypto::aws_lc_rs::cipher_suite::TLS13_AES_128_GCM_SHA256 {
        rustls::SupportedCipherSuite::Tls13(suite) => suite.common.hash_provider,
        rustls::SupportedCipherSuite::Tls12(suite) => suite.common.hash_provider,
    };
    let mut block = [0u8; 64];
    if key.len() > block.len() {
        block[..32].copy_from_slice(sha256.hash(key).as_ref());
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= block[i];
        opad[i] ^= block[i];
    }
    let mut inner = sha256.start();
    inner.update(&ipad);
    inner.update(message);
    let inner_digest = inner.finish();

    let mut outer = sha256.start();
    outer.update(&opad);
    outer.update(inner_digest.as_ref());
    let mac = outer.finish();

    let mut hex = String::with_capacity(64);
    for byte in mac.as_ref() {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

pub(crate) struct PeerProxy {
    address: SocketAddr,
    token: Arc<Zeroizing<String>>,
    task: JoinHandle<()>,
}

impl PeerProxy {
    pub(crate) async fn start(cancel: CancellationToken) -> Result<Self> {
        use std::fmt::Write as _;

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let address = listener.local_addr()?;
        let mut random = Zeroizing::new([0u8; 32]);
        rustls::crypto::aws_lc_rs::default_provider()
            .secure_random
            .fill(random.as_mut())
            .map_err(|_| anyhow::anyhow!("could not generate peer proxy token"))?;
        let mut token = Zeroizing::new(String::with_capacity(64));
        for byte in random.iter() {
            write!(*token, "{byte:02x}")?;
        }
        let token = Arc::new(token);
        let auth = token.clone();
        let task = tokio::spawn(async move {
            let mut connections = JoinSet::new();
            loop {
                tokio::select! {
                    biased;
                    () = cancel.cancelled() => break,
                    Some(_) = connections.join_next(), if !connections.is_empty() => {},
                    incoming = listener.accept() => {
                        let stream = match incoming {
                            Ok((stream, _)) => stream,
                            Err(_) => {
                                tokio::time::sleep(Duration::from_millis(10)).await;
                                continue;
                            }
                        };
                        if connections.len() >= 256 { continue; }
                        let auth = auth.clone();
                        connections.spawn(serve_peer(stream, auth, verify_target));
                    }
                }
            }
            drop(listener);
            connections.shutdown().await;
        });
        Ok(Self { address, token, task })
    }

    pub(crate) fn endpoint(&self) -> serde_json::Value {
        serde_json::json!({"proxyUrl":format!("http://{}",self.address),"proxyToken":self.token.as_str()})
    }

    pub(crate) async fn wait(&mut self) {
        let _ = (&mut self.task).await;
    }
}

impl Drop for PeerProxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn serve_peer<F, Fut>(stream: TcpStream, token: Arc<Zeroizing<String>>, verify: F)
where
    F: Fn(VerifyPeerUrl) -> Fut + Copy,
    Fut: Future<Output = Result<Verification>>,
{
    let service = service_fn(|request| async {
        Ok::<_, Infallible>(peer_request(request, &token, verify).await)
    });
    let _ = hyper::server::conn::http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(Duration::from_secs(10))
        .serve_connection(TokioIo::new(stream), service)
        .await;
}

fn peer_target(headers: &HeaderMap) -> Result<(url::Url, VerifyPeerUrl)> {
    let target = headers.get(PEER_TARGET).context("missing target")?.to_str()?;
    let url = url::Url::parse(target)?;
    if url.scheme() != "http" || !url.username().is_empty() || url.password().is_some() {
        bail!("expected an HTTP peer URL without user info");
    }
    let wg_interface = headers
        .get(WG_INTERFACE)
        .map(|value| value.to_str().map(str::to_owned))
        .transpose()?;
    let allowed_cidrs = headers
        .get(WG_CIDRS)
        .map(|value| {
            value.to_str()?.split(',').map(str::trim).filter(|net| !net.is_empty())
                .map(str::parse).collect::<std::result::Result<_, _>>().map_err(anyhow::Error::from)
        })
        .transpose()?;
    Ok((url, VerifyPeerUrl { url: target.to_owned(), wg_interface, allowed_cidrs }))
}

async fn peer_request<Fut: Future<Output = Result<Verification>>>(
    request: Request<Incoming>,
    token: &str,
    verify: impl FnOnce(VerifyPeerUrl) -> Fut,
) -> Response<ProxyBody> {
    use subtle::ConstantTimeEq;

    if request.method() == Method::OPTIONS && request.uri().path() == PROXY_CHALLENGE_PATH {
        let Some(nonce) = request
            .headers()
            .get(PROXY_NONCE)
            .and_then(|value| value.to_str().ok())
            .filter(|nonce| (16..=128).contains(&nonce.len()) && nonce.bytes().all(|b| b.is_ascii_hexdigit()))
        else {
            return failure(StatusCode::BAD_REQUEST, "Missing or invalid proxy challenge nonce");
        };
        let proof = hmac_sha256_hex(token.as_bytes(), nonce.as_bytes());
        return Response::builder()
            .status(StatusCode::OK)
            .header(PROXY_PROOF, proof)
            .body(
                Full::new(Bytes::new())
                    .map_err(|never| match never {})
                    .boxed_unsync(),
            )
            .unwrap_or_else(|_| failure(StatusCode::INTERNAL_SERVER_ERROR, "Proxy challenge error"));
    }

    let authenticated = request.headers().get(PROXY_AUTH).is_some_and(|value| {
        bool::from(token.as_bytes().ct_eq(value.as_bytes()))
    });
    if !authenticated {
        return failure(StatusCode::FORBIDDEN, "Invalid peer proxy token");
    }
    if request.method() == Method::CONNECT {
        return failure(StatusCode::BAD_REQUEST, "CONNECT is unsupported");
    }
    let Ok((url, target)) = peer_target(request.headers()) else {
        return failure(StatusCode::FORBIDDEN, "Invalid peer target");
    };
    let Ok(verified) = verify(target).await else {
        return failure(StatusCode::FORBIDDEN, "Peer route verification failed");
    };
    if !verified.allowed {
        return failure(StatusCode::FORBIDDEN, "Peer route rejected");
    }
    forward_peer(request, url, verified)
        .await
        .unwrap_or_else(|_| failure(StatusCode::BAD_GATEWAY, "Peer backend unavailable"))
}

fn strip_peer_headers(headers: &mut HeaderMap) {
    strip_hop_headers(headers, false);
    let internal: Vec<_> = headers
        .keys()
        .filter(|name| {
            ["x-canicode-proxy-", "x-canicode-peer-", "x-canicode-wg-"]
                .iter()
                .any(|prefix| name.as_str().starts_with(prefix))
        })
        .cloned()
        .collect();
    for name in internal {
        headers.remove(name);
    }
}

async fn forward_peer(
    mut request: Request<Incoming>,
    url: url::Url,
    verified: Verification,
) -> Result<Response<ProxyBody>> {
    use url::Position;
    use wg_route::Transport;

    let ip = verified.resolved_ip.context("verified peer URL has no resolved IP")?;
    let interface = match verified.transport {
        Transport::Loopback if ip.is_loopback() => None,
        Transport::Wireguard => Some(verified.interface.context("missing verified WireGuard interface")?),
        _ => bail!("expected a verified HTTP route"),
    };
    let address = SocketAddr::new(ip, url.port_or_known_default().context("missing peer port")?);
    *request.uri_mut() = url[Position::BeforePath..Position::AfterQuery].parse()?;
    *request.version_mut() = Version::HTTP_11;
    let headers = request.headers_mut();
    strip_peer_headers(headers);
    headers.insert(header::HOST, HeaderValue::from_str(&url[Position::BeforeHost..Position::AfterPort])?);
    headers.insert(header::CONNECTION, HeaderValue::from_static("close"));

    let stream = tokio::time::timeout(Duration::from_secs(15), connect_peer(address, interface.as_deref())).await??;
    let (mut sender, conn) = http1::handshake(TokioIo::new(stream)).await?;
    // Keep the driver owned by the request until headers arrive, then by the response body.
    let driver = AbortOnDropHandle::new(tokio::spawn(async move {
        let _ = conn.await;
    }));
    let mut response = sender.send_request(request).await?;
    if response.status() == StatusCode::SWITCHING_PROTOCOLS {
        bail!("peer protocol upgrades are unsupported");
    }
    strip_peer_headers(response.headers_mut());
    Ok(response.map(|body| PeerBody { body, _driver: driver }.boxed_unsync()))
}

async fn connect_peer(address: SocketAddr, interface: Option<&str>) -> Result<TcpStream> {
    let Some(interface) = interface else {
        return Ok(TcpStream::connect(address).await?);
    };
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let socket = interface_socket(address, interface).context("binding peer connection to WireGuard")?;
        socket.set_nonblocking(true)?;
        Ok(tokio::net::TcpSocket::from_std_stream(socket.into()).connect(address).await?)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    bail!("interface-bound peer sockets are unsupported on this platform ({interface})")
}

struct PeerBody {
    body: Incoming,
    _driver: AbortOnDropHandle<()>,
}

impl Body for PeerBody {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, hyper::Error>>> {
        Pin::new(&mut self.body).poll_frame(cx)
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}

impl Message<StatusRequest> for WgEdgeActor {
    type Reply = Result<WireguardStatus>;
    async fn handle(
        &mut self,
        msg: StatusRequest,
        _: &mut Context<Self, Self::Reply>,
    ) -> Self::Reply {
        tokio::task::spawn_blocking(move || wireguard_status(msg.wg_interface)).await?
    }
}

pub(crate) fn wireguard_status(interface: Option<String>) -> Result<WireguardStatus> {
    let interface = interface.or_else(|| std::env::var("CANICODE_WG_INTERFACE").ok());
    wg_route::wireguard_status(interface.as_deref())
}

impl Message<PairingRequest> for WgEdgeActor {
    type Reply = Result<PairingInfo>;
    async fn handle(
        &mut self,
        msg: PairingRequest,
        _: &mut Context<Self, Self::Reply>,
    ) -> Self::Reply {
        tokio::task::spawn_blocking(move || pairing_info(msg)).await?
    }
}

pub fn pairing_info(request: PairingRequest) -> Result<PairingInfo> {
    let status = wireguard_status(request.wg_interface.clone())?;
    let ip = status
        .recommended_bind_ip
        .context("no active WireGuard address for pairing; set --wg or CANICODE_WG_INTERFACE")?;
    let interface = status
        .interfaces
        .into_iter()
        .find(|iface| iface.addresses.contains(&ip))
        .map(|iface| iface.name);
    pairing::generate(request, ip, interface)
}

pub fn discover_wireguard(interface: Option<&str>) -> Result<(String, Vec<IpAddr>)> {
    let mut addresses = wg_route::wireguard_bind_addresses(interface)?.into_iter();
    let (first, name) = addresses.next().context("no active WireGuard address")?;
    let mut ips = vec![wg_route::canonical(first)];
    ips.extend(addresses.filter_map(|(ip, iface)| (iface == name).then(|| wg_route::canonical(ip))));
    ips.retain(|ip| !ip.is_loopback());
    ips.sort_unstable();
    ips.dedup();
    if ips.is_empty() {
        bail!("no active non-loopback WireGuard address on {name}");
    }
    Ok((name, ips))
}

#[derive(Clone, Debug)]
pub struct EdgeOptions {
    pub upstream: SocketAddr,
    pub interface: Option<String>,
    pub port: u16,
    pub lan: bool,
    pub tls_cert: Option<PathBuf>,
    pub tls_key: Option<PathBuf>,
}

#[derive(Clone, Debug)]
pub struct EdgeLaunchOptions {
    pub options: EdgeOptions,
    pub require_wireguard: bool,
    pub wg_cidrs: Vec<ipnet::IpNet>,
    pub loopback_only: bool,
}

impl From<EdgeOptions> for EdgeLaunchOptions {
    fn from(options: EdgeOptions) -> Self {
        Self {
            options,
            require_wireguard: false,
            wg_cidrs: Vec::new(),
            loopback_only: false,
        }
    }
}

#[derive(Debug)]
pub struct RunningEdge {
    pub addresses: Vec<SocketAddr>,
    pub wg_addresses: Vec<SocketAddr>,
    pub wg_interface: Option<String>,
    pub tls: bool,
    cancel: CancellationToken,
    task: JoinHandle<Result<()>>,
}

impl RunningEdge {
    pub fn stop(&self) {
        self.cancel.cancel();
    }
    pub async fn wait(&mut self) -> Result<()> {
        (&mut self.task).await?
    }
}

impl Drop for RunningEdge {
    fn drop(&mut self) {
        self.stop();
    }
}

impl Message<EdgeLaunchOptions> for WgEdgeActor {
    type Reply = Result<RunningEdge>;

    async fn handle(
        &mut self,
        msg: EdgeLaunchOptions,
        _: &mut Context<Self, Self::Reply>,
    ) -> Self::Reply {
        let mut edge = Edge::bind_with(msg).await?;
        let addresses = edge.local_addrs()?;
        let tls = edge.tls.is_some();
        let cancel = self.cancel.child_token();
        let wg_addresses = std::mem::take(&mut edge.wg_addresses);
        let wg_interface = edge.wg_interface.take();
        let task = tokio::spawn(edge.run(cancel.clone()));
        Ok(RunningEdge {
            addresses,
            wg_addresses,
            wg_interface,
            tls,
            cancel,
            task,
        })
    }
}

#[derive(Clone, Copy)]
enum Ingress {
    Loopback,
    Wireguard,
    Lan,
}

fn is_lan_ip(ip: IpAddr) -> bool {
    let ip = wg_route::canonical(ip);
    if ip.is_unspecified() {
        return false;
    }
    match ip {
        IpAddr::V4(ip) => {
            ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || matches!(
                    ip.octets(),
                    [0, ..] | [100, 64..=127, ..] | [198, 18..=19, ..]
                )
        }
        IpAddr::V6(ip) => ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local(),
    }
}

pub struct Edge {
    listeners: Vec<(TcpListener, Ingress)>,
    upstream: SocketAddr,
    tls: Option<TlsAcceptor>,
    wg_addresses: Vec<SocketAddr>,
    wg_interface: Option<String>,
    wg_cidrs: Arc<[ipnet::IpNet]>,
}

impl Edge {
    #[cfg(unix)]
    fn lan_addresses(wg_addresses: &[(IpAddr, String)]) -> Result<Vec<SocketAddr>> {
        use nix::{ifaddrs::getifaddrs, net::if_::InterfaceFlags};
        let mut addresses: Vec<_> = getifaddrs()?
            .filter(|addr| addr.flags.contains(InterfaceFlags::IFF_UP))
            .filter_map(|addr| {
                let address = addr.address?;
                address
                    .as_sockaddr_in()
                    .map(|ip| SocketAddr::from(*ip))
                    .or_else(|| address.as_sockaddr_in6().map(|ip| SocketAddr::from(*ip)))
            })
            .filter(|address| {
                let ip = wg_route::canonical(address.ip());
                !ip.is_loopback()
                    && is_lan_ip(ip)
                    && !wg_addresses
                        .iter()
                        .any(|(wg_ip, _)| wg_route::canonical(*wg_ip) == ip)
            })
            .collect();
        addresses.sort_unstable();
        addresses.dedup();
        Ok(addresses)
    }

    #[cfg(not(unix))]
    fn lan_addresses(_: &[(IpAddr, String)]) -> Result<Vec<SocketAddr>> {
        bail!("LAN edge listeners are unsupported on this platform")
    }

    pub async fn bind(options: EdgeOptions) -> Result<Self> {
        Self::bind_with(options.into()).await
    }

    pub async fn bind_with(launch: EdgeLaunchOptions) -> Result<Self> {
        let EdgeLaunchOptions {
            options,
            require_wireguard,
            wg_cidrs: explicit_wg_cidrs,
            loopback_only,
        } = launch;
        if options.upstream.ip() != IpAddr::V4(Ipv4Addr::LOCALHOST) || options.upstream.port() == 0
        {
            bail!("edge upstream must be 127.0.0.1:<nonzero-port>");
        }
        let wg_cidrs = if explicit_wg_cidrs.is_empty() {
            RouteOptions::from_env().context("invalid CANICODE_WG_CIDRS")?.cidrs
        } else {
            explicit_wg_cidrs
        };
        if options.port != 0 && options.port == options.upstream.port() {
            bail!("edge and upstream ports must differ");
        }
        let (tls, mut wg_binds, lan_ips) = tokio::task::spawn_blocking(move || -> Result<_> {
            let interface = (!loopback_only)
                .then(|| options.interface.or_else(|| std::env::var("CANICODE_WG_INTERFACE").ok()))
                .flatten();
            let strict_wg = require_wireguard || interface.is_some();
            let supports_wg = cfg!(any(target_os = "linux", target_os = "macos"));
            if strict_wg && !supports_wg {
                bail!("interface-bound WireGuard ingress is unsupported on this platform");
            }
            let cert = options
                .tls_cert
                .or_else(|| std::env::var_os("CANICODE_TLS_CERT").map(Into::into));
            let key = options
                .tls_key
                .or_else(|| std::env::var_os("CANICODE_TLS_KEY").map(Into::into));
            let tls = match (cert, key) {
                (Some(cert), Some(key)) => {
                    Some(TlsAcceptor::from(tls::server_config(&cert, &key)?))
                }
                (None, None) => None,
                _ => bail!("configure both CANICODE_TLS_CERT and CANICODE_TLS_KEY"),
            };
            let wg_binds = if loopback_only || !supports_wg {
                Vec::new()
            } else if strict_wg {
                let (name, ips) = discover_wireguard(interface.as_deref())?;
                ips.into_iter().map(|ip| (ip, name.clone())).collect()
            } else {
                wg_route::wireguard_bind_addresses(None).unwrap_or_default()
            };
            let lan_ips = if options.lan {
                let addresses = wg_route::wireguard_bind_addresses(None).unwrap_or_default();
                Self::lan_addresses(&addresses)?
            } else {
                Vec::new()
            };
            Ok((tls, wg_binds, lan_ips))
        })
        .await??;
        for (ip, _) in &mut wg_binds {
            *ip = wg_route::canonical(*ip);
        }
        wg_binds.retain(|(ip, _)| !ip.is_loopback());
        wg_binds.sort_unstable();
        wg_binds.dedup();
        let wg_interface = wg_binds.first().map(|(_, iface)| iface.clone());
        let mut listeners = Vec::with_capacity(1 + wg_binds.len() + lan_ips.len());
        let mut wg_addresses = Vec::with_capacity(wg_binds.len());
        let loopback = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
        let binds = std::iter::once((loopback, None, Ingress::Loopback))
            .chain(wg_binds.iter().map(|(ip, iface)| {
                (
                    SocketAddr::new(*ip, 0),
                    Some(iface.as_str()),
                    Ingress::Wireguard,
                )
            }))
            .chain(
                lan_ips
                    .into_iter()
                    .map(|address| (address, None, Ingress::Lan)),
            );
        let mut port = options.port;
        for (mut address, interface, ingress) in binds {
            address.set_port(port);
            let listener = if let Some(iface) = interface {
                bind_to_interface(address, iface)
                    .with_context(|| format!("binding edge to {address} on WireGuard interface {iface}; check interface permissions or use loopback"))?
            } else {
                TcpListener::bind(address)
                    .await
                    .with_context(|| format!("binding edge to {address}"))?
            };
            let address = listener.local_addr()?;
            port = address.port();
            if interface.is_some() {
                wg_addresses.push(address);
            }
            listeners.push((listener, ingress));
        }
        Ok(Self {
            listeners,
            upstream: options.upstream,
            tls,
            wg_addresses,
            wg_interface,
            wg_cidrs: wg_cidrs.into(),
        })
    }

    pub fn local_addrs(&self) -> Result<Vec<SocketAddr>> {
        Ok(self
            .listeners
            .iter()
            .map(|(listener, _)| listener.local_addr())
            .collect::<std::io::Result<_>>()?)
    }

    pub async fn run(self, cancel: CancellationToken) -> Result<()> {
        let _cancel_on_exit = cancel.clone().drop_guard();
        let permits = std::sync::Arc::new(Semaphore::new(256));
        let mut servers = JoinSet::new();
        for (listener, ingress) in self.listeners {
            let tls = self.tls.clone();
            let cancel = cancel.clone();
            let permits = permits.clone();
            let upstream = self.upstream;
            let wg_cidrs = self.wg_cidrs.clone();
            servers.spawn(async move {
                let mut connections = JoinSet::new();
                loop {
                    tokio::select! {
                        () = cancel.cancelled() => return Ok::<(), std::io::Error>(()),
                        Some(_) = connections.join_next(), if !connections.is_empty() => {},
                        accept = listener.accept() => {
                            let (conn, peer) = accept?;
                            let allowed = match ingress {
                                Ingress::Loopback => true,
                                Ingress::Wireguard => {
                                    let ip = wg_route::canonical(peer.ip());
                                    wg_cidrs.is_empty() || wg_cidrs.iter().any(|net| net.contains(&ip))
                                }
                                Ingress::Lan => is_lan_ip(peer.ip()),
                            };
                            if !allowed { continue; }
                            let Ok(permit) = permits.clone().try_acquire_owned() else { continue; };
                            let tls = tls.clone();
                            let cancel = cancel.clone();
                            connections.spawn(async move {
                                let permit = std::sync::Arc::new(permit);
                                if let Some(tls) = tls {
                                    if let Ok(Ok(stream)) = tokio::time::timeout(Duration::from_secs(10), tls.accept(conn)).await {
                                        serve(stream, upstream, peer, true, cancel, permit).await;
                                    }
                                } else { serve(conn, upstream, peer, false, cancel, permit).await; }
                            });
                        }
                    }
                }
            });
        }
        while let Some(result) = servers.join_next().await {
            result??;
        }
        Ok(())
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn interface_socket(address: SocketAddr, interface: &str) -> Result<socket2::Socket> {
    use socket2::{Domain, Protocol, Socket, Type};

    let socket = Socket::new(Domain::for_address(address), Type::STREAM, Some(Protocol::TCP))?;
    #[cfg(target_os = "linux")]
    socket.bind_device(Some(interface.as_bytes()))?;
    #[cfg(target_os = "macos")]
    {
        let index = std::num::NonZeroU32::new(nix::net::if_::if_nametoindex(interface)?)
            .context("WireGuard interface has no index")?;
        if address.is_ipv4() {
            socket.bind_device_by_index_v4(Some(index))?;
        } else {
            socket.bind_device_by_index_v6(Some(index))?;
        }
    }
    Ok(socket)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn bind_to_interface(address: SocketAddr, interface: &str) -> Result<TcpListener> {
    let socket = interface_socket(address, interface)?;
    if address.is_ipv6() {
        socket.set_only_v6(true)?;
    }
    socket.set_reuse_address(true)?;
    socket.set_nonblocking(true)?;
    socket.bind(&address.into())?;
    socket.listen(128)?;
    Ok(TcpListener::from_std(socket.into())?)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn bind_to_interface(_: SocketAddr, _: &str) -> Result<TcpListener> {
    bail!("interface-bound edge listeners are unsupported on this platform")
}

type ProxyBody = UnsyncBoxBody<Bytes, hyper::Error>;
type Permit = std::sync::Arc<tokio::sync::OwnedSemaphorePermit>;

async fn serve(
    stream: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    upstream: SocketAddr,
    peer: SocketAddr,
    https: bool,
    cancel: CancellationToken,
    permit: Permit,
) {
    let service = service_fn(move |request| {
        let cancel = cancel.clone();
        let permit = permit.clone();
        async move {
            let reply = match forward(request, upstream, peer, https, cancel, permit).await {
                Ok(response) => response,
                Err(_) => failure(StatusCode::BAD_GATEWAY, "Local backend unavailable"),
            };
            Ok::<_, Infallible>(reply)
        }
    });
    let _ = hyper::server::conn::http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(Duration::from_secs(10))
        .serve_connection(TokioIo::new(stream), service)
        .with_upgrades()
        .await;
}

fn failure(status: StatusCode, text: &'static str) -> Response<ProxyBody> {
    let mut res = Response::new(
        Full::new(Bytes::from_static(text.as_bytes()))
            .map_err(|never| match never {})
            .boxed_unsync(),
    );
    *res.status_mut() = status;
    res
}

fn has_token(headers: &HeaderMap, name: HeaderName, token: &str) -> bool {
    headers
        .get_all(name)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(','))
        .any(|part| part.trim().eq_ignore_ascii_case(token))
}

fn strip_hop_headers(headers: &mut HeaderMap, upgrade: bool) {
    let nominations: Vec<_> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(','))
        .filter_map(|s| HeaderName::from_bytes(s.trim().as_bytes()).ok())
        .collect();
    for key in nominations {
        headers.remove(key);
    }
    for key in [
        "connection",
        "keep-alive",
        "proxy-connection",
        "proxy-authorization",
        "proxy-authenticate",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ] {
        headers.remove(key);
    }
    if upgrade {
        headers.insert(header::CONNECTION, HeaderValue::from_static("upgrade"));
        headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
    }
}

async fn forward(
    mut request: Request<Incoming>,
    upstream: SocketAddr,
    peer: SocketAddr,
    https: bool,
    cancel: CancellationToken,
    permit: Permit,
) -> Result<Response<ProxyBody>> {
    if request.method() == Method::CONNECT || request.uri().authority().is_some() {
        return Ok(failure(
            StatusCode::BAD_REQUEST,
            "Expected an origin-form request",
        ));
    }
    let websocket = request.method() == Method::GET
        && has_token(request.headers(), header::CONNECTION, "upgrade")
        && has_token(request.headers(), header::UPGRADE, "websocket");
    let client_upgrade = websocket.then(|| hyper::upgrade::on(&mut request));
    strip_hop_headers(request.headers_mut(), websocket);
    for key in [
        "forwarded",
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-port",
        "x-forwarded-proto",
        "x-real-ip",
    ] {
        request.headers_mut().remove(key);
    }
    request.headers_mut().insert(
        "x-forwarded-for",
        HeaderValue::from_str(&peer.ip().to_string())?,
    );
    request.headers_mut().insert(
        "x-forwarded-proto",
        HeaderValue::from_static(if https { "https" } else { "http" }),
    );
    *request.version_mut() = Version::HTTP_11;
    let stream =
        tokio::time::timeout(Duration::from_secs(5), TcpStream::connect(upstream)).await??;
    let (mut sender, conn) = http1::handshake(TokioIo::new(stream)).await?;
    let driver = tokio::spawn(async move {
        let _ = conn.with_upgrades().await;
    });
    let mut response = match sender.send_request(request).await {
        Ok(response) => response,
        Err(err) => {
            driver.abort();
            return Err(err.into());
        }
    };
    if response.status() == StatusCode::SWITCHING_PROTOCOLS {
        let Some(client) = client_upgrade else {
            return Ok(failure(
                StatusCode::BAD_GATEWAY,
                "Unexpected backend protocol upgrade",
            ));
        };
        if !has_token(response.headers(), header::UPGRADE, "websocket") {
            return Ok(failure(
                StatusCode::BAD_GATEWAY,
                "Unexpected backend upgrade protocol",
            ));
        }
        let backend = hyper::upgrade::on(&mut response);
        tokio::spawn(async move {
            let _permit = permit;
            tokio::select! {
                () = cancel.cancelled() => {},
                () = async {
                    if let Ok((client, backend)) = tokio::try_join!(client, backend) {
                        let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(client), &mut TokioIo::new(backend)).await;
                    }
                } => {},
            }
        });
        strip_hop_headers(response.headers_mut(), true);
    } else {
        strip_hop_headers(response.headers_mut(), false);
    }
    Ok(response.map(BodyExt::boxed_unsync))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    #[test]
    fn lan_accepts_private_tailnet_and_link_local_addresses_only() -> Result<()> {
        for address in [
            "10.1.2.3",
            "172.16.0.1",
            "192.168.0.1",
            "100.64.0.1",
            "100.127.255.254",
            "fc00::1",
            "fd7a:115c:a1e0::1",
            "169.254.1.1",
            "fe80::1",
            "::ffff:100.64.0.1",
        ] {
            assert!(is_lan_ip(address.parse()?), "{address}");
        }
        for address in [
            "8.8.8.8",
            "100.63.255.255",
            "100.128.0.0",
            "2606:4700::1111",
            "ff02::1",
            "0.0.0.0",
            "::",
            "::ffff:8.8.8.8",
        ] {
            assert!(!is_lan_ip(address.parse()?), "{address}");
        }
        Ok(())
    }

    #[tokio::test]
    async fn refuses_to_listen_when_ingress_binding_fails() {
        assert!(bind_to_interface("127.0.0.1:0".parse().unwrap(), "no-such-wg").is_err());
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn peer_proxy_returns_502_when_egress_binding_fails() -> Result<()> {
        tokio::time::timeout(Duration::from_secs(2), async {
            let backend = TcpListener::bind("127.0.0.1:0").await?;
            let peer = backend.local_addr()?;
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let address = listener.local_addr()?;
            let server = async {
                let (stream, _) = listener.accept().await?;
                serve_peer(stream, Arc::new(Zeroizing::new("test-token".into())), |target| async move {
                    // This exercises a verified route whose interface vanished before connect.
                    Ok(Verification {
                        allowed: true,
                        transport: wg_route::Transport::Wireguard,
                        interface: target.wg_interface,
                        resolved_ip: Some(peer.ip()),
                        diagnostic: String::new(),
                    })
                }).await;
                Ok::<_, anyhow::Error>(())
            };
            let client = async {
                let mut client = BufReader::new(TcpStream::connect(address).await?);
                client.write_all(format!(
                    "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\
                    {PROXY_AUTH}: test-token\r\n{PEER_TARGET}: http://{peer}/\r\n\
                    {WG_INTERFACE}: no-such-wg\r\n\r\n"
                ).as_bytes()).await?;
                assert!(read_headers(&mut client).await?.starts_with("HTTP/1.1 502 "));
                Ok::<_, anyhow::Error>(())
            };
            tokio::try_join!(server, client)?;
            Ok(())
        }).await?
    }

    async fn read_headers(io: &mut BufReader<TcpStream>) -> Result<String> {
        let mut headers = String::new();
        loop {
            let mut line = String::new();
            if io.read_line(&mut line).await? == 0 {
                bail!("unexpected end of HTTP headers");
            }
            if line == "\r\n" {
                return Ok(headers);
            }
            headers.push_str(&line);
        }
    }

    #[tokio::test]
    async fn proxies_http_and_websocket_bytes_to_loopback() -> Result<()> {
        tokio::time::timeout(Duration::from_secs(5), async {
            let backend = TcpListener::bind("127.0.0.1:0").await?;
            let upstream = backend.local_addr()?;
            let relay = WgEdgeActor::start();
            let mut edge = EdgeLaunchOptions {
                options: EdgeOptions {
                    upstream,
                    interface: None,
                    port: 0,
                    lan: false,
                    tls_cert: None,
                    tls_key: None,
                },
                require_wireguard: false,
                loopback_only: true,
                wg_cidrs: Vec::new(),
            }
            .start(&relay)
            .await?;
            let address = edge.addresses.iter().copied().find(|addr| addr.ip() == IpAddr::V4(Ipv4Addr::LOCALHOST)).context("missing loopback edge")?;
            let backend = tokio::spawn(async move {
                let mut http = BufReader::new(backend.accept().await?.0);
                let headers = read_headers(&mut http).await?;
                assert!(headers.starts_with("GET /health HTTP/1.1\r\n"));
                assert!(headers.contains("x-forwarded-proto: http\r\n"));
                assert!(!headers.contains("forged"));
                http.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await?;
                drop(http);
                let mut ws = BufReader::new(backend.accept().await?.0);
                let headers = read_headers(&mut ws).await?.to_ascii_lowercase();
                assert!(headers.starts_with("get /ws?transport=pty http/1.1\r\n"));
                assert!(headers.contains("upgrade: websocket\r\n"));
                ws.write_all(b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n").await?;
                let mut frame = [0; 8];
                ws.read_exact(&mut frame).await?;
                // Masked client binary frame containing `ok`.
                assert_eq!(frame, [0x82, 0x82, 0x01, 0x02, 0x03, 0x04, b'o' ^ 1, b'k' ^ 2]);
                ws.write_all(b"\x82\x02ok").await?;
                Ok::<_, anyhow::Error>(())
            });
            let mut client = BufReader::new(TcpStream::connect(address).await?);
            client.write_all(b"GET /health HTTP/1.1\r\nHost: localhost\r\nX-Forwarded-Proto: forged\r\n\r\n").await?;
            assert!(read_headers(&mut client).await?.starts_with("HTTP/1.1 200 OK\r\n"));
            let mut body = [0; 2];
            client.read_exact(&mut body).await?;
            assert_eq!(&body, b"ok");
            let mut client = BufReader::new(TcpStream::connect(address).await?);
            client.write_all(b"GET /ws?transport=pty HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n").await?;
            assert!(read_headers(&mut client).await?.starts_with("HTTP/1.1 101 Switching Protocols\r\n"));
            client.write_all(&[0x82, 0x82, 1, 2, 3, 4, b'o' ^ 1, b'k' ^ 2]).await?;
            let mut frame = [0; 4];
            client.read_exact(&mut frame).await?;
            assert_eq!(&frame, b"\x82\x02ok");
            backend.await??;
            relay.stop_gracefully().await?;
            relay.wait_for_shutdown().await;
            edge.wait().await
        }).await?
    }
}
