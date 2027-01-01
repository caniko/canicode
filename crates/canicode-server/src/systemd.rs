//! Linux systemd socket activation, listener connection gate, `activation.json`,
//! `server.json` runtime state persistence, and 5-minute idle exit + inhibitors.
//!
//! Mirrors:
//! - `apps/server/src/systemdSocket.ts`
//! - `apps/server/src/cli/managedSocket.ts`
//! - `apps/server/src/serverRuntimeState.ts`
//! - `apps/server/src/background/ServerActivity.ts`

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener as StdTcpListener};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use canicode_protocol::auth::{ManagedPolicyClient, ManagedPolicyDocument};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::net::TcpStream;
use tokio::sync::Notify;
use tokio::time::{Instant, sleep_until, timeout};

/// Process exit code matching `SystemdSocketError` (`Runtime.errorExitCode = 78`).
pub const SYSTEMD_SOCKET_EXIT_CODE: i32 = 78;

/// Process exit code matching `SERVER_EXIT_CODE_MANAGED_POLICY` (`77`).
pub const MANAGED_POLICY_EXIT_CODE: i32 = 77;

/// Systemd socket-activation file descriptor number (`SD_LISTEN_FDS_START`).
pub const SYSTEMD_LISTEN_FD: i32 = 3;
/// Maximum buffered incoming connections while server initializes before rejecting excess sockets.
pub const LISTENER_GATE_BACKLOG: usize = 128;

/// Maximum time a parked incoming connection is held before server readiness.
pub const LISTENER_GATE_TIMEOUT: Duration = Duration::from_secs(30);

/// Default idle shutdown timeout for socket-activated servers (5 minutes).
pub const IDLE_EXIT_DURATION: Duration = Duration::from_secs(300);

/// Timeout applied to asynchronous idle-inhibitor probes before failing safe (busy).
pub const IDLE_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// Environment variables consumed and stripped on startup so spawned children never inherit them.
pub const SYSTEMD_SOCKET_ENV_KEYS: [&str; 4] = [
    "CANICODE_SYSTEMD_SOCKET",
    "LISTEN_PID",
    "LISTEN_FDS",
    "LISTEN_FDNAMES",
];

#[derive(Debug, Error)]
pub enum SystemdError {
    #[error("Canicode systemd socket does not match the configured listener (exit code {SYSTEMD_SOCKET_EXIT_CODE}): {reason}")]
    SocketMismatch { reason: String },
    #[error("invalid managed policy at {path} (exit code {MANAGED_POLICY_EXIT_CODE}): {reason}")]
    ManagedPolicy { path: PathBuf, reason: String },
    #[error("invalid activation.json at {path}: {reason}")]
    InvalidActivationHint { path: PathBuf, reason: String },
    #[error("failed to {operation} runtime state at {path}: {source}")]
    RuntimeStateIo {
        operation: &'static str,
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("failed to parse runtime state at {path}: {source}")]
    RuntimeStateDecode {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
}

impl SystemdError {
    pub const fn exit_code(&self) -> Option<i32> {
        match self {
            Self::SocketMismatch { .. } => Some(SYSTEMD_SOCKET_EXIT_CODE),
            Self::ManagedPolicy { .. } => Some(MANAGED_POLICY_EXIT_CODE),
            _ => None,
        }
    }
}

/// Validates and consumes systemd socket activation environment variables, mirroring
/// `apps/server/src/systemdSocket.ts::takeSystemdSocket`.
///
/// Always strips `CANICODE_SYSTEMD_SOCKET`, `LISTEN_PID`, `LISTEN_FDS`, and `LISTEN_FDNAMES`
/// from `env` whenever `CANICODE_SYSTEMD_SOCKET` is present so child processes never inherit them.
pub fn take_systemd_socket(
    env: &mut BTreeMap<String, String>,
    pid: u32,
    platform: &str,
    command: Option<&str>,
) -> Result<Option<i32>, SystemdError> {
    if !env.contains_key("CANICODE_SYSTEMD_SOCKET") {
        return Ok(None);
    }

    let valid = env.get("CANICODE_SYSTEMD_SOCKET").map(String::as_str) == Some("1")
        && platform == "linux"
        && command == Some("serve")
        && env.get("LISTEN_PID").map(String::as_str) == Some(pid.to_string().as_str())
        && env.get("LISTEN_FDS").map(String::as_str) == Some("1")
        && env.get("LISTEN_FDNAMES").map(String::as_str) == Some("canicode")
        && !env.contains_key("T3CODE_BOOTSTRAP_FD");

    strip_systemd_env_map(env);

    if valid {
        Ok(Some(SYSTEMD_LISTEN_FD))
    } else {
        Err(SystemdError::SocketMismatch {
            reason: "invalid socket activation environment or subcommand".to_string(),
        })
    }
}

/// Removes systemd socket activation variables from a mutable environment map.
pub fn strip_systemd_env_map(env: &mut BTreeMap<String, String>) {
    for key in SYSTEMD_SOCKET_ENV_KEYS {
        env.remove(key);
    }
}

/// Strips systemd socket activation variables from a `tokio::process::Command` before spawn.
pub fn strip_systemd_env_from_command(cmd: &mut tokio::process::Command) {
    for key in SYSTEMD_SOCKET_ENV_KEYS {
        cmd.env_remove(key);
    }
}

/// Strips systemd socket activation variables from a `std::process::Command` before spawn.
pub fn strip_systemd_env_from_std_command(cmd: &mut std::process::Command) {
    for key in SYSTEMD_SOCKET_ENV_KEYS {
        cmd.env_remove(key);
    }
}

/// Validates listener configuration and bound address for systemd socket activation:
/// - `bind_host` must be `"0.0.0.0"`
/// - `private_network_only` must be `true`
/// - `has_idle_tracker` must be `true`
/// - listener's `local_addr` must be IPv4 `0.0.0.0:<expected_port>`.
pub fn validate_systemd_listener_addr(
    addr: SocketAddr,
    expected_port: u16,
    bind_host: &str,
    private_network_only: bool,
    has_idle_tracker: bool,
) -> Result<(), SystemdError> {
    if bind_host != "0.0.0.0" || !private_network_only || !has_idle_tracker {
        return Err(SystemdError::SocketMismatch {
            reason: "systemd socket requires bind_host=0.0.0.0, private_network_only=true, and active idle tracker".to_string(),
        });
    }
    if addr.ip() != IpAddr::V4(Ipv4Addr::UNSPECIFIED) || addr.port() != expected_port {
        return Err(SystemdError::SocketMismatch {
            reason: format!(
                "fd 3 bound to {addr}, expected 0.0.0.0:{expected_port}"
            ),
        });
    }
    Ok(())
}

/// Adopts Linux fd 3 as a non-blocking `tokio::net::TcpListener` after verifying it is a valid
/// listening TCP socket bound to `0.0.0.0:<expected_port>`. Returns exit 78 on any mismatch.
#[cfg(target_os = "linux")]
pub fn adopt_systemd_tcp_listener(
    fd: i32,
    expected_port: u16,
    bind_host: &str,
    private_network_only: bool,
    has_idle_tracker: bool,
) -> Result<tokio::net::TcpListener, SystemdError> {
    use std::os::fd::FromRawFd;

    if fd != SYSTEMD_LISTEN_FD {
        return Err(SystemdError::SocketMismatch {
            reason: format!("unexpected systemd listen fd {fd}"),
        });
    }

    // Probe fd validity via F_GETFD before constructing an owned handle.
    let valid_fd = nix::fcntl::fcntl(
        // SAFETY: We only inspect descriptor flags; ownership is not taken yet.
        unsafe { std::os::fd::BorrowedFd::borrow_raw(fd) },
        nix::fcntl::FcntlArg::F_GETFD,
    )
    .is_ok();
    if !valid_fd {
        return Err(SystemdError::SocketMismatch {
            reason: "systemd listen fd 3 is closed or invalid".to_string(),
        });
    }

    // SAFETY: `take_systemd_socket` validated LISTEN_PID == pid, LISTEN_FDS == 1, LISTEN_FDNAMES == canicode,
    // and F_GETFD confirmed fd 3 is open. We take exclusive ownership of fd 3 here.
    let std_listener = unsafe { StdTcpListener::from_raw_fd(fd) };
    let local_addr = std_listener
        .local_addr()
        .map_err(|e| SystemdError::SocketMismatch {
            reason: format!("fd 3 is not a bound TCP socket: {e}"),
        })?;
    validate_systemd_listener_addr(
        local_addr,
        expected_port,
        bind_host,
        private_network_only,
        has_idle_tracker,
    )?;

    std_listener
        .set_nonblocking(true)
        .map_err(|e| SystemdError::SocketMismatch {
            reason: format!("failed to set fd 3 nonblocking: {e}"),
        })?;

    tokio::net::TcpListener::from_std(std_listener).map_err(|e| SystemdError::SocketMismatch {
        reason: format!("failed to register fd 3 with Tokio: {e}"),
    })
}

#[cfg(not(target_os = "linux"))]
pub fn adopt_systemd_tcp_listener(
    _fd: i32,
    _expected_port: u16,
    _bind_host: &str,
    _private_network_only: bool,
    _has_idle_tracker: bool,
) -> Result<tokio::net::TcpListener, SystemdError> {
    Err(SystemdError::SocketMismatch {
        reason: "systemd socket activation is supported on Linux only".to_string(),
    })
}

/// Holds early incoming TCP connections before HTTP/WS handlers are ready, mirroring
/// `apps/server/src/systemdSocket.ts::holdConnections` (128 backlog cap, 30s timeout).
pub struct ListenerGate {
    state: Arc<Mutex<ListenerGateState>>,
    notify: Arc<Notify>,
    backlog_limit: usize,
    hold_timeout: Duration,
}

struct ListenerGateState {
    ready: bool,
    closed: bool,
    pending: usize,
}

impl ListenerGate {
    pub fn new() -> Self {
        Self::with_limits(LISTENER_GATE_BACKLOG, LISTENER_GATE_TIMEOUT)
    }

