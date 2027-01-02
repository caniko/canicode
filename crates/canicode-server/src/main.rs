//! Unified `canicode` Rust server and CLI binary entrypoint (Subsystem Integration 3).
//!
//! Dispatches hidden fast paths (`__preview-supervisor`) before Tokio runtime startup,
//! synchronous read-only database commands (`audit-db`, `__service-preflight`) without
//! creating SQLite sidecars, the full unified HTTP/WS/MCP/Android-share/P5 server
//! (`serve` / `start`), ACP MCP helpers (`acp-mcp-bridge` / `acp-mcp-call`), and the
//! complete `clap` CLI command tree (`fleetix via`, `run watch` OSC 7501, etc.).

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::io::{IsTerminal, Write};
use std::path::PathBuf;
use std::sync::Arc;

use tokio::io::AsyncReadExt;
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;
use uuid::Uuid;

use canicode_server::audit::audit_database;
use canicode_server::auth::{
    AuthService, AuthServiceConfig, SECRET_REQUEST_SALT_NAME, ServerMode, ServerSecretStore,
};
use canicode_server::cli::{
    CliExecContext, EXIT_CODE_FATAL_CONFIG, execute_cli, reject_symlink, try_dispatch_fast_path,
};
use canicode_server::http::assets::AssetService;
use canicode_server::http::router::{build_environment_descriptor, load_or_create_environment_id};
use canicode_server::mcp::access::McpToolExposureMode;
use canicode_server::mcp::bridge::{
    AcpMcpCallOptions, AcpMcpStdioBridgeOptions, acp_mcp_call, run_acp_mcp_stdio_bridge,
};
use canicode_server::storage::{
    BRIDGE_SERVER_VERSION, Storage, StorageConfig, ensure_private_dir, initialize_server_filesystem,
};
use canicode_server::systemd::{
    IdleController, PersistedServerRuntimeState, ProviderProcessOwnerGuard,
    adopt_systemd_tcp_listener, default_managed_policy_path, ensure_usage_host_id,
    load_managed_policy_bundle, summarize_managed_policy, system_hostname, take_systemd_socket,
};
use canicode_server::ws::{
    UnifiedServerInit, UnifiedServerState, build_unified_router, spawn_orchestration_worker,
};

/// Orderly signal-interrupt exit code matching the Effect CLI bridge (`130`).
const EXIT_CODE_SIGNAL_INTERRUPT: i32 = 130;

fn main() {
    let argv: Vec<String> = std::env::args().collect();

    // Fast path BEFORE runtime init (e.g. `__preview-supervisor`).
    if let Some(code) = try_dispatch_fast_path(&argv) {
        std::process::exit(code);
    }

    let first = argv.get(1).map(String::as_str);

    // Zero-sidecar synchronous paths.
    if first == Some("audit-db") {
        std::process::exit(run_audit_db_command(&argv[2..]));
    }
    if first == Some("__service-preflight") {
        let outcome = execute_cli(&argv, &CliExecContext::default());
        write_cli_outcome(&outcome);
        std::process::exit(outcome.exit_code);
    }

    // Serve/start (or default no-arg invocation) and async MCP bridge helpers.
    let code = match first {
        None => run_in_runtime(run_serve(&[])),
        Some("serve") | Some("start") => {
            if argv.iter().skip(2).any(|a| a == "--help" || a == "-h") {
                let outcome = execute_cli(&argv, &CliExecContext::default());
                write_cli_outcome(&outcome);
                outcome.exit_code
            } else {
                run_in_runtime(run_serve(&argv[2..]))
            }
        }
        Some("acp-mcp-bridge") => run_in_runtime(run_acp_bridge_command(&argv[2..])),
        Some("acp-mcp-call") => run_in_runtime(run_acp_call_command(&argv[2..])),
        _ => {
            let outcome = execute_cli(&argv, &CliExecContext::default());
            write_cli_outcome(&outcome);
            outcome.exit_code
        }
    };

    std::process::exit(code);
}

