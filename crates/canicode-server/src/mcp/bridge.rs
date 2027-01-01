#![forbid(unsafe_code)]

//! `acp-mcp-bridge` (stdio JSON-RPC <-> HTTP `/mcp`) and `acp-mcp-call` single-shot session client.
//!
//! Parity with `apps/server/src/mcp/AcpMcpStdioBridge.ts` and `acpMcpStdio.ts`:
//! - Consumes both `application/json` and `text/event-stream` (SSE) replies so deferred
//!   `tool_search` (`notifications/tools/list_changed` + JSON-RPC response) works end-to-end.
//! - Always terminates newly initialized sessions cleanly with `DELETE /mcp`, including when
//!   Paperclip admission negotiation fails (`PaperclipAdmissionUnsupported`).

use std::collections::BTreeMap;

use futures_util::StreamExt;
use serde_json::{Value, json};
use thiserror::Error;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};

use crate::mcp::access::{McpToolExposureMode, TOOL_EXPOSURE_HEADER};
use crate::mcp::http::MCP_PROTOCOL_SESSIONFUL;
use crate::policy::paperclip::ADMISSION_HEADER;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PaperclipAdmissionRejection {
    Rejected,
    Unsupported,
}

#[derive(Debug, Error)]
pub enum AcpMcpBridgeError {
    #[error("The Canicode daemon rejected the Paperclip launch admission.")]
    PaperclipAdmissionRejected,
    #[error("The running Canicode daemon does not enforce Paperclip launch admission.")]
    PaperclipAdmissionUnsupported,
    #[error("T3 Code MCP endpoint responded with HTTP {0}.")]
    HttpStatus(u16),
    #[error("T3 Code MCP {method} failed: {detail}")]
    RpcFailure { method: String, detail: String },
    #[error("MCP transport error: {0}")]
    Transport(String),
}

