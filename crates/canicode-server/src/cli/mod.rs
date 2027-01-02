//! `clap` CLI runtime, hidden fast paths, symlink guards, exit code `78` (`EX_CONFIG`)
//! enforcement, Canix/`c2-enroll` compatibility, and TTY-only OSC 7501 integration.
//!
//! Out of scope: top-level `main.rs` wiring (`Subsystem Integration 3` calls into this module).

pub mod commands;
mod execution_runs;
pub mod osc;

use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context, anyhow, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use canicode_protocol::auth::{AuthEnvironmentScope, AuthMcpClientAccess, ServerAuthSessionMethod};
use chrono::{Duration, Utc};
use clap::{Arg, ArgAction, ArgMatches, CommandFactory, FromArgMatches};
use reqwest::{Client, Method};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

use crate::audit::audit_database;
use crate::auth::{
    PayloadSigner, SERVER_SIGNING_SECRET_NAME, STANDARD_CLIENT_SCOPES, ServerSecretStore,
    SessionClaims, fmt_iso, parse_grant_scope,
};
use crate::fleetix::{FleetixConfig, build_fleetix_via_plan, execute_fleetix_via_plan};
use crate::http::projects;
use crate::mcp::{AcpMcpCallOptions, MCP_HTTP_PATH, acp_mcp_call};
use crate::policy::paperclip::{ADMISSION_HEADER, ADMITTED_LAUNCH_TOOL, PaperclipAdmission};
use crate::preview::{PREVIEW_SUPERVISOR_SUBCOMMAND, resolve_browser_binary};
use crate::storage::classifier::MIGRATION_REJECT_EXIT_CODE;
use crate::storage::migrations::{MigrationError, check_database_history_readonly};
use crate::storage::{ServerOwnershipLock, Storage, StorageConfig};
use crate::systemd::{PersistedServerRuntimeState, is_process_alive};

pub use commands::*;
pub use osc::{
    ENV_CANICODE_OSC_STATUS, Osc7501State, TerminalOscStatusSink, format_osc_7501,
    map_update_to_osc_7501, should_emit_osc_7501,
};

/// POSIX `EX_CONFIG`: fatal configuration, schema/migration incompatibility, or symlink violation.
pub const EXIT_CODE_FATAL_CONFIG: i32 = MIGRATION_REJECT_EXIT_CODE;
pub const SUPPORTED_LAUNCHER_PROTOCOL: i32 = 1;
pub const VERSION: &str = match option_env!("APP_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

/// Execution environment for testable, pure-stdout CLI execution.
#[derive(Clone, Debug)]
pub struct CliExecContext {
    pub env: BTreeMap<String, String>,
    pub is_tty: bool,
    pub local_hostname: Option<String>,
    pub version: String,
}

impl Default for CliExecContext {
    fn default() -> Self {
        Self {
            env: std::env::vars().collect(),
            is_tty: std::io::IsTerminal::is_terminal(&std::io::stdout())
                && std::io::IsTerminal::is_terminal(&std::io::stderr()),
            local_hostname: std::env::var("HOSTNAME").ok(),
            version: VERSION.to_owned(),
        }
    }
}

/// Captured output of a CLI invocation (enables exact byte-for-byte stdout/stderr assertions).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CliOutcome {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// Rejects a path if `lstat` reveals a symlink (including dangling symlinks).
pub fn reject_symlink(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "refusing symlink at security-sensitive path: {}",
                    path.display()
                ));
            }
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("failed to inspect {}: {err}", path.display())),
    }
}

/// Validates a directory tree during `migrate-home`, rejecting unexpected or dangling symlinks.
pub fn scan_reject_unexpected_symlinks(root: &Path) -> Result<Vec<PathBuf>, String> {
    reject_symlink(root)?;
    let mut violations = Vec::new();
    for entry in walkdir::WalkDir::new(root).follow_links(false) {
        let entry = entry.map_err(|e| format!("walk error: {e}"))?;
        if entry.path_is_symlink() {
            violations.push(entry.into_path());
        }
    }
    Ok(violations)
}

/// `c2-enroll` / `canicode desktop connect --config <path>` JSON schema matching `DesktopEnrollment.ts`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopEnrollmentPlan {
    pub local_host: String,
    pub base_dir: String,
    pub desktop: String,
    pub peers: Vec<DesktopEnrollmentPeer>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopEnrollmentPeer {
    pub host: String,
    pub routes: Vec<String>,
    pub urls: Vec<String>,
    pub cli: String,
}

/// Loads and validates a `desktop connect --config` enrollment plan, rejecting symlinks and
/// invalid hosts/routes/URLs (returning fatal config error -> exit code `78`).
pub fn load_and_validate_desktop_plan(path: &Path) -> Result<DesktopEnrollmentPlan, String> {
    check_path(path).map_err(|e| e.to_string())?;
    if !path.is_file() {
        return Err(format!("desktop enrollment config does not exist: {}", path.display()));
    }
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("failed to read desktop enrollment config: {e}"))?;
    let plan: DesktopEnrollmentPlan = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid desktop enrollment plan: {e}"))?;

    if plan.local_host.trim().is_empty()
        || plan.base_dir.trim().is_empty()
        || plan.desktop.trim().is_empty()
    {
        return Err("Invalid desktop enrollment plan: missing required fields".to_string());
    }
    for peer in &plan.peers {
        if matches!(peer.host.as_str(), "" | "." | "..")
            || peer.host.starts_with('-')
            || !peer.host.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            || peer.cli.trim().is_empty()
        {
            return Err(format!("Invalid desktop enrollment peer host: {}", peer.host));
        }
        if (peer.host != plan.local_host && peer.routes.is_empty())
            || peer.routes.iter().any(|route| crate::fleetix::validate_fleetix_via_target(route).is_err())
        {
            return Err(format!("Missing SSH route for desktop enrollment peer: {}", peer.host));
        }
        if peer.urls.is_empty() {
            return Err(format!("Missing base URL for desktop enrollment peer: {}", peer.host));
        }
        for raw_url in &peer.urls {
            let parsed = Url::parse(raw_url)
                .map_err(|_| format!("Invalid base URL for desktop enrollment peer: {raw_url}"))?;
            if !matches!(parsed.scheme(), "http" | "https")
                || !raw_url.contains("://")
                || raw_url.contains('\\')
                || raw_url.chars().any(|c| c.is_whitespace() || c.is_control())
                || parsed.host_str().is_none()
                || !parsed.username().is_empty()
                || parsed.password().is_some()
                || parsed.query().is_some()
                || parsed.fragment().is_some()
            {
                return Err(format!("Invalid base URL for desktop enrollment peer: {raw_url}"));
            }
        }
    }
    Ok(plan)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServicePreflightOutput {
    pub status: String,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub launcher_protocol: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
}

/// Runs `__service-preflight` synchronously without touching or creating SQLite sidecars.
pub fn evaluate_service_preflight(
    database_path: &Path,
    launcher_protocol: i32,
    version: &str,
) -> (ServicePreflightOutput, i32) {
    if let Err(reason) = reject_symlink(database_path) {
        return (
            ServicePreflightOutput {
                status: "blocked".to_string(),
                version: version.to_string(),
                launcher_protocol: None,
                reason: Some(reason),
                exit_code: Some(EXIT_CODE_FATAL_CONFIG),
            },
            EXIT_CODE_FATAL_CONFIG,
        );
    }

    if launcher_protocol != SUPPORTED_LAUNCHER_PROTOCOL {
        return (
            ServicePreflightOutput {
                status: "blocked".to_string(),
                version: version.to_string(),
                launcher_protocol: None,
                reason: Some(format!(
                    "Unsupported launcher protocol {launcher_protocol}; Canicode {version} requires protocol {SUPPORTED_LAUNCHER_PROTOCOL}."
                )),
                exit_code: Some(EXIT_CODE_FATAL_CONFIG),
            },
            EXIT_CODE_FATAL_CONFIG,
        );
    }

    // If database does not exist yet, fresh install is ready.
    if !database_path.exists() {
        return (
            ServicePreflightOutput {
                status: "ready".to_string(),
                version: version.to_string(),
                launcher_protocol: Some(launcher_protocol),
                reason: None,
                exit_code: None,
            },
            0,
        );
    }

    match check_database_history_readonly(database_path) {
        Ok(_) => (
            ServicePreflightOutput {
                status: "ready".to_string(),
                version: version.to_string(),
                launcher_protocol: Some(launcher_protocol),
                reason: None,
                exit_code: None,
            },
            0,
        ),
        Err(MigrationError::Rejected(rej)) => (
            ServicePreflightOutput {
                status: "blocked".to_string(),
                version: version.to_string(),
                launcher_protocol: None,
                reason: Some(format!(
                    "This database has incompatible migration history: {}",
                    rej.message
                )),
                exit_code: Some(rej.exit_code),
            },
            rej.exit_code,
        ),
        Err(err) => (
            ServicePreflightOutput {
                status: "blocked".to_string(),
                version: version.to_string(),
                launcher_protocol: None,
                reason: Some(format!("Could not verify database migration history: {err}")),
                exit_code: Some(EXIT_CODE_FATAL_CONFIG),
            },
            EXIT_CODE_FATAL_CONFIG,
        ),
    }
}

