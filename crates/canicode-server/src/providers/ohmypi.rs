#![forbid(unsafe_code)]

//! Oh My Pi (`ohmypi`) `ProviderRuntime` adapter (P4B).
//!
//! Responsibilities:
//! - Implements frozen `traits::ProviderRuntime` (`driver_kind() == "ohmypi"`).
//! - OMP launch settings: binary path, custom models, auto-compaction-off overlay, stop extension,
//!   policy pack (`CANICODE_POLICY_PACK`), wire profile (`CANICODE_OMP_WIRE_PROFILE`), and
//!   strict `0o600` zeroized key-file loading.
//! - **4-way independent profile evaluation**: evaluates `interactive`, `scoped_write`,
//!   `checkout_read_only`, and `supplied_only` strictly independently — never inferring worker
//!   readiness from interactive models, and never letting one unavailable profile poison another.
//! - **Verified listener/profile health** (`ProfileHealthProbe` + live `UnixListenerHealthProbe`):
//!   requires active listener handshake + profile advertisement verification, NEVER bare socket
//!   file existence or systemd unit definitions.
//! - Safe redacted reason codes:
//!   - `REVIEWER_SOCKET_UNAVAILABLE`
//!   - `WORKER_PROFILE_UNSUPPORTED`
//!   - `EFFORT_NOT_GRANTED`
//!   - `CHECKOUT_NOT_ADMITTED`

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use canicode_protocol::p5::{
    CAPABILITY_DECISION_VERSION_V1, CapabilityDecision, CapabilityDecisionScope,
    CapabilityEligibility, CapabilityExposure, CapabilityFreshness, CapabilityReadiness,
    ExecutionBinding, SUPPLIED_ONLY_PROFILE_V1, WireEffortLevel,
};
use canicode_protocol::primitives::{
    ProviderDriverKind, RelativeGrantPath, StrictNonEmptyString, StrictSingleLineId,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Mutex;
use zeroize::Zeroizing;

use crate::providers::acp::{
    AcpSessionBridge, AcpSessionConfig, AcpSpawnSpec, AcpTransport, AcpTransportFactory,
    InteractiveCallbackHandler, StdioAcpTransport, parse_session_extra_options,
    validate_supplied_only_session_config,
};
use crate::terminal::worktree::{is_within_root, verify_registered_worktree};
use crate::providers::TurnOutputStore;
use crate::traits::{
    ProviderCapabilitiesSnapshot, ProviderRuntime, ProviderRuntimeHealth, ProviderTurnHandle,
    ProviderTurnRequest, RunId, TraitError, WorkspaceHandle,
};

pub const OHMYPI_DRIVER_KIND: &str = "ohmypi";

/// Exact safe redacted reason codes required by Acceptance Criterion 2.
pub const REASON_REVIEWER_SOCKET_UNAVAILABLE: &str = "REVIEWER_SOCKET_UNAVAILABLE";
pub const REASON_WORKER_PROFILE_UNSUPPORTED: &str = "WORKER_PROFILE_UNSUPPORTED";
pub const REASON_EFFORT_NOT_GRANTED: &str = "EFFORT_NOT_GRANTED";
pub const REASON_CHECKOUT_NOT_ADMITTED: &str = "CHECKOUT_NOT_ADMITTED";

#[derive(Debug, Error)]
pub enum OhMyPiError {
    #[error("OMP configuration error: {0}")]
    Config(String),
    #[error("OMP key file rejected (redacted): {0}")]
    KeyFile(&'static str),
    #[error("OMP profile denied: {0}")]
    ProfileDenied(&'static str),
}

/// The 4 execution profiles evaluated strictly independently for Oh My Pi.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OmpExecutionProfile {
    Interactive,
    ScopedWrite,
    CheckoutReadOnly,
    SuppliedOnly,
}

impl OmpExecutionProfile {
    pub const ALL: [Self; 4] = [
        Self::Interactive,
        Self::ScopedWrite,
        Self::CheckoutReadOnly,
        Self::SuppliedOnly,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Interactive => "interactive",
            Self::ScopedWrite => "scoped_write",
            Self::CheckoutReadOnly => "checkout_read_only",
            Self::SuppliedOnly => "supplied_only",
        }
    }

    pub const fn operation_id(self) -> &'static str {
        match self {
            Self::Interactive => "ohmypi.profile.interactive",
            Self::ScopedWrite => "ohmypi.profile.scoped_write",
            Self::CheckoutReadOnly => "ohmypi.profile.checkout_read_only",
            Self::SuppliedOnly => "ohmypi.profile.supplied_only",
        }
    }
}

/// Verified health advertisement returned by a live worker/reviewer Unix listener handshake.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedListenerHealth {
    pub ok: bool,
    pub profile: String,
    pub model: String,
    pub efforts: Vec<WireEffortLevel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default)]
    pub supports_supplied_only: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProbeResult {
    Healthy(VerifiedListenerHealth),
    /// Listener absent, stale socket (`ECONNREFUSED`), wrong ownership/mode, symlinked, or timed out.
    SocketUnavailable,
    /// Listener responded, but reported unhealthy or unsupported/malformed profile payload.
    ProfileUnsupported,
}

/// Pluggable health probe verifying live listener & profile health (never bare socket presence
/// or loaded systemd unit definitions!).
#[async_trait]
pub trait ProfileHealthProbe: Send + Sync {
    async fn probe_listener(&self, socket_path: &Path, expected_profile: OmpExecutionProfile) -> ProbeResult;
    async fn probe_interactive_binary(&self, binary_path: &Path) -> Option<String>;
}

/// Production Unix domain socket listener probe enforcing:
/// - canonical non-symlink socket path
/// - socket file type, current UID ownership, strict `0o600` permissions
/// - live `UnixStream::connect` + JSON health handshake (`{"op":"health"}`) with 2s timeout
#[derive(Clone, Default)]
pub struct UnixListenerHealthProbe;

#[async_trait]
impl ProfileHealthProbe for UnixListenerHealthProbe {
    #[cfg(unix)]
    async fn probe_listener(
        &self,
        socket_path: &Path,
        _expected_profile: OmpExecutionProfile,
    ) -> ProbeResult {
        use std::os::unix::fs::{FileTypeExt, MetadataExt};
        use tokio::net::UnixStream;

        let Ok(meta) = fs::symlink_metadata(socket_path) else {
            return ProbeResult::SocketUnavailable;
        };
        if !meta.file_type().is_socket() {
            return ProbeResult::SocketUnavailable;
        }
        let Ok(canonical) = fs::canonicalize(socket_path) else {
            return ProbeResult::SocketUnavailable;
        };
        if canonical != socket_path {
            return ProbeResult::SocketUnavailable;
        }
        let current_uid = nix::unistd::Uid::current().as_raw();
        if meta.uid() != current_uid || (meta.mode() & 0o7777) != 0o600 {
            return ProbeResult::SocketUnavailable;
        }

        // Bare socket presence is NOT sufficient: actively connect and complete health handshake.
        let connect_res = tokio::time::timeout(
            Duration::from_secs(2),
            UnixStream::connect(socket_path),
        )
        .await;
        let Ok(Ok(stream)) = connect_res else {
            return ProbeResult::SocketUnavailable;
        };

        enum HandshakeOutcome {
            TransportFailed,
            MalformedOrUnhealthy,
            Healthy(VerifiedListenerHealth),
        }

        let handshake = tokio::time::timeout(Duration::from_secs(2), async move {
            let (reader, mut writer) = stream.into_split();
            if writer.write_all(b"{\"op\":\"health\"}\n").await.is_err()
                || writer.flush().await.is_err()
            {
                return HandshakeOutcome::TransportFailed;
            }
            let mut buf = BufReader::new(reader.take(64 * 1024));
            let mut line = String::new();
            let Ok(n) = buf.read_line(&mut line).await else {
                return HandshakeOutcome::TransportFailed;
            };
            if n == 0 {
                return HandshakeOutcome::TransportFailed;
            }
            match serde_json::from_str::<VerifiedListenerHealth>(line.trim()) {
                Ok(health) if health.ok && !health.model.trim().is_empty() => {
                    HandshakeOutcome::Healthy(health)
                }
                Ok(_) | Err(_) => HandshakeOutcome::MalformedOrUnhealthy,
            }
        })
        .await;

        match handshake {
            Ok(HandshakeOutcome::Healthy(health)) => ProbeResult::Healthy(health),
            Ok(HandshakeOutcome::MalformedOrUnhealthy) => ProbeResult::ProfileUnsupported,
            Ok(HandshakeOutcome::TransportFailed) | Err(_) => ProbeResult::SocketUnavailable,
        }
    }

    #[cfg(not(unix))]
    async fn probe_listener(
        &self,
        _socket_path: &Path,
        _expected_profile: OmpExecutionProfile,
    ) -> ProbeResult {
        ProbeResult::SocketUnavailable
    }

    async fn probe_interactive_binary(&self, binary_path: &Path) -> Option<String> {
        let Ok(meta) = fs::metadata(binary_path) else {
            return None;
        };
        if !meta.is_file() {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if (meta.permissions().mode() & 0o111) == 0 {
                return None;
            }
        }
        let bin = binary_path.to_path_buf();
        let output = tokio::time::timeout(
            Duration::from_secs(3),
            tokio::process::Command::new(&bin)
                .arg("--version")
                .stdin(std::process::Stdio::null())
                .output(),
        )
        .await
        .ok()?
        .ok()?;
        if !output.status.success() {
            return None;
        }
        let ver = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if ver.is_empty() {
            Some("unknown".to_owned())
        } else {
            Some(ver)
        }
    }
}

/// Configuration for one isolated OMP worker/reviewer profile (`scoped_write`, `checkout_read_only`, `supplied_only`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkerProfileConfig {
    pub launcher_path: PathBuf,
    pub listener_socket: PathBuf,
    /// Admitted root directory for checkout-bound profiles (`None` for `supplied_only`).
    pub admitted_root: Option<PathBuf>,
    pub expected_profile_name: String,
    pub expected_model: String,
    pub configured_efforts: Vec<WireEffortLevel>,
}

/// OMP launch settings covering interactive sessions, policy pack/wire profile, key file,
/// and all 4 independent execution profiles.
#[derive(Clone, Debug)]
pub struct OhMyPiLaunchSettings {
    pub binary_path: PathBuf,
    pub custom_models: Vec<String>,
    pub interactive_efforts: Vec<WireEffortLevel>,
    pub auto_compaction_off_config: Option<PathBuf>,
    pub stop_extension_path: Option<PathBuf>,
    pub policy_pack_path: Option<PathBuf>,
    pub wire_profile_path: Option<PathBuf>,
    pub key_file_path: Option<PathBuf>,
    pub scoped_write: Option<WorkerProfileConfig>,
    pub checkout_read_only: Option<WorkerProfileConfig>,
    pub supplied_only: Option<WorkerProfileConfig>,
    /// Optional private worktree pool root (`CANICODE_OMP_WORKTREE_ROOT`) admitted for registered linked worktrees.
    pub worktree_root: Option<PathBuf>,
    /// When true, requires canonical Nix store launcher paths matching `omp-scoped` / `omp-read-only`.
    pub enforce_nix_launcher_pattern: bool,
}

