//! P4A server CLI runner (`serve` and `audit-db`) used by the Wave 3 Differential Parity
//! Checkpoint (`differential_parity --suite p4a`) and downstream `main.rs` wiring (SI 3).

use std::collections::BTreeMap;
use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use tokio::net::TcpListener;
use uuid::Uuid;

use crate::audit::run_audit_db_cli;
use crate::auth::{AuthService, AuthServiceConfig, ServerMode, ServerSecretStore};
use crate::http::assets::AssetService;
use crate::http::router::{
    P4aHttpState, P4aServeConfig, build_environment_descriptor, build_p4a_router,
    load_or_create_environment_id,
};
use crate::storage::{Storage, StorageConfig};
use crate::systemd::{
    IdleController, PersistedServerRuntimeState, adopt_systemd_tcp_listener,
    default_managed_policy_path, load_persisted_managed_policy, take_systemd_socket,
};

/// Dispatches P4A CLI subcommands (`serve`, `audit-db`) and returns the process exit code.
pub async fn run_p4a_cli(args: &[String]) -> i32 {
    match args.first().map(String::as_str) {
        Some("audit-db") => run_audit_db_cli(&args[1..]),
        Some("serve") => run_serve(&args[1..]).await,
        _ => {
            eprintln!("usage: canicode <serve|audit-db> [options]");
            2
        }
    }
}

/// Synchronous entrypoint creating a Tokio runtime and running [`run_p4a_cli`].
pub fn run_p4a_cli_main(args: &[String]) -> i32 {
    if args.first().map(String::as_str) == Some("audit-db") {
        return run_audit_db_cli(&args[1..]);
    }
    match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt.block_on(run_p4a_cli(args)),
        Err(err) => {
            eprintln!("failed to build tokio runtime: {err}");
            1
        }
    }
}

