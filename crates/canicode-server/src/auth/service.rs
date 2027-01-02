//! Core authentication service backed by SQLite (`auth_sessions`, `auth_pairing_links`,
//! `auth_connect_devices`) and `ServerSecretStore`.
//!
//! Covers:
//! - Auth descriptor & session cookie naming (`resolve_session_cookie_name`)
//! - Browser cookie session issuance & origin validation
//! - One-time pairing link issuance, atomic consumption, and revocation
//! - `/oauth/token` Bearer & DPoP token exchange + DPoP renewal
//! - Purpose-bound WebSocket tickets (`/api/auth/websocket-ticket/:use` + legacy bare route)
//! - Session & client revocation (`revoke`, `revoke_others`, `revoke_by_proof_key`)
//! - MCP OAuth 2.1 client sessions and revocation

use std::collections::HashSet;
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use canicode_protocol::auth::{
    AUTH_ACCESS_TOKEN_TYPE, AuthClientMetadataDeviceType, AuthEnvironmentScope,
    AuthMcpClientAccess, AuthWebSocketTicketUse, ServerAuthBootstrapMethod, ServerAuthDescriptor,
    ServerAuthPolicy, ServerAuthSessionMethod, ServerUpdateScopeLiteral,
};
use canicode_protocol::primitives::{DpopFailureReason, RuntimeMode, TrimmedNonEmptyString};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use rand::RngCore;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::sync::Mutex as AsyncMutex;
use url::Url;
use uuid::Uuid;

use crate::auth::dpop::{consume_dpop_replay_marker, verify_dpop_proof};
use crate::auth::mcp_oauth::{MCP_OAUTH_SIGNING_SECRET_NAME, McpOAuthStore};
use crate::auth::secrets::{PayloadSigner, SecretStoreError, ServerSecretStore};
use crate::storage::{Storage, StorageError};

pub const SERVER_SIGNING_SECRET_NAME: &str = "server-signing-key";
pub const SESSION_COOKIE_BASE_NAME: &str = "t3_session";

pub const PAIRING_CODE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
pub const PAIRING_CODE_LENGTH: usize = 12;

pub const INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT: &str = "administrative-bootstrap";
pub const PAIRING_LINK_SUBJECT: &str = "one-time-token";
pub const MCP_CLIENT_SUBJECT: &str = "mcp-client";
pub const LOCAL_OPERATOR_MCP_SUBJECT: &str = "mcp-client:local-operator";
pub const MCP_APPROVAL_SUBJECT_PREFIX: &str = "mcp-approval:";

pub const DESKTOP_RENDERER_ORIGINS: [&str; 4] = [
    "t3code://app",
    "t3code-dev://app",
    "tauri://localhost",
    "http://tauri.localhost",
];

const DEFAULT_ONE_TIME_TOKEN_TTL_SECS: i64 = 5 * 60;
const DEFAULT_SESSION_TTL_DAYS: i64 = 30;
const DEFAULT_WEBSOCKET_TICKET_TTL_SECS: i64 = 5 * 60;
const RENEWABLE_ACCESS_TOKEN_TTL_SECS: i64 = 60 * 60;
const RENEWABLE_SESSION_WINDOW_DAYS: i64 = 30;
const MCP_CLIENT_SESSION_TTL_DAYS: i64 = 30;

/// Standard 16 client scopes (exact order matching `packages/contracts/src/auth.ts`).
pub const STANDARD_CLIENT_SCOPES: [AuthEnvironmentScope; 16] = [
    AuthEnvironmentScope::OrchestrationRead,
    AuthEnvironmentScope::OrchestrationOperate,
    AuthEnvironmentScope::SettingsWrite,
    AuthEnvironmentScope::ProvidersManage,
    AuthEnvironmentScope::EnvironmentMaintain,
    AuthEnvironmentScope::PreviewOperate,
    AuthEnvironmentScope::DiagnosticsRead,
    AuthEnvironmentScope::TerminalRead,
    AuthEnvironmentScope::TerminalOperate,
    AuthEnvironmentScope::SourceControlWrite,
    AuthEnvironmentScope::FilesystemRead,
    AuthEnvironmentScope::FilesystemWrite,
    AuthEnvironmentScope::RelayRead,
    AuthEnvironmentScope::AccessRead,
    AuthEnvironmentScope::AccessWrite,
    AuthEnvironmentScope::RelayWrite,
];

/// Full 17 administrative scopes (`STANDARD_CLIENT_SCOPES` + `relay:configure`).
pub const ADMINISTRATIVE_CLIENT_SCOPES: [AuthEnvironmentScope; 17] = [
    AuthEnvironmentScope::OrchestrationRead,
    AuthEnvironmentScope::OrchestrationOperate,
    AuthEnvironmentScope::SettingsWrite,
    AuthEnvironmentScope::ProvidersManage,
    AuthEnvironmentScope::EnvironmentMaintain,
    AuthEnvironmentScope::PreviewOperate,
    AuthEnvironmentScope::DiagnosticsRead,
    AuthEnvironmentScope::TerminalRead,
    AuthEnvironmentScope::TerminalOperate,
    AuthEnvironmentScope::SourceControlWrite,
    AuthEnvironmentScope::FilesystemRead,
    AuthEnvironmentScope::FilesystemWrite,
    AuthEnvironmentScope::RelayRead,
    AuthEnvironmentScope::AccessRead,
    AuthEnvironmentScope::AccessWrite,
    AuthEnvironmentScope::RelayWrite,
    AuthEnvironmentScope::RelayConfigure,
];

/// Legacy 8-scope subset emitted in `scopes` alongside full `permissions`.
pub fn is_legacy_scope(scope: AuthEnvironmentScope) -> bool {
    matches!(
        scope,
        AuthEnvironmentScope::OrchestrationRead
            | AuthEnvironmentScope::OrchestrationOperate
            | AuthEnvironmentScope::TerminalOperate
            | AuthEnvironmentScope::ReviewWrite
            | AuthEnvironmentScope::AccessRead
            | AuthEnvironmentScope::AccessWrite
            | AuthEnvironmentScope::RelayRead
            | AuthEnvironmentScope::RelayWrite
    )
}

/// Computes `(scopes, permissions)` matching `packages/contracts/src/auth.ts::authScopeResponse`.
pub fn auth_scope_response(
    granted: &[AuthEnvironmentScope],
) -> (Vec<AuthEnvironmentScope>, Vec<AuthEnvironmentScope>) {
    let legacy = granted
        .iter()
        .copied()
        .filter(|s| is_legacy_scope(*s))
        .collect();
    (legacy, granted.to_vec())
}

/// Maps a fine-grained scope to its legacy parent scope for `insufficient_scope` / RPC errors.
pub fn auth_scope_required_pair(
    required_permission: AuthEnvironmentScope,
) -> (AuthEnvironmentScope, AuthEnvironmentScope) {
    let required_scope = match required_permission {
        AuthEnvironmentScope::RelayConfigure => AuthEnvironmentScope::RelayWrite,
        AuthEnvironmentScope::FilesystemRead | AuthEnvironmentScope::DiagnosticsRead => {
            AuthEnvironmentScope::OrchestrationRead
        }
        AuthEnvironmentScope::SettingsWrite
        | AuthEnvironmentScope::ProvidersManage
        | AuthEnvironmentScope::EnvironmentMaintain
        | AuthEnvironmentScope::PreviewOperate
        | AuthEnvironmentScope::SourceControlWrite
        | AuthEnvironmentScope::FilesystemWrite => AuthEnvironmentScope::OrchestrationOperate,
        AuthEnvironmentScope::TerminalRead => AuthEnvironmentScope::TerminalOperate,
        other => other,
    };
    (required_scope, required_permission)
}