impl AcpMcpBridgeError {
    pub fn paperclip_rejection(&self) -> Option<PaperclipAdmissionRejection> {
        match self {
            Self::PaperclipAdmissionRejected => Some(PaperclipAdmissionRejection::Rejected),
            Self::PaperclipAdmissionUnsupported => Some(PaperclipAdmissionRejection::Unsupported),
            _ => None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct AcpMcpCallOptions {
    pub endpoint: String,
    pub authorization: String,
    pub client_name: String,
    pub tool: String,
    pub arguments: Value,
    pub extra_headers: BTreeMap<String, String>,
    pub require_paperclip_admission: bool,
}

/// Runs one initialized MCP session (`initialize` -> `notifications/initialized` -> `tools/call`
/// -> `DELETE` teardown) matching `AcpMcpStdioBridge.ts:callAcpMcpTool`.
pub async fn acp_mcp_call(options: AcpMcpCallOptions) -> Result<Value, AcpMcpBridgeError> {
    let client = reqwest::Client::builder()
        .redirect(if options.require_paperclip_admission {
            reqwest::redirect::Policy::none()
        } else {
            reqwest::redirect::Policy::limited(5)
        })
        .build()
        .map_err(|e| AcpMcpBridgeError::Transport(e.to_string()))?;

    let mut session_id: Option<String> = None;
    let mut protocol_version: Option<String> = None;

    // 1. initialize
    let init_id = json!("t3-cli-0");
    let init_body = json!({
        "jsonrpc": "2.0",
        "id": init_id,
        "method": "initialize",
        "params": {
            "protocolVersion": MCP_PROTOCOL_SESSIONFUL,
            "capabilities": {},
            "clientInfo": { "name": options.client_name, "version": env!("CARGO_PKG_VERSION") }
        }
    });
    let init_resp = send_mcp_http(
        &client,
        &options.endpoint,
        &options.authorization,
        session_id.as_deref(),
        protocol_version.as_deref(),
        None,
        &BTreeMap::new(),
        &init_body,
        options.require_paperclip_admission,
    )
    .await?;
    session_id = init_resp.session_id.or(session_id);
    let Some(init_msg) = select_rpc_response(&init_resp.messages, &init_id) else {
        terminate_session(
            &client,
            &options.endpoint,
            &options.authorization,
            session_id.as_deref(),
            protocol_version.as_deref(),
        )
        .await;
        return Err(AcpMcpBridgeError::RpcFailure {
            method: "initialize".to_string(),
            detail: "missing initialize response".to_string(),
        });
    };
    if let Some(v) = init_msg
        .pointer("/result/protocolVersion")
        .and_then(Value::as_str)
    {
        protocol_version = Some(v.to_string());
    }
    if let Some(err) = init_msg.get("error") {
        terminate_session(
            &client,
            &options.endpoint,
            &options.authorization,
            session_id.as_deref(),
            protocol_version.as_deref(),
        )
        .await;
        return Err(AcpMcpBridgeError::RpcFailure {
            method: "initialize".to_string(),
            detail: err.to_string(),
        });
    }

    // 2. notifications/initialized
    if let Err(err) = send_mcp_http(
        &client,
        &options.endpoint,
        &options.authorization,
        session_id.as_deref(),
        protocol_version.as_deref(),
        None,
        &BTreeMap::new(),
        &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        false,
    )
    .await
    {
        terminate_session(
            &client,
            &options.endpoint,
            &options.authorization,
            session_id.as_deref(),
            protocol_version.as_deref(),
        )
        .await;
        return Err(err);
    }

    // 3. tools/call
    let call_id = json!("t3-cli-1");
    let call_body = json!({
        "jsonrpc": "2.0",
        "id": call_id,
        "method": "tools/call",
        "params": { "name": options.tool, "arguments": options.arguments }
    });
    let call_result = send_mcp_http(
        &client,
        &options.endpoint,
        &options.authorization,
        session_id.as_deref(),
        protocol_version.as_deref(),
        None,
        &options.extra_headers,
        &call_body,
        false,
    )
    .await;

    // 4. Always terminate session cleanly on completion or failure.
    terminate_session(
        &client,
        &options.endpoint,
        &options.authorization,
        session_id.as_deref(),
        protocol_version.as_deref(),
    )
    .await;

    let call_resp = call_result?;
    let payload = select_rpc_response(&call_resp.messages, &call_id).ok_or_else(|| {
        AcpMcpBridgeError::RpcFailure {
            method: "tools/call".to_string(),
            detail: "empty response body".to_string(),
        }
    })?;
    if let Some(err) = payload.get("error") {
        return Err(AcpMcpBridgeError::RpcFailure {
            method: "tools/call".to_string(),
            detail: err.to_string(),
        });
    }
    Ok(payload.get("result").cloned().unwrap_or(Value::Null))
}

#[derive(Clone, Debug)]
pub struct AcpMcpStdioBridgeOptions {
    pub endpoint: String,
    pub authorization: String,
    pub tool_exposure: Option<McpToolExposureMode>,
}

/// Relays newline-delimited JSON-RPC stdio frames to T3 Code's HTTP `/mcp` endpoint
/// (`acp-mcp-bridge`), tracking `Mcp-Session-Id` & `Mcp-Protocol-Version`, forwarding
/// both JSON and SSE multi-frame replies (such as `notifications/tools/list_changed`),
/// and terminating the remote session cleanly on EOF.
pub async fn run_acp_mcp_stdio_bridge<R, W>(
    options: AcpMcpStdioBridgeOptions,
    input: R,
    mut output: W,
) -> Result<(), AcpMcpBridgeError>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let client = reqwest::Client::new();
    let mut session_id: Option<String> = None;
    let mut protocol_version: Option<String> = None;
    let mut lines = input.lines();
    let (out_tx, mut out_rx) = tokio::sync::mpsc::channel::<Value>(128);
    let mut stream_tasks: Vec<tokio::task::JoinHandle<()>> = Vec::new();

    loop {
        let line = tokio::select! {
            biased;
            Some(frame) = out_rx.recv() => {
                write_json_line(&mut output, &frame).await?;
                continue;
            }
            line_res = lines.next_line() => {
                match line_res.map_err(|e| AcpMcpBridgeError::Transport(e.to_string()))? {
                    Some(l) => l,
                    None => break,
                }
            }
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(envelope) = serde_json::from_str::<Value>(trimmed) else {
            let err_frame = json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32700, "message": "Parse error" }
            });
            write_json_line(&mut output, &err_frame).await?;
            continue;
        };

        let method = envelope.get("method").and_then(Value::as_str);
        let mut extra_headers = BTreeMap::new();
        if matches!(
            method,
            Some("events/poll" | "events/stream" | "events/subscribe")
        ) && let Some(ev_name) = envelope
            .pointer("/params/name")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            extra_headers.insert("mcp-name".to_string(), ev_name.to_string());
        }

