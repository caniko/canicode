//! Axum HTTP router and P4A WebSocket endpoint (`/ws`) wiring auth, descriptor,
//! MCP OAuth metadata/endpoints, signed assets, signed attachment uploads, and static files.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::rejection::JsonRejection;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_CREDENTIALS, ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
    ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_MAX_AGE, ALLOW, AUTHORIZATION, CACHE_CONTROL,
    CONNECTION, CONTENT_ENCODING, CONTENT_TYPE, COOKIE, DATE, HOST, ORIGIN, PRAGMA, SET_COOKIE,
    VARY, WWW_AUTHENTICATE, HeaderName, HeaderValue,
};
use axum::http::{Extensions, HeaderMap, Method, StatusCode, Uri, Version};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Form, Json, Router};
use canicode_protocol::auth::{
    AUTH_ACCESS_TOKEN_TYPE, AUTH_ENVIRONMENT_BOOTSTRAP_TOKEN_TYPE,
    AUTH_TOKEN_EXCHANGE_GRANT_TYPE, AuthBrowserSessionRequest, AuthClientMetadataDeviceType,
    AuthCreatePairingCredentialInput, AuthEnvironmentScope, AuthMcpClientRegistration,
    AuthMcpRevokeRequest, AuthMcpTokenRequest, AuthRevokeClientSessionInput,
    AuthRevokePairingLinkInput, AuthWebSocketTicketUse,
};
use canicode_protocol::environment::{
    ExecutionEnvironmentCapabilities, ExecutionEnvironmentDescriptor,
    ExecutionEnvironmentPlatform, ExecutionEnvironmentPlatformArch, ExecutionEnvironmentPlatformOs,
    FileAttachmentsCapability, NormalizedImageMimeType, NormalizedImageUploadsCapability,
    ROUTE_AUTH_BROWSER_SESSION, ROUTE_AUTH_PAIRING_TOKEN, ROUTE_AUTH_SESSION,
    ROUTE_AUTH_WEBSOCKET_TICKET, ROUTE_ENVIRONMENT_DESCRIPTOR, ROUTE_OAUTH_TOKEN, ROUTE_WEBSOCKET,
};
use canicode_protocol::primitives::{
    DpopFailureReason, EnvironmentId, PositiveInt, TrimmedNonEmptyString,
};
use canicode_protocol::rpc::{
    WS_METHOD_ASSETS_CREATE_URL, WS_METHOD_ATTACHMENTS_CREATE_UPLOAD_URL,
};
use canicode_protocol::wire::{PROTOCOL_HEADER, PROTOCOL_VERSION, PROTOCOL_VERSION_TEXT};
use chrono::Duration;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tower_http::compression::{
    CompressionLayer,
    predicate::{DefaultPredicate, Predicate, SizeAbove},
};

use crate::auth::{
    AuthError, AuthService, ClientPresentation, DESKTOP_RENDERER_ORIGINS, McpOAuthError,
    McpOAuthUrls, PAIRING_LINK_SUBJECT, RequestAuthContext, STANDARD_CLIENT_SCOPES,
    auth_scope_required_pair, auth_scope_response, authorization_server_metadata,
    encode_oauth_scopes, fmt_iso, format_set_cookie_header, mcp_client_scopes,
    parse_dpop_auth_header, parse_oauth_scopes, protected_resource_metadata, scope_to_str,
    verify_dpop_proof,
};
use crate::http::assets::{
    ASSET_ROUTE_PREFIX, ATTACHMENT_UPLOAD_ROUTE_PREFIX, AssetError, AssetService,
    MAX_ATTACHMENT_UPLOAD_BYTES,
};
use crate::storage::LATEST_MIGRATION_ID;

const HEADER_DPOP: &str = "dpop";
const HEADER_SEC_FETCH_SITE: &str = "sec-fetch-site";
const HEADER_X_FORWARDED_HOST: &str = "x-forwarded-host";
const HEADER_X_FORWARDED_PROTO: &str = "x-forwarded-proto";

/// Shared application state for the P4A HTTP + WebSocket router.
#[derive(Clone)]
pub struct P4aHttpState {
    pub auth: Arc<AuthService>,
    pub assets: Arc<AssetService>,
    pub descriptor: Arc<ExecutionEnvironmentDescriptor>,
}

/// Advertises protocol v2 and migration 142 without retired cloud services.
pub fn build_environment_descriptor(
    environment_id: String,
    label: String,
    server_version: String,
) -> ExecutionEnvironmentDescriptor {
    let os = if cfg!(target_os = "macos") {
        ExecutionEnvironmentPlatformOs::Darwin
    } else if cfg!(target_os = "linux") {
        ExecutionEnvironmentPlatformOs::Linux
    } else if cfg!(target_os = "windows") {
        ExecutionEnvironmentPlatformOs::Windows
    } else {
        ExecutionEnvironmentPlatformOs::Unknown
    };
    let arch = if cfg!(target_arch = "aarch64") {
        ExecutionEnvironmentPlatformArch::Arm64
    } else if cfg!(target_arch = "x86_64") {
        ExecutionEnvironmentPlatformArch::X64
    } else {
        ExecutionEnvironmentPlatformArch::Other
    };
    let machine = if cfg!(target_os = "linux") {
        Some(canicode_protocol::environment::EnvironmentMachineKind::Desktop)
    } else {
        None
    };

    let max_bytes = PositiveInt::new(MAX_ATTACHMENT_UPLOAD_BYTES).expect("positive constant");
    let mut capabilities = ExecutionEnvironmentCapabilities {
        repository_identity: true,
        connection_probe: Some(true),
        access_token_renewal: Some(true),
        attachment_uploads: Some(true),
        question_attachments: Some(true),
        file_attachments: Some(FileAttachmentsCapability {
            max_upload_bytes: max_bytes,
        }),
        normalized_image_uploads: Some(NormalizedImageUploadsCapability {
            max_upload_bytes: max_bytes,
            mime_types: vec![NormalizedImageMimeType::ImageJxl],
        }),
        pull_requests: Some(true),
        pull_request_checks: Some(true),
        issues: Some(true),
        side_chats: Some(true),
        vcs_branch_status: Some(true),
        inline_message_context: Some(true),
        required_worktree_bootstrap: Some(true),
        thread_settlement: Some(true),
        thread_auto_settlement: Some(true),
        storage_cleanup: Some(true),
        storage_cleanup_run: Some(true),
        database_storage: Some(true),
        otlp_endpoint_check: Some(false),
        secret_source_check: Some(true),
        project_worktree_cleanup: Some(true),
        settled_worktree_cleanup: Some(true),
        worktrees_directory: Some(true),
        thread_auto_settlement_scope: Some(true),
        thread_restart_continuation: Some(true),
        project_settings_overrides: Some(true),
        project_provider_instance_overrides: Some(true),
        thread_snooze: Some(true),
        thread_force_stop: Some(true),
        host_pressure: Some(true),
        environment_themes: Some(true),
        usage_limit_sources: Some(true),
        provider_workspace_snapshots_on_demand: Some(true),
        model_catalog_refresh: Some(true),
        usage_price_overrides: Some(true),
        usage_model_aliases: Some(true),
        thread_pinning: Some(true),
        thread_pin_reorder: Some(true),
        thread_active_reorder: Some(true),
        thread_auto_settle_opt_out: Some(true),
        thread_project_from_scratch: Some(true),
        thread_title_regeneration: Some(true),
        thread_visited_tracking: Some(true),
        thread_pull_request_linking: Some(true),
        server_resolved_command_context: Some(true),
        thread_stop: Some(true),
        local_server_stop: Some(!cfg!(target_os = "windows")),
        preview_tunnel_setting: Some(true),
        thread_pull_requests: Some(true),
        thread_pull_request_watch: Some(true),
        pull_request_stack_actions: Some(true),
        npm_release_lookup: Some(true),
        agent_activity_publishing: Some(false),
        project_clone_tracking: Some(true),
        project_organization: Some(true),
        thread_workspace_moves: Some(true),
        ignored_file_listing: Some(true),
        ignored_file_search: Some(true),
        environment_icon: Some(true),
        command_output_streaming: Some(true),
        server_browser: Some(true),
        peer_links: Some(true),
        mcp_mode_limit_header: Some(true),
        link_fence: Some(true),
        link_thread_stream: Some(true),
        link_client_pairing: Some(true),
        link_pairing_for_link: Some(true),
        thread_import: Some(true),
        mcp_approval_codes: Some(true),
        peer_link_pairing_codes: Some(true),
        mcp_hosted_approval: Some(true),
        one_time_schedules: Some(true),
        fresh_context: Some(true),
        scheduled_task_thread_modes: Some(true),
        voice_transcription: Some(true),
        cloud_voice_transcription: Some(true),
        shell_thread_families: Some(true),
        shell_older_settled: Some(true),
        html_preview_theme: Some(true),
        linked_thread_refreshes: Some(true),
        agent_feedback: Some(true),
        issue_linked_threads: Some(true),
        issue_tracker_accounts: Some(true),
        composer_draft_sync: Some(true),
        ..ExecutionEnvironmentCapabilities::default()
    };
    if cfg!(target_os = "macos") {
        capabilities.fast_worktree_checkout = Some(true);
    }

    ExecutionEnvironmentDescriptor {
        environment_id: EnvironmentId::new(environment_id).expect("valid environment id"),
        label: TrimmedNonEmptyString::new(label).expect("valid label"),
        platform: ExecutionEnvironmentPlatform {
            os,
            arch,
            machine,
            extra: Default::default(),
        },
        server_version: TrimmedNonEmptyString::new(server_version).expect("valid version"),
        orchestration_protocol_version: Some(PROTOCOL_VERSION as i64),
        database_migration: Some(LATEST_MIGRATION_ID),
        capabilities,
        extra: Default::default(),
    }
}