fn write_cli_outcome(outcome: &canicode_server::cli::CliOutcome) {
    if !outcome.stdout.is_empty() {
        let mut out = std::io::stdout().lock();
        let _ = out.write_all(outcome.stdout.as_bytes());
        let _ = out.flush();
    }
    if !outcome.stderr.is_empty() {
        let mut err = std::io::stderr().lock();
        let _ = err.write_all(outcome.stderr.as_bytes());
        let _ = err.flush();
    }
}

fn run_in_runtime<F: std::future::Future<Output = i32>>(fut: F) -> i32 {
    match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt.block_on(fut),
        Err(err) => {
            eprintln!("failed to initialize async runtime: {err}");
            1
        }
    }
}

fn run_audit_db_command(args: &[String]) -> i32 {
    let mut db_path: Option<PathBuf> = None;
    let mut base_dir: Option<PathBuf> = None;
    let mut idx = 0;

    while idx < args.len() {
        match args[idx].as_str() {
            "--db" => {
                let Some(val) = args.get(idx + 1) else {
                    eprintln!("audit-db: missing value for --db");
                    return 2;
                };
                db_path = Some(PathBuf::from(val));
                idx += 2;
            }
            other if other.starts_with("--db=") => {
                db_path = Some(PathBuf::from(&other["--db=".len()..]));
                idx += 1;
            }
            "--base-dir" | "--home" => {
                let Some(val) = args.get(idx + 1) else {
                    eprintln!("audit-db: missing value for --base-dir");
                    return 2;
                };
                base_dir = Some(PathBuf::from(val));
                idx += 2;
            }
            "--json" => {
                idx += 1;
            }
            "--help" | "-h" => {
                println!("Usage: canicode audit-db --db <PATH> [--json]");
                return 0;
            }
            other if other.starts_with('-') => {
                eprintln!("audit-db: unknown argument `{other}`");
                return 2;
            }
            positional => {
                if db_path.is_some() {
                    eprintln!("audit-db: unexpected extra argument `{positional}`");
                    return 2;
                }
                db_path = Some(PathBuf::from(positional));
                idx += 1;
            }
        }
    }

    let path = match db_path {
        Some(p) => p,
        None => match base_dir.or_else(|| std::env::var_os("CANICODE_HOME").map(PathBuf::from)) {
            Some(base) => base.join("userdata").join("statev2.sqlite"),
            None => {
                eprintln!("usage: canicode audit-db --db <path> [--json]");
                return 2;
            }
        },
    };

    if let Err(msg) = reject_symlink(&path) {
        eprintln!("{msg}");
        return EXIT_CODE_FATAL_CONFIG;
    }

    match audit_database(&path) {
        Ok(report) => {
            if let Ok(serialized) = serde_json::to_string_pretty(&report) {
                println!("{serialized}");
            }
            0
        }
        Err(err) => {
            eprintln!("audit-db failed: {err}");
            err.exit_code()
        }
    }
}

struct ServeArgsParsed {
    host: String,
    port: u16,
    base_dir: PathBuf,
    mode: ServerMode,
    server_version: String,
    private_network_only: bool,
    no_startup_pairing: bool,
    static_dir: Option<PathBuf>,
    log_level: String,
    json_mode: bool,
}