        let had_session = session_id.is_some();
        let raw_resp = send_mcp_http_raw(
            &client,
            &options.endpoint,
            &options.authorization,
            session_id.as_deref(),
            protocol_version.as_deref(),
            options.tool_exposure,
            &extra_headers,
            &envelope,
            false,
        )
        .await;

        match raw_resp {
            Ok(raw) => {
                let newly_allocated_sid = if !had_session {
                    raw.session_id.clone()
                } else {
                    None
                };
                if let Some(sid) = raw.session_id.clone() {
                    session_id = Some(sid);
                }
                if raw.status == 202 || raw.status == 204 {
                    continue;
                }
                let is_sse = raw
                    .content_type
                    .as_deref()
                    .is_some_and(|ct| ct.to_ascii_lowercase().contains("text/event-stream"));
                if is_sse && method == Some("events/stream") {
                    stream_tasks.retain(|h| !h.is_finished());
                    let tx = out_tx.clone();
                    let req_id = envelope.get("id").cloned();
                    stream_tasks.push(tokio::spawn(async move {
                        let mut parser = SseFrameParser::default();
                        let mut byte_stream = raw.response.bytes_stream();
                        while let Some(chunk_res) = byte_stream.next().await {
                            match chunk_res {
                                Ok(chunk) => match parser.push_chunk(&chunk) {
                                    Ok(frames) => {
                                        for frame in frames {
                                            if tx.send(frame).await.is_err() {
                                                return;
                                            }
                                        }
                                    }
                                    Err(err) => {
                                        if let Some(id) = req_id {
                                            let _ = tx
                                                .send(json!({
                                                    "jsonrpc": "2.0",
                                                    "id": id,
                                                    "error": { "code": -32603, "message": err.to_string() }
                                                }))
                                                .await;
                                        }
                                        return;
                                    }
                                },
                                Err(err) => {
                                    if let Some(id) = req_id {
                                        let _ = tx
                                            .send(json!({
                                                "jsonrpc": "2.0",
                                                "id": id,
                                                "error": { "code": -32603, "message": err.to_string() }
                                            }))
                                            .await;
                                    }
                                    return;
                                }
                            }
                        }
                        if let Ok(frames) = parser.finish() {
                            for frame in frames {
                                if tx.send(frame).await.is_err() {
                                    return;
                                }
                            }
                        }
                    }));
                    continue;
                }

                let stream_or_parse_result: Result<Vec<Value>, AcpMcpBridgeError> = if is_sse {
                    let mut parser = SseFrameParser::default();
                    let mut byte_stream = raw.response.bytes_stream();
                    let mut collected = Vec::new();
                    let mut stream_err = None;
                    while let Some(chunk_res) = byte_stream.next().await {
                        match chunk_res {
                            Ok(chunk) => match parser.push_chunk(&chunk) {
                                Ok(frames) => collected.extend(frames),
                                Err(err) => {
                                    stream_err = Some(err);
                                    break;
                                }
                            },
                            Err(err) => {
                                stream_err = Some(AcpMcpBridgeError::Transport(err.to_string()));
                                break;
                            }
                        }
                    }
                    if let Some(err) = stream_err {
                        Err(err)
                    } else {
                        match parser.finish() {
                            Ok(tail) => {
                                collected.extend(tail);
                                Ok(collected)
                            }
                            Err(err) => Err(err),
                        }
                    }
                } else {
                    match raw.response.text().await {
                        Ok(text) => parse_mcp_http_payload(raw.content_type.as_deref(), &text),
                        Err(err) => Err(AcpMcpBridgeError::Transport(err.to_string())),
                    }
                };

                match stream_or_parse_result {
                    Ok(messages) => {
                        if protocol_version.is_none()
                            && let Some(ver) = raw.protocol_version
                        {
                            protocol_version = Some(ver);
                        }
                        for payload in messages {
                            if let Some(v) = payload
                                .pointer("/result/protocolVersion")
                                .and_then(Value::as_str)
                            {
                                protocol_version = Some(v.to_string());
                            }
                            write_json_line(&mut output, &payload).await?;
                        }
                    }
                    Err(err) => {
                        if let Some(new_sid) = newly_allocated_sid {
                            terminate_session(
                                &client,
                                &options.endpoint,
                                &options.authorization,
                                Some(new_sid.as_str()),
                                raw.protocol_version.as_deref().or(protocol_version.as_deref()),
                            )
                            .await;
                            session_id = None;
                        }
                        if let Some(req_id) = envelope.get("id") {
                            let err_frame = json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "error": { "code": -32603, "message": err.to_string() }
                            });
                            write_json_line(&mut output, &err_frame).await?;
                        }
                    }
                }
            }
            Err(err) => {
                if let Some(req_id) = envelope.get("id") {
                    let err_frame = json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": { "code": -32603, "message": err.to_string() }
                    });
                    write_json_line(&mut output, &err_frame).await?;
                }
            }
        }
    }

    for handle in stream_tasks {
        handle.abort();
    }
    while let Ok(frame) = out_rx.try_recv() {
        write_json_line(&mut output, &frame).await?;
    }

    terminate_session(
        &client,
        &options.endpoint,
        &options.authorization,
        session_id.as_deref(),
        protocol_version.as_deref(),
    )
    .await;
    Ok(())
}