    pub fn with_limits(backlog_limit: usize, hold_timeout: Duration) -> Self {
        Self {
            state: Arc::new(Mutex::new(ListenerGateState {
                ready: false,
                closed: false,
                pending: 0,
            })),
            notify: Arc::new(Notify::new()),
            backlog_limit,
            hold_timeout,
        }
    }

    pub fn pending_count(&self) -> usize {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).pending
    }

    pub fn is_ready(&self) -> bool {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).ready
    }

    /// Parks `stream` until [`Self::resume`] is called, enforcing the 128-connection backlog
    /// and 30-second hold timeout. Returns `None` if dropped due to overflow, timeout, or close.
    pub async fn gate_connection(&self, stream: TcpStream) -> Option<TcpStream> {
        {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if guard.closed {
                drop(stream);
                return None;
            }
            if guard.ready {
                return Some(stream);
            }
            if guard.pending >= self.backlog_limit {
                drop(stream);
                return None;
            }
            guard.pending += 1;
        }

        let deadline = Instant::now() + self.hold_timeout;
        let outcome = loop {
            let notified = self.notify.notified();
            {
                let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if guard.closed {
                    break false;
                }
                if guard.ready {
                    break true;
                }
            }
            tokio::select! {
                _ = notified => {}
                _ = sleep_until(deadline) => break false,
            }
        };

        {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.pending = guard.pending.saturating_sub(1);
        }

        if outcome {
            Some(stream)
        } else {
            drop(stream);
            None
        }
    }

    /// Marks the server ready and releases all parked connections.
    pub fn resume(&self) {
        {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.ready = true;
        }
        self.notify.notify_waiters();
    }

    /// Closes the gate and drops all parked connections.
    pub fn close(&self) {
        {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.closed = true;
        }
        self.notify.notify_waiters();
    }
}

impl Default for ListenerGate {
    fn default() -> Self {
        Self::new()
    }
}

/// Hint file written to `$XDG_CONFIG_HOME/canicode/activation.json` (or `$HOME/.config/canicode/activation.json`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivationHint {
    pub base_dir: String,
    pub port: u16,
}

impl ActivationHint {
    pub fn default_path() -> Option<PathBuf> {
        let config_root = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| dirs::home_dir().map(|h| h.join(".config")))?;
        Some(config_root.join("canicode").join("activation.json"))
    }

    pub fn validate(&self, path: &Path) -> Result<(), SystemdError> {
        if !Path::new(&self.base_dir).is_absolute() {
            return Err(SystemdError::InvalidActivationHint {
                path: path.to_path_buf(),
                reason: "baseDir must be an absolute path".to_string(),
            });
        }
        if self.port == 0 {
            return Err(SystemdError::InvalidActivationHint {
                path: path.to_path_buf(),
                reason: "port must be in 1..=65535".to_string(),
            });
        }
        Ok(())
    }

    pub fn read(path: &Path) -> Result<Option<Self>, SystemdError> {
        match fs::read_to_string(path) {
            Ok(raw) => {
                let hint: Self = serde_json::from_str(&raw).map_err(|e| {
                    SystemdError::InvalidActivationHint {
                        path: path.to_path_buf(),
                        reason: e.to_string(),
                    }
                })?;
                hint.validate(path)?;
                Ok(Some(hint))
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(source) => Err(SystemdError::RuntimeStateIo {
                operation: "read",
                path: path.to_path_buf(),
                source,
            }),
        }
    }

    pub fn write(&self, path: &Path) -> Result<(), SystemdError> {
        self.validate(path)?;
        let json = serde_json::to_string(self).expect("serialize ActivationHint");
        atomic_write_json(path, &format!("{json}\n"), 0o600)
    }
}