fn parse_serve_args(args: &[String]) -> Result<ServeArgsParsed, String> {
    let mut host = std::env::var("T3CODE_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
    let mut port: u16 = std::env::var("T3CODE_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(3773);
    let mut base_dir = std::env::var_os("CANICODE_HOME")
        .or_else(|| std::env::var_os("T3CODE_HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            dirs::home_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join(".canicode")
        });
    let mut mode = match std::env::var("T3CODE_MODE").as_deref() {
        Ok("desktop") => ServerMode::Desktop,
        _ => ServerMode::Web,
    };
    let mut private_network_only = false;
    let mut no_startup_pairing = false;
    let mut static_dir = std::env::var_os("CANICODE_STATIC_DIR").map(PathBuf::from);
    let mut log_level = "warn".to_owned();
    let mut json_mode = false;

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
                port = raw
                    .parse::<u16>()
                    .map_err(|_| format!("invalid port `{raw}`"))?;
                i += 2;
            }
            "--base-dir" | "--home" => {
                base_dir = PathBuf::from(args.get(i + 1).ok_or("missing value for --base-dir")?);
                i += 2;
            }
            "--mode" => {
                let raw = args.get(i + 1).ok_or("missing value for --mode")?;
                mode = match raw.as_str() {
                    "desktop" => ServerMode::Desktop,
                    "web" => ServerMode::Web,
                    other => return Err(format!("invalid mode `{other}`")),
                };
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
            "--no-startup-pairing" => {
                no_startup_pairing = true;
                i += 1;
            }
            "--log-level" => {
                log_level = args
                    .get(i + 1)
                    .ok_or("missing value for --log-level")?
                    .clone();
                i += 2;
            }
            "--dev-url" | "--wg" => {
                let _ = args.get(i + 1).ok_or("missing value for flag")?;
                i += 2;
            }
            "--no-browser" => {
                i += 1;
            }
            "--json" => {
                json_mode = true;
                i += 1;
            }
            other => {
                return Err(format!("unknown argument `{other}`"));
            }
        }
    }

    Ok(ServeArgsParsed {
        host,
        port,
        base_dir,
        mode,
        server_version: BRIDGE_SERVER_VERSION.to_owned(),
        private_network_only,
        no_startup_pairing,
        static_dir,
        log_level,
        json_mode,
    })
}

