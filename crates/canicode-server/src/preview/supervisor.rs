//! Hidden preview browser supervisor (`__preview-supervisor`).
//!
//! Runs inside the containment boundary (Linux systemd transient service, Linux private
//! PID-1 namespace, or macOS process-group supervisor). Owns a single browser process
//! tree, redirects browser stdin to `/dev/null`, monitors the server-owned CLOEXEC
//! lifetime pipe on stdin for EOF, and tears down the browser process group immediately
//! when the server closes or dies (`SIGKILL` included).

#![cfg(any(target_os = "linux", target_os = "macos"))]

use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::os::fd::{AsFd, FromRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use nix::fcntl::{FcntlArg, fcntl};
use nix::sys::signal::{Signal, killpg};
use nix::unistd::Pid;

/// Hidden CLI subcommand invoked by `PreviewManager` inside the containment boundary.
pub const PREVIEW_SUPERVISOR_SUBCOMMAND: &str = "__preview-supervisor";

const GRACEFUL_STOP_TIMEOUT: Duration = Duration::from_millis(1500);
const POLL_INTERVAL: Duration = Duration::from_millis(25);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SupervisorArgs {
    pub browser_bin: PathBuf,
    pub profile_dir: Option<PathBuf>,
    pub ready_file: Option<PathBuf>,
    pub cleanup_profile: bool,
    pub browser_args: Vec<String>,
}

/// Parses arguments passed after `__preview-supervisor`.
pub fn parse_supervisor_args(args: &[String]) -> Result<SupervisorArgs, String> {
    let mut browser_bin: Option<PathBuf> = None;
    let mut profile_dir: Option<PathBuf> = None;
    let mut ready_file: Option<PathBuf> = None;
    let mut cleanup_profile = true;
    let mut browser_args = Vec::new();

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--browser-bin" => {
                i += 1;
                let val = args.get(i).ok_or("--browser-bin requires a path")?;
                browser_bin = Some(PathBuf::from(val));
            }
            "--profile-dir" => {
                i += 1;
                let val = args.get(i).ok_or("--profile-dir requires a path")?;
                profile_dir = Some(PathBuf::from(val));
            }
            "--ready-file" => {
                i += 1;
                let val = args.get(i).ok_or("--ready-file requires a path")?;
                ready_file = Some(PathBuf::from(val));
            }
            "--keep-profile" => {
                cleanup_profile = false;
            }
            "--" => {
                browser_args.extend(args[i + 1..].iter().cloned());
                break;
            }
            other => {
                return Err(format!("unknown __preview-supervisor flag: {other}"));
            }
        }
        i += 1;
    }

    let browser_bin = browser_bin.ok_or("--browser-bin is required")?;
    Ok(SupervisorArgs {
        browser_bin,
        profile_dir,
        ready_file,
        cleanup_profile,
        browser_args,
    })
}

/// Builds CLI argv (excluding executable path) for `__preview-supervisor`.
pub fn build_supervisor_argv(spec: &SupervisorArgs) -> Vec<String> {
    let mut argv = vec![
        PREVIEW_SUPERVISOR_SUBCOMMAND.to_string(),
        "--browser-bin".to_string(),
        spec.browser_bin.to_string_lossy().into_owned(),
    ];
    if let Some(ref profile) = spec.profile_dir {
        argv.push("--profile-dir".to_string());
        argv.push(profile.to_string_lossy().into_owned());
    }
    if let Some(ref ready) = spec.ready_file {
        argv.push("--ready-file".to_string());
        argv.push(ready.to_string_lossy().into_owned());
    }
    if !spec.cleanup_profile {
        argv.push("--keep-profile".to_string());
    }
    if !spec.browser_args.is_empty() {
        argv.push("--".to_string());
        argv.extend(spec.browser_args.iter().cloned());
    }
    argv
}

