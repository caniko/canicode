use canicode_protocol::execution_runs::{
    ExecutionRun, ExecutionRunsEventsResult, ExecutionRunsGetInput,
};
use canicode_protocol::primitives::{ExecutionRunId, PlanThreadId};
use futures_util::FutureExt;
use serde_json::{Value, json};
use t3_client::{
    PlatformFuture, TransportError, WebSocketCloseFrame, WebSocketMessage, WebSocketStream,
    boxed_platform_future,
    execution_runs::{ConnectionState, DeltaOutcome, ExecutionRunStore, ExecutionRunSync, RunState},
};

fn summary(revision: u64) -> Value {
    json!({
        "id":"run", "projectId":"project", "environmentId":"env", "preparedPlanId":"plan",
        "baseBranchRef":"main", "maxConcurrency":2, "status":"running", "revision":revision,
        "createdAt":"2026-01-01T00:00:00Z", "updatedAt":"2026-01-01T00:01:00Z",
        "completedAt":null, "nodeCount":2
    })
}

fn verification(digest: &str) -> Value {
    json!({"command":"cargo test", "exitCode":0, "outputDigest":digest, "stdoutTail":"ok",
        "stderrTail":"", "durationMs":10})
}

fn node(thread: &str, attempt: u64) -> Value {
    json!({
        "planThreadId":thread, "attempt":attempt, "status":"running", "fixCyclesUsed":0,
        "runtimeThreadId":null, "reviewerThreadId":null, "worktreePath":null, "baseRefSha":null,
        "headCommitSha":null, "peakTokensObserved":0, "handoffs":[], "diffViolations":[],
        "blockingReason":null, "startedAt":null, "completedAt":null,
        "verificationRecords":[verification(&format!("digest-{thread}-{attempt}"))]
    })
}

fn phase(id: &str, ordinal: usize, status: &str, approved: u32) -> Value {
    json!({"phaseId":id, "ordinal":ordinal, "status":status, "approvedThreads":approved,
        "totalThreads":13, "haltedByThread":null, "haltReason":null, "unconfirmedStopThreads":[]})
}

fn receipt(id: &str, valid: bool) -> Value {
    json!({"receiptId":id, "threadId":"T1", "planRevision":"v1", "workerAttempt":1,
        "reviewCycle":1, "repoCandidateShas":{"repo":"candidate"}, "diffDigest":"diff-1",
        "verificationRecords":[verification("review-digest")], "reviewerIdentity":"reviewer",
        "reviewerModel":"model", "reasoningEffort":"high", "verdict":"APPROVED",
        "issuedAt":"2026-01-01T00:01:00Z", "valid":valid, "invalidatedReason":(!valid).then_some("new diff")})
}

fn gate(status: &str) -> Value {
    json!({"gateId":"deploy", "status":status, "resolvedBy":"operator", "actorKind":"user",
        "evidenceRef":"ticket", "note":"checked", "resolvedAt":"2026-01-01T00:01:00Z"})
}

fn snapshot(revision: u64) -> ExecutionRun {
    let mut run = summary(revision);
    run.as_object_mut().unwrap().remove("nodeCount");
    run["nodes"] = json!({"T1":node("T1", 1), "T2":node("T2", 1)});
    run["phaseStates"] = json!([
        phase("first", 1, "active", 12),
        phase("next", 2, "pending", 0),
        phase("last", 3, "pending", 0)
    ]);
    run["approvalReceipts"] = json!([receipt("r1", true)]);
    run["externalGates"] = json!([gate("satisfied")]);
    serde_json::from_value(run).unwrap()
}

fn event(revision: u64) -> Value {
    json!({"run":summary(revision), "changedNodes":[]})
}

fn delta(value: Value) -> ExecutionRunsEventsResult {
    serde_json::from_value(value).unwrap()
}

