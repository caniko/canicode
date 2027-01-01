//! Strictly isolated `/api/android-share` Axum route matching `AndroidShareRoute.ts`.
//!
//! Enforces:
//! - Disabled / absent / malformed `CANICODE_ANDROID_SHARE_POLICY` -> `404 Not Found`
//! - Exact WireGuard proxy (`remote_addr`) + server (`local_addr`) + `Host` + optional
//!   `Origin` + `x-canicode-share-peer` checks (duplicate headers rejected) -> `403 Forbidden`
//! - Unnormalized request target (`/api/android-share?wsTicket=<sig>`) + WebSocket upgrade
//!   headers -> `400 Bad Request` / `401 Unauthorized`
//! - Fixed local grant deadline (`x-canicode-share-grant-expires-at`), never extended on
//!   reconnect; effective expiry is earliest of grant, session, ticket, and policy duration
//! - Signed `media` WebSocket ticket + `orchestration:operate` scope + stored mobile Android
//!   client metadata + matching DPoP proof-key thumbprint -> `401 Unauthorized`
//! - Single exclusive session slot (`409 Conflict` when busy)

use std::net::IpAddr;
use std::sync::Arc;

use async_trait::async_trait;
use axum::Router;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use chrono::{DateTime, Utc};
use regex::Regex;
use rusqlite::{OptionalExtension, params};
use url::Url;

use canicode_protocol::android_share::AndroidSharePolicy;
use canicode_protocol::auth::{
    AuthClientMetadataDeviceType, AuthEnvironmentScope, AuthWebSocketTicketUse,
    ServerAuthSessionMethod,
};

use crate::auth::secrets::PayloadSigner;
use crate::auth::service::{SERVER_SIGNING_SECRET_NAME, WebSocketTicketClaims, parse_iso};
use crate::auth::{AuthService, is_mcp_client_subject};
use crate::storage::Storage;

use super::{AdmissionOutcome, AndroidShareAdmission, AndroidShareService};

pub const ANDROID_SHARE_PATH: &str = "/api/android-share";
pub const HEADER_SHARE_PEER: &str = "x-canicode-share-peer";
pub const HEADER_GRANT_EXPIRES_AT: &str = "x-canicode-share-grant-expires-at";

/// Connection addresses injected by the server listener (or test harness).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectionAddresses {
    pub remote_addr: String,
    pub local_addr: String,
}

impl ConnectionAddresses {
    pub fn from_ips(remote: IpAddr, local: IpAddr) -> Self {
        Self {
            remote_addr: remote.to_string(),
            local_addr: local.to_string(),
        }
    }
}

/// Verified mobile Android media-ticket authentication result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedAndroidShareAuth {
    pub session_id: String,
    pub proof_key_thumbprint: String,
    pub expires_at_ms: i64,
}

/// Pluggable authenticator matching `AndroidShareRoute.ts::authenticate`.
#[async_trait]
pub trait AndroidShareAuthenticator: Send + Sync {
    async fn verify_media_ticket(
        &self,
        raw_ticket: &str,
        now_ms: i64,
    ) -> Option<VerifiedAndroidShareAuth>;
}

/// Production authenticator backed by `AuthService` + SQLite `auth_sessions`.
///
/// Recovers client metadata (`device_type == mobile`, `os == android`) and DPoP
/// `proof_key_thumbprint` strictly from the session store — never from request headers.
pub struct StorageAndroidShareAuthenticator {
    storage: Storage,
    signer: PayloadSigner,
}

impl StorageAndroidShareAuthenticator {
    pub fn from_auth_service(
        storage: Storage,
        auth: &AuthService,
    ) -> Result<Self, crate::auth::SecretStoreError> {
        let key = auth
            .secrets()
            .get_or_create_random(SERVER_SIGNING_SECRET_NAME, 32)?;
        Ok(Self {
            storage,
            signer: PayloadSigner::from_secret(key.to_vec()),
        })
    }

    pub fn new(storage: Storage, signer: PayloadSigner) -> Self {
        Self { storage, signer }
    }
}