/// Managed policy summary mirrored in `server.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedManagedPolicy {
    pub source: String,
    pub organization: String,
    pub fingerprint: String,
}

/// Default system managed-policy file path matching `packages/shared/src/managedPolicyFile.ts`.
pub fn default_managed_policy_path() -> &'static Path {
    if cfg!(target_os = "macos") {
        Path::new("/Library/Application Support/T3Code/policy.json")
    } else if cfg!(target_os = "windows") {
        Path::new(r"C:\Program Files\T3Code\policy.json")
    } else {
        Path::new("/etc/t3code/policy.json")
    }
}

/// Loads and validates the machine-wide managed policy file, computing the exact 12-hex-char
/// SHA-256 fingerprint matching `apps/server/src/policy/ManagedPolicy.ts::loadedPolicy`.
/// Returns `Ok(None)` when the file does not exist and `Err(SystemdError::ManagedPolicy)` (exit 77)
/// if the file is unreadable, malformed, or contains unknown keys.
pub fn load_managed_policy_bundle(
    path: &Path,
) -> Result<Option<(PersistedManagedPolicy, ManagedPolicyDocument)>, SystemdError> {
    let raw = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(SystemdError::ManagedPolicy {
                path: path.to_path_buf(),
                reason: err.to_string(),
            });
        }
    };
    let doc: ManagedPolicyDocument =
        serde_json::from_str(&raw).map_err(|err| SystemdError::ManagedPolicy {
            path: path.to_path_buf(),
            reason: err.to_string(),
        })?;
    let canonical = serde_json::to_string(&doc).map_err(|err| SystemdError::ManagedPolicy {
        path: path.to_path_buf(),
        reason: err.to_string(),
    })?;
    let digest = hex::encode(Sha256::digest(canonical.as_bytes()));
    let persisted = PersistedManagedPolicy {
        source: path.display().to_string(),
        organization: doc.organization.as_str().to_owned(),
        fingerprint: digest[..12].to_string(),
    };
    Ok(Some((persisted, doc)))
}

pub fn load_persisted_managed_policy(
    path: &Path,
) -> Result<Option<PersistedManagedPolicy>, SystemdError> {
    Ok(load_managed_policy_bundle(path)?.map(|(persisted, _)| persisted))
}

