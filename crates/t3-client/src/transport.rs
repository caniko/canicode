use std::future::Future;

use canicode_protocol::environment::{
    ROUTE_AUTH_WEBSOCKET_TICKET, ROUTE_AUTH_WEBSOCKET_TICKET_FOR,
};
use canicode_protocol::wire::{
    CLIENT_CAPABILITIES_QUERY_PARAM, ClientCapabilities, PROTOCOL_QUERY_PARAM, PROTOCOL_VERSION,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use url::Url;

/// Platform-appropriate boxed future: `Send` on native targets, `!Send` on Wasm.
#[cfg(not(target_family = "wasm"))]
pub type PlatformFuture<'a, T> = futures_util::future::BoxFuture<'a, T>;

/// Platform-appropriate boxed future: `Send` on native targets, `!Send` on Wasm.
#[cfg(target_family = "wasm")]
pub type PlatformFuture<'a, T> = futures_util::future::LocalBoxFuture<'a, T>;

/// Marker supertrait requiring `Send` on native targets and unconstrained on single-threaded Wasm.
#[cfg(not(target_family = "wasm"))]
pub trait PlatformSend: Send {}
#[cfg(not(target_family = "wasm"))]
impl<T: Send + ?Sized> PlatformSend for T {}

/// Marker supertrait requiring `Send` on native targets and unconstrained on single-threaded Wasm.
#[cfg(target_family = "wasm")]
pub trait PlatformSend {}
#[cfg(target_family = "wasm")]
impl<T: ?Sized> PlatformSend for T {}

/// Marker supertrait requiring `Send + Sync` on native targets and unconstrained on Wasm.
#[cfg(not(target_family = "wasm"))]
pub trait PlatformSendSync: Send + Sync {}
#[cfg(not(target_family = "wasm"))]
impl<T: Send + Sync + ?Sized> PlatformSendSync for T {}

/// Marker supertrait requiring `Send + Sync` on native targets and unconstrained on Wasm.
#[cfg(target_family = "wasm")]
pub trait PlatformSendSync {}
#[cfg(target_family = "wasm")]
impl<T: ?Sized> PlatformSendSync for T {}

/// Boxes a future into [`PlatformFuture`] without `unsafe impl Send`.
#[cfg(not(target_family = "wasm"))]
pub fn boxed_platform_future<'a, F, T>(future: F) -> PlatformFuture<'a, T>
where
    F: Future<Output = T> + Send + 'a,
{
    Box::pin(future)
}

/// Boxes a future into [`PlatformFuture`] without `unsafe impl Send`.
#[cfg(target_family = "wasm")]
pub fn boxed_platform_future<'a, F, T>(future: F) -> PlatformFuture<'a, T>
where
    F: Future<Output = T> + 'a,
{
    Box::pin(future)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum HttpMethod {
    Get,
    Post,
    Put,
    Patch,
    Delete,
    Head,
}

impl HttpMethod {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Get => "GET",
            Self::Post => "POST",
            Self::Put => "PUT",
            Self::Patch => "PATCH",
            Self::Delete => "DELETE",
            Self::Head => "HEAD",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HttpRequest {
    pub method: HttpMethod,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    pub include_credentials: bool,
    pub timeout_ms: Option<u64>,
}

impl HttpRequest {
    pub fn get(url: impl Into<String>) -> Self {
        Self {
            method: HttpMethod::Get,
            url: url.into(),
            headers: Vec::new(),
            body: None,
            include_credentials: true,
            timeout_ms: None,
        }
    }

    pub fn post_json(url: impl Into<String>, body: Vec<u8>) -> Self {
        Self {
            method: HttpMethod::Post,
            url: url.into(),
            headers: vec![("content-type".to_owned(), "application/json".to_owned())],
            body: Some(body),
            include_credentials: true,
            timeout_ms: None,
        }
    }

    pub fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }

    pub fn with_timeout_ms(mut self, timeout_ms: u64) -> Self {
        self.timeout_ms = Some(timeout_ms);
        self
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    pub fn text(&self) -> Result<String, std::string::FromUtf8Error> {
        String::from_utf8(self.body.clone())
    }

    pub fn json<T: serde::de::DeserializeOwned>(&self) -> Result<T, serde_json::Error> {
        serde_json::from_slice(&self.body)
    }
}

/// Query parameter read by the server's WebSocket upgrade authenticator (`EnvironmentAuth.ts`).
pub const WEBSOCKET_TICKET_QUERY_PARAM: &str = "wsTicket";

/// Purpose scope for WebSocket authentication tickets (`/api/auth/websocket-ticket/:use`),
/// matching `packages/contracts/src/auth.ts:AuthWebSocketTicketUse`.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum WebSocketPurpose {
    Rpc,
    Media,
    Custom(String),
}

impl WebSocketPurpose {
    pub fn as_segment(&self) -> &str {
        match self {
            Self::Rpc => "rpc",
            Self::Media => "media",
            Self::Custom(segment) => segment.as_str(),
        }
    }

    pub fn ticket_endpoint_path(&self) -> String {
        let segment = self.as_segment().trim();
        if segment.is_empty() {
            ROUTE_AUTH_WEBSOCKET_TICKET.to_owned()
        } else {
            ROUTE_AUTH_WEBSOCKET_TICKET_FOR.replace(":use", segment)
        }
    }
}

/// JSON body returned by `/api/auth/websocket-ticket` and `/api/auth/websocket-ticket/:use`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSocketTicketResponse {
    pub ticket: String,
    #[serde(default)]
    pub expires_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WebSocketConnectRequest {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub subprotocols: Vec<String>,
    pub purpose: Option<WebSocketPurpose>,
    pub ticket: Option<String>,
    pub protocol_version: Option<u64>,
    pub client_capabilities: Option<ClientCapabilities>,
}

impl WebSocketConnectRequest {
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            headers: Vec::new(),
            subprotocols: Vec::new(),
            purpose: None,
            ticket: None,
            protocol_version: Some(PROTOCOL_VERSION),
            client_capabilities: Some(ClientCapabilities::all()),
        }
    }

    pub fn with_purpose(mut self, purpose: WebSocketPurpose) -> Self {
        self.purpose = Some(purpose);
        self
    }

    pub fn with_ticket(mut self, ticket: impl Into<String>) -> Self {
        self.ticket = Some(ticket.into());
        self
    }

    pub fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }

    /// Resolves the final WebSocket URL with protocol version, capability tokens, and optional ticket.
    pub fn resolve_connect_url(
        &self,
        base_origin: Option<&str>,
        ticket_override: Option<&str>,
    ) -> Result<Url, TransportError> {
        let mut parsed = parse_url_with_optional_base(&self.url, base_origin)?;
        match parsed.scheme() {
            "http" => {
                parsed
                    .set_scheme("ws")
                    .map_err(|_| TransportError::InvalidUrl(self.url.clone()))?;
            }
            "https" => {
                parsed
                    .set_scheme("wss")
                    .map_err(|_| TransportError::InvalidUrl(self.url.clone()))?;
            }
            "ws" | "wss" => {}
            other => {
                return Err(TransportError::InvalidUrl(format!(
                    "unsupported WebSocket scheme `{other}`"
                )));
            }
        }

        let existing_pairs: Vec<(String, String)> = parsed
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        let has_override_ticket = ticket_override.is_some_and(|ticket| !ticket.is_empty());
        if has_override_ticket {
            let mut pairs = parsed.query_pairs_mut();
            pairs.clear();
            for (k, v) in &existing_pairs {
                if k != WEBSOCKET_TICKET_QUERY_PARAM {
                    pairs.append_pair(k, v);
                }
            }
        }
        let existing_keys: Vec<String> = parsed
            .query_pairs()
            .map(|(k, _)| k.into_owned())
            .collect();
        {
            let mut pairs = parsed.query_pairs_mut();
            if let Some(version) = self.protocol_version
                && !existing_keys.iter().any(|k| k == PROTOCOL_QUERY_PARAM)
            {
                pairs.append_pair(PROTOCOL_QUERY_PARAM, &version.to_string());
            }
            if let Some(caps) = self.client_capabilities {
                let encoded = caps.to_query_param();
                if !encoded.is_empty()
                    && !existing_keys
                        .iter()
                        .any(|k| k == CLIENT_CAPABILITIES_QUERY_PARAM)
                {
                    pairs.append_pair(CLIENT_CAPABILITIES_QUERY_PARAM, &encoded);
                }
            }
            let effective_ticket = if has_override_ticket {
                ticket_override
            } else {
                self.ticket.as_deref()
            };
            if let Some(ticket) = effective_ticket
                && !ticket.is_empty()
                && (has_override_ticket
                    || !existing_keys.iter().any(|k| k == WEBSOCKET_TICKET_QUERY_PARAM))
            {
                pairs.append_pair(WEBSOCKET_TICKET_QUERY_PARAM, ticket);
            }
        }
        Ok(parsed)
    }

    /// Derives the HTTP(S) URL for acquiring a WebSocket purpose ticket from the target origin.
    pub fn ticket_url(&self, base_origin: Option<&str>) -> Result<Option<Url>, TransportError> {
        let Some(purpose) = &self.purpose else {
            return Ok(None);
        };
        let ws_url = parse_url_with_optional_base(&self.url, base_origin)?;
        let http_scheme = match ws_url.scheme() {
            "ws" | "http" => "http",
            "wss" | "https" => "https",
            other => {
                return Err(TransportError::InvalidUrl(format!(
                    "unsupported ticket origin scheme `{other}`"
                )));
            }
        };
        let host = ws_url
            .host_str()
            .ok_or_else(|| TransportError::InvalidUrl(self.url.clone()))?;
        let mut origin = format!("{http_scheme}://{host}");
        if let Some(port) = ws_url.port() {
            origin.push(':');
            origin.push_str(&port.to_string());
        }
        let base = Url::parse(&origin).map_err(|e| TransportError::InvalidUrl(e.to_string()))?;
        base.join(&purpose.ticket_endpoint_path())
            .map(Some)
            .map_err(|e| TransportError::InvalidUrl(e.to_string()))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WebSocketCloseFrame {
    pub code: u16,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WebSocketMessage {
    Text(String),
    Binary(Vec<u8>),
    Close(Option<WebSocketCloseFrame>),
}

#[derive(Debug, Error)]
pub enum TransportError {
    #[error("invalid URL: {0}")]
    InvalidUrl(String),
    #[error("cross-origin request rejected: origin `{origin}` cannot access `{target}`")]
    CrossOriginRejected { origin: String, target: String },
    #[error("HTTP transport failed: {0}")]
    Http(String),
    #[error("WebSocket transport failed: {0}")]
    WebSocket(String),
    #[error("WebSocket ticket acquisition failed: {0}")]
    TicketAcquisition(String),
    #[error("transport request timed out")]
    Timeout,
    #[error("WebSocket stream is closed")]
    Closed,
    #[error("protocol error: {0}")]
    Protocol(String),
}

/// Platform-neutral bidirectional WebSocket stream.
pub trait WebSocketStream: PlatformSend {
    fn send<'a>(&'a mut self, message: WebSocketMessage) -> PlatformFuture<'a, Result<(), TransportError>>;

    fn recv<'a>(&'a mut self) -> PlatformFuture<'a, Option<Result<WebSocketMessage, TransportError>>>;

    fn close<'a>(
        &'a mut self,
        frame: Option<WebSocketCloseFrame>,
    ) -> PlatformFuture<'a, Result<(), TransportError>>;
}