#[async_trait]
impl AndroidShareAuthenticator for StorageAndroidShareAuthenticator {
    async fn verify_media_ticket(
        &self,
        raw_ticket: &str,
        now_ms: i64,
    ) -> Option<VerifiedAndroidShareAuth> {
        let claims: WebSocketTicketClaims = self.signer.verify_and_decode_json(raw_ticket).ok()?;
        if claims.v != 1 || claims.kind != "websocket" {
            return None;
        }
        if claims.aud != Some(AuthWebSocketTicketUse::Media) {
            return None;
        }
        if claims.exp <= now_ms {
            return None;
        }

        let sid = claims.sid.clone();
        let row = self
            .storage
            .read(move |conn| {
                conn.query_row(
                    "SELECT session_id, subject, scopes, method, client_device_type, client_os,
                            expires_at, revoked_at, proof_key_thumbprint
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
                            r.get::<_, String>(6)?,
                            r.get::<_, Option<String>>(7)?,
                            r.get::<_, Option<String>>(8)?,
                        ))
                    },
                )
                .optional()
                .map_err(crate::storage::StorageError::from)
            })
            .await
            .ok()??;

        let (
            session_id,
            subject,
            scopes_json,
            method_str,
            device_type_str,
            client_os,
            expires_at_str,
            revoked_at,
            stored_jkt,
        ) = row;

        if revoked_at.is_some() || is_mcp_client_subject(&subject) {
            return None;
        }
        let method: ServerAuthSessionMethod =
            serde_json::from_value(serde_json::Value::String(method_str)).ok()?;
        if method != ServerAuthSessionMethod::DpopAccessToken {
            return None;
        }
        let scopes: Vec<AuthEnvironmentScope> = serde_json::from_str(&scopes_json).ok()?;
        if !scopes.contains(&AuthEnvironmentScope::OrchestrationOperate) {
            return None;
        }
        let device_type: AuthClientMetadataDeviceType =
            serde_json::from_value(serde_json::Value::String(device_type_str)).ok()?;
        if device_type != AuthClientMetadataDeviceType::Mobile {
            return None;
        }
        if !client_os
            .as_deref()
            .is_some_and(|os| os.eq_ignore_ascii_case("android"))
        {
            return None;
        }

        let session_expires_ms = parse_iso(&expires_at_str)?.timestamp_millis();
        if session_expires_ms <= now_ms {
            return None;
        }

        let jkt = stored_jkt.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())?;
        if claims.jkt.as_deref() != Some(jkt.as_str()) {
            return None;
        }

        Some(VerifiedAndroidShareAuth {
            session_id,
            proof_key_thumbprint: jkt,
            expires_at_ms: session_expires_ms.min(claims.exp),
        })
    }
}

/// Shared state mounted on `/api/android-share`.
#[derive(Clone)]
pub struct AndroidShareRouteState {
    pub service: Arc<AndroidShareService>,
    pub authenticator: Arc<dyn AndroidShareAuthenticator>,
    /// Optional fixed clock override for deterministic tests.
    pub clock_override: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
}

impl AndroidShareRouteState {
    pub fn now_ms(&self) -> i64 {
        match &self.clock_override {
            Some(f) => f(),
            None => Utc::now().timestamp_millis(),
        }
    }
}

/// Returns an isolated Axum router exposing ONLY `/api/android-share`.
pub fn android_share_router(state: AndroidShareRouteState) -> Router {
    Router::new()
        .route(ANDROID_SHARE_PATH, any(handle_android_share))
        .with_state(state)
}

/// Matches IPv4 and IPv4-mapped IPv6 (`::ffff:x.x.x.x`) identically to `AndroidShareRoute.ts`.
pub fn matches_address(actual: &str, expected: &str) -> bool {
    actual == expected || (!expected.contains(':') && actual == format!("::ffff:{expected}"))
}

fn single_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut iter = headers.get_all(name).iter();
    let first = iter.next()?;
    if iter.next().is_some() {
        return None;
    }
    first.to_str().ok()
}

fn has_header(headers: &HeaderMap, name: &str) -> bool {
    headers.get(name).is_some()
}

fn expected_authority(policy: &AndroidSharePolicy) -> Option<String> {
    let url = Url::parse(policy.origin.as_str()).ok()?;
    let host = url.host_str()?;
    Some(match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    })
}

/// Extracts `wsTicket` from the unnormalized request target (`/api/android-share?wsTicket=...`).
pub fn extract_raw_ws_ticket(raw_uri: &str) -> Option<String> {
    let query = raw_uri.strip_prefix("/api/android-share?")?;
    let re = Regex::new(r"^wsTicket=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$").ok()?;
    re.captures(query)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
}

