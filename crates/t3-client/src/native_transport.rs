use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message as TungsteniteMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::CloseFrame as TungsteniteCloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream as TungsteniteStream, connect_async};

use crate::transport::{
    HttpMethod, HttpRequest, HttpResponse, PlatformFuture, Transport, TransportError,
    WebSocketCloseFrame, WebSocketConnectRequest, WebSocketMessage, WebSocketStream,
    WebSocketTicketResponse, boxed_platform_future,
};

/// Native transport backed by `reqwest` (rustls) and `tokio-tungstenite` (rustls-webpki-roots).
#[derive(Clone, Debug)]
pub struct NativeTransport {
    client: reqwest::Client,
    base_origin: Option<String>,
}

impl NativeTransport {
    pub fn new() -> Result<Self, TransportError> {
        let client = reqwest::Client::builder()
            .use_rustls_tls()
            .build()
            .map_err(|e| TransportError::Http(e.to_string()))?;
        Ok(Self {
            client,
            base_origin: None,
        })
    }

    pub fn with_base_origin(mut self, base_origin: impl Into<String>) -> Self {
        self.base_origin = Some(base_origin.into());
        self
    }

    pub fn from_client(client: reqwest::Client, base_origin: Option<String>) -> Self {
        Self {
            client,
            base_origin,
        }
    }

    async fn execute_http(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let resolved_url =
            crate::transport::parse_url_with_optional_base(&request.url, self.base_origin.as_deref())?;
        let method = match request.method {
            HttpMethod::Get => reqwest::Method::GET,
            HttpMethod::Post => reqwest::Method::POST,
            HttpMethod::Put => reqwest::Method::PUT,
            HttpMethod::Patch => reqwest::Method::PATCH,
            HttpMethod::Delete => reqwest::Method::DELETE,
            HttpMethod::Head => reqwest::Method::HEAD,
        };

        let mut builder = self.client.request(method, resolved_url);
        for (name, value) in &request.headers {
            builder = builder.header(name, value);
        }
        if let Some(body) = request.body {
            builder = builder.body(body);
        }
        if let Some(timeout_ms) = request.timeout_ms {
            builder = builder.timeout(Duration::from_millis(timeout_ms));
        }

        let response = builder.send().await.map_err(|err| {
            if err.is_timeout() {
                TransportError::Timeout
            } else {
                TransportError::Http(err.to_string())
            }
        })?;

        let status = response.status().as_u16();
        let headers = response
            .headers()
            .iter()
            .filter_map(|(k, v)| {
                v.to_str()
                    .ok()
                    .map(|val| (k.as_str().to_owned(), val.to_owned()))
            })
            .collect();
        let body = response
            .bytes()
            .await
            .map_err(|e| TransportError::Http(e.to_string()))?
            .to_vec();

        Ok(HttpResponse {
            status,
            headers,
            body,
        })
    }

    async fn acquire_ws_ticket(
        &self,
        request: &WebSocketConnectRequest,
    ) -> Result<Option<String>, TransportError> {
        if request.ticket.is_some() {
            return Ok(request.ticket.clone());
        }
        let Some(ticket_url) = request.ticket_url(self.base_origin.as_deref())? else {
            return Ok(None);
        };
        let mut ticket_req = HttpRequest::post_json(ticket_url.to_string(), b"{}".to_vec());
        for (name, value) in &request.headers {
            if name.eq_ignore_ascii_case("authorization")
                || name.eq_ignore_ascii_case("cookie")
                || name.eq_ignore_ascii_case("x-t3-orchestration-protocol")
            {
                ticket_req.headers.push((name.clone(), value.clone()));
            }
        }
        let resp = self.execute_http(ticket_req).await.map_err(|e| {
            TransportError::TicketAcquisition(format!("ticket request failed: {e}"))
        })?;
        if !resp.is_success() {
            return Err(TransportError::TicketAcquisition(format!(
                "ticket endpoint returned HTTP {}",
                resp.status
            )));
        }
        let parsed: WebSocketTicketResponse = resp.json().map_err(|e| {
            TransportError::TicketAcquisition(format!("invalid ticket response JSON: {e}"))
        })?;
        if parsed.ticket.trim().is_empty() {
            return Err(TransportError::TicketAcquisition(
                "ticket endpoint returned an empty ticket".to_owned(),
            ));
        }
        Ok(Some(parsed.ticket))
    }
}