/// Platform transport boundary implemented natively (`reqwest`/`tokio-tungstenite`) and on Wasm
/// (`fetch` + `web_sys::WebSocket` with same-origin enforcement and purpose tickets).
pub trait Transport: PlatformSendSync {
    fn http_request<'a>(
        &'a self,
        request: HttpRequest,
    ) -> PlatformFuture<'a, Result<HttpResponse, TransportError>>;

    fn open_websocket<'a>(
        &'a self,
        request: WebSocketConnectRequest,
    ) -> PlatformFuture<'a, Result<Box<dyn WebSocketStream>, TransportError>>;
}

pub(crate) fn parse_url_with_optional_base(
    raw: &str,
    base_origin: Option<&str>,
) -> Result<Url, TransportError> {
    if let Ok(url) = Url::parse(raw) {
        return Ok(url);
    }
    let Some(base_str) = base_origin else {
        return Err(TransportError::InvalidUrl(raw.to_owned()));
    };
    let base = Url::parse(base_str).map_err(|e| TransportError::InvalidUrl(e.to_string()))?;
    base.join(raw)
        .map_err(|e| TransportError::InvalidUrl(e.to_string()))
}

/// Verifies that `target` resolves to the exact same origin (scheme equivalence + host + port) as `origin`.
pub fn ensure_same_origin(origin: &str, target: &str) -> Result<Url, TransportError> {
    let origin_url =
        Url::parse(origin).map_err(|e| TransportError::InvalidUrl(e.to_string()))?;
    let target_url = parse_url_with_optional_base(target, Some(origin))?;

    let scheme_matches = matches!(
        (origin_url.scheme(), target_url.scheme()),
        ("http", "http" | "ws") | ("https", "https" | "wss") | ("ws", "ws" | "http") | ("wss", "wss" | "https")
    );
    let host_matches = origin_url.host_str() == target_url.host_str();
    let port_matches = origin_url.port_or_known_default() == target_url.port_or_known_default();

    if !scheme_matches || !host_matches || !port_matches {
        return Err(TransportError::CrossOriginRejected {
            origin: origin_url.origin().ascii_serialization(),
            target: target_url.to_string(),
        });
    }
    Ok(target_url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_origin_allows_relative_and_matching_ws_and_rejects_foreign_hosts() {
        let rel = ensure_same_origin("https://app.example.test:8443", "/api/auth/session")
            .expect("relative URL must resolve to same origin");
        assert_eq!(rel.as_str(), "https://app.example.test:8443/api/auth/session");

        let ws = ensure_same_origin("https://app.example.test:8443", "wss://app.example.test:8443/ws")
            .expect("matching wss origin must be allowed");
        assert_eq!(ws.as_str(), "wss://app.example.test:8443/ws");

        let err = ensure_same_origin("https://app.example.test:8443", "https://evil.example.test/api")
            .expect_err("foreign host must be rejected");
        assert!(matches!(err, TransportError::CrossOriginRejected { .. }));

        let downgrade = ensure_same_origin("https://app.example.test", "ws://app.example.test/ws")
            .expect_err("scheme downgrade from https to ws must be rejected");
        assert!(matches!(downgrade, TransportError::CrossOriginRejected { .. }));

        let proto_rel = ensure_same_origin("https://app.example.test", "//evil.example.test/ws")
            .expect_err("protocol-relative foreign host must be rejected");
        assert!(matches!(proto_rel, TransportError::CrossOriginRejected { .. }));

        let default_port =
            ensure_same_origin("https://app.example.test", "https://app.example.test:443/api")
                .expect("explicit default port must match implicit default port");
        assert_eq!(default_port.path(), "/api");
    }

    #[test]
    fn websocket_connect_url_includes_protocol_capabilities_and_ticket() {
        let req = WebSocketConnectRequest::new("/ws").with_purpose(WebSocketPurpose::Rpc);
        let ticket_url = req
            .ticket_url(Some("http://127.0.0.1:3773"))
            .expect("ticket URL resolves")
            .expect("purpose produces ticket URL");
        assert_eq!(
            ticket_url.as_str(),
            "http://127.0.0.1:3773/api/auth/websocket-ticket/rpc"
        );

        let media_req = WebSocketConnectRequest::new("/api/speech/stream")
            .with_purpose(WebSocketPurpose::Media);
        let media_ticket_url = media_req
            .ticket_url(Some("http://127.0.0.1:3773"))
            .expect("media ticket URL resolves")
            .expect("media purpose produces ticket URL");
        assert_eq!(
            media_ticket_url.as_str(),
            "http://127.0.0.1:3773/api/auth/websocket-ticket/media"
        );

        let ws_url = req
            .resolve_connect_url(Some("http://127.0.0.1:3773"), Some("tk-123"))
            .expect("ws URL resolves");
        assert_eq!(ws_url.scheme(), "ws");
        let pairs: Vec<(String, String)> = ws_url
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        assert!(pairs.contains(&(PROTOCOL_QUERY_PARAM.to_owned(), "2".to_owned())));
        assert!(pairs.contains(&(WEBSOCKET_TICKET_QUERY_PARAM.to_owned(), "tk-123".to_owned())));
        assert!(pairs.iter().any(|(k, _)| k == CLIENT_CAPABILITIES_QUERY_PARAM));

        // Fresh ticket_override must replace any stale wsTicket already present on the URL.
        let reconnect_req =
            WebSocketConnectRequest::new("/ws?wsTicket=expired&channel=vt").with_purpose(WebSocketPurpose::Rpc);
        let reconnect_url = reconnect_req
            .resolve_connect_url(Some("http://127.0.0.1:3773"), Some("fresh-ticket"))
            .expect("reconnect URL resolves");
        let reconnect_tickets: Vec<String> = reconnect_url
            .query_pairs()
            .filter(|(k, _)| k == WEBSOCKET_TICKET_QUERY_PARAM)
            .map(|(_, v)| v.into_owned())
            .collect();
        assert_eq!(reconnect_tickets, vec!["fresh-ticket".to_owned()]);
        assert!(
            reconnect_url
                .query_pairs()
                .any(|(k, v)| k == "channel" && v == "vt")
        );
    }
}