pub fn scope_to_str(scope: AuthEnvironmentScope) -> &'static str {
    match scope {
        AuthEnvironmentScope::OrchestrationRead => "orchestration:read",
        AuthEnvironmentScope::OrchestrationOperate => "orchestration:operate",
        AuthEnvironmentScope::SettingsWrite => "settings:write",
        AuthEnvironmentScope::ProvidersManage => "providers:manage",
        AuthEnvironmentScope::EnvironmentMaintain => "environment:maintain",
        AuthEnvironmentScope::PreviewOperate => "preview:operate",
        AuthEnvironmentScope::DiagnosticsRead => "diagnostics:read",
        AuthEnvironmentScope::TerminalRead => "terminal:read",
        AuthEnvironmentScope::TerminalOperate => "terminal:operate",
        AuthEnvironmentScope::FilesystemRead => "filesystem:read",
        AuthEnvironmentScope::FilesystemWrite => "filesystem:write",
        AuthEnvironmentScope::ReviewWrite => "review:write",
        AuthEnvironmentScope::SourceControlWrite => "source-control:write",
        AuthEnvironmentScope::AccessRead => "access:read",
        AuthEnvironmentScope::AccessWrite => "access:write",
        AuthEnvironmentScope::RelayRead => "relay:read",
        AuthEnvironmentScope::RelayWrite => "relay:write",
        AuthEnvironmentScope::RelayConfigure => "relay:configure",
    }
}

pub fn parse_grant_scope(raw: &str) -> Option<AuthEnvironmentScope> {
    let scope = match raw {
        "orchestration:read" => AuthEnvironmentScope::OrchestrationRead,
        "orchestration:operate" => AuthEnvironmentScope::OrchestrationOperate,
        "settings:write" => AuthEnvironmentScope::SettingsWrite,
        "providers:manage" => AuthEnvironmentScope::ProvidersManage,
        "environment:maintain" => AuthEnvironmentScope::EnvironmentMaintain,
        "preview:operate" => AuthEnvironmentScope::PreviewOperate,
        "diagnostics:read" => AuthEnvironmentScope::DiagnosticsRead,
        "terminal:read" => AuthEnvironmentScope::TerminalRead,
        "terminal:operate" => AuthEnvironmentScope::TerminalOperate,
        "filesystem:read" => AuthEnvironmentScope::FilesystemRead,
        "filesystem:write" => AuthEnvironmentScope::FilesystemWrite,
        "source-control:write" => AuthEnvironmentScope::SourceControlWrite,
        "access:read" => AuthEnvironmentScope::AccessRead,
        "access:write" => AuthEnvironmentScope::AccessWrite,
        "relay:read" => AuthEnvironmentScope::RelayRead,
        "relay:write" => AuthEnvironmentScope::RelayWrite,
        "relay:configure" => AuthEnvironmentScope::RelayConfigure,
        _ => return None,
    };
    Some(scope)
}

pub fn parse_oauth_scopes(raw: &str) -> Option<Vec<AuthEnvironmentScope>> {
    let mut out = Vec::new();
    for token in raw.split_whitespace() {
        let scope = parse_grant_scope(token)?;
        if !out.contains(&scope) {
            out.push(scope);
        }
    }
    (!out.is_empty()).then_some(out)
}

pub fn encode_oauth_scopes(scopes: &[AuthEnvironmentScope]) -> String {
    scopes
        .iter()
        .map(|s| scope_to_str(*s))
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn mcp_client_scopes(access: AuthMcpClientAccess) -> Vec<AuthEnvironmentScope> {
    match access {
        AuthMcpClientAccess::ReadOnly => vec![AuthEnvironmentScope::OrchestrationRead],
        AuthMcpClientAccess::ApprovalRequired
        | AuthMcpClientAccess::AutoAcceptEdits
        | AuthMcpClientAccess::Auto
        | AuthMcpClientAccess::FullAccess => vec![
            AuthEnvironmentScope::OrchestrationRead,
            AuthEnvironmentScope::OrchestrationOperate,
        ],
    }
}

pub fn mcp_access_runtime_ceiling(access: AuthMcpClientAccess) -> Option<RuntimeMode> {
    match access {
        AuthMcpClientAccess::ReadOnly => None,
        AuthMcpClientAccess::ApprovalRequired => Some(RuntimeMode::ApprovalRequired),
        AuthMcpClientAccess::AutoAcceptEdits => Some(RuntimeMode::AutoAcceptEdits),
        AuthMcpClientAccess::Auto => Some(RuntimeMode::Auto),
        AuthMcpClientAccess::FullAccess => Some(RuntimeMode::FullAccess),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ServerMode {
    Web,
    Desktop,
}

/// Returns `true` if `host` listens beyond local loopback (matching `apps/server/src/auth/utils.ts`).
pub fn is_remote_reachable_host(host: Option<&str>) -> bool {
    let Some(raw) = host else {
        return false;
    };
    let normalized = raw
        .trim()
        .to_ascii_lowercase()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_string();
    if normalized == "localhost" || normalized == "::1" {
        return false;
    }
    if let Ok(IpAddr::V4(v4)) = normalized.parse::<IpAddr>() {
        return v4.octets()[0] != 127;
    }
    true
}

pub fn resolve_server_auth_policy(mode: ServerMode, host: Option<&str>) -> ServerAuthPolicy {
    if is_remote_reachable_host(host) {
        ServerAuthPolicy::RemoteReachable
    } else if mode == ServerMode::Desktop {
        ServerAuthPolicy::DesktopManagedLocal
    } else {
        ServerAuthPolicy::LoopbackBrowser
    }
}

pub fn resolve_session_cookie_name(
    mode: ServerMode,
    port: u16,
    host: Option<&str>,
    state_dir: &str,
    environment_id: &str,
    development: bool,
) -> String {
    if mode == ServerMode::Desktop {
        return format!("{SESSION_COOKIE_BASE_NAME}_{port}");
    }
    let remote = !development && is_remote_reachable_host(host);
    let key = if remote { environment_id } else { state_dir };
    let hash = hex::encode(Sha256::digest(key.as_bytes()));
    let prefix = &hash[..12];
    if remote {
        format!("{SESSION_COOKIE_BASE_NAME}_{prefix}")
    } else {
        format!("{SESSION_COOKIE_BASE_NAME}_{port}_{prefix}")
    }
}

pub fn resolve_legacy_session_cookie_name(
    mode: ServerMode,
    host: Option<&str>,
    development: bool,
) -> Option<String> {
    if mode == ServerMode::Web && !development && is_remote_reachable_host(host) {
        Some(SESSION_COOKIE_BASE_NAME.to_string())
    } else {
        None
    }
}

/// Checks whether a browser cookie request's `Origin` header is permitted.
/// Mirrors `apps/server/src/auth/EnvironmentAuth.ts::isBrowserOriginAllowed`.
pub fn is_browser_origin_allowed(
    origin: Option<&str>,
    sec_fetch_site: Option<&str>,
    host: Option<&str>,
    x_forwarded_host: Option<&str>,
    trusted_origins: &HashSet<String>,
) -> bool {
    let Some(origin) = origin else {
        return true;
    };
    if sec_fetch_site == Some("same-origin") {
        return true;
    }
    if trusted_origins.contains(origin) {
        return true;
    }
    let Ok(parsed) = Url::parse(origin) else {
        return false;
    };
    let Some(origin_host) = parsed.host_str() else {
        return false;
    };
    let origin_authority = match parsed.port() {
        Some(port) => format!("{origin_host}:{port}").to_ascii_lowercase(),
        None => origin_host.to_ascii_lowercase(),
    };
    if origin_authority.is_empty() {
        return false;
    }
    let first_header = |val: Option<&str>| -> Option<String> {
        val?.split(',')
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_ascii_lowercase)
    };
    Some(origin_authority.as_str()) == first_header(host).as_deref()
        || Some(origin_authority.as_str()) == first_header(x_forwarded_host).as_deref()
}

/// Signed session claims matching `SessionStore.ts::SessionClaims` byte-for-byte.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionClaims {
    pub v: u32,
    pub kind: String,
    pub sid: String,
    pub sub: String,
    pub scopes: Vec<AuthEnvironmentScope>,
    pub method: ServerAuthSessionMethod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jkt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtc: Option<RuntimeMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plk: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rnw: Option<u8>,
    pub iat: i64,
    pub exp: i64,
}

/// Signed WebSocket ticket claims matching `SessionStore.ts::WebSocketClaims` byte-for-byte.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebSocketTicketClaims {
    pub v: u32,
    pub kind: String,
    pub sid: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aud: Option<AuthWebSocketTicketUse>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jkt: Option<String>,
    pub iat: i64,
    pub exp: i64,
}

#[derive(Clone, Debug, Default)]
pub struct ClientPresentation {
    pub label: Option<String>,
    pub ip_address: Option<String>,
    pub user_agent: Option<String>,
    pub device_type: Option<AuthClientMetadataDeviceType>,
    pub os: Option<String>,
    pub browser: Option<String>,
}