/// Entrypoint for hidden `__preview-supervisor` mode.
///
/// Duplicates stdin (the server lifetime pipe read end) onto a `CLOEXEC` descriptor so
/// Chromium never inherits it, launches Chromium with `Stdio::null()` stdin in its own
/// process group, writes readiness metadata (supervisor PID + browser PID), and reaps
/// the entire browser process group immediately upon pipe EOF or browser exit.
pub fn run_preview_supervisor(args: &[String]) -> i32 {
    let parsed = match parse_supervisor_args(args) {
        Ok(p) => p,
        Err(err) => {
            let _ = writeln!(std::io::stderr(), "preview-supervisor: {err}");
            return 2;
        }
    };

    let watch_file = match dup_stdin_cloexec() {
        Ok(f) => f,
        Err(err) => {
            let _ = writeln!(
                std::io::stderr(),
                "preview-supervisor: failed to secure lifetime pipe fd: {err}"
            );
            return 1;
        }
    };

    let shutdown_requested = Arc::new(AtomicBool::new(false));
    let watch_flag = Arc::clone(&shutdown_requested);
    if let Err(err) = thread::Builder::new()
        .name("preview-pipe-watch".to_string())
        .spawn(move || watch_lifetime_pipe(watch_file, watch_flag))
    {
        let msg = format!("failed to start lifetime pipe watchdog: {err}");
        let _ = writeln!(std::io::stderr(), "preview-supervisor: {msg}");
        if let Some(ref ready_path) = parsed.ready_file {
            let payload = serde_json::json!({ "ok": false, "error": msg });
            let _ = write_ready_atomic(ready_path, &payload.to_string());
        }
        cleanup_profile_dir(&parsed);
        return 1;
    }

    // Check if the server already died before we even spawned Chromium.
    if shutdown_requested.load(Ordering::Acquire) {
        cleanup_profile_dir(&parsed);
        return 0;
    }

    let mut cmd = Command::new(&parsed.browser_bin);
    cmd.args(&parsed.browser_args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        // Place the browser in its own process group so killpg reaps renderers/GPU workers.
        .process_group(0);

    // Strip systemd socket-activation vars so the browser never inherits server FDs/env.
    crate::systemd::strip_systemd_env_from_std_command(&mut cmd);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            if let Some(ref ready_path) = parsed.ready_file {
                let payload = serde_json::json!({
                    "ok": false,
                    "error": format!("failed to spawn browser: {err}"),
                });
                let _ = write_ready_atomic(ready_path, &payload.to_string());
            }
            cleanup_profile_dir(&parsed);
            return 127;
        }
    };

    let child_pid = child.id();
    if let Some(ref ready_path) = parsed.ready_file {
        let payload = serde_json::json!({
            "ok": true,
            "supervisorPid": std::process::id(),
            "browserPid": child_pid,
        });
        let _ = write_ready_atomic(ready_path, &payload.to_string());
    }

    let exit_code = supervise_child(&mut child, &shutdown_requested);
    cleanup_profile_dir(&parsed);
    exit_code
}

fn dup_stdin_cloexec() -> Result<File, std::io::Error> {
    let stdin = std::io::stdin();
    let dup_raw = fcntl(stdin.as_fd(), FcntlArg::F_DUPFD_CLOEXEC(3))
        .map_err(|e| std::io::Error::from_raw_os_error(e as i32))?;
    // SAFETY: `dup_raw` is a freshly duplicated file descriptor returned by `fcntl`.
    let owned = unsafe { OwnedFd::from_raw_fd(dup_raw) };
    Ok(File::from(owned))
}

fn watch_lifetime_pipe(mut pipe_read: File, shutdown_requested: Arc<AtomicBool>) {
    let mut buf = [0u8; 64];
    loop {
        match pipe_read.read(&mut buf) {
            Ok(0) => {
                shutdown_requested.store(true, Ordering::Release);
                return;
            }
            Ok(n) => {
                if buf[..n].contains(&b'Q') {
                    shutdown_requested.store(true, Ordering::Release);
                    return;
                }
            }
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(_) => {
                shutdown_requested.store(true, Ordering::Release);
                return;
            }
        }
    }
}

fn supervise_child(child: &mut Child, shutdown_requested: &AtomicBool) -> i32 {
    loop {
        if shutdown_requested.load(Ordering::Acquire) {
            terminate_process_group(child);
            return 0;
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                // Ensure any lingering subprocesses in the browser's process group are reaped.
                let pgid = Pid::from_raw(child.id() as i32);
                let _ = killpg(pgid, Signal::SIGKILL);
                return status.code().unwrap_or(1);
            }
            Ok(None) => thread::sleep(POLL_INTERVAL),
            Err(_) => {
                terminate_process_group(child);
                return 1;
            }
        }
    }
}

fn terminate_process_group(child: &mut Child) {
    let pgid = Pid::from_raw(child.id() as i32);
    let _ = killpg(pgid, Signal::SIGTERM);

    let deadline = Instant::now() + GRACEFUL_STOP_TIMEOUT;
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) => {
                // Sweep any remaining grandchildren that ignored SIGTERM.
                let _ = killpg(pgid, Signal::SIGKILL);
                return;
            }
            Ok(None) => thread::sleep(POLL_INTERVAL),
            Err(_) => break,
        }
    }

    let _ = killpg(pgid, Signal::SIGKILL);
    let _ = child.kill();
    let _ = child.wait();
}

fn write_ready_atomic(path: &Path, content: &str) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, content.as_bytes())?;
    fs::rename(&tmp, path)?;
    Ok(())
}

fn cleanup_profile_dir(parsed: &SupervisorArgs) {
    if parsed.cleanup_profile
        && let Some(ref dir) = parsed.profile_dir
    {
        let _ = fs::remove_dir_all(dir);
    }
}