struct KnownManagedDriver {
    kind: &'static str,
    launch_fields: &'static [&'static str],
    bypass_fields: &'static [&'static str],
    home_var: Option<(&'static str, &'static [&'static str])>,
}

const KNOWN_MANAGED_DRIVERS: &[KnownManagedDriver] = &[
    KnownManagedDriver {
        kind: "codex",
        launch_fields: &["binaryPath", "launchArgs", "homePath", "shadowHomePath"],
        bypass_fields: &["setupMode"],
        home_var: Some(("CODEX_HOME", &["homePath", "shadowHomePath"])),
    },
    KnownManagedDriver {
        kind: "claudeAgent",
        launch_fields: &["binaryPath", "launchArgs", "homePath"],
        bypass_fields: &[],
        home_var: Some(("CLAUDE_CONFIG_DIR", &["homePath"])),
    },
    KnownManagedDriver {
        kind: "antigravity",
        launch_fields: &["binaryPath"],
        bypass_fields: &[],
        home_var: None,
    },
    KnownManagedDriver {
        kind: "ohmypi",
        launch_fields: &["binaryPath"],
        bypass_fields: &[],
        home_var: None,
    },
    KnownManagedDriver {
        kind: "opencode",
        launch_fields: &["binaryPath", "serverUrl"],
        bypass_fields: &["serverUrl"],
        home_var: None,
    },
    KnownManagedDriver {
        kind: "pi",
        launch_fields: &["binaryPath", "launchArgs"],
        bypass_fields: &[],
        home_var: None,
    },
    KnownManagedDriver {
        kind: "acpRegistry",
        launch_fields: &["commandPath", "commandArgs"],
        bypass_fields: &[],
        home_var: None,
    },
];

fn env_name_matches(left: &str, right: &str) -> bool {
    if cfg!(windows) {
        left.eq_ignore_ascii_case(right)
    } else {
        left == right
    }
}

fn compute_locked_instance_fields(
    limits: &canicode_protocol::auth::ManagedPolicyLimits,
) -> serde_json::Map<String, serde_json::Value> {
    let mut out = serde_json::Map::new();
    if limits.max_runtime_mode.is_none() && limits.providers.is_none() {
        return out;
    }
    let instances = limits.providers.as_ref().and_then(|p| p.instances.as_ref());
    for driver in KNOWN_MANAGED_DRIVERS {
        let pin = instances.and_then(|map| {
            map.iter()
                .find(|(k, _)| k.as_str() == driver.kind)
                .map(|(_, v)| v)
        });
        let mut fields: Vec<String> = Vec::new();
        let push_unique = |list: &mut Vec<String>, item: String| {
            if !list.contains(&item) {
                list.push(item);
            }
        };
        if limits.max_runtime_mode.is_some() {
            for field in driver.launch_fields {
                push_unique(&mut fields, format!("config.{field}"));
            }
            if pin.is_some() {
                for field in driver.bypass_fields {
                    push_unique(&mut fields, format!("config.{field}"));
                }
            }
            push_unique(&mut fields, "environment".to_owned());
        } else if let Some(pin) = pin
            && pin.locked
        {
            if pin.binary_path.is_some() {
                push_unique(&mut fields, "config.binaryPath".to_owned());
            }
            if pin.launch_args.is_some() {
                push_unique(&mut fields, "config.launchArgs".to_owned());
            }
            for field in driver.bypass_fields {
                push_unique(&mut fields, format!("config.{field}"));
            }
            if let Some((home_var, home_fields)) = driver.home_var
                && pin
                    .environment
                    .as_ref()
                    .is_some_and(|vars| vars.iter().any(|v| env_name_matches(v.name.as_str(), home_var)))
            {
                for field in home_fields {
                    push_unique(&mut fields, format!("config.{field}"));
                }
            }
            if let Some(vars) = &pin.environment {
                for var in vars {
                    push_unique(&mut fields, format!("environment.{}", var.name.as_str()));
                }
            }
        }
        if !fields.is_empty() {
            out.insert(
                driver.kind.to_owned(),
                serde_json::Value::Array(
                    fields.into_iter().map(serde_json::Value::String).collect(),
                ),
            );
        }
    }
    out
}

/// Derives the client-facing `ManagedPolicySummary` JSON for `server.getConfig`,
/// matching `apps/server/src/policy/ManagedPolicy.ts::summarizeLimits`.
pub fn summarize_managed_policy(doc: &ManagedPolicyDocument) -> serde_json::Value {
    let mut locked_settings: Vec<String> = doc
        .settings
        .as_ref()
        .map(|settings| {
            settings
                .iter()
                .filter_map(|(k, v)| v.locked.then_some(k.clone()))
                .collect()
        })
        .unwrap_or_default();
    locked_settings.sort();

    let mut summary = serde_json::Map::new();
    summary.insert(
        "organization".to_owned(),
        serde_json::Value::String(doc.organization.as_str().to_owned()),
    );
    if let Some(support_url) = &doc.support_url {
        summary.insert(
            "supportUrl".to_owned(),
            serde_json::Value::String(support_url.as_str().to_owned()),
        );
    }
    summary.insert(
        "lockedSettings".to_owned(),
        serde_json::Value::Array(
            locked_settings
                .into_iter()
                .map(serde_json::Value::String)
                .collect(),
        ),
    );
    if let Some(limits) = &doc.limits {
        let mut out = serde_json::Map::new();
        if let Some(max_mode) = limits.max_runtime_mode
            && let Ok(v) = serde_json::to_value(max_mode)
        {
            out.insert("maxRuntimeMode".to_owned(), v);
        }
        if let Some(clients) = &limits.clients
            && let Ok(v) = serde_json::to_value(clients)
        {
            out.insert("clients".to_owned(), v);
        }
        let allows_remote = limits
            .clients
            .as_ref()
            .is_none_or(|clients| clients.contains(&ManagedPolicyClient::Remote));
        let allows_connect = limits.connect != Some(false) && allows_remote;
        if !allows_connect {
            out.insert("connect".to_owned(), serde_json::Value::Bool(false));
        }
        if let Some(v) = limits.webhook_tasks {
            out.insert("webhookTasks".to_owned(), serde_json::Value::Bool(v));
        }
        if let Some(v) = limits.telemetry {
            out.insert("telemetry".to_owned(), serde_json::Value::Bool(v));
        }
        if let Some(v) = limits.browser_cookie_import {
            out.insert(
                "browserCookieImport".to_owned(),
                serde_json::Value::Bool(v),
            );
        }
        if let Some(v) = limits.preview_tunnel {
            out.insert("previewTunnel".to_owned(), serde_json::Value::Bool(v));
        }
        if let Some(v) = limits.worktree_layout_commands {
            out.insert(
                "worktreeLayoutCommands".to_owned(),
                serde_json::Value::Bool(v),
            );
        }
        let allowed_drivers = limits
            .providers
            .as_ref()
            .and_then(|p| p.allowed_drivers.as_ref());
        let locked_instance_fields = compute_locked_instance_fields(limits);
        if allowed_drivers.is_some() || !locked_instance_fields.is_empty() {
            let mut p = serde_json::Map::new();
            if let Some(allowed) = allowed_drivers
                && let Ok(v) = serde_json::to_value(allowed)
            {
                p.insert("allowedDrivers".to_owned(), v);
            }
            if !locked_instance_fields.is_empty() {
                p.insert(
                    "lockedInstanceFields".to_owned(),
                    serde_json::Value::Object(locked_instance_fields),
                );
            }
            out.insert("providers".to_owned(), serde_json::Value::Object(p));
        }
        if let Some(updates) = &limits.updates
            && let Ok(mode_val) = serde_json::to_value(updates.mode)
        {
            let mut u = serde_json::Map::new();
            u.insert("mode".to_owned(), mode_val);
            if let Some(allow_nightly) = updates.allow_nightly {
                u.insert(
                    "allowNightly".to_owned(),
                    serde_json::Value::Bool(allow_nightly),
                );
            }
            out.insert("updates".to_owned(), serde_json::Value::Object(u));
        }
        summary.insert("limits".to_owned(), serde_json::Value::Object(out));
    }
    serde_json::Value::Object(summary)
}

/// Resolves the OS hostname matching Node's `os.hostname()`.
pub fn system_hostname() -> String {
    if let Some(name) = sysinfo::System::host_name() {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    #[cfg(target_os = "linux")]
    if let Ok(raw) = fs::read_to_string("/proc/sys/kernel/hostname") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    std::env::var("HOSTNAME")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "localhost".to_owned())
}

/// Atomically publishes `<baseDir>/usage-host-id` (`0600`) via hard-link if absent,
/// mirroring `apps/server/src/usage/UsageService.ts`.
pub fn ensure_usage_host_id(base_dir: &Path, hostname: &str) -> std::io::Result<String> {
    let path = base_dir.join("usage-host-id");
    if let Ok(existing) = fs::read_to_string(&path) {
        let trimmed = existing.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_owned());
        }
    }
    fs::create_dir_all(base_dir)?;
    let tmp = base_dir.join(format!(".usage-host-id.{}.tmp", uuid::Uuid::new_v4()));
    let write_res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(format!("{hostname}\n").as_bytes())?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    let link_res = fs::hard_link(&tmp, &path);
    let _ = fs::remove_file(&tmp);
    match link_res {
        Ok(()) => Ok(hostname.to_owned()),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            let existing = fs::read_to_string(&path)?;
            let trimmed = existing.trim();
            Ok(if trimmed.is_empty() {
                hostname.to_owned()
            } else {
                trimmed.to_owned()
            })
        }
        Err(err) => Err(err),
    }
}

/// Owns `<stateDir>/provider-processes/<instanceId>.json` (`0600`) for this Linux server
/// instance and removes it on graceful shutdown (`apps/server/src/process/providerProcesses.ts`).
pub struct ProviderProcessOwnerGuard {
    record_path: Option<PathBuf>,
}

impl ProviderProcessOwnerGuard {
    pub fn acquire(state_dir: &Path, hostname: &str) -> Result<Self, SystemdError> {
        let dir = state_dir.join("provider-processes");
        crate::storage::bootstrap::ensure_private_state_dir(&dir).map_err(|source| {
            SystemdError::RuntimeStateIo {
                operation: "prepare provider process directory",
                path: dir.clone(),
                source,
            }
        })?;
        #[cfg(not(target_os = "linux"))]
        {
            let _ = hostname;
            return Ok(Self { record_path: None });
        }
        #[cfg(target_os = "linux")]
        {
            let boot_id = fs::read_to_string("/proc/sys/kernel/random/boot_id")
                .map_err(|source| SystemdError::RuntimeStateIo {
                    operation: "read boot_id",
                    path: PathBuf::from("/proc/sys/kernel/random/boot_id"),
                    source,
                })?
                .trim()
                .to_owned();
            let stat = fs::read_to_string("/proc/self/stat").map_err(|source| {
                SystemdError::RuntimeStateIo {
                    operation: "read /proc/self/stat",
                    path: PathBuf::from("/proc/self/stat"),
                    source,
                }
            })?;
            let after_comm = stat.rsplit_once(')').map(|(_, rest)| rest).unwrap_or("");
            let start_ticks = after_comm
                .split_whitespace()
                .nth(19)
                .unwrap_or("0")
                .to_owned();
            let instance_id = uuid::Uuid::new_v4().to_string();
            let record_path = dir.join(format!("{instance_id}.json"));
            let payload = serde_json::json!({
                "version": 1,
                "instanceId": instance_id,
                "hostname": hostname,
                "stateDir": state_dir.to_string_lossy(),
                "owner": {
                    "pid": std::process::id(),
                    "startTime": format!("{boot_id}:{start_ticks}"),
                },
                "processes": [],
            });
            let raw = serde_json::to_string(&payload).expect("serialize provider process owner");
            atomic_write_json(&record_path, &raw, 0o600)?;
            Ok(Self {
                record_path: Some(record_path),
            })
        }
    }

