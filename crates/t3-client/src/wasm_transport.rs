use futures_channel::{mpsc, oneshot};
use futures_util::StreamExt;
use js_sys::{Array, ArrayBuffer, JsString, Uint8Array};
use wasm_bindgen::JsCast;
use wasm_bindgen::JsValue;
use wasm_bindgen::closure::Closure;
use wasm_bindgen_futures::JsFuture;
use web_sys::{
    AbortController, BinaryType, CloseEvent, ErrorEvent, Headers, MessageEvent, Request,
    RequestCredentials, RequestInit, RequestMode, Response, WebSocket,
};

use crate::transport::{
    HttpRequest, HttpResponse, PlatformFuture, Transport, TransportError, WebSocketCloseFrame,
    WebSocketConnectRequest, WebSocketMessage, WebSocketStream, WebSocketTicketResponse,
    boxed_platform_future, ensure_same_origin,
};

/// Browser transport using same-origin `fetch` and `web_sys::WebSocket` with purpose tickets.
///
/// Enforces same-origin requests, never uses `unsafe impl Send`, and never performs synchronous
/// fetched-Wasm instantiation.
#[derive(Clone, Debug)]
pub struct WasmTransport {
    origin: String,
}

impl WasmTransport {
    /// Captures the current browser document/worker origin.
    pub fn from_browser_origin() -> Result<Self, TransportError> {
        let origin = current_origin()?;
        Ok(Self { origin })
    }

