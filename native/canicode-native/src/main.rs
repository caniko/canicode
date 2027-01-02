use anyhow::{Result, bail};
use canicode_native::{
    ipc,
    pairing::PairingRequest,
    paperclip_lib,
    process_monitor, tls,
    wg_edge::{self, EdgeLaunchOptions, EdgeOptions, WgEdgeActor},
    wg_route::{self, RouteOptions},
};
use clap::{Args, Parser, Subcommand};
use std::{net::SocketAddr, path::PathBuf, process::ExitCode};

#[derive(Parser)]
#[command(version)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Args)]
struct WireguardFlag {
    #[arg(long, value_name = "IFACE", num_args = 0..=1)]
    wg: Option<Option<String>>,
}

impl WireguardFlag {
    fn interface(&self) -> Option<String> {
        self.wg
            .clone()
            .flatten()
            .or_else(|| std::env::var("CANICODE_WG_INTERFACE").ok())
    }
}

#[derive(Subcommand)]
enum Command {
    /// Evaluate a controller snapshot without starting a session.
    PaperclipPolicy {
        #[arg(long)]
        policy: PathBuf,
    },
    Ipc {
        #[arg(long)]
        socket: Option<PathBuf>,
    },
    WgAddress {
        #[command(flatten)]
        wg: WireguardFlag,
    },
    WgVerifyUrl {
        #[arg(long)]
        url: String,
        #[command(flatten)]
        wg: WireguardFlag,
        #[arg(long, value_name = "CIDR")]
        wg_cidr: Vec<ipnet::IpNet>,
    },
    Tls {
        #[command(subcommand)]
        command: TlsCommand,
    },
    Pair {
        #[arg(long)]
        token: String,
        #[arg(long, default_value_t = 3773)]
        port: u16,
        #[command(flatten)]
        wg: WireguardFlag,
        #[arg(long)]
        tls: bool,
        #[arg(long)]
        host: Option<String>,
    },
    Edge {
        #[arg(long)]
        upstream: SocketAddr,
        #[command(flatten)]
        wg: WireguardFlag,
        #[arg(long, default_value_t = 3773)]
        port: u16,
        #[arg(long)]
        lan: bool,
        #[arg(long, conflicts_with_all = ["wg", "lan"])]
        loopback: bool,
        #[arg(long = "wg-cidr", value_name = "CIDR")]
        wg_cidrs: Vec<ipnet::IpNet>,
        #[arg(long, env = "CANICODE_TLS_CERT", requires = "tls_key")]
        tls_cert: Option<PathBuf>,
        #[arg(long, env = "CANICODE_TLS_KEY", requires = "tls_cert")]
        tls_key: Option<PathBuf>,
    },
    ResourceMonitor,
}

#[derive(Subcommand)]
enum TlsCommand {
    Init {
        #[command(flatten)]
        wg: WireguardFlag,
        #[arg(long, requires = "wg")]
        iface: Option<String>,
        #[arg(long = "out", visible_alias = "out-dir", default_value = ".")]
        out_dir: PathBuf,
        #[arg(long, default_value_t = 365, value_parser = clap::value_parser!(u32).range(1..))]
        days: u32,
        #[arg(long)]
        force: bool,
        #[arg(long, value_name = "HOST_OR_IP")]
        san: Vec<String>,
    },
}