struct McpHttpReply {
    session_id: Option<String>,
    messages: Vec<Value>,
}

struct McpRawHttpResponse {
    status: u16,
    session_id: Option<String>,
    protocol_version: Option<String>,
    content_type: Option<String>,
    response: reqwest::Response,
}

#[derive(Default)]
struct SseFrameParser {
    pending_bytes: Vec<u8>,
    data_lines: Vec<String>,
}

impl SseFrameParser {
    fn push_chunk(&mut self, chunk: &[u8]) -> Result<Vec<Value>, AcpMcpBridgeError> {
        self.pending_bytes.extend_from_slice(chunk);
        let mut out = Vec::new();
        while let Some(nl_pos) = self.pending_bytes.iter().position(|&b| b == b'\n') {
            let mut line_bytes: Vec<u8> = self.pending_bytes.drain(..=nl_pos).collect();
            line_bytes.pop();
            if line_bytes.last() == Some(&b'\r') {
                line_bytes.pop();
            }
            let line = std::str::from_utf8(&line_bytes).map_err(|e| {
                AcpMcpBridgeError::Transport(format!("invalid UTF-8 in SSE stream: {e}"))
            })?;
            self.process_line(line, &mut out)?;
        }
        Ok(out)
    }

    fn finish(&mut self) -> Result<Vec<Value>, AcpMcpBridgeError> {
        let mut out = Vec::new();
        if !self.pending_bytes.is_empty() {
            let mut line_bytes = std::mem::take(&mut self.pending_bytes);
            if line_bytes.last() == Some(&b'\r') {
                line_bytes.pop();
            }
            let line = std::str::from_utf8(&line_bytes).map_err(|e| {
                AcpMcpBridgeError::Transport(format!("invalid UTF-8 in SSE stream: {e}"))
            })?;
            self.process_line(line, &mut out)?;
        }
        self.flush_event(&mut out)?;
        Ok(out)
    }