fn init_tracing(level: &str) {
    let filter = EnvFilter::try_new(level).unwrap_or_else(|_| EnvFilter::new("warn"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .with_target(false)
        .try_init();
}

async fn run_serve(args: &[String]) -> i32 {
    let cfg = match parse_serve_args(args) {
        Ok(c) => c,
        Err(msg) => {
            eprintln!("serve: {msg}");
            return 2;
        }
    };

    init_tracing(&cfg.log_level);
    let mut shutdown_signal = ShutdownSignal::register();

    if let Err(msg) = reject_symlink(&cfg.base_dir) {
        eprintln!("{msg}");
        return EXIT_CODE_FATAL_CONFIG;
    }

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
            return err.exit_code().unwrap_or(EXIT_CODE_FATAL_CONFIG);
        }
    };

    let Some(user_home) = dirs::home_dir() else {
        eprintln!("No user home directory");
        return EXIT_CODE_FATAL_CONFIG;
    };
    let base_dir = match canicode_native::product_home::claim_home(&cfg.base_dir, &user_home) {
        Ok(path) => path,
        Err(err) => {
            eprintln!("failed to prepare base dir: {err}");
            return EXIT_CODE_FATAL_CONFIG;
        }
    };
    let state_dir = base_dir.join("userdata");
    if let Err(msg) = reject_symlink(&state_dir) {
        eprintln!("{msg}");
        return EXIT_CODE_FATAL_CONFIG;
    }
    if let Err(err) = ensure_private_dir(&state_dir) {
        eprintln!("failed to prepare state dir: {err}");
        return 1;
    }

    let db_path = state_dir.join("statev2.sqlite");
    if let Err(msg) = reject_symlink(&db_path) {
        eprintln!("{msg}");
        return EXIT_CODE_FATAL_CONFIG;
    }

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
    if let Err(err) = secrets.get_or_create_random(SECRET_REQUEST_SALT_NAME, 32) {
        eprintln!("secret request salt init failed: {err}");
        return 1;
    }

    let auth = match AuthService::new(
        storage.clone(),
        Arc::clone(&secrets),
        AuthServiceConfig {
            mode: cfg.mode,
            host: Some(cfg.host.clone()),
            port: cfg.port,
            state_dir: state_dir.clone(),
            environment_id: environment_id.clone(),
            development: false,
            extra_trusted_origins: Vec::new(),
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

    let (managed_policy, managed_policy_document) =
        match load_managed_policy_bundle(default_managed_policy_path()) {
            Ok(Some((persisted, doc))) => (Some(Some(persisted)), Some(Arc::new(doc))),
            Ok(None) => (Some(None), None),
            Err(err) => {
                eprintln!("{err}");
                return err.exit_code().unwrap_or(77);
            }
        };

    let label = hostname_label();
    if let Err(err) = ensure_usage_host_id(&base_dir, &label) {
        eprintln!("usage-host-id init failed: {err}");
        return 1;
    }
    let bootstrap = match initialize_server_filesystem(&base_dir, &state_dir, &storage, &env_map).await {
        Ok(b) => b,
        Err(err) => {
            eprintln!("server filesystem bootstrap failed: {err}");
            return 1;
        }
    };
    let mut provider_processes = match ProviderProcessOwnerGuard::acquire(&state_dir, &label) {
        Ok(g) => g,
        Err(err) => {
            eprintln!("provider process ownership init failed: {err}");
            return 1;
        }
    };

    let descriptor = Arc::new(build_environment_descriptor(
        environment_id.clone(),
        label.clone(),
        cfg.server_version.clone(),
    ));

    let is_tty = std::io::stdout().is_terminal() && std::io::stderr().is_terminal();
    let state = match UnifiedServerState::build(UnifiedServerInit {
        storage: storage.clone(),
        auth: Arc::clone(&auth),
        assets,
        descriptor,
        environment_id,
        base_dir: base_dir.clone(),
        state_dir: state_dir.clone(),
        server_version: cfg.server_version.clone(),
        managed_policy_summary: managed_policy_document.as_deref().map(summarize_managed_policy),
        managed_policy: managed_policy_document,
        bootstrap: Some(bootstrap),
        hostname: Some(label),
        cwd: std::env::current_dir().ok(),
        env: env_map,
        is_tty,
        json_mode: cfg.json_mode,
    }) {
        Ok(s) => s,
        Err(err) => {
            eprintln!("server state init failed: {err}");
            return 1;
        }
    };
    // Crash recovery for orchestration outbox and (when enabled) P5 execution runs.
    if let Err(err) = state.orchestration.startup_reconcile().await {
        eprintln!("orchestration startup reconciliation failed: {err}");
        return 1;
    }
    if state.is_execution_runs_v1_enabled() {
        if let Err(err) = state.execution_runs.recover_active_runs_on_startup().await {
            eprintln!("execution runs startup recovery failed: {err}");
            return 1;
        }
    } else if let Ok(now) = canicode_protocol::primitives::IsoDateTime::new(
        chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    ) && let Err(err) = state
        .invocations
        .reconcile_uncertain_dispatches_on_reboot(now)
        .await
    {
        eprintln!("invocation evidence startup reconciliation failed: {err}");
        return 1;
    }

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
                return err.exit_code().unwrap_or(EXIT_CODE_FATAL_CONFIG);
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
    let mut interrupted_during_startup = shutdown_signal.try_triggered();
    if !interrupted_during_startup {
        if let Err(err) = runtime_state.persist(&server_json_path) {
            eprintln!("failed to write server.json: {err}");
            provider_processes.clear();
            return 1;
        }
        if !cfg.no_startup_pairing {
            tokio::select! {
                biased;
                _ = shutdown_signal.wait() => {
                    interrupted_during_startup = true;
                }
                pair_res = auth.issue_startup_pairing_credential() => {
                    match pair_res {
                        Ok(startup_pair) => {
                            println!(
                                "Pairing URL: {}/pair#token={}",
                                runtime_state.origin, startup_pair.credential
                            );
                            let _ = std::io::stdout().flush();
                        }
                        Err(err) => {
                            eprintln!("failed to issue startup pairing credential: {err}");
                            provider_processes.clear();
                            let _ = PersistedServerRuntimeState::clear(&server_json_path);
                            return 1;
                        }
                    }
                }
            }
        }
    }

    let state_for_shutdown = state.clone();
    let ws_shutdown_trigger = state.ws_shutdown.clone();
    let serve_result = if interrupted_during_startup {
        drop(listener);
        ws_shutdown_trigger.cancel();
        Ok(())
    } else {
        let worker_handle = spawn_orchestration_worker(state.clone(), runtime_state.origin.clone());
        let router = build_unified_router(state);
        let res = serve_http1_with_graceful_shutdown(listener, router, async move {
            shutdown_signal.wait().await;
            ws_shutdown_trigger.cancel();
        })
        .await;
        state_for_shutdown
            .shutdown_websockets(std::time::Duration::from_secs(2))
            .await;
        worker_handle.abort();
        let _ = worker_handle.await;
        res
    };

    state_for_shutdown.terminal.shutdown().await;
    drop(state_for_shutdown);
    provider_processes.clear();
    if let Err(err) = PersistedServerRuntimeState::clear(&server_json_path) {
        eprintln!("failed to clear runtime state: {err}");
    }

    if let Err(err) = checkpoint_on_shutdown(&storage).await {
        eprintln!("failed to checkpoint server database: {err}");
    }
    drop(auth);
    drop(storage);

    match serve_result {
        Ok(()) => EXIT_CODE_SIGNAL_INTERRUPT,
        Err(err) => {
            eprintln!("server exited with error: {err}");
            1
        }
    }
}

async fn checkpoint_on_shutdown(
    storage: &Storage,
) -> Result<(), canicode_server::storage::StorageError> {
    storage
        .write(|conn| {
            // Serialize behind writes admitted before cancellation. A busy checkpoint
            // returns a row, not a SQLite error; don't silently report it as truncated.
            let busy: bool = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))?;
            if busy {
                return Err(
                    std::io::Error::other("WAL checkpoint blocked by another reader").into(),
                );
            }
            Ok(())
        })
        .await
}

