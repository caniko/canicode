use serde::de;
use serde::{Deserialize, Deserializer, Serialize};

use crate::primitives::{
    DpopFailureReason, EnvironmentId, ExtraFields, GitRefName, PositiveInt, ProjectId,
    SourceControlProviderKind, ThreadId, TrimmedNonEmptyString, serde_helpers,
};

/// Frozen HTTP endpoint paths shared across bridge clients and server.
pub const ROUTE_ENVIRONMENT_DESCRIPTOR: &str = "/.well-known/t3/environment";
pub const ROUTE_PAIR: &str = "/pair";
pub const ROUTE_PAIRING_FRAGMENT: &str = "#token";
pub const ROUTE_WEBSOCKET: &str = "/ws";
pub const WEBSOCKET_FRAMING: &str = "json";
pub const ROUTE_AUTH_SESSION: &str = "/api/auth/session";
pub const ROUTE_AUTH_BROWSER_SESSION: &str = "/api/auth/browser-session";
pub const ROUTE_OAUTH_TOKEN: &str = "/oauth/token";
pub const ROUTE_AUTH_WEBSOCKET_TICKET: &str = "/api/auth/websocket-ticket";
pub const ROUTE_AUTH_WEBSOCKET_TICKET_FOR: &str = "/api/auth/websocket-ticket/:use";
pub const ROUTE_AUTH_PAIRING_TOKEN: &str = "/api/auth/pairing-token";
pub const ROUTE_RELAY_DPOP_TOKEN: &str = "/v1/client/dpop-token";
pub const ROUTE_ORCHESTRATION_SHELL: &str = "/api/orchestration/shell";
pub const ROUTE_ORCHESTRATION_THREAD: &str = "/api/orchestration/threads/:threadId";
pub const ROUTE_ORCHESTRATION_THREAD_TRANSCRIPT: &str =
    "/api/orchestration/threads/:threadId/transcript";
pub const ROUTE_ORCHESTRATION_THREAD_BOUNDED: &str =
    "/api/orchestration/threads/:threadId/bounded";