    pub fn record_path(&self) -> Option<&Path> {
        self.record_path.as_deref()
    }

    pub fn clear(&mut self) {
        if let Some(path) = self.record_path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

impl Drop for ProviderProcessOwnerGuard {
    fn drop(&mut self) {
        self.clear();
    }
}
/// Runtime state persisted to `<stateDir>/server.json` while a server owns the state directory.
/// Matches `apps/server/src/serverRuntimeState.ts::PersistedServerRuntimeState`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedServerRuntimeState {
    pub version: u32,
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_network_only: Option<bool>,
    pub port: u16,
    pub origin: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wg_interface: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tls_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev_url: Option<String>,
    pub started_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_managed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_policy: Option<Option<PersistedManagedPolicy>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
}

impl PersistedServerRuntimeState {
    pub fn new(
        host: Option<String>,
        port: u16,
        private_network_only: bool,
        server_version: String,
        owner_id: String,
        managed_policy: Option<Option<PersistedManagedPolicy>>,
    ) -> Self {
        let origin_host = match host.as_deref() {
            Some(h) if !h.is_empty() && h != "0.0.0.0" && h != "::" && h != "[::]" => {
                if h.contains(':') && !h.starts_with('[') {
                    format!("[{h}]")
                } else {
                    h.to_string()
                }
            }
            _ => "127.0.0.1".to_string(),
        };
        Self {
            version: 1,
            pid: std::process::id(),
            host,
            private_network_only: private_network_only.then_some(true),
            port,
            origin: format!("http://{origin_host}:{port}"),
            edge_url: None,
            wg_interface: None,
            tls_enabled: None,
            dev_url: None,
            started_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            service_managed: None,
            server_version: Some(server_version),
            managed_policy,
            owner_id: Some(owner_id),
        }
    }

    pub fn persist(&self, path: &Path) -> Result<(), SystemdError> {
        let json = serde_json::to_string(self).expect("serialize PersistedServerRuntimeState");
        atomic_write_json(path, &format!("{json}\n"), 0o600)
    }

    pub fn read(path: &Path) -> Result<Option<Self>, SystemdError> {
        let raw = match fs::read_to_string(path) {
            Ok(s) => s,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(source) => {
                return Err(SystemdError::RuntimeStateIo {
                    operation: "read",
                    path: path.to_path_buf(),
                    source,
                });
            }
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        let parsed: Self =
            serde_json::from_str(trimmed).map_err(|source| SystemdError::RuntimeStateDecode {
                path: path.to_path_buf(),
                source,
            })?;
        Ok(Some(parsed))
    }

    pub fn clear(path: &Path) -> Result<(), SystemdError> {
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(source) => Err(SystemdError::RuntimeStateIo {
                operation: "clear",
                path: path.to_path_buf(),
                source,
            }),
        }
    }
}

/// Checks whether a PID is alive (`kill(pid, 0)` on Unix; `EPERM` still means alive).
#[cfg(unix)]
pub fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let Ok(raw) = i32::try_from(pid) else {
        return false;
    };
    match nix::sys::signal::kill(nix::unistd::Pid::from_raw(raw), None) {
        Ok(()) => true,
        Err(nix::errno::Errno::EPERM) => true,
        Err(_) => false,
    }
}

#[cfg(not(unix))]
pub fn is_process_alive(pid: u32) -> bool {
    pid > 0
}

fn atomic_write_json(path: &Path, contents: &str, mode: u32) -> Result<(), SystemdError> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|source| SystemdError::RuntimeStateIo {
            operation: "create_dir_all",
            path: path.to_path_buf(),
            source,
        })?;
    }
    let tmp_name = format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("runtime"),
        uuid::Uuid::new_v4()
    );
    let tmp_path = path.with_file_name(tmp_name);

    let write_res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(mode);
        }
        #[cfg(not(unix))]
        let _ = mode;
        let mut file = opts.open(&tmp_path)?;
        file.write_all(contents.as_bytes())?;
        file.sync_all()?;
        fs::rename(&tmp_path, path)?;
        Ok(())
    })();

    if let Err(source) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(SystemdError::RuntimeStateIo {
            operation: "persist",
            path: path.to_path_buf(),
            source,
        });
    }
    Ok(())
}

/// Async idle-inhibitor probe callback returning `Ok(true)` when work is active.
pub type IdleProbeFn =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Result<bool, String>> + Send>> + Send + Sync>;

/// Socket-activated 5-minute idle exit controller with connection/work guards and dynamic probes.
/// Mirrors `apps/server/src/background/ServerActivity.ts`.
#[derive(Clone)]
pub struct IdleController {
    inner: Arc<IdleInner>,
}

struct IdleInner {
    idle_duration: Duration,
    probe_timeout: Duration,
    state: Mutex<IdleState>,
    probes: Mutex<HashMap<u64, IdleProbeFn>>,
    next_probe_id: AtomicU64,
    stopping: AtomicBool,
    drained: Notify,
}

struct IdleState {
    generation: u64,
    active: usize,
    maintenance_passes: usize,
    deadline: Instant,
}

/// RAII lease inhibiting idle exit until dropped.
pub struct ActivityLease {
    inner: Arc<IdleInner>,
    maintenance: bool,
}

impl Drop for ActivityLease {
    fn drop(&mut self) {
        let notify = {
            let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            state.generation = state.generation.wrapping_add(1);
            if self.maintenance {
                state.maintenance_passes = state.maintenance_passes.saturating_sub(1);
            } else {
                state.active = state.active.saturating_sub(1);
                if state.active == 0 {
                    state.deadline = Instant::now() + self.inner.idle_duration;
                }
            }
            state.active == 0 && state.maintenance_passes == 0
        };
        if notify {
            self.inner.drained.notify_waiters();
        }
    }
}

/// RAII registration for a dynamic idle-inhibitor probe.
pub struct ProbeRegistration {
    inner: Arc<IdleInner>,
    id: u64,
}

impl Drop for ProbeRegistration {
    fn drop(&mut self) {
        {
            let mut probes = self.inner.probes.lock().unwrap_or_else(|e| e.into_inner());
            probes.remove(&self.id);
        }
        let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        state.generation = state.generation.wrapping_add(1);
    }
}