impl OhMyPiLaunchSettings {
    pub fn interactive_only(binary_path: impl Into<PathBuf>) -> Self {
        Self {
            binary_path: binary_path.into(),
            custom_models: vec!["antigravity/gemini-4-neon".to_owned()],
            interactive_efforts: vec![
                WireEffortLevel::Low,
                WireEffortLevel::Medium,
                WireEffortLevel::High,
                WireEffortLevel::Xhigh,
            ],
            auto_compaction_off_config: None,
            stop_extension_path: None,
            policy_pack_path: None,
            wire_profile_path: None,
            key_file_path: None,
            scoped_write: None,
            checkout_read_only: None,
            supplied_only: None,
            worktree_root: None,
            enforce_nix_launcher_pattern: true,
        }
    }

    pub fn is_managed_wire(&self) -> bool {
        self.policy_pack_path.is_some() || self.wire_profile_path.is_some()
    }
}

/// Validates and loads a key file into zeroized memory.
/// Rejects symlinks, non-files, group/world-readable modes on Unix (`!= 0o600`), and blank files.
/// Never includes path or contents in returned errors.
pub fn load_verified_key_file(path: &Path) -> Result<Zeroizing<String>, OhMyPiError> {
    let meta = fs::symlink_metadata(path).map_err(|_| OhMyPiError::KeyFile("KEY_FILE_UNAVAILABLE"))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(OhMyPiError::KeyFile("KEY_FILE_INVALID_TYPE"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (meta.mode() & 0o7777) != 0o600 {
            return Err(OhMyPiError::KeyFile("KEY_FILE_INSECURE_PERMISSIONS"));
        }
    }
    let raw = fs::read_to_string(path).map_err(|_| OhMyPiError::KeyFile("KEY_FILE_UNREADABLE"))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(OhMyPiError::KeyFile("KEY_FILE_EMPTY"));
    }
    Ok(Zeroizing::new(trimmed.to_owned()))
}

