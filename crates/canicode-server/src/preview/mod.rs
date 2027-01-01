//! Leak-proof preview browser containment (Linux + Apple Silicon macOS; zero Windows code).
//!
//! Containment hierarchy:
//! - Linux primary: systemd user-session D-Bus `StartTransientUnit`
//!   (`canicode-preview-<uuid>.service`, `mode=fail`, `Type=exec`, `KillMode=control-group`,
//!   `TimeoutStopSec=5s`, `SendSIGKILL=yes`, `Restart=no`, `CollectMode=inactive-or-failed`,
//!   `StandardInputFileDescriptor` carrying the read end of a CLOEXEC pipe) invoking the
//!   hidden `__preview-supervisor` mode which spawns Chromium with `/dev/null` stdin.
//! - Linux fallback: private PID-1 namespace via `unshare -U -r -p -f` hosting
//!   `__preview-supervisor` as PID 1 so exiting/EOF causes the kernel to `SIGKILL` every
//!   descendant.
//! - Fail closed on Linux if neither systemd user D-Bus nor PID namespace is available.
//! - macOS: pipe-coupled `__preview-supervisor` owning and reaping the Chromium process
//!   group on lifetime-pipe EOF.
//!
//! Zero PID-name sweeps, zero `PR_SET_PDEATHSIG`, zero Chromium parent-death flags, and
//! zero imports from `orchestration/`.

#[cfg(target_os = "linux")]
pub mod dbus;
pub mod host;
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub mod supervisor;

use std::collections::BTreeMap;
use std::fs;
use std::os::fd::OwnedFd;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

#[cfg(target_os = "linux")]
use std::os::fd::AsRawFd;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::os::unix::fs::PermissionsExt;

#[cfg(target_os = "linux")]
pub use dbus::{BusEndpoint, DbusError, SystemdDbusClient, TransientServiceSpec, UnitProcessInfo};
pub use host::{
    BROWSER_SANDBOX_ENV, BrowserHostDiagnostic, NO_SANDBOX_SIGNATURE, PREVIEW_BROWSER_BIN_ENV,
    SETUP_SUBCOMMAND, browser_gpu_args, diagnose_launch_failure, linux_sandbox_blocked,
    resolve_browser_binary, sandbox_disabled,
};
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub use supervisor::{
    PREVIEW_SUPERVISOR_SUBCOMMAND, SupervisorArgs, build_supervisor_argv, parse_supervisor_args,
    run_preview_supervisor,
};