impl IdleController {
    pub fn new() -> Self {
        Self::with_timeouts(IDLE_EXIT_DURATION, IDLE_PROBE_TIMEOUT)
    }

    pub fn with_timeouts(idle_duration: Duration, probe_timeout: Duration) -> Self {
        Self {
            inner: Arc::new(IdleInner {
                idle_duration,
                probe_timeout,
                state: Mutex::new(IdleState {
                    generation: 0,
                    active: 0,
                    maintenance_passes: 0,
                    deadline: Instant::now() + idle_duration,
                }),
                probes: Mutex::new(HashMap::new()),
                next_probe_id: AtomicU64::new(1),
                stopping: AtomicBool::new(false),
                drained: Notify::new(),
            }),
        }
    }

    pub fn is_stopping(&self) -> bool {
        self.inner.stopping.load(Ordering::Acquire)
    }

    pub fn active_count(&self) -> usize {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active
    }

    /// Acquires a foreground activity lease (e.g. HTTP connection, WS session, provider turn).
    pub fn acquire(&self) -> ActivityLease {
        {
            let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            state.generation = state.generation.wrapping_add(1);
            state.active += 1;
        }
        ActivityLease {
            inner: Arc::clone(&self.inner),
            maintenance: false,
        }
    }

    /// Acquires a background maintenance lease; returns `None` once shutdown has started
    /// so new polling passes fence cleanly without blocking graceful shutdown.
    pub fn acquire_maintenance(&self) -> Option<ActivityLease> {
        if self.is_stopping() {
            return None;
        }
        {
            let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if self.is_stopping() {
                return None;
            }
            state.generation = state.generation.wrapping_add(1);
            state.maintenance_passes += 1;
        }
        Some(ActivityLease {
            inner: Arc::clone(&self.inner),
            maintenance: true,
        })
    }

    /// Registers a dynamic inhibitor probe (e.g. durable SQLite work, active subagents/devices).
    pub fn register_probe(&self, probe: IdleProbeFn) -> ProbeRegistration {
        let id = self.inner.next_probe_id.fetch_add(1, Ordering::Relaxed);
        {
            let mut probes = self.inner.probes.lock().unwrap_or_else(|e| e.into_inner());
            probes.insert(id, probe);
        }
        {
            let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            state.generation = state.generation.wrapping_add(1);
        }
        ProbeRegistration {
            inner: Arc::clone(&self.inner),
            id,
        }
    }

    /// Registers the canonical SQLite durable-work probe matching `ServerActivity.ts::layerDurableWork`.
    pub fn register_durable_sqlite_probe(
        &self,
        storage: crate::storage::Storage,
    ) -> ProbeRegistration {
        let probe: IdleProbeFn = Arc::new(move || {
            let storage = storage.clone();
            Box::pin(async move {
                storage
                    .read(|conn| {
                        let busy: i64 = conn.query_row(
                            "SELECT (
                              EXISTS (SELECT 1 FROM scheduled_tasks WHERE enabled = 1 OR last_run_status = 'running'
                                      OR pending_outcome_message_id IS NOT NULL)
                              OR EXISTS (SELECT 1 FROM scheduled_task_webhook_pending)
                              OR EXISTS (SELECT 1 FROM autopilot_shift WHERE json_extract(payload_json, '$.snapshot.status') <> 'finished')
                              OR EXISTS (SELECT 1 FROM workflow_runs WHERE ended_at IS NULL)
                              OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
                                         WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting'))
                              OR EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox WHERE status IN ('pending', 'running'))
                              OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests WHERE status = 'pending')
                              OR EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_threads
                                         WHERE json_array_length(payload_json, '$.pendingBackgroundTasks') > 0)
                              OR EXISTS (SELECT 1 FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
                                         AND json_extract(payload_json, '$.handoff.state') IN ('pending', 'departing'))
                            ) AS busy",
                            [],
                            |r| r.get(0),
                        )?;
                        Ok::<_, crate::storage::StorageError>(busy != 0)
                    })
                    .await
                    .map_err(|e| e.to_string())
            })
        });
        self.register_probe(probe)
    }

    /// Waits until the server has been continuously idle for `idle_duration` with all probes
    /// reporting not-busy and zero activity races during probing, then sets `stopping = true`
    /// and invokes `on_idle`.
    pub async fn await_idle<F>(&self, on_idle: F)
    where
        F: FnOnce(),
    {
        {
            let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            state.deadline = Instant::now() + self.inner.idle_duration;
        }

        loop {
            let (busy_now, deadline, snapshot_gen) = {
                let state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                (
                    state.active > 0 || state.maintenance_passes > 0,
                    state.deadline,
                    state.generation,
                )
            };

            if busy_now {
                let notified = self.inner.drained.notified();
                // Re-check after registering waiter to avoid missed wakeups.
                let still_busy = {
                    let state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                    state.active > 0 || state.maintenance_passes > 0
                };
                if still_busy {
                    notified.await;
                }
                continue;
            }

            let now = Instant::now();
            if deadline > now {
                sleep_until(deadline).await;
                continue;
            }

            let probes: Vec<IdleProbeFn> = {
                let guard = self.inner.probes.lock().unwrap_or_else(|e| e.into_inner());
                guard.values().cloned().collect()
            };

            let probe_busy = timeout(self.inner.probe_timeout, async {
                for probe in probes {
                    match probe().await {
                        Ok(true) => return true,
                        Ok(false) => {}
                        Err(_) => return true, // fail safe: keep active when probe errors
                    }
                }
                false
            })
            .await
            .unwrap_or(true); // fail safe on probe timeout

            let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.generation != snapshot_gen || state.active > 0 || state.maintenance_passes > 0
            {
                continue;
            }
            if probe_busy {
                state.deadline = Instant::now() + self.inner.idle_duration;
                continue;
            }

            self.inner.stopping.store(true, Ordering::Release);
            drop(state);
            on_idle();
            return;
        }
    }
}

impl Default for IdleController {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use tempfile::TempDir;
    use tokio::net::TcpListener;

    fn valid_env(pid: u32) -> BTreeMap<String, String> {
        BTreeMap::from([
            ("CANICODE_SYSTEMD_SOCKET".to_string(), "1".to_string()),
            ("LISTEN_PID".to_string(), pid.to_string()),
            ("LISTEN_FDS".to_string(), "1".to_string()),
            ("LISTEN_FDNAMES".to_string(), "canicode".to_string()),
            ("UNRELATED".to_string(), "keep".to_string()),
        ])
    }