fn resolve_acp_mcp_endpoint(arg_fallback: Option<&String>) -> Result<String, String> {
    std::env::var("T3_ACP_MCP_ENDPOINT")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::env::var("T3_MCP_ENDPOINT")
                .ok()
                .filter(|s| !s.trim().is_empty())
        })
        .or_else(|| arg_fallback.cloned().filter(|s| !s.trim().is_empty()))
        .ok_or_else(|| "requires T3_ACP_MCP_ENDPOINT and T3_ACP_MCP_AUTHORIZATION.".to_owned())
}

fn resolve_acp_mcp_authorization() -> Result<String, String> {
    if let Ok(auth) = std::env::var("T3_ACP_MCP_AUTHORIZATION")
        && !auth.trim().is_empty()
    {
        return Ok(auth);
    }
    if let Ok(tok) = std::env::var("T3_MCP_TOKEN")
        && !tok.trim().is_empty()
    {
        return Ok(format!("Bearer {tok}"));
    }
    Err("requires T3_ACP_MCP_ENDPOINT and T3_ACP_MCP_AUTHORIZATION.".to_owned())
}

async fn run_acp_bridge_command(args: &[String]) -> i32 {
    let endpoint = match resolve_acp_mcp_endpoint(args.first()) {
        Ok(e) => e,
        Err(msg) => {
            eprintln!("acp-mcp-bridge {msg}");
            return 2;
        }
    };
    let authorization = match resolve_acp_mcp_authorization() {
        Ok(a) => a,
        Err(msg) => {
            eprintln!("acp-mcp-bridge {msg}");
            return 2;
        }
    };
    let tool_exposure = std::env::var("T3_ACP_MCP_TOOL_EXPOSURE")
        .ok()
        .and_then(|raw| McpToolExposureMode::parse(&raw));
    let opts = AcpMcpStdioBridgeOptions {
        endpoint,
        authorization,
        tool_exposure,
    };
    let stdin = tokio::io::BufReader::new(tokio::io::stdin());
    let stdout = tokio::io::stdout();
    match run_acp_mcp_stdio_bridge(opts, stdin, stdout).await {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("acp-mcp-bridge failed: {err}");
            1
        }
    }
}

