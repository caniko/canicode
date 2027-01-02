use anyhow::{Context, Result, bail, ensure};
use canicode_protocol::execution_runs::{
    ExecutionRunsEventsInput, ExecutionRunsEventsResult, ExecutionRunsGetInput,
    ExecutionRunsGetResult, WS_METHOD_EXECUTION_RUNS_EVENTS, WS_METHOD_EXECUTION_RUNS_GET,
};
use canicode_protocol::rpc::{RpcCauseReason, RpcExit, RpcFromClient, RpcFromServer, RpcRequestId};

use super::store::{ConnectionState, DeltaOutcome, ExecutionRunStore};
use crate::transport::{TransportError, WebSocketMessage, WebSocketStream};

/// One synchronizer per run, on a dedicated RPC socket. Keep it across reconnects.
pub struct ExecutionRunSync {
    target: ExecutionRunsGetInput,
    request_id: i64,
    active: Option<&'static str>,
}

impl ExecutionRunSync {
    pub fn new(target: ExecutionRunsGetInput) -> Self {
        Self {
            target,
            request_id: 0,
            active: None,
        }
    }

    /// Start a fresh socket at a full snapshot, never at the pre-disconnect cursor.
    pub async fn connect(
        &mut self,
        store: &mut ExecutionRunStore,
        socket: &mut dyn WebSocketStream,
    ) -> Result<()> {
        let result = self.fetch(store, socket).await;
        if result.is_err() {
            self.lost(store);
        }
        result
    }

    /// Call when intentionally dropping the socket, not on transient network loss.
    pub fn disconnect(&mut self, store: &mut ExecutionRunStore) {
        self.active = None;
        store.set_connection(&self.target.run_id, ConnectionState::Disconnected);
    }

    /// Pass `socket.recv().await` here so the store isn't borrowed while idle.
    /// `true` signals a store update. On error, replace the socket and call `connect`.
    pub async fn on_message(
        &mut self,
        store: &mut ExecutionRunStore,
        socket: &mut dyn WebSocketStream,
        incoming: Option<Result<WebSocketMessage, TransportError>>,
    ) -> Result<bool> {
        let Some(method) = self.active else {
            return Ok(false);
        };
        let result = self.process(store, socket, method, incoming).await;
        if result.is_err() {
            self.lost(store);
        }
        result
    }

    fn lost(&mut self, store: &mut ExecutionRunStore) {
        self.active = None;
        store.set_connection(&self.target.run_id, ConnectionState::Reconnecting);
    }

    async fn process(
        &mut self,
        store: &mut ExecutionRunStore,
        socket: &mut dyn WebSocketStream,
        method: &str,
        incoming: Option<Result<WebSocketMessage, TransportError>>,
    ) -> Result<bool> {
        let frame: RpcFromServer = match incoming.transpose()? {
            Some(WebSocketMessage::Text(text)) => serde_json::from_str(&text)?,
            Some(WebSocketMessage::Binary(bytes)) => serde_json::from_slice(&bytes)?,
            Some(WebSocketMessage::Close(_)) | None => return Err(TransportError::Closed.into()),
        };
        let current = RpcRequestId::Number(self.request_id);
        match frame {
            RpcFromServer::Exit { request_id, .. } | RpcFromServer::Chunk { request_id, .. }
                if request_id != current => Ok(false),
            RpcFromServer::Pong {} => Ok(false),
            RpcFromServer::Exit { exit: RpcExit::Success { value }, .. }
                if method == WS_METHOD_EXECUTION_RUNS_GET => {
                let result: ExecutionRunsGetResult = serde_json::from_value(value)?;
                let run = result.run.context("execution run not found")?;
                let input = ExecutionRunsEventsInput {
                    project_id: self.target.project_id.clone(),
                    run_id: self.target.run_id.clone(),
                    after_revision: Some(run.revision),
                };
                ensure!(run.id == input.run_id && run.project_id == input.project_id, "wrong execution run");
                ensure!(store.apply_snapshot(run), "stale or mismatched execution run snapshot");
                self.request(socket, WS_METHOD_EXECUTION_RUNS_EVENTS, serde_json::to_value(input)?).await?;
                Ok(true)
            }
            RpcFromServer::Chunk { values, .. } if method == WS_METHOD_EXECUTION_RUNS_EVENTS => {
                let mut changed = false;
                let mut gap = false;
                for value in values {
                    let delta: ExecutionRunsEventsResult = serde_json::from_value(value)?;
                    ensure!(delta.run.id == self.target.run_id && delta.run.project_id == self.target.project_id, "wrong execution run event");
                    match store.apply_delta(delta) {
                        DeltaOutcome::Applied => changed = true,
                        DeltaOutcome::Ignored => (),
                        DeltaOutcome::ResyncRequired => gap = true,
                    }
                }
                if gap {
                    send(socket, RpcFromClient::Interrupt { request_id: current }).await?;
                    self.fetch(store, socket).await?;
                } else {
                    send(socket, RpcFromClient::Ack { request_id: current }).await?;
                }
                Ok(changed || gap)
            }
            RpcFromServer::Exit { exit: RpcExit::Failure { cause }, .. }
                if method == WS_METHOD_EXECUTION_RUNS_EVENTS
                    && cause.iter().any(|reason| matches!(reason, RpcCauseReason::Fail { error } if error["_tag"] == "ExecutionRunRevisionGapError")) => {
                store.require_newer_snapshot(&self.target.run_id)?;
                self.fetch(store, socket).await?;
                Ok(true)
            }
            RpcFromServer::Exit { exit: RpcExit::Failure { cause }, .. } => bail!("{method} failed: {cause:?}"),
            _ => bail!("unexpected RPC response or end of {method}"),
        }
    }

    async fn fetch(
        &mut self,
        store: &mut ExecutionRunStore,
        socket: &mut dyn WebSocketStream,
    ) -> Result<()> {
        store.set_connection(&self.target.run_id, ConnectionState::Resyncing);
        self.request(
            socket,
            WS_METHOD_EXECUTION_RUNS_GET,
            serde_json::to_value(&self.target)?,
        )
        .await
    }

    async fn request(
        &mut self,
        socket: &mut dyn WebSocketStream,
        method: &'static str,
        payload: serde_json::Value,
    ) -> Result<()> {
        self.request_id += 1;
        self.active = Some(method);
        send(
            socket,
            RpcFromClient::Request {
                id: RpcRequestId::Number(self.request_id),
                tag: method.into(),
                payload,
                headers: Vec::new(),
                is_notification: None,
                discard: None,
                trace_id: None,
                span_id: None,
                sampled: None,
            },
        )
        .await
    }
}

async fn send(socket: &mut dyn WebSocketStream, frame: RpcFromClient) -> Result<()> {
    socket
        .send(WebSocketMessage::Text(serde_json::to_string(&frame)?))
        .await?;
    Ok(())
}