async fn run(command: Command) -> Result<ExitCode> {
    match command {
        Command::PaperclipPolicy { policy } => paperclip_lib::evaluate(&policy)?,
        Command::Ipc { socket } => ipc::run(socket).await?,
        Command::WgAddress { wg } => {
            let (interface, addresses) = wg_edge::discover_wireguard(wg.interface().as_deref())?;
            println!(
                "{}",
                serde_json::json!({ "interface": interface, "addresses": addresses })
            );
        }
        Command::WgVerifyUrl { url, wg, wg_cidr } => {
            let mut opts = RouteOptions::from_env()?;
            if let Some(iface) = wg.interface() {
                opts.interface = Some(iface);
            }
            if !wg_cidr.is_empty() {
                opts.cidrs = wg_cidr;
            }
            let result =
                tokio::task::spawn_blocking(move || wg_route::verify_peer_url(&url, &opts)).await?;
            println!("{}", serde_json::to_string(&result)?);
            if !result.allowed {
                return Ok(ExitCode::from(2));
            }
        }
        Command::Tls {
            command:
                TlsCommand::Init {
                    wg,
                    iface,
                    out_dir,
                    days,
                    force,
                    san,
                },
        } => {
            let wg = if wg.wg.is_some() {
                if wg.wg.as_ref().is_some_and(Option::is_some) && iface.is_some() {
                    bail!(
                        "specify the WireGuard interface with either --wg IFACE or --iface IFACE"
                    );
                }
                Some(wg_edge::discover_wireguard(
                    iface.or_else(|| wg.interface()).as_deref(),
                )?)
            } else {
                None
            };
            println!(
                "{}",
                serde_json::to_string(&tls::generate(&out_dir, wg, &san, days, force)?)?
            );
        }
        Command::Pair {
            token,
            port,
            wg,
            tls,
            host,
        } => {
            let info = wg_edge::pairing_info(PairingRequest {
                token,
                port,
                tls,
                wg_interface: wg.interface(),
                host_override: host,
            })?;
            println!("{}\n{}\n{}", info.url, info.deep_link, info.qr_ascii);
        }
        Command::Edge {
            upstream,
            wg,
            port,
            lan,
            loopback,
            wg_cidrs,
            tls_cert,
            tls_key,
        } => {
            let actor = WgEdgeActor::start();
            let mut edge = EdgeLaunchOptions {
                options: EdgeOptions {
                    upstream,
                    interface: wg.interface(),
                    port,
                    lan,
                    tls_cert,
                    tls_key,
                },
                require_wireguard: wg.wg.is_some(),
                wg_cidrs,
                loopback_only: loopback,
            }
            .start(&actor)
            .await?;
            println!(
                "{}",
                serde_json::json!({
                    "event": "listening",
                    "addresses": edge.addresses,
                    "wgAddresses": edge.wg_addresses,
                    "wgInterface": edge.wg_interface,
                    "tls": edge.tls,
                })
            );
            tokio::select! {
                result = edge.wait() => result?,
                signal = ipc::shutdown_signal() => { signal?; edge.stop(); edge.wait().await?; },
            }
            actor.stop_gracefully().await?;
            actor.wait_for_shutdown().await;
        }
        Command::ResourceMonitor => process_monitor::resource_monitor().await?,
    }
    Ok(ExitCode::SUCCESS)
}

fn main() -> ExitCode {
    let command = Cli::parse().command;
    let ipc = matches!(command, Command::Ipc { .. });
    let mut builder = if matches!(command, Command::PaperclipPolicy { .. }) {
        tokio::runtime::Builder::new_current_thread()
    } else {
        tokio::runtime::Builder::new_multi_thread()
    };
    let runtime = match builder
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(err) => {
            eprintln!("canicode-native: {err:#}");
            return ExitCode::FAILURE;
        }
    };
    let result = runtime.block_on(run(command));
    if ipc {
        // IPC has already drained its PTYs; Tokio cannot cancel a blocking stdin read.
        runtime.shutdown_background();
    }
    match result {
        Ok(code) => code,
        Err(err) => {
            eprintln!("canicode-native: {err:#}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tls_accepts_bare_named_and_legacy_interface_options() {
        for (args, interface) in [
            (vec!["--wg"], None),
            (vec!["--wg", "wg7"], Some("wg7")),
            (vec!["--wg", "--iface", "wg7"], Some("wg7")),
        ] {
            let app = Cli::try_parse_from(
                [
                    "canicode-native",
                    "tls",
                    "init",
                    "--out-dir",
                    "tls",
                    "--days",
                    "7",
                    "--force",
                ]
                .into_iter()
                .chain(args),
            )
            .unwrap();
            let Command::Tls {
                command:
                    TlsCommand::Init {
                        wg,
                        iface,
                        out_dir,
                        days,
                        force,
                        ..
                    },
            } = app.command
            else {
                panic!("expected TLS init");
            };
            assert!(wg.wg.is_some());
            assert_eq!(iface.or_else(|| wg.wg.flatten()).as_deref(), interface);
            assert_eq!(out_dir, PathBuf::from("tls"));
            assert_eq!(days, 7);
            assert!(force);
        }
        assert!(Cli::try_parse_from(["canicode-native", "tls", "init", "--days", "0"]).is_err());
    }
}
