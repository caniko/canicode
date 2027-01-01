use std::collections::BTreeMap;

use serde::de;
use serde::{Deserialize, Deserializer, Serialize};

use crate::primitives::{
    AuthSessionId, CliArgsNonBlankString, ClientSurface, ClientWebDeployment, IsoDateTime,
    PositiveInt, ProviderDriverKind, RuntimeMode, TrimmedNonEmptyString, is_js_whitespace,
    is_valid_env_var_name, serde_helpers,
};

pub const AUTH_TOKEN_EXCHANGE_GRANT_TYPE: &str =
    "urn:ietf:params:oauth:grant-type:token-exchange";
pub const AUTH_ACCESS_TOKEN_TYPE: &str = "urn:ietf:params:oauth:token-type:access_token";
pub const AUTH_ENVIRONMENT_BOOTSTRAP_TOKEN_TYPE: &str =
    "urn:t3:params:oauth:token-type:environment-bootstrap";
pub const RELAY_JWT_SUBJECT_TOKEN_TYPE: &str = "urn:ietf:params:oauth:token-type:jwt";
pub const MCP_PEER_LINK_SOFTWARE_ID: &str = "t3code-peer-link";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ServerAuthPolicy {
    #[serde(rename = "desktop-managed-local")]
    DesktopManagedLocal,
    #[serde(rename = "loopback-browser")]
    LoopbackBrowser,
    #[serde(rename = "remote-reachable")]
    RemoteReachable,
    #[serde(rename = "unsafe-no-auth")]
    UnsafeNoAuth,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ServerAuthBootstrapMethod {
    #[serde(rename = "desktop-bootstrap")]
    DesktopBootstrap,
    #[serde(rename = "one-time-token")]
    OneTimeToken,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ServerAuthSessionMethod {
    #[serde(rename = "browser-session-cookie")]
    BrowserSessionCookie,
    #[serde(rename = "bearer-access-token")]
    BearerAccessToken,
    #[serde(rename = "dpop-access-token")]
    DpopAccessToken,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AuthEnvironmentScope {
    #[serde(rename = "orchestration:read")]
    OrchestrationRead,
    #[serde(rename = "orchestration:operate")]
    OrchestrationOperate,
    #[serde(rename = "settings:write")]
    SettingsWrite,
    #[serde(rename = "providers:manage")]
    ProvidersManage,
    #[serde(rename = "environment:maintain")]
    EnvironmentMaintain,
    #[serde(rename = "preview:operate")]
    PreviewOperate,
    #[serde(rename = "diagnostics:read")]
    DiagnosticsRead,
    #[serde(rename = "terminal:read")]
    TerminalRead,
    #[serde(rename = "terminal:operate")]
    TerminalOperate,
    #[serde(rename = "filesystem:read")]
    FilesystemRead,
    #[serde(rename = "filesystem:write")]
    FilesystemWrite,
    #[serde(rename = "review:write")]
    ReviewWrite,
    #[serde(rename = "source-control:write")]
    SourceControlWrite,
    #[serde(rename = "access:read")]
    AccessRead,
    #[serde(rename = "access:write")]
    AccessWrite,
    #[serde(rename = "relay:read")]
    RelayRead,
    #[serde(rename = "relay:write")]
    RelayWrite,
    #[serde(rename = "relay:configure")]
    RelayConfigure,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AuthGrantScope {
    #[serde(rename = "orchestration:read")]
    OrchestrationRead,
    #[serde(rename = "orchestration:operate")]
    OrchestrationOperate,
    #[serde(rename = "settings:write")]
    SettingsWrite,
    #[serde(rename = "providers:manage")]
    ProvidersManage,
    #[serde(rename = "environment:maintain")]
    EnvironmentMaintain,
    #[serde(rename = "preview:operate")]
    PreviewOperate,
    #[serde(rename = "diagnostics:read")]
    DiagnosticsRead,
    #[serde(rename = "terminal:read")]
    TerminalRead,
    #[serde(rename = "terminal:operate")]
    TerminalOperate,
    #[serde(rename = "filesystem:read")]
    FilesystemRead,
    #[serde(rename = "filesystem:write")]
    FilesystemWrite,
    #[serde(rename = "source-control:write")]
    SourceControlWrite,
    #[serde(rename = "access:read")]
    AccessRead,
    #[serde(rename = "access:write")]
    AccessWrite,
    #[serde(rename = "relay:read")]
    RelayRead,
    #[serde(rename = "relay:write")]
    RelayWrite,
    #[serde(rename = "relay:configure")]
    RelayConfigure,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ServerUpdateScopeLiteral {
    #[serde(rename = "environment:maintain")]
    EnvironmentMaintain,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerAuthDescriptor {
    pub policy: ServerAuthPolicy,
    pub bootstrap_methods: Vec<ServerAuthBootstrapMethod>,
    pub session_methods: Vec<ServerAuthSessionMethod>,
    pub session_cookie_name: TrimmedNonEmptyString,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "serde_helpers::optional_non_null"
    )]
    pub server_update_scope: Option<ServerUpdateScopeLiteral>,
}

/// Closed auth input: rejects unknown properties.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthBrowserSessionRequest {
    pub credential: TrimmedNonEmptyString,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthBrowserSessionResult {
    pub authenticated: bool,
    pub scopes: Vec<AuthEnvironmentScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permissions: Option<Vec<AuthEnvironmentScope>>,
    pub session_method: ServerAuthSessionMethod,
    pub expires_at: IsoDateTime,
}

impl<'de> Deserialize<'de> for AuthBrowserSessionResult {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            authenticated: bool,
            scopes: Vec<AuthEnvironmentScope>,
            #[serde(
                default,
                deserialize_with = "serde_helpers::optional_forward_compatible_vec"
            )]
            permissions: Option<Vec<AuthEnvironmentScope>>,
            session_method: ServerAuthSessionMethod,
            expires_at: IsoDateTime,
        }
        let raw = Raw::deserialize(deserializer)?;
        if !raw.authenticated {
            return Err(de::Error::custom(
                "AuthBrowserSessionResult requires authenticated = true",
            ));
        }
        Ok(Self {
            authenticated: raw.authenticated,
            scopes: raw.scopes,
            permissions: raw.permissions,
            session_method: raw.session_method,
            expires_at: raw.expires_at,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthClientMetadataDeviceType {
    Desktop,
    Mobile,
    Tablet,
    Bot,
    Unknown,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthClientPresentationMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub label: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub device_type: Option<AuthClientMetadataDeviceType>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub os: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub os_major_version: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub device_model: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub surface: Option<ClientSurface>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub web_deployment: Option<ClientWebDeployment>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub browser: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub app_version: Option<TrimmedNonEmptyString>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AuthTokenExchangeGrantTypeLiteral {
    #[serde(rename = "urn:ietf:params:oauth:grant-type:token-exchange")]
    TokenExchange,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AuthSubjectTokenType {
    #[serde(rename = "urn:t3:params:oauth:token-type:environment-bootstrap")]
    EnvironmentBootstrap,
    #[serde(rename = "urn:ietf:params:oauth:token-type:access_token")]
    AccessToken,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AuthAccessTokenTypeLiteral {
    #[serde(rename = "urn:ietf:params:oauth:token-type:access_token")]
    AccessToken,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AuthTokenType {
    #[serde(rename = "Bearer")]
    Bearer,
    #[serde(rename = "DPoP")]
    Dpop,
}

/// Closed OAuth token-exchange input: rejects unknown properties.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AuthTokenExchangeRequest {
    pub grant_type: AuthTokenExchangeGrantTypeLiteral,
    pub subject_token: TrimmedNonEmptyString,
    pub subject_token_type: AuthSubjectTokenType,
    pub requested_token_type: AuthAccessTokenTypeLiteral,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub scope: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub client_label: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub client_device_type: Option<AuthClientMetadataDeviceType>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub client_os: Option<TrimmedNonEmptyString>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AuthAccessTokenResult {
    pub access_token: TrimmedNonEmptyString,
    pub issued_token_type: AuthAccessTokenTypeLiteral,
    pub token_type: AuthTokenType,
    pub expires_in: f64,
    pub scope: TrimmedNonEmptyString,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthWebSocketTicketUse {
    Rpc,
    Media,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AuthWebSocketTicketParams {
    #[serde(rename = "use")]
    pub ticket_use: AuthWebSocketTicketUse,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthWebSocketTicketResult {
    pub ticket: TrimmedNonEmptyString,
    pub expires_at: IsoDateTime,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AuthMcpClientAccess {
    #[serde(rename = "read-only")]
    ReadOnly,
    #[serde(rename = "approval-required")]
    ApprovalRequired,
    #[serde(rename = "auto-accept-edits")]
    AutoAcceptEdits,
    #[serde(rename = "auto")]
    Auto,
    #[serde(rename = "full-access")]
    FullAccess,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AuthPairingPurpose {
    #[serde(rename = "peer-link")]
    PeerLink,
}

/// Closed pairing-credential request: rejects unknown keys and requires `access` when `purpose == "peer-link"`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthCreatePairingCredentialInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scopes: Option<Vec<AuthGrantScope>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<AuthMcpClientAccess>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<AuthPairingPurpose>,
}

impl<'de> Deserialize<'de> for AuthCreatePairingCredentialInput {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            label: Option<TrimmedNonEmptyString>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            scopes: Option<Vec<AuthGrantScope>>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            access: Option<AuthMcpClientAccess>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            purpose: Option<AuthPairingPurpose>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.purpose == Some(AuthPairingPurpose::PeerLink) && raw.access.is_none() {
            return Err(de::Error::custom(
                "peer-link pairing credential input requires explicit access",
            ));
        }
        Ok(Self {
            label: raw.label,
            scopes: raw.scopes,
            access: raw.access,
            purpose: raw.purpose,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthPairingCredentialResult {
    pub id: TrimmedNonEmptyString,
    pub credential: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub label: Option<TrimmedNonEmptyString>,
    pub expires_at: IsoDateTime,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub purpose: Option<AuthPairingPurpose>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub access: Option<AuthMcpClientAccess>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthClientMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub label: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub ip_address: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub user_agent: Option<TrimmedNonEmptyString>,
    pub device_type: AuthClientMetadataDeviceType,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub os: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub browser: Option<TrimmedNonEmptyString>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthConnectDeviceRequest {
    pub verification_code: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub client: Option<AuthClientMetadata>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthPairingLink {
    pub id: TrimmedNonEmptyString,
    pub scopes: Vec<AuthEnvironmentScope>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "serde_helpers::optional_forward_compatible_vec"
    )]
    pub permissions: Option<Vec<AuthEnvironmentScope>>,
    pub subject: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub label: Option<TrimmedNonEmptyString>,
    pub created_at: IsoDateTime,
    pub expires_at: IsoDateTime,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub connect_device_request: Option<AuthConnectDeviceRequest>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthConnectDevice {
    pub proof_key_thumbprint: TrimmedNonEmptyString,
    pub verification_code: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub client: Option<AuthClientMetadata>,
    pub approved_at: IsoDateTime,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthClientSession {
    pub session_id: AuthSessionId,
    pub subject: TrimmedNonEmptyString,
    pub scopes: Vec<AuthEnvironmentScope>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "serde_helpers::optional_forward_compatible_vec"
    )]
    pub permissions: Option<Vec<AuthEnvironmentScope>>,
    pub method: ServerAuthSessionMethod,
    pub client: AuthClientMetadata,
    pub issued_at: IsoDateTime,
    pub expires_at: IsoDateTime,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub last_connected_at: Option<IsoDateTime>,
    pub connected: bool,
    pub current: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthAccessSnapshot {
    pub pairing_links: Vec<AuthPairingLink>,
    pub client_sessions: Vec<AuthClientSession>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub connect_devices: Option<Vec<AuthConnectDevice>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthPairingLinkRemovedPayload {
    pub id: TrimmedNonEmptyString,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthClientRemovedPayload {
    pub session_id: AuthSessionId,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type")]
pub enum AuthAccessStreamEvent {
    #[serde(rename = "snapshot")]
    Snapshot {
        version: u32,
        revision: u64,
        payload: AuthAccessSnapshot,
    },
    #[serde(rename = "pairingLinkUpserted")]
    PairingLinkUpserted {
        version: u32,
        revision: u64,
        payload: AuthPairingLink,
    },
    #[serde(rename = "pairingLinkRemoved")]
    PairingLinkRemoved {
        version: u32,
        revision: u64,
        payload: AuthPairingLinkRemovedPayload,
    },
    #[serde(rename = "clientUpserted")]
    ClientUpserted {
        version: u32,
        revision: u64,
        payload: AuthClientSession,
    },
    #[serde(rename = "clientRemoved")]
    ClientRemoved {
        version: u32,
        revision: u64,
        payload: AuthClientRemovedPayload,
    },
}

impl<'de> Deserialize<'de> for AuthAccessStreamEvent {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(tag = "type")]
        enum Raw {
            #[serde(rename = "snapshot")]
            Snapshot {
                version: u32,
                revision: u64,
                payload: AuthAccessSnapshot,
            },
            #[serde(rename = "pairingLinkUpserted")]
            PairingLinkUpserted {
                version: u32,
                revision: u64,
                payload: AuthPairingLink,
            },
            #[serde(rename = "pairingLinkRemoved")]
            PairingLinkRemoved {
                version: u32,
                revision: u64,
                payload: AuthPairingLinkRemovedPayload,
            },
            #[serde(rename = "clientUpserted")]
            ClientUpserted {
                version: u32,
                revision: u64,
                payload: AuthClientSession,
            },
            #[serde(rename = "clientRemoved")]
            ClientRemoved {
                version: u32,
                revision: u64,
                payload: AuthClientRemovedPayload,
            },
        }
        let raw = Raw::deserialize(deserializer)?;
        let version = match &raw {
            Raw::Snapshot { version, .. }
            | Raw::PairingLinkUpserted { version, .. }
            | Raw::PairingLinkRemoved { version, .. }
            | Raw::ClientUpserted { version, .. }
            | Raw::ClientRemoved { version, .. } => *version,
        };
        if version != 1 {
            return Err(de::Error::custom("AuthAccessStreamEvent requires version = 1"));
        }
        Ok(match raw {
            Raw::Snapshot {
                version,
                revision,
                payload,
            } => Self::Snapshot {
                version,
                revision,
                payload,
            },
            Raw::PairingLinkUpserted {
                version,
                revision,
                payload,
            } => Self::PairingLinkUpserted {
                version,
                revision,
                payload,
            },
            Raw::PairingLinkRemoved {
                version,
                revision,
                payload,
            } => Self::PairingLinkRemoved {
                version,
                revision,
                payload,
            },
            Raw::ClientUpserted {
                version,
                revision,
                payload,
            } => Self::ClientUpserted {
                version,
                revision,
                payload,
            },
            Raw::ClientRemoved {
                version,
                revision,
                payload,
            } => Self::ClientRemoved {
                version,
                revision,
                payload,
            },
        })
    }
}

/// Tagged RPC authorization error matching `EnvironmentAuthorizationError` (`_tag`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "_tag")]
pub enum EnvironmentAuthorizationError {
    #[serde(rename = "EnvironmentAuthorizationError", rename_all = "camelCase")]
    EnvironmentAuthorizationError {
        message: String,
        required_scope: AuthEnvironmentScope,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        required_permission: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthRevokePairingLinkInput {
    pub id: TrimmedNonEmptyString,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthRevokeClientSessionInput {
    pub session_id: AuthSessionId,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthApproveConnectDeviceInput {
    pub pairing_link_id: TrimmedNonEmptyString,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthRevokeConnectDeviceInput {
    pub proof_key_thumbprint: TrimmedNonEmptyString,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthSessionState {
    pub authenticated: bool,
    pub auth: ServerAuthDescriptor,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub scopes: Option<Vec<AuthEnvironmentScope>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "serde_helpers::optional_forward_compatible_vec"
    )]
    pub permissions: Option<Vec<AuthEnvironmentScope>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub session_method: Option<ServerAuthSessionMethod>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub session_id: Option<AuthSessionId>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub expires_at: Option<IsoDateTime>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AuthMcpClientRegistration {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub client_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub software_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub redirect_uris: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub token_endpoint_auth_method: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AuthMcpAuthorizationRequest {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub response_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub client_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub redirect_uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub code_challenge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub code_challenge_method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub resource: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "_tag", deny_unknown_fields)]
pub enum AuthMcpApprovalDecision {
    #[serde(rename = "deny")]
    Deny {},
    #[serde(rename = "pairing-code", rename_all = "camelCase")]
    PairingCode {
        access: AuthMcpClientAccess,
        code: TrimmedNonEmptyString,
    },
    #[serde(rename = "browser-session", rename_all = "camelCase")]
    BrowserSession {
        access: AuthMcpClientAccess,
        csrf_token: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthMcpApprovalDecisionRequest {
    pub authorization: AuthMcpAuthorizationRequest,
    pub decision: AuthMcpApprovalDecision,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AuthMcpTokenRequest {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub grant_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub redirect_uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub client_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub code_verifier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub resource: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AuthMcpRevokeRequest {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub token_type_hint: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum RelayJwtSubjectTokenTypeLiteral {
    #[serde(rename = "urn:ietf:params:oauth:token-type:jwt")]
    Jwt,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum RelayPublicClientId {
    #[serde(rename = "t3-mobile")]
    T3Mobile,
    #[serde(rename = "t3-web")]
    T3Web,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum RelayDpopTokenTypeLiteral {
    #[serde(rename = "DPoP")]
    Dpop,
}

/// Closed relay DPoP token exchange request (baseline v0.1.14).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RelayDpopAccessTokenRequest {
    pub grant_type: AuthTokenExchangeGrantTypeLiteral,
    pub subject_token: TrimmedNonEmptyString,
    pub subject_token_type: RelayJwtSubjectTokenTypeLiteral,
    pub requested_token_type: AuthAccessTokenTypeLiteral,
    pub resource: TrimmedNonEmptyString,
    pub scope: TrimmedNonEmptyString,
    pub client_id: RelayPublicClientId,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayDpopAccessTokenResponse {
    pub access_token: TrimmedNonEmptyString,
    pub issued_token_type: AuthAccessTokenTypeLiteral,
    pub token_type: RelayDpopTokenTypeLiteral,
    pub expires_in: PositiveInt,
    pub scope: TrimmedNonEmptyString,
}

/// Closed managed policy document (`managedPolicy.ts`: excess properties rejected).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManagedPolicySetting {
    pub value: serde_json::Value,
    pub locked: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedProviderEnvVar {
    pub name: TrimmedNonEmptyString,
    pub value: String,
}

impl<'de> Deserialize<'de> for ManagedProviderEnvVar {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            name: TrimmedNonEmptyString,
            value: String,
        }
        let raw = Raw::deserialize(deserializer)?;
        if !is_valid_env_var_name(raw.name.as_str()) {
            return Err(de::Error::custom("invalid managed provider env var name"));
        }
        Ok(Self {
            name: raw.name,
            value: raw.value,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManagedProviderInstance {
    pub locked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub environment: Option<Vec<ManagedProviderEnvVar>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub binary_path: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub launch_args: Option<CliArgsNonBlankString>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedProviderLimits {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_drivers: Option<Vec<ProviderDriverKind>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instances: Option<BTreeMap<ProviderDriverKind, ManagedProviderInstance>>,
}

impl<'de> Deserialize<'de> for ManagedProviderLimits {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            allowed_drivers: Option<Vec<ProviderDriverKind>>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            instances: Option<BTreeMap<ProviderDriverKind, ManagedProviderInstance>>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if let Some(drivers) = &raw.allowed_drivers
            && drivers.is_empty()
        {
            return Err(de::Error::custom(
                "ManagedProviderLimits.allowedDrivers must be non-empty when present",
            ));
        }
        Ok(Self {
            allowed_drivers: raw.allowed_drivers,
            instances: raw.instances,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ManagedUpdatesMode {
    Auto,
    Off,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedUpdatesPolicy {
    pub mode: ManagedUpdatesMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feed_url: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_nightly: Option<bool>,
}

impl<'de> Deserialize<'de> for ManagedUpdatesPolicy {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            mode: ManagedUpdatesMode,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            feed_url: Option<TrimmedNonEmptyString>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            allow_nightly: Option<bool>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if let Some(url) = &raw.feed_url {
            let lower = url.as_str().to_ascii_lowercase();
            let valid = lower
                .strip_prefix("https://")
                .is_some_and(|rest| {
                    rest.chars()
                        .next()
                        .is_some_and(|c| !is_js_whitespace(c) && c != '/')
                });
            if !valid {
                return Err(de::Error::custom("ManagedUpdatesPolicy.feedUrl must be an https URL"));
            }
        }
        Ok(Self {
            mode: raw.mode,
            feed_url: raw.feed_url,
            allow_nightly: raw.allow_nightly,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ManagedPolicyClient {
    #[serde(rename = "desktop")]
    Desktop,
    #[serde(rename = "local-browser")]
    LocalBrowser,
    #[serde(rename = "remote")]
    Remote,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedPolicyLimits {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_runtime_mode: Option<RuntimeMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clients: Option<Vec<ManagedPolicyClient>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connect: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_tasks: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub telemetry: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_cookie_import: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_tunnel: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_layout_commands: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub providers: Option<ManagedProviderLimits>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updates: Option<ManagedUpdatesPolicy>,
}

impl<'de> Deserialize<'de> for ManagedPolicyLimits {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            max_runtime_mode: Option<RuntimeMode>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            clients: Option<Vec<ManagedPolicyClient>>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            connect: Option<bool>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            webhook_tasks: Option<bool>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            telemetry: Option<bool>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            browser_cookie_import: Option<bool>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            preview_tunnel: Option<bool>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            worktree_layout_commands: Option<bool>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            providers: Option<ManagedProviderLimits>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            updates: Option<ManagedUpdatesPolicy>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if let Some(clients) = &raw.clients
            && clients.is_empty()
        {
            return Err(de::Error::custom(
                "ManagedPolicyLimits.clients must be non-empty when present",
            ));
        }
        Ok(Self {
            max_runtime_mode: raw.max_runtime_mode,
            clients: raw.clients,
            connect: raw.connect,
            webhook_tasks: raw.webhook_tasks,
            telemetry: raw.telemetry,
            browser_cookie_import: raw.browser_cookie_import,
            preview_tunnel: raw.preview_tunnel,
            worktree_layout_commands: raw.worktree_layout_commands,
            providers: raw.providers,
            updates: raw.updates,
        })
    }
}

/// Closed administrator-deployed policy file: rejects any unknown keys (`deny_unknown_fields`).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedPolicyDocument {
    pub schema_version: u32,
    pub organization: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub support_url: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<BTreeMap<String, ManagedPolicySetting>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<ManagedPolicyLimits>,
}

impl<'de> Deserialize<'de> for ManagedPolicyDocument {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            schema_version: u32,
            organization: TrimmedNonEmptyString,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            support_url: Option<TrimmedNonEmptyString>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            settings: Option<BTreeMap<String, ManagedPolicySetting>>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            limits: Option<ManagedPolicyLimits>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.schema_version != 1 {
            return Err(de::Error::custom(
                "ManagedPolicyDocument requires schemaVersion = 1",
            ));
        }
        Ok(Self {
            schema_version: raw.schema_version,
            organization: raw.organization,
            support_url: raw.support_url,
            settings: raw.settings,
            limits: raw.limits,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedPolicySummary {
    pub organization: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub support_url: Option<TrimmedNonEmptyString>,
    pub locked_settings: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_json_object")]
    pub limits: Option<serde_json::Value>,
}