    /// Creates a transport pinned to an explicit origin (primarily for deterministic tests).
    pub fn with_origin(origin: impl Into<String>) -> Self {
        Self {
            origin: origin.into(),
        }
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    async fn execute_fetch(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let target = ensure_same_origin(&self.origin, &request.url)?;
        let init = RequestInit::new();
        init.set_method(request.method.as_str());
        init.set_mode(RequestMode::SameOrigin);
        init.set_credentials(if request.include_credentials {
            RequestCredentials::Include
        } else {
            RequestCredentials::Omit
        });

        if !request.headers.is_empty() {
            let headers = Headers::new()
                .map_err(|e| TransportError::Http(format!("failed to create Headers: {e:?}")))?;
            for (name, value) in &request.headers {
                headers
                    .append(name, value)
                    .map_err(|e| TransportError::Http(format!("invalid header `{name}`: {e:?}")))?;
            }
            init.set_headers(&headers);
        }

        if let Some(body) = request.body {
            let bytes = Uint8Array::from(body.as_slice());
            init.set_body(&bytes.into());
        }

        let timeout_guard = request
            .timeout_ms
            .map(FetchTimeoutGuard::start)
            .transpose()?;
        if let Some(guard) = &timeout_guard {
            init.set_signal(Some(&guard.controller.signal()));
        }

        let js_req = Request::new_with_str_and_init(target.as_str(), &init)
            .map_err(|e| TransportError::Http(format!("failed to create Request: {e:?}")))?;

        let response_val = match fetch_promise(&js_req).await {
            Ok(v) => v,
            Err(err) => {
                if timeout_guard.as_ref().is_some_and(FetchTimeoutGuard::timed_out) {
                    return Err(TransportError::Timeout);
                }
                return Err(err);
            }
        };
        let response: Response = response_val
            .dyn_into()
            .map_err(|e| TransportError::Http(format!("fetch result is not Response: {e:?}")))?;

        let status = response.status();
        let headers = collect_response_headers(&response.headers());
        let buffer_promise = response
            .array_buffer()
            .map_err(|e| TransportError::Http(format!("failed to read response body: {e:?}")))?;
        let buffer_val = JsFuture::from(buffer_promise).await.map_err(|e| {
            if timeout_guard.as_ref().is_some_and(FetchTimeoutGuard::timed_out) {
                TransportError::Timeout
            } else {
                TransportError::Http(format!("response arrayBuffer failed: {e:?}"))
            }
        })?;
        let array = Uint8Array::new(&buffer_val);
        let body = array.to_vec();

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
        let Some(ticket_url) = request.ticket_url(Some(&self.origin))? else {
            return Ok(None);
        };
        let _ = ensure_same_origin(&self.origin, ticket_url.as_str())?;
        let mut ticket_req = HttpRequest::post_json(ticket_url.to_string(), b"{}".to_vec());
        ticket_req.include_credentials = true;
        for (name, value) in &request.headers {
            if name.eq_ignore_ascii_case("x-t3-orchestration-protocol") {
                ticket_req.headers.push((name.clone(), value.clone()));
            }
        }
        let resp = self.execute_fetch(ticket_req).await.map_err(|e| {
            TransportError::TicketAcquisition(format!("same-origin ticket fetch failed: {e}"))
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

impl Transport for WasmTransport {
    fn http_request<'a>(
        &'a self,
        request: HttpRequest,
    ) -> PlatformFuture<'a, Result<HttpResponse, TransportError>> {
        boxed_platform_future(async move { self.execute_fetch(request).await })
    }

    fn open_websocket<'a>(
        &'a self,
        request: WebSocketConnectRequest,
    ) -> PlatformFuture<'a, Result<Box<dyn WebSocketStream>, TransportError>> {
        boxed_platform_future(async move {
            let _ = ensure_same_origin(&self.origin, &request.url)?;
            let ticket = self.acquire_ws_ticket(&request).await?;
            let ws_url = request.resolve_connect_url(Some(&self.origin), ticket.as_deref())?;
            let _ = ensure_same_origin(&self.origin, ws_url.as_str())?;

            let socket = if request.subprotocols.is_empty() {
                WebSocket::new(ws_url.as_str())
            } else {
                let protocols = Array::new();
                for proto in &request.subprotocols {
                    protocols.push(&JsValue::from_str(proto));
                }
                WebSocket::new_with_str_sequence(ws_url.as_str(), &protocols)
            }
            .map_err(|e| TransportError::WebSocket(format!("WebSocket::new failed: {e:?}")))?;
            socket.set_binary_type(BinaryType::Arraybuffer);

            let (tx, rx) = mpsc::unbounded();
            let (open_tx, open_rx) = oneshot::channel::<Result<(), TransportError>>();
            let open_tx = std::rc::Rc::new(std::cell::RefCell::new(Some(open_tx)));

            let open_tx_ok = open_tx.clone();
            let onopen = Closure::<dyn FnMut()>::new(move || {
                if let Some(sender) = open_tx_ok.borrow_mut().take() {
                    let _ = sender.send(Ok(()));
                }
            });
            socket.set_onopen(Some(onopen.as_ref().unchecked_ref()));

            let tx_msg = tx.clone();
            let onmessage = Closure::<dyn FnMut(MessageEvent)>::new(move |event: MessageEvent| {
                let data = event.data();
                if let Ok(text) = data.clone().dyn_into::<JsString>() {
                    let _ = tx_msg.unbounded_send(Ok(WebSocketMessage::Text(String::from(text))));
                } else if let Ok(buf) = data.dyn_into::<ArrayBuffer>() {
                    let bytes = Uint8Array::new(&buf).to_vec();
                    let _ = tx_msg.unbounded_send(Ok(WebSocketMessage::Binary(bytes)));
                }
            });
            socket.set_onmessage(Some(onmessage.as_ref().unchecked_ref()));

            let open_tx_err = open_tx.clone();
            let tx_err = tx.clone();
            let onerror = Closure::<dyn FnMut(ErrorEvent)>::new(move |event: ErrorEvent| {
                let msg = event.message();
                let detail = if msg.is_empty() {
                    "browser WebSocket error".to_owned()
                } else {
                    msg
                };
                if let Some(sender) = open_tx_err.borrow_mut().take() {
                    let _ = sender.send(Err(TransportError::WebSocket(detail.clone())));
                }
                let _ = tx_err.unbounded_send(Err(TransportError::WebSocket(detail)));
            });
            socket.set_onerror(Some(onerror.as_ref().unchecked_ref()));

            let open_tx_close = open_tx;
            let onclose = Closure::<dyn FnMut(CloseEvent)>::new(move |event: CloseEvent| {
                let frame = WebSocketCloseFrame {
                    code: event.code(),
                    reason: event.reason(),
                };
                if let Some(sender) = open_tx_close.borrow_mut().take() {
                    let _ = sender.send(Err(TransportError::WebSocket(format!(
                        "WebSocket closed before open (code {}): {}",
                        frame.code, frame.reason
                    ))));
                }
                let _ = tx.unbounded_send(Ok(WebSocketMessage::Close(Some(frame))));
                tx.close_channel();
            });
            socket.set_onclose(Some(onclose.as_ref().unchecked_ref()));

            match open_rx.await {
                Ok(Ok(())) => Ok(Box::new(WasmWebSocketStream {
                    socket,
                    rx,
                    _onopen: onopen,
                    _onmessage: onmessage,
                    _onerror: onerror,
                    _onclose: onclose,
                }) as Box<dyn WebSocketStream>),
                Ok(Err(err)) => {
                    clear_socket_handlers(&socket);
                    Err(err)
                }
                Err(_) => {
                    clear_socket_handlers(&socket);
                    Err(TransportError::Closed)
                }
            }
        })
    }
}

struct WasmWebSocketStream {
    socket: WebSocket,
    rx: mpsc::UnboundedReceiver<Result<WebSocketMessage, TransportError>>,
    _onopen: Closure<dyn FnMut()>,
    _onmessage: Closure<dyn FnMut(MessageEvent)>,
    _onerror: Closure<dyn FnMut(ErrorEvent)>,
    _onclose: Closure<dyn FnMut(CloseEvent)>,
}

impl Drop for WasmWebSocketStream {
    fn drop(&mut self) {
        clear_socket_handlers(&self.socket);
        let _ = self.socket.close();
    }
}

impl WebSocketStream for WasmWebSocketStream {
    fn send<'a>(
        &'a mut self,
        message: WebSocketMessage,
    ) -> PlatformFuture<'a, Result<(), TransportError>> {
        boxed_platform_future(async move {
            match message {
                WebSocketMessage::Text(text) => self
                    .socket
                    .send_with_str(&text)
                    .map_err(|e| TransportError::WebSocket(format!("send_with_str failed: {e:?}"))),
                WebSocketMessage::Binary(bytes) => self
                    .socket
                    .send_with_u8_array(&bytes)
                    .map_err(|e| TransportError::WebSocket(format!("send_with_u8_array failed: {e:?}"))),
                WebSocketMessage::Close(frame) => close_socket(&self.socket, frame),
            }
        })
    }

    fn recv<'a>(
        &'a mut self,
    ) -> PlatformFuture<'a, Option<Result<WebSocketMessage, TransportError>>> {
        boxed_platform_future(async move { self.rx.next().await })
    }

    fn close<'a>(
        &'a mut self,
        frame: Option<WebSocketCloseFrame>,
    ) -> PlatformFuture<'a, Result<(), TransportError>> {
        boxed_platform_future(async move { close_socket(&self.socket, frame) })
    }
}

