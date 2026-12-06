use anyhow::{Result, bail};
use canicode_native::{
    ipc,
    pairing::PairingRequest,
    process_monitor, tls,
    wg_edge::{self, EdgeOptions, WgEdgeActor},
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
    Ipc {
        #[arg(long)]
        socket: Option<PathBuf>,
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
        #[arg(long)]
        wg: bool,
        #[arg(long, requires = "wg")]
        iface: Option<String>,
        #[arg(long, default_value = ".")]
        out_dir: PathBuf,
        #[arg(long, value_name = "HOST_OR_IP")]
        san: Vec<String>,
    },
}

async fn run(command: Command) -> Result<ExitCode> {
    match command {
        Command::Ipc { socket } => ipc::run(socket).await?,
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
                    san,
                },
        } => {
            if !wg {
                bail!("specify --wg to generate credentials for an active WireGuard interface");
            }
            let iface = iface.or_else(|| std::env::var("CANICODE_WG_INTERFACE").ok());
            let ips = wg_route::wireguard_addresses(iface.as_deref())?;
            println!(
                "{}",
                serde_json::to_string(&tls::generate(&out_dir, &ips, &san)?)?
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
            tls_cert,
            tls_key,
        } => {
            let actor = WgEdgeActor::start();
            let mut edge = EdgeOptions {
                upstream,
                interface: wg.interface(),
                port,
                lan,
                tls_cert,
                tls_key,
            }
            .start(&actor)
            .await?;
            for addr in &edge.addresses {
                eprintln!("edge listening on {addr}");
            }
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
    let runtime = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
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