async fn run_acp_call_command(args: &[String]) -> i32 {
    let endpoint = match resolve_acp_mcp_endpoint(None) {
        Ok(e) => e,
        Err(msg) => {
            eprintln!("acp-mcp-call {msg}");
            return 2;
        }
    };
    let authorization = match resolve_acp_mcp_authorization() {
        Ok(a) => a,
        Err(msg) => {
            eprintln!("acp-mcp-call {msg}");
            return 2;
        }
    };
    let Some(tool_name) = args.first() else {
        eprintln!("acp-mcp-call requires <tool> and <arguments-json>, or - to read it from stdin.");
        return 2;
    };
    let raw_json = match args.get(1).map(String::as_str) {
        Some("-") => {
            let mut buf = String::new();
            if let Err(err) = tokio::io::stdin().read_to_string(&mut buf).await {
                eprintln!("acp-mcp-call failed reading stdin: {err}");
                return 2;
            }
            buf
        }
        Some(raw) => raw.to_owned(),
        None => "{}".to_owned(),
    };
    let arguments: serde_json::Value = match serde_json::from_str::<serde_json::Value>(&raw_json) {
        Ok(v) if v.is_object() => v,
        Ok(_) => {
            eprintln!("acp-mcp-call arguments must be a JSON object.");
            return 2;
        }
        Err(_) => {
            eprintln!("acp-mcp-call arguments must be valid JSON.");
            return 2;
        }
    };
    let mut extra_headers = BTreeMap::new();
    let mut require_paperclip_admission = false;
    if let Ok(token) = std::env::var("CANICODE_PAPERCLIP_ADMISSION")
        && !token.trim().is_empty()
    {
        extra_headers.insert(
            canicode_server::policy::paperclip::ADMISSION_HEADER.to_owned(),
            token,
        );
        require_paperclip_admission = true;
    }
    let opts = AcpMcpCallOptions {
        endpoint,
        authorization,
        client_name: "t3-code-acp-cli".to_owned(),
        tool: tool_name.clone(),
        arguments,
        extra_headers,
        require_paperclip_admission,
    };
    match acp_mcp_call(opts).await {
        Ok(val) => {
            if let Ok(s) = serde_json::to_string(&val) {
                println!("{s}");
            }
            0
        }
        Err(err) => {
            eprintln!("acp-mcp-call failed: {err}");
            1
        }
    }
}