fn close_socket(
    socket: &WebSocket,
    frame: Option<WebSocketCloseFrame>,
) -> Result<(), TransportError> {
    match frame {
        Some(f) => socket
            .close_with_code_and_reason(f.code, &f.reason)
            .map_err(|e| TransportError::WebSocket(format!("close failed: {e:?}"))),
        None => socket
            .close()
            .map_err(|e| TransportError::WebSocket(format!("close failed: {e:?}"))),
    }
}

fn clear_socket_handlers(socket: &WebSocket) {
    socket.set_onopen(None);
    socket.set_onmessage(None);
    socket.set_onerror(None);
    socket.set_onclose(None);
}

fn current_origin() -> Result<String, TransportError> {
    if let Some(window) = web_sys::window() {
        return window
            .location()
            .origin()
            .map_err(|e| TransportError::InvalidUrl(format!("missing window.location.origin: {e:?}")));
    }
    let global = js_sys::global();
    if let Ok(worker) = global.dyn_into::<web_sys::WorkerGlobalScope>() {
        return Ok(worker.location().origin());
    }
    Err(TransportError::InvalidUrl(
        "no browser Window or WorkerGlobalScope available".to_owned(),
    ))
}

async fn fetch_promise(request: &Request) -> Result<JsValue, TransportError> {
    let promise = if let Some(window) = web_sys::window() {
        window.fetch_with_request(request)
    } else {
        let global = js_sys::global();
        let worker: web_sys::WorkerGlobalScope = global.dyn_into().map_err(|_| {
            TransportError::Http("no browser Window or WorkerGlobalScope for fetch".to_owned())
        })?;
        worker.fetch_with_request(request)
    };
    JsFuture::from(promise)
        .await
        .map_err(|e| TransportError::Http(format!("fetch failed: {e:?}")))
}

fn collect_response_headers(headers: &Headers) -> Vec<(String, String)> {
    let mut out = Vec::new();
    if let Ok(iter) = js_sys::try_iter(headers)
        && let Some(iter) = iter
    {
        for item in iter.flatten() {
            let pair = Array::from(&item);
            if let (Some(k), Some(v)) = (pair.get(0).as_string(), pair.get(1).as_string()) {
                out.push((k, v));
            }
        }
    }
    out
}

struct FetchTimeoutGuard {
    controller: AbortController,
    timed_out: std::rc::Rc<std::cell::Cell<bool>>,
    timer_id: Option<i32>,
    _cb: Option<Closure<dyn FnMut()>>,
}

impl FetchTimeoutGuard {
    fn start(timeout_ms: u64) -> Result<Self, TransportError> {
        let controller = AbortController::new()
            .map_err(|e| TransportError::Http(format!("AbortController::new failed: {e:?}")))?;
        let timed_out = std::rc::Rc::new(std::cell::Cell::new(false));
        let ms = i32::try_from(timeout_ms).unwrap_or(i32::MAX);
        let ctrl_cb = controller.clone();
        let flag_cb = timed_out.clone();
        let cb = Closure::<dyn FnMut()>::new(move || {
            flag_cb.set(true);
            ctrl_cb.abort();
        });
        let timer_id = if let Some(window) = web_sys::window() {
            window
                .set_timeout_with_callback_and_timeout_and_arguments_0(
                    cb.as_ref().unchecked_ref(),
                    ms,
                )
                .ok()
        } else if let Ok(worker) = js_sys::global().dyn_into::<web_sys::WorkerGlobalScope>() {
            worker
                .set_timeout_with_callback_and_timeout_and_arguments_0(
                    cb.as_ref().unchecked_ref(),
                    ms,
                )
                .ok()
        } else {
            None
        };
        Ok(Self {
            controller,
            timed_out,
            timer_id,
            _cb: Some(cb),
        })
    }

    fn timed_out(&self) -> bool {
        self.timed_out.get()
    }
}

impl Drop for FetchTimeoutGuard {
    fn drop(&mut self) {
        if let Some(id) = self.timer_id.take() {
            if let Some(window) = web_sys::window() {
                window.clear_timeout_with_handle(id);
            } else if let Ok(worker) = js_sys::global().dyn_into::<web_sys::WorkerGlobalScope>() {
                worker.clear_timeout_with_handle(id);
            }
        }
        self._cb = None;
    }
}