    fn process_line(
        &mut self,
        line: &str,
        out: &mut Vec<Value>,
    ) -> Result<(), AcpMcpBridgeError> {
        if line.is_empty() {
            return self.flush_event(out);
        }
        if line.starts_with(':') {
            return Ok(());
        }
        if let Some(rest) = line.strip_prefix("data:") {
            let payload = rest.strip_prefix(' ').unwrap_or(rest);
            self.data_lines.push(payload.to_string());
        }
        Ok(())
    }

    fn flush_event(&mut self, out: &mut Vec<Value>) -> Result<(), AcpMcpBridgeError> {
        if self.data_lines.is_empty() {
            return Ok(());
        }
        let joined = self.data_lines.join("\n");
        self.data_lines.clear();
        let trimmed = joined.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let parsed: Value = serde_json::from_str(trimmed)
            .map_err(|e| AcpMcpBridgeError::Transport(format!("invalid SSE JSON frame: {e}")))?;
        out.push(parsed);
        Ok(())
    }
}

fn select_rpc_response<'a>(messages: &'a [Value], expected_id: &Value) -> Option<&'a Value> {
    messages
        .iter()
        .find(|m| m.get("id") == Some(expected_id) && m.get("method").is_none())
}

/// Parses an HTTP `/mcp` response body supporting both `application/json` and
/// `text/event-stream` (multi-event SSE frames such as `notifications/tools/list_changed`).
pub fn parse_mcp_http_payload(
    content_type: Option<&str>,
    body: &str,
) -> Result<Vec<Value>, AcpMcpBridgeError> {
    if body.trim().is_empty() {
        return Ok(Vec::new());
    }
    let is_sse = content_type
        .is_some_and(|ct| ct.to_ascii_lowercase().contains("text/event-stream"))
        || body
            .lines()
            .find(|l| !l.trim().is_empty())
            .is_some_and(|first| {
                first.starts_with("data:")
                    || first.starts_with("event:")
                    || first.starts_with("id:")
                    || first.starts_with(':')
            });

    if !is_sse {
        let single: Value =
            serde_json::from_str(body).map_err(|e| AcpMcpBridgeError::Transport(e.to_string()))?;
        return Ok(vec![single]);
    }

    let mut parser = SseFrameParser::default();
    let mut messages = parser.push_chunk(body.as_bytes())?;
    messages.extend(parser.finish()?);
    Ok(messages)
}

#[allow(clippy::too_many_arguments)]
async fn send_mcp_http_raw(
    client: &reqwest::Client,
    endpoint: &str,
    authorization: &str,
    session_id: Option<&str>,
    protocol_version: Option<&str>,
    tool_exposure: Option<McpToolExposureMode>,
    extra_headers: &BTreeMap<String, String>,
    body: &Value,
    check_admission_v1: bool,
) -> Result<McpRawHttpResponse, AcpMcpBridgeError> {
    let mut req = client
        .post(endpoint)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("authorization", authorization);
    if let Some(sid) = session_id {
        req = req.header("mcp-session-id", sid);
    }
    if let Some(ver) = protocol_version {
        req = req.header("mcp-protocol-version", ver);
    }
    if let Some(mode) = tool_exposure {
        req = req.header(TOOL_EXPOSURE_HEADER, mode.as_str());
    }
    for (k, v) in extra_headers {
        req = req.header(k.as_str(), v.as_str());
    }

    let resp = req
        .json(body)
        .send()
        .await
        .map_err(|e| AcpMcpBridgeError::Transport(e.to_string()))?;

    let admission_hdr = resp
        .headers()
        .get(ADMISSION_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);
    let resp_sid = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);
    let resp_protocol = resp
        .headers()
        .get("mcp-protocol-version")
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);
    let status = resp.status();

    if !status.is_success() {
        if session_id.is_none() && resp_sid.is_some() {
            terminate_session(
                client,
                endpoint,
                authorization,
                resp_sid.as_deref(),
                resp_protocol.as_deref().or(protocol_version),
            )
            .await;
        }
        if status.as_u16() == 403 && admission_hdr.as_deref() == Some("rejected") {
            return Err(AcpMcpBridgeError::PaperclipAdmissionRejected);
        }
        return Err(AcpMcpBridgeError::HttpStatus(status.as_u16()));
    }
    if check_admission_v1 && admission_hdr.as_deref() != Some("v1") {
        // Tear down any newly allocated session before propagating the negotiation failure.
        if session_id.is_none() && resp_sid.is_some() {
            terminate_session(
                client,
                endpoint,
                authorization,
                resp_sid.as_deref(),
                resp_protocol.as_deref().or(protocol_version),
            )
            .await;
        }
        return Err(AcpMcpBridgeError::PaperclipAdmissionUnsupported);
    }
    Ok(McpRawHttpResponse {
        status: status.as_u16(),
        session_id: resp_sid,
        protocol_version: resp_protocol,
        content_type,
        response: resp,
    })
}