/// Builds the complete P4A Axum router covering descriptor, auth, MCP OAuth,
/// signed assets, signed attachment uploads, static assets, and P4A `/ws` RPCs.
pub fn build_p4a_router(state: P4aHttpState) -> Router {
    let upload_route = format!("{ATTACHMENT_UPLOAD_ROUTE_PREFIX}/{{token}}");
    let asset_route = format!("{ASSET_ROUTE_PREFIX}/{{ticket}}/{{*file}}");
    let ws_ticket_for_route = format!("{ROUTE_AUTH_WEBSOCKET_TICKET}/{{use}}");
    let compression = CompressionLayer::new().compress_when(
        DefaultPredicate::new()
            .and(SizeAbove::new(1024))
            .and(|_: StatusCode, _: Version, headers: &HeaderMap, _: &Extensions| {
                headers.contains_key(CONTENT_TYPE)
            }),
    );

    Router::new()
        .route(ROUTE_ENVIRONMENT_DESCRIPTOR, get(handle_descriptor))
        .route(ROUTE_AUTH_SESSION, get(handle_auth_session))
        .route(ROUTE_AUTH_BROWSER_SESSION, post(handle_browser_session))
        .route(ROUTE_OAUTH_TOKEN, post(handle_oauth_token))
        .route(ROUTE_AUTH_WEBSOCKET_TICKET, post(handle_ws_ticket_legacy))
        .route(&ws_ticket_for_route, post(handle_ws_ticket_for))
        .route(ROUTE_AUTH_PAIRING_TOKEN, post(handle_pairing_token))
        .route(
            "/api/auth/pairing-links/revoke",
            post(handle_revoke_pairing_link),
        )
        .route("/api/auth/clients/revoke", post(handle_revoke_client))
        .route(
            "/api/auth/clients/revoke-others",
            post(handle_revoke_other_clients),
        )
        .route(
            "/.well-known/oauth-protected-resource",
            get(handle_mcp_protected_resource),
        )
        .route(
            "/.well-known/oauth-protected-resource/mcp",
            get(handle_mcp_protected_resource),
        )
        .route(
            "/.well-known/oauth-authorization-server",
            get(handle_mcp_auth_server_metadata),
        )
        .route("/oauth/mcp/register", post(handle_mcp_register))
        .route("/oauth/mcp/token", post(handle_mcp_token))
        .route("/oauth/mcp/revoke", post(handle_mcp_revoke))
        .route(
            &upload_route,
            post(handle_attachment_upload)
                .layer(DefaultBodyLimit::max(MAX_ATTACHMENT_UPLOAD_BYTES as usize)),
        )
        .layer(compression.clone())
        .layer(axum::middleware::map_response(frame_compressed_api_body))
        .route(
            &asset_route,
            get(handle_asset_get)
                .head(handle_asset_get)
                .layer(compression),
        )
        .route(ROUTE_WEBSOCKET, get(handle_ws_upgrade))
        .layer(axum::middleware::from_fn(apply_browser_cors_headers))
        // Unknown API paths must not be claimed by the blanket OPTIONS handler.
        .fallback(any(handle_static_fallback).layer(
            CompressionLayer::new().compress_when(compress_static_file),
        ))
        .with_state(state)
}

// For HEAD, measure the file, not its empty response body.
fn compress_static_file(_: StatusCode, _: Version, headers: &HeaderMap, _: &Extensions) -> bool {
    headers
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse::<u64>().ok())
        .is_some_and(|len| len >= 1024)
        && headers.get(CONTENT_TYPE).is_some_and(|mime| {
            let mime = mime.as_bytes();
            mime.starts_with(b"text/")
                || matches!(
                    mime,
                    b"application/javascript"
                        | b"application/json"
                        | b"application/xml"
                        | b"application/wasm"
                        | b"image/svg+xml"
                )
        })
}

// The bridge sends a Content-Length for buffered API responses even after compression.
// File responses stay streamed and never enter this layer.
async fn frame_compressed_api_body(resp: Response) -> Result<Response, StatusCode> {
    if !resp.headers().contains_key(CONTENT_ENCODING) {
        return Ok(resp);
    }
    let (parts, body) = resp.into_parts();
    let encoded = axum::body::to_bytes(body, usize::MAX)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Response::from_parts(parts, Body::from(encoded)))
}

const HEADER_KEEP_ALIVE: HeaderName = HeaderName::from_static("keep-alive");
const KEEP_ALIVE_VALUE: HeaderValue = HeaderValue::from_static("timeout=95");

fn current_http_date_header() -> HeaderValue {
    let formatted = chrono::Utc::now()
        .format("%a, %d %b %Y %H:%M:%S GMT")
        .to_string();
    HeaderValue::from_str(&formatted).expect("valid RFC 7231 HTTP date")
}