    #[test]
    fn take_systemd_socket_accepts_valid_and_strips_env_always() {
        let mut env = valid_env(1234);
        assert_eq!(
            take_systemd_socket(&mut env, 1234, "linux", Some("serve")).unwrap(),
            Some(3)
        );
        for key in SYSTEMD_SOCKET_ENV_KEYS {
            assert!(!env.contains_key(key), "env leaked {key}");
        }
        assert_eq!(env.get("UNRELATED").map(String::as_str), Some("keep"));

        // Absent marker -> Ok(None)
        let mut plain = BTreeMap::new();
        assert_eq!(
            take_systemd_socket(&mut plain, 1234, "linux", Some("serve")).unwrap(),
            None
        );
    }

    #[test]
    fn take_systemd_socket_rejects_mismatches_with_exit_78_and_strips_env() {
        let cases: Vec<(&str, &str, Option<&str>, Vec<(&str, Option<&str>)>)> = vec![
            ("wrong flag", "linux", Some("serve"), vec![("CANICODE_SYSTEMD_SOCKET", Some("0"))]),
            ("wrong platform", "darwin", Some("serve"), vec![]),
            ("wrong command", "linux", Some("pair"), vec![]),
            ("wrong pid", "linux", Some("serve"), vec![("LISTEN_PID", Some("9999"))]),
            ("two fds", "linux", Some("serve"), vec![("LISTEN_FDS", Some("2"))]),
            ("wrong fdname", "linux", Some("serve"), vec![("LISTEN_FDNAMES", Some("other"))]),
            ("bootstrap fd set", "linux", Some("serve"), vec![("T3CODE_BOOTSTRAP_FD", Some("4"))]),
        ];

        for (label, platform, cmd, overrides) in cases {
            let mut env = valid_env(1234);
            for (k, v) in overrides {
                match v {
                    Some(val) => {
                        env.insert(k.to_string(), val.to_string());
                    }
                    None => {
                        env.remove(k);
                    }
                }
            }
            let err = take_systemd_socket(&mut env, 1234, platform, cmd)
                .expect_err(&format!("case `{label}` must reject"));
            assert_eq!(err.exit_code(), Some(78), "case `{label}` exit code");
            for key in SYSTEMD_SOCKET_ENV_KEYS {
                assert!(!env.contains_key(key), "case `{label}` leaked {key}");
            }
        }
    }

    #[test]
    fn validate_systemd_listener_addr_rejects_fd3_address_or_port_mismatch_with_exit_78() {
        let ok_addr: SocketAddr = "0.0.0.0:3773".parse().unwrap();
        validate_systemd_listener_addr(ok_addr, 3773, "0.0.0.0", true, true).unwrap();

        let wrong_port: SocketAddr = "0.0.0.0:3774".parse().unwrap();
        assert_eq!(
            validate_systemd_listener_addr(wrong_port, 3773, "0.0.0.0", true, true)
                .unwrap_err()
                .exit_code(),
            Some(78)
        );

        let wrong_ip: SocketAddr = "127.0.0.1:3773".parse().unwrap();
        assert_eq!(
            validate_systemd_listener_addr(wrong_ip, 3773, "0.0.0.0", true, true)
                .unwrap_err()
                .exit_code(),
            Some(78)
        );

        assert_eq!(
            validate_systemd_listener_addr(ok_addr, 3773, "0.0.0.0", false, true)
                .unwrap_err()
                .exit_code(),
            Some(78)
        );

        assert_eq!(
            validate_systemd_listener_addr(ok_addr, 3773, "0.0.0.0", true, false)
                .unwrap_err()
                .exit_code(),
            Some(78)
        );
    }

    #[tokio::test]
    async fn listener_gate_enforces_backlog_timeout_and_resume() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let gate = Arc::new(ListenerGate::with_limits(2, Duration::from_secs(5)));
        let mut handles = Vec::new();
        for _ in 0..3 {
            let client = TcpStream::connect(addr).await.unwrap();
            let (server_stream, _) = listener.accept().await.unwrap();
            let g = Arc::clone(&gate);
            handles.push((
                client,
                tokio::spawn(async move { g.gate_connection(server_stream).await.is_some() }),
            ));
        }

        // Wait briefly for parked tasks to register.
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(gate.pending_count(), 2);

        gate.resume();
        let mut accepted = 0;
        for (_client, handle) in handles {
            if handle.await.unwrap() {
                accepted += 1;
            }
        }
        // Backlog of 2 accepts first two and drops the 3rd overflow connection.
        assert_eq!(accepted, 2);

