//! Network address classification (loopback, LAN, link-local, CGNAT, Tailnet),
//! WireGuard route verification (`CANICODE_WG_CIDRS` / `canicode_native::wg_route`),
//! private-network socket gating, and rustls TLS server configuration.
//!
//! Mirrors `packages/shared/src/hostClassification.ts`, `apps/server/src/startupAccess.ts`,
//! and delegates WireGuard/TLS primitives to `canicode_native::{wg_route, tls}`.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::Path;
use std::sync::Arc;

use canicode_native::tls;
use canicode_native::wg_route::{self, RouteOptions, Verification, WireguardStatus};
use thiserror::Error;
use tokio_rustls::TlsAcceptor;

#[derive(Debug, Error)]
pub enum NetworkError {
    #[error("invalid CANICODE_WG_CIDRS / WireGuard route options: {0}")]
    InvalidRouteOptions(String),
    #[error("TLS configuration error: {0}")]
    TlsConfig(String),
    #[error("WireGuard status query failed: {0}")]
    Wireguard(String),
}

/// Normalizes IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`) back to plain IPv4.
pub fn canonical_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, IpAddr::V4),
        IpAddr::V4(_) => ip,
    }
}

/// Returns `true` for IPv4 `127.0.0.0/8` or IPv6 `::1` (including `::ffff:127.x.x.x`).
pub fn is_loopback_ip(ip: IpAddr) -> bool {
    canonical_ip(ip).is_loopback()
}

/// Returns `true` for IPv4 link-local `169.254.0.0/16` or IPv6 link-local `fe80::/10`.
pub fn is_link_local_ip(ip: IpAddr) -> bool {
    match canonical_ip(ip) {
        IpAddr::V4(v4) => v4.is_link_local(),
        IpAddr::V6(v6) => (v6.segments()[0] & 0xffc0) == 0xfe80,
    }
}

/// Returns `true` for RFC 1918 LAN IPv4 (`10/8`, `172.16/12`, `192.168/16`) or IPv6 ULA (`fc00::/7`).
pub fn is_lan_ip(ip: IpAddr) -> bool {
    match canonical_ip(ip) {
        IpAddr::V4(v4) => v4.is_private(),
        IpAddr::V6(v6) => (v6.segments()[0] & 0xfe00) == 0xfc00,
    }
}

/// Returns `true` for RFC 6598 shared CGNAT / Tailscale IPv4 space (`100.64.0.0/10`).
pub fn is_cgnat_ip(ip: IpAddr) -> bool {
    match canonical_ip(ip) {
        IpAddr::V4(v4) => {
            let [a, b, _, _] = v4.octets();
            a == 100 && (64..=127).contains(&b)
        }
        IpAddr::V6(_) => false,
    }
}

/// Returns `true` for Tailscale IPv6 (`fd7a:115c:a1e0::/48`).
pub fn is_tailscale_ipv6(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V6(v6) => {
            let seg = v6.segments();
            seg[0] == 0xfd7a && seg[1] == 0x115c && seg[2] == 0xa1e0
        }
        IpAddr::V4(_) => false,
    }
}

/// Private-network address predicate matching `apps/server/src/startupAccess.ts::isPrivateNetworkAddress`:
/// Loopback, RFC 1918 LAN, CGNAT/tailnet (`100.64/10`), or benchmark (`198.18/15`),
/// explicitly EXCLUDING link-local (`169.254.0.0/16`) and public/routable addresses.
pub fn is_private_network_ip(ip: IpAddr) -> bool {
    match canonical_ip(ip) {
        IpAddr::V4(v4) => {
            if v4.is_link_local() {
                return false;
            }
            let [a, b, _, _] = v4.octets();
            a == 0
                || a == 10
                || a == 127
                || (a == 100 && (64..=127).contains(&b))
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
                || (a == 198 && (18..=19).contains(&b))
        }
        IpAddr::V6(v6) => {
            if v6.is_loopback() || v6.is_unspecified() {
                return true;
            }
            let first = v6.segments()[0];
            // ULA fc00::/7 (includes Tailscale fd7a:115c:a1e0::/48); exclude link-local fe80::/10.
            (first & 0xfe00) == 0xfc00
        }
    }
}

