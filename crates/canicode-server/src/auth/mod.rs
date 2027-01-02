//! Authentication, DPoP proof verification, MCP OAuth 2.1, pairing links, cookies,
//! purpose-bound WebSocket tickets, and secret storage (P4A).

pub mod dpop;
pub mod mcp_oauth;
pub mod secrets;
pub mod service;

pub use dpop::{
    DPOP_ALG, DPOP_MAX_CLOCK_SKEW_SECONDS, DPOP_TYP, DpopVerifyError, VerifiedDpopProof,
    compute_access_token_hash, compute_jwk_thumbprint, consume_dpop_replay_marker,
    normalize_dpop_htu, verify_dpop_proof,
};
pub use mcp_oauth::{
    MCP_OAUTH_SIGNING_SECRET_NAME, McpAuthorizationServerMetadata, McpOAuthClient, McpOAuthError,
    McpOAuthStore, McpOAuthUrls, McpProtectedResourceMetadata, McpRegisteredClient, McpTokenResult,
    ValidatedMcpAuthorization, authorization_server_metadata, protected_resource_metadata,
    redirect_matches,
};
pub use secrets::{
    DPOP_REPLAY_MARKER_PREFIX, PayloadSigner, REPLAY_MARKER_MAX_AGE, SECRET_REQUEST_SALT_NAME,
    SecretStoreError, ServerSecretStore, SignedTokenError,
};
pub use service::{
    ADMINISTRATIVE_CLIENT_SCOPES, AuthError, AuthService, AuthServiceConfig, AuthenticatedSession,
    ClientPresentation,
    CredentialSource, DESKTOP_RENDERER_ORIGINS, INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT,
    IssuedAccessToken, IssuedBrowserSession, IssuedPairingCredential, IssuedWebSocketTicket,
    LOCAL_OPERATOR_MCP_SUBJECT, MCP_APPROVAL_SUBJECT_PREFIX, MCP_CLIENT_SUBJECT,
    PAIRING_CODE_ALPHABET, PAIRING_CODE_LENGTH, PAIRING_LINK_SUBJECT, RequestAuthContext,
    SERVER_SIGNING_SECRET_NAME, SESSION_COOKIE_BASE_NAME, STANDARD_CLIENT_SCOPES,
    SelectedCredential, ServerMode, SessionClaims, WebSocketTicketClaims, auth_scope_required_pair,
    auth_scope_response, encode_oauth_scopes, fmt_iso, format_set_cookie_header,
    is_browser_origin_allowed, is_legacy_scope, is_mcp_client_subject, is_remote_reachable_host,
    mcp_access_runtime_ceiling, mcp_client_scopes, parse_bearer_auth_header, parse_cookie_header,
    parse_dpop_auth_header, parse_grant_scope, parse_iso, parse_oauth_scopes,
    resolve_legacy_session_cookie_name, resolve_server_auth_policy, resolve_session_cookie_name,
    scope_to_str,
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::{Storage, StorageConfig};
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64URL};
    use canicode_protocol::auth::{
        AuthEnvironmentScope, AuthMcpClientAccess, AuthMcpClientRegistration,
        AuthWebSocketTicketUse, ServerAuthPolicy,
    };
    use canicode_protocol::primitives::DpopFailureReason;
    use chrono::Duration;
    use p256::ecdsa::{Signature, SigningKey, signature::Signer};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::sync::Arc;
    use tempfile::TempDir;
    use uuid::Uuid;

    struct TestKey(SigningKey);

    impl TestKey {
        fn new() -> Self {
            Self(SigningKey::random(
                &mut p256::elliptic_curve::rand_core::OsRng,
            ))
        }

        fn jwk(&self) -> serde_json::Value {
            let pt = self.0.verifying_key().to_encoded_point(false);
            json!({
                "kty": "EC",
                "crv": "P-256",
                "x": B64URL.encode(pt.x().unwrap()),
                "y": B64URL.encode(pt.y().unwrap()),
            })
        }

        fn thumbprint(&self) -> String {
            let pt = self.0.verifying_key().to_encoded_point(false);
            compute_jwk_thumbprint(
                "P-256",
                "EC",
                &B64URL.encode(pt.x().unwrap()),
                &B64URL.encode(pt.y().unwrap()),
            )
        }

        fn proof(&self, method: &str, url: &str, ath_token: Option<&str>, iat: i64) -> String {
            let header = json!({ "typ": "dpop+jwt", "alg": "ES256", "jwk": self.jwk() });
            let mut claims = json!({
                "htm": method,
                "htu": url,
                "jti": Uuid::new_v4().to_string(),
                "iat": iat,
            });
            if let Some(t) = ath_token {
                claims["ath"] = json!(compute_access_token_hash(t));
            }
            let data = format!(
                "{}.{}",
                B64URL.encode(header.to_string()),
                B64URL.encode(claims.to_string())
            );
            let sig: Signature = self.0.sign(data.as_bytes());
            let norm = sig.normalize_s().unwrap_or(sig);
            format!("{data}.{}", B64URL.encode(norm.to_bytes()))
        }
    }

    fn make_auth_service() -> (TempDir, AuthService) {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("statev2.sqlite");
        let storage = Storage::open(StorageConfig::file(&db_path).with_reader_count(2)).unwrap();
        let secrets = Arc::new(ServerSecretStore::new(dir.path().join("secrets")).unwrap());
        let auth = AuthService::new(
            storage,
            secrets,
            AuthServiceConfig {
                mode: ServerMode::Web,
                host: Some("127.0.0.1".to_string()),
                port: 3773,
                state_dir: dir.path().to_path_buf(),
                environment_id: Uuid::new_v4().to_string(),
                development: false,
                extra_trusted_origins: vec![],
            },
        )
        .unwrap();
        (dir, auth)
    }

    #[tokio::test]
    async fn browser_session_wrong_origin_and_pairing_replay_rejected() {
        let (_dir, auth) = make_auth_service();
        assert_eq!(auth.descriptor().policy, ServerAuthPolicy::LoopbackBrowser);

        let startup = auth.issue_startup_pairing_credential().await.unwrap();
        let session = auth
            .create_browser_session(&startup.credential, ClientPresentation::default(), None)
            .await
            .unwrap();

        // Replay of consumed one-time pairing credential fails.
        assert!(
            auth.create_browser_session(&startup.credential, ClientPresentation::default(), None)
                .await
                .is_err()
        );

        let cookie_hdr = format!("{}={}", auth.cookie_name(), session.token);

        // Same-origin request succeeds.
        let ok = auth
            .authenticate_http_request(&RequestAuthContext {
                method: "GET",
                url: "http://127.0.0.1:3773/api/auth/session",
                authorization: None,
                dpop_header: None,
                cookie_header: Some(&cookie_hdr),
                origin: Some("http://127.0.0.1:3773"),
                sec_fetch_site: None,
                host: Some("127.0.0.1:3773"),
                x_forwarded_host: None,
            })
            .await
            .unwrap();
        assert_eq!(ok.session_id, session.session_id);

        // Wrong cross-site Origin with browser cookie MUST be rejected.
        let wrong_origin = auth
            .authenticate_http_request(&RequestAuthContext {
                method: "POST",
                url: "http://127.0.0.1:3773/api/auth/pairing-token",
                authorization: None,
                dpop_header: None,
                cookie_header: Some(&cookie_hdr),
                origin: Some("https://evil.example"),
                sec_fetch_site: Some("cross-site"),
                host: Some("127.0.0.1:3773"),
                x_forwarded_host: None,
            })
            .await
            .unwrap_err();
        assert!(matches!(wrong_origin, AuthError::InvalidCredential { .. }));
    }

    #[tokio::test]
    async fn tickets_enforce_audience_dpop_replay_expiry_and_revocation() {
        let (_dir, auth) = make_auth_service();
        let key = TestKey::new();
        let now_sec = chrono::Utc::now().timestamp();

        // Issue pairing credential & exchange for DPoP token.
        let pair = auth
            .issue_pairing_credential(
                vec![AuthEnvironmentScope::OrchestrationRead],
                PAIRING_LINK_SUBJECT.to_string(),
                Some("DPoP".to_string()),
                None,
                Duration::minutes(5),
            )
            .await
            .unwrap();
        let dpop_tok = auth
            .exchange_bootstrap_for_access_token(
                &pair.credential,
                Some(vec![AuthEnvironmentScope::OrchestrationRead]),
                ClientPresentation::default(),
                Some(key.thumbprint()),
            )
            .await
            .unwrap();
        assert_eq!(dpop_tok.token_type, "DPoP");

        // Authenticate via DPoP.
        let auth_hdr = format!("DPoP {}", dpop_tok.access_token);
        let sess_url = "http://127.0.0.1:3773/api/auth/session";
        let proof1 = key.proof("GET", sess_url, Some(&dpop_tok.access_token), now_sec);
        let session = auth
            .authenticate_http_request(&RequestAuthContext {
                method: "GET",
                url: sess_url,
                authorization: Some(&auth_hdr),
                dpop_header: Some(&proof1),
                cookie_header: None,
                origin: None,
                sec_fetch_site: None,
                host: Some("127.0.0.1:3773"),
                x_forwarded_host: None,
            })
            .await
            .unwrap();

        // Replaying the exact same DPoP proof MUST fail with Replay.
        let replay_err = auth
            .authenticate_http_request(&RequestAuthContext {
                method: "GET",
                url: sess_url,
                authorization: Some(&auth_hdr),
                dpop_header: Some(&proof1),
                cookie_header: None,
                origin: None,
                sec_fetch_site: None,
                host: Some("127.0.0.1:3773"),
                x_forwarded_host: None,
            })
            .await
            .unwrap_err();
        assert!(matches!(
            replay_err,
            AuthError::InvalidCredential {
                dpop_failure_reason: Some(DpopFailureReason::Replay),
                ..
            }
        ));

        // Expired DPoP proof (iat outside ±300s) MUST fail with TimeWindow.
        let stale_proof = key.proof("GET", sess_url, Some(&dpop_tok.access_token), now_sec - 600);
        let stale_err = auth
            .authenticate_http_request(&RequestAuthContext {
                method: "GET",
                url: sess_url,
                authorization: Some(&auth_hdr),
                dpop_header: Some(&stale_proof),
                cookie_header: None,
                origin: None,
                sec_fetch_site: None,
                host: Some("127.0.0.1:3773"),
                x_forwarded_host: None,
            })
            .await
            .unwrap_err();
        assert!(matches!(
            stale_err,
            AuthError::InvalidCredential {
                dpop_failure_reason: Some(DpopFailureReason::TimeWindow),
                ..
            }
        ));

        // Purpose-bound media ticket rejected on RPC route (wrong audience).
        let media_ticket = auth
            .issue_websocket_ticket(&session, Some(AuthWebSocketTicketUse::Media))
            .unwrap();
        let ws_ctx = RequestAuthContext {
            method: "GET",
            url: "http://127.0.0.1:3773/ws",
            authorization: None,
            dpop_header: None,
            cookie_header: None,
            origin: None,
            sec_fetch_site: None,
            host: Some("127.0.0.1:3773"),
            x_forwarded_host: None,
        };
        assert!(
            auth.authenticate_websocket_upgrade(
                &ws_ctx,
                AuthWebSocketTicketUse::Rpc,
                Some(&media_ticket.ticket),
                None,
            )
            .await
            .is_err()
        );
        // Same media ticket accepted on Media route.
        assert!(
            auth.authenticate_websocket_upgrade(
                &ws_ctx,
                AuthWebSocketTicketUse::Media,
                Some(&media_ticket.ticket),
                None,
            )
            .await
            .is_ok()
        );

        // Legacy bare ticket (no `aud`) accepted on both Rpc and Media.
        let legacy_ticket = auth.issue_websocket_ticket(&session, None).unwrap();
        assert!(
            auth.authenticate_websocket_upgrade(
                &ws_ctx,
                AuthWebSocketTicketUse::Rpc,
                Some(&legacy_ticket.ticket),
                None,
            )
            .await
            .is_ok()
        );

        // DPoP-bound RPC ticket succeeds once with valid proof and rejects replay!
        let rpc_ticket = auth
            .issue_websocket_ticket(&session, Some(AuthWebSocketTicketUse::Rpc))
            .unwrap();
        let ws_proof = key.proof("GET", ws_ctx.url, Some(&rpc_ticket.ticket), now_sec);
        assert!(
            auth.authenticate_websocket_upgrade(
                &ws_ctx,
                AuthWebSocketTicketUse::Rpc,
                Some(&rpc_ticket.ticket),
                Some(&ws_proof),
            )
            .await
            .is_ok()
        );
        assert!(
            auth.authenticate_websocket_upgrade(
                &ws_ctx,
                AuthWebSocketTicketUse::Rpc,
                Some(&rpc_ticket.ticket),
                Some(&ws_proof),
            )
            .await
            .is_err()
        );

        // Revoking session immediately invalidates previously issued valid tickets.
        assert!(auth.revoke_session_unchecked(&session.session_id).await.unwrap());
        assert!(
            auth.authenticate_websocket_upgrade(
                &ws_ctx,
                AuthWebSocketTicketUse::Rpc,
                Some(&legacy_ticket.ticket),
                None,
            )
            .await
            .is_err()
        );
    }

    #[tokio::test]
    async fn mcp_oauth_pkce_flow_and_revocation() {
        let (_dir, auth) = make_auth_service();
        let urls = McpOAuthUrls::from_origin("http://127.0.0.1:3773");

        let reg = auth
            .mcp_oauth()
            .register(&AuthMcpClientRegistration {
                client_name: Some("Test MCP".to_string()),
                software_id: None,
                redirect_uris: Some(vec!["http://127.0.0.1:9999/callback".to_string()]),
                token_endpoint_auth_method: Some("none".to_string()),
            })
            .unwrap();

        let verifier = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
        let challenge = B64URL.encode(Sha256::digest(verifier.as_bytes()));

        // Loopback port flexibility per RFC 8252 §7.3.
        let authz = auth
            .mcp_oauth()
            .validate_authorization(
                &urls,
                &reg.client_id,
                "http://127.0.0.1:43210/callback",
                "code",
                &challenge,
                "S256",
                Some("st-1"),
                Some(&urls.resource),
            )
            .unwrap();

        let code = auth.mcp_oauth().issue_authorization_code(
            &authz,
            AuthMcpClientAccess::ReadOnly,
            auth.other_session_revocation_count(),
        );

        let (name, peer_link, access, epoch) = auth
            .mcp_oauth()
            .consume_authorization_code(
                &urls,
                "authorization_code",
                &code,
                verifier,
                "http://127.0.0.1:43210/callback",
                &reg.client_id,
                Some(&urls.resource),
                auth.other_session_revocation_count(),
            )
            .unwrap();
        assert_eq!(name, "Test MCP");
        assert!(!peer_link);
        assert_eq!(access, AuthMcpClientAccess::ReadOnly);

        let mcp_session = auth
            .issue_mcp_client_session(name, access, peer_link, Some(epoch))
            .await
            .unwrap();

        // MCP client token MUST NOT authenticate general HTTP API requests.
        assert!(
            auth.authenticate_http_request(&RequestAuthContext {
                method: "GET",
                url: "http://127.0.0.1:3773/api/auth/session",
                authorization: Some(&format!("Bearer {}", mcp_session.token)),
                dpop_header: None,
                cookie_header: None,
                origin: None,
                sec_fetch_site: None,
                host: Some("127.0.0.1:3773"),
                x_forwarded_host: None,
            })
            .await
            .is_err()
        );

        // Revocation via MCP revoke succeeds once and rejects second use.
        assert!(auth.revoke_mcp_client_token(&mcp_session.token).await.unwrap());
        assert!(!auth.revoke_mcp_client_token(&mcp_session.token).await.unwrap());
    }
}