pub(crate) async fn apply_browser_cors_headers(
    req: axum::http::Request<axum::body::Body>,
    next: axum::middleware::Next,
) -> Response {
    let path = req.uri().path();
    let websocket = path == ROUTE_WEBSOCKET;

    // `/mcp` refuses browser origins with 403 rather than adding wildcard CORS.
    if path == "/mcp" {
        if req.headers().contains_key(ORIGIN) {
            return StatusCode::FORBIDDEN.into_response();
        }
        return next.run(req).await;
    }

    let desktop = req
        .headers()
        .get(ORIGIN)
        .filter(|origin| DESKTOP_RENDERER_ORIGINS.iter().any(|o| *origin == *o))
        .cloned();
    let close = req.headers().get_all(CONNECTION).iter().any(|value| {
        value.to_str().is_ok_and(|s| {
            s.split(',')
                .any(|token| token.trim().eq_ignore_ascii_case("close"))
        })
    });
    let mut resp = if req.method() == Method::OPTIONS {
        let mut headers = HeaderMap::new();
        headers.insert(
            ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, POST, OPTIONS"),
        );
        headers.insert(
            ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static(
                "authorization,b3,traceparent,content-type,dpop,x-t3-orchestration-protocol",
            ),
        );
        headers.insert(ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("600"));
        (StatusCode::NO_CONTENT, headers).into_response()
    } else {
        next.run(req).await
    };
    if resp.status() == StatusCode::SWITCHING_PROTOCOLS {
        let headers = resp.headers_mut();
        headers.insert(CONNECTION, HeaderValue::from_static("Upgrade"));
        headers.remove(DATE);
        return resp;
    }
    let vary = if !resp.headers().contains_key(CONTENT_TYPE) {
        HeaderValue::from_static("Origin")
    } else {
        HeaderValue::from_static("Accept-Encoding, Origin")
    };
    let headers = resp.headers_mut();
    if let Some(origin) = desktop {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        headers.insert(
            ACCESS_CONTROL_ALLOW_CREDENTIALS,
            HeaderValue::from_static("true"),
        );
    } else {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    }
    // Keep a single Vary field even when the compression layer negotiated gzip.
    headers.insert(VARY, vary);
    headers.entry(DATE).or_insert_with(current_http_date_header);
    if close {
        headers.insert(CONNECTION, HeaderValue::from_static("close"));
    } else {
        headers.insert(CONNECTION, HeaderValue::from_static("keep-alive"));
        if !websocket {
            headers.insert(HEADER_KEEP_ALIVE, KEEP_ALIVE_VALUE);
        }
    }
    resp
}

/// Restores the RFC 7231 `Date` header on non-101 HTTP responses when hyper's
/// `auto_date_header` is disabled for WebSocket 101 parity.
pub(crate) async fn ensure_non_101_date_header(
    req: axum::http::Request<axum::body::Body>,
    next: axum::middleware::Next,
) -> Response {
    let preflight = req.method() == Method::OPTIONS;
    let mut resp = next.run(req).await;
    if preflight && resp.status() == StatusCode::NO_CONTENT {
        // Axum adds Allow after dispatching an unmatched method, even for a handled preflight.
        resp.headers_mut().remove(ALLOW);
    }
    if resp.status() != StatusCode::SWITCHING_PROTOCOLS {
        resp.headers_mut()
            .entry(DATE)
            .or_insert_with(current_http_date_header);
    }
    resp
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

fn build_request_url(headers: &HeaderMap, uri: &Uri) -> String {
    let proto = header_str(headers, HEADER_X_FORWARDED_PROTO)
        .and_then(|v| v.split(',').next())
        .map(str::trim)
        .filter(|s| matches!(*s, "http" | "https"))
        .unwrap_or("http");
    let host = header_str(headers, HEADER_X_FORWARDED_HOST)
        .and_then(|v| v.split(',').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| header_str(headers, HOST.as_str()))
        .unwrap_or("127.0.0.1");
    let path_and_query = uri.path_and_query().map_or("/", |pq| pq.as_str());
    format!("{proto}://{host}{path_and_query}")
}

fn request_origin(headers: &HeaderMap) -> String {
    let proto = header_str(headers, HEADER_X_FORWARDED_PROTO)
        .and_then(|v| v.split(',').next())
        .map(str::trim)
        .filter(|s| matches!(*s, "http" | "https"))
        .unwrap_or("http");
    let host = header_str(headers, HEADER_X_FORWARDED_HOST)
        .and_then(|v| v.split(',').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| header_str(headers, HOST.as_str()))
        .unwrap_or("localhost");
    format!("{proto}://{host}")
}

fn build_auth_context<'a>(
    method: &'a str,
    full_url: &'a str,
    headers: &'a HeaderMap,
) -> RequestAuthContext<'a> {
    RequestAuthContext {
        method,
        url: full_url,
        authorization: header_str(headers, AUTHORIZATION.as_str()),
        dpop_header: header_str(headers, HEADER_DPOP),
        cookie_header: header_str(headers, COOKIE.as_str()),
        origin: header_str(headers, ORIGIN.as_str()),
        sec_fetch_site: header_str(headers, HEADER_SEC_FETCH_SITE),
        host: header_str(headers, HOST.as_str()),
        x_forwarded_host: header_str(headers, HEADER_X_FORWARDED_HOST),
    }
}

fn client_presentation_from_headers(
    headers: &HeaderMap,
    extensions: &Extensions,
    label: Option<String>,
    device_type: Option<AuthClientMetadataDeviceType>,
    os: Option<String>,
) -> ClientPresentation {
    let user_agent = header_str(headers, "user-agent")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let ip_address = extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ci| crate::http::network::canonical_ip(ci.0.ip()).to_string());
    ClientPresentation {
        label,
        ip_address,
        user_agent,
        device_type,
        os,
        browser: None,
    }
}

fn with_no_store_headers(mut resp: Response) -> Response {
    let h = resp.headers_mut();
    h.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(PRAGMA, HeaderValue::from_static("no-cache"));
    resp
}

fn auth_error_response(err: AuthError, headers: &HeaderMap, is_oauth_token: bool) -> Response {
    auth_error_response_with_trace(err, headers, is_oauth_token, "unavailable")
}

fn auth_error_response_with_trace(
    err: AuthError,
    headers: &HeaderMap,
    is_oauth_token: bool,
    trace_id: &str,
) -> Response {
    let uses_dpop = (is_oauth_token && headers.contains_key(HEADER_DPOP))
        || parse_dpop_auth_header(header_str(headers, AUTHORIZATION.as_str())).is_some();

    let (status, body) = match err {
        AuthError::MissingCredential => (
            StatusCode::UNAUTHORIZED,
            json!({
                "_tag": "EnvironmentAuthInvalidError",
                "code": "auth_invalid",
                "reason": "missing_credential",
                "traceId": trace_id,
            }),
        ),
        AuthError::InvalidCredential {
            dpop_failure_reason,
            ..
        } => {
            let mut obj = json!({
                "_tag": "EnvironmentAuthInvalidError",
                "code": "auth_invalid",
                "reason": "invalid_credential",
                "traceId": trace_id,
            });
            if let Some(reason) = dpop_failure_reason {
                obj["dpopFailureReason"] = serde_json::to_value(reason).unwrap_or(Value::Null);
            }
            (StatusCode::UNAUTHORIZED, obj)
        }
        AuthError::InvalidRequest { reason } => (
            StatusCode::BAD_REQUEST,
            json!({
                "_tag": "EnvironmentRequestInvalidError",
                "code": "invalid_request",
                "reason": reason,
                "traceId": trace_id,
            }),
        ),
        AuthError::InsufficientScope {
            required_scope,
            required_permission,
        } => (
            StatusCode::FORBIDDEN,
            json!({
                "_tag": "EnvironmentScopeRequiredError",
                "code": "insufficient_scope",
                "requiredScope": scope_to_str(required_scope),
                "requiredPermission": scope_to_str(required_permission),
                "traceId": trace_id,
            }),
        ),
        AuthError::OperationForbidden { reason } => (
            StatusCode::FORBIDDEN,
            json!({
                "_tag": "EnvironmentOperationForbiddenError",
                "code": "operation_forbidden",
                "reason": reason,
                "traceId": trace_id,
            }),
        ),
        AuthError::Internal(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({
                "_tag": "EnvironmentInternalError",
                "code": "internal_error",
                "reason": "internal_error",
                "traceId": trace_id,
            }),
        ),
    };

    let mut resp = (status, Json(body)).into_response();
    if status == StatusCode::UNAUTHORIZED && uses_dpop {
        resp.headers_mut()
            .insert(WWW_AUTHENTICATE, HeaderValue::from_static("DPoP"));
    }
    resp
}

