//! MCP OAuth 2.1 + PKCE (S256) + RFC 8707 Resource Indicators + Stateless Signed Client Registration.
//!
//! Mirrors `apps/server/src/auth/McpOAuth.ts` and `apps/server/src/auth/mcpOAuthHttp.ts`.

use std::collections::HashMap;
use std::sync::Mutex;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64URL};
use canicode_protocol::auth::{
    AuthEnvironmentScope, AuthMcpClientAccess, AuthMcpClientRegistration,
    MCP_PEER_LINK_SOFTWARE_ID,
};
use chrono::Utc;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use thiserror::Error;
use url::Url;

use crate::auth::secrets::PayloadSigner;
pub const MCP_OAUTH_SIGNING_SECRET_NAME: &str = "mcp-oauth-signing-key";
const AUTHORIZATION_CODE_TTL_MS: i64 = 60_000;
const MAX_CLIENT_NAME_LENGTH: usize = 100;
const MAX_REDIRECT_URIS: usize = 10;
const MAX_REDIRECT_URI_LENGTH: usize = 512;
const MAX_UNBOUNDED_CLIENT_ID_REDIRECT_URIS: usize = 5;
const MAX_CLIENT_ID_LENGTH: usize = 10_240;
const DEFAULT_CLIENT_NAME: &str = "MCP client";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpOAuthUrls {
    pub issuer: String,
    pub resource: String,
}