#[test]
fn contiguous_updates_keep_other_entries_and_export_attempts_and_invalidations() {
    let mut store = ExecutionRunStore::default();
    let mut run = snapshot(1);
    let mut failed = node("T1", 1);
    failed["status"] = json!("failed");
    run.nodes.insert(
        PlanThreadId::new("T1").unwrap(),
        serde_json::from_value(failed.clone()).unwrap(),
    );
    let id = run.id.clone();
    assert!(store.apply_snapshot(run));
    let mut halted = phase("next", 2, "halted_unconfirmed_stop", 3);
    halted["haltedByThread"] = json!("T2");
    halted["haltReason"] = json!("review rejected");
    halted["unconfirmedStopThreads"] = json!(["T2"]);
    let mut change = event(2);
    change["changedNodes"] = json!([node("T1", 2)]);
    change["phaseStates"] = json!([phase("first", 1, "approved", 13), halted]);
    change["approvalReceipts"] = json!([receipt("r1", false), receipt("r2", true)]);
    change["externalGates"] = json!([gate("revoked")]);
    assert_eq!(store.apply_delta(delta(change)), DeltaOutcome::Applied);
    let state = store.get(&id).unwrap();
    assert!(state.phase_is_blocked("last"));
    assert!(!state.phase_is_blocked("first"));
    let history = store.export_history_json(&id).unwrap();
    for revision in [2, 1] {
        let mut old = event(revision);
        old["changedNodes"] = json!([node("T1", 1)]);
        old["approvalReceipts"] = json!([receipt("r1", true)]);
        assert_eq!(store.apply_delta(delta(old)), DeltaOutcome::Ignored);
    }
    assert_eq!(history, store.export_history_json(&id).unwrap());
    let json: Value = serde_json::from_str(&history).unwrap();
    assert_eq!(json["revision"], 2);
    assert_eq!(json["nodes"]["T1"], node("T1", 2));
    assert_eq!(json["nodes"]["T2"], node("T2", 1));
    assert_eq!(json["previousAttempts"]["T1"]["1"], failed);
    assert_eq!(json["attemptGaps"], json!([]));
    assert_eq!(json["phaseStates"][1], halted);
    assert_eq!(
        json["approvalReceipts"],
        json!([receipt("r1", false), receipt("r2", true)])
    );
    assert_eq!(json["externalGates"], json!([gate("revoked")]));
    let markdown = store.export_history_markdown(&id).unwrap();
    for text in [
        "13/13 APPROVED",
        "review rejected",
        "unconfirmedStopThreads",
        "T1 attempt 2",
        "digest-T1-1",
        "digest-T1-2",
        "review-digest",
        "revoked",
        "operator",
        "new diff",
        "\"r2\": valid",
    ] {
        assert!(markdown.contains(text), "missing {text}");
    }
}

#[derive(Default)]
struct Socket {
    sent: Vec<Value>,
}

impl WebSocketStream for Socket {
    fn send(
        &mut self,
        message: WebSocketMessage,
    ) -> PlatformFuture<'_, Result<(), TransportError>> {
        let WebSocketMessage::Text(text) = message else {
            panic!("expected text RPC")
        };
        self.sent.push(serde_json::from_str(&text).unwrap());
        boxed_platform_future(async { Ok(()) })
    }

    fn recv(&mut self) -> PlatformFuture<'_, Option<Result<WebSocketMessage, TransportError>>> {
        unreachable!("caller supplies the frame")
    }

    fn close(
        &mut self,
        _: Option<WebSocketCloseFrame>,
    ) -> PlatformFuture<'_, Result<(), TransportError>> {
        unreachable!("caller owns the socket")
    }
}

struct Session {
    store: ExecutionRunStore,
    sync: ExecutionRunSync,
    socket: Socket,
    id: ExecutionRunId,
}

impl Session {
    fn live() -> Self {
        let target: ExecutionRunsGetInput =
            serde_json::from_value(json!({"runId":"run", "projectId":"project"})).unwrap();
        let mut s = Self {
            store: ExecutionRunStore::default(),
            id: target.run_id.clone(),
            sync: ExecutionRunSync::new(target),
            socket: Socket::default(),
        };
        s.connect();
        assert_eq!(s.socket.sent[0]["tag"], "executionRuns.get");
        s.receive(snapshot_reply(1, &snapshot(3))).unwrap();
        assert_eq!(s.socket.sent[1]["tag"], "executionRuns.events");
        assert_eq!(
            s.socket.sent[1]["payload"],
            json!({"projectId":"project", "runId":"run", "afterRevision":3})
        );
        s
    }

    fn connect(&mut self) {
        self.sync
            .connect(&mut self.store, &mut self.socket)
            .now_or_never()
            .unwrap()
            .unwrap();
    }

    fn receive(&mut self, frame: Value) -> anyhow::Result<bool> {
        let msg = WebSocketMessage::Text(frame.to_string());
        self.sync
            .on_message(&mut self.store, &mut self.socket, Some(Ok(msg)))
            .now_or_never()
            .unwrap()
    }

    fn state(&self) -> &RunState {
        self.store.get(&self.id).unwrap()
    }
}

fn snapshot_reply(request: i64, run: &ExecutionRun) -> Value {
    json!({"_tag":"Exit", "requestId":request, "exit":{"_tag":"Success", "value":{"run":run}}})
}

fn chunk(request: i64, events: Vec<Value>) -> Value {
    json!({"_tag":"Chunk", "requestId":request, "values":events})
}