async fn handle_descriptor(State(state): State<P4aHttpState>) -> impl IntoResponse {
    Json(state.descriptor.as_ref()).into_response()
}

async fn handle_auth_session(
    State(state): State<P4aHttpState>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let full_url = build_request_url(&headers, &uri);
    let ctx = build_auth_context("GET", &full_url, &headers);
    match state.auth.authenticate_http_request(&ctx).await {
        Ok(session) => {
            let (scopes, permissions) = auth_scope_response(&session.scopes);
            Json(json!({
                "authenticated": true,
                "auth": state.auth.descriptor(),
                "scopes": scopes,
                "permissions": permissions,
                "sessionMethod": session.method,
                "sessionId": session.session_id,
                "expiresAt": fmt_iso(session.expires_at),
            }))
            .into_response()
        }
        Err(AuthError::MissingCredential | AuthError::InvalidCredential { .. }) => Json(json!({
            "authenticated": false,
            "auth": state.auth.descriptor(),
        }))
        .into_response(),
        Err(err) => auth_error_response(err, &headers, false),
    }
}

async fn handle_browser_session(
    State(state): State<P4aHttpState>,
    headers: HeaderMap,
    extensions: Extensions,
    payload: Result<Json<AuthBrowserSessionRequest>, JsonRejection>,
) -> Response {
    let payload = match payload {
        Ok(Json(payload)) => payload,
        Err(JsonRejection::BytesRejection(err)) => return err.into_response(),
        Err(JsonRejection::MissingJsonContentType(_)) if headers.contains_key(CONTENT_TYPE) => {
            let mime = header_str(&headers, "content-type").unwrap_or_default();
            return (
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                [(CONTENT_TYPE, "text/plain")],
                format!("Unsupported content-type: {mime}"),
            )
                .into_response();
        }
        Err(_) => {
            let empty = futures::stream::empty::<Result<Bytes, std::convert::Infallible>>();
            return (StatusCode::BAD_REQUEST, Body::from_stream(empty)).into_response();
        }
    };
    let prev = state
        .auth
        .select_request_credential(None, header_str(&headers, COOKIE.as_str()))
        .filter(|c| c.is_cookie())
        .map(|c| c.token);
    let client = client_presentation_from_headers(&headers, &extensions, None, None, None);
    match state
        .auth
        .create_browser_session(payload.credential.as_str(), client, prev.as_deref())
        .await
    {
        Ok(issued) => {
            let secure = header_str(&headers, HEADER_X_FORWARDED_PROTO)
                .is_some_and(|p| p.eq_ignore_ascii_case("https"));
            let cookie_val = format_set_cookie_header(
                state.auth.cookie_name(),
                &issued.token,
                issued.expires_at,
                secure,
            );
            let (scopes, permissions) = auth_scope_response(&issued.scopes);
            let mut resp = Json(json!({
                "authenticated": true,
                "scopes": scopes,
                "permissions": permissions,
                "sessionMethod": issued.method,
                "expiresAt": fmt_iso(issued.expires_at),
            }))
            .into_response();
            if let Ok(hv) = HeaderValue::from_str(&cookie_val) {
                resp.headers_mut().insert(SET_COOKIE, hv);
            }
            with_no_store_headers(resp)
        }
        Err(err) => auth_error_response_with_trace(err, &headers, false, "noop"),
    }
}

#[derive(Deserialize)]
struct OAuthTokenForm {
    grant_type: String,
    subject_token: String,
    subject_token_type: String,
    requested_token_type: String,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    client_label: Option<String>,
    #[serde(default)]
    client_device_type: Option<AuthClientMetadataDeviceType>,
    #[serde(default)]
    client_os: Option<String>,
}

async fn handle_oauth_token(
    State(state): State<P4aHttpState>,
    headers: HeaderMap,
    extensions: Extensions,
    uri: Uri,
    Form(form): Form<OAuthTokenForm>,
) -> Response {
    if form.grant_type != AUTH_TOKEN_EXCHANGE_GRANT_TYPE
        || form.requested_token_type != AUTH_ACCESS_TOKEN_TYPE
        || (form.subject_token_type != AUTH_ENVIRONMENT_BOOTSTRAP_TOKEN_TYPE
            && form.subject_token_type != AUTH_ACCESS_TOKEN_TYPE)
    {
        return auth_error_response(
            AuthError::InvalidRequest {
                reason: "invalid_scope",
            },
            &headers,
            true,
        );
    }

    let requested_scopes = match form.scope.as_deref() {
        None => None,
        Some(raw) => match parse_oauth_scopes(raw) {
            Some(scopes) => Some(scopes),
            None => {
                return auth_error_response(
                    AuthError::InvalidRequest {
                        reason: "invalid_scope",
                    },
                    &headers,
                    true,
                );
            }
        },
    };

    let full_url = build_request_url(&headers, &uri);
    let dpop_hdr = header_str(&headers, HEADER_DPOP);

    if form.subject_token_type == AUTH_ACCESS_TOKEN_TYPE {
        if requested_scopes.is_some() {
            return auth_error_response(
                AuthError::InvalidRequest {
                    reason: "invalid_scope",
                },
                &headers,
                true,
            );
        }
        let Some(proof) = dpop_hdr else {
            let mut resp = auth_error_response(
                AuthError::InvalidCredential {
                    diagnostic: "DPoP proof required for access token renewal.".to_string(),
                    dpop_failure_reason: Some(DpopFailureReason::InvalidProof),
                },
                &headers,
                true,
            );
            resp.headers_mut()
                .insert(WWW_AUTHENTICATE, HeaderValue::from_static("DPoP"));
            return resp;
        };
        return match state
            .auth
            .renew_dpop_access_token(&form.subject_token, proof, "POST", &full_url)
            .await
        {
            Ok(result) => with_no_store_headers(Json(result).into_response()),
            Err(err) => auth_error_response(err, &headers, true),
        };
    }

    // Bootstrap exchange: verify DPoP proof (without consuming jti, matching EnvironmentAuth/http.ts:413).
    let thumbprint = if let Some(proof) = dpop_hdr {
        match verify_dpop_proof(
            Some(proof),
            "POST",
            &full_url,
            chrono::Utc::now().timestamp(),
            None,
            None,
        ) {
            Ok(verified) => Some(verified.thumbprint),
            Err(err) => {
                return auth_error_response(
                    AuthError::InvalidCredential {
                        diagnostic: err.diagnostic,
                        dpop_failure_reason: Some(err.failure_reason),
                    },
                    &headers,
                    true,
                );
            }
        }
    } else {
        None
    };

    let client = client_presentation_from_headers(
        &headers,
        &extensions,
        form.client_label,
        form.client_device_type,
        form.client_os,
    );
    match state
        .auth
        .exchange_bootstrap_for_access_token(&form.subject_token, requested_scopes, client, thumbprint)
        .await
    {
        Ok(result) => with_no_store_headers(Json(result).into_response()),
        Err(err) => auth_error_response(err, &headers, true),
    }
}