async fn run_serve(args: &[String]) -> i32 {
    let cfg = match parse_serve_args(args) {
        Ok(c) => c,
        Err(msg) => {
            eprintln!("serve: {msg}");
            return 2;
        }
    };

    // Check systemd socket activation env and strip activation variables from process env.
    let mut env_map: BTreeMap<String, String> = std::env::vars().collect();
    let systemd_fd = match take_systemd_socket(
        &mut env_map,
        std::process::id(),
        std::env::consts::OS,
        Some("serve"),
    ) {
        Ok(fd) => fd,
        Err(err) => {
            eprintln!("{err}");
            return err.exit_code().unwrap_or(78);
        }
    };

    let base_dir = cfg.base_dir;
    let state_dir = base_dir.join("userdata");
    if let Err(err) = ensure_private_dir(&base_dir).and_then(|_| ensure_private_dir(&state_dir)) {
        eprintln!("failed to prepare base dir: {err}");
        return 1;
    }

    let db_path = state_dir.join("statev2.sqlite");
    let storage = match Storage::open(StorageConfig::file(&db_path)) {
        Ok(s) => s,
        Err(err) => {
            eprintln!("storage startup failed: {err}");
            return err.exit_code().unwrap_or(1);
        }
    };

    let environment_id = match load_or_create_environment_id(&state_dir) {
        Ok(id) => id,
        Err(err) => {
            eprintln!("environment-id failed: {err}");
            return 1;
        }
    };

    let secrets = match ServerSecretStore::new(state_dir.join("secrets")) {
        Ok(s) => Arc::new(s),
        Err(err) => {
            eprintln!("secret store failed: {err}");
            return 1;
        }
    };

    let auth = match AuthService::new(
        storage.clone(),
        Arc::clone(&secrets),
        AuthServiceConfig {
            mode: ServerMode::Web,
            host: Some(cfg.host.clone()),
            port: cfg.port,
            state_dir: state_dir.clone(),
            environment_id: environment_id.clone(),
            development: false,
            extra_trusted_origins: vec![],
        },
    ) {
        Ok(a) => Arc::new(a),
        Err(err) => {
            eprintln!("auth init failed: {err}");
            return 1;
        }
    };

    let assets = match AssetService::new(
        Arc::clone(&secrets),
        state_dir.join("attachments"),
        cfg.static_dir.clone(),
    ) {
        Ok(a) => Arc::new(a),
        Err(err) => {
            eprintln!("asset service init failed: {err}");
            return 1;
        }
    };

    let label = hostname_label();
    let descriptor = Arc::new(build_environment_descriptor(
        environment_id,
        label,
        cfg.server_version.clone(),
    ));

    let listener = if let Some(fd) = systemd_fd {
        let idle = IdleController::new();
        let _probe = idle.register_durable_sqlite_probe(storage.clone());
        match adopt_systemd_tcp_listener(
            fd,
            cfg.port,
            &cfg.host,
            cfg.private_network_only,
            true,
        ) {
            Ok(l) => l,
            Err(err) => {
                eprintln!("{err}");
                return err.exit_code().unwrap_or(78);
            }
        }
    } else {
        let bind_addr = format!("{}:{}", cfg.host, cfg.port);
        match TcpListener::bind(&bind_addr).await {
            Ok(l) => l,
            Err(err) => {
                eprintln!("failed to bind {bind_addr}: {err}");
                return 1;
            }
        }
    };

    let managed_policy = match load_persisted_managed_policy(default_managed_policy_path()) {
        Ok(policy) => Some(policy),
        Err(err) => {
            eprintln!("{err}");
            return err.exit_code().unwrap_or(77);
        }
    };
    let actual_port = listener.local_addr().map_or(cfg.port, |a| a.port());
    let owner_id = Uuid::new_v4().to_string();
    let server_json_path = state_dir.join("server.json");
    let runtime_state = PersistedServerRuntimeState::new(
        Some(cfg.host.clone()),
        actual_port,
        cfg.private_network_only,
        cfg.server_version.clone(),
        owner_id,
        managed_policy,
    );
    if let Err(err) = runtime_state.persist(&server_json_path) {
        eprintln!("failed to write server.json: {err}");
        return 1;
    }

    let startup_pair = match auth.issue_startup_pairing_credential().await {
        Ok(p) => p,
        Err(err) => {
            eprintln!("failed to issue startup pairing credential: {err}");
            let _ = PersistedServerRuntimeState::clear(&server_json_path);
            return 1;
        }
    };

    let router = build_p4a_router(P4aHttpState {
        auth,
        assets,
        descriptor,
    });

    // Print the pairing URL once listener and state are ready.
    println!(
        "Pairing URL: {}/pair#token={}",
        runtime_state.origin, startup_pair.credential
    );

    let shutdown_signal = wait_for_shutdown_signal();
    let serve_result = axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal)
    .await;

    let _ = PersistedServerRuntimeState::clear(&server_json_path);
    // Checkpoint WAL cleanly on exit and drop Storage so readers close before writer (unlinking -wal/-shm).
    let _ = storage
        .write(|conn| {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
            Ok::<_, crate::storage::StorageError>(())
        })
        .await;
    drop(storage);

    match serve_result {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("server exited with error: {err}");
            1
        }
    }
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
        let mut int = signal(SignalKind::interrupt()).expect("SIGINT handler");
        tokio::select! {
            _ = term.recv() => {}
            _ = int.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

fn ensure_private_dir(path: &std::path::Path) -> std::io::Result<()> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn hostname_label() -> String {
    if let Ok(raw) = fs::read_to_string("/etc/hostname") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    "canicode".to_string()
}

fn parse_serve_args(args: &[String]) -> Result<P4aServeConfig, String> {
    let mut host = "127.0.0.1".to_string();
    let mut port: u16 = 3773;
    let mut base_dir = std::env::var_os("CANICODE_HOME")
        .or_else(|| std::env::var_os("T3CODE_HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            dirs::home_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join(".canicode")
        });
    let mut private_network_only = false;
    let mut static_dir = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--host" => {
                host = args
                    .get(i + 1)
                    .ok_or("missing value for --host")?
                    .clone();
                i += 2;
            }
            "--port" => {
                let raw = args.get(i + 1).ok_or("missing value for --port")?;
                port = raw.parse::<u16>().map_err(|_| format!("invalid port `{raw}`"))?;
                i += 2;
            }
            "--base-dir" => {
                base_dir = PathBuf::from(args.get(i + 1).ok_or("missing value for --base-dir")?);
                i += 2;
            }
            "--static-dir" => {
                static_dir = Some(PathBuf::from(
                    args.get(i + 1).ok_or("missing value for --static-dir")?,
                ));
                i += 2;
            }
            "--private-network-only" | "--lan" => {
                private_network_only = true;
                i += 1;
            }
            "--log-level" => {
                i += 2; // accepted for CLI compatibility
            }
            "--no-browser" => {
                i += 1;
            }
            other => {
                return Err(format!("unknown argument `{other}`"));
            }
        }
    }

    Ok(P4aServeConfig {
        host,
        port,
        base_dir,
        server_version: "0.1.13".to_string(),
        private_network_only,
        static_dir,
    })
}