const SYSTEMD_TIMEOUT_STOP_USEC: u64 = 5_000_000;
const DEFAULT_STARTUP_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PreviewContainmentMode {
    LinuxSystemdDbus,
    LinuxPidNamespace,
    MacOsPipeProcessGroup,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ContainmentPreference {
    #[default]
    Auto,
    ForceSystemdDbus,
    ForcePidNamespace,
    ForceUnavailable,
}

#[derive(Debug, Error)]
pub enum PreviewError {
    #[error("preview browser binary not found (set {PREVIEW_BROWSER_BIN_ENV})")]
    BrowserBinaryNotFound,
    #[error("preview browser containment unavailable (fail closed): {0}")]
    ContainmentUnavailable(String),
    #[error("preview launch failed: {0}")]
    LaunchFailed(String),
    #[error("preview session not found: {0}")]
    SessionNotFound(String),
    #[error("preview I/O error: {0}")]
    Io(#[from] std::io::Error),
}

/// Optional override for invoking the supervisor executable (used by tests to route
/// through the test runner binary while still running production `run_preview_supervisor`).
#[derive(Clone, Debug)]
pub struct SupervisorInvocation {
    pub executable: PathBuf,
    pub prefix_args: Vec<String>,
    pub extra_env: BTreeMap<String, String>,
}

impl SupervisorInvocation {
    pub fn current_exe() -> Result<Self, PreviewError> {
        let executable = std::env::current_exe()?;
        Ok(Self {
            executable,
            prefix_args: Vec::new(),
            extra_env: BTreeMap::new(),
        })
    }
}

#[derive(Clone, Debug)]
pub struct PreviewSessionConfig {
    pub session_id: Uuid,
    pub browser_bin: Option<PathBuf>,
    pub browser_args: Vec<String>,
    pub profile_parent_dir: Option<PathBuf>,
    pub working_directory: Option<PathBuf>,
    pub startup_timeout: Duration,
    pub preference: ContainmentPreference,
    pub supervisor: Option<SupervisorInvocation>,
    pub env: BTreeMap<String, String>,
    pub append_user_data_dir_flag: bool,
}

impl Default for PreviewSessionConfig {
    fn default() -> Self {
        Self {
            session_id: Uuid::new_v4(),
            browser_bin: None,
            browser_args: Vec::new(),
            profile_parent_dir: None,
            working_directory: None,
            startup_timeout: DEFAULT_STARTUP_TIMEOUT,
            preference: ContainmentPreference::Auto,
            supervisor: None,
            env: BTreeMap::new(),
            append_user_data_dir_flag: true,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSessionInfo {
    pub session_id: String,
    pub unit_name: Option<String>,
    pub containment_mode: PreviewContainmentMode,
    pub profile_dir: PathBuf,
    pub browser_bin: PathBuf,
    pub supervisor_pid: Option<u32>,
    pub browser_pid: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadyPayload {
    ok: bool,
    supervisor_pid: Option<u32>,
    browser_pid: Option<u32>,
    error: Option<String>,
}

/// Active contained preview session. Dropping it closes the CLOEXEC lifetime pipe write
/// end immediately and requests containment teardown.
pub struct PreviewSession {
    info: PreviewSessionInfo,
    lifetime_write_fd: Option<OwnedFd>,
    ready_file: PathBuf,
    child_handle: Option<Child>,
    closed: bool,
}

impl PreviewSession {
    pub fn info(&self) -> &PreviewSessionInfo {
        &self.info
    }

    pub fn session_id(&self) -> &str {
        &self.info.session_id
    }

    pub fn unit_name(&self) -> Option<&str> {
        self.info.unit_name.as_deref()
    }

    pub fn containment_mode(&self) -> PreviewContainmentMode {
        self.info.containment_mode
    }

    pub fn profile_dir(&self) -> &Path {
        &self.info.profile_dir
    }

    /// Gracefully closes this preview session by closing the lifetime pipe write end,
    /// stopping the systemd transient unit if applicable, reaping any direct child, and
    /// removing private per-session state.
    pub fn close(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;

        // Dropping the write end sends immediate EOF to `__preview-supervisor`.
        self.lifetime_write_fd.take();

        #[cfg(target_os = "linux")]
        if let Some(ref unit_name) = self.info.unit_name {
            if let Ok(mut client) = SystemdDbusClient::connect_session() {
                let _ = client.stop_unit(unit_name);
                let _ = client.reset_failed_unit(unit_name);
            }
        }

        if let Some(mut child) = self.child_handle.take() {
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) if Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    _ => {
                        let _ = child.kill();
                        let _ = child.wait();
                        break;
                    }
                }
            }
        }

        let _ = fs::remove_file(&self.ready_file);
        let _ = fs::remove_dir_all(&self.info.profile_dir);
    }
}

impl Drop for PreviewSession {
    fn drop(&mut self) {
        self.close();
    }
}

/// Manages multiple independent contained preview sessions without touching unrelated
/// browsers or other server instances' preview units.
#[derive(Default, Clone)]
pub struct PreviewManager {
    sessions: Arc<Mutex<BTreeMap<String, PreviewSession>>>,
}

impl PreviewManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Launches a contained preview browser session and waits for supervisor readiness.
    pub fn launch(&self, config: PreviewSessionConfig) -> Result<PreviewSessionInfo, PreviewError> {
        let session = launch_contained_session(config)?;
        let info = session.info().clone();
        self.sessions
            .lock()
            .expect("preview sessions mutex poisoned")
            .insert(info.session_id.clone(), session);
        Ok(info)
    }

    pub fn close(&self, session_id: &str) -> Result<(), PreviewError> {
        let mut session = self
            .sessions
            .lock()
            .expect("preview sessions mutex poisoned")
            .remove(session_id)
            .ok_or_else(|| PreviewError::SessionNotFound(session_id.to_string()))?;
        session.close();
        Ok(())
    }

    pub fn close_all(&self) {
        let drained: Vec<PreviewSession> = {
            let mut guard = self.sessions.lock().expect("preview sessions mutex poisoned");
            std::mem::take(&mut *guard).into_values().collect()
        };
        for mut session in drained {
            session.close();
        }
    }

    pub fn list_sessions(&self) -> Vec<PreviewSessionInfo> {
        self.sessions
            .lock()
            .expect("preview sessions mutex poisoned")
            .values()
            .map(|s| s.info().clone())
            .collect()
    }

    pub fn active_count(&self) -> usize {
        self.sessions
            .lock()
            .expect("preview sessions mutex poisoned")
            .len()
    }
}

/// Launches one contained preview session and returns its owned handle.
pub fn launch_contained_session(
    config: PreviewSessionConfig,
) -> Result<PreviewSession, PreviewError> {
    let browser_bin = resolve_browser_binary(config.browser_bin.as_deref(), &config.env)
        .ok_or(PreviewError::BrowserBinaryNotFound)?;
    if !browser_bin.exists() {
        return Err(PreviewError::LaunchFailed(format!(
            "browser binary does not exist: {}",
            browser_bin.display()
        )));
    }

    let session_id = config.session_id.to_string();
    let profile_parent = config
        .profile_parent_dir
        .clone()
        .unwrap_or_else(|| std::env::temp_dir().join("canicode-preview-profiles"));
    ensure_private_dir(&profile_parent)?;
    let profile_dir = profile_parent.join(format!("session-{session_id}"));
    create_exclusive_private_dir(&profile_dir)?;

    let ready_file = profile_dir.join(".ready.json");
    let _ = fs::remove_file(&ready_file);

    let mut browser_args = config.browser_args.clone();
    if config.append_user_data_dir_flag {
        browser_args.push(format!("--user-data-dir={}", profile_dir.display()));
    }

    let supervisor_spec = SupervisorArgs {
        browser_bin: browser_bin.clone(),
        profile_dir: Some(profile_dir.clone()),
        ready_file: Some(ready_file.clone()),
        cleanup_profile: true,
        browser_args,
    };

    let invocation = match config.supervisor.clone() {
        Some(inv) => inv,
        None => SupervisorInvocation::current_exe()?,
    };

    #[cfg(target_os = "linux")]
    let mut session = launch_linux(
        &session_id,
        &browser_bin,
        &profile_dir,
        &ready_file,
        &supervisor_spec,
        &invocation,
        &config,
    )?;

    #[cfg(target_os = "macos")]
    let mut session = launch_macos(
        &session_id,
        &browser_bin,
        &profile_dir,
        &ready_file,
        &supervisor_spec,
        &invocation,
        &config,
    )?;

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (&session_id, &supervisor_spec, &invocation);
        let _ = fs::remove_dir_all(&profile_dir);
        return Err(PreviewError::ContainmentUnavailable(
            "unsupported operating system (only Linux and macOS are supported)".to_string(),
        ));
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        match wait_for_ready(&ready_file, config.startup_timeout, session.child_handle.as_mut()) {
            Ok(ready) => {
                session.info.supervisor_pid = ready.supervisor_pid;
                session.info.browser_pid = ready.browser_pid;
                let _ = fs::remove_file(&ready_file);
                Ok(session)
            }
            Err(err) => {
                session.close();
                Err(err)
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn launch_linux(
    session_id: &str,
    browser_bin: &Path,
    profile_dir: &Path,
    ready_file: &Path,
    supervisor_spec: &SupervisorArgs,
    invocation: &SupervisorInvocation,
    config: &PreviewSessionConfig,
) -> Result<PreviewSession, PreviewError> {
    if config.preference == ContainmentPreference::ForceUnavailable {
        let _ = fs::remove_dir_all(profile_dir);
        return Err(PreviewError::ContainmentUnavailable(
            "containment disabled by configuration".to_string(),
        ));
    }

    let mut systemd_err: Option<String> = None;

    if matches!(
        config.preference,
        ContainmentPreference::Auto | ContainmentPreference::ForceSystemdDbus
    ) {
        match launch_linux_systemd(
            session_id,
            browser_bin,
            profile_dir,
            ready_file,
            supervisor_spec,
            invocation,
            config,
        ) {
            Ok(session) => return Ok(session),
            Err(err) => {
                if config.preference == ContainmentPreference::ForceSystemdDbus {
                    let _ = fs::remove_dir_all(profile_dir);
                    return Err(err);
                }
                systemd_err = Some(err.to_string());
            }
        }
    }

    if matches!(
        config.preference,
        ContainmentPreference::Auto | ContainmentPreference::ForcePidNamespace
    ) {
        match launch_linux_pid_namespace(
            session_id,
            browser_bin,
            profile_dir,
            ready_file,
            supervisor_spec,
            invocation,
            config,
        ) {
            Ok(session) => return Ok(session),
            Err(err) => {
                let _ = fs::remove_dir_all(profile_dir);
                let detail = match systemd_err {
                    Some(se) => format!("systemd D-Bus failed ({se}); PID namespace failed ({err})"),
                    None => err.to_string(),
                };
                return Err(PreviewError::ContainmentUnavailable(detail));
            }
        }
    }

    let _ = fs::remove_dir_all(profile_dir);
    Err(PreviewError::ContainmentUnavailable(
        systemd_err.unwrap_or_else(|| "no Linux containment backend selected".to_string()),
    ))
}

#[cfg(target_os = "linux")]
fn launch_linux_systemd(
    session_id: &str,
    browser_bin: &Path,
    profile_dir: &Path,
    ready_file: &Path,
    supervisor_spec: &SupervisorArgs,
    invocation: &SupervisorInvocation,
    config: &PreviewSessionConfig,
) -> Result<PreviewSession, PreviewError> {
    let mut client = SystemdDbusClient::connect_session()
        .map_err(|e| PreviewError::ContainmentUnavailable(e.to_string()))?;

    let (read_fd, write_fd) = create_cloexec_pipe()?;
    let unit_name = format!("canicode-preview-{session_id}.service");

    let exec_path = invocation.executable.to_string_lossy().into_owned();
    let mut exec_argv = Vec::new();
    exec_argv.push(exec_path.clone());
    exec_argv.extend(invocation.prefix_args.iter().cloned());
    if invocation.prefix_args.is_empty() {
        exec_argv.extend(build_supervisor_argv(supervisor_spec));
    }

    let mut env_pairs = Vec::new();
    for (k, v) in &config.env {
        env_pairs.push(format!("{k}={v}"));
    }
    for (k, v) in &invocation.extra_env {
        env_pairs.push(format!("{k}={v}"));
    }
    if !invocation.prefix_args.is_empty() {
        let sup_argv = build_supervisor_argv(supervisor_spec);
        let serialized = serde_json::to_string(&sup_argv)
            .map_err(|e| PreviewError::LaunchFailed(e.to_string()))?;
        env_pairs.push(format!("CANICODE_PREVIEW_SUPERVISOR_ARGV_JSON={serialized}"));
    }

    let spec = TransientServiceSpec {
        unit_name: unit_name.clone(),
        description: format!("Canicode Preview Browser ({session_id})"),
        exec_path,
        exec_argv,
        working_directory: config
            .working_directory
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned()),
        environment: env_pairs,
        timeout_stop_usec: SYSTEMD_TIMEOUT_STOP_USEC,
        stdin_fd: read_fd.as_raw_fd(),
    };

    client
        .start_transient_service(&spec)
        .map_err(|e| PreviewError::ContainmentUnavailable(format!("StartTransientUnit: {e}")))?;

    // Drop our local copy of the read end immediately so only systemd/supervisor holds it.
    drop(read_fd);

    Ok(PreviewSession {
        info: PreviewSessionInfo {
            session_id: session_id.to_string(),
            unit_name: Some(unit_name),
            containment_mode: PreviewContainmentMode::LinuxSystemdDbus,
            profile_dir: profile_dir.to_path_buf(),
            browser_bin: browser_bin.to_path_buf(),
            supervisor_pid: None,
            browser_pid: None,
        },
        lifetime_write_fd: Some(write_fd),
        ready_file: ready_file.to_path_buf(),
        child_handle: None,
        closed: false,
    })
}

#[cfg(target_os = "linux")]
fn launch_linux_pid_namespace(
    session_id: &str,
    browser_bin: &Path,
    profile_dir: &Path,
    ready_file: &Path,
    supervisor_spec: &SupervisorArgs,
    invocation: &SupervisorInvocation,
    config: &PreviewSessionConfig,
) -> Result<PreviewSession, PreviewError> {
    let probe = Command::new("unshare")
        .args(["-U", "-p", "-f", "--map-current-user", "true"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|e| PreviewError::ContainmentUnavailable(format!("unshare unavailable: {e}")))?;
    if !probe.success() {
        return Err(PreviewError::ContainmentUnavailable(
            "unshare private PID namespace probe failed".to_string(),
        ));
    }

    let (read_fd, write_fd) = create_cloexec_pipe()?;
    let mut cmd = Command::new("unshare");
    cmd.args(["-U", "-p", "-f", "--map-current-user", "--"])
        .arg(&invocation.executable);
    if invocation.prefix_args.is_empty() {
        cmd.args(build_supervisor_argv(supervisor_spec));
    } else {
        cmd.args(&invocation.prefix_args);
        let sup_argv = build_supervisor_argv(supervisor_spec);
        let serialized = serde_json::to_string(&sup_argv)
            .map_err(|e| PreviewError::LaunchFailed(e.to_string()))?;
        cmd.env("CANICODE_PREVIEW_SUPERVISOR_ARGV_JSON", serialized);
    }
    for (k, v) in &invocation.extra_env {
        cmd.env(k, v);
    }
    if let Some(ref wd) = config.working_directory {
        cmd.current_dir(wd);
    }
    crate::systemd::strip_systemd_env_from_std_command(&mut cmd);
    cmd.stdin(Stdio::from(read_fd))
        .stdout(Stdio::null())
        .stderr(Stdio::inherit());

    let child = cmd
        .spawn()
        .map_err(|e| PreviewError::LaunchFailed(format!("failed to spawn unshare supervisor: {e}")))?;

    Ok(PreviewSession {
        info: PreviewSessionInfo {
            session_id: session_id.to_string(),
            unit_name: None,
            containment_mode: PreviewContainmentMode::LinuxPidNamespace,
            profile_dir: profile_dir.to_path_buf(),
            browser_bin: browser_bin.to_path_buf(),
            supervisor_pid: Some(child.id()),
            browser_pid: None,
        },
        lifetime_write_fd: Some(write_fd),
        ready_file: ready_file.to_path_buf(),
        child_handle: Some(child),
        closed: false,
    })
}

#[cfg(target_os = "macos")]
fn launch_macos(
    session_id: &str,
    browser_bin: &Path,
    profile_dir: &Path,
    ready_file: &Path,
    supervisor_spec: &SupervisorArgs,
    invocation: &SupervisorInvocation,
    config: &PreviewSessionConfig,
) -> Result<PreviewSession, PreviewError> {
    if config.preference == ContainmentPreference::ForceUnavailable {
        let _ = fs::remove_dir_all(profile_dir);
        return Err(PreviewError::ContainmentUnavailable(
            "containment disabled by configuration".to_string(),
        ));
    }

    let (read_fd, write_fd) = create_cloexec_pipe()?;
    let mut cmd = Command::new(&invocation.executable);
    if invocation.prefix_args.is_empty() {
        cmd.args(build_supervisor_argv(supervisor_spec));
    } else {
        cmd.args(&invocation.prefix_args);
        let sup_argv = build_supervisor_argv(supervisor_spec);
        let serialized = serde_json::to_string(&sup_argv)
            .map_err(|e| PreviewError::LaunchFailed(e.to_string()))?;
        cmd.env("CANICODE_PREVIEW_SUPERVISOR_ARGV_JSON", serialized);
    }
    for (k, v) in &invocation.extra_env {
        cmd.env(k, v);
    }
    if let Some(ref wd) = config.working_directory {
        cmd.current_dir(wd);
    }
    cmd.stdin(Stdio::from(read_fd))
        .stdout(Stdio::null())
        .stderr(Stdio::inherit());

    let child = cmd
        .spawn()
        .map_err(|e| PreviewError::LaunchFailed(format!("failed to spawn macOS supervisor: {e}")))?;

    Ok(PreviewSession {
        info: PreviewSessionInfo {
            session_id: session_id.to_string(),
            unit_name: None,
            containment_mode: PreviewContainmentMode::MacOsPipeProcessGroup,
            profile_dir: profile_dir.to_path_buf(),
            browser_bin: browser_bin.to_path_buf(),
            supervisor_pid: Some(child.id()),
            browser_pid: None,
        },
        lifetime_write_fd: Some(write_fd),
        ready_file: ready_file.to_path_buf(),
        child_handle: Some(child),
        closed: false,
    })
}

#[cfg(target_os = "linux")]
fn create_cloexec_pipe() -> Result<(OwnedFd, OwnedFd), PreviewError> {
    use nix::fcntl::OFlag;
    use nix::unistd::pipe2;
    pipe2(OFlag::O_CLOEXEC)
        .map_err(|e| PreviewError::Io(std::io::Error::from_raw_os_error(e as i32)))
}

#[cfg(target_os = "macos")]
fn create_cloexec_pipe() -> Result<(OwnedFd, OwnedFd), PreviewError> {
    use nix::fcntl::{FcntlArg, FdFlag, fcntl};
    use nix::unistd::pipe;
    let (read_fd, write_fd) = pipe()
        .map_err(|e| PreviewError::Io(std::io::Error::from_raw_os_error(e as i32)))?;
    fcntl(&read_fd, FcntlArg::F_SETFD(FdFlag::FD_CLOEXEC))
        .map_err(|e| PreviewError::Io(std::io::Error::from_raw_os_error(e as i32)))?;
    fcntl(&write_fd, FcntlArg::F_SETFD(FdFlag::FD_CLOEXEC))
        .map_err(|e| PreviewError::Io(std::io::Error::from_raw_os_error(e as i32)))?;
    Ok((read_fd, write_fd))
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn wait_for_ready(
    ready_file: &Path,
    timeout: Duration,
    mut child: Option<&mut Child>,
) -> Result<ReadyPayload, PreviewError> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Ok(raw) = fs::read_to_string(ready_file) {
            let parsed: ReadyPayload = serde_json::from_str(&raw)
                .map_err(|e| PreviewError::LaunchFailed(format!("invalid ready payload: {e}")))?;
            if parsed.ok {
                return Ok(parsed);
            }
            return Err(PreviewError::LaunchFailed(
                parsed
                    .error
                    .unwrap_or_else(|| "browser supervisor reported launch failure".to_string()),
            ));
        }
        if let Some(ref mut c) = child
            && let Ok(Some(status)) = c.try_wait()
        {
            return Err(PreviewError::LaunchFailed(format!(
                "preview supervisor exited early with status {status}"
            )));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    Err(PreviewError::LaunchFailed(format!(
        "timed out waiting {}ms for preview supervisor readiness",
        timeout.as_millis()
    )))
}

fn ensure_private_dir(path: &Path) -> Result<(), PreviewError> {
    fs::create_dir_all(path)?;
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let meta = fs::symlink_metadata(path)?;
        if meta.file_type().is_symlink() {
            return Err(PreviewError::LaunchFailed(format!(
                "refusing symlinked preview directory: {}",
                path.display()
            )));
        }
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn create_exclusive_private_dir(path: &Path) -> Result<(), PreviewError> {
    match fs::create_dir(path) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            return Err(PreviewError::LaunchFailed(format!(
                "preview session profile already exists (duplicate session ID): {}",
                path.display()
            )));
        }
        Err(err) => return Err(PreviewError::Io(err)),
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpStream;

    #[test]
    fn host_diagnostics_and_binary_resolution() {
        let mut env = BTreeMap::new();
        env.insert(
            PREVIEW_BROWSER_BIN_ENV.to_string(),
            "/opt/chromium/chrome".to_string(),
        );
        assert_eq!(
            resolve_browser_binary(None, &env),
            Some(PathBuf::from("/opt/chromium/chrome"))
        );
        assert_eq!(
            diagnose_launch_failure("No usable sandbox!", 1000, SETUP_SUBCOMMAND),
            Some(BrowserHostDiagnostic::SandboxBlocked {
                setup_command: SETUP_SUBCOMMAND.to_string()
            })
        );
        assert_eq!(
            diagnose_launch_failure("No usable sandbox!", 0, SETUP_SUBCOMMAND),
            Some(BrowserHostDiagnostic::RunningAsRoot)
        );
        assert_eq!(
            diagnose_launch_failure(
                "error while loading shared libraries: libnss3.so: cannot open",
                1000,
                SETUP_SUBCOMMAND
            ),
            Some(BrowserHostDiagnostic::MissingLibraries {
                setup_command: SETUP_SUBCOMMAND.to_string(),
                libraries: vec!["libnss3.so".to_string()],
            })
        );
    }

    #[test]
    fn fail_closed_when_containment_unavailable() {
        let dir = tempfile::tempdir().unwrap();
        let fake_bin = dir.path().join("fake-browser.sh");
        fs::write(&fake_bin, "#!/bin/sh\nsleep 1\n").unwrap();
        #[cfg(unix)]
        fs::set_permissions(&fake_bin, fs::Permissions::from_mode(0o755)).unwrap();

        let err = launch_contained_session(PreviewSessionConfig {
            browser_bin: Some(fake_bin),
            profile_parent_dir: Some(dir.path().join("profiles")),
            preference: ContainmentPreference::ForceUnavailable,
            ..Default::default()
        })
        .err()
        .expect("must fail closed");
        assert!(matches!(err, PreviewError::ContainmentUnavailable(_)));
    }

    /// Helper test entrypoint invoked inside transient systemd units and PID namespaces
    /// to run the exact production `run_preview_supervisor` logic.
    #[test]
    #[ignore]
    fn helper_preview_supervisor_entry() {
        let raw = std::env::var("CANICODE_PREVIEW_SUPERVISOR_ARGV_JSON")
            .expect("CANICODE_PREVIEW_SUPERVISOR_ARGV_JSON must be set");
        let argv: Vec<String> = serde_json::from_str(&raw).expect("valid argv json");
        let sup_args = if argv.first().map(String::as_str) == Some(PREVIEW_SUPERVISOR_SUBCOMMAND) {
            &argv[1..]
        } else {
            &argv[..]
        };
        let code = run_preview_supervisor(sup_args);
        std::process::exit(code);
    }

    /// Helper test entrypoint acting as a disposable server process that launches a
    /// contained preview session, writes metadata to `CANICODE_TEST_SERVER_STATE_FILE`,
    /// and waits to be `SIGKILL`'d either during startup or active rendering.
    #[test]
    #[ignore]
    fn helper_disposable_server_entry() {
        let mode = std::env::var("CANICODE_TEST_SERVER_MODE").unwrap_or_else(|_| "active".into());
        let state_file =
            PathBuf::from(std::env::var("CANICODE_TEST_SERVER_STATE_FILE").expect("state file"));
        let fake_browser =
            PathBuf::from(std::env::var("CANICODE_TEST_FAKE_BROWSER").expect("fake browser"));
        let endpoint_file =
            PathBuf::from(std::env::var("CANICODE_TEST_ENDPOINT_FILE").expect("endpoint file"));
        let profile_root =
            PathBuf::from(std::env::var("CANICODE_TEST_PROFILE_ROOT").expect("profile root"));
        let containment_pref = match std::env::var("CANICODE_TEST_CONTAINMENT")
            .unwrap_or_else(|_| "auto".into())
            .as_str()
        {
            "systemd" => ContainmentPreference::ForceSystemdDbus,
            "pidns" => ContainmentPreference::ForcePidNamespace,
            _ => ContainmentPreference::Auto,
        };

        let delay_ms = if mode == "startup" { "4000" } else { "0" };
        let supervisor = SupervisorInvocation {
            executable: std::env::current_exe().unwrap(),
            prefix_args: vec![
                "--exact".to_string(),
                "preview::tests::helper_preview_supervisor_entry".to_string(),
                "--ignored".to_string(),
                "--nocapture".to_string(),
            ],
            extra_env: BTreeMap::new(),
        };

        let session_id = Uuid::new_v4();
        let pre_unit = format!("canicode-preview-{session_id}.service");
        if mode == "startup" {
            // Publish unit name before launch finishes so parent can SIGKILL us mid-startup.
            let pre = serde_json::json!({
                "phase": "launching",
                "serverPid": std::process::id(),
                "sessionId": session_id.to_string(),
                "unitName": pre_unit,
            });
            let _ = fs::write(&state_file, pre.to_string());
        }

        let manager = PreviewManager::new();
        let info = manager
            .launch(PreviewSessionConfig {
                session_id,
                browser_bin: Some(fake_browser),
                browser_args: vec![
                    endpoint_file.to_string_lossy().into_owned(),
                    delay_ms.to_string(),
                ],
                profile_parent_dir: Some(profile_root),
                startup_timeout: Duration::from_secs(12),
                preference: containment_pref,
                supervisor: Some(supervisor),
                append_user_data_dir_flag: false,
                ..Default::default()
            })
            .expect("disposable server launch must succeed");

        let ready = serde_json::json!({
            "phase": "active",
            "serverPid": std::process::id(),
            "sessionId": info.session_id,
            "unitName": info.unit_name,
            "containmentMode": info.containment_mode,
            "profileDir": info.profile_dir,
            "browserPid": info.browser_pid,
        });
        fs::write(&state_file, ready.to_string()).unwrap();

        // Hold the preview open until SIGKILL.
        loop {
            std::thread::sleep(Duration::from_secs(60));
        }
    }

    fn write_fake_browser_script(dir: &Path) -> PathBuf {
        let script = dir.join("fake-chromium.py");
        // Spawns a detached grandchild worker AND binds a real loopback TCP listener,
        // writing `{port, pid, grandchildPid}` to the endpoint file.
        let body = r#"#!/usr/bin/env python3
import json, os, socket, subprocess, sys, time

endpoint_file = sys.argv[1]
startup_delay_ms = int(sys.argv[2]) if len(sys.argv) > 2 else 0

grandchild = subprocess.Popen(
    [sys.executable, "-c", "import time; time.sleep(300)"],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)

sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
sock.bind(("127.0.0.1", 0))
sock.listen(5)
port = sock.getsockname()[1]

payload = {
    "port": port,
    "pid": os.getpid(),
    "grandchildPid": grandchild.pid,
}
tmp = endpoint_file + ".tmp"
with open(tmp, "w") as f:
    json.dump(payload, f)
os.replace(tmp, endpoint_file)

if startup_delay_ms > 0:
    time.sleep(startup_delay_ms / 1000.0)

while True:
    try:
        conn, _ = sock.accept()
        conn.sendall(b"OK")
        conn.close()
    except Exception:
        time.sleep(0.05)
"#;
        fs::write(&script, body).unwrap();
        #[cfg(unix)]
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        script
    }

    fn test_supervisor_invocation() -> SupervisorInvocation {
        SupervisorInvocation {
            executable: std::env::current_exe().unwrap(),
            prefix_args: vec![
                "--exact".to_string(),
                "preview::tests::helper_preview_supervisor_entry".to_string(),
                "--ignored".to_string(),
                "--nocapture".to_string(),
            ],
            extra_env: BTreeMap::new(),
        }
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct FakeEndpoint {
        port: u16,
        pid: u32,
        grandchild_pid: u32,
    }

    fn wait_endpoint(path: &Path, timeout: Duration) -> FakeEndpoint {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Ok(raw) = fs::read_to_string(path)
                && let Ok(ep) = serde_json::from_str::<FakeEndpoint>(&raw)
            {
                return ep;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        panic!("timed out waiting for fake browser endpoint file {}", path.display());
    }

    fn endpoint_alive(port: u16) -> bool {
        TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
            Duration::from_millis(200),
        )
        .is_ok()
    }

    fn wait_endpoint_gone(port: u16, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if !endpoint_alive(port) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    #[cfg(target_os = "linux")]
    fn wait_unit_cgroup_empty(unit_name: &str, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Ok(mut client) = SystemdDbusClient::connect_session()
                && let Ok(procs) = client.get_unit_processes(unit_name)
                && procs.is_empty()
            {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    #[cfg(unix)]
    fn pid_alive(pid: u32) -> bool {
        nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid as i32), None).is_ok()
    }

    #[test]
    fn normal_close_and_launch_failure() {
        let dir = tempfile::tempdir().unwrap();
        let fake_browser = write_fake_browser_script(dir.path());
        let endpoint_file = dir.path().join("ep.json");

        // 1. Launch failure (non-existent binary)
        let manager = PreviewManager::new();
        let err = manager
            .launch(PreviewSessionConfig {
                browser_bin: Some(dir.path().join("does-not-exist")),
                profile_parent_dir: Some(dir.path().join("profiles")),
                supervisor: Some(test_supervisor_invocation()),
                ..Default::default()
            })
            .unwrap_err();
        assert!(matches!(err, PreviewError::LaunchFailed(_)));
        assert_eq!(manager.active_count(), 0);

        // 2. Normal launch & close
        let info = manager
            .launch(PreviewSessionConfig {
                browser_bin: Some(fake_browser),
                browser_args: vec![endpoint_file.to_string_lossy().into_owned(), "0".into()],
                profile_parent_dir: Some(dir.path().join("profiles")),
                supervisor: Some(test_supervisor_invocation()),
                append_user_data_dir_flag: false,
                ..Default::default()
            })
            .expect("preview launch should succeed");

        let ep = wait_endpoint(&endpoint_file, Duration::from_secs(5));
        assert!(endpoint_alive(ep.port));

        manager.close(&info.session_id).unwrap();
        assert!(
            wait_endpoint_gone(ep.port, Duration::from_secs(10)),
            "endpoint must vanish on normal close"
        );
        #[cfg(target_os = "linux")]
        if let Some(ref unit) = info.unit_name {
            assert!(
                wait_unit_cgroup_empty(unit, Duration::from_secs(10)),
                "cgroup must empty <= 10s on normal close"
            );
        }
        assert!(!info.profile_dir.exists(), "private profile dir must be cleaned");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn sigkill_disposable_server_active_and_startup_preserves_unrelated() {
        let dir = tempfile::tempdir().unwrap();
        let fake_browser = write_fake_browser_script(dir.path());

        // Start an unrelated standalone browser (outside any Canicode preview unit).
        let unrelated_ep_file = dir.path().join("unrelated.json");
        let mut unrelated_browser = Command::new(&fake_browser)
            .args([unrelated_ep_file.to_string_lossy().as_ref(), "0"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let unrelated_ep = wait_endpoint(&unrelated_ep_file, Duration::from_secs(5));
        assert!(endpoint_alive(unrelated_ep.port));

        // Start a second server's preview session that MUST stay alive.
        let other_manager = PreviewManager::new();
        let other_ep_file = dir.path().join("other-server.json");
        let other_info = other_manager
            .launch(PreviewSessionConfig {
                browser_bin: Some(fake_browser.clone()),
                browser_args: vec![other_ep_file.to_string_lossy().into_owned(), "0".into()],
                profile_parent_dir: Some(dir.path().join("other-profiles")),
                supervisor: Some(test_supervisor_invocation()),
                append_user_data_dir_flag: false,
                ..Default::default()
            })
            .expect("second server preview should launch");
        let other_ep = wait_endpoint(&other_ep_file, Duration::from_secs(5));
        assert!(endpoint_alive(other_ep.port));

        // Case A: SIGKILL disposable server during ACTIVE rendering (systemd D-Bus primary).
        let state_active = dir.path().join("server-active.json");
        let ep_active_file = dir.path().join("ep-active.json");
        let mut server_active = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "preview::tests::helper_disposable_server_entry",
                "--ignored",
                "--nocapture",
            ])
            .env("CANICODE_TEST_SERVER_MODE", "active")
            .env("CANICODE_TEST_SERVER_STATE_FILE", &state_active)
            .env("CANICODE_TEST_FAKE_BROWSER", &fake_browser)
            .env("CANICODE_TEST_ENDPOINT_FILE", &ep_active_file)
            .env("CANICODE_TEST_PROFILE_ROOT", dir.path().join("p-active"))
            .env("CANICODE_TEST_CONTAINMENT", "auto")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();

        let ep_active = wait_endpoint(&ep_active_file, Duration::from_secs(8));
        assert!(endpoint_alive(ep_active.port));
        // Wait for state file to report active
        let deadline = Instant::now() + Duration::from_secs(5);
        let active_meta: serde_json::Value = loop {
            if let Ok(raw) = fs::read_to_string(&state_active)
                && let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw)
                && v["phase"] == "active"
            {
                break v;
            }
            assert!(Instant::now() < deadline, "active server did not become ready");
            std::thread::sleep(Duration::from_millis(25));
        };

        // SIGKILL the disposable server PID directly!
        nix::sys::signal::kill(
            nix::unistd::Pid::from_raw(server_active.id() as i32),
            nix::sys::signal::Signal::SIGKILL,
        )
        .unwrap();
        let _ = server_active.wait();

        assert!(
            wait_endpoint_gone(ep_active.port, Duration::from_secs(10)),
            "owned active preview endpoint must vanish within 10s after server SIGKILL"
        );
        if SystemdDbusClient::connect_session().is_ok() {
            assert_eq!(
                active_meta["containmentMode"], "linux_systemd_dbus",
                "must use primary Linux systemd D-Bus StartTransientUnit when user session bus is available"
            );
            assert!(active_meta["unitName"].as_str().unwrap_or("").starts_with("canicode-preview-"));
        }
        if let Some(unit) = active_meta["unitName"].as_str() {
            assert!(
                wait_unit_cgroup_empty(unit, Duration::from_secs(10)),
                "active preview systemd cgroup {unit} must empty <= 10s after SIGKILL"
            );
        }
        // Confirm grandchild is also dead (zero orphans).
        let gc_deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < gc_deadline && pid_alive(ep_active.grandchild_pid) {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(
            !pid_alive(ep_active.pid),
            "owned browser process must not survive server SIGKILL"
        );
        assert!(
            !pid_alive(ep_active.grandchild_pid),
            "grandchild process must not survive server SIGKILL"
        );

        // Case B: SIGKILL disposable server during STARTUP (mid-launch).
        let state_startup = dir.path().join("server-startup.json");
        let ep_startup_file = dir.path().join("ep-startup.json");
        let mut server_startup = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "preview::tests::helper_disposable_server_entry",
                "--ignored",
                "--nocapture",
            ])
            .env("CANICODE_TEST_SERVER_MODE", "startup")
            .env("CANICODE_TEST_SERVER_STATE_FILE", &state_startup)
            .env("CANICODE_TEST_FAKE_BROWSER", &fake_browser)
            .env("CANICODE_TEST_ENDPOINT_FILE", &ep_startup_file)
            .env("CANICODE_TEST_PROFILE_ROOT", dir.path().join("p-startup"))
            .env("CANICODE_TEST_CONTAINMENT", "auto")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();

        let ep_startup = wait_endpoint(&ep_startup_file, Duration::from_secs(8));
        assert!(endpoint_alive(ep_startup.port));
        let startup_meta: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&state_startup).unwrap()).unwrap();

        // SIGKILL the disposable server during startup!
        nix::sys::signal::kill(
            nix::unistd::Pid::from_raw(server_startup.id() as i32),
            nix::sys::signal::Signal::SIGKILL,
        )
        .unwrap();
        let _ = server_startup.wait();

        assert!(
            wait_endpoint_gone(ep_startup.port, Duration::from_secs(10)),
            "owned startup preview endpoint must vanish within 10s after server SIGKILL"
        );
        if let Some(unit) = startup_meta["unitName"].as_str() {
            assert!(
                wait_unit_cgroup_empty(unit, Duration::from_secs(10)),
                "startup preview systemd cgroup {unit} must empty <= 10s after SIGKILL"
            );
        }

        // Case C: Verify Linux PID-namespace fallback containment also empties on SIGKILL.
        let state_pidns = dir.path().join("server-pidns.json");
        let ep_pidns_file = dir.path().join("ep-pidns.json");
        let mut server_pidns = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "preview::tests::helper_disposable_server_entry",
                "--ignored",
                "--nocapture",
            ])
            .env("CANICODE_TEST_SERVER_MODE", "active")
            .env("CANICODE_TEST_SERVER_STATE_FILE", &state_pidns)
            .env("CANICODE_TEST_FAKE_BROWSER", &fake_browser)
            .env("CANICODE_TEST_ENDPOINT_FILE", &ep_pidns_file)
            .env("CANICODE_TEST_PROFILE_ROOT", dir.path().join("p-pidns"))
            .env("CANICODE_TEST_CONTAINMENT", "pidns")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();

        let ep_pidns = wait_endpoint(&ep_pidns_file, Duration::from_secs(8));
        assert!(endpoint_alive(ep_pidns.port));

        nix::sys::signal::kill(
            nix::unistd::Pid::from_raw(server_pidns.id() as i32),
            nix::sys::signal::Signal::SIGKILL,
        )
        .unwrap();
        let _ = server_pidns.wait();
        assert!(
            wait_endpoint_gone(ep_pidns.port, Duration::from_secs(10)),
            "PID-namespace preview endpoint must vanish within 10s after SIGKILL"
        );

        // Verify unrelated standalone browser AND second server's preview are STILL ALIVE!
        assert!(
            endpoint_alive(unrelated_ep.port),
            "unrelated browser MUST stay alive"
        );
        assert!(
            endpoint_alive(other_ep.port),
            "another server's preview MUST stay alive"
        );

        // Verify fresh restart launches cleanly with zero orphans.
        let restarted_ep_file = dir.path().join("ep-restarted.json");
        let restarted_info = other_manager
            .launch(PreviewSessionConfig {
                browser_bin: Some(fake_browser),
                browser_args: vec![restarted_ep_file.to_string_lossy().into_owned(), "0".into()],
                profile_parent_dir: Some(dir.path().join("restarted-profiles")),
                supervisor: Some(test_supervisor_invocation()),
                append_user_data_dir_flag: false,
                ..Default::default()
            })
            .expect("post-restart preview launch must succeed");
        let restarted_ep = wait_endpoint(&restarted_ep_file, Duration::from_secs(5));
        assert!(endpoint_alive(restarted_ep.port));

        // Clean up our test-owned resources cleanly.
        other_manager.close(&restarted_info.session_id).unwrap();
        other_manager.close(&other_info.session_id).unwrap();
        let _ = unrelated_browser.kill();
        let _ = unrelated_browser.wait();
        let _ = nix::sys::signal::kill(
            nix::unistd::Pid::from_raw(unrelated_ep.grandchild_pid as i32),
            nix::sys::signal::Signal::SIGKILL,
        );
    }
    #[test]
    fn duplicate_session_uuid_preserves_existing_profile_dir() {
        let dir = tempfile::tempdir().unwrap();
        let fake_browser = write_fake_browser_script(dir.path());
        let ep_file = dir.path().join("ep-dup.json");
        let profile_root = dir.path().join("dup-profiles");
        let shared_uuid = Uuid::new_v4();

        let manager = PreviewManager::new();
        let first = manager
            .launch(PreviewSessionConfig {
                session_id: shared_uuid,
                browser_bin: Some(fake_browser.clone()),
                browser_args: vec![ep_file.to_string_lossy().into_owned(), "0".into()],
                profile_parent_dir: Some(profile_root.clone()),
                supervisor: Some(test_supervisor_invocation()),
                append_user_data_dir_flag: false,
                ..Default::default()
            })
            .expect("first launch succeeds");

        let sentinel = first.profile_dir.join("active-sentinel.txt");
        fs::write(&sentinel, "do-not-delete").unwrap();

        let dup_err = launch_contained_session(PreviewSessionConfig {
            session_id: shared_uuid,
            browser_bin: Some(fake_browser),
            browser_args: vec![ep_file.to_string_lossy().into_owned(), "0".into()],
            profile_parent_dir: Some(profile_root),
            supervisor: Some(test_supervisor_invocation()),
            append_user_data_dir_flag: false,
            ..Default::default()
        })
        .err()
        .expect("duplicate UUID launch must fail");
        assert!(matches!(dup_err, PreviewError::LaunchFailed(_)));
        assert!(
            sentinel.exists(),
            "duplicate UUID launch MUST NOT delete active session's profile directory"
        );

        manager.close(&first.session_id).unwrap();
    }

}
