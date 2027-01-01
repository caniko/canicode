//! Fleetix compute placement, peer-link ranking, task/workflow/Autopilot scheduling metadata,
//! Canix secret-store registration, and `canicode fleetix via <target>` transport wrapper for
//! `hc machine add --via`.
//!
//! Zero imports from `orchestration/` chat projection types.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use url::Url;

use crate::storage::{Storage, StorageError};

pub const ENV_FLEETIX_PLACEMENT: &str = "CANICODE_FLEETIX_PLACEMENT";
pub const ENV_FLEETIX_CANIX_BIN: &str = "CANICODE_FLEETIX_CANIX_BIN";
pub const ENV_FLEETIX_CLAIM_TTL_SECS: &str = "CANICODE_FLEETIX_CLAIM_TTL_SECS";
pub const ENV_FLEETIX_CLAIM_MEMORY: &str = "CANICODE_FLEETIX_CLAIM_MEMORY";
pub const ENV_FLEETIX_HOST_MAP: &str = "CANICODE_FLEETIX_HOST_MAP";
pub const ENV_FLEETIX_PROJECT_MAP: &str = "CANICODE_FLEETIX_PROJECT_MAP";
pub const ENV_CANIX_SECRET_STORE_BIN: &str = "CANICODE_CANIX_SECRET_STORE_BIN";
pub const ENV_CANIX_REPO_ROOT: &str = "CANICODE_CANIX_REPO_ROOT";

const ENDPOINT_PREFIXES: &[&str] = &["c2-", "canicode-", "m3-"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FleetixComputeHost {
    Atlas,
    Nomad,
}

impl FleetixComputeHost {
    pub const ALL: [Self; 2] = [Self::Atlas, Self::Nomad];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Atlas => "atlas",
            Self::Nomad => "nomad",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "atlas" => Some(Self::Atlas),
            "nomad" => Some(Self::Nomad),
            _ => None,
        }
    }
}

