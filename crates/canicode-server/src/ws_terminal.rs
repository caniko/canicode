use super::*;
use crate::terminal::output::TerminalStreamEvent;
use crate::terminal::service::{TerminalError, TerminalMetadata, TerminalViewerHandle};
use canicode_protocol::rpc::TerminalAttachInput;

pub(super) async fn open(
    state: &UnifiedServerState,
    input: &mut TerminalAttachInput,
) -> Result<TerminalMetadata, String> {
    let cwd = input.cwd.as_ref().ok_or("Missing terminal cwd")?;
    let tid = input.thread_id.as_str().to_owned();
    // Admission trusts the registered project, never a project root supplied by a viewer.
    let project = state.storage.read(move |conn| {
        conn.query_row(
            "SELECT p.workspace_root FROM orchestration_v2_projection_threads t
             JOIN projection_projects p ON p.project_id = t.project_id
             WHERE t.thread_id = ?1 AND p.deleted_at IS NULL",
            [tid],
            |r| r.get::<_, String>(0),
        ).optional().map_err(crate::storage::StorageError::from)
    }).await.map_err(|e| e.to_string())?;
    let request = TerminalOpenRequest {
        thread_id: input.thread_id.as_str().into(),
        terminal_id: input.terminal_id.as_str().into(),
        command: std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into()),
        args: Vec::new(),
        cwd: cwd.as_str().into(),
        worktree_path: input.worktree_path.as_ref().into_option().map(|p| p.as_str().into()),
        env: input.env.take().map(|env| env.0).unwrap_or_default(),
        replace_env: false,
        cols: input.cols.map_or(80, |v| v.get()),
        rows: input.rows.map_or(24, |v| v.get()),
        run_id: None,
    };
    state.terminal.open_for_project(request, project.map(PathBuf::from)).await.map_err(|e| e.to_string())
}

fn wire_event(event: TerminalStreamEvent) -> Value {
    match event {
        TerminalStreamEvent::Snapshot { snapshot: s } => json!({
            "type":"snapshot", "snapshot":{
                "threadId":s.thread_id, "terminalId":s.terminal_id, "cwd":s.cwd,
                "worktreePath":s.worktree_path, "pid":s.pid, "history":s.history,
                "status":if s.running { "running" } else { "exited" },
                "cols":s.cols, "rows":s.rows, "exitCode":s.exit_code,
                "exitSignal":null, "label":"", "updatedAt":now_iso()
            }
        }),
        TerminalStreamEvent::Output { thread_id, terminal_id, data } => json!({
            "type":"output", "threadId":thread_id, "terminalId":terminal_id, "data":data
        }),
        TerminalStreamEvent::Exited { thread_id, terminal_id, exit_code } => json!({
            "type":"exited", "threadId":thread_id, "terminalId":terminal_id,
            "exitCode":exit_code, "exitSignal":null
        }),
        TerminalStreamEvent::Cleared { thread_id, terminal_id } => json!({
            "type":"cleared", "threadId":thread_id, "terminalId":terminal_id
        }),
        TerminalStreamEvent::Error { thread_id, terminal_id, message } => json!({
            "type":"error", "threadId":thread_id, "terminalId":terminal_id, "message":message
        }),
    }
}

// Interrupts and connection teardown abort the RPC task, including while it waits for an ACK.
struct Viewer<'a> {
    handle: &'a TerminalViewerHandle,
    detached: bool,
}

impl Drop for Viewer<'_> {
    fn drop(&mut self) {
        if !self.detached {
            let handle = self.handle.clone();
            tokio::spawn(async move { handle.detach().await });
        }
    }
}

pub(super) async fn stream(
    state: &UnifiedServerState,
    id: &RpcRequestId,
    payload: Value,
    observe: bool,
    out: &mpsc::Sender<String>,
    ack: &mut mpsc::Receiver<()>,
    cancel: &mut mpsc::Receiver<()>,
) -> Result<(), String> {
    let mut input: TerminalAttachInput = serde_json::from_value(payload).map_err(|e| e.to_string())?;
    let limit = input.max_history_bytes.and_then(|n| n.try_into().ok());
    let service = &state.terminal;
    let attach = async |i: &TerminalAttachInput| {
        let t = i.thread_id.as_str();
        let k = i.terminal_id.as_str();
        if observe {
            service.observe(t, k, None, limit).await
        } else {
            service.attach(t, k, None, limit).await
        }
    };
    let handle = match attach(&input).await {
        Err(TerminalError::NotFound { .. }) if !observe && input.cwd.is_some() => {
            open(state, &mut input).await?;
            attach(&input).await
        }
        result => result,
    }.map_err(|e| e.to_string())?;
    let mut viewer = Viewer { handle: &handle, detached: false };
    let result = loop {
        let batch = tokio::select! {
            _ = cancel.recv() => break Ok(()),
            _ = out.closed() => break Ok(()),
            batch = handle.next_events() => batch,
        };
        let values = match batch {
            Ok(events) => events.into_iter().map(wire_event).collect::<Vec<_>>(),
            Err(TerminalError::NotFound { .. } | TerminalError::ViewerNotFound(_)) => {
                let closed = json!({"type":"closed", "threadId":input.thread_id, "terminalId":input.terminal_id});
                let frame = RpcFromServer::Chunk { request_id: id.clone(), values: vec![closed] };
                let _ = out.send(serialize_server_frame(&frame)).await;
                break Ok(());
            }
            Err(error) => break Err(error.to_string()),
        };
        let count = values.len();
        let frame = RpcFromServer::Chunk { request_id: id.clone(), values };
        if out.send(serialize_server_frame(&frame)).await.is_err() { break Ok(()); }
        tokio::select! {
            _ = cancel.recv() => break Ok(()),
            _ = out.closed() => break Ok(()),
            received = ack.recv() => if received.is_none() { break Ok(()); },
        }
        match handle.ack(count).await {
            Ok(()) | Err(TerminalError::NotFound { .. } | TerminalError::ViewerNotFound(_)) => {}
            Err(error) => break Err(error.to_string()),
        }
    };
    handle.detach().await;
    viewer.detached = true;
    result
}