impl ClientPresentation {
    pub fn infer_device_type(&self) -> AuthClientMetadataDeviceType {
        if let Some(dt) = self.device_type {
            return dt;
        }
        let Some(ua) = self.user_agent.as_deref() else {
            return AuthClientMetadataDeviceType::Unknown;
        };
        let lower = ua.to_ascii_lowercase();
        if ["bot", "crawler", "spider", "slurp", "curl", "wget"]
            .iter()
            .any(|k| lower.contains(k))
        {
            return AuthClientMetadataDeviceType::Bot;
        }
        if lower.contains("ipad") || lower.contains("tablet") {
            return AuthClientMetadataDeviceType::Tablet;
        }
        if lower.contains("iphone") || (lower.contains("android") && lower.contains("mobile")) || lower.contains("mobile") {
            return AuthClientMetadataDeviceType::Mobile;
        }
        AuthClientMetadataDeviceType::Desktop
    }
}

#[derive(Clone, Debug)]
pub struct AuthenticatedSession {
    pub session_id: String,
    pub subject: String,
    pub method: ServerAuthSessionMethod,
    pub scopes: Vec<AuthEnvironmentScope>,
    pub proof_key_thumbprint: Option<String>,
    pub runtime_mode_ceiling: Option<RuntimeMode>,
    pub peer_link: bool,
    pub expires_at: DateTime<Utc>,
}

impl AuthenticatedSession {
    pub fn has_scope(&self, scope: AuthEnvironmentScope) -> bool {
        self.scopes.contains(&scope)
    }
}