/// Private-network socket gate matching `apps/server/src/startupAccess.ts::acceptsPrivateNetworkConnection`.
/// Both local AND remote endpoints must be private (non-link-local) addresses, or explicitly
/// allowed by `wg_cidrs` when a WireGuard interface/CIDR allowlist is active.
pub fn accepts_private_network_connection(
    local_addr: SocketAddr,
    remote_addr: SocketAddr,
    wg_route_opts: Option<&RouteOptions>,
) -> bool {
    let local_ip = canonical_ip(local_addr.ip());
    let remote_ip = canonical_ip(remote_addr.ip());

    let local_ok = is_private_network_ip(local_ip)
        || wg_route_opts.is_some_and(|opts| opts.cidrs.iter().any(|net| net.contains(&local_ip)));
    let remote_ok = is_private_network_ip(remote_ip)
        || wg_route_opts.is_some_and(|opts| opts.cidrs.iter().any(|net| net.contains(&remote_ip)));

    local_ok && remote_ok
}

/// Classifies an IP address into coarse transport categories for logging and access policy.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NetworkZone {
    Loopback,
    LinkLocal,
    Lan,
    CgnatOrTailnet,
    WireguardAllowed,
    Public,
}

pub fn classify_ip(ip: IpAddr, wg_route_opts: Option<&RouteOptions>) -> NetworkZone {
    let ip = canonical_ip(ip);
    if ip.is_loopback() {
        return NetworkZone::Loopback;
    }
    if is_link_local_ip(ip) {
        return NetworkZone::LinkLocal;
    }
    if let Some(opts) = wg_route_opts
        && opts.cidrs.iter().any(|net| net.contains(&ip))
    {
        return NetworkZone::WireguardAllowed;
    }
    if is_cgnat_ip(ip) || is_tailscale_ipv6(ip) {
        return NetworkZone::CgnatOrTailnet;
    }
    if is_lan_ip(ip) {
        return NetworkZone::Lan;
    }
    NetworkZone::Public
}

/// Loads `RouteOptions` from `CANICODE_WG_INTERFACE` and `CANICODE_WG_CIDRS`.
pub fn load_wg_route_options() -> Result<RouteOptions, NetworkError> {
    RouteOptions::from_env().map_err(|e| NetworkError::InvalidRouteOptions(e.to_string()))
}

/// Verifies a peer URL against HTTPS, loopback, or kernel-verified WireGuard + `CANICODE_WG_CIDRS`.
pub fn verify_peer_route(url: &str, opts: &RouteOptions) -> Verification {
    wg_route::verify_peer_url(url, opts)
}

/// Queries live WireGuard interfaces and recommended bind IP via `canicode_native::wg_route`.
pub fn query_wireguard_status(interface: Option<&str>) -> Result<WireguardStatus, NetworkError> {
    wg_route::wireguard_status(interface).map_err(|e| NetworkError::Wireguard(e.to_string()))
}

/// Loads a `tokio_rustls::TlsAcceptor` from PEM certificate and private key paths
/// using `canicode_native::tls::server_config`.
pub fn load_tls_acceptor(cert_path: &Path, key_path: &Path) -> Result<TlsAcceptor, NetworkError> {
    let cfg = tls::server_config(cert_path, key_path)
        .map_err(|e| NetworkError::TlsConfig(e.to_string()))?;
    Ok(TlsAcceptor::from(cfg))
}

/// Generates a fresh CA + server TLS certificate bundle in `dir` and returns a live `TlsAcceptor`.
pub fn generate_and_load_tls_acceptor(
    dir: &Path,
    extra_sans: &[String],
    days: u32,
    force: bool,
) -> Result<(tls::TlsFiles, TlsAcceptor), NetworkError> {
    let files = tls::generate(dir, None, extra_sans, days, force)
        .map_err(|e| NetworkError::TlsConfig(e.to_string()))?;
    let acceptor = load_tls_acceptor(&files.server_cert, &files.server_key)?;
    Ok((files, acceptor))
}

/// Formats an IP/host string safely for URLs (bracketing bare IPv6 literals).
pub fn format_host_for_url(host: &str) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

pub fn is_wildcard_host(host: Option<&str>) -> bool {
    matches!(host, Some("0.0.0.0" | "::" | "[::]"))
}

/// Resolves a loopback connect IP for a server bound to `host`.
pub fn loopback_connect_ip(host: Option<&str>) -> IpAddr {
    match host {
        Some("::" | "[::]") => IpAddr::V6(Ipv6Addr::LOCALHOST),
        Some(raw) => raw
            .trim_matches(|c| c == '[' || c == ']')
            .parse::<IpAddr>()
            .ok()
            .filter(|ip| !ip.is_unspecified())
            .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST)),
        None => IpAddr::V4(Ipv4Addr::LOCALHOST),
    }
}

/// Wraps an optional `TlsAcceptor` + `RouteOptions` network policy for the HTTP listener.
#[derive(Clone, Default)]
pub struct HttpTransportPolicy {
    pub private_network_only: bool,
    pub wg_route_options: Option<Arc<RouteOptions>>,
    pub tls_acceptor: Option<TlsAcceptor>,
}