impl McpOAuthUrls {
    pub fn from_origin(origin: &str) -> Self {
        let issuer = origin.trim_end_matches('/').to_string();
        let resource = format!("{issuer}/mcp");
        Self { issuer, resource }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpProtectedResourceMetadata {
    pub resource: String,
    pub authorization_servers: Vec<String>,
    pub scopes_supported: Vec<AuthEnvironmentScope>,
    pub bearer_methods_supported: Vec<String>,
    pub resource_name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAuthorizationServerMetadata {
    pub issuer: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    pub registration_endpoint: String,
    pub revocation_endpoint: String,
    pub response_types_supported: Vec<String>,
    pub grant_types_supported: Vec<String>,
    pub code_challenge_methods_supported: Vec<String>,
    pub token_endpoint_auth_methods_supported: Vec<String>,
    pub scopes_supported: Vec<AuthEnvironmentScope>,
    pub authorization_response_iss_parameter_supported: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpRegisteredClient {
    pub client_id: String,
    pub client_name: String,
    pub redirect_uris: Vec<String>,
    pub grant_types: Vec<String>,
    pub response_types: Vec<String>,
    pub token_endpoint_auth_method: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpTokenResult {
    pub access_token: String,
    pub token_type: String,
    pub expires_in: u64,
    pub scope: String,
}

pub fn protected_resource_metadata(urls: &McpOAuthUrls) -> McpProtectedResourceMetadata {
    McpProtectedResourceMetadata {
        resource: urls.resource.clone(),
        authorization_servers: vec![urls.issuer.clone()],
        scopes_supported: vec![
            AuthEnvironmentScope::OrchestrationRead,
            AuthEnvironmentScope::OrchestrationOperate,
        ],
        bearer_methods_supported: vec!["header".to_string()],
        resource_name: "T3 Code".to_string(),
    }
}

pub fn authorization_server_metadata(urls: &McpOAuthUrls) -> McpAuthorizationServerMetadata {
    McpAuthorizationServerMetadata {
        issuer: urls.issuer.clone(),
        authorization_endpoint: format!("{}/oauth/mcp/authorize", urls.issuer),
        token_endpoint: format!("{}/oauth/mcp/token", urls.issuer),
        registration_endpoint: format!("{}/oauth/mcp/register", urls.issuer),
        revocation_endpoint: format!("{}/oauth/mcp/revoke", urls.issuer),
        response_types_supported: vec!["code".to_string()],
        grant_types_supported: vec!["authorization_code".to_string()],
        code_challenge_methods_supported: vec!["S256".to_string()],
        token_endpoint_auth_methods_supported: vec!["none".to_string()],
        scopes_supported: vec![
            AuthEnvironmentScope::OrchestrationRead,
            AuthEnvironmentScope::OrchestrationOperate,
        ],
        authorization_response_iss_parameter_supported: true,
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct SignedClientPayload {
    v: u32,
    n: String,
    r: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    p: Option<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpOAuthClient {
    pub client_id: String,
    pub name: String,
    pub redirect_uris: Vec<String>,
    pub peer_link: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatedMcpAuthorization {
    pub client: McpOAuthClient,
    pub redirect_uri: String,
    pub code_challenge: String,
    pub state: Option<String>,
    pub resource: String,
    pub issuer: String,
}

#[derive(Debug, Error)]
pub enum McpOAuthError {
    #[error("invalid client metadata ({code}): {description}")]
    Registration {
        code: &'static str,
        description: String,
    },
    #[error("authorization page error: {0}")]
    Page(String),
    #[error("authorization redirect error ({error}): {description}")]
    Redirect {
        error: &'static str,
        description: String,
        redirect_uri: String,
        state: Option<String>,
    },
    #[error("token error ({error}): {description}")]
    Token {
        error: &'static str,
        description: String,
    },
}

struct PendingCode {
    client_id: String,
    client_name: String,
    peer_link: bool,
    redirect_uri: String,
    code_challenge: String,
    resource: String,
    access: AuthMcpClientAccess,
    approved_at_revocation_count: u64,
    expires_at_ms: i64,
}

/// Stateless signed registration + single-use 60s PKCE authorization code store for MCP OAuth.
pub struct McpOAuthStore {
    signer: PayloadSigner,
    pending_codes: Mutex<HashMap<String, PendingCode>>,
}

impl McpOAuthStore {
    pub fn new(signer: PayloadSigner) -> Self {
        Self {
            signer,
            pending_codes: Mutex::new(HashMap::new()),
        }
    }

    pub fn register(
        &self,
        input: &AuthMcpClientRegistration,
    ) -> Result<McpRegisteredClient, McpOAuthError> {
        if let Some(ref method) = input.token_endpoint_auth_method
            && method != "none"
        {
            return Err(McpOAuthError::Registration {
                code: "invalid_client_metadata",
                description: "Only public clients with token_endpoint_auth_method=none are supported."
                    .to_string(),
            });
        }
        let redirect_uris = input.redirect_uris.as_deref().unwrap_or(&[]);
        if redirect_uris.is_empty() || redirect_uris.len() > MAX_REDIRECT_URIS {
            return Err(McpOAuthError::Registration {
                code: "invalid_redirect_uri",
                description: format!("Expected between 1 and {MAX_REDIRECT_URIS} redirect_uris."),
            });
        }

        let mut normalized_uris = Vec::with_capacity(redirect_uris.len());
        for uri in redirect_uris {
            if parse_redirect_uri(uri).is_none() {
                return Err(McpOAuthError::Registration {
                    code: "invalid_redirect_uri",
                    description:
                        "Redirect URI must be HTTPS or HTTP loopback without fragments or credentials."
                            .to_string(),
                });
            }
            normalized_uris.push(uri.clone());
        }

        let raw_name = input
            .client_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_CLIENT_NAME);
        let name: String = raw_name.chars().take(MAX_CLIENT_NAME_LENGTH).collect();
        let peer_link = input.software_id.as_deref() == Some(MCP_PEER_LINK_SOFTWARE_ID);

        let payload = SignedClientPayload {
            v: 1,
            n: name.clone(),
            r: normalized_uris.clone(),
            p: peer_link.then_some(1),
        };
        let client_id = self
            .signer
            .sign_json(&payload)
            .map_err(|_| McpOAuthError::Registration {
                code: "invalid_client_metadata",
                description: "Failed to sign client metadata.".to_string(),
            })?;

        if normalized_uris.len() > MAX_UNBOUNDED_CLIENT_ID_REDIRECT_URIS
            && client_id.len() > MAX_CLIENT_ID_LENGTH
        {
            return Err(McpOAuthError::Registration {
                code: "invalid_client_metadata",
                description: "Registered client metadata exceeds maximum length.".to_string(),
            });
        }

        Ok(McpRegisteredClient {
            client_id,
            client_name: name,
            redirect_uris: normalized_uris,
            grant_types: vec!["authorization_code".to_string()],
            response_types: vec!["code".to_string()],
            token_endpoint_auth_method: "none".to_string(),
        })
    }

    pub fn verify_client_id(&self, client_id: &str) -> Option<McpOAuthClient> {
        let payload: SignedClientPayload = self.signer.verify_and_decode_json(client_id).ok()?;
        if payload.v != 1 || payload.r.is_empty() || payload.r.len() > MAX_REDIRECT_URIS {
            return None;
        }
        Some(McpOAuthClient {
            client_id: client_id.to_string(),
            name: payload.n,
            redirect_uris: payload.r,
            peer_link: payload.p == Some(1),
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn validate_authorization(
        &self,
        urls: &McpOAuthUrls,
        client_id: &str,
        redirect_uri: &str,
        response_type: &str,
        code_challenge: &str,
        code_challenge_method: &str,
        state: Option<&str>,
        resource: Option<&str>,
    ) -> Result<ValidatedMcpAuthorization, McpOAuthError> {
        let client = self
            .verify_client_id(client_id)
            .ok_or_else(|| McpOAuthError::Page("Unknown or invalid client_id.".to_string()))?;

        if !client
            .redirect_uris
            .iter()
            .any(|registered| redirect_matches(registered, redirect_uri))
        {
            return Err(McpOAuthError::Page(
                "Redirect URI is not registered for this client.".to_string(),
            ));
        }

        let state_owned = state.map(ToOwned::to_owned);
        if response_type != "code" {
            return Err(McpOAuthError::Redirect {
                error: "unsupported_response_type",
                description: "Only response_type=code is supported.".to_string(),
                redirect_uri: redirect_uri.to_string(),
                state: state_owned,
            });
        }

        if code_challenge_method != "S256" || !is_valid_code_challenge(code_challenge) {
            return Err(McpOAuthError::Redirect {
                error: "invalid_request",
                description: "PKCE S256 code_challenge is required.".to_string(),
                redirect_uri: redirect_uri.to_string(),
                state: state_owned,
            });
        }

        if !same_resource(urls, resource) {
            return Err(McpOAuthError::Redirect {
                error: "invalid_target",
                description: "Requested resource does not match this MCP server.".to_string(),
                redirect_uri: redirect_uri.to_string(),
                state: state_owned,
            });
        }

        Ok(ValidatedMcpAuthorization {
            client,
            redirect_uri: redirect_uri.to_string(),
            code_challenge: code_challenge.to_string(),
            state: state_owned,
            resource: urls.resource.clone(),
            issuer: urls.issuer.clone(),
        })
    }

    pub fn issue_authorization_code(
        &self,
        authz: &ValidatedMcpAuthorization,
        access: AuthMcpClientAccess,
        approved_at_revocation_count: u64,
    ) -> String {
        let mut bytes = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        let code = B64URL.encode(bytes);
        let now_ms = Utc::now().timestamp_millis();

        let mut map = self.pending_codes.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, v| v.expires_at_ms > now_ms);
        map.insert(
            code.clone(),
            PendingCode {
                client_id: authz.client.client_id.clone(),
                client_name: authz.client.name.clone(),
                peer_link: authz.client.peer_link,
                redirect_uri: authz.redirect_uri.clone(),
                code_challenge: authz.code_challenge.clone(),
                resource: authz.resource.clone(),
                access,
                approved_at_revocation_count,
                expires_at_ms: now_ms + AUTHORIZATION_CODE_TTL_MS,
            },
        );
        code
    }

    pub fn build_approval_redirect(authz: &ValidatedMcpAuthorization, code: &str) -> String {
        let mut url = Url::parse(&authz.redirect_uri).expect("validated redirect URI");
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("code", code);
            pairs.append_pair("iss", &authz.issuer);
            if let Some(ref state) = authz.state {
                pairs.append_pair("state", state);
            }
        }
        url.to_string()
    }

    pub fn build_deny_redirect(authz: &ValidatedMcpAuthorization) -> String {
        let mut url = Url::parse(&authz.redirect_uri).expect("validated redirect URI");
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("error", "access_denied");
            pairs.append_pair("iss", &authz.issuer);
            if let Some(ref state) = authz.state {
                pairs.append_pair("state", state);
            }
        }
        url.to_string()
    }

    /// Consumes a single-use authorization code after validating PKCE S256, client_id,
    /// redirect_uri, resource, expiry, and revocation epoch.
    #[allow(clippy::too_many_arguments)]
    pub fn consume_authorization_code(
        &self,
        urls: &McpOAuthUrls,
        grant_type: &str,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
        client_id: &str,
        resource: Option<&str>,
        current_revocation_count: u64,
    ) -> Result<(String, bool, AuthMcpClientAccess, u64), McpOAuthError> {
        if grant_type != "authorization_code" {
            return Err(McpOAuthError::Token {
                error: "unsupported_grant_type",
                description: "Only grant_type=authorization_code is supported.".to_string(),
            });
        }
        if !is_valid_code_verifier(code_verifier) {
            return Err(McpOAuthError::Token {
                error: "invalid_grant",
                description: "Invalid PKCE code_verifier.".to_string(),
            });
        }
        if !same_resource(urls, resource) {
            return Err(McpOAuthError::Token {
                error: "invalid_target",
                description: "Requested resource does not match this MCP server.".to_string(),
            });
        }

        let pending = {
            let mut map = self.pending_codes.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(code)
        }
        .ok_or_else(|| McpOAuthError::Token {
            error: "invalid_grant",
            description: "Unknown or already-used authorization code.".to_string(),
        })?;

        let now_ms = Utc::now().timestamp_millis();
        if pending.expires_at_ms <= now_ms {
            return Err(McpOAuthError::Token {
                error: "invalid_grant",
                description: "Authorization code expired.".to_string(),
            });
        }
        if pending.client_id != client_id || pending.redirect_uri != redirect_uri {
            return Err(McpOAuthError::Token {
                error: "invalid_grant",
                description: "Client or redirect_uri mismatch.".to_string(),
            });
        }
        if pending.resource != urls.resource {
            return Err(McpOAuthError::Token {
                error: "invalid_target",
                description: "Authorization code was issued for a different resource.".to_string(),
            });
        }
        if pending.approved_at_revocation_count != current_revocation_count {
            return Err(McpOAuthError::Token {
                error: "invalid_grant",
                description: "Sessions were revoked after authorization approval.".to_string(),
            });
        }

        let computed_challenge = B64URL.encode(Sha256::digest(code_verifier.as_bytes()));
        let challenge_matches = computed_challenge.len() == pending.code_challenge.len()
            && bool::from(
                computed_challenge
                    .as_bytes()
                    .ct_eq(pending.code_challenge.as_bytes()),
            );
        if !challenge_matches {
            return Err(McpOAuthError::Token {
                error: "invalid_grant",
                description: "PKCE code_verifier does not match code_challenge.".to_string(),
            });
        }
        Ok((
            pending.client_name,
            pending.peer_link,
            pending.access,
            pending.approved_at_revocation_count,
        ))
    }

    pub fn token_result(access_token: String, expires_in: i64, scope: String) -> McpTokenResult {
        McpTokenResult {
            access_token,
            token_type: "Bearer".to_string(),
            expires_in: expires_in.max(0) as u64,
            scope,
        }
    }
}

fn parse_redirect_uri(value: &str) -> Option<Url> {
    if value.len() > MAX_REDIRECT_URI_LENGTH || value.contains('#') {
        return None;
    }
    let url = Url::parse(value).ok()?;
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let host = url.host_str()?;
    let allowed = url.scheme() == "https"
        || (url.scheme() == "http" && matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1"));
    allowed.then_some(url)
}

/// Loopback redirects ignore port (RFC 8252 §7.3); HTTPS redirects match exactly.
pub fn redirect_matches(registered: &str, presented: &str) -> bool {
    let (Some(left), Some(right)) = (parse_redirect_uri(registered), parse_redirect_uri(presented))
    else {
        return false;
    };
    if left.scheme() == "https" || right.scheme() == "https" {
        return left.as_str() == right.as_str();
    }
    left.host_str() == right.host_str()
        && left.path() == right.path()
        && left.query() == right.query()
}

fn same_resource(urls: &McpOAuthUrls, presented: Option<&str>) -> bool {
    let Some(presented) = presented else {
        return true;
    };
    if presented.contains('#') {
        return false;
    }
    let Ok(url) = Url::parse(presented) else {
        return false;
    };
    let origin = url.origin().ascii_serialization();
    let trimmed_path = url.path().trim_end_matches('/');
    format!("{origin}{trimmed_path}") == urls.resource
}

fn is_valid_code_challenge(s: &str) -> bool {
    s.len() == 43
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn is_valid_code_verifier(s: &str) -> bool {
    (43..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~'))
}