async fn serve_http1_with_graceful_shutdown<F>(
    listener: TcpListener,
    router: axum::Router,
    shutdown: F,
) -> std::io::Result<()>
where
    F: std::future::Future<Output = ()>,
{
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let mut join_set = tokio::task::JoinSet::new();
    tokio::pin!(shutdown);

    loop {
        tokio::select! {
            biased;
            _ = &mut shutdown => {
                break;
            }
            accepted = listener.accept() => {
                let (stream, peer_addr) = match accepted {
                    Ok(pair) => pair,
                    Err(err) => {
                        tracing::warn!("accept error: {err}");
                        continue;
                    }
                };
                let _ = stream.set_nodelay(true);
                let router_clone = router.clone();
                let mut rx = shutdown_rx.clone();
                join_set.spawn(async move {
                    let io = hyper_util::rt::TokioIo::new(stream);
                    let service = hyper::service::service_fn(
                        move |mut req: hyper::Request<hyper::body::Incoming>| {
                            let router = router_clone.clone();
                            async move {
                                req.extensions_mut()
                                    .insert(axum::extract::ConnectInfo(peer_addr));
                                let (parts, body) = req.into_parts();
                                let axum_req = axum::http::Request::from_parts(
                                    parts,
                                    axum::body::Body::new(body),
                                );
                                tower::ServiceExt::oneshot(router, axum_req).await
                            }
                        },
                    );
                    let mut builder = hyper::server::conn::http1::Builder::new();
                    builder.auto_date_header(false);
                    let conn = builder.serve_connection(io, service).with_upgrades();
                    tokio::pin!(conn);
                    tokio::select! {
                        _ = conn.as_mut() => {}
                        _ = rx.changed() => {
                            conn.as_mut().graceful_shutdown();
                            let _ = tokio::time::timeout(
                                std::time::Duration::from_millis(500),
                                conn.as_mut(),
                            )
                            .await;
                        }
                    }
                });
            }
        }
        while join_set.try_join_next().is_some() {}
    }

    drop(listener);
    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while join_set.join_next().await.is_some() {}
    })
    .await;
    join_set.abort_all();
    while join_set.join_next().await.is_some() {}
    drop(router);
    Ok(())
}

struct ShutdownSignal {
    #[cfg(unix)]
    sigterm: tokio::signal::unix::Signal,
    #[cfg(unix)]
    sigint: tokio::signal::unix::Signal,
}

impl ShutdownSignal {
    fn register() -> Self {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{SignalKind, signal};
            Self {
                sigterm: signal(SignalKind::terminate()).expect("SIGTERM handler"),
                sigint: signal(SignalKind::interrupt()).expect("SIGINT handler"),
            }
        }
        #[cfg(not(unix))]
        {
            Self {}
        }
    }

    fn try_triggered(&mut self) -> bool {
        #[cfg(unix)]
        {
            use std::task::{Context, Poll, Waker};
            let waker = Waker::noop();
            let mut cx = Context::from_waker(waker);
            matches!(self.sigterm.poll_recv(&mut cx), Poll::Ready(Some(())))
                || matches!(self.sigint.poll_recv(&mut cx), Poll::Ready(Some(())))
        }
        #[cfg(not(unix))]
        {
            false
        }
    }

    async fn wait(&mut self) {
        #[cfg(unix)]
        {
            tokio::select! {
                _ = self.sigterm.recv() => {}
                _ = self.sigint.recv() => {}
            }
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
        }
    }
}