fn parse_grant_deadline_ms(raw: &str) -> Option<i64> {
    if raw != raw.trim() || raw.chars().any(|c| c.is_control()) {
        return None;
    }
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

fn validate_upgrade_headers(headers: &HeaderMap) -> bool {
    let upgrade_ok = single_header(headers, "upgrade")
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    let connection_ok = single_header(headers, "connection").is_some_and(|v| {
        v.split(',')
            .any(|tok| tok.trim().eq_ignore_ascii_case("upgrade"))
    });
    upgrade_ok && connection_ok
}

async fn handle_android_share(
    State(state): State<AndroidShareRouteState>,
    req: Request,
) -> Response {
    let Some(policy) = state.service.policy() else {
        return StatusCode::NOT_FOUND.into_response();
    };

    if req.method() != Method::GET {
        return StatusCode::BAD_REQUEST.into_response();
    }

    let Some(addrs) = req.extensions().get::<ConnectionAddresses>().cloned() else {
        return StatusCode::FORBIDDEN.into_response();
    };

    let headers = req.headers();
    let Some(authority) = expected_authority(policy) else {
        return StatusCode::FORBIDDEN.into_response();
    };

    // Strict WireGuard proxy, local listener, Host, optional Origin, and peer header checks.
    if !matches_address(&addrs.remote_addr, policy.proxy_address.as_str())
        || !matches_address(&addrs.local_addr, policy.server_address.as_str())
        || single_header(headers, "host") != Some(authority.as_str())
        || (has_header(headers, "origin")
            && single_header(headers, "origin") != Some(policy.origin.as_str()))
        || single_header(headers, HEADER_SHARE_PEER) != Some(policy.phone_address.as_str())
    {
        return StatusCode::FORBIDDEN.into_response();
    }

    let raw_uri = req.uri().to_string();
    if !validate_upgrade_headers(headers) || !raw_uri.starts_with("/api/android-share?") {
        return StatusCode::BAD_REQUEST.into_response();
    }

    let Some(ticket) = extract_raw_ws_ticket(&raw_uri) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };

    let now_ms = state.now_ms();
    let grant_deadline = single_header(headers, HEADER_GRANT_EXPIRES_AT)
        .and_then(parse_grant_deadline_ms)
        .unwrap_or(0);
    if grant_deadline <= now_ms {
        return StatusCode::FORBIDDEN.into_response();
    }

    if state.service.disabled_reason().await.is_some() {
        return StatusCode::FORBIDDEN.into_response();
    }

    let Some(auth) = state.authenticator.verify_media_ticket(&ticket, now_ms).await else {
        return StatusCode::UNAUTHORIZED.into_response();
    };

    let effective_deadline_ms = grant_deadline.min(auth.expires_at_ms);

    let admission = AndroidShareAdmission {
        session_id: auth.session_id,
        proof_key_thumbprint: auth.proof_key_thumbprint,
        grant_deadline_ms: grant_deadline,
        expires_at_ms: effective_deadline_ms,
        now_ms,
    };

    // Reserve the exclusive session slot BEFORE accepting WebSocket upgrade.
    let lease = match state.service.admit_session(admission).await {
        AdmissionOutcome::Admitted(lease) => lease,
        AdmissionOutcome::Disabled => return StatusCode::FORBIDDEN.into_response(),
        AdmissionOutcome::Expired => return StatusCode::UNAUTHORIZED.into_response(),
        AdmissionOutcome::Busy => return StatusCode::CONFLICT.into_response(),
    };

    // Perform real WebSocket upgrade if the caller sent RFC 6455 WS upgrade headers.
    let mut parts = req.into_parts().0;
    let ws_upgrade = <WebSocketUpgrade as axum::extract::FromRequestParts<()>>::from_request_parts(
        &mut parts,
        &(),
    )
    .await;

    match ws_upgrade {
        Ok(ws) => {
            let service = Arc::clone(&state.service);
            ws.on_upgrade(move |socket| async move {
                service.run_websocket_relay(lease, socket).await;
            })
        }
        Err(_) => {
            // Release reservation cleanly if upgrade headers were incomplete (e.g. missing Sec-WebSocket-Key).
            state
                .service
                .close_lease(lease, super::AndroidShareCloseReason::TransportClosed)
                .await;
            StatusCode::BAD_REQUEST.into_response()
        }
    }
}