async fn handle_ws_ticket_legacy(
    State(state): State<P4aHttpState>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    issue_ws_ticket_inner(state, headers, uri, None).await
}

async fn handle_ws_ticket_for(
    State(state): State<P4aHttpState>,
    headers: HeaderMap,
    uri: Uri,
    AxumPath(ticket_use_raw): AxumPath<String>,
) -> Response {
    let ticket_use = match ticket_use_raw.as_str() {
        "rpc" => AuthWebSocketTicketUse::Rpc,
        "media" => AuthWebSocketTicketUse::Media,
        _ => {
            return auth_error_response(
                AuthError::InvalidRequest {
                    reason: "invalid_command",
                },
                &headers,
                false,
            );
        }
    };
    issue_ws_ticket_inner(state, headers, uri, Some(ticket_use)).await
}

async fn issue_ws_ticket_inner(
    state: P4aHttpState,
    headers: HeaderMap,
    uri: Uri,
    ticket_use: Option<AuthWebSocketTicketUse>,
) -> Response {
    let full_url = build_request_url(&headers, &uri);
    let ctx = build_auth_context("POST", &full_url, &headers);
    let session = match state.auth.authenticate_http_request(&ctx).await {
        Ok(s) => s,
        Err(err) => return auth_error_response(err, &headers, false),
    };
    match state.auth.issue_websocket_ticket(&session, ticket_use) {
        Ok(ticket) => with_no_store_headers(Json(ticket).into_response()),
        Err(err) => auth_error_response(err, &headers, false),
    }
}

async fn handle_pairing_token(
    State(state): State<P4aHttpState>,
    headers: HeaderMap,
    uri: Uri,
    Json(payload): Json<AuthCreatePairingCredentialInput>,
) -> Response {
    let full_url = build_request_url(&headers, &uri);
    let ctx = build_auth_context("POST", &full_url, &headers);
    let session = match state.auth.authenticate_http_request(&ctx).await {
        Ok(s) => s,
        Err(err) => return auth_error_response(err, &headers, false),
    };
    if !session.has_scope(AuthEnvironmentScope::AccessWrite) {
        let (required_scope, required_permission) =
            auth_scope_required_pair(AuthEnvironmentScope::AccessWrite);
        return auth_error_response(
            AuthError::InsufficientScope {
                required_scope,
                required_permission,
            },
            &headers,
            false,
        );
    }

    let delegated_scopes: Vec<AuthEnvironmentScope> = if let Some(access) = payload.access {
        mcp_client_scopes(access)
    } else if let Some(scopes) = payload.scopes {
        scopes
            .into_iter()
            .map(|gs| {
                // AuthGrantScope is a strict subset of AuthEnvironmentScope.
                serde_json::from_value(serde_json::to_value(gs).expect("grant scope"))
                    .expect("valid environment scope")
            })
            .collect()
    } else {
        STANDARD_CLIENT_SCOPES.to_vec()
    };

    let unique_count = delegated_scopes
        .iter()
        .collect::<std::collections::HashSet<_>>()
        .len();
    if delegated_scopes.is_empty() || unique_count != delegated_scopes.len() {
        return auth_error_response(
            AuthError::InvalidRequest {
                reason: "invalid_scope",
            },
            &headers,
            false,
        );
    }
    for scope in &delegated_scopes {
        if !session.has_scope(*scope) {
            let (required_scope, required_permission) = auth_scope_required_pair(*scope);
            return auth_error_response(
                AuthError::InsufficientScope {
                    required_scope,
                    required_permission,
                },
                &headers,
                false,
            );
        }
    }

    match state
        .auth
        .issue_pairing_credential(
            delegated_scopes,
            PAIRING_LINK_SUBJECT.to_string(),
            payload.label.map(|l| l.into_inner()),
            None,
            Duration::minutes(5),
        )
        .await
    {
        Ok(issued) => Json(issued).into_response(),
        Err(err) => auth_error_response(err, &headers, false),
    }
}

async fn handle_revoke_pairing_link(
    State(state): State<P4aHttpState>,
    headers: HeaderMap,
    uri: Uri,
    Json(payload): Json<AuthRevokePairingLinkInput>,
) -> Response {
    let full_url = build_request_url(&headers, &uri);
    let ctx = build_auth_context("POST", &full_url, &headers);
    let session = match state.auth.authenticate_http_request(&ctx).await {
        Ok(s) => s,
        Err(err) => return auth_error_response(err, &headers, false),
    };
    if !session.has_scope(AuthEnvironmentScope::AccessWrite) {
        let (required_scope, required_permission) =
            auth_scope_required_pair(AuthEnvironmentScope::AccessWrite);
        return auth_error_response(
            AuthError::InsufficientScope {
                required_scope,
                required_permission,
            },
            &headers,
            false,
        );
    }
    match state.auth.revoke_pairing_link(payload.id.as_str()).await {
        Ok(revoked) => Json(json!({ "revoked": revoked })).into_response(),
        Err(err) => auth_error_response(err, &headers, false),
    }
}

async fn handle_revoke_client(
    State(state): State<P4aHttpState>,
    headers: HeaderMap,
    uri: Uri,
    Json(payload): Json<AuthRevokeClientSessionInput>,
) -> Response {
    let full_url = build_request_url(&headers, &uri);
    let ctx = build_auth_context("POST", &full_url, &headers);
    let session = match state.auth.authenticate_http_request(&ctx).await {
        Ok(s) => s,
        Err(err) => return auth_error_response(err, &headers, false),
    };
    if !session.has_scope(AuthEnvironmentScope::AccessWrite) {
        let (required_scope, required_permission) =
            auth_scope_required_pair(AuthEnvironmentScope::AccessWrite);
        return auth_error_response(
            AuthError::InsufficientScope {
                required_scope,
                required_permission,
            },
            &headers,
            false,
        );
    }
    match state
        .auth
        .revoke_client_session(&session.session_id, payload.session_id.as_str())
        .await
    {
        Ok(revoked) => Json(json!({ "revoked": revoked })).into_response(),
        Err(err) => auth_error_response(err, &headers, false),
    }
}