#[allow(clippy::too_many_arguments)]
async fn send_mcp_http(
    client: &reqwest::Client,
    endpoint: &str,
    authorization: &str,
    session_id: Option<&str>,
    protocol_version: Option<&str>,
    tool_exposure: Option<McpToolExposureMode>,
    extra_headers: &BTreeMap<String, String>,
    body: &Value,
    check_admission_v1: bool,
) -> Result<McpHttpReply, AcpMcpBridgeError> {
    let raw = send_mcp_http_raw(
        client,
        endpoint,
        authorization,
        session_id,
        protocol_version,
        tool_exposure,
        extra_headers,
        body,
        check_admission_v1,
    )
    .await?;

    if raw.status == 202 || raw.status == 204 {
        return Ok(McpHttpReply {
            session_id: raw.session_id,
            messages: Vec::new(),
        });
    }

    let text = match raw.response.text().await {
        Ok(text) => text,
        Err(err) => {
            if session_id.is_none() && raw.session_id.is_some() {
                terminate_session(
                    client,
                    endpoint,
                    authorization,
                    raw.session_id.as_deref(),
                    raw.protocol_version.as_deref().or(protocol_version),
                )
                .await;
            }
            return Err(AcpMcpBridgeError::Transport(err.to_string()));
        }
    };
    let messages = match parse_mcp_http_payload(raw.content_type.as_deref(), &text) {
        Ok(msgs) => msgs,
        Err(err) => {
            if session_id.is_none() && raw.session_id.is_some() {
                terminate_session(
                    client,
                    endpoint,
                    authorization,
                    raw.session_id.as_deref(),
                    raw.protocol_version.as_deref().or(protocol_version),
                )
                .await;
            }
            return Err(err);
        }
    };
    Ok(McpHttpReply {
        session_id: raw.session_id,
        messages,
    })
}

async fn terminate_session(
    client: &reqwest::Client,
    endpoint: &str,
    authorization: &str,
    session_id: Option<&str>,
    protocol_version: Option<&str>,
) {
    let Some(sid) = session_id else {
        return;
    };
    let mut req = client
        .delete(endpoint)
        .header("authorization", authorization)
        .header("mcp-session-id", sid);
    if let Some(ver) = protocol_version {
        req = req.header("mcp-protocol-version", ver);
    }
    let _ = req.send().await;
}

async fn write_json_line<W: AsyncWrite + Unpin>(
    output: &mut W,
    value: &Value,
) -> Result<(), AcpMcpBridgeError> {
    let mut bytes = serde_json::to_vec(value)
        .map_err(|e| AcpMcpBridgeError::Transport(e.to_string()))?;
    bytes.push(b'\n');
    output
        .write_all(&bytes)
        .await
        .map_err(|e| AcpMcpBridgeError::Transport(e.to_string()))?;
    output
        .flush()
        .await
        .map_err(|e| AcpMcpBridgeError::Transport(e.to_string()))
}