fn hostname_label() -> String {
    system_hostname()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::header::{CONNECTION, DATE};
    use axum::routing::get;

    #[tokio::test]
    async fn shutdown_truncates_wal_and_releases_the_persistent_owner_lock() {
        use canicode_server::storage::ServerOwnershipLock;

        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("statev2.sqlite");
        let wal = dir.path().join("statev2.sqlite-wal");
        let storage = Storage::open(StorageConfig::file(&db)).unwrap();
        storage
            .write(|conn| {
                conn.execute_batch(
                    "CREATE TABLE shutdown_probe(value); INSERT INTO shutdown_probe VALUES(42);",
                )?;
                Ok::<_, canicode_server::storage::StorageError>(())
            })
            .await
            .unwrap();
        assert!(wal.metadata().unwrap().len() > 0);
        checkpoint_on_shutdown(&storage).await.unwrap();
        assert_eq!(wal.metadata().unwrap().len(), 0);
        assert!(ServerOwnershipLock::is_held(dir.path()));
        drop(storage);
        assert!(!wal.exists());
        assert!(!dir.path().join("statev2.sqlite-shm").exists());
        assert!(dir.path().join("server-owner.sqlite").is_file());
        assert!(!ServerOwnershipLock::is_held(dir.path()));
        let db = rusqlite::Connection::open(db).unwrap();
        let stored: i64 = db
            .query_row("SELECT value FROM shutdown_probe", [], |row| row.get(0))
            .unwrap();
        assert_eq!(stored, 42);
    }

    #[tokio::test]
    async fn http1_server_omits_date_on_101_and_drains_cleanly_on_shutdown() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();

        let router = axum::Router::new()
            .route(
                "/ok",
                get(|| async {
                    (
                        [(CONNECTION, "keep-alive"), (DATE, "Tue, 29 Dec 2026 09:00:00 GMT")],
                        "ok",
                    )
                }),
            )
            .route(
                "/ws-probe",
                get(|ws: axum::extract::ws::WebSocketUpgrade| async move {
                    let mut resp = ws.on_upgrade(|_socket| async {});
                    resp.headers_mut().insert(
                        CONNECTION,
                        axum::http::HeaderValue::from_static("Upgrade"),
                    );
                    resp
                }),
            );

        let server_task = tokio::spawn(async move {
            serve_http1_with_graceful_shutdown(listener, router, async move {
                let _ = rx.await;
            })
            .await
        });

        let resp = reqwest::Client::new()
            .get(format!("http://{addr}/ok"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 200);
        assert_eq!(resp.headers().get(CONNECTION).unwrap(), "keep-alive");
        assert!(resp.headers().get(DATE).is_some());

        let (_ws, ws_resp) =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws-probe"))
                .await
                .unwrap();
        assert_eq!(ws_resp.status().as_u16(), 101);
        assert_eq!(ws_resp.headers().get(CONNECTION).unwrap(), "Upgrade");
        assert!(
            ws_resp.headers().get(DATE).is_none(),
            "101 Switching Protocols must not include Date header"
        );

        let _ = tx.send(());
        let res = tokio::time::timeout(std::time::Duration::from_secs(3), server_task)
            .await
            .expect("graceful shutdown must complete promptly")
            .unwrap();
        assert!(res.is_ok());
        assert_eq!(EXIT_CODE_SIGNAL_INTERRUPT, 130);
    }

    #[tokio::test]
    async fn shutdown_signal_registers_without_spurious_trigger_and_drains_upgraded_ws() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio_util::sync::CancellationToken;

        let mut sig = ShutdownSignal::register();
        assert!(!sig.try_triggered());

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let ws_cancel = CancellationToken::new();
        let active_ws = Arc::new(AtomicUsize::new(0));

        let ws_cancel_route = ws_cancel.clone();
        let active_ws_route = Arc::clone(&active_ws);
        let router = axum::Router::new().route(
            "/ws-long",
            get(move |ws: axum::extract::ws::WebSocketUpgrade| {
                let cancel = ws_cancel_route.clone();
                let active = Arc::clone(&active_ws_route);
                async move {
                    ws.on_upgrade(move |mut socket| async move {
                        active.fetch_add(1, Ordering::AcqRel);
                        cancel.cancelled().await;
                        let _ = socket.send(axum::extract::ws::Message::Close(None)).await;
                        active.fetch_sub(1, Ordering::AcqRel);
                    })
                }
            }),
        );

        let ws_cancel_shutdown = ws_cancel.clone();
        let server_task = tokio::spawn(async move {
            serve_http1_with_graceful_shutdown(listener, router, async move {
                let _ = rx.await;
                ws_cancel_shutdown.cancel();
            })
            .await
        });

        let (_ws, resp) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws-long"))
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 101);
        for _ in 0..50 {
            if active_ws.load(Ordering::Acquire) == 1 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(active_ws.load(Ordering::Acquire), 1);

        let _ = tx.send(());
        let res = tokio::time::timeout(std::time::Duration::from_secs(3), server_task)
            .await
            .expect("graceful shutdown must finish")
            .unwrap();
        assert!(res.is_ok());
        for _ in 0..50 {
            if active_ws.load(Ordering::Acquire) == 0 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(active_ws.load(Ordering::Acquire), 0);
    }
}