async fn handle_revoke_other_clients(
    State(state): State<P4aHttpState>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let full_url = build_request_url(&headers, &uri);
    let ctx = build_auth_context("POST", &full_url, &headers);
    let session = match state.auth.authenticate_http_request(&ctx).await {
        Ok(s) => s,
        Err(err) => return auth_error_response(err, &headers, false),
    };
    if !session.has_scope(AuthEnvironmentScope::AccessWrite) {
        let (required_scope, required_permission) =
            auth_scope_required_pair(AuthEnvironmentScope::AccessWrite);
        return auth_error_response(
            AuthError::InsufficientScope {
                required_scope,
                required_permission,
            },
            &headers,
            false,
        );
    }
    match state.auth.revoke_other_sessions(&session.session_id).await {
        Ok(revoked_count) => Json(json!({ "revokedCount": revoked_count })).into_response(),
        Err(err) => auth_error_response(err, &headers, false),
    }
}

async fn handle_mcp_protected_resource(headers: HeaderMap) -> impl IntoResponse {
    let urls = McpOAuthUrls::from_origin(&request_origin(&headers));
    Json(protected_resource_metadata(&urls))
}

async fn handle_mcp_auth_server_metadata(headers: HeaderMap) -> impl IntoResponse {
    let urls = McpOAuthUrls::from_origin(&request_origin(&headers));
    Json(authorization_server_metadata(&urls))
}

async fn handle_mcp_register(
    State(state): State<P4aHttpState>,
    Json(payload): Json<AuthMcpClientRegistration>,
) -> Response {
    match state.auth.mcp_oauth().register(&payload) {
        Ok(registered) => (StatusCode::CREATED, Json(registered)).into_response(),
        Err(McpOAuthError::Registration { code, description }) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": code, "error_description": description })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_client_metadata", "error_description": err.to_string() })),
        )
            .into_response(),
    }
}

async fn handle_mcp_token(
    State(state): State<P4aHttpState>,
    headers: HeaderMap,
    Form(form): Form<AuthMcpTokenRequest>,
) -> Response {
    let urls = McpOAuthUrls::from_origin(&request_origin(&headers));
    let consumed = state.auth.mcp_oauth().consume_authorization_code(
        &urls,
        form.grant_type.as_deref().unwrap_or(""),
        form.code.as_deref().unwrap_or(""),
        form.code_verifier.as_deref().unwrap_or(""),
        form.redirect_uri.as_deref().unwrap_or(""),
        form.client_id.as_deref().unwrap_or(""),
        form.resource.as_deref(),
        state.auth.other_session_revocation_count(),
    );
    let (client_name, peer_link, access, epoch) = match consumed {
        Ok(v) => v,
        Err(McpOAuthError::Token { error, description }) => {
            return with_no_store_headers(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": error, "error_description": description })),
                )
                    .into_response(),
            );
        }
        Err(err) => {
            return with_no_store_headers(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_request", "error_description": err.to_string() })),
                )
                    .into_response(),
            );
        }
    };

    match state
        .auth
        .issue_mcp_client_session(client_name, access, peer_link, Some(epoch))
        .await
    {
        Ok(issued) => {
            let expires_in = ((issued.expires_at - chrono::Utc::now()).num_milliseconds() / 1000).max(0);
            let scope = encode_oauth_scopes(&issued.scopes);
            with_no_store_headers(
                Json(crate::auth::McpOAuthStore::token_result(
                    issued.token,
                    expires_in,
                    scope,
                ))
                .into_response(),
            )
        }
        Err(err) => with_no_store_headers(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_grant", "error_description": err.to_string() })),
            )
                .into_response(),
        ),
    }
}

async fn handle_mcp_revoke(
    State(state): State<P4aHttpState>,
    Form(form): Form<AuthMcpRevokeRequest>,
) -> Response {
    if let Some(token) = form.token.as_deref().filter(|t| !t.is_empty()) {
        let _ = state.auth.revoke_mcp_client_token(token).await;
    }
    StatusCode::OK.into_response()
}

async fn handle_attachment_upload(
    State(state): State<P4aHttpState>,
    AxumPath(token): AxumPath<String>,
    body: Bytes,
) -> Response {
    let claims = match state.assets.validate_attachment_upload_token(&token) {
        Ok(c) => c,
        Err(_) => return (StatusCode::UNAUTHORIZED, "Invalid upload token.").into_response(),
    };
    static DECODERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = if claims.upload_type == "normalized-image" {
        let Ok(permit) = DECODERS.try_acquire() else {
            return (StatusCode::SERVICE_UNAVAILABLE, "JPEG XL decoder is busy.").into_response();
        };
        Some(permit)
    } else {
        None
    };
    let stored = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let size = state.assets.store_attachment_upload(&claims, &body)?;
        Ok::<_, AssetError>((claims, size))
    })
    .await;
    match stored {
        Ok(Ok((claims, size))) if claims.upload_type == "normalized-image" => {
            Json(json!({"attachment": {
                "type": "image", "id": claims.attachment_id, "name": claims.name,
                "mimeType": "image/png", "sizeBytes": size
            }})).into_response()
        }
        Ok(Ok(_)) => StatusCode::NO_CONTENT.into_response(),
        Ok(Err(AssetError::InvalidRequest(msg))) => (StatusCode::BAD_REQUEST, msg).into_response(),
        Ok(Err(AssetError::ImageTooLarge)) => StatusCode::PAYLOAD_TOO_LARGE.into_response(),
        _ => (StatusCode::INTERNAL_SERVER_ERROR, "Upload failed.").into_response(),
    }
}

async fn handle_asset_get(
    State(state): State<P4aHttpState>,
    method: Method,
    headers: HeaderMap,
    AxumPath((ticket, _file)): AxumPath<(String, String)>,
) -> Response {
    let (claims, file_path) = match state.assets.resolve_signed_asset(&ticket) {
        Ok(res) => res,
        Err(AssetError::InvalidToken) => {
            return (StatusCode::UNAUTHORIZED, "Invalid asset ticket.").into_response();
        }
        Err(_) => return (StatusCode::NOT_FOUND, "Asset not found.").into_response(),
    };
    let range = header_str(&headers, "range");
    state
        .assets
        .serve_asset_file(&claims, &file_path, &method, range)
}

async fn handle_static_fallback(
    State(state): State<P4aHttpState>,
    method: Method,
    uri: Uri,
) -> Response {
    state.assets.serve_static(uri.path(), &method)
}

async fn handle_ws_upgrade(
    State(state): State<P4aHttpState>,
    headers: HeaderMap,
    uri: Uri,
    Query(query): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    let protocol_ok = query
        .get("orchestrationProtocol")
        .map(String::as_str)
        == Some(PROTOCOL_VERSION_TEXT)
        || header_str(&headers, PROTOCOL_HEADER) == Some(PROTOCOL_VERSION_TEXT);
    if !protocol_ok {
        return (
            StatusCode::UPGRADE_REQUIRED,
            Json(json!({
                "code": "orchestration_protocol_incompatible",
                "message": format!("Update this client to one that supports orchestration protocol {PROTOCOL_VERSION}."),
                "orchestrationProtocolVersion": PROTOCOL_VERSION,
            })),
        )
            .into_response();
    }

    let full_url = build_request_url(&headers, &uri);
    let ctx = build_auth_context("GET", &full_url, &headers);
    let ws_ticket = query.get("wsTicket").map(String::as_str);
    let query_dpop = query.get("dpop").map(String::as_str);

    let session = match state
        .auth
        .authenticate_websocket_upgrade(&ctx, AuthWebSocketTicketUse::Rpc, ws_ticket, query_dpop)
        .await
    {
        Ok(s) => s,
        Err(err) => return auth_error_response(err, &headers, false),
    };

    let _ = state.auth.mark_session_connected(&session.session_id).await;
    let assets = Arc::clone(&state.assets);
    ws.on_upgrade(move |socket| serve_p4a_ws_rpc(socket, session, assets))
}