#[derive(Clone, Debug)]
pub struct IssuedBrowserSession {
    pub session_id: String,
    pub token: String,
    pub scopes: Vec<AuthEnvironmentScope>,
    pub method: ServerAuthSessionMethod,
    pub expires_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedPairingCredential {
    pub id: String,
    pub credential: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub expires_at: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct IssuedAccessToken {
    pub access_token: String,
    pub issued_token_type: String,
    pub token_type: String,
    pub expires_in: i64,
    pub scope: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedWebSocketTicket {
    pub ticket: String,
    pub expires_at: String,
}

#[derive(Clone, Debug)]
pub struct RequestAuthContext<'a> {
    pub method: &'a str,
    pub url: &'a str,
    pub authorization: Option<&'a str>,
    pub dpop_header: Option<&'a str>,
    pub cookie_header: Option<&'a str>,
    pub origin: Option<&'a str>,
    pub sec_fetch_site: Option<&'a str>,
    pub host: Option<&'a str>,
    pub x_forwarded_host: Option<&'a str>,
}

#[derive(Debug, Error)]
pub enum AuthError {
    #[error("missing credential")]
    MissingCredential,
    #[error("invalid credential: {diagnostic}")]
    InvalidCredential {
        diagnostic: String,
        dpop_failure_reason: Option<DpopFailureReason>,
    },
    #[error("invalid request: {reason}")]
    InvalidRequest { reason: &'static str },
    #[error("insufficient scope")]
    InsufficientScope {
        required_scope: AuthEnvironmentScope,
        required_permission: AuthEnvironmentScope,
    },
    #[error("forbidden operation: {reason}")]
    OperationForbidden { reason: &'static str },
    #[error("internal auth error: {0}")]
    Internal(String),
}

impl From<StorageError> for AuthError {
    fn from(value: StorageError) -> Self {
        Self::Internal(value.to_string())
    }
}

impl From<rusqlite::Error> for AuthError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Internal(value.to_string())
    }
}

impl From<SecretStoreError> for AuthError {
    fn from(value: SecretStoreError) -> Self {
        Self::Internal(value.to_string())
    }
}

#[derive(Clone, Debug)]
pub struct AuthServiceConfig {
    pub mode: ServerMode,
    pub host: Option<String>,
    pub port: u16,
    pub state_dir: PathBuf,
    pub environment_id: String,
    pub development: bool,
    pub extra_trusted_origins: Vec<String>,
}

/// Primary authentication & session service for `canicode-server` (P4A).
pub struct AuthService {
    storage: Storage,
    secrets: Arc<ServerSecretStore>,
    signer: PayloadSigner,
    mcp_oauth: Arc<McpOAuthStore>,
    descriptor: ServerAuthDescriptor,
    cookie_name: String,
    legacy_cookie_name: Option<String>,
    trusted_origins: HashSet<String>,
    revocation_lock: AsyncMutex<()>,
    other_session_revocations: AtomicU64,
    session_revoked: tokio::sync::watch::Sender<()>,
}

impl AuthService {
    pub fn new(
        storage: Storage,
        secrets: Arc<ServerSecretStore>,
        config: AuthServiceConfig,
    ) -> Result<Self, AuthError> {
        let signing_key = secrets.get_or_create_random(SERVER_SIGNING_SECRET_NAME, 32)?;
        let signer = PayloadSigner::from_secret(signing_key.to_vec());

        let mcp_key = secrets.get_or_create_random(MCP_OAUTH_SIGNING_SECRET_NAME, 32)?;
        let mcp_oauth = Arc::new(McpOAuthStore::new(PayloadSigner::from_secret(
            mcp_key.to_vec(),
        )));

        let policy = resolve_server_auth_policy(config.mode, config.host.as_deref());
        let bootstrap_methods = match (config.mode, policy) {
            (ServerMode::Desktop, ServerAuthPolicy::DesktopManagedLocal) => {
                vec![ServerAuthBootstrapMethod::DesktopBootstrap]
            }
            (ServerMode::Desktop, ServerAuthPolicy::RemoteReachable) => vec![
                ServerAuthBootstrapMethod::DesktopBootstrap,
                ServerAuthBootstrapMethod::OneTimeToken,
            ],
            _ => vec![ServerAuthBootstrapMethod::OneTimeToken],
        };

        let state_dir_str = config.state_dir.to_string_lossy();
        let cookie_name = resolve_session_cookie_name(
            config.mode,
            config.port,
            config.host.as_deref(),
            &state_dir_str,
            &config.environment_id,
            config.development,
        );
        let legacy_cookie_name = resolve_legacy_session_cookie_name(
            config.mode,
            config.host.as_deref(),
            config.development,
        );

        let descriptor = ServerAuthDescriptor {
            policy,
            bootstrap_methods,
            session_methods: vec![
                ServerAuthSessionMethod::BrowserSessionCookie,
                ServerAuthSessionMethod::BearerAccessToken,
                ServerAuthSessionMethod::DpopAccessToken,
            ],
            session_cookie_name: TrimmedNonEmptyString::new(cookie_name.clone())
                .expect("cookie name is non-empty"),
            server_update_scope: Some(ServerUpdateScopeLiteral::EnvironmentMaintain),
        };

        let mut trusted_origins: HashSet<String> = DESKTOP_RENDERER_ORIGINS
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        trusted_origins.extend(config.extra_trusted_origins);

        Ok(Self {
            storage,
            secrets,
            signer,
            mcp_oauth,
            descriptor,
            cookie_name,
            legacy_cookie_name,
            trusted_origins,
            revocation_lock: AsyncMutex::new(()),
            other_session_revocations: AtomicU64::new(0),
            session_revoked: tokio::sync::watch::Sender::new(()),
        })
    }

    pub fn descriptor(&self) -> &ServerAuthDescriptor {
        &self.descriptor
    }

    pub fn cookie_name(&self) -> &str {
        &self.cookie_name
    }

    pub fn legacy_cookie_name(&self) -> Option<&str> {
        self.legacy_cookie_name.as_deref()
    }

    pub fn secrets(&self) -> &Arc<ServerSecretStore> {
        &self.secrets
    }

    pub fn mcp_oauth(&self) -> &Arc<McpOAuthStore> {
        &self.mcp_oauth
    }

    pub fn other_session_revocation_count(&self) -> u64 {
        self.other_session_revocations.load(Ordering::Acquire)
    }

    /// Generates a 12-character pairing credential using the unambiguous pairing alphabet.
    pub fn generate_pairing_code() -> String {
        let mut raw = [0u8; PAIRING_CODE_LENGTH];
        rand::rngs::OsRng.fill_bytes(&mut raw);
        let mut out = String::with_capacity(PAIRING_CODE_LENGTH);
        for b in raw {
            let ch = PAIRING_CODE_ALPHABET[(b as usize) % PAIRING_CODE_ALPHABET.len()] as char;
            out.push(ch);
        }
        out
    }

    /// Issues the startup administrative bootstrap pairing credential (`administrative-bootstrap`).
    pub async fn issue_startup_pairing_credential(&self) -> Result<IssuedPairingCredential, AuthError> {
        self.issue_pairing_credential(
            ADMINISTRATIVE_CLIENT_SCOPES.to_vec(),
            INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT.to_string(),
            None,
            None,
            Duration::seconds(DEFAULT_ONE_TIME_TOKEN_TTL_SECS),
        )
        .await
    }

    /// Issues a one-time pairing credential persisted to `auth_pairing_links`.
    pub async fn issue_pairing_credential(
        &self,
        scopes: Vec<AuthEnvironmentScope>,
        subject: String,
        label: Option<String>,
        proof_key_thumbprint: Option<String>,
        ttl: Duration,
    ) -> Result<IssuedPairingCredential, AuthError> {
        if scopes.is_empty() {
            return Err(AuthError::InvalidRequest {
                reason: "invalid_scope",
            });
        }
        let id = Uuid::new_v4().to_string();
        let credential = Self::generate_pairing_code();
        let now = Utc::now();
        let expires_at = now + ttl;
        let created_iso = fmt_iso(now);
        let expires_iso = fmt_iso(expires_at);
        let scopes_json =
            serde_json::to_string(&scopes).map_err(|e| AuthError::Internal(e.to_string()))?;

        let id_c = id.clone();
        let cred_c = credential.clone();
        let label_c = label.clone();
        let expires_iso_c = expires_iso.clone();

        self.storage
            .write_tx(move |tx| {
                tx.execute(
                    "INSERT INTO auth_pairing_links (
                        id, credential, method, scopes, subject, label,
                        created_at, expires_at, proof_key_thumbprint
                    ) VALUES (?1, ?2, 'one-time-token', ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        id_c,
                        cred_c,
                        scopes_json,
                        subject,
                        label_c,
                        created_iso,
                        expires_iso_c,
                        proof_key_thumbprint,
                    ],
                )?;
                Ok::<_, AuthError>(())
            })
            .await?;

        Ok(IssuedPairingCredential {
            id,
            credential,
            label,
            expires_at: expires_iso,
        })
    }

    /// Atomically consumes a one-time pairing credential, enforcing expiry, single-use,
    /// optional proof-key binding, and requested scope intersection.
    async fn consume_pairing_credential(
        &self,
        credential: &str,
        proof_key_thumbprint: Option<&str>,
        requested_scopes: Option<&[AuthEnvironmentScope]>,
    ) -> Result<ConsumedPairingGrant, AuthError> {
        let credential = credential.trim().to_string();
        if credential.is_empty() {
            return Err(AuthError::InvalidCredential {
                diagnostic: "Empty bootstrap credential.".to_string(),
                dpop_failure_reason: None,
            });
        }
        let now = Utc::now();
        let now_iso = fmt_iso(now);
        let jkt_owned = proof_key_thumbprint.map(ToOwned::to_owned);
        let requested_owned = requested_scopes.map(|s| s.to_vec());

        self.storage
            .write_tx(move |tx| {
                struct PairingLinkRow {
                    id: String,
                    method: String,
                    scopes_json: String,
                    subject: String,
                    label: Option<String>,
                    bound_jkt: Option<String>,
                    expires_at_str: String,
                    consumed_at: Option<String>,
                    revoked_at: Option<String>,
                }
                let row = tx
                    .query_row(
                        "SELECT id, method, scopes, subject, label, proof_key_thumbprint,
                                expires_at, consumed_at, revoked_at
                         FROM auth_pairing_links
                         WHERE credential = ?1",
                        params![credential],
                        |r| {
                            Ok(PairingLinkRow {
                                id: r.get(0)?,
                                method: r.get(1)?,
                                scopes_json: r.get(2)?,
                                subject: r.get(3)?,
                                label: r.get(4)?,
                                bound_jkt: r.get(5)?,
                                expires_at_str: r.get(6)?,
                                consumed_at: r.get(7)?,
                                revoked_at: r.get(8)?,
                            })
                        },
                    )
                    .optional()?;

                let Some(PairingLinkRow {
                    id,
                    method,
                    scopes_json,
                    subject,
                    label,
                    bound_jkt,
                    expires_at_str,
                    consumed_at,
                    revoked_at,
                }) = row
                else {
                    return Err(AuthError::InvalidCredential {
                        diagnostic: "Unknown bootstrap credential.".to_string(),
                        dpop_failure_reason: None,
                    });
                };

                if consumed_at.is_some() || revoked_at.is_some() {
                    return Err(AuthError::InvalidCredential {
                        diagnostic: "Bootstrap credential is no longer available.".to_string(),
                        dpop_failure_reason: None,
                    });
                }

                let expires_at = parse_iso(&expires_at_str).ok_or_else(|| {
                    AuthError::Internal("corrupt pairing link expires_at".to_string())
                })?;
                if expires_at <= now {
                    return Err(AuthError::InvalidCredential {
                        diagnostic: "Bootstrap credential expired.".to_string(),
                        dpop_failure_reason: None,
                    });
                }

                if let Some(ref expected_jkt) = bound_jkt
                    && jkt_owned.as_deref() != Some(expected_jkt.as_str())
                {
                    return Err(AuthError::InvalidCredential {
                        diagnostic: "Bootstrap credential proof key mismatch.".to_string(),
                        dpop_failure_reason: Some(DpopFailureReason::KeyMismatch),
                    });
                }

                let grant_scopes: Vec<AuthEnvironmentScope> = serde_json::from_str(&scopes_json)
                    .map_err(|e| AuthError::Internal(format!("corrupt scopes JSON: {e}")))?;

                if let Some(ref req) = requested_owned
                    && !req.iter().any(|s| grant_scopes.contains(s))
                {
                    return Err(AuthError::InvalidRequest {
                        reason: "scope_not_granted",
                    });
                }

                let updated = tx.execute(
                    "UPDATE auth_pairing_links
                     SET consumed_at = ?1
                     WHERE id = ?2 AND consumed_at IS NULL AND revoked_at IS NULL",
                    params![now_iso, id],
                )?;
                if updated != 1 {
                    return Err(AuthError::InvalidCredential {
                        diagnostic: "Bootstrap credential already consumed.".to_string(),
                        dpop_failure_reason: None,
                    });
                }

                Ok(ConsumedPairingGrant {
                    method,
                    scopes: grant_scopes,
                    subject,
                    label,
                })
            })
            .await
    }

    /// Exchanges a one-time pairing credential for a signed browser cookie session (`POST /api/auth/browser-session`).
    pub async fn create_browser_session(
        &self,
        credential: &str,
        client: ClientPresentation,
        previous_cookie_token: Option<&str>,
    ) -> Result<IssuedBrowserSession, AuthError> {
        let rev_start = self.other_session_revocations.load(Ordering::Acquire);
        let replace_session_id = match previous_cookie_token {
            Some(tok) => match self.verify_session_token(tok).await {
                Ok(prev) if prev.method == ServerAuthSessionMethod::BrowserSessionCookie => {
                    Some(prev.session_id)
                }
                _ => None,
            },
            None => None,
        };

        let grant = self
            .consume_pairing_credential(credential, None, None)
            .await?;

        let _lock = self.revocation_lock.lock().await;
        if self.other_session_revocations.load(Ordering::Acquire) != rev_start {
            return Err(AuthError::InvalidCredential {
                diagnostic: "All other sessions were revoked before this one was issued."
                    .to_string(),
                dpop_failure_reason: None,
            });
        }

        let mut merged_client = client;
        if grant.label.is_some() {
            merged_client.label = grant.label;
        }

        self.issue_session_inner(IssueSessionSpec {
            subject: grant.subject,
            scopes: grant.scopes,
            method: ServerAuthSessionMethod::BrowserSessionCookie,
            client: merged_client,
            token_ttl: Duration::days(DEFAULT_SESSION_TTL_DAYS),
            session_ttl: Duration::days(DEFAULT_SESSION_TTL_DAYS),
            proof_key_thumbprint: None,
            runtime_mode_ceiling: None,
            peer_link: false,
            renewable: false,
            replace_session_id,
        })
        .await
    }

    /// Exchanges a bootstrap credential for a Bearer or DPoP access token (`POST /oauth/token`).
    pub async fn exchange_bootstrap_for_access_token(
        &self,
        credential: &str,
        requested_scopes: Option<Vec<AuthEnvironmentScope>>,
        client: ClientPresentation,
        proof_key_thumbprint: Option<String>,
    ) -> Result<IssuedAccessToken, AuthError> {
        let rev_start = self.other_session_revocations.load(Ordering::Acquire);
        let grant = self
            .consume_pairing_credential(
                credential,
                proof_key_thumbprint.as_deref(),
                requested_scopes.as_deref(),
            )
            .await?;

        let granted_scopes: Vec<AuthEnvironmentScope> = match requested_scopes {
            None => grant.scopes,
            Some(req) => req
                .into_iter()
                .filter(|s| grant.scopes.contains(s))
                .collect(),
        };
        if granted_scopes.is_empty() {
            return Err(AuthError::InvalidRequest {
                reason: "scope_not_granted",
            });
        }

        let renewable = proof_key_thumbprint.is_some()
            && grant.method == "one-time-token"
            && grant.subject == PAIRING_LINK_SUBJECT;

        let (method, token_ttl, session_ttl) = if proof_key_thumbprint.is_some() {
            (
                ServerAuthSessionMethod::DpopAccessToken,
                Duration::seconds(RENEWABLE_ACCESS_TOKEN_TTL_SECS),
                if renewable {
                    Duration::days(RENEWABLE_SESSION_WINDOW_DAYS)
                } else {
                    Duration::seconds(RENEWABLE_ACCESS_TOKEN_TTL_SECS)
                },
            )
        } else {
            (
                ServerAuthSessionMethod::BearerAccessToken,
                Duration::days(DEFAULT_SESSION_TTL_DAYS),
                Duration::days(DEFAULT_SESSION_TTL_DAYS),
            )
        };

        let _lock = self.revocation_lock.lock().await;
        if proof_key_thumbprint.is_none()
            && self.other_session_revocations.load(Ordering::Acquire) != rev_start
        {
            return Err(AuthError::InvalidCredential {
                diagnostic: "All other sessions were revoked before this one was issued."
                    .to_string(),
                dpop_failure_reason: None,
            });
        }

        let mut merged_client = client;
        if grant.label.is_some() {
            merged_client.label = grant.label;
        }

        let issued = self
            .issue_session_inner(IssueSessionSpec {
                subject: grant.subject,
                scopes: granted_scopes,
                method,
                client: merged_client,
                token_ttl,
                session_ttl,
                proof_key_thumbprint: proof_key_thumbprint.clone(),
                runtime_mode_ceiling: None,
                peer_link: false,
                renewable,
                replace_session_id: None,
            })
            .await?;

        let now = Utc::now();
        let expires_in = ((issued.expires_at - now).num_milliseconds() / 1000).max(0);
        Ok(IssuedAccessToken {
            access_token: issued.token,
            issued_token_type: AUTH_ACCESS_TOKEN_TYPE.to_string(),
            token_type: if proof_key_thumbprint.is_some() {
                "DPoP".to_string()
            } else {
                "Bearer".to_string()
            },
            expires_in,
            scope: encode_oauth_scopes(&issued.scopes),
        })
    }

    /// Renews a renewable DPoP access token (even if the short token `exp` already elapsed,
    /// provided the backing `auth_sessions` row is still live and unrevoked).
    pub async fn renew_dpop_access_token(
        &self,
        access_token: &str,
        dpop_proof_header: &str,
        method: &str,
        request_url: &str,
    ) -> Result<IssuedAccessToken, AuthError> {
        let now = Utc::now();
        let proof = verify_dpop_proof(
            Some(dpop_proof_header),
            method,
            request_url,
            now.timestamp(),
            None,
            None,
        )
        .map_err(|e| AuthError::InvalidCredential {
            diagnostic: e.diagnostic,
            dpop_failure_reason: Some(e.failure_reason),
        })?;

        let claims: SessionClaims =
            self.signer
                .verify_and_decode_json(access_token)
                .map_err(|_| AuthError::InvalidCredential {
                    diagnostic: "Invalid session token.".to_string(),
                    dpop_failure_reason: None,
                })?;

        if claims.kind != "session"
            || claims.rnw != Some(1)
            || claims.jkt.as_deref() != Some(proof.thumbprint.as_str())
        {
            return Err(AuthError::InvalidCredential {
                diagnostic: "Session token cannot be renewed with this key.".to_string(),
                dpop_failure_reason: Some(DpopFailureReason::KeyMismatch),
            });
        }

        let sid = claims.sid.clone();
        let row = self.load_session_row(&sid).await?.ok_or_else(|| {
            AuthError::InvalidCredential {
                diagnostic: "Unknown session token.".to_string(),
                dpop_failure_reason: None,
            }
        })?;
        if row.revoked_at.is_some() {
            return Err(AuthError::InvalidCredential {
                diagnostic: "Session token revoked.".to_string(),
                dpop_failure_reason: None,
            });
        }
        if row.expires_at <= now {
            return Err(AuthError::InvalidCredential {
                diagnostic: "Session renewal window expired.".to_string(),
                dpop_failure_reason: None,
            });
        }

        consume_dpop_replay_marker(&self.secrets, &proof, now).map_err(|e| match e {
            Ok(dpop_err) => AuthError::InvalidCredential {
                diagnostic: dpop_err.diagnostic,
                dpop_failure_reason: Some(dpop_err.failure_reason),
            },
            Err(store_err) => AuthError::from(store_err),
        })?;

        let new_token_exp = now + Duration::seconds(RENEWABLE_ACCESS_TOKEN_TTL_SECS);
        let new_session_exp = now + Duration::days(RENEWABLE_SESSION_WINDOW_DAYS);
        let new_session_exp_iso = fmt_iso(new_session_exp);
        let now_iso = fmt_iso(now);
        let sid_c = sid.clone();

        let extended: usize = self
            .storage
            .write_tx(move |tx| {
                let n = tx.execute(
                    "UPDATE auth_sessions
                     SET expires_at = ?1
                     WHERE session_id = ?2 AND revoked_at IS NULL AND expires_at > ?3",
                    params![new_session_exp_iso, sid_c, now_iso],
                )?;
                Ok::<_, AuthError>(n)
            })
            .await?;

        if extended == 0 {
            return Err(AuthError::InvalidCredential {
                diagnostic: "Session was revoked during renewal.".to_string(),
                dpop_failure_reason: None,
            });
        }

        let new_claims = SessionClaims {
            iat: now.timestamp_millis(),
            exp: new_token_exp.timestamp_millis(),
            ..claims
        };
        let renewed_token = self
            .signer
            .sign_json(&new_claims)
            .map_err(|e| AuthError::Internal(e.to_string()))?;

        let expires_in = ((new_token_exp - Utc::now()).num_milliseconds() / 1000).max(0);
        Ok(IssuedAccessToken {
            access_token: renewed_token,
            issued_token_type: AUTH_ACCESS_TOKEN_TYPE.to_string(),
            token_type: "DPoP".to_string(),
            expires_in,
            scope: encode_oauth_scopes(&row.scopes),
        })
    }

    /// Issues an MCP client bearer session after OAuth authorization code exchange.
    pub async fn issue_mcp_client_session(
        &self,
        label: String,
        access: AuthMcpClientAccess,
        peer_link: bool,
        approved_at_revocation_count: Option<u64>,
    ) -> Result<IssuedBrowserSession, AuthError> {
        let _lock = self.revocation_lock.lock().await;
        if let Some(since) = approved_at_revocation_count
            && self.other_session_revocations.load(Ordering::Acquire) != since
        {
            return Err(AuthError::InvalidCredential {
                diagnostic: "All other sessions were revoked after approval.".to_string(),
                dpop_failure_reason: None,
            });
        }
        let ttl = Duration::days(MCP_CLIENT_SESSION_TTL_DAYS);
        self.issue_session_inner(IssueSessionSpec {
            subject: MCP_CLIENT_SUBJECT.to_string(),
            scopes: mcp_client_scopes(access),
            method: ServerAuthSessionMethod::BearerAccessToken,
            client: ClientPresentation {
                label: Some(label),
                device_type: Some(AuthClientMetadataDeviceType::Bot),
                ..ClientPresentation::default()
            },
            token_ttl: ttl,
            session_ttl: ttl,
            proof_key_thumbprint: None,
            runtime_mode_ceiling: mcp_access_runtime_ceiling(access),
            peer_link,
            renewable: false,
            replace_session_id: None,
        })
        .await
    }

    /// Revokes an MCP client bearer token (`POST /oauth/mcp/revoke`).
    pub async fn revoke_mcp_client_token(&self, token: &str) -> Result<bool, AuthError> {
        let Ok(session) = self.verify_session_token(token).await else {
            return Ok(false);
        };
        if !is_mcp_client_subject(&session.subject)
            || session.method != ServerAuthSessionMethod::BearerAccessToken
        {
            return Ok(false);
        }
        self.revoke_session_unchecked(&session.session_id).await
    }

    /// Issues a short-lived (5 minute) signed WebSocket ticket.
    /// - `ticket_use = None`: legacy bare `/api/auth/websocket-ticket` route (no `aud`, no `jkt`)
    /// - `ticket_use = Some(Rpc)`: bound to `aud: "rpc"`, plus `jkt` if the session is DPoP-bound
    /// - `ticket_use = Some(Media)`: bound to `aud: "media"` (no `jkt`, reusable across media loads)
    pub fn issue_websocket_ticket(
        &self,
        session: &AuthenticatedSession,
        ticket_use: Option<AuthWebSocketTicketUse>,
    ) -> Result<IssuedWebSocketTicket, AuthError> {
        let now = Utc::now();
        let expires_at = now + Duration::seconds(DEFAULT_WEBSOCKET_TICKET_TTL_SECS);
        let jkt = if ticket_use == Some(AuthWebSocketTicketUse::Rpc) {
            session.proof_key_thumbprint.clone()
        } else {
            None
        };
        let claims = WebSocketTicketClaims {
            v: 1,
            kind: "websocket".to_string(),
            sid: session.session_id.clone(),
            aud: ticket_use,
            jkt,
            iat: now.timestamp_millis(),
            exp: expires_at.timestamp_millis(),
        };
        let token = self
            .signer
            .sign_json(&claims)
            .map_err(|e| AuthError::Internal(e.to_string()))?;
        Ok(IssuedWebSocketTicket {
            ticket: token,
            expires_at: fmt_iso(expires_at),
        })
    }

    /// Authenticates an HTTP request using `Authorization` (Bearer / DPoP) or session cookie.
    /// Rejects browser-cookie requests from unauthorized origins and rejects MCP client tokens.
    pub async fn authenticate_http_request(
        &self,
        ctx: &RequestAuthContext<'_>,
    ) -> Result<AuthenticatedSession, AuthError> {
        let selected = self.select_request_credential(ctx.authorization, ctx.cookie_header);
        let Some(cred) = selected else {
            return Err(AuthError::MissingCredential);
        };

        if cred.is_cookie()
            && !is_browser_origin_allowed(
                ctx.origin,
                ctx.sec_fetch_site,
                ctx.host,
                ctx.x_forwarded_host,
                &self.trusted_origins,
            )
        {
            return Err(AuthError::InvalidCredential {
                diagnostic: "Browser sessions are only accepted from the app's own origin."
                    .to_string(),
                dpop_failure_reason: None,
            });
        }

        let session = self.verify_session_token(&cred.token).await?;
        if is_mcp_client_subject(&session.subject) {
            return Err(AuthError::InvalidCredential {
                diagnostic: "MCP client tokens are restricted to /mcp.".to_string(),
                dpop_failure_reason: None,
            });
        }

        let dpop_auth_token = parse_dpop_auth_header(ctx.authorization);
        if let Some(ref expected_jkt) = session.proof_key_thumbprint {
            if dpop_auth_token != Some(cred.token.as_str()) {
                return Err(AuthError::InvalidCredential {
                    diagnostic: "DPoP-bound access token requires DPoP authorization.".to_string(),
                    dpop_failure_reason: Some(DpopFailureReason::InvalidProof),
                });
            }
            let now = Utc::now();
            let verified = verify_dpop_proof(
                ctx.dpop_header,
                ctx.method,
                ctx.url,
                now.timestamp(),
                Some(expected_jkt),
                Some(&cred.token),
            )
            .map_err(|e| AuthError::InvalidCredential {
                diagnostic: e.diagnostic,
                dpop_failure_reason: Some(e.failure_reason),
            })?;
            consume_dpop_replay_marker(&self.secrets, &verified, now).map_err(|e| match e {
                Ok(dpop_err) => AuthError::InvalidCredential {
                    diagnostic: dpop_err.diagnostic,
                    dpop_failure_reason: Some(dpop_err.failure_reason),
                },
                Err(store_err) => AuthError::from(store_err),
            })?;
        } else if dpop_auth_token.is_some() {
            return Err(AuthError::InvalidCredential {
                diagnostic: "DPoP authorization requires a proof-bound access token.".to_string(),
                dpop_failure_reason: Some(DpopFailureReason::InvalidProof),
            });
        }

        Ok(session)
    }

    /// Authenticates a WebSocket upgrade or media request using `wsTicket` (+ optional `dpop`
    /// proof from header or query) or falling back to standard HTTP credentials.
    pub async fn authenticate_websocket_upgrade(
        &self,
        ctx: &RequestAuthContext<'_>,
        expected_use: AuthWebSocketTicketUse,
        ws_ticket: Option<&str>,
        query_dpop: Option<&str>,
    ) -> Result<AuthenticatedSession, AuthError> {
        if let Some(ticket) = ws_ticket.map(str::trim).filter(|s| !s.is_empty()) {
            let claims: WebSocketTicketClaims =
                self.signer
                    .verify_and_decode_json(ticket)
                    .map_err(|_| AuthError::InvalidCredential {
                        diagnostic: "Invalid WebSocket ticket.".to_string(),
                        dpop_failure_reason: None,
                    })?;

            if claims.v != 1 || claims.kind != "websocket" {
                return Err(AuthError::InvalidCredential {
                    diagnostic: "Invalid WebSocket ticket claims.".to_string(),
                    dpop_failure_reason: None,
                });
            }

            let now = Utc::now();
            if claims.exp <= now.timestamp_millis() {
                return Err(AuthError::InvalidCredential {
                    diagnostic: "WebSocket ticket expired.".to_string(),
                    dpop_failure_reason: None,
                });
            }

            if let Some(aud) = claims.aud
                && aud != expected_use
            {
                return Err(AuthError::InvalidCredential {
                    diagnostic: format!("WebSocket ticket was issued for {aud:?}, not {expected_use:?}."),
                    dpop_failure_reason: None,
                });
            }

            let row = self.load_session_row(&claims.sid).await?.ok_or_else(|| {
                AuthError::InvalidCredential {
                    diagnostic: "Unknown WebSocket session.".to_string(),
                    dpop_failure_reason: None,
                }
            })?;
            if row.revoked_at.is_some() {
                return Err(AuthError::InvalidCredential {
                    diagnostic: "WebSocket session revoked.".to_string(),
                    dpop_failure_reason: None,
                });
            }
            if row.expires_at <= now {
                return Err(AuthError::InvalidCredential {
                    diagnostic: "WebSocket session expired.".to_string(),
                    dpop_failure_reason: None,
                });
            }
            if is_mcp_client_subject(&row.subject) {
                return Err(AuthError::InvalidCredential {
                    diagnostic: "MCP client tokens are restricted to /mcp.".to_string(),
                    dpop_failure_reason: None,
                });
            }

            if let Some(ref expected_jkt) = claims.jkt {
                let proof = ctx.dpop_header.or(query_dpop);
                let verified = verify_dpop_proof(
                    proof,
                    ctx.method,
                    ctx.url,
                    now.timestamp(),
                    Some(expected_jkt),
                    Some(ticket),
                )
                .map_err(|e| AuthError::InvalidCredential {
                    diagnostic: e.diagnostic,
                    dpop_failure_reason: Some(e.failure_reason),
                })?;
                consume_dpop_replay_marker(&self.secrets, &verified, now).map_err(|e| match e {
                    Ok(dpop_err) => AuthError::InvalidCredential {
                        diagnostic: dpop_err.diagnostic,
                        dpop_failure_reason: Some(dpop_err.failure_reason),
                    },
                    Err(store_err) => AuthError::from(store_err),
                })?;
            }

            return Ok(AuthenticatedSession {
                session_id: row.session_id,
                subject: row.subject,
                method: row.method,
                scopes: row.scopes,
                proof_key_thumbprint: claims.jkt.or(row.proof_key_thumbprint),
                runtime_mode_ceiling: None,
                peer_link: false,
                expires_at: row.expires_at,
            });
        }

        self.authenticate_http_request(ctx).await
    }

    // The CLI can revoke a session outside this process. Check the row before
    // dispatch even when no in-process revocation notification has arrived.
    pub(crate) async fn websocket_session_active(&self, session: &AuthenticatedSession) -> bool {
        let Ok(Some(row)) = self.load_session_row(&session.session_id).await else {
            return false;
        };
        let now = Utc::now();
        row.revoked_at.is_none()
            && row.expires_at > now
            && session.expires_at > now
            && row.scopes == session.scopes
    }

    pub(crate) async fn websocket_session_ended(&self, session: &AuthenticatedSession) {
        let mut revocations = self.session_revoked.subscribe();
        let remaining = (session.expires_at - Utc::now())
            .to_std()
            .unwrap_or_default();
        let _ = tokio::time::timeout(remaining, async {
            while self.websocket_session_active(session).await {
                if revocations.changed().await.is_err() {
                    break;
                }
            }
        })
        .await;
    }

    /// Revokes a client session (refusing to revoke `current_session_id`).
    pub async fn revoke_client_session(
        &self,
        current_session_id: &str,
        target_session_id: &str,
    ) -> Result<bool, AuthError> {
        if current_session_id == target_session_id {
            return Err(AuthError::OperationForbidden {
                reason: "current_session_revoke_not_allowed",
            });
        }
        self.revoke_session_unchecked(target_session_id).await
    }

    /// Revokes a session by ID regardless of caller.
    pub async fn revoke_session_unchecked(&self, session_id: &str) -> Result<bool, AuthError> {
        let now_iso = fmt_iso(Utc::now());
        let sid = session_id.to_string();
        let updated: usize = self
            .storage
            .write_tx(move |tx| {
                let n = tx.execute(
                    "UPDATE auth_sessions SET revoked_at = ?1 WHERE session_id = ?2 AND revoked_at IS NULL",
                    params![now_iso, sid],
                )?;
                Ok::<_, AuthError>(n)
            })
            .await?;
        if updated > 0 {
            self.session_revoked.send_replace(());
        }
        Ok(updated > 0)
    }

    /// Revokes every active session except `current_session_id`, bumping the revocation epoch.
    pub async fn revoke_other_sessions(&self, current_session_id: &str) -> Result<u64, AuthError> {
        let _lock = self.revocation_lock.lock().await;
        let now_iso = fmt_iso(Utc::now());
        let current = current_session_id.to_string();
        let revoked: usize = self
            .storage
            .write_tx(move |tx| {
                let n = tx.execute(
                    "UPDATE auth_sessions SET revoked_at = ?1 WHERE session_id <> ?2 AND revoked_at IS NULL",
                    params![now_iso, current],
                )?;
                Ok::<_, AuthError>(n)
            })
            .await?;
        self.other_session_revocations
            .fetch_add(1, Ordering::Release);
        if revoked > 0 {
            self.session_revoked.send_replace(());
        }
        Ok(revoked as u64)
    }

    /// Revokes a pairing link by ID.
    pub async fn revoke_pairing_link(&self, id: &str) -> Result<bool, AuthError> {
        let now_iso = fmt_iso(Utc::now());
        let id = id.to_string();
        let updated: usize = self
            .storage
            .write_tx(move |tx| {
                let n = tx.execute(
                    "UPDATE auth_pairing_links SET revoked_at = ?1 WHERE id = ?2 AND revoked_at IS NULL AND consumed_at IS NULL",
                    params![now_iso, id],
                )?;
                Ok::<_, AuthError>(n)
            })
            .await?;
        Ok(updated > 0)
    }

    /// Marks `last_connected_at` on `auth_sessions` when a client opens a WebSocket.
    pub async fn mark_session_connected(&self, session_id: &str) -> Result<(), AuthError> {
        let now_iso = fmt_iso(Utc::now());
        let sid = session_id.to_string();
        self.storage
            .write_tx(move |tx| {
                tx.execute(
                    "UPDATE auth_sessions SET last_connected_at = ?1 WHERE session_id = ?2",
                    params![now_iso, sid],
                )?;
                Ok::<_, AuthError>(())
            })
            .await
    }

    /// Verifies a signed session token against signature, expiry, and `auth_sessions` row state.
    pub async fn verify_session_token(&self, token: &str) -> Result<AuthenticatedSession, AuthError> {
        let claims: SessionClaims =
            self.signer
                .verify_and_decode_json(token)
                .map_err(|_| AuthError::InvalidCredential {
                    diagnostic: "Invalid session token.".to_string(),
                    dpop_failure_reason: None,
                })?;

        if (claims.v != 1 && claims.v != 2) || claims.kind != "session" {
            return Err(AuthError::InvalidCredential {
                diagnostic: "Invalid session token claims.".to_string(),
                dpop_failure_reason: None,
            });
        }

        let now = Utc::now();
        let token_exp = DateTime::from_timestamp_millis(claims.exp).ok_or_else(|| {
            AuthError::InvalidCredential {
                diagnostic: "Invalid exp claim.".to_string(),
                dpop_failure_reason: None,
            }
        })?;
        let row_holds_deadline = claims.plk == Some(1);
        if !row_holds_deadline && claims.exp <= now.timestamp_millis() {
            return Err(AuthError::InvalidCredential {
                diagnostic: "Session token expired.".to_string(),
                dpop_failure_reason: None,
            });
        }

        let row = self
            .load_session_row(&claims.sid)
            .await?
            .ok_or_else(|| AuthError::InvalidCredential {
                diagnostic: "Unknown session token.".to_string(),
                dpop_failure_reason: None,
            })?;
        if row.revoked_at.is_some() {
            return Err(AuthError::InvalidCredential {
                diagnostic: "Session token revoked.".to_string(),
                dpop_failure_reason: None,
            });
        }
        if row.expires_at <= now {
            return Err(AuthError::InvalidCredential {
                diagnostic: "Session expired.".to_string(),
                dpop_failure_reason: None,
            });
        }
        Ok(AuthenticatedSession {
            session_id: claims.sid,
            subject: claims.sub,
            method: claims.method,
            scopes: row.scopes,
            proof_key_thumbprint: claims.jkt,
            runtime_mode_ceiling: claims.rtc,
            peer_link: row_holds_deadline,
            expires_at: if row_holds_deadline {
                row.expires_at
            } else {
                token_exp
            },
        })
    }

    async fn load_session_row(&self, session_id: &str) -> Result<Option<SessionDbRow>, AuthError> {
        let sid = session_id.to_string();
        self.storage
            .read(move |conn| {
                let row = conn
                    .query_row(
                        "SELECT session_id, subject, scopes, method, expires_at, revoked_at, proof_key_thumbprint
                         FROM auth_sessions WHERE session_id = ?1",
                        params![sid],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, String>(3)?,
                                r.get::<_, String>(4)?,
                                r.get::<_, Option<String>>(5)?,
                                r.get::<_, Option<String>>(6)?,
                            ))
                        },
                    )
                    .optional()?;
                let Some((
                    session_id,
                    subject,
                    scopes_json,
                    method_str,
                    expires_at_str,
                    revoked_at_str,
                    proof_key_thumbprint,
                )) = row
                else {
                    return Ok(None);
                };
                let scopes: Vec<AuthEnvironmentScope> = serde_json::from_str(&scopes_json)
                    .map_err(|e| AuthError::Internal(format!("corrupt session scopes: {e}")))?;
                let method: ServerAuthSessionMethod =
                    serde_json::from_value(serde_json::Value::String(method_str))
                        .map_err(|e| AuthError::Internal(format!("corrupt session method: {e}")))?;
                let expires_at = parse_iso(&expires_at_str)
                    .ok_or_else(|| AuthError::Internal("corrupt session expires_at".to_string()))?;
                let revoked_at = revoked_at_str
                    .as_deref()
                    .map(|s| {
                        parse_iso(s).ok_or_else(|| {
                            AuthError::Internal("corrupt session revoked_at".to_string())
                        })
                    })
                    .transpose()?;
                Ok(Some(SessionDbRow {
                    session_id,
                    subject,
                    scopes,
                    method,
                    expires_at,
                    revoked_at,
                    proof_key_thumbprint,
                }))
            })
            .await
    }

    async fn issue_session_inner(
        &self,
        spec: IssueSessionSpec,
    ) -> Result<IssuedBrowserSession, AuthError> {
        let session_id = Uuid::new_v4().to_string();
        let now = Utc::now();
        let token_exp = now + spec.token_ttl;
        let session_exp = now + spec.session_ttl;

        let claims = SessionClaims {
            v: 1,
            kind: "session".to_string(),
            sid: session_id.clone(),
            sub: spec.subject.clone(),
            scopes: spec.scopes.clone(),
            method: spec.method,
            jkt: spec.proof_key_thumbprint.clone(),
            rtc: spec.runtime_mode_ceiling,
            plk: spec.peer_link.then_some(1),
            rnw: spec.renewable.then_some(1),
            iat: now.timestamp_millis(),
            exp: token_exp.timestamp_millis(),
        };

        let token = self
            .signer
            .sign_json(&claims)
            .map_err(|e| AuthError::Internal(e.to_string()))?;

        let scopes_json = serde_json::to_string(&spec.scopes)
            .map_err(|e| AuthError::Internal(e.to_string()))?;
        let method_str = match spec.method {
            ServerAuthSessionMethod::BrowserSessionCookie => "browser-session-cookie",
            ServerAuthSessionMethod::BearerAccessToken => "bearer-access-token",
            ServerAuthSessionMethod::DpopAccessToken => "dpop-access-token",
        };
        let device_type_str = match spec.client.infer_device_type() {
            AuthClientMetadataDeviceType::Desktop => "desktop",
            AuthClientMetadataDeviceType::Mobile => "mobile",
            AuthClientMetadataDeviceType::Tablet => "tablet",
            AuthClientMetadataDeviceType::Bot => "bot",
            AuthClientMetadataDeviceType::Unknown => "unknown",
        };
        let issued_iso = fmt_iso(now);
        let session_exp_iso = fmt_iso(session_exp);
        let sid_c = session_id.clone();
        let replaces_session = spec.replace_session_id.is_some();

        self.storage
            .write_tx(move |tx| {
                if let Some(ref old_sid) = spec.replace_session_id {
                    tx.execute(
                        "UPDATE auth_sessions SET revoked_at = ?1 WHERE session_id = ?2 AND revoked_at IS NULL",
                        params![issued_iso, old_sid],
                    )?;
                }
                tx.execute(
                    "INSERT INTO auth_sessions (
                        session_id, subject, scopes, method,
                        client_label, client_ip_address, client_user_agent,
                        client_device_type, client_os, client_browser,
                        issued_at, expires_at, proof_key_thumbprint
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                    params![
                        sid_c,
                        spec.subject,
                        scopes_json,
                        method_str,
                        spec.client.label,
                        spec.client.ip_address,
                        spec.client.user_agent,
                        device_type_str,
                        spec.client.os,
                        spec.client.browser,
                        issued_iso,
                        session_exp_iso,
                        spec.proof_key_thumbprint,
                    ],
                )?;
                Ok::<_, AuthError>(())
            })
            .await?;
        if replaces_session {
            self.session_revoked.send_replace(());
        }

        Ok(IssuedBrowserSession {
            session_id,
            token,
            scopes: spec.scopes,
            method: spec.method,
            expires_at: token_exp,
        })
    }

    pub fn select_request_credential(
        &self,
        authorization: Option<&str>,
        cookie_header: Option<&str>,
    ) -> Option<SelectedCredential> {
        if let Some(auth) = authorization {
            if let Some(tok) = parse_scheme_token(auth, "Bearer") {
                return Some(SelectedCredential {
                    token: tok.to_string(),
                    source: CredentialSource::Bearer,
                });
            }
            if let Some(tok) = parse_scheme_token(auth, "DPoP") {
                return Some(SelectedCredential {
                    token: tok.to_string(),
                    source: CredentialSource::Dpop,
                });
            }
            // Authorization header present with unsupported scheme: do not fall back to cookies.
            return None;
        }
        let cookies = parse_cookie_header(cookie_header?);
        if let Some(tok) = cookies.get(&self.cookie_name) {
            return Some(SelectedCredential {
                token: tok.clone(),
                source: CredentialSource::Cookie,
            });
        }
        if let Some(ref legacy) = self.legacy_cookie_name
            && let Some(tok) = cookies.get(legacy)
        {
            return Some(SelectedCredential {
                token: tok.clone(),
                source: CredentialSource::LegacyCookie,
            });
        }
        None
    }
}