impl Transport for NativeTransport {
    fn http_request<'a>(
        &'a self,
        request: HttpRequest,
    ) -> PlatformFuture<'a, Result<HttpResponse, TransportError>> {
        boxed_platform_future(async move { self.execute_http(request).await })
    }

    fn open_websocket<'a>(
        &'a self,
        request: WebSocketConnectRequest,
    ) -> PlatformFuture<'a, Result<Box<dyn WebSocketStream>, TransportError>> {
        boxed_platform_future(async move {
            let ticket = self.acquire_ws_ticket(&request).await?;
            let ws_url = request
                .resolve_connect_url(self.base_origin.as_deref(), ticket.as_deref())?;
            let mut client_req = ws_url
                .as_str()
                .into_client_request()
                .map_err(|e| TransportError::InvalidUrl(e.to_string()))?;

            for (name, value) in &request.headers {
                let header_name = HeaderName::from_bytes(name.as_bytes())
                    .map_err(|e| TransportError::Protocol(format!("invalid header name: {e}")))?;
                let header_value = HeaderValue::from_str(value)
                    .map_err(|e| TransportError::Protocol(format!("invalid header value: {e}")))?;
                client_req.headers_mut().append(header_name, header_value);
            }
            if !request.subprotocols.is_empty() {
                let value = HeaderValue::from_str(&request.subprotocols.join(", ")).map_err(|e| {
                    TransportError::Protocol(format!("invalid Sec-WebSocket-Protocol: {e}"))
                })?;
                client_req
                    .headers_mut()
                    .insert("Sec-WebSocket-Protocol", value);
            }

            let (stream, _response) = connect_async(client_req)
                .await
                .map_err(|e| TransportError::WebSocket(e.to_string()))?;
            Ok(Box::new(NativeWebSocketStream { stream }) as Box<dyn WebSocketStream>)
        })
    }
}

struct NativeWebSocketStream {
    stream: TungsteniteStream<MaybeTlsStream<TcpStream>>,
}

impl WebSocketStream for NativeWebSocketStream {
    fn send<'a>(
        &'a mut self,
        message: WebSocketMessage,
    ) -> PlatformFuture<'a, Result<(), TransportError>> {
        boxed_platform_future(async move {
            let wire = match message {
                WebSocketMessage::Text(text) => TungsteniteMessage::Text(text.into()),
                WebSocketMessage::Binary(bytes) => TungsteniteMessage::Binary(bytes.into()),
                WebSocketMessage::Close(frame) => {
                    TungsteniteMessage::Close(frame.map(|f| TungsteniteCloseFrame {
                        code: CloseCode::from(f.code),
                        reason: f.reason.into(),
                    }))
                }
            };
            self.stream
                .send(wire)
                .await
                .map_err(|e| TransportError::WebSocket(e.to_string()))
        })
    }

    fn recv<'a>(
        &'a mut self,
    ) -> PlatformFuture<'a, Option<Result<WebSocketMessage, TransportError>>> {
        boxed_platform_future(async move {
            loop {
                let next = self.stream.next().await?;
                match next {
                    Ok(TungsteniteMessage::Text(text)) => {
                        return Some(Ok(WebSocketMessage::Text(text.to_string())));
                    }
                    Ok(TungsteniteMessage::Binary(bytes)) => {
                        return Some(Ok(WebSocketMessage::Binary(bytes.to_vec())));
                    }
                    Ok(TungsteniteMessage::Close(frame)) => {
                        return Some(Ok(WebSocketMessage::Close(frame.map(|f| {
                            WebSocketCloseFrame {
                                code: u16::from(f.code),
                                reason: f.reason.to_string(),
                            }
                        }))));
                    }
                    Ok(TungsteniteMessage::Ping(_) | TungsteniteMessage::Pong(_)) => continue,
                    Ok(TungsteniteMessage::Frame(_)) => continue,
                    Err(err) => return Some(Err(TransportError::WebSocket(err.to_string()))),
                }
            }
        })
    }

    fn close<'a>(
        &'a mut self,
        frame: Option<WebSocketCloseFrame>,
    ) -> PlatformFuture<'a, Result<(), TransportError>> {
        boxed_platform_future(async move {
            let wire = frame.map(|f| TungsteniteCloseFrame {
                code: CloseCode::from(f.code),
                reason: f.reason.into(),
            });
            self.stream
                .close(wire)
                .await
                .map_err(|e| TransportError::WebSocket(e.to_string()))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn native_transport_executes_loopback_http_and_websocket() {
        let http_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind http");
        let http_addr = http_listener.local_addr().expect("http addr");
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = http_listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf).await;
                let body = r#"{"ok":true}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let transport =
            NativeTransport::new().expect("rustls client").with_base_origin(format!("http://{http_addr}"));
        let resp = transport
            .http_request(HttpRequest::get("/health"))
            .await
            .expect("http get succeeds");
        assert_eq!(resp.status, 200);
        assert_eq!(resp.text().expect("utf8"), r#"{"ok":true}"#);

        let ws_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind ws");
        let ws_addr = ws_listener.local_addr().expect("ws addr");
        tokio::spawn(async move {
            if let Ok((tcp, _)) = ws_listener.accept().await
                && let Ok(mut ws) = tokio_tungstenite::accept_async(tcp).await
                && let Some(Ok(msg)) = ws.next().await
            {
                let _ = ws.send(msg).await;
                let _ = ws.close(None).await;
            }
        });

        let mut ws = transport
            .open_websocket(WebSocketConnectRequest::new(format!("ws://{ws_addr}/ws")))
            .await
            .expect("ws connects");
        ws.send(WebSocketMessage::Text("ping-canicode".to_owned()))
            .await
            .expect("ws send");
        let echoed = ws.recv().await.expect("ws recv some").expect("ws recv ok");
        assert_eq!(echoed, WebSocketMessage::Text("ping-canicode".to_owned()));
        let _ = ws.close(None).await;
    }
}