/// Validates a launcher path against the strict Nix store wrapper convention when enforced.
pub fn is_valid_nix_worker_launcher(path: &Path, kind: OmpExecutionProfile) -> bool {
    let Some(s) = path.to_str() else {
        return false;
    };
    let expected_suffixes: &[&str] = match kind {
        OmpExecutionProfile::ScopedWrite => &["-omp-scoped/bin/omp-scoped"],
        OmpExecutionProfile::CheckoutReadOnly => &[
            "-omp-read-only/bin/omp-read-only",
            "-omp-scoped/bin/omp-scoped",
        ],
        OmpExecutionProfile::SuppliedOnly => &["-omp-supplied-only/bin/omp-supplied-only"],
        OmpExecutionProfile::Interactive => return path.is_absolute(),
    };
    let Some(rest) = s.strip_prefix("/nix/store/") else {
        return false;
    };
    expected_suffixes.iter().any(|suffix| {
        rest.strip_suffix(suffix).is_some_and(|hash| {
            hash.len() == 32
                && hash
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
    })
}

fn validate_executable_file(path: &Path) -> bool {
    let Ok(canonical) = fs::canonicalize(path) else {
        return false;
    };
    if canonical != path {
        return false;
    }
    let Ok(meta) = fs::metadata(&canonical) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if (meta.permissions().mode() & 0o111) == 0 {
            return false;
        }
    }
    true
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProfileEvaluationRequest {
    pub profile: OmpExecutionProfile,
    pub requested_model: Option<String>,
    pub requested_effort: Option<WireEffortLevel>,
    pub checkout_path: Option<PathBuf>,
    pub project_repo_root: Option<PathBuf>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProfileEvaluation {
    pub profile: OmpExecutionProfile,
    pub ready: bool,
    pub reason_code: Option<&'static str>,
    pub verified_model: Option<String>,
    pub granted_efforts: Vec<WireEffortLevel>,
    pub decision: CapabilityDecision,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OmpFourWayEvaluation {
    pub interactive: ProfileEvaluation,
    pub scoped_write: ProfileEvaluation,
    pub checkout_read_only: ProfileEvaluation,
    pub supplied_only: ProfileEvaluation,
}

impl OmpFourWayEvaluation {
    pub fn get(&self, profile: OmpExecutionProfile) -> &ProfileEvaluation {
        match profile {
            OmpExecutionProfile::Interactive => &self.interactive,
            OmpExecutionProfile::ScopedWrite => &self.scoped_write,
            OmpExecutionProfile::CheckoutReadOnly => &self.checkout_read_only,
            OmpExecutionProfile::SuppliedOnly => &self.supplied_only,
        }
    }
}

fn make_decision(
    profile: OmpExecutionProfile,
    ready: bool,
    reason_code: Option<&'static str>,
) -> CapabilityDecision {
    let operation = StrictSingleLineId::new(profile.operation_id()).expect("valid static op id");
    if ready {
        CapabilityDecision {
            version: Some(CAPABILITY_DECISION_VERSION_V1),
            operation,
            exposure: CapabilityExposure::Exposed,
            eligibility: CapabilityEligibility::Eligible,
            readiness: CapabilityReadiness::Ready,
            reason: None,
            next_action: None,
            freshness: CapabilityFreshness::Fresh,
            scope: CapabilityDecisionScope::Live,
        }
    } else {
        let code = reason_code.unwrap_or(REASON_WORKER_PROFILE_UNSUPPORTED);
        CapabilityDecision {
            version: Some(CAPABILITY_DECISION_VERSION_V1),
            operation,
            exposure: CapabilityExposure::Exposed,
            eligibility: if code == REASON_EFFORT_NOT_GRANTED || code == REASON_CHECKOUT_NOT_ADMITTED
            {
                CapabilityEligibility::Ineligible
            } else {
                CapabilityEligibility::Eligible
            },
            readiness: CapabilityReadiness::Blocked,
            reason: Some(StrictNonEmptyString::new(code).expect("valid reason code")),
            next_action: None,
            freshness: CapabilityFreshness::Fresh,
            scope: CapabilityDecisionScope::Live,
        }
    }
}

fn deny_eval(profile: OmpExecutionProfile, reason_code: &'static str) -> ProfileEvaluation {
    ProfileEvaluation {
        profile,
        ready: false,
        reason_code: Some(reason_code),
        verified_model: None,
        granted_efforts: Vec::new(),
        decision: make_decision(profile, false, Some(reason_code)),
    }
}

fn verify_checkout_admitted(
    admitted_root: &Path,
    worktree_root: Option<&Path>,
    checkout: &Path,
    project_repo_root: Option<&Path>,
) -> bool {
    let Ok(canon_root) = fs::canonicalize(admitted_root) else {
        return false;
    };
    if !canon_root.is_dir() || canon_root != admitted_root {
        return false;
    }
    let Ok(canon_checkout) = fs::canonicalize(checkout) else {
        return false;
    };
    if !canon_checkout.is_dir() {
        return false;
    }
    if is_within_root(&canon_checkout, &canon_root) {
        if let Some(repo_root) = project_repo_root
            && verify_registered_worktree(repo_root, &canon_checkout).is_err()
        {
            return false;
        }
        return true;
    }
    let (Some(wt_root), Some(repo_root)) = (worktree_root, project_repo_root) else {
        return false;
    };
    let Ok(canon_wt) = fs::canonicalize(wt_root) else {
        return false;
    };
    if !canon_wt.is_dir()
        || canon_wt != wt_root
        || canon_wt == Path::new("/")
        || canon_checkout == canon_wt
        || !is_within_root(&canon_checkout, &canon_wt)
    {
        return false;
    }
    let Ok(canon_repo) = fs::canonicalize(repo_root) else {
        return false;
    };
    if !canon_repo.is_dir() || !is_within_root(&canon_repo, &canon_root) {
        return false;
    }
    verify_registered_worktree(&canon_repo, &canon_checkout)
        .is_ok_and(|verified| verified.is_linked_worktree)
}

/// Checks whether `raw` is a strict Unix `dev:ino` identity (`<u64>:<u64>`).
pub fn is_dev_ino_identity(raw: &str) -> bool {
    let Some((dev, ino)) = raw.split_once(':') else {
        return false;
    };
    !dev.is_empty()
        && !ino.is_empty()
        && dev.bytes().all(|b| b.is_ascii_digit())
        && ino.bytes().all(|b| b.is_ascii_digit())
        && dev.parse::<u64>().is_ok()
        && ino.parse::<u64>().is_ok()
}

/// Computes the canonical Unix `(dev, "dev:ino")` identity for an admitted directory.
pub fn resolve_directory_identity(path: &Path) -> Result<(u64, String), &'static str> {
    let canonical = fs::canonicalize(path).map_err(|_| REASON_CHECKOUT_NOT_ADMITTED)?;
    if canonical != path || canonical == Path::new("/") {
        return Err(REASON_CHECKOUT_NOT_ADMITTED);
    }
    let meta = fs::symlink_metadata(&canonical).map_err(|_| REASON_CHECKOUT_NOT_ADMITTED)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(REASON_CHECKOUT_NOT_ADMITTED);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok((meta.dev(), format!("{}:{}", meta.dev(), meta.ino())))
    }
    #[cfg(not(unix))]
    {
        Ok((0, "0:0".to_owned()))
    }
}

/// Verifies live `dev:ino` directory identity against any caller-supplied identity or `directoryId`.
pub fn verify_binding_directory_identity(
    checkout: &Path,
    binding_identity: &str,
    requested_directory_id: Option<&str>,
) -> Result<(u64, String), &'static str> {
    let (dev, live_id) = resolve_directory_identity(checkout)?;
    if let Some(req_id) = requested_directory_id
        && req_id != live_id
    {
        return Err(REASON_CHECKOUT_NOT_ADMITTED);
    }
    if (is_dev_ino_identity(binding_identity) || binding_identity.contains(':'))
        && binding_identity != live_id
    {
        return Err(REASON_CHECKOUT_NOT_ADMITTED);
    }
    Ok((dev, live_id))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedScopedMount {
    pub path: String,
    pub identity: String,
}

/// Validates and resolves `dev:ino` mount identities for `ExecutionBinding::ScopedWrite` paths,
/// matching `OrchestratorMcpService.ts` (no symlinks, no `.git`, no overlaps, same `dev`).
pub fn resolve_scoped_mounts(
    checkout: &Path,
    checkout_dev: u64,
    grant_paths: &[RelativeGrantPath],
) -> Result<Vec<ResolvedScopedMount>, &'static str> {
    let mut mounts: Vec<ResolvedScopedMount> = Vec::with_capacity(grant_paths.len());
    for grant in grant_paths {
        let rel = grant.as_str();
        if rel.is_empty()
            || rel.len() > 4096
            || rel.chars().any(|c| matches!(c, '\\' | ':' | '*' | '?' | '\0' | '['))
            || rel.split('/').any(|part| {
                part.is_empty()
                    || part == "."
                    || part == ".."
                    || part == ".git"
                    || part.trim() != part
            })
        {
            return Err(REASON_CHECKOUT_NOT_ADMITTED);
        }
        if mounts.iter().any(|m| {
            rel == m.path
                || rel.starts_with(&format!("{}/", m.path))
                || m.path.starts_with(&format!("{rel}/"))
        }) {
            return Err(REASON_CHECKOUT_NOT_ADMITTED);
        }
        let target = checkout.join(rel);
        let real_target = fs::canonicalize(&target).map_err(|_| REASON_CHECKOUT_NOT_ADMITTED)?;
        if real_target != target {
            return Err(REASON_CHECKOUT_NOT_ADMITTED);
        }
        let meta = fs::symlink_metadata(&target).map_err(|_| REASON_CHECKOUT_NOT_ADMITTED)?;
        if meta.file_type().is_symlink() || (!meta.is_file() && !meta.is_dir()) {
            return Err(REASON_CHECKOUT_NOT_ADMITTED);
        }
        #[cfg(unix)]
        let identity = {
            use std::os::unix::fs::MetadataExt;
            if meta.dev() != checkout_dev {
                return Err(REASON_CHECKOUT_NOT_ADMITTED);
            }
            format!("{}:{}", meta.dev(), meta.ino())
        };
        #[cfg(not(unix))]
        let identity = {
            let _ = checkout_dev;
            "0:0".to_owned()
        };
        mounts.push(ResolvedScopedMount {
            path: rel.to_owned(),
            identity,
        });
    }
    Ok(mounts)
}

/// Evaluates ONE execution profile independently with safe redacted reason codes.
pub async fn evaluate_profile(
    settings: &OhMyPiLaunchSettings,
    probe: &dyn ProfileHealthProbe,
    req: &ProfileEvaluationRequest,
) -> ProfileEvaluation {
    match req.profile {
        OmpExecutionProfile::Interactive => {
            if let Some(ref key_path) = settings.key_file_path
                && load_verified_key_file(key_path).is_err()
            {
                return deny_eval(req.profile, REASON_WORKER_PROFILE_UNSUPPORTED);
            }
            if let Some(ref pack_path) = settings.policy_pack_path
                && !pack_path.join("manifest.json").is_file()
            {
                return deny_eval(req.profile, REASON_WORKER_PROFILE_UNSUPPORTED);
            }
            if let Some(ref wire_path) = settings.wire_profile_path
                && !wire_path.is_file()
            {
                return deny_eval(req.profile, REASON_WORKER_PROFILE_UNSUPPORTED);
            }
            if probe.probe_interactive_binary(&settings.binary_path).await.is_none() {
                return deny_eval(req.profile, REASON_WORKER_PROFILE_UNSUPPORTED);
            }
            if let Some(effort) = req.requested_effort
                && !settings.interactive_efforts.contains(&effort)
            {
                return deny_eval(req.profile, REASON_EFFORT_NOT_GRANTED);
            }
            if let Some(ref checkout) = req.checkout_path
                && !checkout.is_dir()
            {
                return deny_eval(req.profile, REASON_CHECKOUT_NOT_ADMITTED);
            }
            let model = req
                .requested_model
                .clone()
                .or_else(|| settings.custom_models.first().cloned());
            ProfileEvaluation {
                profile: OmpExecutionProfile::Interactive,
                ready: true,
                reason_code: None,
                verified_model: model,
                granted_efforts: settings.interactive_efforts.clone(),
                decision: make_decision(OmpExecutionProfile::Interactive, true, None),
            }
        }

        OmpExecutionProfile::ScopedWrite
        | OmpExecutionProfile::CheckoutReadOnly
        | OmpExecutionProfile::SuppliedOnly => {
            let worker_cfg = match req.profile {
                OmpExecutionProfile::ScopedWrite => settings.scoped_write.as_ref(),
                OmpExecutionProfile::CheckoutReadOnly => settings.checkout_read_only.as_ref(),
                OmpExecutionProfile::SuppliedOnly => settings.supplied_only.as_ref(),
                OmpExecutionProfile::Interactive => unreachable!(),
            };
            let Some(cfg) = worker_cfg else {
                return deny_eval(req.profile, REASON_WORKER_PROFILE_UNSUPPORTED);
            };

            // 1. Verify launcher binary (strict Nix store pattern when enforced + canonical executable).
            if settings.enforce_nix_launcher_pattern
                && !is_valid_nix_worker_launcher(&cfg.launcher_path, req.profile)
            {
                return deny_eval(req.profile, REASON_WORKER_PROFILE_UNSUPPORTED);
            }
            if !validate_executable_file(&cfg.launcher_path) {
                return deny_eval(req.profile, REASON_WORKER_PROFILE_UNSUPPORTED);
            }

            // 2. Verify LIVE listener & profile health (never bare socket existence or unit files).
            let health = match probe
                .probe_listener(&cfg.listener_socket, req.profile)
                .await
            {
                ProbeResult::Healthy(h) => h,
                ProbeResult::SocketUnavailable => {
                    return deny_eval(req.profile, REASON_REVIEWER_SOCKET_UNAVAILABLE);
                }
                ProbeResult::ProfileUnsupported => {
                    return deny_eval(req.profile, REASON_WORKER_PROFILE_UNSUPPORTED);
                }
            };

            // 3. Cross-check advertised profile name, supplied_only flag, and bound model.
            if health.profile != cfg.expected_profile_name
                || health.model != cfg.expected_model
                || (req.profile == OmpExecutionProfile::SuppliedOnly
                    && !health.supports_supplied_only)
            {
                return deny_eval(req.profile, REASON_WORKER_PROFILE_UNSUPPORTED);
            }
            if let Some(ref requested_model) = req.requested_model
                && requested_model != &health.model
            {
                return deny_eval(req.profile, REASON_WORKER_PROFILE_UNSUPPORTED);
            }

            // 4. Intersect configured efforts with listener-verified granted efforts.
            let granted_efforts: Vec<WireEffortLevel> = cfg
                .configured_efforts
                .iter()
                .copied()
                .filter(|e| health.efforts.contains(e))
                .collect();
            if granted_efforts.is_empty() {
                return deny_eval(req.profile, REASON_EFFORT_NOT_GRANTED);
            }
            if let Some(effort) = req.requested_effort
                && !granted_efforts.contains(&effort)
            {
                return deny_eval(req.profile, REASON_EFFORT_NOT_GRANTED);
            }

            // 5. Checkout admission check:
            //    - `supplied_only` MUST reject any checkout/worktree path (zero-checkout profile).
            //    - `scoped_write` / `checkout_read_only` MUST verify admitted root & registered checkout.
            match req.profile {
                OmpExecutionProfile::SuppliedOnly => {
                    if req.checkout_path.is_some() || cfg.admitted_root.is_some() {
                        return deny_eval(req.profile, REASON_CHECKOUT_NOT_ADMITTED);
                    }
                }
                OmpExecutionProfile::ScopedWrite | OmpExecutionProfile::CheckoutReadOnly => {
                    let Some(admitted_root) = cfg.admitted_root.as_deref() else {
                        return deny_eval(req.profile, REASON_CHECKOUT_NOT_ADMITTED);
                    };
                    if let Some(checkout) = req.checkout_path.as_deref() {
                        if !verify_checkout_admitted(
                            admitted_root,
                            settings.worktree_root.as_deref(),
                            checkout,
                            req.project_repo_root.as_deref(),
                        ) {
                            return deny_eval(req.profile, REASON_CHECKOUT_NOT_ADMITTED);
                        }
                    } else if admitted_root == Path::new("/")
                        || !fs::canonicalize(admitted_root)
                            .is_ok_and(|c| c == admitted_root && c.is_dir())
                    {
                        return deny_eval(req.profile, REASON_CHECKOUT_NOT_ADMITTED);
                    }
                }
                OmpExecutionProfile::Interactive => unreachable!(),
            }

            ProfileEvaluation {
                profile: req.profile,
                ready: true,
                reason_code: None,
                verified_model: Some(health.model),
                granted_efforts,
                decision: make_decision(req.profile, true, None),
            }
        }
    }
}

/// Evaluates all 4 execution profiles (`interactive`, `scoped_write`, `checkout_read_only`,
/// `supplied_only`) independently in one matrix.
pub async fn evaluate_four_way_profiles(
    settings: &OhMyPiLaunchSettings,
    probe: &dyn ProfileHealthProbe,
    checkout_path: Option<&Path>,
    project_repo_root: Option<&Path>,
    requested_effort: Option<WireEffortLevel>,
) -> OmpFourWayEvaluation {
    let interactive = evaluate_profile(
        settings,
        probe,
        &ProfileEvaluationRequest {
            profile: OmpExecutionProfile::Interactive,
            requested_model: None,
            requested_effort,
            checkout_path: checkout_path.map(Path::to_path_buf),
            project_repo_root: project_repo_root.map(Path::to_path_buf),
        },
    )
    .await;

    let scoped_write = evaluate_profile(
        settings,
        probe,
        &ProfileEvaluationRequest {
            profile: OmpExecutionProfile::ScopedWrite,
            requested_model: None,
            requested_effort,
            checkout_path: checkout_path.map(Path::to_path_buf),
            project_repo_root: project_repo_root.map(Path::to_path_buf),
        },
    )
    .await;

    let checkout_read_only = evaluate_profile(
        settings,
        probe,
        &ProfileEvaluationRequest {
            profile: OmpExecutionProfile::CheckoutReadOnly,
            requested_model: None,
            requested_effort,
            checkout_path: checkout_path.map(Path::to_path_buf),
            project_repo_root: project_repo_root.map(Path::to_path_buf),
        },
    )
    .await;

    let supplied_only = evaluate_profile(
        settings,
        probe,
        &ProfileEvaluationRequest {
            profile: OmpExecutionProfile::SuppliedOnly,
            requested_model: None,
            requested_effort,
            // Zero-checkout profile: never pass a checkout path into supplied_only baseline check.
            checkout_path: None,
            project_repo_root: None,
        },
    )
    .await;

    OmpFourWayEvaluation {
        interactive,
        scoped_write,
        checkout_read_only,
        supplied_only,
    }
}

struct ActiveOmpTurn {
    bridge: Arc<AcpSessionBridge>,
    session_id: String,
}

/// Oh My Pi `ProviderRuntime` adapter implementing `crates/canicode-server/src/traits.rs`.
pub struct OhMyPiRuntime {
    settings: OhMyPiLaunchSettings,
    probe: Arc<dyn ProfileHealthProbe>,
    transport_factory: AcpTransportFactory,
    interactive_handler: Option<Arc<dyn InteractiveCallbackHandler>>,
    active_turns: Mutex<HashMap<RunId, ActiveOmpTurn>>,
    turn_outputs: TurnOutputStore,
}

impl OhMyPiRuntime {
    pub fn new(settings: OhMyPiLaunchSettings) -> Self {
        let factory: AcpTransportFactory =
            Arc::new(|spec| Ok(Arc::new(StdioAcpTransport::spawn(spec)?)));
        Self {
            settings,
            probe: Arc::new(UnixListenerHealthProbe),
            transport_factory: factory,
            interactive_handler: None,
            active_turns: Mutex::new(HashMap::new()),
            turn_outputs: TurnOutputStore::default(),
        }
    }

    pub fn with_turn_outputs(mut self, turn_outputs: TurnOutputStore) -> Self {
        self.turn_outputs = turn_outputs;
        self
    }

    pub fn with_probe(mut self, probe: Arc<dyn ProfileHealthProbe>) -> Self {
        self.probe = probe;
        self
    }

    pub fn with_transport_factory(mut self, factory: AcpTransportFactory) -> Self {
        self.transport_factory = factory;
        self
    }

    pub fn with_interactive_handler(mut self, handler: Arc<dyn InteractiveCallbackHandler>) -> Self {
        self.interactive_handler = Some(handler);
        self
    }

    pub fn settings(&self) -> &OhMyPiLaunchSettings {
        &self.settings
    }

    pub async fn evaluate_four_way(
        &self,
        checkout_path: Option<&Path>,
        project_repo_root: Option<&Path>,
        requested_effort: Option<WireEffortLevel>,
    ) -> OmpFourWayEvaluation {
        evaluate_four_way_profiles(
            &self.settings,
            self.probe.as_ref(),
            checkout_path,
            project_repo_root,
            requested_effort,
        )
        .await
    }

    fn parse_profile_and_binding(
        request: &ProviderTurnRequest,
    ) -> Result<(OmpExecutionProfile, ExecutionBinding), TraitError> {
        let explicit_binding = request.options.contains_key("binding");
        let binding: ExecutionBinding = match request.options.get("binding") {
            Some(v) => serde_json::from_value(v.clone())
                .map_err(|e| TraitError::InvalidArgument(format!("invalid binding: {e}")))?,
            None => ExecutionBinding::Interactive,
        };
        binding
            .validate()
            .map_err(|e| TraitError::InvalidArgument(e.to_owned()))?;
        let profile = match &binding {
            ExecutionBinding::Interactive => OmpExecutionProfile::Interactive,
            ExecutionBinding::ScopedWrite { .. } => OmpExecutionProfile::ScopedWrite,
            ExecutionBinding::CheckoutReadOnly { .. } => OmpExecutionProfile::CheckoutReadOnly,
            ExecutionBinding::SuppliedOnly { .. } => OmpExecutionProfile::SuppliedOnly,
        };

        // Never silently downgrade an isolated request to interactive when `binding` is absent or mismatched.
        if let Some(iso) = request.options.get("isolation").and_then(Value::as_str) {
            let iso_matches = match profile {
                OmpExecutionProfile::Interactive => iso == "interactive",
                OmpExecutionProfile::ScopedWrite => {
                    matches!(iso, "scoped_write" | "scoped")
                }
                OmpExecutionProfile::CheckoutReadOnly => {
                    matches!(iso, "read_only" | "checkout_read_only")
                }
                OmpExecutionProfile::SuppliedOnly => iso == "supplied_only",
            };
            if !iso_matches {
                return if !explicit_binding {
                    Err(TraitError::Unauthorized(
                        REASON_WORKER_PROFILE_UNSUPPORTED.to_owned(),
                    ))
                } else {
                    Err(TraitError::InvalidArgument(format!(
                        "isolation `{iso}` contradicts execution binding `{}`",
                        profile.as_str()
                    )))
                };
            }
        }
        if let Some(opt_profile) = request.options.get("profile").and_then(Value::as_str) {
            let profile_matches = match profile {
                OmpExecutionProfile::Interactive => opt_profile == "interactive",
                OmpExecutionProfile::ScopedWrite => opt_profile == "scoped_write",
                OmpExecutionProfile::CheckoutReadOnly => opt_profile == "checkout_read_only",
                OmpExecutionProfile::SuppliedOnly => {
                    opt_profile == "supplied_only" || opt_profile == SUPPLIED_ONLY_PROFILE_V1
                }
            };
            if !profile_matches {
                return if !explicit_binding {
                    Err(TraitError::Unauthorized(
                        REASON_WORKER_PROFILE_UNSUPPORTED.to_owned(),
                    ))
                } else {
                    Err(TraitError::InvalidArgument(format!(
                        "profile `{opt_profile}` contradicts execution binding `{}`",
                        profile.as_str()
                    )))
                };
            }
        }
        Ok((profile, binding))
    }

    fn build_launch_env(
        &self,
        profile: OmpExecutionProfile,
    ) -> Result<(BTreeMap<String, String>, bool), TraitError> {
        let mut env = BTreeMap::new();
        if profile != OmpExecutionProfile::Interactive {
            // Isolated worker launchers run with a clean environment.
            return Ok((env, true));
        }
        env.insert("AGY_TURN_TIMEOUT_MIN".to_owned(), "0".to_owned());
        if let Some(ref pack) = self.settings.policy_pack_path {
            env.insert(
                "CANICODE_POLICY_PACK".to_owned(),
                pack.to_string_lossy().into_owned(),
            );
        }
        if let Some(ref wire) = self.settings.wire_profile_path {
            env.insert(
                "CANICODE_OMP_WIRE_PROFILE".to_owned(),
                wire.to_string_lossy().into_owned(),
            );
        }
        if let Some(ref cfg) = self.settings.auto_compaction_off_config {
            env.insert(
                "PI_CONFIG_FILES".to_owned(),
                cfg.to_string_lossy().into_owned(),
            );
        }
        if let Some(ref key_path) = self.settings.key_file_path {
            let secret = load_verified_key_file(key_path)
                .map_err(|e| TraitError::Unauthorized(e.to_string()))?;
            env.insert("CANICODE_OMP_SESSION_TOKEN".to_owned(), (*secret).clone());
        }
        Ok((env, self.settings.is_managed_wire()))
    }
}

#[async_trait]
impl ProviderRuntime for OhMyPiRuntime {
    fn driver_kind(&self) -> ProviderDriverKind {
        ProviderDriverKind::new(OHMYPI_DRIVER_KIND).expect("valid ohmypi slug")
    }

    async fn start_turn(
        &self,
        request: ProviderTurnRequest,
    ) -> Result<ProviderTurnHandle, TraitError> {
        let (profile, binding) = Self::parse_profile_and_binding(&request)?;
        let requested_effort = request
            .options
            .get("effort")
            .or_else(|| request.options.get("thinking"))
            .and_then(Value::as_str)
            .map(|raw| {
                WireEffortLevel::parse_strict(raw)
                    .ok_or_else(|| TraitError::InvalidArgument("invalid wire effort".to_owned()))
            })
            .transpose()?;

        let checkout_for_eval = match &binding {
            ExecutionBinding::SuppliedOnly { .. } => request.workspace.worktree_path.clone(),
            ExecutionBinding::ScopedWrite { checkout, .. }
            | ExecutionBinding::CheckoutReadOnly { checkout, .. } => {
                Some(PathBuf::from(checkout.as_str()))
            }
            ExecutionBinding::Interactive => Some(request.workspace.effective_root().to_path_buf()),
        };

        let eval = evaluate_profile(
            &self.settings,
            self.probe.as_ref(),
            &ProfileEvaluationRequest {
                profile,
                requested_model: Some(request.model.clone()),
                requested_effort,
                checkout_path: checkout_for_eval,
                project_repo_root: match &binding {
                    ExecutionBinding::ScopedWrite { .. }
                    | ExecutionBinding::CheckoutReadOnly { .. } => {
                        Some(request.workspace.workspace_root.clone())
                    }
                    _ => None,
                },
            },
        )
        .await;

        if !eval.ready {
            let reason = eval.reason_code.unwrap_or(REASON_WORKER_PROFILE_UNSUPPORTED);
            return Err(TraitError::Unauthorized(reason.to_owned()));
        }

        let runtime_mode = request
            .options
            .get("runtimeMode")
            .and_then(Value::as_str)
            .unwrap_or("approval-required")
            .to_owned();

        let extra_opts = parse_session_extra_options(&request.options);
        let resolved_effort = match requested_effort {
            Some(e) => Some(e),
            None => eval.granted_efforts.first().copied(),
        };
        if profile != OmpExecutionProfile::Interactive && resolved_effort.is_none() {
            return Err(TraitError::Unauthorized(REASON_EFFORT_NOT_GRANTED.to_owned()));
        }

        let mut acp_config = AcpSessionConfig {
            cwd: match &binding {
                ExecutionBinding::SuppliedOnly { .. } => PathBuf::from("/"),
                ExecutionBinding::ScopedWrite { checkout, .. }
                | ExecutionBinding::CheckoutReadOnly { checkout, .. } => {
                    PathBuf::from(checkout.as_str())
                }
                ExecutionBinding::Interactive => request.workspace.effective_root().to_path_buf(),
            },
            worktree_path: request.workspace.worktree_path.clone(),
            runtime_mode,
            interaction_mode: extra_opts.interaction_mode,
            model: request.model.clone(),
            effort: resolved_effort.map(|e| e.as_str().to_owned()),
            resume_session_id: request
                .resume_cursor
                .as_ref()
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            resume_method: extra_opts.resume_method,
            auth_method_id: extra_opts.auth_method_id,
            authenticate_eagerly: extra_opts.authenticate_eagerly,
            authenticate_on_auth_required: extra_opts.authenticate_on_auth_required,
            withhold_project_stdio: profile != OmpExecutionProfile::Interactive
                || extra_opts.withhold_project_stdio,
            extra_roots: extra_opts.extra_roots,
            additional_directories: extra_opts.additional_directories,
            mcp_servers: extra_opts.mcp_servers,
            attachments: extra_opts.attachments,
            binding: binding.clone(),
            capability_decision: Some(eval.decision.clone()),
            worker_contract: None,
            visual_preferences: None,
        };

        if let ExecutionBinding::SuppliedOnly {
            ref packet_sha256, ..
        } = acp_config.binding
        {
            validate_supplied_only_session_config(&acp_config, &request.prompt, packet_sha256)
                .map_err(TraitError::from)?;
        }

        // Isolated delegations require a fresh, non-managed launch without extra roots or caller MCP servers.
        if profile != OmpExecutionProfile::Interactive {
            if self.settings.is_managed_wire() {
                return Err(TraitError::Unauthorized(
                    REASON_WORKER_PROFILE_UNSUPPORTED.to_owned(),
                ));
            }
            if request.resume_cursor.is_some()
                || !acp_config.extra_roots.is_empty()
                || !acp_config.additional_directories.is_empty()
                || !acp_config.mcp_servers.is_empty()
            {
                return Err(TraitError::Unauthorized(
                    "ISOLATED_DELEGATION_REQUIRES_FRESH_LAUNCH".to_owned(),
                ));
            }
        }

        let requested_dir_id = request.options.get("directoryId").and_then(Value::as_str);
        let (command, args) = match (&profile, &binding) {
            (OmpExecutionProfile::Interactive, _) => {
                let mut args = vec!["acp".to_owned()];
                if !self.settings.is_managed_wire()
                    && let Some(ref ext) = self.settings.stop_extension_path
                {
                    args.push("--extension".to_owned());
                    args.push(ext.to_string_lossy().into_owned());
                }
                (self.settings.binary_path.clone(), args)
            }
            (
                OmpExecutionProfile::ScopedWrite,
                ExecutionBinding::ScopedWrite {
                    checkout,
                    identity,
                    paths,
                },
            ) => {
                let cfg = self.settings.scoped_write.as_ref().ok_or_else(|| {
                    TraitError::Unauthorized(REASON_WORKER_PROFILE_UNSUPPORTED.to_owned())
                })?;
                let effort_arg = resolved_effort.ok_or_else(|| {
                    TraitError::Unauthorized(REASON_EFFORT_NOT_GRANTED.to_owned())
                })?;
                let checkout_path = Path::new(checkout.as_str());
                if let Some(ref wt) = request.workspace.worktree_path
                    && fs::canonicalize(wt).ok().as_deref() != Some(checkout_path)
                {
                    return Err(TraitError::Unauthorized(
                        REASON_CHECKOUT_NOT_ADMITTED.to_owned(),
                    ));
                }
                let (checkout_dev, directory_id) = verify_binding_directory_identity(
                    checkout_path,
                    identity.as_str(),
                    requested_dir_id,
                )
                .map_err(|code| TraitError::Unauthorized(code.to_owned()))?;
                let mounts = resolve_scoped_mounts(checkout_path, checkout_dev, paths)
                    .map_err(|code| TraitError::Unauthorized(code.to_owned()))?;
                if let Some(expected_mounts_val) = request.options.get("mounts") {
                    let expected_mounts: Vec<ResolvedScopedMount> =
                        serde_json::from_value(expected_mounts_val.clone()).map_err(|_| {
                            TraitError::Unauthorized(REASON_CHECKOUT_NOT_ADMITTED.to_owned())
                        })?;
                    if expected_mounts != mounts {
                        return Err(TraitError::Unauthorized(
                            REASON_CHECKOUT_NOT_ADMITTED.to_owned(),
                        ));
                    }
                }
                let requested_role = request
                    .options
                    .get("scopeRole")
                    .or_else(|| request.options.get("role"))
                    .and_then(Value::as_str)
                    .unwrap_or("leaf");
                if !matches!(requested_role, "coordinator" | "leaf" | "reviewer") {
                    return Err(TraitError::InvalidArgument(format!(
                        "unsupported scoped role `{requested_role}`"
                    )));
                }
                let effective_role = if mounts.is_empty() {
                    "reviewer"
                } else {
                    requested_role
                };
                let relay = if requested_role == "coordinator" {
                    let Some(r) = request
                        .options
                        .get("coordinatorRelay")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && *s != "-")
                    else {
                        return Err(TraitError::Unauthorized(
                            "MISSING_SCOPED_COORDINATOR_CREDENTIAL".to_owned(),
                        ));
                    };
                    acp_config.mcp_servers.push(json!({
                        "type": "http",
                        "name": "t3-code",
                        "url": "http://127.0.0.1:8318/mcp",
                        "headers": [],
                    }));
                    r.to_owned()
                } else {
                    "-".to_owned()
                };
                // Matches `omp-scoped` argv contract in `packages/provider-ohmypi/src/server/adapter.ts`.
                let mut args = vec![
                    checkout.as_str().to_owned(),
                    directory_id,
                    effort_arg.as_str().to_owned(),
                    effective_role.to_owned(),
                    relay,
                ];
                for mount in mounts {
                    args.push(mount.path);
                    args.push(mount.identity);
                }
                (cfg.launcher_path.clone(), args)
            }
            (
                OmpExecutionProfile::CheckoutReadOnly,
                ExecutionBinding::CheckoutReadOnly { checkout, identity },
            ) => {
                let cfg = self.settings.checkout_read_only.as_ref().ok_or_else(|| {
                    TraitError::Unauthorized(REASON_WORKER_PROFILE_UNSUPPORTED.to_owned())
                })?;
                let effort_arg = resolved_effort.ok_or_else(|| {
                    TraitError::Unauthorized(REASON_EFFORT_NOT_GRANTED.to_owned())
                })?;
                let checkout_path = Path::new(checkout.as_str());
                if let Some(ref wt) = request.workspace.worktree_path
                    && fs::canonicalize(wt).ok().as_deref() != Some(checkout_path)
                {
                    return Err(TraitError::Unauthorized(
                        REASON_CHECKOUT_NOT_ADMITTED.to_owned(),
                    ));
                }
                let (_, directory_id) = verify_binding_directory_identity(
                    checkout_path,
                    identity.as_str(),
                    requested_dir_id,
                )
                .map_err(|code| TraitError::Unauthorized(code.to_owned()))?;
                // Matches `omp-read-only` ([cwd, directoryId, effort]) and
                // `omp-scoped` reviewer role ([cwd, directoryId, effort, "reviewer", "-"]).
                let mut args = vec![
                    checkout.as_str().to_owned(),
                    directory_id,
                    effort_arg.as_str().to_owned(),
                ];
                if cfg.launcher_path.file_name() == Some(std::ffi::OsStr::new("omp-scoped")) {
                    args.push("reviewer".to_owned());
                    args.push("-".to_owned());
                }
                (cfg.launcher_path.clone(), args)
            }
            (OmpExecutionProfile::SuppliedOnly, ExecutionBinding::SuppliedOnly { .. }) => {
                let cfg = self.settings.supplied_only.as_ref().ok_or_else(|| {
                    TraitError::Unauthorized(REASON_WORKER_PROFILE_UNSUPPORTED.to_owned())
                })?;
                let effort_arg = resolved_effort.ok_or_else(|| {
                    TraitError::Unauthorized(REASON_EFFORT_NOT_GRANTED.to_owned())
                })?;
                (
                    cfg.launcher_path.clone(),
                    vec![
                        SUPPLIED_ONLY_PROFILE_V1.to_owned(),
                        effort_arg.as_str().to_owned(),
                    ],
                )
            }
            _ => {
                return Err(TraitError::Unauthorized(
                    REASON_WORKER_PROFILE_UNSUPPORTED.to_owned(),
                ));
            }
        };

        let (env, clear_env) = self.build_launch_env(profile)?;
        let spawn_spec = AcpSpawnSpec {
            command,
            args,
            cwd: if profile == OmpExecutionProfile::Interactive {
                Some(acp_config.cwd.clone())
            } else {
                Some(PathBuf::from("/"))
            },
            env,
            clear_env,
        };

        let transport: Arc<dyn AcpTransport> =
            (self.transport_factory)(&spawn_spec).map_err(TraitError::from)?;
        let bridge = Arc::new(AcpSessionBridge::new(transport));
        let handler = if profile == OmpExecutionProfile::SuppliedOnly {
            None
        } else {
            self.interactive_handler.as_deref()
        };
        let output = match bridge
            .run_turn(&acp_config, &request.prompt, handler)
            .await
        {
            Ok(out) => out,
            Err(err) => {
                let _ = bridge.shutdown().await;
                return Err(TraitError::from(err));
            }
        };

        self.turn_outputs
            .record(request.run_id.as_str(), output.assistant_text.clone());
        self.active_turns.lock().await.insert(
            request.run_id.clone(),
            ActiveOmpTurn {
                bridge,
                session_id: output.session_id.clone(),
            },
        );

        Ok(ProviderTurnHandle {
            run_id: request.run_id,
            provider_session_id: output.session_id,
            provider_turn_id: Some(format!("omp-turn:{}", request.provider_instance_id)),
        })
    }

    async fn interrupt_turn(&self, run_id: &RunId) -> Result<(), TraitError> {
        let active = self.active_turns.lock().await.remove(run_id);
        let Some(turn) = active else {
            return Err(TraitError::NotFound(format!(
                "no active OMP turn for run {}",
                run_id.as_str()
            )));
        };
        let cancel_res = turn.bridge.cancel_session(&turn.session_id).await;
        let _ = turn.bridge.shutdown().await;
        cancel_res.map_err(TraitError::from)
    }

    async fn capabilities(
        &self,
        workspace: &WorkspaceHandle,
    ) -> Result<ProviderCapabilitiesSnapshot, TraitError> {
        let matrix = self
            .evaluate_four_way(
                Some(workspace.effective_root()),
                Some(&workspace.workspace_root),
                None,
            )
            .await;
        let mut metadata = BTreeMap::new();
        for profile in OmpExecutionProfile::ALL {
            let eval = matrix.get(profile);
            metadata.insert(
                profile.as_str().to_owned(),
                json!({
                    "ready": eval.ready,
                    "reason": eval.reason_code,
                    "model": eval.verified_model,
                    "efforts": eval.granted_efforts,
                    "decision": eval.decision,
                }),
            );
        }
        Ok(ProviderCapabilitiesSnapshot {
            driver: self.driver_kind(),
            models: self.settings.custom_models.clone(),
            supports_read_only_scope: matrix.checkout_read_only.ready,
            supports_supplied_only: matrix.supplied_only.ready,
            metadata,
        })
    }

    async fn health(&self) -> Result<ProviderRuntimeHealth, TraitError> {
        let version = self
            .probe
            .probe_interactive_binary(&self.settings.binary_path)
            .await;
        let matrix = self.evaluate_four_way(None, None, None).await;
        let available = matrix.interactive.ready
            || matrix.scoped_write.ready
            || matrix.checkout_read_only.ready
            || matrix.supplied_only.ready;
        let diagnostic = if available {
            None
        } else {
            Some(
                matrix
                    .checkout_read_only
                    .reason_code
                    .or(matrix.interactive.reason_code)
                    .unwrap_or(REASON_WORKER_PROFILE_UNSUPPORTED)
                    .to_owned(),
            )
        };
        Ok(ProviderRuntimeHealth {
            available,
            version,
            diagnostic,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    use crate::providers::acp::{JsonRpcMessage, RecordedAcpTransport};
    use crate::traits::ProjectId;
    use canicode_protocol::p5::SuppliedOnlyProfileV1;
    use canicode_protocol::primitives::{CanonicalAbsPath, Sha256Hex};
    use sha2::{Digest, Sha256};

    struct ScriptedProbe {
        interactive_version: Option<String>,
        responses: BTreeMap<OmpExecutionProfile, ProbeResult>,
    }

    #[async_trait]
    impl ProfileHealthProbe for ScriptedProbe {
        async fn probe_listener(
            &self,
            _socket_path: &Path,
            expected_profile: OmpExecutionProfile,
        ) -> ProbeResult {
            self.responses
                .get(&expected_profile)
                .cloned()
                .unwrap_or(ProbeResult::SocketUnavailable)
        }

        async fn probe_interactive_binary(&self, _binary_path: &Path) -> Option<String> {
            self.interactive_version.clone()
        }
    }

    fn make_executable_file(path: &Path) {
        fs::write(path, "#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    fn init_repo_and_worktree(base: &Path) -> (PathBuf, PathBuf) {
        use std::io::Write;
        use std::process::Stdio;

        let repo = base.join("repo");
        fs::create_dir(&repo).unwrap();
        let git = |args: &[&str], stdin_bytes: Option<&[u8]>| -> String {
            let mut cmd = Command::new("git");
            cmd.current_dir(&repo)
                .args(args)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            if stdin_bytes.is_some() {
                cmd.stdin(Stdio::piped());
            }
            let mut child = cmd.spawn().expect("git spawn");
            if let Some(bytes) = stdin_bytes {
                child.stdin.take().unwrap().write_all(bytes).unwrap();
            }
            let out = child.wait_with_output().expect("git wait");
            assert!(
                out.status.success(),
                "git {args:?} failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        };
        git(&["init", "-b", "main"], None);
        fs::write(repo.join("a.txt"), "hello\n").unwrap();
        git(&["add", "a.txt"], None);
        let tree = git(&["write-tree"], None);
        let commit_payload = format!(
            "tree {tree}\nauthor Fixture <fixture@example.invalid> 1700000000 +0000\ncommitter Fixture <fixture@example.invalid> 1700000000 +0000\n\ninit\n"
        );
        let commit = git(
            &["hash-object", "-t", "commit", "-w", "--stdin"],
            Some(commit_payload.as_bytes()),
        );
        git(&["update-ref", "refs/heads/main", &commit], None);
        let wt = base.join("admitted-root").join("wt-1");
        fs::create_dir_all(wt.parent().unwrap()).unwrap();
        git(&["worktree", "add", "-b", "wt", wt.to_str().unwrap()], None);
        (fs::canonicalize(repo).unwrap(), fs::canonicalize(wt).unwrap())
    }

    #[tokio::test]
    async fn four_way_independent_profile_evaluation_and_redacted_reason_codes() {
        let tmp = tempfile::tempdir().unwrap();
        let (repo, wt) = init_repo_and_worktree(tmp.path());
        let admitted_root = fs::canonicalize(tmp.path().join("admitted-root")).unwrap();

        let bin = tmp.path().join("omp");
        let launcher_scoped = tmp.path().join("omp-scoped");
        let launcher_ro = tmp.path().join("omp-read-only");
        let launcher_so = tmp.path().join("omp-supplied-only");
        for p in [&bin, &launcher_scoped, &launcher_ro, &launcher_so] {
            make_executable_file(p);
        }

        let mut settings = OhMyPiLaunchSettings::interactive_only(&bin);
        settings.enforce_nix_launcher_pattern = false;
        settings.scoped_write = Some(WorkerProfileConfig {
            launcher_path: launcher_scoped.clone(),
            listener_socket: tmp.path().join("scoped.sock"),
            admitted_root: Some(admitted_root.clone()),
            expected_profile_name: "scoped_write".to_owned(),
            expected_model: "openai-codex/gpt-6.3-astra".to_owned(),
            configured_efforts: vec![WireEffortLevel::High, WireEffortLevel::Xhigh],
        });
        settings.checkout_read_only = Some(WorkerProfileConfig {
            launcher_path: launcher_ro.clone(),
            listener_socket: tmp.path().join("ro.sock"),
            admitted_root: Some(admitted_root.clone()),
            expected_profile_name: "checkout_read_only".to_owned(),
            expected_model: "antigravity/gemini-4-neon".to_owned(),
            configured_efforts: vec![WireEffortLevel::Low, WireEffortLevel::High],
        });
        settings.supplied_only = Some(WorkerProfileConfig {
            launcher_path: launcher_so.clone(),
            listener_socket: tmp.path().join("so.sock"),
            admitted_root: None,
            expected_profile_name: "supplied_only.v1".to_owned(),
            expected_model: "antigravity/gemini-4-neon".to_owned(),
            configured_efforts: vec![WireEffortLevel::High, WireEffortLevel::Xhigh],
        });

        // Probe: interactive healthy, scoped_write socket unavailable, checkout_read_only healthy
        // (only low/high), supplied_only healthy (high/xhigh).
        let mut responses = BTreeMap::new();
        responses.insert(OmpExecutionProfile::ScopedWrite, ProbeResult::SocketUnavailable);
        responses.insert(
            OmpExecutionProfile::CheckoutReadOnly,
            ProbeResult::Healthy(VerifiedListenerHealth {
                ok: true,
                profile: "checkout_read_only".to_owned(),
                model: "antigravity/gemini-4-neon".to_owned(),
                efforts: vec![WireEffortLevel::Low, WireEffortLevel::High],
                version: Some("19.4".to_owned()),
                supports_supplied_only: false,
            }),
        );
        responses.insert(
            OmpExecutionProfile::SuppliedOnly,
            ProbeResult::Healthy(VerifiedListenerHealth {
                ok: true,
                profile: "supplied_only.v1".to_owned(),
                model: "antigravity/gemini-4-neon".to_owned(),
                efforts: vec![WireEffortLevel::High, WireEffortLevel::Xhigh],
                version: Some("19.4".to_owned()),
                supports_supplied_only: true,
            }),
        );
        let probe = ScriptedProbe {
            interactive_version: Some("19.4.0".to_owned()),
            responses,
        };

        // 1. 4-way independence at effort=high: interactive/RO/supplied_only READY while scoped_write is REVIEWER_SOCKET_UNAVAILABLE.
        let matrix = evaluate_four_way_profiles(
            &settings,
            &probe,
            Some(&wt),
            Some(&repo),
            Some(WireEffortLevel::High),
        )
        .await;
        assert!(matrix.interactive.ready);
        assert!(!matrix.scoped_write.ready);
        assert_eq!(
            matrix.scoped_write.reason_code,
            Some(REASON_REVIEWER_SOCKET_UNAVAILABLE)
        );
        assert!(matrix.checkout_read_only.ready);
        assert!(matrix.supplied_only.ready);

        // 2. Requesting effort=xhigh on checkout_read_only yields EFFORT_NOT_GRANTED while supplied_only stays READY!
        let ro_xhigh = evaluate_profile(
            &settings,
            &probe,
            &ProfileEvaluationRequest {
                profile: OmpExecutionProfile::CheckoutReadOnly,
                requested_model: Some("antigravity/gemini-4-neon".to_owned()),
                requested_effort: Some(WireEffortLevel::Xhigh),
                checkout_path: Some(wt.clone()),
                project_repo_root: Some(repo.clone()),
            },
        )
        .await;
        assert!(!ro_xhigh.ready);
        assert_eq!(ro_xhigh.reason_code, Some(REASON_EFFORT_NOT_GRANTED));

        // 3. Unadmitted checkout outside `admitted_root` yields CHECKOUT_NOT_ADMITTED (redacted, no raw path leak).
        let outside = tmp.path().join("outside");
        fs::create_dir(&outside).unwrap();
        let ro_outside = evaluate_profile(
            &settings,
            &probe,
            &ProfileEvaluationRequest {
                profile: OmpExecutionProfile::CheckoutReadOnly,
                requested_model: Some("antigravity/gemini-4-neon".to_owned()),
                requested_effort: Some(WireEffortLevel::High),
                checkout_path: Some(outside.clone()),
                project_repo_root: Some(repo.clone()),
            },
        )
        .await;
        assert!(!ro_outside.ready);
        assert_eq!(ro_outside.reason_code, Some(REASON_CHECKOUT_NOT_ADMITTED));
        assert_eq!(
            ro_outside.decision.reason.as_ref().map(|r| r.as_str()),
            Some(REASON_CHECKOUT_NOT_ADMITTED)
        );
        // Must NEVER leak raw filesystem path into decision reason.
        assert!(!format!("{:?}", ro_outside.decision).contains("outside"));

        // 4. Passing a checkout path to `supplied_only` yields CHECKOUT_NOT_ADMITTED.
        let so_with_checkout = evaluate_profile(
            &settings,
            &probe,
            &ProfileEvaluationRequest {
                profile: OmpExecutionProfile::SuppliedOnly,
                requested_model: Some("antigravity/gemini-4-neon".to_owned()),
                requested_effort: Some(WireEffortLevel::High),
                checkout_path: Some(wt.clone()),
                project_repo_root: None,
            },
        )
        .await;
        assert!(!so_with_checkout.ready);
        assert_eq!(so_with_checkout.reason_code, Some(REASON_CHECKOUT_NOT_ADMITTED));

        // 5. Wrong model yields WORKER_PROFILE_UNSUPPORTED.
        let wrong_model = evaluate_profile(
            &settings,
            &probe,
            &ProfileEvaluationRequest {
                profile: OmpExecutionProfile::SuppliedOnly,
                requested_model: Some("other/model".to_owned()),
                requested_effort: Some(WireEffortLevel::High),
                checkout_path: None,
                project_repo_root: None,
            },
        )
        .await;
        assert!(!wrong_model.ready);
        assert_eq!(wrong_model.reason_code, Some(REASON_WORKER_PROFILE_UNSUPPORTED));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_listener_probe_rejects_stale_socket_and_accepts_live_verified_listener() {
        use std::os::unix::fs::PermissionsExt;
        use tokio::net::UnixListener;

        let tmp = tempfile::tempdir().unwrap();
        let sock_path = tmp.path().join("worker-google.sock");

        // Create and drop a UnixListener leaving a stale socket file on disk (no active listener!).
        {
            let _stale = UnixListener::bind(&sock_path).unwrap();
            fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600)).unwrap();
        }
        assert!(sock_path.exists());
        let probe = UnixListenerHealthProbe;
        // Bare socket file presence MUST return SocketUnavailable!
        assert_eq!(
            probe
                .probe_listener(&sock_path, OmpExecutionProfile::CheckoutReadOnly)
                .await,
            ProbeResult::SocketUnavailable
        );

        // Now bind a real live listener answering the health handshake.
        fs::remove_file(&sock_path).unwrap();
        let listener = UnixListener::bind(&sock_path).unwrap();
        fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600)).unwrap();
        let server = tokio::spawn(async move {
            if let Ok((stream, _)) = listener.accept().await {
                let (reader, mut writer) = stream.into_split();
                let mut lines = BufReader::new(reader);
                let mut req = String::new();
                let _ = lines.read_line(&mut req).await;
                let reply = serde_json::to_string(&VerifiedListenerHealth {
                    ok: true,
                    profile: "checkout_read_only".to_owned(),
                    model: "antigravity/gemini-4-neon".to_owned(),
                    efforts: vec![WireEffortLevel::High, WireEffortLevel::Xhigh],
                    version: Some("19.4".to_owned()),
                    supports_supplied_only: false,
                })
                .unwrap();
                let _ = writer.write_all(format!("{reply}\n").as_bytes()).await;
                let _ = writer.flush().await;
            }
        });

        let live_res = probe
            .probe_listener(&sock_path, OmpExecutionProfile::CheckoutReadOnly)
            .await;
        assert!(matches!(
            live_res,
            ProbeResult::Healthy(ref h) if h.ok && h.profile == "checkout_read_only"
        ));
        let _ = server.await;
    }

    #[cfg(unix)]
    #[test]
    fn key_file_loader_enforces_0600_and_redacts_errors() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let key_path = tmp.path().join("omp.key");
        fs::write(&key_path, "super-secret-token-value\n").unwrap();

        fs::set_permissions(&key_path, fs::Permissions::from_mode(0o644)).unwrap();
        let err = load_verified_key_file(&key_path).unwrap_err();
        assert!(!err.to_string().contains("super-secret-token-value"));
        assert!(!err.to_string().contains("omp.key"));

        fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600)).unwrap();
        let loaded = load_verified_key_file(&key_path).unwrap();
        assert_eq!(&*loaded, "super-secret-token-value");
    }

    #[tokio::test]
    async fn ohmypi_provider_runtime_recorded_replay_start_and_interrupt_turn() {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join("omp");
        let launcher_so = tmp.path().join("omp-supplied-only");
        make_executable_file(&bin);
        make_executable_file(&launcher_so);

        let mut settings = OhMyPiLaunchSettings::interactive_only(&bin);
        settings.enforce_nix_launcher_pattern = false;
        settings.supplied_only = Some(WorkerProfileConfig {
            launcher_path: launcher_so,
            listener_socket: tmp.path().join("so.sock"),
            admitted_root: None,
            expected_profile_name: "supplied_only.v1".to_owned(),
            expected_model: "antigravity/gemini-4-neon".to_owned(),
            configured_efforts: vec![WireEffortLevel::High, WireEffortLevel::Xhigh],
        });

        let mut responses = BTreeMap::new();
        responses.insert(
            OmpExecutionProfile::SuppliedOnly,
            ProbeResult::Healthy(VerifiedListenerHealth {
                ok: true,
                profile: "supplied_only.v1".to_owned(),
                model: "antigravity/gemini-4-neon".to_owned(),
                efforts: vec![WireEffortLevel::High, WireEffortLevel::Xhigh],
                version: Some("19.4".to_owned()),
                supports_supplied_only: true,
            }),
        );
        let probe = Arc::new(ScriptedProbe {
            interactive_version: Some("19.4".to_owned()),
            responses,
        });

        let transport = Arc::new(RecordedAcpTransport::from_script(vec![
            JsonRpcMessage::ok_response(json!(1), json!({})),
            JsonRpcMessage::ok_response(json!(2), json!({ "sessionId": "omp-sess-so" })),
            JsonRpcMessage::ok_response(
                json!(3),
                json!({ "stopReason": "end_turn", "text": "No findings." }),
            ),
        ]));
        let transport_clone = transport.clone();

        let runtime = OhMyPiRuntime::new(settings)
            .with_probe(probe)
            .with_transport_factory(Arc::new(move |_| Ok(transport_clone.clone())));

        let prompt = "Audit supplied diff only.";
        let digest = Sha256Hex::new(format!("{:x}", Sha256::digest(prompt.as_bytes()))).unwrap();
        let binding = ExecutionBinding::SuppliedOnly {
            profile: SuppliedOnlyProfileV1::V1,
            packet_sha256: digest,
        };
        let mut options = BTreeMap::new();
        options.insert("binding".to_owned(), serde_json::to_value(&binding).unwrap());
        options.insert("effort".to_owned(), json!("xhigh"));

        let handle = runtime
            .start_turn(ProviderTurnRequest {
                run_id: RunId::new("run-omp-1"),
                workspace: WorkspaceHandle::new(ProjectId::new("p1"), tmp.path()),
                provider_instance_id: "ohmypi".to_owned(),
                model: "antigravity/gemini-4-neon".to_owned(),
                prompt: prompt.to_owned(),
                options,
                resume_cursor: None,
            })
            .await
            .unwrap();
        assert_eq!(handle.provider_session_id, "omp-sess-so");

        runtime.interrupt_turn(&RunId::new("run-omp-1")).await.unwrap();
        let outbound = transport.recorded_outbound().await;
        assert!(outbound.iter().any(|m| matches!(
            m,
            JsonRpcMessage::Notification { method, .. } if method == "session/cancel"
        )));
        let _ = CanonicalAbsPath::new("/tmp/x").unwrap();
    }

    #[test]
    fn nix_worker_launcher_pattern_rejects_arbitrary_paths() {
        assert!(is_valid_nix_worker_launcher(
            Path::new("/nix/store/0123456789abcdef0123456789abcdef-omp-scoped/bin/omp-scoped"),
            OmpExecutionProfile::ScopedWrite,
        ));
        assert!(is_valid_nix_worker_launcher(
            Path::new("/nix/store/0123456789abcdef0123456789abcdef-omp-read-only/bin/omp-read-only"),
            OmpExecutionProfile::CheckoutReadOnly,
        ));
        assert!(is_valid_nix_worker_launcher(
            Path::new("/nix/store/0123456789abcdef0123456789abcdef-omp-scoped/bin/omp-scoped"),
            OmpExecutionProfile::CheckoutReadOnly,
        ));
        assert!(is_valid_nix_worker_launcher(
            Path::new("/nix/store/0123456789abcdef0123456789abcdef-omp-supplied-only/bin/omp-supplied-only"),
            OmpExecutionProfile::SuppliedOnly,
        ));
        // Cross-profile or non-Nix path MUST be rejected.
        assert!(!is_valid_nix_worker_launcher(
            Path::new("/usr/local/bin/omp-read-only"),
            OmpExecutionProfile::CheckoutReadOnly,
        ));
        assert!(!is_valid_nix_worker_launcher(
            Path::new("/nix/store/0123456789abcdef0123456789abcdef-omp-scoped/bin/omp-scoped"),
            OmpExecutionProfile::SuppliedOnly,
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_probe_distinguishes_eof_unhealthy_and_wrong_socket_mode() {
        use std::os::unix::fs::PermissionsExt;
        use tokio::net::UnixListener;

        let tmp = tempfile::tempdir().unwrap();
        let probe = UnixListenerHealthProbe;

        // 1. Socket with 0o644 permissions MUST be rejected as SocketUnavailable.
        let bad_mode_sock = tmp.path().join("bad-mode.sock");
        let _listener_bad = UnixListener::bind(&bad_mode_sock).unwrap();
        fs::set_permissions(&bad_mode_sock, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(
            probe
                .probe_listener(&bad_mode_sock, OmpExecutionProfile::SuppliedOnly)
                .await,
            ProbeResult::SocketUnavailable
        );

        // 2. Listener that accepts and closes immediately (EOF) -> SocketUnavailable.
        let eof_sock = tmp.path().join("eof.sock");
        let eof_listener = UnixListener::bind(&eof_sock).unwrap();
        fs::set_permissions(&eof_sock, fs::Permissions::from_mode(0o600)).unwrap();
        let eof_task = tokio::spawn(async move {
            let (stream, _) = eof_listener.accept().await.unwrap();
            drop(stream);
        });
        assert_eq!(
            probe
                .probe_listener(&eof_sock, OmpExecutionProfile::SuppliedOnly)
                .await,
            ProbeResult::SocketUnavailable
        );
        eof_task.await.unwrap();

        // 3. Listener that responds `{"ok":false,...}` -> ProfileUnsupported.
        let unhealthy_sock = tmp.path().join("unhealthy.sock");
        let unhealthy_listener = UnixListener::bind(&unhealthy_sock).unwrap();
        fs::set_permissions(&unhealthy_sock, fs::Permissions::from_mode(0o600)).unwrap();
        let unhealthy_task = tokio::spawn(async move {
            let (stream, _) = unhealthy_listener.accept().await.unwrap();
            let (r, mut w) = stream.into_split();
            let mut br = BufReader::new(r);
            let mut line = String::new();
            let _ = br.read_line(&mut line).await;
            w.write_all(
                b"{\"ok\":false,\"profile\":\"supplied_only\",\"model\":\"x\",\"efforts\":[]}\n",
            )
            .await
            .unwrap();
        });
        assert_eq!(
            probe
                .probe_listener(&unhealthy_sock, OmpExecutionProfile::SuppliedOnly)
                .await,
            ProbeResult::ProfileUnsupported
        );
        unhealthy_task.await.unwrap();
    }

    #[tokio::test]
    async fn read_only_and_scoped_write_wrappers_enforce_dev_ino_identities_and_exact_argv() {
        let tmp = tempfile::tempdir().unwrap();
        let (repo, wt) = init_repo_and_worktree(tmp.path());
        let admitted_root = fs::canonicalize(tmp.path().join("admitted-root")).unwrap();
        let src_dir = wt.join("src");
        fs::create_dir(&src_dir).unwrap();
        let target_file = src_dir.join("lib.rs");
        fs::write(&target_file, "pub fn ok() {}\n").unwrap();

        let bin = tmp.path().join("omp");
        let launcher_ro = tmp.path().join("omp-read-only");
        let launcher_scoped = tmp.path().join("omp-scoped");
        for p in [&bin, &launcher_ro, &launcher_scoped] {
            make_executable_file(p);
        }

        let mut settings = OhMyPiLaunchSettings::interactive_only(&bin);
        settings.enforce_nix_launcher_pattern = false;
        settings.checkout_read_only = Some(WorkerProfileConfig {
            launcher_path: launcher_ro.clone(),
            listener_socket: tmp.path().join("ro.sock"),
            admitted_root: Some(admitted_root.clone()),
            expected_profile_name: "checkout_read_only".to_owned(),
            expected_model: "antigravity/gemini-4-neon".to_owned(),
            configured_efforts: vec![WireEffortLevel::High],
        });
        settings.scoped_write = Some(WorkerProfileConfig {
            launcher_path: launcher_scoped.clone(),
            listener_socket: tmp.path().join("scoped.sock"),
            admitted_root: Some(admitted_root.clone()),
            expected_profile_name: "scoped_write".to_owned(),
            expected_model: "openai-codex/gpt-6.3-astra".to_owned(),
            configured_efforts: vec![WireEffortLevel::High],
        });

        let mut responses = BTreeMap::new();
        responses.insert(
            OmpExecutionProfile::CheckoutReadOnly,
            ProbeResult::Healthy(VerifiedListenerHealth {
                ok: true,
                profile: "checkout_read_only".to_owned(),
                model: "antigravity/gemini-4-neon".to_owned(),
                efforts: vec![WireEffortLevel::High],
                version: Some("19.4".to_owned()),
                supports_supplied_only: false,
            }),
        );
        responses.insert(
            OmpExecutionProfile::ScopedWrite,
            ProbeResult::Healthy(VerifiedListenerHealth {
                ok: true,
                profile: "scoped_write".to_owned(),
                model: "openai-codex/gpt-6.3-astra".to_owned(),
                efforts: vec![WireEffortLevel::High],
                version: Some("19.4".to_owned()),
                supports_supplied_only: false,
            }),
        );
        let probe = Arc::new(ScriptedProbe {
            interactive_version: Some("19.4".to_owned()),
            responses,
        });

        let captured_specs: Arc<std::sync::Mutex<Vec<AcpSpawnSpec>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let captured_transports: Arc<std::sync::Mutex<Vec<Arc<RecordedAcpTransport>>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let specs_cb = captured_specs.clone();
        let transports_cb = captured_transports.clone();
        let runtime = OhMyPiRuntime::new(settings)
            .with_probe(probe)
            .with_transport_factory(Arc::new(move |spec| {
                specs_cb.lock().unwrap().push(spec.clone());
                let t = Arc::new(RecordedAcpTransport::from_script(vec![
                    JsonRpcMessage::ok_response(json!(1), json!({})),
                    JsonRpcMessage::ok_response(json!(2), json!({ "sessionId": "w-sess" })),
                    JsonRpcMessage::ok_response(
                        json!(3),
                        json!({ "stopReason": "end_turn", "text": "ok" }),
                    ),
                ]));
                transports_cb.lock().unwrap().push(t.clone());
                Ok(t)
            }));

        let (wt_dev, wt_dir_id) = resolve_directory_identity(&wt).unwrap();
        let expected_mounts = resolve_scoped_mounts(
            &wt,
            wt_dev,
            &[RelativeGrantPath::new("src/lib.rs").unwrap()],
        )
        .unwrap();
        assert_eq!(expected_mounts.len(), 1);
        assert!(is_dev_ino_identity(&expected_mounts[0].identity));

        let make_ws = || {
            let mut ws = WorkspaceHandle::new(ProjectId::new("p1"), &repo);
            ws.worktree_path = Some(wt.clone());
            ws
        };

        // 1. Mismatched `dev:ino` identity on CheckoutReadOnly MUST fail before spawning.
        let mut bad_ro_opts = BTreeMap::new();
        bad_ro_opts.insert(
            "binding".to_owned(),
            serde_json::to_value(ExecutionBinding::CheckoutReadOnly {
                checkout: CanonicalAbsPath::new(wt.to_str().unwrap()).unwrap(),
                identity: StrictSingleLineId::new("999999:999999").unwrap(),
            })
            .unwrap(),
        );
        bad_ro_opts.insert("thinking".to_owned(), json!("high"));
        let err = runtime
            .start_turn(ProviderTurnRequest {
                run_id: RunId::new("run-ro-bad-id"),
                workspace: make_ws(),
                provider_instance_id: "ohmypi".to_owned(),
                model: "antigravity/gemini-4-neon".to_owned(),
                prompt: "review".to_owned(),
                options: bad_ro_opts,
                resume_cursor: None,
            })
            .await
            .unwrap_err();
        assert!(err.to_string().contains(REASON_CHECKOUT_NOT_ADMITTED));
        assert!(captured_specs.lock().unwrap().is_empty());

        // 2. Requesting `isolation: "read_only"` WITHOUT `binding` MUST fail closed (never fall back to interactive).
        let mut no_binding_opts = BTreeMap::new();
        no_binding_opts.insert("isolation".to_owned(), json!("read_only"));
        assert!(
            runtime
                .start_turn(ProviderTurnRequest {
                    run_id: RunId::new("run-no-binding"),
                    workspace: make_ws(),
                    provider_instance_id: "ohmypi".to_owned(),
                    model: "antigravity/gemini-4-neon".to_owned(),
                    prompt: "review".to_owned(),
                    options: no_binding_opts,
                    resume_cursor: None,
                })
                .await
                .is_err()
        );
        assert!(captured_specs.lock().unwrap().is_empty());

        // 3. Valid CheckoutReadOnly passes exact `[cwd, dev:ino, effort]` argv with clean env and cwd="/".
        let mut ro_opts = BTreeMap::new();
        ro_opts.insert(
            "binding".to_owned(),
            serde_json::to_value(ExecutionBinding::CheckoutReadOnly {
                checkout: CanonicalAbsPath::new(wt.to_str().unwrap()).unwrap(),
                identity: StrictSingleLineId::new(&wt_dir_id).unwrap(),
            })
            .unwrap(),
        );
        ro_opts.insert("thinking".to_owned(), json!("high"));
        // Resume cursor on isolated delegation MUST be rejected before spawning.
        assert!(
            runtime
                .start_turn(ProviderTurnRequest {
                    run_id: RunId::new("run-ro-resume"),
                    workspace: make_ws(),
                    provider_instance_id: "ohmypi".to_owned(),
                    model: "antigravity/gemini-4-neon".to_owned(),
                    prompt: "review".to_owned(),
                    options: ro_opts.clone(),
                    resume_cursor: Some(json!("old-sess")),
                })
                .await
                .is_err()
        );
        runtime
            .start_turn(ProviderTurnRequest {
                run_id: RunId::new("run-ro-ok"),
                workspace: make_ws(),
                provider_instance_id: "ohmypi".to_owned(),
                model: "antigravity/gemini-4-neon".to_owned(),
                prompt: "review".to_owned(),
                options: ro_opts,
                resume_cursor: None,
            })
            .await
            .unwrap();
        {
            let specs = captured_specs.lock().unwrap();
            assert_eq!(specs.len(), 1);
            assert_eq!(specs[0].command, launcher_ro);
            assert_eq!(specs[0].cwd, Some(PathBuf::from("/")));
            assert!(specs[0].clear_env);
            assert_eq!(
                specs[0].args,
                vec![wt.to_string_lossy().into_owned(), wt_dir_id.clone(), "high".to_owned()]
            );
        }

        // 4. Valid ScopedWrite (leaf) passes `[cwd, dev:ino, effort, "leaf", "-", path, mount_dev:ino]`.
        let mut scoped_opts = BTreeMap::new();
        scoped_opts.insert(
            "binding".to_owned(),
            serde_json::to_value(ExecutionBinding::ScopedWrite {
                checkout: CanonicalAbsPath::new(wt.to_str().unwrap()).unwrap(),
                identity: StrictSingleLineId::new(&wt_dir_id).unwrap(),
                paths: vec![RelativeGrantPath::new("src/lib.rs").unwrap()],
            })
            .unwrap(),
        );
        scoped_opts.insert("thinking".to_owned(), json!("high"));
        runtime
            .start_turn(ProviderTurnRequest {
                run_id: RunId::new("run-scoped-leaf"),
                workspace: make_ws(),
                provider_instance_id: "ohmypi".to_owned(),
                model: "openai-codex/gpt-6.3-astra".to_owned(),
                prompt: "edit".to_owned(),
                options: scoped_opts.clone(),
                resume_cursor: None,
            })
            .await
            .unwrap();
        {
            let specs = captured_specs.lock().unwrap();
            assert_eq!(specs.len(), 2);
            assert_eq!(specs[1].command, launcher_scoped);
            assert_eq!(
                specs[1].args,
                vec![
                    wt.to_string_lossy().into_owned(),
                    wt_dir_id.clone(),
                    "high".to_owned(),
                    "leaf".to_owned(),
                    "-".to_owned(),
                    "src/lib.rs".to_owned(),
                    expected_mounts[0].identity.clone(),
                ]
            );
        }

        // 5. ScopedWrite coordinator role requires relay credential and injects HTTP t3-code MCP server.
        let mut coord_missing = scoped_opts.clone();
        coord_missing.insert("scopeRole".to_owned(), json!("coordinator"));
        assert!(
            runtime
                .start_turn(ProviderTurnRequest {
                    run_id: RunId::new("run-coord-no-relay"),
                    workspace: make_ws(),
                    provider_instance_id: "ohmypi".to_owned(),
                    model: "openai-codex/gpt-6.3-astra".to_owned(),
                    prompt: "coordinate".to_owned(),
                    options: coord_missing,
                    resume_cursor: None,
                })
                .await
                .is_err()
        );

        let mut coord_ok = scoped_opts;
        coord_ok.insert("scopeRole".to_owned(), json!("coordinator"));
        coord_ok.insert("coordinatorRelay".to_owned(), json!("/run/user/1000/relay.sock"));
        runtime
            .start_turn(ProviderTurnRequest {
                run_id: RunId::new("run-coord-ok"),
                workspace: make_ws(),
                provider_instance_id: "ohmypi".to_owned(),
                model: "openai-codex/gpt-6.3-astra".to_owned(),
                prompt: "coordinate".to_owned(),
                options: coord_ok,
                resume_cursor: None,
            })
            .await
            .unwrap();
        let coord_transport = captured_transports.lock().unwrap().last().unwrap().clone();
        let coord_outbound = coord_transport.recorded_outbound().await;
        assert!(coord_outbound.iter().any(|m| match m {
            JsonRpcMessage::Request { method, params: Some(p), .. } if method == "session/new" => {
                p.pointer("/mcpServers/0/type") == Some(&json!("http"))
                    && p.pointer("/mcpServers/0/name") == Some(&json!("t3-code"))
                    && p.pointer("/mcpServers/0/url") == Some(&json!("http://127.0.0.1:8318/mcp"))
            }
            _ => false,
        }));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_scoped_mounts_rejects_symlinks_and_overlapping_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let checkout = fs::canonicalize(tmp.path()).unwrap();
        let dir = checkout.join("pkg");
        fs::create_dir(&dir).unwrap();
        let file = dir.join("mod.rs");
        fs::write(&file, "").unwrap();
        let link = checkout.join("link.rs");
        std::os::unix::fs::symlink(&file, &link).unwrap();

        let (dev, _) = resolve_directory_identity(&checkout).unwrap();
        // Symlink MUST be rejected.
        assert_eq!(
            resolve_scoped_mounts(&checkout, dev, &[RelativeGrantPath::new("link.rs").unwrap()]),
            Err(REASON_CHECKOUT_NOT_ADMITTED)
        );
        // Overlapping directory + child file MUST be rejected.
        assert_eq!(
            resolve_scoped_mounts(
                &checkout,
                dev,
                &[
                    RelativeGrantPath::new("pkg").unwrap(),
                    RelativeGrantPath::new("pkg/mod.rs").unwrap(),
                ]
            ),
            Err(REASON_CHECKOUT_NOT_ADMITTED)
        );
    }
}
