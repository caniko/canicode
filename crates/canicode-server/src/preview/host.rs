//! Host browser resolution and launch failure diagnostics (Linux + Apple Silicon macOS).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use thiserror::Error;

pub const PREVIEW_BROWSER_BIN_ENV: &str = "CANICODE_PREVIEW_BROWSER_BIN";
pub const BROWSER_SANDBOX_ENV: &str = "T3CODE_SERVER_BROWSER_SANDBOX";
pub const SETUP_SUBCOMMAND: &str = "browser setup";
pub const NO_SANDBOX_SIGNATURE: &str = "No usable sandbox";
const ROOT_SANDBOX_SIGNATURE: &str = "Running as root without --no-sandbox";
#[cfg(target_os = "linux")]
const USERNS_RESTRICTION_PATH: &str = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
#[cfg(target_os = "linux")]
pub const APPARMOR_PROFILE_PATH: &str = "/etc/apparmor.d/t3-chrome-headless-shell";

#[derive(Clone, Debug, PartialEq, Eq, Error)]
pub enum BrowserHostDiagnostic {
    #[error(
        "This host blocks the sandbox Canicode's browser runs in (AppArmor). Run `{setup_command}` on the host once to allow it, then try again."
    )]
    SandboxBlocked { setup_command: String },
    #[error(
        "This host is missing libraries Canicode's browser needs ({libraries:?}). Run `{setup_command}` on the host to install them, then try again."
    )]
    MissingLibraries {
        setup_command: String,
        libraries: Vec<String>,
    },
    #[error(
        "Server is running as root; Chromium's sandbox cannot start. Run as a nonroot user or set `T3CODE_SERVER_BROWSER_SANDBOX=0`."
    )]
    RunningAsRoot,
}

/// Returns whether the browser sandbox is explicitly disabled via environment.
pub fn sandbox_disabled(env: &BTreeMap<String, String>) -> bool {
    env.get(BROWSER_SANDBOX_ENV).map(String::as_str) == Some("0")
}

/// Platform-appropriate GPU flags for headless Chromium (Linux / macOS).
pub fn browser_gpu_args() -> &'static [&'static str] {
    #[cfg(target_os = "linux")]
    {
        &["--enable-gpu", "--use-angle=gl-egl"]
    }
    #[cfg(target_os = "macos")]
    {
        &["--enable-gpu"]
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        &[]
    }
}

/// Resolves the Chromium executable from `CANICODE_PREVIEW_BROWSER_BIN` or standard paths.
/// Rejects symlinks only when explicitly requested via `reject_symlink`.
pub fn resolve_browser_binary(
    override_bin: Option<&Path>,
    env: &BTreeMap<String, String>,
) -> Option<PathBuf> {
    if let Some(path) = override_bin {
        if !path.as_os_str().is_empty() {
            return Some(path.to_path_buf());
        }
    }
    if let Some(raw) = env
        .get(PREVIEW_BROWSER_BIN_ENV)
        .cloned()
        .or_else(|| std::env::var(PREVIEW_BROWSER_BIN_ENV).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        return Some(PathBuf::from(raw));
    }

    let candidates: &[&str] = {
        #[cfg(target_os = "linux")]
        {
            &[
                "chrome-headless-shell",
                "chromium",
                "chromium-browser",
                "google-chrome",
                "google-chrome-stable",
            ]
        }
        #[cfg(target_os = "macos")]
        {
            &[
                "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                "/Applications/Chromium.app/Contents/MacOS/Chromium",
                "chrome-headless-shell",
                "chromium",
            ]
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        {
            &[]
        }
    };

    let path_var = env
        .get("PATH")
        .cloned()
        .or_else(|| std::env::var("PATH").ok())
        .unwrap_or_default();

    for candidate in candidates {
        let p = Path::new(candidate);
        if p.is_absolute() {
            if p.is_file() {
                return Some(p.to_path_buf());
            }
            continue;
        }
        for dir in std::env::split_paths(&path_var) {
            let full = dir.join(candidate);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

/// Diagnoses common Chromium launch failures from combined stderr/stdout output.
pub fn diagnose_launch_failure(
    output: &str,
    effective_uid: u32,
    setup_command: &str,
) -> Option<BrowserHostDiagnostic> {
    if output.contains(ROOT_SANDBOX_SIGNATURE) {
        return Some(BrowserHostDiagnostic::RunningAsRoot);
    }
    if output.contains(NO_SANDBOX_SIGNATURE) {
        return if effective_uid == 0 {
            Some(BrowserHostDiagnostic::RunningAsRoot)
        } else {
            Some(BrowserHostDiagnostic::SandboxBlocked {
                setup_command: setup_command.to_string(),
            })
        };
    }
    if let Some(pos) = output.find("error while loading shared libraries:") {
        let rest = output[pos + "error while loading shared libraries:".len()..].trim_start();
        if let Some(lib) = rest.split([':', '\n', ' ']).next().filter(|s| !s.is_empty()) {
            return Some(BrowserHostDiagnostic::MissingLibraries {
                setup_command: setup_command.to_string(),
                libraries: vec![lib.to_string()],
            });
        }
    }
    None
}

/// Returns true on Linux if AppArmor unprivileged userns restriction is active without a profile.
pub fn linux_sandbox_blocked() -> bool {
    #[cfg(target_os = "linux")]
    {
        let restricted = std::fs::read_to_string(USERNS_RESTRICTION_PATH)
            .map(|s| s.trim() == "1")
            .unwrap_or(false);
        restricted && !Path::new(APPARMOR_PROFILE_PATH).exists()
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}