struct ConsumedPairingGrant {
    method: String,
    scopes: Vec<AuthEnvironmentScope>,
    subject: String,
    label: Option<String>,
}

struct IssueSessionSpec {
    subject: String,
    scopes: Vec<AuthEnvironmentScope>,
    method: ServerAuthSessionMethod,
    client: ClientPresentation,
    token_ttl: Duration,
    session_ttl: Duration,
    proof_key_thumbprint: Option<String>,
    runtime_mode_ceiling: Option<RuntimeMode>,
    peer_link: bool,
    renewable: bool,
    replace_session_id: Option<String>,
}

struct SessionDbRow {
    session_id: String,
    subject: String,
    scopes: Vec<AuthEnvironmentScope>,
    method: ServerAuthSessionMethod,
    expires_at: DateTime<Utc>,
    revoked_at: Option<DateTime<Utc>>,
    proof_key_thumbprint: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CredentialSource {
    Bearer,
    Dpop,
    Cookie,
    LegacyCookie,
}

#[derive(Clone, Debug)]
pub struct SelectedCredential {
    pub token: String,
    pub source: CredentialSource,
}

impl SelectedCredential {
    pub const fn is_cookie(&self) -> bool {
        matches!(
            self.source,
            CredentialSource::Cookie | CredentialSource::LegacyCookie
        )
    }
}

pub fn is_mcp_client_subject(subject: &str) -> bool {
    subject == MCP_CLIENT_SUBJECT || subject == LOCAL_OPERATOR_MCP_SUBJECT
}

pub fn parse_dpop_auth_header(authorization: Option<&str>) -> Option<&str> {
    parse_scheme_token(authorization?, "DPoP")
}

pub fn parse_bearer_auth_header(authorization: Option<&str>) -> Option<&str> {
    parse_scheme_token(authorization?, "Bearer")
}

fn parse_scheme_token<'a>(header: &'a str, scheme: &str) -> Option<&'a str> {
    let trimmed = header.trim();
    if trimmed.len() <= scheme.len() + 1 {
        return None;
    }
    let (prefix, rest) = trimmed.split_at(scheme.len());
    if !prefix.eq_ignore_ascii_case(scheme) || !rest.starts_with(' ') {
        return None;
    }
    let token = rest.trim();
    (!token.is_empty()).then_some(token)
}

pub fn parse_cookie_header(header: &str) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();
    for part in header.split(';') {
        if let Some((k, v)) = part.trim().split_once('=') {
            let key = k.trim();
            let val = v.trim();
            if !key.is_empty() && !val.is_empty() {
                map.entry(key.to_string()).or_insert_with(|| val.to_string());
            }
        }
    }
    map
}

pub fn format_set_cookie_header(
    cookie_name: &str,
    token: &str,
    expires_at: DateTime<Utc>,
    secure: bool,
) -> String {
    // Match Effect `Cookies.toSetCookieHeaders` attribute ordering:
    // `<name>=<val>; Path=/; Expires=<RFC2822 GMT>; HttpOnly; SameSite=Lax[; Secure]`
    let expires_gmt = expires_at.format("%a, %d %b %Y %H:%M:%S GMT");
    if secure {
        format!("{cookie_name}={token}; Path=/; Expires={expires_gmt}; HttpOnly; SameSite=Lax; Secure")
    } else {
        format!("{cookie_name}={token}; Path=/; Expires={expires_gmt}; HttpOnly; SameSite=Lax")
    }
}

pub fn fmt_iso(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn parse_iso(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}