#[test]
fn gap_or_explicit_flag_interrupts_once_and_replays_from_full_snapshot() {
    for explicit in [false, true] {
        let mut s = Session::live();
        let mut change = event(if explicit { 4 } else { 6 });
        change["resyncRequired"] = json!(explicit);
        change["changedNodes"] = json!([node("T1", 9)]);
        assert!(s.receive(chunk(2, vec![change, event(7)])).unwrap());
        assert_eq!(s.state().connection_state, ConnectionState::Resyncing);
        assert_eq!(s.state().run, Some(snapshot(3)));
        assert_eq!(s.socket.sent[2], json!({"_tag":"Interrupt", "requestId":2}));
        assert_eq!(s.socket.sent[3]["tag"], "executionRuns.get");
        assert!(!s.receive(chunk(2, vec![event(8)])).unwrap());
        assert!(!s.receive(snapshot_reply(1, &snapshot(9))).unwrap());
        assert_eq!(s.socket.sent.len(), 4);
        s.receive(snapshot_reply(3, &snapshot(7))).unwrap();
        assert_eq!(s.socket.sent[4]["payload"]["afterRevision"], 7);
        assert!(s.receive(chunk(4, vec![event(8), event(9)])).unwrap());
        assert!(!s.receive(chunk(4, vec![event(9)])).unwrap());
        assert_eq!(s.state().last_revision(), Some(9));
        assert_eq!(
            s.socket.sent.last().unwrap(),
            &json!({"_tag":"Ack", "requestId":4})
        );
    }
}

#[test]
fn reconnect_replaces_the_graph_and_preserves_selection() {
    let mut s = Session::live();
    let selected = PlanThreadId::new("T2").unwrap();
    s.store.selection_mut(&s.id).unwrap().node_id = Some(selected.clone());
    assert!(
        s.sync
            .on_message(&mut s.store, &mut s.socket, None)
            .now_or_never()
            .unwrap()
            .is_err()
    );
    assert_eq!(s.state().connection_state, ConnectionState::Reconnecting);
    assert_eq!(s.state().last_revision(), Some(3));
    s.socket = Socket::default();
    s.connect();
    assert_eq!(s.socket.sent[0]["tag"], "executionRuns.get");
    let mut rebuilt = snapshot(30);
    rebuilt.nodes.insert(
        selected.clone(),
        serde_json::from_value(node("T2", 2)).unwrap(),
    );
    rebuilt.phase_states.remove(0);
    rebuilt.approval_receipts.clear();
    rebuilt.external_gates.clear();
    s.receive(snapshot_reply(3, &rebuilt)).unwrap();
    assert_eq!(s.state().run.as_ref(), Some(&rebuilt));
    assert_eq!(s.state().selection.node_id, Some(selected));
    assert_eq!(s.state().connection_state, ConnectionState::Live);
    assert_eq!(s.socket.sent[1]["payload"]["afterRevision"], 30);
    let history: Value =
        serde_json::from_str(&s.store.export_history_json(&s.id).unwrap()).unwrap();
    assert_eq!(history["previousAttempts"], json!({}));
    assert_eq!(
        history["attemptGaps"],
        json!([{
            "planThreadId":"T2", "firstAttempt":1, "nextObservedAttempt":2,
            "lastObservedRevision":3, "lastObservedVerificationRecords":[verification("digest-T2-1")]
        }])
    );
    let markdown = s.store.export_history_markdown(&s.id).unwrap();
    assert!(markdown.contains("T2: outcome unknown from attempt 1 until attempt 2"));
    assert!(markdown.contains("digest-T2-1"));
    s.sync.disconnect(&mut s.store);
    assert_eq!(s.state().connection_state, ConnectionState::Disconnected);
}

#[test]
fn stale_get_cannot_clear_a_gap_or_start_a_resync_loop() {
    let mut s = Session::live();
    s.receive(chunk(2, vec![event(8)])).unwrap();
    assert!(s.receive(snapshot_reply(3, &snapshot(7))).is_err());
    assert_eq!(s.state().connection_state, ConnectionState::Reconnecting);
    assert_eq!(s.socket.sent.len(), 4);
    s.connect();
    assert!(s.receive(snapshot_reply(4, &snapshot(2))).is_err());
    assert_eq!(s.state().run, Some(snapshot(3)));
    s.connect();
    s.receive(snapshot_reply(5, &snapshot(8))).unwrap();
    assert_eq!(s.state().last_revision(), Some(8));
}

#[test]
fn server_replay_gap_needs_a_newer_cursor_before_resubscription() {
    let mut s = Session::live();
    s.receive(
        json!({"_tag":"Exit", "requestId":2, "exit":{"_tag":"Failure",
        "cause":[{"_tag":"Fail", "error":{"_tag":"ExecutionRunRevisionGapError"}}]}}),
    )
    .unwrap();
    assert_eq!(s.socket.sent[2]["tag"], "executionRuns.get");
    assert!(s.receive(snapshot_reply(3, &snapshot(3))).is_err());
    assert_eq!(s.socket.sent.len(), 3);
}