pub const ROUTE_ORCHESTRATION_THREAD_HISTORY: &str =
    "/api/orchestration/threads/:threadId/history";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExecutionEnvironmentPlatformOs {
    Darwin,
    Linux,
    Windows,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExecutionEnvironmentPlatformArch {
    Arm64,
    X64,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EnvironmentMachineKind {
    #[serde(rename = "server")]
    Server,
    #[serde(rename = "cloud")]
    Cloud,
    #[serde(rename = "linux")]
    Linux,
    #[serde(rename = "desktop")]
    Desktop,
    #[serde(rename = "laptop")]
    Laptop,
    #[serde(rename = "mac-mini")]
    MacMini,
    #[serde(rename = "mac-studio")]
    MacStudio,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionEnvironmentPlatform {
    pub os: ExecutionEnvironmentPlatformOs,
    pub arch: ExecutionEnvironmentPlatformArch,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "serde_helpers::forward_compatible_optional"
    )]
    pub machine: Option<EnvironmentMachineKind>,
    #[serde(flatten, default, skip_serializing_if = "ExtraFields::is_empty")]
    pub extra: ExtraFields,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThreadEnvMode {
    Local,
    Worktree,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum WorktreeSubmodules {
    #[serde(rename = "recursive")]
    Recursive,
    #[serde(rename = "top-level")]
    TopLevel,
    #[serde(rename = "none")]
    None,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ServerSelfUpdateMethod {
    #[serde(rename = "boot-service")]
    BootService,
    #[serde(rename = "respawn")]
    Respawn,
    #[serde(rename = "desktop-app")]
    DesktopApp,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ServerSelfUpdateCapability {
    #[serde(rename = "boot-service")]
    BootService,
    #[serde(rename = "respawn")]
    Respawn,
    #[serde(rename = "desktop-managed")]
    DesktopManaged,
}

/// Non-empty path that is NEVER trimmed (spaces may be part of the installed path).
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct InstalledPath(String);

impl InstalledPath {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if raw.is_empty() {
            Err("installed path must be non-empty")
        } else {
            Ok(Self(raw))
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for InstalledPath {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum ServerInstallation {
    #[serde(rename = "npx")]
    Npx,
    #[serde(rename = "pnpm-dlx")]
    PnpmDlx,
    #[serde(rename = "bunx")]
    Bunx,
    #[serde(rename = "npm-global", rename_all = "camelCase")]
    NpmGlobal { prefix: TrimmedNonEmptyString },
    #[serde(rename = "t3-launcher", rename_all = "camelCase")]
    T3Launcher {
        launcher: InstalledPath,
        base_dir: InstalledPath,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileAttachmentsCapability {
    pub max_upload_bytes: PositiveInt,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum NormalizedImageMimeType {
    #[serde(rename = "image/jxl")]
    ImageJxl,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedImageUploadsCapability {
    pub max_upload_bytes: PositiveInt,
    pub mime_types: Vec<NormalizedImageMimeType>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionEnvironmentCapabilities {
    #[serde(default = "serde_helpers::default_false")]
    pub repository_identity: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub connection_probe: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub access_token_renewal: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub attachment_uploads: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub question_attachments: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub file_attachments: Option<FileAttachmentsCapability>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub normalized_image_uploads: Option<NormalizedImageUploadsCapability>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub pull_requests: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub pull_request_checks: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub issues: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub side_chats: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub vcs_branch_status: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub inline_message_context: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub required_worktree_bootstrap: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_settlement: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_auto_settlement: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub storage_cleanup: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub storage_cleanup_run: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub database_storage: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub otlp_endpoint_check: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub secret_source_check: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub project_worktree_cleanup: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub settled_worktree_cleanup: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub worktrees_directory: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub fast_worktree_checkout: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_auto_settlement_scope: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_restart_continuation: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub project_settings_overrides: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub project_provider_instance_overrides: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_snooze: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_force_stop: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub host_pressure: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub environment_themes: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub usage_limit_sources: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub provider_workspace_snapshots_on_demand: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub model_catalog_refresh: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub usage_price_overrides: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub usage_model_aliases: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_pinning: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_pin_reorder: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_active_reorder: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_auto_settle_opt_out: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_project_from_scratch: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_title_regeneration: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_visited_tracking: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_pull_request_linking: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub server_resolved_command_context: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_stop: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub local_server_stop: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub preview_tunnel_setting: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_pull_requests: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_pull_request_watch: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub pull_request_stack_actions: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub server_self_update: Option<ServerSelfUpdateCapability>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub npm_release_lookup: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "serde_helpers::forward_compatible_optional"
    )]
    pub server_installation: Option<ServerInstallation>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub server_self_update_progress: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub server_update_staging: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub server_update_thread_continuation: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub agent_activity_publishing: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub project_clone_tracking: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub project_organization: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_workspace_moves: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub ignored_file_listing: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub ignored_file_search: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub environment_icon: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub desktop_app_update: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub desktop_app_channel_switch: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub command_output_streaming: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub server_browser: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub peer_links: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub mcp_mode_limit_header: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub link_fence: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub link_thread_stream: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub link_client_pairing: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub link_pairing_for_link: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_import: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub mcp_approval_codes: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub peer_link_pairing_codes: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub mcp_hosted_approval: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub triage: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub one_time_schedules: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub fresh_context: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub scheduled_task_thread_modes: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub voice_transcription: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub cloud_voice_transcription: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub shell_thread_families: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub shell_older_settled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub html_preview_theme: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub linked_thread_refreshes: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub agent_feedback: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub issue_linked_threads: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub issue_tracker_accounts: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub composer_draft_sync: Option<bool>,
    #[serde(flatten, default, skip_serializing_if = "ExtraFields::is_empty")]
    pub extra: ExtraFields,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionEnvironmentDescriptor {
    pub environment_id: EnvironmentId,
    pub label: TrimmedNonEmptyString,
    pub platform: ExecutionEnvironmentPlatform,
    pub server_version: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub orchestration_protocol_version: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub database_migration: Option<i64>,
    pub capabilities: ExecutionEnvironmentCapabilities,
    #[serde(flatten, default, skip_serializing_if = "ExtraFields::is_empty")]
    pub extra: ExtraFields,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum RepositoryIdentityLocatorSource {
    #[serde(rename = "git-remote")]
    GitRemote,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryIdentityLocator {
    pub source: RepositoryIdentityLocatorSource,
    pub remote_name: GitRefName,
    pub remote_url: TrimmedNonEmptyString,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryOrigin {
    pub canonical_key: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub remote_url: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub display_name: Option<TrimmedNonEmptyString>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryIdentity {
    pub canonical_key: TrimmedNonEmptyString,
    pub locator: RepositoryIdentityLocator,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub web_url: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub root_path: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub display_name: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub provider: Option<SourceControlProviderKind>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub owner: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub name: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub origin: Option<RepositoryOrigin>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedProjectRef {
    pub environment_id: EnvironmentId,
    pub project_id: ProjectId,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedThreadRef {
    pub environment_id: EnvironmentId,
    pub thread_id: ThreadId,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentRequestInvalidReason {
    InvalidScope,
    ScopeNotGranted,
    InvalidCommand,
    InvalidHistoryCursor,
    ThreadTranscriptTooLarge,
    InvalidAudio,
    SpeechUnavailable,
    SpeechBusy,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentAuthInvalidReason {
    MissingCredential,
    InvalidCredential,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentOperationForbiddenReason {
    CurrentSessionRevokeNotAllowed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentResourceNotFoundReason {
    ThreadNotFound,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentInternalErrorReason {
    BootstrapValidationFailed,
    BrowserSessionIssuanceFailed,
    BrowserSessionCookieFailed,
    AccessTokenIssuanceFailed,
    WebsocketTicketIssuanceFailed,
    PairingCredentialIssuanceFailed,
    PairingLinksLoadFailed,
    PairingLinkRevokeFailed,
    ClientSessionsLoadFailed,
    ClientSessionRevokeFailed,
    ConnectDeviceApproveFailed,
    ConnectDeviceRevokeFailed,
    ProjectSnapshotFailed,
    ProjectMutationFailed,
    OrchestrationSnapshotFailed,
    OrchestrationThreadSnapshotFailed,
    OrchestrationThreadBoundedSnapshotFailed,
    OrchestrationThreadHistoryFailed,
    InternalError,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EnvironmentRequestInvalidCode {
    #[serde(rename = "invalid_request")]
    InvalidRequest,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EnvironmentAuthInvalidCode {
    #[serde(rename = "auth_invalid")]
    AuthInvalid,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EnvironmentScopeRequiredCode {
    #[serde(rename = "insufficient_scope")]
    InsufficientScope,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EnvironmentConnectApprovalPendingCode {
    #[serde(rename = "connect_approval_pending")]
    ConnectApprovalPending,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EnvironmentOperationForbiddenCode {
    #[serde(rename = "operation_forbidden")]
    OperationForbidden,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EnvironmentNotFoundCode {
    #[serde(rename = "not_found")]
    NotFound,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EnvironmentInternalErrorCode {
    #[serde(rename = "internal_error")]
    InternalError,
}

/// Tagged HTTP error union matching `EnvironmentHttpCommonError` (`_tag` discriminant).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "_tag")]
pub enum EnvironmentHttpCommonError {
    #[serde(rename = "EnvironmentRequestInvalidError", rename_all = "camelCase")]
    RequestInvalid {
        code: EnvironmentRequestInvalidCode,
        reason: EnvironmentRequestInvalidReason,
        trace_id: TrimmedNonEmptyString,
    },
    #[serde(rename = "EnvironmentAuthInvalidError", rename_all = "camelCase")]
    AuthInvalid {
        code: EnvironmentAuthInvalidCode,
        reason: EnvironmentAuthInvalidReason,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        dpop_failure_reason: Option<DpopFailureReason>,
        trace_id: TrimmedNonEmptyString,
    },
    #[serde(rename = "EnvironmentScopeRequiredError", rename_all = "camelCase")]
    ScopeRequired {
        code: EnvironmentScopeRequiredCode,
        required_scope: crate::auth::AuthEnvironmentScope,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        required_permission: Option<String>,
        trace_id: TrimmedNonEmptyString,
    },
    #[serde(
        rename = "EnvironmentConnectApprovalPendingError",
        rename_all = "camelCase"
    )]
    ConnectApprovalPending {
        code: EnvironmentConnectApprovalPendingCode,
        trace_id: TrimmedNonEmptyString,
    },
    #[serde(
        rename = "EnvironmentOperationForbiddenError",
        rename_all = "camelCase"
    )]
    OperationForbidden {
        code: EnvironmentOperationForbiddenCode,
        reason: EnvironmentOperationForbiddenReason,
        trace_id: TrimmedNonEmptyString,
    },
    #[serde(
        rename = "EnvironmentResourceNotFoundError",
        rename_all = "camelCase"
    )]
    ResourceNotFound {
        code: EnvironmentNotFoundCode,
        reason: EnvironmentResourceNotFoundReason,
        trace_id: TrimmedNonEmptyString,
    },
    #[serde(rename = "EnvironmentInternalError", rename_all = "camelCase")]
    Internal {
        code: EnvironmentInternalErrorCode,
        reason: EnvironmentInternalErrorReason,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        detail: Option<String>,
        trace_id: TrimmedNonEmptyString,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentConnectReachabilityCause {
    NotLinked,
    ConnectorNotRunning,
    ConnectorNotReady,
    EdgeUnreachable,
    NoConnector,
    OriginUnreachable,
    DnsFailed,
    Timeout,
    UnexpectedResponse,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status")]
pub enum EnvironmentConnectReachability {
    #[serde(rename = "reachable", rename_all = "camelCase")]
    Reachable {
        checked_at: String,
        #[serde(deserialize_with = "serde_helpers::required_nullable")]
        ready_connections: Option<i64>,
        #[serde(deserialize_with = "serde_helpers::required_nullable")]
        protocol: Option<String>,
    },
    #[serde(rename = "unreachable", rename_all = "camelCase")]
    Unreachable {
        checked_at: String,
        cause: EnvironmentConnectReachabilityCause,
        reason: String,
        #[serde(deserialize_with = "serde_helpers::required_nullable")]
        hint: Option<String>,
        fix: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentCloudLinkStateResult {
    pub linked: bool,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub cloud_user_id: Option<String>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub relay_url: Option<String>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub relay_issuer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub managed_tunnel_active: Option<bool>,
    pub publish_agent_activity: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub hold_webhooks_while_offline: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub link_revoked: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub reachability: Option<EnvironmentConnectReachability>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub tunnel_hostname: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub linkable_here: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnvironmentCloudPreferencesRequest {
    pub publish_agent_activity: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub hold_webhooks_while_offline: Option<bool>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnvironmentOrchestrationShellSnapshotQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub omit_idle_subagents: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub omit_older_settled: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub resume_from: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnvironmentOrchestrationThreadBoundedSnapshotQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub defer_work: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub compact_turn_items: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub dedupe_bodies: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub compact_ids: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThreadHistoryView {
    Conversation,
    Activity,
    Work,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnvironmentOrchestrationThreadHistoryQuery {
    pub cursor: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub through_entry_id: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub view: Option<ThreadHistoryView>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub defer_work: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub detach: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub compact_ids: Option<String>,
}