#[derive(Deserialize)]
struct RpcClientRequestFrame {
    #[serde(rename = "_tag")]
    frame_tag: String,
    #[serde(default)]
    id: Option<Value>,
    #[serde(default)]
    tag: Option<String>,
    #[serde(default)]
    payload: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateUploadUrlPayload {
    #[serde(rename = "type", default)]
    upload_type: Option<String>,
    name: String,
    mime_type: String,
    size_bytes: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateAssetUrlPayload {
    resource: AssetResourceInput,
}

#[derive(Deserialize)]
#[serde(tag = "_tag", rename_all = "camelCase")]
enum AssetResourceInput {
    #[serde(rename = "attachment", rename_all = "camelCase")]
    Attachment {
        attachment_id: String,
        #[serde(default)]
        disposition: Option<String>,
        #[serde(default)]
        file_name: Option<String>,
        #[serde(default)]
        mime_type: Option<String>,
        #[serde(default)]
        render_intent: Option<String>,
        #[serde(default)]
        mcp_app_document_id: Option<String>,
    },
}

/// Minimal P4A WebSocket RPC dispatcher handling scope-checked `attachments.createUploadUrl`
/// and `assets.createUrl` (plus Ping/Pong) required by the Wave 3 P4A Parity Checkpoint.
/// Full orchestration/provider/P5 RPC wiring belongs to Subsystem Integration 3 (`ws.rs`).
async fn serve_p4a_ws_rpc(
    mut socket: WebSocket,
    session: crate::auth::AuthenticatedSession,
    assets: Arc<AssetService>,
) {
    while let Some(Ok(msg)) = socket.recv().await {
        let text = match msg {
            Message::Text(t) => t,
            Message::Binary(b) => match String::from_utf8(b.to_vec()) {
                Ok(s) => s.into(),
                Err(_) => continue,
            },
            Message::Ping(p) => {
                let _ = socket.send(Message::Pong(p)).await;
                continue;
            }
            Message::Close(_) => break,
            Message::Pong(_) => continue,
        };

        let Ok(frame) = serde_json::from_str::<RpcClientRequestFrame>(&text) else {
            continue;
        };

        match frame.frame_tag.as_str() {
            "Ping" => {
                let _ = socket.send(Message::Text(r#"{"_tag":"Pong"}"#.into())).await;
            }
            "Request" => {
                let req_id = frame.id.unwrap_or(Value::Null);
                let method = frame.tag.as_deref().unwrap_or("");
                let payload = frame.payload.unwrap_or(Value::Null);
                let reply = dispatch_p4a_rpc(req_id, method, payload, &session, &assets);
                if socket
                    .send(Message::Text(reply.to_string().into()))
                    .await
                    .is_err()
                {
                    break;
                }
            }
            _ => {}
        }
    }
}

fn dispatch_p4a_rpc(
    request_id: Value,
    method: &str,
    payload: Value,
    session: &crate::auth::AuthenticatedSession,
    assets: &AssetService,
) -> Value {
    match method {
        WS_METHOD_ATTACHMENTS_CREATE_UPLOAD_URL => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationOperate) {
                return rpc_auth_denied(request_id, AuthEnvironmentScope::OrchestrationOperate);
            }
            let input: CreateUploadUrlPayload = match serde_json::from_value(payload) {
                Ok(v) => v,
                Err(e) => return rpc_fail(request_id, "AttachmentUploadError", &e.to_string()),
            };
            match assets.issue_attachment_upload_url(
                input.upload_type.as_deref(),
                &input.name,
                &input.mime_type,
                input.size_bytes,
            ) {
                Ok(issued) => match serde_json::to_value(issued) {
                    Ok(val) => rpc_success(request_id, val),
                    Err(e) => rpc_fail(request_id, "AttachmentUploadError", &e.to_string()),
                },
                Err(e) => rpc_fail(request_id, "AttachmentUploadError", &e.to_string()),
            }
        }
        WS_METHOD_ASSETS_CREATE_URL => {
            if !session.has_scope(AuthEnvironmentScope::OrchestrationRead) {
                return rpc_auth_denied(request_id, AuthEnvironmentScope::OrchestrationRead);
            }
            let input: CreateAssetUrlPayload = match serde_json::from_value(payload) {
                Ok(v) => v,
                Err(e) => return rpc_fail(request_id, "AssetUrlError", &e.to_string()),
            };
            match input.resource {
                AssetResourceInput::Attachment {
                    attachment_id,
                    disposition,
                    file_name,
                    mime_type,
                    render_intent,
                    mcp_app_document_id,
                } => match assets.issue_attachment_asset_url_with_intent(
                    &attachment_id,
                    file_name.as_deref(),
                    mime_type.as_deref(),
                    disposition.as_deref(),
                    render_intent.as_deref(),
                    mcp_app_document_id.as_deref(),
                ) {
                    Ok(issued) => match serde_json::to_value(issued) {
                        Ok(val) => rpc_success(request_id, val),
                        Err(e) => rpc_fail(request_id, "AssetUrlError", &e.to_string()),
                    },
                    Err(e) => rpc_fail(request_id, "AssetAttachmentNotFoundError", &e.to_string()),
                },
            }
        }
        other => rpc_fail(
            request_id,
            "RpcMethodNotImplemented",
            &format!("Method `{other}` is outside P4A scope"),
        ),
    }
}

fn rpc_success(request_id: Value, value: Value) -> Value {
    json!({
        "_tag": "Exit",
        "requestId": request_id,
        "exit": {
            "_tag": "Success",
            "value": value,
        }
    })
}

fn rpc_auth_denied(request_id: Value, required: AuthEnvironmentScope) -> Value {
    let (required_scope, required_permission) = auth_scope_required_pair(required);
    let scope_str = scope_to_str(required_scope);
    let perm_str = scope_to_str(required_permission);
    json!({
        "_tag": "Exit",
        "requestId": request_id,
        "exit": {
            "_tag": "Failure",
            "cause": [
                {
                    "_tag": "Fail",
                    "error": {
                        "_tag": "EnvironmentAuthorizationError",
                        "message": format!("The authenticated token is missing required scope: {scope_str}."),
                        "requiredScope": scope_str,
                        "requiredPermission": perm_str,
                    }
                }
            ]
        }
    })
}

fn rpc_fail(request_id: Value, tag: &str, message: &str) -> Value {
    json!({
        "_tag": "Exit",
        "requestId": request_id,
        "exit": {
            "_tag": "Failure",
            "cause": [
                {
                    "_tag": "Fail",
                    "error": {
                        "_tag": tag,
                        "message": message,
                    }
                }
            ]
        }
    })
}

/// Helper to read or atomically persist `<stateDir>/environment-id` with `0600` mode.
pub fn load_or_create_environment_id(state_dir: &std::path::Path) -> std::io::Result<String> {
    let path = state_dir.join("environment-id");
    if let Ok(raw) = std::fs::read_to_string(&path) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }
    std::fs::create_dir_all(state_dir)?;
    let generated = uuid::Uuid::new_v4().to_string();
    let tmp = state_dir.join(format!(".environment-id-{}.tmp", uuid::Uuid::new_v4()));
    {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        writeln!(file, "{generated}")?;
        file.sync_all()?;
    }
    let _ = std::fs::hard_link(&tmp, &path);
    let _ = std::fs::remove_file(&tmp);
    let winner = std::fs::read_to_string(&path)?;
    Ok(winner.trim().to_string())
}

/// Optional server header hint kept unused unless caller configures keep-alive parity headers.
#[derive(Clone, Debug, Default, Serialize)]
pub struct P4aServeConfig {
    pub host: String,
    pub port: u16,
    pub base_dir: std::path::PathBuf,
    pub server_version: String,
    pub private_network_only: bool,
    pub static_dir: Option<std::path::PathBuf>,
}

#[allow(dead_code)]
const _UNUSED_HEADER_NAME_GUARD: HeaderName = HeaderName::from_static("x-canicode-p4a");

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::{AuthServiceConfig, ServerMode, ServerSecretStore};
    use crate::storage::{Storage, StorageConfig};
    use axum::http::header::{ACCEPT_ENCODING, CONTENT_LENGTH};
    use axum::http::Request;
    use http_body_util::BodyExt;
    use tempfile::TempDir;
    use tower::ServiceExt;