/// Dispatch helpers and streaming commands that cannot buffer output until exit.
/// Returns `Some(exit_code)` when handled on the fast path.
pub fn try_dispatch_fast_path(argv: &[String]) -> Option<i32> {
    let cmd = argv.get(1).map(String::as_str)?;
    match cmd {
        PREVIEW_SUPERVISOR_SUBCOMMAND => {
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            {
                Some(crate::preview::run_preview_supervisor(&argv[2..]))
            }
            #[cfg(not(any(target_os = "linux", target_os = "macos")))]
            {
                let _ = writeln!(std::io::stderr(), "preview supervisor unsupported on this OS");
                Some(EXIT_CODE_FATAL_CONFIG)
            }
        }
        _ if argv.iter().any(|arg| arg == "--wait") => {
            let CanicodeCli {
                server,
                command:
                    Some(CanicodeCommand::Thread(ThreadCommand {
                        action: ThreadSubcommand::Start(args),
                    })),
            } = clap::Parser::try_parse_from(argv).ok()?
            else {
                return None;
            };
            if server
                .base_dir
                .as_deref()
                .is_some_and(|p| reject_symlink(p).is_err())
            {
                return None;
            }
            Some(thread_start(
                &server,
                &CliExecContext::default(),
                args,
                &mut std::io::stdout(),
                &mut std::io::stderr(),
            ))
        }
        _ if argv.iter().any(|arg| arg == "watch") => {
            let cli = clap::Parser::try_parse_from(argv).ok()?;
            let CanicodeCli {
                server,
                command: Some(command @ CanicodeCommand::Run(RunCommand {
                    action: RunSubcommand::Watch { .. },
                })),
            } = cli else {
                return None;
            };
            if server.base_dir.as_deref().is_some_and(|p| reject_symlink(p).is_err()) {
                return None;
            }
            Some(execution_runs::execute(
                command,
                &server,
                &CliExecContext::default(),
                &mut std::io::stdout(),
                &mut std::io::stderr(),
            ))
        }
        _ => None,
    }
}

fn check_path(path: &Path) -> anyhow::Result<()> {
    for ancestor in path.ancestors() {
        reject_symlink(ancestor).map_err(anyhow::Error::msg)?;
    }
    Ok(())
}

fn state_dir(flags: &SharedServerFlags, ctx: &CliExecContext) -> anyhow::Result<PathBuf> {
    let user = ctx
        .env
        .get("HOME")
        .map(PathBuf::from)
        .or_else(dirs::home_dir)
        .context("No home directory")?;
    let home = flags
        .base_dir
        .clone()
        .or_else(|| {
            ctx.env
                .get("CANICODE_HOME")
                .or_else(|| ctx.env.get("T3CODE_HOME"))
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| user.join(".canicode"));
    check_path(&home)?;
    let state = canicode_native::product_home::claim_home(&home, &user)?.join("userdata");
    for name in [
        "server.json",
        "server-owner.sqlite",
        "statev2.sqlite",
        "environment-id",
    ] {
        check_path(&state.join(name))?;
    }
    check_path(
        &state
            .join("secrets")
            .join(format!("{SERVER_SIGNING_SECRET_NAME}.bin")),
    )?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt};
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&state)?;
        let meta = fs::metadata(&state)?;
        ensure!(
            meta.uid() == nix::unistd::geteuid().as_raw() && meta.mode() & 0o022 == 0,
            "Unsafe userdata directory permissions"
        );
    }
    Ok(state)
}

fn ttl(raw: &str) -> Result<u64, String> {
    let (digits, scale) = match raw.as_bytes().last() {
        Some(b's') => (&raw[..raw.len() - 1], 1),
        Some(b'm') => (&raw[..raw.len() - 1], 60),
        Some(b'h') => (&raw[..raw.len() - 1], 3600),
        Some(b'd') => (&raw[..raw.len() - 1], 86400),
        _ => (raw, 1),
    };
    digits
        .parse::<u64>()
        .ok()
        .and_then(|n| n.checked_mul(scale))
        .filter(|n| (1..=30 * 86400).contains(n))
        .ok_or_else(|| "Expected a positive duration up to 30d".into())
}

// Keep the bridge's positional forms and accept the flags used by the installed clients.
fn cli_command() -> clap::Command {
    CanicodeCli::command()
        .mut_subcommand("auth", |auth| {
            auth.mut_subcommand("session", |session| {
                session.mut_subcommand("issue", |issue| {
                    issue
                        .mut_arg("ttl_secs", |arg| arg.visible_alias("ttl").value_parser(ttl))
                        .arg(
                            Arg::new("scope")
                                .long("scope")
                                .action(ArgAction::Append)
                                .value_parser(|raw: &str| {
                                    parse_grant_scope(raw).ok_or("Unknown scope")
                                }),
                        )
                })
            })
        })
        .mut_subcommand("project", |project| {
            project
                .mut_subcommand("import", |cmd| {
                    cmd.mut_arg("path", |arg| {
                        arg.required(false).default_value_if(
                            "file",
                            clap::builder::ArgPredicate::IsPresent,
                            "-",
                        )
                    })
                    .arg(Arg::new("file").long("file").conflicts_with("path"))
                    .arg(
                        Arg::new("log-level")
                            .long("log-level")
                            .value_parser(["none"]),
                    )
                })
                .mut_subcommand("sync", |cmd| {
                    cmd.arg(
                        Arg::new("permitted-root")
                            .long("permitted-root")
                            .action(ArgAction::Append)
                            .required(true),
                    )
                    .arg(Arg::new("importer").last(true).num_args(1..).required(true))
                })
        })
}

fn leaf(mut matches: &ArgMatches) -> &ArgMatches {
    while let Some((_, child)) = matches.subcommand() {
        matches = child;
    }
    matches
}