#[derive(Debug, Error)]
pub enum FleetixError {
    #[error("Fleetix placement busy on {target_host} ({reason}): {message}")]
    PlacementBusy {
        target_host: String,
        reason: String,
        message: String,
    },
    #[error("unmapped Fleetix project {project_id} for {target_host}: {message}")]
    UnmappedProject {
        target_host: String,
        project_id: String,
        message: String,
    },
    #[error("invalid Fleetix target: {0}")]
    InvalidTarget(String),
    #[error("Fleetix command failed: {0}")]
    CommandFailed(String),
    #[error("Fleetix storage error: {0}")]
    Storage(#[from] StorageError),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetixPeerDescriptor {
    pub environment_id: String,
    pub label: String,
    pub urls: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetixProjectDescriptor {
    pub id: String,
    pub title: Option<String>,
    pub workspace_root: Option<String>,
    pub repository_key: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputeHostStatus {
    pub host: String,
    pub state: String,
    pub stale: bool,
    pub remaining_headroom_bytes: Option<i64>,
    #[serde(default)]
    pub projects: Option<BTreeMap<String, serde_json::Value>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputeAvailabilitySnapshot {
    pub recommended_host: Option<String>,
    pub hosts: BTreeMap<String, ComputeHostStatus>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetixActiveClaim {
    pub id: String,
    pub host: FleetixComputeHost,
    pub holder: String,
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub stage: Option<String>,
    #[serde(default)]
    pub expires_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetixRankedEnvironment {
    pub link: FleetixPeerDescriptor,
    pub host: FleetixComputeHost,
    pub state: String,
    pub remaining_headroom_bytes: Option<i64>,
    pub recommended: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FleetixPeerHostResolution {
    Matched(FleetixComputeHost),
    Unmanaged,
    Ambiguous(Vec<FleetixComputeHost>),
}

/// Task, workflow, and Autopilot placement request metadata (decoupled from chat structs).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FleetixWorkloadKind {
    Task,
    Workflow,
    Autopilot,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetixWorkloadPlacement {
    pub workload_kind: FleetixWorkloadKind,
    pub workload_id: String,
    pub target_host: FleetixComputeHost,
    pub project_key: Option<String>,
    pub claim_id: Option<String>,
    pub memory_limit: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FleetixConfig {
    pub enabled: bool,
    pub canix_bin: String,
    pub claim_ttl_secs: u64,
    pub claim_memory: Option<String>,
    pub host_map: BTreeMap<String, FleetixComputeHost>,
    pub project_map: BTreeMap<String, String>,
}

impl Default for FleetixConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            canix_bin: "canix".to_string(),
            claim_ttl_secs: 90,
            claim_memory: None,
            host_map: BTreeMap::new(),
            project_map: BTreeMap::new(),
        }
    }
}

pub fn is_valid_project_slug(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

impl FleetixConfig {
    pub fn from_env(env: &BTreeMap<String, String>) -> Self {
        let enabled = env
            .get(ENV_FLEETIX_PLACEMENT)
            .map(|v| v.trim().to_ascii_lowercase())
            .is_some_and(|v| v == "1" || v == "true");
        let canix_bin = env
            .get(ENV_FLEETIX_CANIX_BIN)
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .unwrap_or("canix")
            .to_string();
        let claim_ttl_secs = env
            .get(ENV_FLEETIX_CLAIM_TTL_SECS)
            .and_then(|v| v.trim().parse::<u64>().ok())
            .map(|n| n.clamp(30, 300))
            .unwrap_or(90);
        let claim_memory = env
            .get(ENV_FLEETIX_CLAIM_MEMORY)
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .map(str::to_string);

        let mut host_map = BTreeMap::new();
        if let Some(raw) = env.get(ENV_FLEETIX_HOST_MAP) {
            for entry in raw.split(',') {
                let mut parts = entry.split('=').map(str::trim);
                if let (Some(k), Some(h), None) = (parts.next(), parts.next(), parts.next())
                    && !k.is_empty()
                    && let Some(host) = FleetixComputeHost::parse(h)
                {
                    host_map.insert(k.to_string(), host);
                }
            }
        }

        let mut project_map = BTreeMap::new();
        if let Some(raw) = env.get(ENV_FLEETIX_PROJECT_MAP) {
            for entry in raw.split(',') {
                let mut parts = entry.split('=').map(str::trim);
                if let (Some(k), Some(slug), None) = (parts.next(), parts.next(), parts.next())
                    && !k.is_empty()
                    && is_valid_project_slug(slug)
                {
                    project_map.insert(k.to_string(), slug.to_string());
                    project_map.insert(k.to_ascii_lowercase(), slug.to_string());
                }
            }
        }

        Self {
            enabled,
            canix_bin,
            claim_ttl_secs,
            claim_memory,
            host_map,
            project_map,
        }
    }
}

fn host_from_url(raw: &str) -> Option<FleetixComputeHost> {
    let parsed = Url::parse(raw).ok()?;
    let first_label = parsed.host_str()?.to_ascii_lowercase();
    let label = first_label.split('.').next()?;
    for prefix in ENDPOINT_PREFIXES {
        let Some(rest) = label.strip_prefix(prefix) else {
            continue;
        };
        for host in FleetixComputeHost::ALL {
            let h = host.as_str();
            if rest.starts_with(&format!("{h}-")) && rest.len() > h.len() + 1 {
                return Some(host);
            }
        }
    }
    None
}

/// Binds a peer only by explicit environment ID mapping or Canix service-endpoint URLs,
/// never by user-editable labels or generic DNS labels.
pub fn resolve_fleetix_host_for_peer(
    peer: &FleetixPeerDescriptor,
    host_map: &BTreeMap<String, FleetixComputeHost>,
) -> FleetixPeerHostResolution {
    if let Some(&mapped) = host_map.get(&peer.environment_id) {
        return FleetixPeerHostResolution::Matched(mapped);
    }
    let mut matches = BTreeSet::new();
    for url in &peer.urls {
        if let Some(host) = host_from_url(url) {
            matches.insert(host);
        }
    }
    match matches.len() {
        0 => FleetixPeerHostResolution::Unmanaged,
        1 => FleetixPeerHostResolution::Matched(*matches.iter().next().unwrap()),
        _ => FleetixPeerHostResolution::Ambiguous(matches.into_iter().collect()),
    }
}

fn basename_of(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim_end_matches(['/', '\\']);
    let last = trimmed.rsplit(['/', '\\']).next()?.trim();
    (!last.is_empty()).then(|| last.to_string())
}

fn repo_tail_of(raw: Option<&str>) -> Option<String> {
    let last = raw?.rsplit('/').next()?.trim();
    let stripped = last.strip_suffix(".git").unwrap_or(last).trim();
    (!stripped.is_empty()).then(|| stripped.to_string())
}

pub fn resolve_fleetix_project_key(
    target_host: FleetixComputeHost,
    project: &FleetixProjectDescriptor,
    host_projects: Option<&BTreeMap<String, serde_json::Value>>,
    project_map: &BTreeMap<String, String>,
) -> Result<Option<String>, String> {
    let folder = basename_of(project.workspace_root.as_deref());
    let repo_tail = repo_tail_of(project.repository_key.as_deref());
    let norm_title = project.title.as_deref().map(|t| t.trim().to_ascii_lowercase());

    let mut explicit: Option<String> = None;
    for key in [
        Some(project.id.as_str()),
        project.repository_key.as_deref(),
        folder.as_deref(),
        project.title.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if let Some(hit) = project_map
            .get(key)
            .or_else(|| project_map.get(&key.trim().to_ascii_lowercase()))
            && is_valid_project_slug(hit)
        {
            explicit = Some(hit.clone());
            break;
        }
    }

    let slug_candidates: Vec<String> = [
        folder.as_deref().map(str::to_ascii_lowercase),
        repo_tail.as_deref().map(str::to_ascii_lowercase),
        norm_title,
    ]
    .into_iter()
    .flatten()
    .filter(|s| is_valid_project_slug(s))
    .collect();

    if target_host == FleetixComputeHost::Atlas {
        return Ok(explicit.or_else(|| slug_candidates.into_iter().next()));
    }

    // Nomad admits AdjacentRun only for projects declaring a `canix-adjacent-<project>.slice` capability.
    if let Some(mapped) = explicit {
        if let Some(hp) = host_projects
            && !hp.contains_key(&mapped)
        {
            let avail: Vec<&str> = hp.keys().map(String::as_str).collect();
            return Err(format!(
                "Mapped Fleetix project \"{mapped}\" is not configured on nomad (available: {}).",
                if avail.is_empty() {
                    "none".to_string()
                } else {
                    avail.join(", ")
                }
            ));
        }
        return Ok(Some(mapped));
    }

    if let Some(hp) = host_projects {
        for cand in slug_candidates {
            if hp.contains_key(&cand) {
                return Ok(Some(cand));
            }
        }
        let avail: Vec<&str> = hp.keys().map(String::as_str).collect();
        return Err(format!(
            "Project \"{}\" does not match any Fleetix adjacent project on nomad (available: {}). Set {ENV_FLEETIX_PROJECT_MAP} to map it.",
            project.title.as_deref().unwrap_or(&project.id),
            if avail.is_empty() {
                "none".to_string()
            } else {
                avail.join(", ")
            }
        ));
    }

    Err(format!(
        "Unable to verify Fleetix adjacent project capability on nomad for \"{}\" because Hub status is unavailable and no {ENV_FLEETIX_PROJECT_MAP} entry matches it.",
        project.title.as_deref().unwrap_or(&project.id)
    ))
}

pub fn rank_linked_environments(
    links: &[FleetixPeerDescriptor],
    snapshot: &ComputeAvailabilitySnapshot,
    host_map: &BTreeMap<String, FleetixComputeHost>,
) -> Vec<FleetixRankedEnvironment> {
    let mut ranked = Vec::new();
    for link in links {
        let FleetixPeerHostResolution::Matched(target) =
            resolve_fleetix_host_for_peer(link, host_map)
        else {
            continue;
        };
        let Some(status) = snapshot.hosts.get(target.as_str()) else {
            continue;
        };
        if status.host != target.as_str() || status.stale || status.state != "free" {
            continue;
        }
        ranked.push(FleetixRankedEnvironment {
            link: link.clone(),
            host: target,
            state: status.state.clone(),
            remaining_headroom_bytes: status.remaining_headroom_bytes,
            recommended: snapshot.recommended_host.as_deref() == Some(target.as_str()),
        });
    }
    ranked.sort_by(|a, b| {
        b.recommended
            .cmp(&a.recommended)
            .then_with(|| {
                b.remaining_headroom_bytes
                    .unwrap_or(-1)
                    .cmp(&a.remaining_headroom_bytes.unwrap_or(-1))
            })
    });
    ranked
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FleetixCommandOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

#[async_trait]
pub trait FleetixCommandRunner: Send + Sync {
    async fn run(
        &self,
        program: &str,
        args: &[String],
        cwd: Option<&Path>,
        env: &BTreeMap<String, String>,
        stdin: Option<&str>,
        timeout: Duration,
    ) -> Result<FleetixCommandOutput, String>;
}

pub struct TokioFleetixRunner;

#[async_trait]
impl FleetixCommandRunner for TokioFleetixRunner {
    async fn run(
        &self,
        program: &str,
        args: &[String],
        cwd: Option<&Path>,
        env: &BTreeMap<String, String>,
        stdin: Option<&str>,
        timeout: Duration,
    ) -> Result<FleetixCommandOutput, String> {
        let mut cmd = Command::new(program);
        cmd.args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if stdin.is_some() {
            cmd.stdin(Stdio::piped());
        } else {
            cmd.stdin(Stdio::null());
        }
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        for (k, v) in env {
            cmd.env(k, v);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("spawn_error:{e}"))?;
        if let Some(input) = stdin
            && let Some(mut handle) = child.stdin.take()
        {
            let _ = handle.write_all(input.as_bytes()).await;
            let _ = handle.shutdown().await;
        }

        match tokio::time::timeout(timeout, child.wait_with_output()).await {
            Ok(Ok(out)) => Ok(FleetixCommandOutput {
                exit_code: out.status.code().unwrap_or(-1),
                stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
                stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
                timed_out: false,
            }),
            Ok(Err(e)) => Err(format!("wait_error:{e}")),
            Err(_) => Ok(FleetixCommandOutput {
                exit_code: -1,
                stdout: String::new(),
                stderr: "timed out".to_string(),
                timed_out: true,
            }),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetixJournalRow {
    pub claim_id: String,
    pub parent_thread_id: String,
    pub host: FleetixComputeHost,
    pub holder: String,
    pub confirmed_stopped: bool,
    pub hub_acknowledged: bool,
    pub release_attempted: bool,
}

#[derive(Deserialize)]
struct CanixEnvelope<T> {
    #[serde(rename = "schemaVersion")]
    schema_version: u32,
    ok: bool,
    data: T,
}

/// Fleetix placement & claim-journal service backed by SQLite `fleetix_claim_journal`.
pub struct FleetixPlacementService {
    config: FleetixConfig,
    storage: Storage,
    runner: Arc<dyn FleetixCommandRunner>,
}

impl FleetixPlacementService {
    pub fn new(config: FleetixConfig, storage: Storage) -> Self {
        Self::with_runner(config, storage, Arc::new(TokioFleetixRunner))
    }

    pub fn with_runner(
        config: FleetixConfig,
        storage: Storage,
        runner: Arc<dyn FleetixCommandRunner>,
    ) -> Self {
        Self {
            config,
            storage,
            runner,
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.config.enabled
    }

    pub fn config(&self) -> &FleetixConfig {
        &self.config
    }

    async fn run_compute(&self, sub_args: &[String]) -> Result<String, FleetixError> {
        let mut args = vec![
            "--output".to_string(),
            "json".to_string(),
            "host".to_string(),
            "compute".to_string(),
        ];
        args.extend(sub_args.iter().cloned());
        let out = self
            .runner
            .run(
                &self.config.canix_bin,
                &args,
                None,
                &BTreeMap::new(),
                None,
                Duration::from_secs(5),
            )
            .await
            .map_err(FleetixError::CommandFailed)?;
        if out.timed_out || out.exit_code != 0 {
            return Err(FleetixError::CommandFailed(format!(
                "canix host compute {:?} failed (exit {})",
                sub_args.first().map(String::as_str).unwrap_or(""),
                out.exit_code
            )));
        }
        Ok(out.stdout)
    }

    pub async fn fetch_status(&self) -> Result<Option<ComputeAvailabilitySnapshot>, FleetixError> {
        if !self.config.enabled {
            return Ok(None);
        }
        let stdout = self.run_compute(&["status".to_string()]).await?;
        let env: CanixEnvelope<ComputeAvailabilitySnapshot> = serde_json::from_str(stdout.trim())
            .map_err(|e| FleetixError::CommandFailed(format!("invalid status json: {e}")))?;
        if env.schema_version != 1 || !env.ok {
            return Err(FleetixError::CommandFailed("non-ok Fleetix status reply".into()));
        }
        Ok(Some(env.data))
    }

    pub async fn record_claim_in_journal(
        &self,
        claim: &FleetixActiveClaim,
        parent_thread_id: &str,
    ) -> Result<(), FleetixError> {
        let claim_id = claim.id.clone();
        let parent = parent_thread_id.to_string();
        let host = claim.host.as_str().to_string();
        let holder = claim.holder.clone();
        self.storage
            .write::<_, StorageError, _>(move |conn| {
                conn.execute(
                    "INSERT OR REPLACE INTO fleetix_claim_journal
                     (claim_id, parent_thread_id, host, holder, confirmed_stopped, hub_acknowledged, release_attempted)
                     VALUES (?1, ?2, ?3, ?4, 0, 0, 0)",
                    params![claim_id, parent, host, holder],
                )?;
                Ok(())
            })
            .await?;
        Ok(())
    }

    pub async fn mark_claim_stopped(&self, claim_id: &str) -> Result<(), FleetixError> {
        let cid = claim_id.to_string();
        self.storage
            .write::<_, StorageError, _>(move |conn| {
                conn.execute(
                    "UPDATE fleetix_claim_journal SET confirmed_stopped = 1 WHERE claim_id = ?1",
                    params![cid],
                )?;
                Ok(())
            })
            .await?;
        Ok(())
    }

    pub async fn list_journal_claims(&self) -> Result<Vec<FleetixJournalRow>, FleetixError> {
        let rows = self
            .storage
            .read::<_, StorageError, _>(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT claim_id, parent_thread_id, host, holder, confirmed_stopped, hub_acknowledged, release_attempted
                     FROM fleetix_claim_journal ORDER BY claim_id",
                )?;
                let out = stmt
                    .query_map([], |r| {
                        let host_str: String = r.get(2)?;
                        Ok(FleetixJournalRow {
                            claim_id: r.get(0)?,
                            parent_thread_id: r.get(1)?,
                            host: FleetixComputeHost::parse(&host_str)
                                .unwrap_or(FleetixComputeHost::Atlas),
                            holder: r.get(3)?,
                            confirmed_stopped: r.get::<_, i64>(4)? != 0,
                            hub_acknowledged: r.get::<_, i64>(5)? != 0,
                            release_attempted: r.get::<_, i64>(6)? != 0,
                        })
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(out)
            })
            .await?;
        Ok(rows)
    }
}

// ---------------------------------------------------------------------------
// Canix Secret Store (`CANICODE_CANIX_SECRET_STORE_BIN` + `CANICODE_CANIX_REPO_ROOT`)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CanixSecretStoreConfig {
    pub bin: PathBuf,
    pub repo_root: PathBuf,
}

/// Resolves Canix secret-store config; BOTH binary and repo root must be explicit absolute paths.
pub fn resolve_canix_secret_store_config(
    env: &BTreeMap<String, String>,
) -> Option<CanixSecretStoreConfig> {
    let bin = env.get(ENV_CANIX_SECRET_STORE_BIN)?.trim();
    let repo_root = env.get(ENV_CANIX_REPO_ROOT)?.trim();
    if bin.is_empty() || repo_root.is_empty() {
        return None;
    }
    let bin_path = PathBuf::from(bin);
    let root_path = PathBuf::from(repo_root);
    if !bin_path.is_absolute() || !root_path.is_absolute() {
        return None;
    }
    Some(CanixSecretStoreConfig {
        bin: bin_path,
        repo_root: root_path,
    })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanixSecretTarget {
    pub user: Option<String>,
    pub host: Option<String>,
    pub root_module: Option<String>,
    pub env: Vec<String>,
    pub category: String,
    pub name: String,
    pub expires: Option<String>,
    pub custodian: Option<String>,
    pub project: Option<String>,
    pub verify_url: Option<String>,
}

impl CanixSecretTarget {
    pub fn expected_secret_path(&self) -> String {
        if let Some(ref user) = self.user {
            format!("secrets/users/{user}/{}/{}.age", self.category, self.name)
        } else if let Some(ref host) = self.host {
            format!("secrets/hosts/{host}/{}/{}.age", self.category, self.name)
        } else if let Some(ref rm) = self.root_module {
            format!("secrets/modules/{rm}/{}/{}.age", self.category, self.name)
        } else {
            format!("secrets/{}/{}.age", self.category, self.name)
        }
    }
}

/// Strict allowlist of `canix secret store` CLI flags; never includes secret value or `--allow-dirty-source`.
pub fn build_canix_secret_store_args(target: &CanixSecretTarget) -> Vec<String> {
    let mut args = vec!["secret".to_string(), "store".to_string()];
    if let Some(ref user) = target.user {
        args.push("--user".to_string());
        args.push(user.clone());
        if !target.env.is_empty() {
            for var in &target.env {
                args.push("--env".to_string());
                args.push(var.clone());
            }
        } else {
            args.push("--bare".to_string());
        }
    } else if let Some(ref host) = target.host {
        args.push("--host".to_string());
        args.push(host.clone());
        args.push("--bare".to_string());
    } else if let Some(ref rm) = target.root_module {
        args.push("--root-module".to_string());
        args.push(rm.clone());
        args.push("--bare".to_string());
    }
    args.push("--category".to_string());
    args.push(target.category.clone());
    args.push("--name".to_string());
    args.push(target.name.clone());
    if let Some(ref expires) = target.expires {
        args.push("--expires".to_string());
        args.push(expires.clone());
    }
    if let Some(ref custodian) = target.custodian {
        args.push("--custodian".to_string());
        args.push(custodian.clone());
    }
    if let Some(ref project) = target.project {
        args.push("--project".to_string());
        args.push(project.clone());
    }
    if let Some(ref verify_url) = target.verify_url {
        args.push("--verify-url".to_string());
        args.push(verify_url.clone());
    }
    args
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CanixRejectedReason {
    CanixExists,
    CanixInvalid,
    CanixVerifyFailed,
    CanixEvalBlocked,
    CanixEncryptFailed,
    CanixUnavailable,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CanixStoreOutcome {
    Registered {
        path: String,
        committed_sha: String,
        verify: String,
        rekey: String,
        ops_id: Option<String>,
    },
    CommitFailed {
        path: String,
        message: String,
    },
    Uncertain {
        path: String,
        code: String,
        message: String,
    },
    Rejected {
        reason: CanixRejectedReason,
    },
}

#[derive(Deserialize)]
struct CanixStoreSuccessJson {
    path: String,
    committed_sha: String,
    verify: String,
    rekey: String,
    ops_id: Option<String>,
}

#[derive(Deserialize)]
struct CanixStoreErrorJson {
    error: CanixStoreErrorBody,
}

#[derive(Deserialize)]
struct CanixStoreErrorBody {
    code: String,
    #[allow(dead_code)]
    message: String,
    path: Option<String>,
}

/// Runs `canix secret store` passing the secret exclusively over stdin (never in argv).
pub async fn run_canix_secret_store(
    runner: &dyn FleetixCommandRunner,
    config: &CanixSecretStoreConfig,
    target: &CanixSecretTarget,
    secret_value: &str,
) -> CanixStoreOutcome {
    let expected_path = target.expected_secret_path();
    let args = build_canix_secret_store_args(target);
    let mut env = BTreeMap::new();
    env.insert(
        "CANIX_FLAKE_ROOT".to_string(),
        config.repo_root.to_string_lossy().into_owned(),
    );

    let result = match runner
        .run(
            &config.bin.to_string_lossy(),
            &args,
            Some(&config.repo_root),
            &env,
            Some(secret_value),
            Duration::from_secs(120),
        )
        .await
    {
        Ok(r) => r,
        Err(err) if err.starts_with("spawn_error:") => {
            return CanixStoreOutcome::Rejected {
                reason: CanixRejectedReason::CanixUnavailable,
            };
        }
        Err(_) => {
            return CanixStoreOutcome::Uncertain {
                path: expected_path,
                code: "interrupted".to_string(),
                message: "Canix secret registration was interrupted. Inspect the repository before retrying.".to_string(),
            };
        }
    };

    let trimmed = result.stdout.trim();
    if result.exit_code == 0 && !result.timed_out {
        let Ok(payload) = serde_json::from_str::<CanixStoreSuccessJson>(trimmed) else {
            return CanixStoreOutcome::Uncertain {
                path: expected_path,
                code: "invalid_output".to_string(),
                message: "Canix exited without a valid registration receipt.".to_string(),
            };
        };
        if payload.path != expected_path {
            return CanixStoreOutcome::Uncertain {
                path: expected_path,
                code: "invalid_output".to_string(),
                message: "Canix reported an unexpected destination path.".to_string(),
            };
        }
        if payload.rekey == "queued" && payload.ops_id.is_none() {
            return CanixStoreOutcome::Uncertain {
                path: expected_path,
                code: "invalid_output".to_string(),
                message: "Canix reported a queued rekey without an operation ID.".to_string(),
            };
        }
        return CanixStoreOutcome::Registered {
            path: payload.path,
            committed_sha: payload.committed_sha,
            verify: payload.verify,
            rekey: payload.rekey,
            ops_id: payload.ops_id,
        };
    }

    if let Ok(err_json) = serde_json::from_str::<CanixStoreErrorJson>(trimmed) {
        match err_json.error.code.as_str() {
            "commit_failed" => {
                let p = err_json.error.path.unwrap_or(expected_path);
                return CanixStoreOutcome::CommitFailed {
                    message: format!(
                        "Encrypted files were written to {p} but could not be committed. Inspect git status before retrying."
                    ),
                    path: p,
                };
            }
            "exists" => {
                return CanixStoreOutcome::Rejected {
                    reason: CanixRejectedReason::CanixExists,
                };
            }
            "invalid" => {
                return CanixStoreOutcome::Rejected {
                    reason: CanixRejectedReason::CanixInvalid,
                };
            }
            "verify_failed" => {
                return CanixStoreOutcome::Rejected {
                    reason: CanixRejectedReason::CanixVerifyFailed,
                };
            }
            "eval_blocked" => {
                return CanixStoreOutcome::Rejected {
                    reason: CanixRejectedReason::CanixEvalBlocked,
                };
            }
            "encrypt_failed" => {
                return CanixStoreOutcome::Rejected {
                    reason: CanixRejectedReason::CanixEncryptFailed,
                };
            }
            _ => {}
        }
    }

    CanixStoreOutcome::Uncertain {
        path: expected_path,
        code: if result.timed_out {
            "timed_out".to_string()
        } else {
            "invalid_output".to_string()
        },
        message: if result.timed_out {
            "Canix secret registration timed out. Inspect the repository before retrying.".to_string()
        } else {
            "Canix exited with an unrecognized result. Inspect the repository before retrying.".to_string()
        },
    }
}

// ---------------------------------------------------------------------------
// `herdr.dev` seam: `canicode fleetix via <target>` transport wrapper (`hc machine add --via`)
// ---------------------------------------------------------------------------

/// Resolved transport command for `canicode fleetix via <target> [-- <remote-cmd...>]`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetixViaPlan {
    pub target: String,
    pub resolved_host: String,
    pub local_direct: bool,
    pub program: String,
    pub args: Vec<String>,
}

/// Validates a `fleetix via <target>` target against flag injection and shell metacharacters.
pub fn validate_fleetix_via_target(target: &str) -> Result<String, FleetixError> {
    let trimmed = target.trim();
    if trimmed.is_empty() || trimmed.len() > 255 {
        return Err(FleetixError::InvalidTarget(
            "Fleetix via target must be 1..=255 characters".to_string(),
        ));
    }
    if trimmed.starts_with('-') {
        return Err(FleetixError::InvalidTarget(
            "Fleetix via target must not start with '-'".to_string(),
        ));
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, ';' | '|' | '&' | '$' | '`' | '\'' | '"'))
    {
        return Err(FleetixError::InvalidTarget(format!(
            "Fleetix via target contains forbidden characters: {trimmed}"
        )));
    }
    Ok(trimmed.to_string())
}

/// Builds the stdio-transparent transport invocation for `canicode fleetix via <target>`,
/// compatible with `hc machine add --via "canicode fleetix via <target>"`.
///
/// If `<target>` matches `local_hostname`, runs locally without SSH (honoring Atlas local-host identity).
pub fn build_fleetix_via_plan(
    target: &str,
    remote_args: &[String],
    local_hostname: Option<&str>,
    ssh_bin: Option<&str>,
) -> Result<FleetixViaPlan, FleetixError> {
    let clean_target = validate_fleetix_via_target(target)?;
    let target_host_part = clean_target
        .rsplit_once('@')
        .map(|(_, h)| h.to_string())
        .unwrap_or_else(|| clean_target.clone());

    let is_local = local_hostname.is_some_and(|local| {
        let local_short = local.trim().split('.').next().unwrap_or("").to_ascii_lowercase();
        let target_short = target_host_part
            .split('.')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        !local_short.is_empty() && local_short == target_short
    });

    if is_local {
        let (program, args) = if let Some((first, rest)) = remote_args.split_first() {
            (first.clone(), rest.to_vec())
        } else {
            ("/bin/sh".to_string(), vec!["-l".to_string()])
        };
        return Ok(FleetixViaPlan {
            target: clean_target,
            resolved_host: target_host_part,
            local_direct: true,
            program,
            args,
        });
    }

    let ssh = ssh_bin
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("ssh")
        .to_string();

    let mut args = vec![
        "-T".to_string(),
        "-o".to_string(),
        "BatchMode=yes".to_string(),
        "-o".to_string(),
        "ConnectTimeout=10".to_string(),
        "--".to_string(),
        clean_target.clone(),
    ];
    args.extend(remote_args.iter().cloned());

    Ok(FleetixViaPlan {
        target: clean_target,
        resolved_host: target_host_part,
        local_direct: false,
        program: ssh,
        args,
    })
}

/// Executes a `FleetixViaPlan` inheriting stdin/stdout/stderr for transparent `hc --via` piping.
pub fn execute_fleetix_via_plan(plan: &FleetixViaPlan) -> Result<i32, FleetixError> {
    let status = std::process::Command::new(&plan.program)
        .args(&plan.args)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
        .map_err(|e| FleetixError::CommandFailed(format!("failed to execute {}: {e}", plan.program)))?;
    Ok(status.code().unwrap_or(1))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::StorageConfig;
    use tokio::sync::Mutex;

    struct MockRunner {
        calls: Mutex<Vec<(String, Vec<String>, Option<String>)>>,
        reply: FleetixCommandOutput,
    }

    #[async_trait]
    impl FleetixCommandRunner for MockRunner {
        async fn run(
            &self,
            program: &str,
            args: &[String],
            _cwd: Option<&Path>,
            _env: &BTreeMap<String, String>,
            stdin: Option<&str>,
            _timeout: Duration,
        ) -> Result<FleetixCommandOutput, String> {
            self.calls.lock().await.push((
                program.to_string(),
                args.to_vec(),
                stdin.map(str::to_string),
            ));
            Ok(self.reply.clone())
        }
    }

    #[test]
    fn host_resolution_project_key_and_ranking() {
        let mut env = BTreeMap::new();
        env.insert(ENV_FLEETIX_PLACEMENT.into(), "true".into());
        env.insert(ENV_FLEETIX_CLAIM_TTL_SECS.into(), "25".into());
        env.insert(ENV_FLEETIX_HOST_MAP.into(), "env-custom=nomad".into());
        env.insert(ENV_FLEETIX_PROJECT_MAP.into(), "app=phemus".into());
        let cfg = FleetixConfig::from_env(&env);
        assert!(cfg.enabled);
        assert_eq!(cfg.claim_ttl_secs, 30); // clamped >= 30

        let atlas_peer = FleetixPeerDescriptor {
            environment_id: "env-a".into(),
            label: "nomad".into(), // display label MUST NOT influence binding
            urls: vec!["https://server.wg.example".into()],
        };
        assert_eq!(
            resolve_fleetix_host_for_peer(&atlas_peer, &cfg.host_map),
            FleetixPeerHostResolution::Matched(FleetixComputeHost::Atlas)
        );

        let generic_peer = FleetixPeerDescriptor {
            environment_id: "env-g".into(),
            label: "atlas".into(),
            urls: vec!["https://atlas.example.org".into()],
        };
        assert_eq!(
            resolve_fleetix_host_for_peer(&generic_peer, &cfg.host_map),
            FleetixPeerHostResolution::Unmanaged
        );

        let nomad_peer = FleetixPeerDescriptor {
            environment_id: "env-custom".into(),
            label: "Nomad".into(),
            urls: vec![],
        };
        assert_eq!(
            resolve_fleetix_host_for_peer(&nomad_peer, &cfg.host_map),
            FleetixPeerHostResolution::Matched(FleetixComputeHost::Nomad)
        );

        let mut hosts = BTreeMap::new();
        hosts.insert(
            "atlas".into(),
            ComputeHostStatus {
                host: "atlas".into(),
                state: "free".into(),
                stale: false,
                remaining_headroom_bytes: Some(8_000_000_000),
                projects: None,
            },
        );
        hosts.insert(
            "nomad".into(),
            ComputeHostStatus {
                host: "nomad".into(),
                state: "free".into(),
                stale: false,
                remaining_headroom_bytes: Some(16_000_000_000),
                projects: Some(BTreeMap::from([("phemus".into(), serde_json::json!({}))])),
            },
        );
        let snap = ComputeAvailabilitySnapshot {
            recommended_host: Some("nomad".into()),
            hosts,
        };
        let ranked = rank_linked_environments(&[atlas_peer, nomad_peer], &snap, &cfg.host_map);
        assert_eq!(ranked.len(), 2);
        assert_eq!(ranked[0].host, FleetixComputeHost::Nomad);
        assert!(ranked[0].recommended);

        let proj = FleetixProjectDescriptor {
            id: "app".into(),
            title: Some("App".into()),
            workspace_root: Some("/work/app".into()),
            repository_key: None,
        };
        let key = resolve_fleetix_project_key(
            FleetixComputeHost::Nomad,
            &proj,
            snap.hosts["nomad"].projects.as_ref(),
            &cfg.project_map,
        )
        .unwrap();
        assert_eq!(key.as_deref(), Some("phemus"));
    }

    #[tokio::test]
    async fn canix_secret_store_passes_secret_on_stdin_only() {
        let mut env = BTreeMap::new();
        env.insert(ENV_CANIX_SECRET_STORE_BIN.into(), "/usr/local/bin/canix".into());
        env.insert(ENV_CANIX_REPO_ROOT.into(), "/srv/fixture/canix".into());
        let cfg = resolve_canix_secret_store_config(&env).expect("absolute paths valid");

        // Relative paths must be rejected.
        let mut bad_env = BTreeMap::new();
        bad_env.insert(ENV_CANIX_SECRET_STORE_BIN.into(), "canix".into());
        bad_env.insert(ENV_CANIX_REPO_ROOT.into(), "/srv/fixture/canix".into());
        assert!(resolve_canix_secret_store_config(&bad_env).is_none());

        let target = CanixSecretTarget {
            user: Some("can".into()),
            host: None,
            root_module: None,
            env: vec!["API_KEY".into()],
            category: "ai".into(),
            name: "provider-token".into(),
            expires: None,
            custodian: Some("can".into()),
            project: None,
            verify_url: None,
        };
        let expected_path = target.expected_secret_path();
        let runner = MockRunner {
            calls: Mutex::new(Vec::new()),
            reply: FleetixCommandOutput {
                exit_code: 0,
                stdout: serde_json::json!({
                    "path": expected_path,
                    "committed_sha": "abc123",
                    "verify": "passed",
                    "rekey": "queued",
                    "ops_id": "ops-42"
                })
                .to_string(),
                stderr: String::new(),
                timed_out: false,
            },
        };

        let outcome = run_canix_secret_store(&runner, &cfg, &target, "super-secret-val").await;
        assert!(matches!(outcome, CanixStoreOutcome::Registered { ops_id: Some(ref id), .. } if id == "ops-42"));
        let calls = runner.calls.lock().await;
        assert_eq!(calls.len(), 1);
        assert!(!calls[0].1.iter().any(|a| a.contains("super-secret-val")));
        assert!(!calls[0].1.iter().any(|a| a == "--allow-dirty-source"));
        assert_eq!(calls[0].2.as_deref(), Some("super-secret-val"));
    }

    #[tokio::test]
    async fn fleetix_claim_journal_persists_in_sqlite() {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::open(StorageConfig::file(dir.path().join("statev2.sqlite"))).unwrap();
        let svc = FleetixPlacementService::new(FleetixConfig::default(), storage);
        let claim = FleetixActiveClaim {
            id: "claim-1".into(),
            host: FleetixComputeHost::Nomad,
            holder: "canicode-atlas".into(),
            phase: Some("running".into()),
            stage: None,
            expires_at: None,
        };
        svc.record_claim_in_journal(&claim, "thread-9").await.unwrap();
        svc.mark_claim_stopped("claim-1").await.unwrap();
        let rows = svc.list_journal_claims().await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].claim_id, "claim-1");
        assert!(rows[0].confirmed_stopped);
    }

    #[test]
    fn fleetix_via_plan_respects_local_host_and_rejects_injection() {
        assert!(build_fleetix_via_plan("-oProxyCommand=evil", &[], None, None).is_err());
        assert!(build_fleetix_via_plan("nomad;id", &[], None, None).is_err());

        let remote = build_fleetix_via_plan(
            "can@nomad",
            &["hc".into(), "agent".into()],
            Some("atlas"),
            None,
        )
        .unwrap();
        assert!(!remote.local_direct);
        assert_eq!(remote.program, "ssh");
        assert!(remote.args.contains(&"--".to_string()));
        assert!(remote.args.contains(&"can@nomad".to_string()));

        let local = build_fleetix_via_plan(
            "atlas",
            &["/bin/echo".into(), "ok".into()],
            Some("atlas.internal"),
            None,
        )
        .unwrap();
        assert!(local.local_direct);
        assert_eq!(local.program, "/bin/echo");
        assert_eq!(local.args, vec!["ok"]);
    }
}