        // Timeout drops unresumed connection.
        let timeout_gate = ListenerGate::with_limits(128, Duration::from_millis(40));
        let _client = TcpStream::connect(addr).await.unwrap();
        let (server_stream, _) = listener.accept().await.unwrap();
        assert!(timeout_gate.gate_connection(server_stream).await.is_none());
    }

    #[test]
    fn activation_hint_and_server_json_roundtrip() {
        let dir = TempDir::new().unwrap();
        let act_path = dir.path().join("activation.json");
        let hint = ActivationHint {
            base_dir: dir.path().to_string_lossy().into_owned(),
            port: 3773,
        };
        hint.write(&act_path).unwrap();
        assert_eq!(ActivationHint::read(&act_path).unwrap(), Some(hint));

        // Relative baseDir rejected.
        let bad = ActivationHint {
            base_dir: "relative/dir".to_string(),
            port: 3773,
        };
        assert!(bad.write(&act_path).is_err());

        let state_path = dir.path().join("server.json");
        let state = PersistedServerRuntimeState::new(
            Some("127.0.0.1".to_string()),
            3773,
            false,
            "0.1.13".to_string(),
            "owner-1".to_string(),
            None,
        );
        state.persist(&state_path).unwrap();
        let loaded = PersistedServerRuntimeState::read(&state_path)
            .unwrap()
            .unwrap();
        assert_eq!(loaded, state);
        PersistedServerRuntimeState::clear(&state_path).unwrap();
        assert!(PersistedServerRuntimeState::read(&state_path).unwrap().is_none());

        // ManagedPolicy loading: absent -> None, valid -> exact 12-char SHA-256 fingerprint, unknown key -> exit 77.
        let policy_path = dir.path().join("policy.json");
        assert!(load_persisted_managed_policy(&policy_path).unwrap().is_none());
        fs::write(
            &policy_path,
            r#"{"limits":{"telemetry":false},"organization":"Canix","schemaVersion":1}"#,
        )
        .unwrap();
        let summary = load_persisted_managed_policy(&policy_path)
            .unwrap()
            .unwrap();
        assert_eq!(summary.organization, "Canix");
        assert_eq!(summary.fingerprint, "238176534257");

        fs::write(
            &policy_path,
            r#"{"schemaVersion":1,"organization":"Canix","unknownFutureGate":true}"#,
        )
        .unwrap();
        let err = load_persisted_managed_policy(&policy_path).unwrap_err();
        assert_eq!(err.exit_code(), Some(MANAGED_POLICY_EXIT_CODE));
    }
    #[tokio::test]
    async fn idle_controller_honors_active_leases_and_dynamic_inhibitor_probes() {
        let idle = IdleController::with_timeouts(Duration::from_millis(60), Duration::from_secs(1));
        let busy_flag = Arc::new(AtomicBool::new(true));
        let probe_calls = Arc::new(AtomicUsize::new(0));

        let _probe_reg = idle.register_probe({
            let busy_flag = Arc::clone(&busy_flag);
            let probe_calls = Arc::clone(&probe_calls);
            Arc::new(move || {
                let busy = busy_flag.load(Ordering::Acquire);
                probe_calls.fetch_add(1, Ordering::Relaxed);
                Box::pin(async move { Ok(busy) })
            })
        });

        let lease = idle.acquire();
        let closed = Arc::new(AtomicBool::new(false));
        let waiter = tokio::spawn({
            let idle = idle.clone();
            let closed = Arc::clone(&closed);
            async move {
                idle.await_idle(|| {
                    closed.store(true, Ordering::Release);
                })
                .await;
            }
        });

        // Held lease prevents idle exit.
        tokio::time::sleep(Duration::from_millis(90)).await;
        assert!(!closed.load(Ordering::Acquire));

        // Releasing lease lets timer fire, but probe still reports busy -> stays alive.
        drop(lease);
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(!closed.load(Ordering::Acquire));
        assert!(probe_calls.load(Ordering::Relaxed) >= 1);

        // Clearing inhibitor allows idle exit to complete.
        busy_flag.store(false, Ordering::Release);
        tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("idle controller should exit once inhibitors clear")
            .unwrap();
        assert!(closed.load(Ordering::Acquire));
        assert!(idle.is_stopping());
        assert!(idle.acquire_maintenance().is_none());
    }

    #[test]
    fn provider_process_owner_guard_and_usage_host_id_lifecycle() {
        let dir = TempDir::new().unwrap();
        let base_dir = dir.path().join("base");
        let state_dir = base_dir.join("userdata");
        fs::create_dir_all(&state_dir).unwrap();

        let host_id = ensure_usage_host_id(&base_dir, "atlas").unwrap();
        assert_eq!(host_id, "atlas");
        let host_file = base_dir.join("usage-host-id");
        assert_eq!(fs::read_to_string(&host_file).unwrap(), "atlas\n");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&host_file).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }

        let mut guard = ProviderProcessOwnerGuard::acquire(&state_dir, "atlas").unwrap();
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = guard.record_path().expect("linux owner record").to_path_buf();
            assert!(path.is_file());
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
            let doc: serde_json::Value =
                serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
            assert_eq!(doc["version"], 1);
            assert_eq!(doc["hostname"], "atlas");
            assert_eq!(doc["owner"]["pid"], std::process::id());
            let start = doc["owner"]["startTime"].as_str().unwrap();
            assert!(start.split_once(':').is_some_and(|(_, t)| t.parse::<u64>().is_ok()));
            guard.clear();
            assert!(!path.exists());
        }
        #[cfg(not(target_os = "linux"))]
        {
            guard.clear();
        }
    }

    #[test]
    fn summarize_managed_policy_matches_client_contract() {
        let dir = TempDir::new().unwrap();
        let policy_path = dir.path().join("policy.json");
        fs::write(
            &policy_path,
            r#"{"limits":{"telemetry":false},"organization":"Canix","schemaVersion":1}"#,
        )
        .unwrap();
        let (persisted, doc) = load_managed_policy_bundle(&policy_path).unwrap().unwrap();
        assert_eq!(persisted.fingerprint, "238176534257");
        let summary = summarize_managed_policy(&doc);
        assert_eq!(
            summary,
            serde_json::json!({
                "organization": "Canix",
                "lockedSettings": [],
                "limits": { "telemetry": false }
            })
        );
    }

    #[test]
    fn summarize_managed_policy_derives_connect_locked_instance_fields_and_strips_feed_url() {
        let dir = TempDir::new().unwrap();
        let policy_path = dir.path().join("policy-full.json");
        fs::write(
            &policy_path,
            r#"{
                "schemaVersion": 1,
                "organization": "Example Corp",
                "limits": {
                    "clients": ["desktop"],
                    "providers": {
                        "allowedDrivers": ["claudeAgent", "codex"],
                        "instances": {
                            "claudeAgent": {
                                "locked": true,
                                "binaryPath": "/opt/claude/bin/claude",
                                "environment": [
                                    {"name": "CLAUDE_CONFIG_DIR", "value": "/opt/claude-cfg"}
                                ]
                            },
                            "codex": {
                                "locked": false,
                                "launchArgs": "-c model_provider=gateway"
                            }
                        }
                    },
                    "updates": {
                        "mode": "auto",
                        "feedUrl": "https://internal.example.invalid/feed",
                        "allowNightly": false
                    }
                }
            }"#,
        )
        .unwrap();
        let (_, doc) = load_managed_policy_bundle(&policy_path).unwrap().unwrap();
        let summary = summarize_managed_policy(&doc);
        assert_eq!(summary["limits"]["clients"], serde_json::json!(["desktop"]));
        assert_eq!(summary["limits"]["connect"], serde_json::json!(false));
        assert_eq!(
            summary["limits"]["providers"]["allowedDrivers"],
            serde_json::json!(["claudeAgent", "codex"])
        );
        assert_eq!(
            summary["limits"]["providers"]["lockedInstanceFields"],
            serde_json::json!({
                "claudeAgent": [
                    "config.binaryPath",
                    "config.homePath",
                    "environment.CLAUDE_CONFIG_DIR"
                ]
            })
        );
        assert_eq!(
            summary["limits"]["updates"],
            serde_json::json!({ "mode": "auto", "allowNightly": false })
        );
        assert!(summary["limits"]["updates"].get("feedUrl").is_none());

        let ceiling_path = dir.path().join("policy-ceiling.json");
        fs::write(
            &ceiling_path,
            r#"{
                "schemaVersion": 1,
                "organization": "Example Corp",
                "limits": { "maxRuntimeMode": "auto-accept-edits" }
            }"#,
        )
        .unwrap();
        let (_, ceiling_doc) = load_managed_policy_bundle(&ceiling_path).unwrap().unwrap();
        let ceiling_summary = summarize_managed_policy(&ceiling_doc);
        assert_eq!(
            ceiling_summary["limits"]["providers"]["lockedInstanceFields"]["claudeAgent"],
            serde_json::json!([
                "config.binaryPath",
                "config.launchArgs",
                "config.homePath",
                "environment"
            ])
        );
        assert_eq!(
            ceiling_summary["limits"]["providers"]["lockedInstanceFields"]["acpRegistry"],
            serde_json::json!([
                "config.commandPath",
                "config.commandArgs",
                "environment"
            ])
        );
    }
}