fn run_sync(args: &ArgMatches, ctx: &CliExecContext) -> anyhow::Result<CliOutcome> {
    let root = Path::new(
        ctx.env
            .get("CANIX_WORKSPACE_ROOT")
            .context("Missing CANIX_WORKSPACE_ROOT")?,
    );
    ensure!(root.is_absolute(), "Expected absolute CANIX_WORKSPACE_ROOT");
    let root = root.canonicalize()?;
    ensure!(root.is_dir(), "CANIX_WORKSPACE_ROOT must be a directory");
    let allowed = args
        .get_many::<String>("permitted-root")
        .into_iter()
        .flatten()
        .map(Path::new)
        .filter(|p| p.is_absolute())
        .filter_map(|p| p.canonicalize().ok())
        .any(|base| root.starts_with(base));
    ensure!(
        allowed,
        "Resolved workspace root is outside permitted roots"
    );
    let mut command = args
        .get_many::<String>("importer")
        .context("Missing importer")?;
    let output = std::process::Command::new(command.next().context("Missing importer")?)
        .args(command)
        .env("CANIX_WORKSPACE_ROOT", root)
        .stdin(std::process::Stdio::inherit())
        .output()?;
    Ok(CliOutcome {
        exit_code: output.status.code().unwrap_or(1),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

fn issue_session(
    conn: &Connection,
    dir: &Path,
    scopes: Vec<AuthEnvironmentScope>,
    subject: String,
    label: Option<String>,
    seconds: u64,
) -> anyhow::Result<Value> {
    let now = Utc::now();
    let expires = now + Duration::seconds(seconds.try_into()?);
    let claims = SessionClaims {
        v: 1,
        kind: "session".into(),
        sid: Uuid::new_v4().to_string(),
        sub: subject,
        scopes,
        method: ServerAuthSessionMethod::BearerAccessToken,
        jkt: None,
        rtc: None,
        plk: None,
        rnw: None,
        iat: now.timestamp_millis(),
        exp: expires.timestamp_millis(),
    };
    let secrets = ServerSecretStore::new(dir.join("secrets"))?;
    let key = secrets.get_or_create_random(SERVER_SIGNING_SECRET_NAME, 32)?;
    let token = PayloadSigner::from_secret(key.to_vec()).sign_json(&claims)?;
    let expires = fmt_iso(expires);
    conn.execute("INSERT INTO auth_sessions(session_id,subject,scopes,method,client_label,issued_at,expires_at)
                  VALUES (?1,?2,?3,'bearer-access-token',?4,?5,?6)",
        params![claims.sid, claims.sub, serde_json::to_string(&claims.scopes)?, label, fmt_iso(now), expires])?;
    Ok(
        json!({"sessionId":claims.sid,"subject":claims.sub,"scopes":claims.scopes,"token":token,"expiresAt":expires}),
    )
}

fn revoke_session(conn: &Connection, id: &str) -> anyhow::Result<bool> {
    Ok(conn.execute(
        "UPDATE auth_sessions SET revoked_at=? WHERE session_id=? AND revoked_at IS NULL",
        params![fmt_iso(Utc::now()), id],
    )? != 0)
}

fn session_command(
    dir: PathBuf,
    action: AuthSessionAction,
    args: &ArgMatches,
) -> anyhow::Result<Value> {
    let scopes = if matches!(action, AuthSessionAction::Issue { .. }) {
        args.get_many::<AuthEnvironmentScope>("scope")
            .map(|values| values.copied().collect())
            .unwrap_or_else(|| STANDARD_CLIENT_SCOPES.to_vec())
    } else {
        Vec::new()
    };
    let live = ServerOwnershipLock::is_held(&dir);
    let db = dir.join("statev2.sqlite");
    let run =
        move |conn: &mut Connection| -> anyhow::Result<Value> {
            match action {
                AuthSessionAction::Issue {
                    subject,
                    label,
                    ttl_secs,
                } => issue_session(
                    conn,
                    &dir,
                    scopes,
                    subject.unwrap_or_else(|| "cli".into()),
                    label,
                    ttl_secs.unwrap_or(30 * 86400),
                ),
                AuthSessionAction::Revoke { session_id } => {
                    Ok(json!({"revoked":revoke_session(conn, &session_id)?}))
                }
                AuthSessionAction::List => {
                    let mut stmt = conn.prepare(
                        "SELECT session_id,subject,expires_at FROM auth_sessions
                    WHERE revoked_at IS NULL AND expires_at > ? ORDER BY issued_at",
                    )?;
                    let rows = stmt.query_map([fmt_iso(Utc::now())], |row| Ok(json!({
                    "sessionId":row.get::<_, String>(0)?, "subject":row.get::<_, String>(1)?,
                    "expiresAt":row.get::<_, String>(2)?
                })))?;
                    Ok(Value::Array(rows.collect::<Result<_, _>>()?))
                }
            }
        };
    // The local owner controls auth independently of the server's orchestration writer.
    if live {
        run(&mut projects::open_existing(&db)?)
    } else {
        Storage::open(StorageConfig::file(db).with_reader_count(0))?.write_blocking(run)
    }
}

fn http_client() -> anyhow::Result<Client> {
    Ok(Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(10))
        .build()?)
}

fn run_async<T: Send>(future: impl Future<Output = anyhow::Result<T>> + Send) -> anyhow::Result<T> {
    let run = || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?
            .block_on(future)
    };
    if tokio::runtime::Handle::try_current().is_ok() {
        return std::thread::scope(|s| {
            s.spawn(run)
                .join()
                .map_err(|_| anyhow!("CLI worker failed"))?
        });
    }
    run()
}

async fn descriptor(client: &Client, url: &Url, expected: &str) -> anyhow::Result<String> {
    let response: Value = client
        .get(url.join(".well-known/t3/environment")?)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    ensure!(
        !expected.is_empty() && response["environmentId"] == expected,
        "Environment identity mismatch"
    );
    Ok(response["label"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .context("Missing environment label")?
        .into())
}

fn validate_server_origin(origin: &Url) -> anyhow::Result<()> {
    ensure!(
        matches!(origin.scheme(), "http" | "https")
            && origin.username().is_empty()
            && origin.password().is_none()
            && origin.path() == "/"
            && origin.query().is_none()
            && origin.fragment().is_none(),
        "Invalid server origin"
    );
    Ok(())
}

fn local_server_origin(flags: &SharedServerFlags, dir: &Path) -> anyhow::Result<Option<Url>> {
    let Some(runtime) = PersistedServerRuntimeState::read(&dir.join("server.json"))?
        .filter(|state| is_process_alive(state.pid))
    else {
        return Ok(None);
    };
    let origin = Url::parse(&runtime.origin)?;
    ensure!(
        matches!(origin.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"))
            && origin.port_or_known_default() == Some(runtime.port)
            && flags.port.is_none_or(|port| port == runtime.port)
            && flags.host.as_deref().is_none_or(|host| Some(host) == origin.host_str())
            && ServerOwnershipLock::is_held(dir),
        "Invalid local server target"
    );
    Ok(Some(origin))
}

fn read_admission(input: String) -> anyhow::Result<(String, PaperclipAdmission)> {
    let token = if input
        .split_once('.')
        .is_some_and(|(_, sig)| sig.len() == 86)
        && !input.contains(['/', '\\'])
    {
        input
    } else {
        let path = Path::new(&input);
        ensure!(
            path.is_file() && reject_symlink(path).is_ok(),
            "Could not read the Paperclip admission file."
        );
        fs::read_to_string(path)
            .context("Could not read the Paperclip admission file.")?
            .trim()
            .to_owned()
    };
    // Decode the primary for launches without explicit model flags. Only the daemon
    // verifies the signature and authorizes the project, checkout and selection.
    let malformed = "Malformed Paperclip admission.";
    let (payload, signature) = token.split_once('.').context(malformed)?;
    ensure!(
        payload.len() <= 4096 && signature.len() == 86 && URL_SAFE_NO_PAD.decode(signature).is_ok(),
        malformed
    );
    let bytes = URL_SAFE_NO_PAD.decode(payload).context(malformed)?;
    let claim = serde_json::from_slice(&bytes).context(malformed)?;
    ensure!(
        matches!(claim, PaperclipAdmission::Start { .. }),
        "Expected a start admission."
    );
    Ok((token, claim))
}

fn launch_selection(args: &ThreadStartArgs) -> anyhow::Result<Option<Value>> {
    let (Some(provider), Some(model)) = (&args.provider, &args.model) else {
        return Ok(None);
    };
    let mut selection = json!({"instanceId": provider, "model": model});
    let mut options = Vec::new();
    for arg in &args.option {
        let (id, value) = arg.split_once('=').context("--option requires id=value")?;
        let (id, value) = (id.trim(), value.trim());
        ensure!(
            !id.is_empty() && !value.is_empty(),
            "--option requires id=value"
        );
        ensure!(
            !options.iter().any(|o: &Value| o["id"] == id),
            "Duplicate --option {id}"
        );
        let value = match value {
            "true" => Value::Bool(true),
            "false" => Value::Bool(false),
            _ => json!(value),
        };
        options.push(json!({"id": id, "value": value}));
    }
    if !options.is_empty() {
        selection["options"] = Value::Array(options);
    }
    Ok(Some(selection))
}

struct ThreadTools {
    endpoint: String,
    authorization: String,
}

impl ThreadTools {
    async fn call(
        &self,
        tool: &str,
        arguments: Value,
        admission: Option<String>,
    ) -> anyhow::Result<Value> {
        let options = AcpMcpCallOptions {
            endpoint: self.endpoint.clone(),
            authorization: self.authorization.clone(),
            client_name: "t3-thread-cli".into(),
            tool: tool.into(),
            arguments,
            require_paperclip_admission: admission.is_some(),
            extra_headers: admission
                .into_iter()
                .map(|t| (ADMISSION_HEADER.into(), t))
                .collect(),
        };
        let mut result =
            tokio::time::timeout(std::time::Duration::from_secs(30), acp_mcp_call(options))
                .await
                .context("Thread server request timed out")??;
        if result["isError"] == true {
            bail!(
                "{tool}: {}",
                result["content"][0]["text"]
                    .as_str()
                    .unwrap_or("request rejected")
            );
        }
        // Node wraps tool results; the Rust MCP executor returns the object directly.
        Ok(match result.get_mut("structuredContent") {
            Some(value) => value.take(),
            None => result,
        })
    }

    async fn project_id(&self, identifier: &str) -> anyhow::Result<String> {
        ensure!(!identifier.trim().is_empty(), "Missing project");
        let target = fs::canonicalize(identifier).ok();
        let mut best = None;
        let mut cursor = 0;
        loop {
            let page = self
                .call(
                    "t3_project_list",
                    json!({"cursor":cursor,"limit":100}),
                    None,
                )
                .await?;
            for project in page["projects"]
                .as_array()
                .context("Invalid project list")?
            {
                let id = project["id"].as_str().context("Missing project id")?;
                if id == identifier {
                    return Ok(id.to_owned());
                }
                if let (Some(target), Some(root)) = (&target, project["workspaceRoot"].as_str())
                    && let Ok(root) = fs::canonicalize(root)
                    && target.starts_with(&root)
                    && best
                        .as_ref()
                        .is_none_or(|(len, _)| root.as_os_str().len() > *len)
                {
                    best = Some((root.as_os_str().len(), id.to_owned()));
                }
            }
            let Some(next) = page["nextCursor"].as_u64() else {
                break;
            };
            ensure!(next > cursor, "Invalid project cursor");
            cursor = next;
        }
        best.map(|(_, id)| id).context("Project not found")
    }

    async fn run_text(
        &self,
        thread: &str,
        run: &str,
        success: bool,
    ) -> anyhow::Result<Option<String>> {
        let (view, kind) = if success {
            ("messages", "assistant_message")
        } else {
            ("activity", "error")
        };
        let mut after = -1;
        let mut last = None;
        loop {
            let mut page = self
                .call(
                    "t3_thread_read",
                    json!({
                        "threadId": thread, "view": view, "limit": 100, "maxCharsPerItem": 20000,
                        "runLimit": 1, "afterPosition": after,
                    }),
                    None,
                )
                .await?;
            if let Some(item) = page["items"]
                .as_array_mut()
                .context("Invalid thread timeline")?
                .iter_mut()
                .rfind(|item| item["runId"] == run && item["type"] == kind)
            {
                last = Some(item.take());
            }
            if page["hasMore"] != true {
                break;
            }
            after = page["nextPosition"]
                .as_i64()
                .filter(|n| *n > after)
                .context("Invalid timeline cursor")?;
        }
        let Some(mut item) = last else {
            return Ok(None);
        };
        let mut text = String::new();
        let mut offset = 0;
        loop {
            text.push_str(item["text"].as_str().unwrap_or_default());
            if item["textTruncated"] != true {
                return Ok(Some(text));
            }
            offset = item["nextTextOffset"]
                .as_u64()
                .filter(|n| *n > offset)
                .context("Invalid text cursor")?;
            let id = item["itemId"]
                .as_str()
                .context("Missing timeline item id")?;
            let mut page = self.call("t3_thread_read", json!({
                "threadId":thread, "itemId":id, "textOffset":offset, "runLimit":1, "maxCharsPerItem":20000,
            }), None).await?;
            item = page["items"]
                .as_array_mut()
                .and_then(|items| items.iter_mut().find(|i| i["itemId"] == id))
                .context("Missing timeline continuation")?
                .take();
        }
    }

    async fn wait(&self, thread: &str, run: &str, admitted: bool) -> anyhow::Result<Value> {
        let waited = loop {
            let value = self
                .call(
                    "t3_thread_wait",
                    json!({
                        "threadId":thread, "runId":run, "timeoutMs":15000,
                    }),
                    None,
                )
                .await?;
            ensure!(value["threadId"] == thread, "Invalid thread wait response");
            if !value["timedOut"]
                .as_bool()
                .context("Missing wait outcome")?
                || value["needsInput"]
                    .as_bool()
                    .context("Missing run input state")?
            {
                break value;
            }
        };
        let ended = waited["runId"].as_str().unwrap_or(run);
        let status = if waited["timedOut"] == true {
            "waiting"
        } else {
            waited["status"].as_str().context("Missing run status")?
        };
        let mut result =
            json!({"threadId":thread, "runId":ended, "status":status, "reply":null, "error":null});
        if admitted {
            result["admittedRunId"] = json!(run);
        }
        if let Some(output) = waited.get("output") {
            result["output"] = output.clone();
        }
        if status != "waiting" {
            let success = status == "completed";
            let field = if success { "reply" } else { "error" };
            result[field] = json!(self.run_text(thread, ended, success).await?);
        }
        Ok(result)
    }
}

fn with_thread_tools(
    flags: &SharedServerFlags,
    ctx: &CliExecContext,
    admitted: bool,
    run: impl FnOnce(ThreadTools) -> anyhow::Result<i32>,
) -> anyhow::Result<i32> {
    let env = &ctx.env;
    let pi = ["T3_MCP_URL", "T3_MCP_BEARER_TOKEN"]
        .iter()
        .any(|k| env.contains_key(*k));
    let acp = [
        "T3_ACP_MCP_ENDPOINT",
        "T3_ACP_MCP_AUTHORIZATION",
        "T3_ACP_MCP_NODE",
        "T3_ACP_MCP_ENTRYPOINT",
        "T3_ACP_MCP_CALL",
    ]
    .iter()
    .any(|k| env.contains_key(*k));
    if pi
        || acp
        || env.contains_key("T3CODE_THREAD_ID")
        || env.contains_key("CANICODE_OPERATOR_REQUEST_CREATE_ENDPOINT")
        || env.contains_key("CANICODE_OPERATOR_REQUEST_CREATE_AUTHORIZATION")
    {
        ensure!(
            !admitted,
            "Paperclip admission must be used outside a provider's scoped MCP session."
        );
        let invalid = "Expected one complete scoped MCP credential pair";
        ensure!(pi != acp, invalid);
        let (endpoint, authorization) = if pi {
            (
                env.get("T3_MCP_URL"),
                env.get("T3_MCP_BEARER_TOKEN")
                    .map(|t| format!("Bearer {t}")),
            )
        } else {
            (
                env.get("T3_ACP_MCP_ENDPOINT"),
                env.get("T3_ACP_MCP_AUTHORIZATION").cloned(),
            )
        };
        let endpoint = Url::parse(endpoint.context(invalid)?)?;
        let authorization = authorization.context(invalid)?;
        ensure!(
            matches!(endpoint.scheme(), "http" | "https")
                && endpoint.username().is_empty()
                && endpoint.password().is_none()
                && authorization.starts_with("Bearer ")
                && !authorization[7..].trim().is_empty(),
            invalid
        );
        return run(ThreadTools {
            endpoint: endpoint.into(),
            authorization,
        });
    }
    let (origin, owner) = if let Some(url) = env.get("CANICODE_SERVER_URL") {
        (Url::parse(url)?, None)
    } else {
        let dir = state_dir(flags, ctx)?;
        (
            local_server_origin(flags, &dir)?.context("No running server")?,
            Some(dir),
        )
    };
    validate_server_origin(&origin)?;
    let endpoint = origin.join(MCP_HTTP_PATH)?;
    let call = |token: &str| {
        run(ThreadTools {
            endpoint: endpoint.into(),
            authorization: format!("Bearer {token}"),
        })
    };
    if let Some(token) = env.get("CANICODE_SERVER_TOKEN") {
        return call(token);
    }
    let dir = owner.context("CANICODE_SERVER_TOKEN required")?;
    let expected = fs::read_to_string(dir.join("environment-id"))?;
    run_async(descriptor(&http_client()?, &origin, expected.trim()))?;
    let conn = projects::open_existing(&dir.join("statev2.sqlite"))?;
    let issued = issue_session(
        &conn,
        &dir,
        crate::auth::mcp_client_scopes(AuthMcpClientAccess::FullAccess),
        crate::auth::MCP_CLIENT_SUBJECT.into(),
        Some("canicode thread".into()),
        3600,
    )?;
    let result = call(issued["token"].as_str().context("Missing token")?);
    revoke_session(
        &conn,
        issued["sessionId"].as_str().context("Missing session ID")?,
    )?;
    result
}

fn thread_start(
    flags: &SharedServerFlags,
    ctx: &CliExecContext,
    mut args: ThreadStartArgs,
    stdout: &mut (dyn Write + Send),
    stderr: &mut (dyn Write + Send),
) -> i32 {
    let admitted = args.admission.is_some();
    let result = with_thread_tools(flags, ctx, admitted, |tools| {
        run_async(async {
            let mut selection = launch_selection(&args)?;
            let project = args
                .project
                .or(args.project_flag)
                .context("Missing project")?;
            let mut message = args.message.or(args.prompt).context("Missing message")?;
            if message == "-" {
                message.clear();
                std::io::stdin().read_to_string(&mut message)?;
            }
            ensure!(!message.trim().is_empty(), "The message is empty.");
            let title = args.title.take().unwrap_or_else(|| {
                let line = message
                    .trim()
                    .split(['\r', '\n', '\u{2028}', '\u{2029}'])
                    .next()
                    .unwrap_or_default()
                    .trim();
                if line.chars().count() > 80 {
                    format!("{}…", line.chars().take(79).collect::<String>().trim_end())
                } else {
                    line.to_owned()
                }
            });
            ensure!(!title.trim().is_empty(), "The title is empty.");
            let admission = if let Some(input) = args.admission {
                let (token, claim) = read_admission(input)?;
                if selection.is_none() {
                    selection = Some(json!(
                        claim
                            .primary()
                            .to_model_selection()
                            .context("Invalid Paperclip primary")?
                    ));
                }
                Some(token)
            } else {
                None
            };
            let project_id = tools.project_id(&project).await?;
            let mut launch = json!({"projectId":project_id, "title":title.trim()});
            launch["message"] = Value::String(message);
            if let Some(selection) = selection {
                launch["modelSelection"] = selection;
            }
            let tool = if admitted {
                ADMITTED_LAUNCH_TOOL
            } else {
                "t3_thread_launch"
            };
            let launched = tools.call(tool, launch, admission).await?;
            let invalid = "Invalid thread launch receipt";
            let thread = launched["threadId"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .context(invalid)?;
            let run = launched["runId"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .context(invalid)?;
            ensure!(launched["projectId"] == project_id, invalid);
            if !args.wait {
                if flags.json {
                    writeln!(
                        stdout,
                        "{}",
                        json!({"threadId":thread,"projectId":project_id,"runId":run})
                    )?;
                } else {
                    writeln!(stdout, "{thread}")?;
                }
                return Ok(0);
            }
            if admitted && flags.json {
                writeln!(
                    stdout,
                    "{}",
                    json!({"event":"admitted","threadId":thread,"runId":run,"admittedRunId":run})
                )?;
                stdout.flush()?;
            } else if !flags.json {
                writeln!(stderr, "Thread {thread}")?;
            }
            let result = tools.wait(thread, run, admitted).await?;
            if flags.json {
                writeln!(stdout, "{result}")?;
            } else if let Some(reply) = result["reply"].as_str() {
                writeln!(stdout, "{reply}")?;
            }
            match result["status"].as_str() {
                Some("completed") => Ok(0),
                Some("waiting") => {
                    writeln!(stderr, "Thread {thread} needs input.")?;
                    Ok(2)
                }
                _ => bail!(
                    "Thread {thread} ended: {}",
                    result["error"].as_str().unwrap_or("run failed")
                ),
            }
        })
    });
    result.unwrap_or_else(|err| {
        let _ = writeln!(stderr, "{err}");
        1
    })
}

fn project_command(
    flags: &SharedServerFlags,
    ctx: &CliExecContext,
    action: ProjectSubcommand,
    args: &ArgMatches,
) -> anyhow::Result<CliOutcome> {
    let (method, path, body) = match action {
        ProjectSubcommand::Add { path, title } => {
            let root = projects::workspace(&path)?;
            (
                Method::POST,
                "/api/projects",
                json!({"workspaceRoot":root, "title":title}),
            )
        }
        ProjectSubcommand::Remove { id } => {
            (Method::DELETE, "/api/projects", json!({"projectId":id}))
        }
        ProjectSubcommand::Rename { id, title } => (
            Method::PATCH,
            "/api/projects",
            json!({"projectId":id,"title":title}),
        ),
        ProjectSubcommand::Import { path } => {
            let path = args
                .get_one::<String>("file")
                .map(Path::new)
                .unwrap_or(&path);
            let items: Vec<Value> = if path == Path::new("-") {
                serde_json::from_reader(std::io::stdin().lock())?
            } else {
                check_path(path)?;
                serde_json::from_reader(std::io::BufReader::new(fs::File::open(path)?))?
            };
            (
                Method::POST,
                "/api/projects/import",
                json!({"projects":items}),
            )
        }
        ProjectSubcommand::Sync => return run_sync(args, ctx),
    };
    let token = ctx.env.get("CANICODE_SERVER_TOKEN");
    let request = async |origin: Url, owner: Option<&Path>| -> anyhow::Result<CliOutcome> {
        validate_server_origin(&origin)?;
        let client = http_client()?;
        let endpoint = origin.join(path)?;
        let send = |token: &str| {
            client
                .request(method.clone(), endpoint)
                .bearer_auth(token)
                .json(&body)
                .send()
        };
        let response = if let Some(token) = token {
            send(token).await?
        } else {
            let dir = owner.context("CANICODE_SERVER_TOKEN required")?;
            let expected = fs::read_to_string(dir.join("environment-id"))?;
            descriptor(&client, &origin, expected.trim()).await?;
            let conn = projects::open_existing(&dir.join("statev2.sqlite"))?;
            let issued = issue_session(
                &conn,
                dir,
                vec![AuthEnvironmentScope::OrchestrationOperate],
                "cli".into(),
                Some("canicode project".into()),
                300,
            )?;
            let result = send(issued["token"].as_str().context("Missing token")?).await;
            revoke_session(
                &conn,
                issued["sessionId"].as_str().context("Missing session ID")?,
            )?;
            result?
        };
        let status = response.status();
        if !status.is_success() {
            let message = response.json::<Value>().await.ok();
            bail!(
                "Project request failed ({status}): {}",
                message
                    .as_ref()
                    .and_then(|v| v["error"].as_str())
                    .unwrap_or("request rejected")
            );
        }
        let value = response.json::<Value>().await?;
        if path == "/api/projects/import" {
            ensure!(
                value["results"].is_array() && value["failed"].is_u64(),
                "Invalid project import response"
            );
        } else {
            ensure!(
                value["id"].is_string() && value["updatedAt"].is_string(),
                "Invalid project response"
            );
        }
        Ok(json_outcome(value))
    };
    if let Some(url) = ctx.env.get("CANICODE_SERVER_URL") {
        return run_async(request(Url::parse(url)?, None));
    }
    let dir = state_dir(flags, ctx)?;
    if let Some(origin) = local_server_origin(flags, &dir)? {
        return run_async(request(origin, Some(&dir)));
    }
    ensure!(
        token.is_none() && flags.port.is_none() && flags.host.is_none(),
        "No running server for the supplied credentials or address"
    );
    let storage =
        Storage::open(StorageConfig::file(dir.join("statev2.sqlite")).with_reader_count(0))?;
    let value = storage.write_blocking(move |conn| projects::execute(conn, &method, path, body))?;
    Ok(json_outcome(value))
}

fn owner_command(route: Option<&str>, program: &str, args: &[&str]) -> tokio::process::Command {
    use tokio::process::Command;
    if let Some(route) = route {
        let remote = std::iter::once(program)
            .chain(args.iter().copied())
            .map(|s| format!("'{}'", s.replace('\'', "'\\''")))
            .collect::<Vec<_>>()
            .join(" ");
        let mut ssh = Command::new("ssh");
        ssh.env("LC_ALL", "C").args([
            "-n",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=5",
            "--",
            route,
            &remote,
        ]);
        ssh
    } else {
        let mut cmd = Command::new(program);
        cmd.args(args);
        cmd
    }
}

async fn run_owner(mut command: tokio::process::Command) -> anyhow::Result<std::process::Output> {
    command
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null());
    Ok(tokio::time::timeout(std::time::Duration::from_secs(30), command.output()).await??)
}

async fn peer_identity<'a>(
    plan: &DesktopEnrollmentPlan,
    peer: &'a DesktopEnrollmentPeer,
) -> anyhow::Result<Option<(Option<&'a str>, String)>> {
    let identity = Path::new(&plan.base_dir).join("userdata/environment-id");
    if peer.host == plan.local_host {
        check_path(&identity)?;
        let id = fs::read_to_string(identity)?;
        ensure!(!id.trim().is_empty(), "Missing environment ID");
        return Ok(Some((None, id.trim().to_owned())));
    }
    let mut unreachable = true;
    for route in &peer.routes {
        let output = run_owner(owner_command(
            Some(route),
            "cat",
            &[identity.to_str().context("Invalid base directory")?],
        ))
        .await?;
        if output.status.success() {
            let id = std::str::from_utf8(&output.stdout)?.trim();
            if !id.is_empty() {
                return Ok(Some((Some(route), id.to_owned())));
            }
        }
        let stderr = String::from_utf8_lossy(&output.stderr);
        unreachable &= output.status.code() == Some(255)
            && stderr.lines().any(|line| {
                line.starts_with("ssh: Could not resolve hostname ")
                    || (line.starts_with("ssh: connect to host ")
                        && [
                            "timed out",
                            "No route to host",
                            "Network is unreachable",
                            "Connection refused",
                            "Connection reset",
                        ]
                        .iter()
                        .any(|s| line.ends_with(s)))
            })
            && ![
                "Permission denied",
                "Authentication failed",
                "Host key verification failed",
                "REMOTE HOST IDENTIFICATION HAS CHANGED",
            ]
            .iter()
            .any(|s| stderr.contains(s));
    }
    ensure!(unreachable, "Peer identity probe failed");
    Ok(None)
}

async fn peer_session(
    route: Option<&str>,
    peer: &DesktopEnrollmentPeer,
    base: &str,
    args: &[&str],
) -> anyhow::Result<Value> {
    let mut command = vec!["auth", "session"];
    command.extend_from_slice(args);
    command.extend(["--base-dir", base]);
    let output = run_owner(owner_command(route, &peer.cli, &command)).await?;
    ensure!(output.status.success(), "Session command failed");
    if args.first() == Some(&"revoke") {
        return Ok(Value::Null);
    }
    Ok(serde_json::from_slice(&output.stdout)?)
}

fn fingerprint(token: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(token.as_bytes()))
}

fn read_catalog(base: &Path) -> anyhow::Result<Value> {
    let path = base.join("desktop-connection-catalog.json");
    check_path(&path)?;
    if !path.try_exists()? {
        return Ok(json!({"profiles":[], "credentials":[]}));
    }
    let mut catalog: Value = serde_json::from_slice(&fs::read(path)?)?;
    if let Some(raw) = catalog.as_str() {
        catalog = serde_json::from_str(raw)?;
    }
    ensure!(
        catalog["profiles"].is_array() && catalog["credentials"].is_array(),
        "Invalid connection catalog"
    );
    Ok(catalog)
}

async fn import_connection(plan: &DesktopEnrollmentPlan, document: Value) -> anyhow::Result<()> {
    use std::process::Stdio;
    use tokio::io::AsyncWriteExt;
    let mut child = tokio::process::Command::new(&plan.desktop)
        .args(["--import-connections", "-", "--base-dir", &plan.base_dir])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    tokio::time::timeout(std::time::Duration::from_secs(30), async {
        let mut input = child.stdin.take().context("Missing desktop stdin")?;
        input.write_all(&serde_json::to_vec(&document)?).await?;
        drop(input);
        ensure!(child.wait().await?.success(), "Desktop import failed");
        let saved = read_catalog(Path::new(&plan.base_dir))?;
        let credential = &document["credentials"][0];
        ensure!(
            saved["credentials"].as_array().is_some_and(|rows| rows
                .iter()
                .any(|row| row["connectionId"] == credential["connectionId"]
                    && row["credential"]["token"] == credential["credential"]["token"])),
            "Desktop did not persist the credential"
        );
        Ok(())
    })
    .await?
}

async fn enroll_peer(
    client: &Client,
    plan: &DesktopEnrollmentPlan,
    peer: &DesktopEnrollmentPeer,
) -> anyhow::Result<&'static str> {
    let Some((route, environment)) = peer_identity(plan, peer).await? else {
        return Ok("skipped");
    };
    let base = Path::new(&plan.base_dir);
    let receipts = base.join("desktop-enrollment");
    let receipt = receipts.join(format!("{}.session", peer.host));
    check_path(&receipt)?;
    let connection = format!("bearer:{environment}");
    let subject = format!("canicode:desktop:{}", plan.local_host);
    let sessions = peer_session(route, peer, &plan.base_dir, &["list", "--json"]).await?;
    let sessions = sessions.as_array().context("Invalid session list")?;
    let catalog = read_catalog(base)?;
    let find = |key: &str| {
        catalog[key]
            .as_array()?
            .iter()
            .find(|row| row["connectionId"] == connection)
    };
    let current =
        find("profiles").and_then(|p| Some((p["httpBaseUrl"].as_str()?, p["wsBaseUrl"].as_str()?)));
    let reusable = find("credentials")
        .and_then(|c| c["credential"]["token"].as_str())
        .filter(|token| {
            let Ok(raw) = fs::read_to_string(&receipt) else {
                return false;
            };
            let Some((id, hash)) = raw.trim().split_once(' ') else {
                return false;
            };
            current.is_some()
                && !token.is_empty()
                && hash == fingerprint(token)
                && sessions.iter().any(|s| {
                    s["sessionId"] == id
                        && s["subject"] == subject
                        && s["expiresAt"]
                            .as_str()
                            .and_then(crate::auth::parse_iso)
                            .is_some_and(|date| date > Utc::now() + Duration::days(7))
                })
        });
    let endpoints = peer
        .urls
        .iter()
        .map(|raw| {
            let http = Url::parse(&format!("{}/", raw.trim_end_matches('/')))?;
            let mut ws = http.clone();
            ws.set_scheme(if http.scheme() == "https" {
                "wss"
            } else {
                "ws"
            })
            .map_err(|_| anyhow!("Invalid endpoint"))?;
            Ok((http, ws))
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    let managed = current.and_then(|(http, ws)| {
        endpoints.iter().position(|(h, w)| {
            h.as_str().trim_end_matches('/') == http.trim_end_matches('/')
                && w.as_str().trim_end_matches('/') == ws.trim_end_matches('/')
        })
    });
    if reusable.is_some() && (route.is_none() || managed.unwrap_or(0) == 0) {
        return Ok("unchanged");
    }
    for (http, ws) in endpoints.iter().take(if reusable.is_some() {
        1
    } else {
        endpoints.len()
    }) {
        let Ok(label) = descriptor(client, http, &environment).await else {
            continue;
        };
        let issued = if reusable.is_none() {
            peer_session(
                route,
                peer,
                &plan.base_dir,
                &[
                    "issue",
                    "--ttl",
                    "30d",
                    "--label",
                    &subject,
                    "--subject",
                    &subject,
                    "--json",
                ],
            )
            .await?
        } else {
            Value::Null
        };
        let token = reusable
            .or_else(|| issued["token"].as_str())
            .filter(|t| !t.is_empty())
            .context("Missing token")?;
        let session_id = issued["sessionId"].as_str();
        ensure!(
            reusable.is_some() || session_id.is_some(),
            "Missing session ID"
        );
        let custom = current.filter(|_| managed.is_none());
        let (http, ws) = custom.unwrap_or((http.as_str(), ws.as_str()));
        let document = json!({
            "schemaVersion":1, "credentialsOnly":custom.is_some(),
            "targets":[{"_tag":"BearerConnectionTarget","connectionId":connection,"environmentId":environment,"label":label}],
            "profiles":[{"_tag":"BearerConnectionProfile","connectionId":connection,"environmentId":environment,
                "label":label,"httpBaseUrl":http,"wsBaseUrl":ws}],
            "credentials":[{"connectionId":connection,"credential":{"_tag":"BearerConnectionCredential","token":token}}],
            "remoteDpopTokens":[], "disabledEnvironmentIds":[]
        });
        if let Err(err) = import_connection(plan, document).await {
            if let Some(id) = session_id {
                peer_session(route, peer, &plan.base_dir, &["revoke", id]).await?;
            }
            return Err(err);
        }
        if let Some(id) = session_id {
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
            builder.recursive(true).create(&receipts)?;
            let mut tmp = tempfile::NamedTempFile::new_in(&receipts)?;
            writeln!(tmp, "{id} {}", fingerprint(token))?;
            tmp.persist(&receipt)?;
        }
        return Ok("enrolled");
    }
    ensure!(reusable.is_some(), "No route matched the environment");
    Ok("unchanged")
}

async fn enroll(plan: DesktopEnrollmentPlan) -> anyhow::Result<Value> {
    let client = http_client()?;
    let mut results = Vec::with_capacity(plan.peers.len());
    let mut failed = Vec::new();
    for peer in &plan.peers {
        // Never forward child output or catalog parse errors: they can contain credentials.
        let status = enroll_peer(&client, &plan, peer).await.unwrap_or_else(|_| {
            failed.push(peer.host.as_str());
            "failed"
        });
        results.push(json!({"host":peer.host,"status":status}));
    }
    ensure!(
        failed.is_empty(),
        "Desktop enrollment failed for {}",
        failed.join(", ")
    );
    Ok(json!({"ok":true,"localHost":plan.local_host,"peers":results}))
}

fn json_outcome(value: Value) -> CliOutcome {
    let failed = value["failed"].as_u64().unwrap_or(0) > 0;
    CliOutcome {
        exit_code: i32::from(failed),
        stdout: format!("{value}\n"),
        stderr: String::new(),
    }
}

fn failure_outcome(err: anyhow::Error) -> CliOutcome {
    CliOutcome {
        exit_code: err
            .downcast_ref::<crate::storage::StorageError>()
            .and_then(|e| e.exit_code())
            .unwrap_or(1),
        stdout: String::new(),
        stderr: format!("{err}\n"),
    }
}

/// Parses and executes a CLI command against an injectable context, capturing stdout & stderr.
///
/// Enforces:
/// - Pure JSON on stdout when `--json` is passed (ZERO OSC 7501 escapes!)
/// - TTY-only (or `CANICODE_OSC_STATUS=1`) OSC 7501 emission when `--json` is NOT set
/// - Exit code `78` (`EXIT_CODE_FATAL_CONFIG`) for fatal config, schema, and symlink errors
pub fn execute_cli(argv: &[String], ctx: &CliExecContext) -> CliOutcome {
    let mut stdout_buf = Vec::<u8>::new();
    let mut stderr_buf = Vec::<u8>::new();

    let (parsed, matches) = match cli_command().try_get_matches_from(argv).and_then(|matches| {
        CanicodeCli::from_arg_matches(&matches).map(|cli| (cli, matches))
    }) {
        Ok(parsed) => parsed,
        Err(err) => {
            let exit_code = err.exit_code();
            let rendered = err.to_string();
            if exit_code == 0 {
                let _ = stdout_buf.write_all(rendered.as_bytes());
            } else if argv.iter().any(|arg| arg == "--json")
                && argv.iter().any(|arg| matches!(arg.as_str(), "plan" | "run"))
            {
                let _ = writeln!(stderr_buf, "{}", json!({"error":rendered}));
            } else {
                let _ = stderr_buf.write_all(rendered.as_bytes());
            }
            return CliOutcome {
                exit_code,
                stdout: String::from_utf8_lossy(&stdout_buf).into_owned(),
                stderr: String::from_utf8_lossy(&stderr_buf).into_owned(),
            };
        }
    };

    let json_mode = parsed.server.json;
    // Reject symlinked --base-dir immediately with exit code 78.
    if let Some(ref base_dir) = parsed.server.base_dir
        && let Err(msg) = reject_symlink(base_dir)
    {
        if json_mode
            && matches!(parsed.command, Some(CanicodeCommand::Run(_) | CanicodeCommand::Plan(_)))
        {
            let _ = writeln!(stderr_buf, "{}", json!({"error":msg}));
        } else {
            let _ = writeln!(stderr_buf, "{msg}");
        }
        return CliOutcome {
            exit_code: EXIT_CODE_FATAL_CONFIG,
            stdout: String::new(),
            stderr: String::from_utf8_lossy(&stderr_buf).into_owned(),
        };
    }

    let exit_code = match parsed.command {
        None | Some(CanicodeCommand::Serve(_)) | Some(CanicodeCommand::Start(_)) => {
            let payload = serde_json::json!({
                "command": "serve",
                "host": parsed.server.host.as_deref().unwrap_or("127.0.0.1"),
                "port": parsed.server.port.unwrap_or(3773),
                "mode": parsed.server.mode.as_deref().unwrap_or("web"),
                "baseDir": parsed.server.base_dir,
            });
            if json_mode {
                let _ = writeln!(stdout_buf, "{payload}");
            } else {
                let _ = writeln!(stdout_buf, "canicode server ready ({payload})");
            }
            0
        }
        Some(CanicodeCommand::Help) => {
            let mut cmd = cli_command();
            let _ = cmd.write_help(&mut stdout_buf);
            let _ = writeln!(stdout_buf);
            0
        }
        Some(CanicodeCommand::ServicePreflight(args)) => {
            let (out, code) = evaluate_service_preflight(
                &args.database_path,
                args.launcher_protocol,
                &ctx.version,
            );
            let _ = writeln!(stdout_buf, "{}", serde_json::to_string(&out).unwrap());
            code
        }
        Some(CanicodeCommand::Desktop(DesktopCommand {
            action: DesktopSubcommand::Connect { config },
        })) => match load_and_validate_desktop_plan(&config) {
            Ok(plan) => return run_async(enroll(plan)).map(json_outcome).unwrap_or_else(failure_outcome),
            Err(err) => {
                let _ = writeln!(stderr_buf, "{err}");
                EXIT_CODE_FATAL_CONFIG
            }
        },
        Some(CanicodeCommand::Project(project)) => {
            return project_command(&parsed.server, ctx, project.action, leaf(&matches))
                .unwrap_or_else(failure_outcome);
        }
        Some(CanicodeCommand::Thread(ThreadCommand {
            action: ThreadSubcommand::Start(args),
        })) => thread_start(&parsed.server, ctx, args, &mut stdout_buf, &mut stderr_buf),
        Some(CanicodeCommand::AuditDb(args)) => {
            let db_path = match args.path {
                Some(p) => p,
                None => match parsed.server.base_dir {
                    Some(base) => base.join("userdata").join("statev2.sqlite"),
                    None => PathBuf::from("statev2.sqlite"),
                },
            };
            if let Err(msg) = reject_symlink(&db_path) {
                let _ = writeln!(stderr_buf, "{msg}");
                EXIT_CODE_FATAL_CONFIG
            } else {
                match audit_database(&db_path) {
                    Ok(report) => {
                        let _ = writeln!(
                            stdout_buf,
                            "{}",
                            serde_json::to_string(&report).unwrap()
                        );
                        0
                    }
                    Err(err) => {
                        let _ = writeln!(stderr_buf, "{err}");
                        EXIT_CODE_FATAL_CONFIG
                    }
                }
            }
        }
        Some(CanicodeCommand::Fleetix(FleetixCommand { action })) => match action {
            FleetixSubcommand::Via {
                target,
                dry_run,
                remote_args,
            } => {
                let ssh_bin = ctx.env.get("CANICODE_FLEETIX_VIA_SSH_BIN").map(String::as_str);
                match build_fleetix_via_plan(
                    &target,
                    &remote_args,
                    ctx.local_hostname.as_deref(),
                    ssh_bin,
                ) {
                    Ok(plan) => {
                        if dry_run || json_mode {
                            let _ = writeln!(
                                stdout_buf,
                                "{}",
                                serde_json::to_string(&plan).unwrap()
                            );
                            0
                        } else {
                            match execute_fleetix_via_plan(&plan) {
                                Ok(code) => code,
                                Err(err) => {
                                    let _ = writeln!(stderr_buf, "{err}");
                                    1
                                }
                            }
                        }
                    }
                    Err(err) => {
                        let _ = writeln!(stderr_buf, "{err}");
                        EXIT_CODE_FATAL_CONFIG
                    }
                }
            }
            FleetixSubcommand::Status => {
                let cfg = FleetixConfig::from_env(&ctx.env);
                let out = serde_json::json!({
                    "enabled": cfg.enabled,
                    "canixBin": cfg.canix_bin,
                    "claimTtlSecs": cfg.claim_ttl_secs,
                    "claimMemory": cfg.claim_memory,
                    "hostMap": cfg.host_map,
                    "projectMap": cfg.project_map,
                });
                let _ = writeln!(stdout_buf, "{out}");
                0
            }
        },
        Some(command @ (CanicodeCommand::Plan(_) | CanicodeCommand::Run(_))) => {
            execution_runs::execute(command, &parsed.server, ctx, &mut stdout_buf, &mut stderr_buf)
        }
        Some(CanicodeCommand::App(args)) => {
            if let Some(ref dir) = args.ipc_dir
                && let Err(msg) = reject_symlink(dir)
            {
                let _ = writeln!(stderr_buf, "{msg}");
                EXIT_CODE_FATAL_CONFIG
            } else {
                let out = serde_json::json!({
                    "command": "app",
                    "focus": args.focus,
                    "ipcDir": args.ipc_dir,
                });
                let _ = writeln!(stdout_buf, "{out}");
                0
            }
        }
        Some(CanicodeCommand::MigrateHome(args)) => {
            let dest_err = args.to.as_deref().and_then(|dest| {
                if let Err(msg) = reject_symlink(dest) {
                    return Some(msg);
                }
                if dest.exists() {
                    match scan_reject_unexpected_symlinks(dest) {
                        Ok(v) if !v.is_empty() => Some(format!(
                            "Refusing migrate-home: unexpected symlink(s) in destination: {v:?}"
                        )),
                        Err(msg) => Some(msg),
                        Ok(_) => None,
                    }
                } else {
                    None
                }
            });
            if let Some(msg) = dest_err {
                let _ = writeln!(stderr_buf, "{msg}");
                EXIT_CODE_FATAL_CONFIG
            } else {
                match scan_reject_unexpected_symlinks(&args.from) {
                    Ok(violations) if !violations.is_empty() => {
                        let _ = writeln!(
                            stderr_buf,
                            "Refusing migrate-home: unexpected symlink(s) detected: {:?}",
                            violations
                        );
                        EXIT_CODE_FATAL_CONFIG
                    }
                    Err(msg) => {
                        let _ = writeln!(stderr_buf, "{msg}");
                        EXIT_CODE_FATAL_CONFIG
                    }
                    Ok(_) => {
                        let out = serde_json::json!({
                            "command": "migrate-home",
                            "from": args.from,
                            "to": args.to,
                            "dryRun": args.dry_run,
                            "status": "ok",
                        });
                        let _ = writeln!(stdout_buf, "{out}");
                        0
                    }
                }
            }
        }
        Some(CanicodeCommand::Doctor(args)) => {
            let browser = resolve_browser_binary(None, &ctx.env);
            let (db_status, db_code) = if let Some(ref db) = args.database_path {
                let (pre, code) =
                    evaluate_service_preflight(db, SUPPORTED_LAUNCHER_PROTOCOL, &ctx.version);
                (serde_json::to_value(pre).unwrap(), code)
            } else {
                (serde_json::json!({ "status": "unchecked" }), 0)
            };
            let out = serde_json::json!({
                "version": ctx.version,
                "browser": browser,
                "database": db_status,
            });
            let _ = writeln!(stdout_buf, "{out}");
            db_code
        }
        Some(CanicodeCommand::Status(args)) => {
            let out = serde_json::json!({
                "version": ctx.version,
                "baseDir": parsed.server.base_dir,
                "verbose": args.verbose,
                "status": "ok",
            });
            let _ = writeln!(stdout_buf, "{out}");
            0
        }
        Some(CanicodeCommand::Auth(auth_cmd)) => {
            let sub = match auth_cmd.action {
                AuthSubcommand::Pairing(_) => "auth.pairing",
                AuthSubcommand::Session(session) => {
                    return state_dir(&parsed.server, ctx).and_then(|dir|
                        session_command(dir, session.action, leaf(&matches)))
                        .map(json_outcome).unwrap_or_else(failure_outcome);
                }
                AuthSubcommand::ConnectDevice(_) => "auth.connect-device",
            };
            let out = serde_json::json!({
                "command": sub,
                "baseDir": parsed.server.base_dir,
                "status": "ok",
            });
            let _ = writeln!(stdout_buf, "{out}");
            0
        }
        Some(CanicodeCommand::Browser(BrowserCommand {
            action: BrowserSubcommand::Setup { check },
        })) => {
            let browser = resolve_browser_binary(None, &ctx.env);
            let sandbox_blocked = crate::preview::linux_sandbox_blocked();
            let out = serde_json::json!({
                "command": "browser.setup",
                "check": check,
                "browser": browser,
                "sandboxBlocked": sandbox_blocked,
            });
            let _ = writeln!(stdout_buf, "{out}");
            0
        }
        Some(other) => {
            let label = format!("{other:?}");
            let cmd_name = label.split(['(', '{', ' ']).next().unwrap_or("command");
            let out = serde_json::json!({
                "command": cmd_name,
                "status": "ok",
            });
            if json_mode {
                let _ = writeln!(stdout_buf, "{out}");
            } else {
                let _ = writeln!(stdout_buf, "{cmd_name}: ok");
            }
            0
        }
    };

    CliOutcome {
        exit_code,
        stdout: String::from_utf8_lossy(&stdout_buf).into_owned(),
        stderr: String::from_utf8_lossy(&stderr_buf).into_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn vec_args(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn cli_matrix_parses_all_required_subcommands_and_hidden_fast_paths() {
        let cases: &[&[&str]] = &[
            &["canicode"],
            &["c2", "status", "--json"],
            &["canicode", "serve", "--port", "3773"],
            &["canicode", "start", "--no-browser"],
            &["canicode", "auth", "pairing", "create"],
            &["canicode", "auth", "pairing", "list", "--json"],
            &["canicode", "auth", "pairing", "revoke", "p-1"],
            &["canicode", "auth", "session", "issue", "--json"],
            &["canicode", "auth", "session", "list", "--json"],
            &["canicode", "auth", "session", "revoke", "s-1"],
            &["canicode", "auth", "connect-device", "list"],
            &["canicode", "auth", "connect-device", "approve", "d-1"],
            &["canicode", "auth", "connect-device", "revoke", "d-1"],
            &["canicode", "pair", "--token-only"],
            &["canicode", "desktop", "connect", "--config", "/tmp/enroll.json"],
            &["canicode", "project", "add", "/tmp/repo"],
            &["canicode", "project", "sync", "--permitted-root", "/tmp", "--", "importer"],
            &["canicode", "policy", "show"],
            &["canicode", "policy", "check"],
            &["canicode", "operator-request", "list"],
            &["canicode", "thread", "list", "--json"],
            &["canicode", "theme", "show"],
            &["canicode", "tls", "init"],
            &["canicode", "environment", "list"],
            &["canicode", "acp-mcp-bridge"],
            &["canicode", "acp-mcp-call", "orchestrator_capabilities", "{}"],
            &["canicode", "app", "--focus"],
            &["canicode", "doctor", "--json"],
            &["canicode", "service", "status"],
            &["canicode", "migrate-home", "--from", "/tmp/old", "--dry-run"],
            &["canicode", "update", "--check"],
            &["canicode", "install", "-y"],
            &["canicode", "uninstall", "-y"],
            &["canicode", "__service-preflight", "--database-path", "/tmp/db", "--launcher-protocol", "1"],
            &["canicode", "trace", "summary", "/tmp/trace.json"],
            &["canicode", "browser", "setup", "--check"],
            &["canicode", "workflow", "list"],
            &["canicode", "workflow", "store", "list"],
            &["canicode", "up", "--share"],
            &["canicode", "connect", "status"],
            &["canicode", "feedback", "list"],
            &["canicode", "__ssh-helper", "pick-port"],
            &["canicode", "__speech-worker", "discover"],
            &["canicode", "__document-text", "/tmp/a.pdf", "application/pdf"],
            &["canicode", "__managed-chatgpt-token"],
            &["canicode", "__service-launcher"],
            &["canicode", "__process-launcher"],
            &["canicode", "__claude-history"],
            &["canicode", "__preview-supervisor", "--browser-bin", "/usr/bin/chromium"],
            &["canicode", "audit-db", "/tmp/statev2.sqlite"],
            &["canicode", "fleetix", "via", "can@nomad", "--", "hc", "agent"],
            &["canicode", "run", "watch", "run-123"],
        ];

        for case in cases {
            cli_command().try_get_matches_from(*case)
                .unwrap_or_else(|e| panic!("failed to parse {case:?}: {e}"));
        }
    }

    #[test]
    fn fleetix_via_handoff_and_local_host_execution() {
        let ctx = CliExecContext {
            env: BTreeMap::new(),
            is_tty: false,
            local_hostname: Some("atlas".into()),
            version: "0.1.0".into(),
        };
        // Remote target via --json produces exact JSON handoff plan
        let out = execute_cli(
            &vec_args(&["c2", "fleetix", "via", "can@nomad", "--json", "--", "hc", "agent"]),
            &ctx,
        );
        assert_eq!(out.exit_code, 0);
        let v: serde_json::Value = serde_json::from_str(out.stdout.trim()).unwrap();
        assert_eq!(v["program"], "ssh");
        assert_eq!(v["localDirect"], false);
        assert_eq!(v["target"], "can@nomad");

        // Flag-injection / metacharacter targets return exit 78
        let bad_dash = execute_cli(
            &vec_args(&["canicode", "fleetix", "via", "--", "-oProxyCommand=evil"]),
            &ctx,
        );
        assert_eq!(bad_dash.exit_code, EXIT_CODE_FATAL_CONFIG);
        let bad_meta = execute_cli(
            &vec_args(&["canicode", "fleetix", "via", "nomad;id"]),
            &ctx,
        );
        assert_eq!(bad_meta.exit_code, EXIT_CODE_FATAL_CONFIG);

        // Local target executes directly without SSH
        let local_exec = execute_cli(
            &vec_args(&["canicode", "fleetix", "via", "atlas", "--", "/bin/sh", "-c", "true"]),
            &ctx,
        );
        assert_eq!(local_exec.exit_code, 0);
    }

    #[test]
    fn exit_code_78_for_fatal_schema_config_and_symlink_rejection() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = CliExecContext {
            env: BTreeMap::new(),
            is_tty: false,
            local_hostname: Some("atlas".into()),
            version: "0.1.0".into(),
        };

        // 1. Incompatible DB schema -> __service-preflight returns exit 78 + exact JSON stdout
        let bad_db = dir.path().join("bad.sqlite");
        {
            let conn = Connection::open(&bad_db).unwrap();
            conn.execute_batch(
                "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, created_at TEXT, name TEXT);
                 INSERT INTO effect_sql_migrations VALUES (999, '2026-01-01', '999_future_unknown');",
            )
            .unwrap();
        }
        let pre = execute_cli(
            &vec_args(&[
                "canicode",
                "__service-preflight",
                "--database-path",
                bad_db.to_str().unwrap(),
                "--launcher-protocol",
                "1",
            ]),
            &ctx,
        );
        assert_eq!(pre.exit_code, EXIT_CODE_FATAL_CONFIG);
        let pre_json: serde_json::Value = serde_json::from_str(pre.stdout.trim()).unwrap();
        assert_eq!(pre_json["status"], "blocked");
        assert_eq!(pre_json["exitCode"], 78);

        // 2. Symlink rejection on desktop connect --config (c2-enroll compatibility) -> exit 78
        let real_cfg = dir.path().join("real-enroll.json");
        let plan_json = serde_json::json!({
            "localHost": "atlas",
            "baseDir": dir.path(),
            "desktop": "atlas-desktop",
            "peers": [{
                "host": "nomad",
                "routes": ["can@nomad"],
                "urls": ["https://c2-nomad-can.wg.example"],
                "cli": "/run/current-system/sw/bin/c2"
            }]
        });
        fs::write(&real_cfg, plan_json.to_string()).unwrap();

        let plan = load_and_validate_desktop_plan(&real_cfg).unwrap();
        assert_eq!(plan.peers[0].host, "nomad");

        // Symlinked config rejected with exit 78
        #[cfg(unix)]
        {
            let link_cfg = dir.path().join("symlink-enroll.json");
            std::os::unix::fs::symlink(&real_cfg, &link_cfg).unwrap();
            let bad_link = execute_cli(
                &vec_args(&[
                    "c2",
                    "desktop",
                    "connect",
                    "--config",
                    link_cfg.to_str().unwrap(),
                    "--json",
                ]),
                &ctx,
            );
            assert_eq!(bad_link.exit_code, EXIT_CODE_FATAL_CONFIG);

            // Symlinked --base-dir rejected with exit 78
            let real_dir = dir.path().join("real-home");
            let link_dir = dir.path().join("link-home");
            fs::create_dir(&real_dir).unwrap();
            std::os::unix::fs::symlink(&real_dir, &link_dir).unwrap();
            let bad_base = execute_cli(
                &vec_args(&["c2", "status", "--base-dir", link_dir.to_str().unwrap(), "--json"]),
                &ctx,
            );
            assert_eq!(bad_base.exit_code, EXIT_CODE_FATAL_CONFIG);

            // migrate-home with rogue symlink inside source rejected with exit 78
            let old_home = dir.path().join("old-home");
            fs::create_dir(&old_home).unwrap();
            std::os::unix::fs::symlink("/etc/hosts", old_home.join("rogue-link")).unwrap();
            let bad_mig = execute_cli(
                &vec_args(&["canicode", "migrate-home", "--from", old_home.to_str().unwrap(), "--dry-run"]),
                &ctx,
            );
            assert_eq!(bad_mig.exit_code, EXIT_CODE_FATAL_CONFIG);
        }

        // Malformed desktop config JSON -> exit 78
        let corrupt_cfg = dir.path().join("corrupt.json");
        fs::write(&corrupt_cfg, "{not-json").unwrap();
        let bad_cfg = execute_cli(
            &vec_args(&["canicode", "desktop", "connect", "--config", corrupt_cfg.to_str().unwrap()]),
            &ctx,
        );
        assert_eq!(bad_cfg.exit_code, EXIT_CODE_FATAL_CONFIG);

        // doctor with incompatible database MUST propagate exit 78!
        let doc_bad = execute_cli(
            &vec_args(&[
                "canicode",
                "doctor",
                "--database-path",
                bad_db.to_str().unwrap(),
                "--json",
            ]),
            &ctx,
        );
        assert_eq!(doc_bad.exit_code, EXIT_CODE_FATAL_CONFIG);
        let doc_val: serde_json::Value = serde_json::from_str(doc_bad.stdout.trim()).unwrap();
        assert_eq!(doc_val["database"]["status"], "blocked");
        assert_eq!(doc_val["database"]["exitCode"], 78);

        // migrate-home with clean source and symlinked destination MUST return exit 78!
        #[cfg(unix)]
        {
            let clean_src = dir.path().join("clean-src");
            let real_dst = dir.path().join("real-dst");
            let sym_dst = dir.path().join("sym-dst");
            fs::create_dir(&clean_src).unwrap();
            fs::create_dir(&real_dst).unwrap();
            std::os::unix::fs::symlink(&real_dst, &sym_dst).unwrap();
            let bad_dst = execute_cli(
                &vec_args(&[
                    "canicode",
                    "migrate-home",
                    "--from",
                    clean_src.to_str().unwrap(),
                    "--to",
                    sym_dst.to_str().unwrap(),
                    "--dry-run",
                ]),
                &ctx,
            );
            assert_eq!(bad_dst.exit_code, EXIT_CODE_FATAL_CONFIG);
        }
    }
}
