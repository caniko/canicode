use anyhow::{Context, Result, bail};
use ipnet::IpNet;
use serde::Serialize;
use std::net::{IpAddr, ToSocketAddrs};
use url::{Host, Url};

#[derive(Clone, Debug, Default)]
pub struct RouteOptions {
    pub interface: Option<String>,
    pub cidrs: Vec<IpNet>,
}

impl RouteOptions {
    pub fn from_env() -> Result<Self> {
        let cidrs = std::env::var("CANICODE_WG_CIDRS").unwrap_or_default();
        Ok(Self {
            interface: std::env::var("CANICODE_WG_INTERFACE").ok(),
            cidrs: cidrs
                .split(|c: char| c == ',' || c.is_whitespace())
                .filter(|s| !s.is_empty())
                .map(str::parse)
                .collect::<Result<_, _>>()?,
        })
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Verification {
    pub allowed: bool,
    pub transport: Transport,
    pub interface: Option<String>,
    pub resolved_ip: Option<IpAddr>,
    pub diagnostic: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Transport {
    Https,
    Loopback,
    Wireguard,
    Rejected,
}

enum RouteEvidence {
    Verified(String),
    MissingMetadata,
    Denied,
}

pub(crate) fn canonical(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, IpAddr::V4),
        _ => ip,
    }
}

pub fn verify_peer_url(url: &str, opts: &RouteOptions) -> Verification {
    verify(
        url,
        opts,
        |name, port| {
            Ok((name, port)
                .to_socket_addrs()?
                .map(|addr| addr.ip())
                .collect())
        },
        platform::verified_route,
    )
}

fn verify(
    url: &str,
    opts: &RouteOptions,
    resolve: impl FnOnce(&str, u16) -> Result<Vec<IpAddr>>,
    route: impl Fn(IpAddr, Option<&str>) -> RouteEvidence,
) -> Verification {
    let mut resolved_ip = None;
    let check = || -> Result<(Transport, Option<String>, &'static str)> {
        let url = Url::parse(url).context("invalid peer URL")?;
        let host = url.host().context("peer URL has no host")?;
        let ips = match host {
            Host::Ipv4(ip) => vec![ip.into()],
            Host::Ipv6(ip) => vec![ip.into()],
            Host::Domain(name) if matches!(url.scheme(), "https" | "http") => {
                match resolve(name, url.port_or_known_default().unwrap_or(80)) {
                    Ok(ips) => ips,
                    Err(_) if url.scheme() == "https" => Vec::new(),
                    Err(err) => return Err(err.context("peer host resolution failed")),
                }
            }
            Host::Domain(_) => Vec::new(),
        };
        resolved_ip = ips.first().copied().map(canonical);
        match url.scheme() {
            "https" => return Ok((Transport::Https, None, "peer uses HTTPS")),
            "http" => {}
            _ => bail!("only HTTP and HTTPS peer URLs are supported"),
        }
        let Some(first) = resolved_ip else {
            bail!("peer host has no addresses");
        };
        let mut selected_interface = None;
        for (index, ip) in ips.into_iter().map(canonical).enumerate() {
            if ip.is_loopback() {
                continue;
            }
            let listed = opts.cidrs.iter().any(|net| net.contains(&ip));
            let iface = match route(ip, opts.interface.as_deref()) {
                RouteEvidence::Verified(iface) if opts.cidrs.is_empty() || listed => iface,
                _ => bail!("no verified WireGuard route within the allowed CIDRs for {ip}"),
            };
            if index == 0 {
                selected_interface = Some(iface);
            }
        }
        Ok(if first.is_loopback() {
            (
                Transport::Loopback,
                None,
                "every peer address is trusted; selected loopback",
            )
        } else {
            (
                Transport::Wireguard,
                selected_interface,
                "every peer address is trusted; selected WireGuard",
            )
        })
    };
    match check() {
        Ok((transport, interface, diagnostic)) => Verification {
            allowed: true,
            transport,
            interface,
            resolved_ip,
            diagnostic: diagnostic.into(),
        },
        Err(err) => Verification {
            allowed: false,
            transport: Transport::Rejected,
            interface: None,
            resolved_ip,
            diagnostic: format!(
                "{err}; use HTTPS or select an active WireGuard interface with --wg; CANICODE_WG_CIDRS only constrains a verified route"
            ),
        },
    }
}

pub fn wireguard_addresses(interface: Option<&str>) -> Result<Vec<IpAddr>> {
    Ok(wireguard_bind_addresses(interface)?
        .into_iter()
        .map(|(ip, _)| ip)
        .collect())
}

pub(crate) fn wireguard_bind_addresses(interface: Option<&str>) -> Result<Vec<(IpAddr, String)>> {
    platform::addresses(interface)
}

fn named_addresses(
    interfaces: impl IntoIterator<Item = (String, Vec<IpAddr>)>,
) -> Vec<(IpAddr, String)> {
    interfaces
        .into_iter()
        .flat_map(|(name, ips)| ips.into_iter().map(move |ip| (ip, name.clone())))
        .collect()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WireguardStatus {
    pub interfaces: Vec<WireguardInterface>,
    pub recommended_bind_ip: Option<IpAddr>,
}

#[derive(Debug, Serialize)]
pub struct WireguardInterface {
    pub name: String,
    pub addresses: Vec<IpAddr>,
    pub peers: Vec<WireguardPeer>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WireguardPeer {
    pub public_key: String,
    pub allowed_ips: Vec<IpNet>,
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
fn wg_command(args: &[&str]) -> Result<String> {
    let exe = if cfg!(windows) { "wg.exe" } else { "wg" };
    let mut command = std::process::Command::new(exe);
    command.args(args);
    #[cfg(target_os = "linux")]
    let out = crate::pty_tree::command_output(&mut command)?;
    #[cfg(not(target_os = "linux"))]
    let out = command.output()?;
    if !out.status.success() {
        bail!("WireGuard metadata query failed");
    }
    Ok(String::from_utf8(out.stdout)?)
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
fn wg_peers(name: &str) -> Result<Vec<WireguardPeer>> {
    // Unlike `wg show all dump`, this never reads private or preshared keys.
    let output = wg_command(&["show", name, "allowed-ips"])?;
    Ok(output
        .lines()
        .filter_map(|line| {
            let mut fields = line
                .split(|c: char| c == ',' || c.is_whitespace())
                .filter(|s| !s.is_empty());
            Some(WireguardPeer {
                public_key: fields.next()?.to_owned(),
                allowed_ips: fields.filter_map(|s| s.parse().ok()).collect(),
            })
        })
        .collect())
}

pub fn wireguard_status(interface: Option<&str>) -> Result<WireguardStatus> {
    let interfaces = platform::status(interface)?;
    let recommended_bind_ip = interfaces
        .iter()
        .flat_map(|iface| iface.addresses.iter().copied())
        .next();
    Ok(WireguardStatus {
        interfaces,
        recommended_bind_ip,
    })
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use netlink_packet_core::{
        NLM_F_DUMP, NLM_F_DUMP_INTR, NLM_F_REQUEST, NetlinkHeader, NetlinkMessage, NetlinkPayload,
    };
    use netlink_packet_route::{
        AddressFamily, RouteNetlinkMessage,
        link::{InfoKind, LinkAttribute, LinkInfo, LinkMessage},
        route::{RouteAddress, RouteAttribute, RouteMessage, RouteType},
    };
    use netlink_sys::{Socket, SocketAddr, protocols::NETLINK_ROUTE};
    use nix::{
        ifaddrs::getifaddrs,
        net::if_::InterfaceFlags,
        sys::{
            socket::{setsockopt, sockopt::ReceiveTimeout},
            time::TimeVal,
        },
    };
    use std::{collections::BTreeMap, fs, process::Command};
    use wireguard_uapi::{DeviceInterface, WgSocket};
    use zeroize::Zeroize;

    fn output(command: &str, args: &[&str]) -> Result<String> {
        let result = crate::pty_tree::command_output(Command::new(command).args(args))
            .with_context(|| format!("cannot run {command}"))?;
        if !result.status.success() {
            bail!("{command} failed ({})", result.status);
        }
        Ok(String::from_utf8(result.stdout)?)
    }

    fn query(message: RouteNetlinkMessage, dump: bool) -> Result<Vec<RouteNetlinkMessage>> {
        let mut socket = Socket::new(NETLINK_ROUTE)?;
        socket.bind_auto()?;
        socket.connect(&SocketAddr::new(0, 0))?;
        setsockopt(&socket, ReceiveTimeout, &TimeVal::new(0, 250_000))?;
        let mut packet =
            NetlinkMessage::new(NetlinkHeader::default(), NetlinkPayload::from(message));
        packet.header.flags = NLM_F_REQUEST | if dump { NLM_F_DUMP } else { 0 };
        packet.header.sequence_number = 1;
        packet.finalize();
        let mut bytes = vec![0; packet.buffer_len()];
        packet.serialize(&mut bytes);
        socket.send(&bytes, 0)?;
        let mut result = Vec::new();
        let mut recv = vec![0; 65_536];
        loop {
            let size = socket.recv(&mut &mut recv[..], 0)?;
            let mut datagram = &recv[..size];
            while !datagram.is_empty() {
                let packet = NetlinkMessage::<RouteNetlinkMessage>::deserialize(datagram)?;
                let length = usize::try_from(packet.header.length)?;
                if length < 16
                    || length > datagram.len()
                    || packet.header.sequence_number != 1
                    || packet.header.flags & NLM_F_DUMP_INTR != 0
                {
                    bail!("incomplete kernel routing response");
                }
                match packet.payload {
                    NetlinkPayload::InnerMessage(message) => {
                        result.push(message);
                        if !dump {
                            return Ok(result);
                        }
                    }
                    NetlinkPayload::Error(err) if err.code.is_some() => {
                        return Err(err.to_io().into());
                    }
                    NetlinkPayload::Done(done) if done.code == 0 => return Ok(result),
                    _ => bail!("unexpected kernel routing response"),
                }
                datagram = &datagram[length.next_multiple_of(4).min(datagram.len())..];
            }
        }
    }

    fn interfaces() -> Result<BTreeMap<u32, String>> {
        let mut names = BTreeMap::new();
        let mut wg = None;
        for reply in query(RouteNetlinkMessage::GetLink(LinkMessage::default()), true)? {
            let RouteNetlinkMessage::NewLink(link) = reply else {
                continue;
            };
            let name = link.attributes.iter().find_map(|attr| {
                if let LinkAttribute::IfName(name) = attr {
                    Some(name)
                } else {
                    None
                }
            });
            let Some(name) = name else {
                continue;
            };
            let path = std::path::Path::new("/sys/class/net").join(name);
            let parsed = link.attributes.iter().any(|attr| matches!(attr, LinkAttribute::LinkInfo(info) if info.contains(&LinkInfo::Kind(InfoKind::Wireguard))));
            let mut sysfs = || {
                fs::read_to_string(path.join("type")).is_ok_and(|s| s.trim() == "65534")
                    && (fs::read_to_string(path.join("uevent"))
                        .is_ok_and(|s| s.lines().any(|line| line == "DEVTYPE=wireguard"))
                        || wg
                            .get_or_insert_with(|| {
                                output("wg", &["show", "interfaces"]).unwrap_or_default()
                            })
                            .split_whitespace()
                            .any(|item| item == name))
            };
            if parsed || sysfs() {
                names.insert(link.header.index, name.clone());
            }
        }
        Ok(names)
    }

    fn active_addresses(
        names: &BTreeMap<u32, String>,
        interface: Option<&str>,
    ) -> Result<BTreeMap<String, Vec<IpAddr>>> {
        let mut addresses = BTreeMap::<_, Vec<_>>::new();
        for addr in getifaddrs()? {
            if !addr.flags.contains(InterfaceFlags::IFF_UP)
                || !names.values().any(|name| name == &addr.interface_name)
                || interface.is_some_and(|name| addr.interface_name != name)
            {
                continue;
            }
            if let Some(addr_value) = addr.address {
                let ip = addr_value
                    .as_sockaddr_in()
                    .map(|a| a.ip().into())
                    .or_else(|| {
                        addr_value
                            .as_sockaddr_in6()
                            .and_then(|a| (!a.ip().is_unicast_link_local()).then(|| a.ip().into()))
                    });
                if let Some(ip) = ip {
                    addresses.entry(addr.interface_name).or_default().push(ip);
                }
            }
        }
        for ips in addresses.values_mut() {
            ips.sort_unstable();
            ips.dedup();
        }
        Ok(addresses)
    }

    pub(super) fn addresses(interface: Option<&str>) -> Result<Vec<(IpAddr, String)>> {
        let ips = named_addresses(active_addresses(&interfaces()?, interface)?);
        if ips.is_empty() {
            bail!(
                "no active WireGuard interface with usable IP addresses; check --wg or CANICODE_WG_INTERFACE"
            );
        }
        Ok(ips)
    }

    fn peers(name: &str) -> Result<Vec<WireguardPeer>> {
        if let Ok(mut sock) = WgSocket::connect()
            && let Ok(mut dev) = sock.get_device(DeviceInterface::from_name(name))
        {
            dev.private_key.zeroize();
            for peer in &mut dev.peers {
                peer.preshared_key.zeroize();
            }
            return dev
                .peers
                .into_iter()
                .map(|peer| {
                    let allowed_ips = peer
                        .allowed_ips
                        .into_iter()
                        .map(|ip| IpNet::new(ip.ipaddr, ip.cidr_mask))
                        .collect::<Result<_, _>>()?;
                    Ok(WireguardPeer {
                        public_key: STANDARD.encode(peer.public_key),
                        allowed_ips,
                    })
                })
                .collect();
        }
        wg_peers(name)
    }

    pub(super) fn status(interface: Option<&str>) -> Result<Vec<WireguardInterface>> {
        Ok(active_addresses(&interfaces()?, interface)?
            .into_iter()
            .map(|(name, addresses)| {
                let peers = peers(&name).unwrap_or_default();
                WireguardInterface {
                    name,
                    addresses,
                    peers,
                }
            })
            .collect())
    }

    fn route_to(ip: IpAddr) -> Result<Option<u32>> {
        // RTM_GETROUTE returns the kernel-selected policy route rather than guessing from subnets.
        let (family, prefix, dest) = match ip {
            IpAddr::V4(ip) => (AddressFamily::Inet, 32, RouteAddress::Inet(ip)),
            IpAddr::V6(ip) => (AddressFamily::Inet6, 128, RouteAddress::Inet6(ip)),
        };
        let mut message = RouteMessage::default();
        message.header.address_family = family;
        message.header.destination_prefix_length = prefix;
        message.attributes.push(RouteAttribute::Destination(dest));
        let replies = match query(RouteNetlinkMessage::GetRoute(message), false) {
            Ok(replies) => replies,
            Err(err)
                if err
                    .downcast_ref::<std::io::Error>()
                    .and_then(std::io::Error::raw_os_error)
                    == Some(nix::libc::ENETUNREACH) =>
            {
                return Ok(None);
            }
            Err(err) => return Err(err),
        };
        let Some(RouteNetlinkMessage::NewRoute(route)) = replies.into_iter().next() else {
            bail!("kernel did not return a route");
        };
        if !matches!(route.header.kind, RouteType::Unicast | RouteType::Local) {
            bail!("kernel route is not usable");
        }
        let dev = route
            .attributes
            .into_iter()
            .find_map(|attr| {
                if let RouteAttribute::Oif(index) = attr {
                    Some(index)
                } else {
                    None
                }
            })
            .context("kernel route has no selected output interface")?;
        Ok(Some(dev))
    }

    pub(super) fn verified_route(ip: IpAddr, interface: Option<&str>) -> RouteEvidence {
        let check = || -> Result<RouteEvidence> {
            let selected = route_to(ip)?;
            let names = interfaces()?;
            let active = active_addresses(&names, None)?;
            let Some(index) = selected else {
                return Ok(if names.is_empty() {
                    RouteEvidence::MissingMetadata
                } else {
                    RouteEvidence::Denied
                });
            };
            let Some(dev) = names.get(&index) else {
                return Ok(RouteEvidence::Denied);
            };
            if interface.is_some_and(|name| name != dev) || !active.contains_key(dev) {
                return Ok(RouteEvidence::Denied);
            }
            let listed = peers(dev)?
                .iter()
                .flat_map(|peer| &peer.allowed_ips)
                .any(|net| net.contains(&ip));
            Ok(if listed {
                RouteEvidence::Verified(dev.clone())
            } else {
                RouteEvidence::Denied
            })
        };
        check().unwrap_or(RouteEvidence::Denied)
    }

    #[cfg(test)]
    #[test]
    fn netlink_selects_kernel_loopback_route() -> Result<()> {
        let lo = nix::net::if_::if_nametoindex("lo")?;
        assert_eq!(route_to("127.0.0.1".parse()?)?, Some(lo));
        assert!(!interfaces()?.contains_key(&lo));
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use nix::{ifaddrs::getifaddrs, net::if_::InterfaceFlags};

    fn interface_addresses(name: &str) -> Result<Vec<IpAddr>> {
        if !name
            .strip_prefix("utun")
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        {
            bail!("expected a configured WireGuard utun interface");
        }
        let mut ips = Vec::new();
        for item in getifaddrs()? {
            if item.interface_name != name || !item.flags.contains(InterfaceFlags::IFF_UP) {
                continue;
            }
            if let Some(addr) = item.address {
                if let Some(a) = addr.as_sockaddr_in() {
                    ips.push(a.ip().into());
                }
                if let Some(a) = addr.as_sockaddr_in6() {
                    if !a.ip().is_unicast_link_local() {
                        ips.push(a.ip().into());
                    }
                }
            }
        }
        if ips.is_empty() {
            bail!("configured tunnel has no active addresses");
        }
        Ok(ips)
    }

    fn verified_names<'a>(metadata: &'a str, interface: Option<&str>) -> Result<Vec<&'a str>> {
        let names: Vec<_> = metadata
            .split_whitespace()
            .filter(|name| interface.is_none_or(|requested| *name == requested))
            .collect();
        if names.is_empty() && let Some(name) = interface {
            bail!("cannot verify WireGuard ownership of {name}; check `wg show interfaces`");
        }
        Ok(names)
    }

    pub(super) fn status(interface: Option<&str>) -> Result<Vec<WireguardInterface>> {
        let metadata = wg_command(&["show", "interfaces"]).unwrap_or_default();
        let names = verified_names(&metadata, interface)?;
        Ok(names
            .into_iter()
            .filter_map(|name| {
                let addresses = interface_addresses(name).ok()?;
                let peers = wg_peers(name).unwrap_or_default();
                Some(WireguardInterface {
                    name: name.into(),
                    addresses,
                    peers,
                })
            })
            .collect())
    }

    pub(super) fn addresses(interface: Option<&str>) -> Result<Vec<(IpAddr, String)>> {
        let metadata = wg_command(&["show", "interfaces"]).unwrap_or_default();
        let ips = named_addresses(verified_names(&metadata, interface)?.into_iter().filter_map(
            |name| Some((name.to_owned(), interface_addresses(name).ok()?)),
        ));
        if ips.is_empty() {
            bail!("no active WireGuard tunnel; configure the WireGuard utun with --wg");
        }
        Ok(ips)
    }

    pub(super) fn verified_route(ip: IpAddr, interface: Option<&str>) -> RouteEvidence {
        let out = std::process::Command::new("route")
            .args([
                "-n",
                "get",
                if ip.is_ipv4() { "-inet" } else { "-inet6" },
                &ip.to_string(),
            ])
            .output();
        let Ok(out) = out else {
            return RouteEvidence::Denied;
        };
        let text = String::from_utf8_lossy(&out.stdout);
        let dev = text
            .lines()
            .find_map(|line| line.trim().strip_prefix("interface:").map(str::trim));
        let Some(dev) =
            dev.filter(|dev| out.status.success() && interface.is_none_or(|name| name == *dev))
        else {
            return RouteEvidence::Denied;
        };
        if interface_addresses(dev).is_err() {
            return RouteEvidence::Denied;
        }
        let metadata = wg_command(&["show", "interfaces"]).unwrap_or_default();
        if metadata.split_whitespace().any(|name| name == dev) {
            return if wg_peers(dev).is_ok_and(|peers| {
                peers
                    .iter()
                    .flat_map(|peer| &peer.allowed_ips)
                    .any(|net| net.contains(&ip))
            }) {
                RouteEvidence::Verified(dev.into())
            } else {
                RouteEvidence::Denied
            };
        }
        RouteEvidence::MissingMetadata
    }

    #[test]
    fn an_explicit_utun_requires_wireguard_metadata() {
        assert!(verified_names("", Some("utun4")).is_err());
        assert!(verified_names("utun5", Some("utun4")).is_err());
        assert_eq!(verified_names("utun4 utun5", Some("utun4")).unwrap(), ["utun4"]);
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::*;

    fn powershell(script: &str, interface: &str, ip: Option<IpAddr>) -> Result<String> {
        let output = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .env("CANICODE_WG_QUERY_INTERFACE", interface)
            .env(
                "CANICODE_WG_QUERY_PEER",
                ip.map_or_else(String::new, |ip| ip.to_string()),
            )
            .output()?;
        if !output.status.success() {
            bail!("WireGuard route query failed");
        }
        Ok(String::from_utf8(output.stdout)?)
    }

    fn adapters(interface: Option<&str>) -> Result<String> {
        powershell(
            "$ErrorActionPreference='Stop'; Get-NetAdapter | Where-Object { (!$env:CANICODE_WG_QUERY_INTERFACE -or $_.Name -eq $env:CANICODE_WG_QUERY_INTERFACE) -and $_.Status -eq 'Up' -and $_.InterfaceDescription -match '^WireGuard' } | Select-Object -ExpandProperty Name",
            interface.unwrap_or_default(),
            None,
        )
    }

    pub(super) fn status(interface: Option<&str>) -> Result<Vec<WireguardInterface>> {
        let names = adapters(interface)?;
        let mut result = Vec::new();
        for name in names.lines().map(str::trim).filter(|name| !name.is_empty()) {
            let output = powershell(
                "$ErrorActionPreference='Stop'; Get-NetIPAddress -InterfaceAlias $env:CANICODE_WG_QUERY_INTERFACE -AddressState Preferred | Where-Object { $_.InterfaceAlias -eq $env:CANICODE_WG_QUERY_INTERFACE } | Select-Object -ExpandProperty IPAddress",
                name,
                None,
            )?;
            let addresses: Vec<_> = output
                .lines()
                .filter_map(|line| line.trim().parse::<IpAddr>().ok())
                .filter(|ip| !matches!(ip, IpAddr::V6(a) if a.is_unicast_link_local()))
                .collect();
            if !addresses.is_empty() {
                result.push(WireguardInterface {
                    name: name.into(),
                    addresses,
                    peers: wg_peers(name).unwrap_or_default(),
                });
            }
        }
        Ok(result)
    }

    pub(super) fn addresses(interface: Option<&str>) -> Result<Vec<(IpAddr, String)>> {
        let ips = named_addresses(
            status(interface)?
                .into_iter()
                .map(|iface| (iface.name, iface.addresses)),
        );
        if ips.is_empty() {
            bail!("no active WireGuard adapter; check --wg or CANICODE_WG_INTERFACE");
        }
        Ok(ips)
    }

    pub(super) fn verified_route(ip: IpAddr, interface: Option<&str>) -> RouteEvidence {
        let name = interface.unwrap_or_default();
        let out = powershell(
            "$ErrorActionPreference='Stop'; try { Find-NetRoute -RemoteIPAddress $env:CANICODE_WG_QUERY_PEER | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_NetRoute' } | Select-Object -ExpandProperty InterfaceAlias } catch { if ($_.FullyQualifiedErrorId -notmatch '^NoMatchingMSFT_NetRoute') { throw }; Write-Output '<no-route>' }",
            name,
            Some(ip),
        );
        let Ok(dev) = out else {
            return RouteEvidence::Denied;
        };
        let dev = dev.trim();
        if dev == "<no-route>" && adapters(None).is_ok_and(|names| names.trim().is_empty()) {
            return RouteEvidence::MissingMetadata;
        }
        if !dev.is_empty()
            && interface.is_none_or(|name| name == dev)
            && status(Some(dev)).is_ok_and(|interfaces| {
                interfaces
                    .iter()
                    .flat_map(|iface| &iface.peers)
                    .flat_map(|peer| &peer.allowed_ips)
                    .any(|net| net.contains(&ip))
            })
        {
            RouteEvidence::Verified(dev.into())
        } else {
            RouteEvidence::Denied
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
mod platform {
    use super::*;
    pub(super) fn status(_: Option<&str>) -> Result<Vec<WireguardInterface>> {
        Ok(Vec::new())
    }
    pub(super) fn addresses(_: Option<&str>) -> Result<Vec<(IpAddr, String)>> {
        bail!("WireGuard interface discovery is unsupported on this platform")
    }
    pub(super) fn verified_route(_: IpAddr, _: Option<&str>) -> RouteEvidence {
        RouteEvidence::Denied
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_http_requires_every_address_to_be_trusted() {
        let opts = RouteOptions {
            interface: Some("wg0".into()),
            cidrs: vec!["10.24.0.0/16".parse().unwrap()],
        };
        for (url, expected, resolved) in [
            ("http://127.99.0.1", Transport::Loopback, Some("127.99.0.1")),
            ("http://[::1]", Transport::Loopback, Some("::1")),
            (
                "http://[::ffff:127.0.0.1]",
                Transport::Loopback,
                Some("127.0.0.1"),
            ),
            ("http://1.2.3.4", Transport::Rejected, Some("1.2.3.4")),
            (
                "http://192.168.10.1",
                Transport::Rejected,
                Some("192.168.10.1"),
            ),
            (
                "http://[::ffff:192.168.10.1]",
                Transport::Rejected,
                Some("192.168.10.1"),
            ),
            ("http://10.24.8.9", Transport::Rejected, Some("10.24.8.9")),
            (
                "http://[::ffff:10.24.8.9]",
                Transport::Rejected,
                Some("10.24.8.9"),
            ),
            ("http://10.24.8.10", Transport::Rejected, Some("10.24.8.10")),
            ("http://10.20.0.8", Transport::Rejected, Some("10.20.0.8")),
            ("https://wg.test", Transport::Https, Some("10.24.8.11")),
            ("ftp://127.0.0.1", Transport::Rejected, Some("127.0.0.1")),
            ("http://wg.test", Transport::Wireguard, Some("10.24.8.11")),
            ("http://mixed.test", Transport::Rejected, Some("10.24.8.11")),
            ("http://empty.test", Transport::Rejected, None),
        ] {
            let result = verify(
                url,
                &opts,
                |name, _| {
                    Ok(match name {
                        "wg.test" => vec!["10.24.8.11".parse()?],
                        "mixed.test" => vec!["10.24.8.11".parse()?, "::ffff:1.2.3.4".parse()?],
                        _ => vec![],
                    })
                },
                |ip, iface| match ip.to_string().as_str() {
                    "10.24.8.9" => RouteEvidence::MissingMetadata,
                    "10.24.8.11" | "10.20.0.8" if iface == Some("wg0") => {
                        RouteEvidence::Verified("wg0".into())
                    }
                    _ => RouteEvidence::Denied,
                },
            );
            assert_eq!(result.transport, expected, "{url}: {}", result.diagnostic);
            assert_eq!(result.allowed, expected != Transport::Rejected);
            assert_eq!(
                result.resolved_ip.map(|ip| ip.to_string()).as_deref(),
                resolved
            );
        }
    }
}