    fn test_router() -> (TempDir, Router) {
        let dir = TempDir::new().unwrap();
        let state_dir = dir.path().join("userdata");
        std::fs::create_dir_all(&state_dir).unwrap();
        let storage = Storage::open(StorageConfig::file(state_dir.join("statev2.sqlite"))).unwrap();
        let secrets = Arc::new(ServerSecretStore::new(state_dir.join("secrets")).unwrap());
        let env_id = load_or_create_environment_id(&state_dir).unwrap();
        let auth = Arc::new(
            AuthService::new(
                storage,
                Arc::clone(&secrets),
                AuthServiceConfig {
                    mode: ServerMode::Web,
                    host: Some("127.0.0.1".into()),
                    port: 3773,
                    state_dir: state_dir.clone(),
                    environment_id: env_id.clone(),
                    development: false,
                    extra_trusted_origins: vec![],
                },
            )
            .unwrap(),
        );
        let assets =
            Arc::new(AssetService::new(secrets, state_dir.join("attachments"), None).unwrap());
        let descriptor = Arc::new(build_environment_descriptor(
            env_id,
            "atlas".into(),
            "0.1.13".into(),
        ));
        let router = build_p4a_router(P4aHttpState {
            auth,
            assets,
            descriptor,
        });
        (dir, router)
    }

    #[tokio::test]
    async fn preflight_and_close_follow_the_request_origin_and_connection() {
        let (_dir, router) = test_router();
        for origin in ["tauri://localhost", "https://example.org"] {
            let resp = router
                .clone()
                .oneshot(
                    Request::builder()
                        .method(Method::OPTIONS)
                        .uri(ROUTE_AUTH_BROWSER_SESSION)
                        .header(ORIGIN, origin)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            let headers = resp.headers();
            assert_eq!(resp.status(), StatusCode::NO_CONTENT);
            assert_eq!(headers[VARY], "Origin");
            assert_eq!(
                headers[ACCESS_CONTROL_ALLOW_HEADERS],
                "authorization,b3,traceparent,content-type,dpop,x-t3-orchestration-protocol"
            );
            if origin == "tauri://localhost" {
                assert_eq!(headers[ACCESS_CONTROL_ALLOW_ORIGIN], origin);
                assert_eq!(headers[ACCESS_CONTROL_ALLOW_CREDENTIALS], "true");
            } else {
                assert_eq!(headers[ACCESS_CONTROL_ALLOW_ORIGIN], "*");
                assert!(!headers.contains_key(ACCESS_CONTROL_ALLOW_CREDENTIALS));
            }
        }
        let resp = router
            .oneshot(
                Request::builder()
                    .uri(ROUTE_ENVIRONMENT_DESCRIPTOR)
                    .header(CONNECTION, "Close")
                    .header(ACCEPT_ENCODING, "gzip")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.headers()[CONNECTION], "close");
        assert!(!resp.headers().contains_key(HEADER_KEEP_ALIVE));
        assert_eq!(resp.headers()[CONTENT_ENCODING], "gzip");
        assert_eq!(resp.headers()[VARY], "Accept-Encoding, Origin");
        let length = resp.headers()[CONTENT_LENGTH].to_str().unwrap().parse::<usize>().unwrap();
        let compressed = resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(length, compressed.len());
        let decoder = flate2::read::GzDecoder::new(compressed.as_ref());
        let descriptor: Value = serde_json::from_reader(decoder).unwrap();
        assert_eq!(descriptor["orchestrationProtocolVersion"], 2);
    }

    #[tokio::test]
    async fn invalid_browser_session_body_is_not_an_axum_rejection_message() {
        let (_dir, router) = test_router();
        for (mime, body, status, expected) in [
            (None, "", 400, ""),
            (Some("application/json"), "{}", 400, ""),
            (Some("application/json"), "{", 400, ""),
            (
                Some("text/plain"),
                "{}",
                415,
                "Unsupported content-type: text/plain",
            ),
        ] {
            let mut req = Request::post(ROUTE_AUTH_BROWSER_SESSION).header(ACCEPT_ENCODING, "gzip");
            if let Some(mime) = mime {
                req = req.header(CONTENT_TYPE, mime);
            }
            let resp = router
                .clone()
                .oneshot(req.body(Body::from(body)).unwrap())
                .await
                .unwrap();
            assert_eq!(resp.status().as_u16(), status);
            assert!(!resp.headers().contains_key(CONTENT_ENCODING));
            if status == 400 {
                assert!(!resp.headers().contains_key(CONTENT_TYPE));
                assert_eq!(resp.headers()[VARY], "Origin");
            } else {
                assert_eq!(resp.headers()[CONTENT_TYPE], "text/plain");
            }
            assert_eq!(
                resp.into_body().collect().await.unwrap().to_bytes(),
                expected
            );
        }
    }

    #[tokio::test]
    async fn descriptor_and_auth_error_headers_and_trace_ids_match_bridge() {
        let (_dir, router) = test_router();

        let desc = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(ROUTE_ENVIRONMENT_DESCRIPTOR)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(desc.status(), StatusCode::OK);
        assert_eq!(desc.headers().get(CONNECTION).unwrap(), "keep-alive");
        assert_eq!(desc.headers().get("keep-alive").unwrap(), "timeout=95");
        assert_eq!(
            desc.headers().get(VARY).unwrap(),
            "Accept-Encoding, Origin"
        );
        assert_eq!(
            desc.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).unwrap(),
            "*"
        );
        assert!(desc.headers().get(DATE).is_some());

        let consumed = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(ROUTE_AUTH_BROWSER_SESSION)
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"credential":"INVALID00000"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(consumed.status(), StatusCode::UNAUTHORIZED);
        let consumed_body: Value = serde_json::from_slice(
            &consumed.into_body().collect().await.unwrap().to_bytes(),
        )
        .unwrap();
        assert_eq!(consumed_body["traceId"], "noop");

        let missing = router
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(ROUTE_AUTH_WEBSOCKET_TICKET)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(missing.status(), StatusCode::UNAUTHORIZED);
        let missing_body: Value = serde_json::from_slice(
            &missing.into_body().collect().await.unwrap().to_bytes(),
        )
        .unwrap();
        assert_eq!(missing_body["traceId"], "unavailable");
    }
}
