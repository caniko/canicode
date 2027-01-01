use std::sync::Arc;

use async_channel::{Receiver, Sender};
use canicode_protocol::{
    execution_plans::{BudgetConfig, ReviewPolicy},
    execution_runs::ExternalGateStatus,
    primitives::PlanThreadId,
};
use canicode_ui::{
    canicode_ext::execution_plan::{
        ExecutionAction::{self, *}, ExecutionGraphCanvas, ExecutionPlanCapabilities, ExecutionSession,
        HistoryFormat, InspectorAction, NodeStatus, RowKind,
    },
    workspace::DesktopWorkspaceModel,
};
use futures_util::FutureExt;
use serde_json::{Value, json};
use t3_client::{
    PlatformFuture, TransportError, WebSocketCloseFrame, WebSocketMessage, WebSocketStream,
    boxed_platform_future, execution_runs::ConnectionState,
};

const TIME: &str = "2026-01-01T00:00:00Z";

fn fixture() -> (Value, Value) {
    let role = json!({"role":"worker","source":"plan","selection":{"instanceId":"codex","model":"small"},
        "effort":"high","freshContext":true});
    let mut threads = Vec::new();
    let mut nodes = json!({});
    let mut phases = Vec::new();
    let mut states = Vec::new();
    let mut layers = Vec::new();
    let mut edges = Vec::new();
    let mut previous = None::<String>;
    for (ordinal, range) in [1..=13, 14..=16, 17..=19, 20..=22, 23..=25, 26..=28].into_iter().enumerate() {
        let ids: Vec<_> = range.map(|i| format!("T{i}")).collect();
        let phase = format!("p{ordinal}");
        phases.push(json!({"phaseId":phase,"ordinal":ordinal,"label":format!("Wave {}", ordinal+1),"threadIds":ids}));
        states.push(json!({"phaseId":phase,"ordinal":ordinal,"status":if ordinal == 0 {"active"} else {"pending"},
            "approvedThreads":0,"totalThreads":ids.len(),"unconfirmedStopThreads":[]}));
        for id in &ids {
            if let Some(from) = &previous {
                edges.push(json!({"from":from,"to":id}));
            }
            threads.push(json!({"id":id,"displayLabel":&id[1..],"title":id,"kind":"micro","section":"B",
                "dependsOn":previous.as_slice(),"ownedFiles":[],"readOnlyRefs":[],"estPeakContext":500,
                "runWhy":"","reviewWhy":"","prompt":"Build","run":role,"review":role}));
            nodes[id] = json!({"planThreadId":id,"status":if id == "T1" {"running"} else {"pending"},
                "attempt":1,"fixCyclesUsed":0,"runtimeThreadId":null,"reviewerThreadId":null,
                "worktreePath":null,"baseRefSha":null,"headCommitSha":null,"peakTokensObserved":0,
                "handoffs":[],"diffViolations":[],"blockingReason":null,"startedAt":null,"completedAt":null});
        }
        previous = Some(ids[0].clone());
        layers.push(ids);
    }
    let plan = json!({"planId":"plan","source":"Release","compiled":{
        "version":1,"environmentId":"local","projectId":"default","title":"Release",
        "budget":BudgetConfig::DEFAULT,"reviewPolicy":ReviewPolicy::v1(),"handoffMaxWords":250,
        "threads":threads,"edges":edges,"dagLayers":layers,"initialFrontier":layers[0],
        "criticalPath":["T1","T14","T17","T20","T23","T26"],"maxParallelism":13,
        "declaredPhases":phases,"rolesRevision":7,"policySnapshot":"policy",
        "externalGates":[{"gateId":"legal","label":"Clearance","kind":"human_legal","humanOnly":true,"requiredByThreads":["T14"]}]
    }});
    let run = json!({"id":"run","environmentId":"local","projectId":"default","preparedPlanId":"plan",
        "baseBranchRef":"main","maxConcurrency":13,"status":"running","revision":1,
        "createdAt":TIME,"updatedAt":TIME,"completedAt":null,"nodes":nodes,"phaseStates":states});
    (plan, run)
}

// Each RPC or subscription gets its own socket. Dropping its peer ends only that stream.
struct Socket {
    incoming: Receiver<Value>,
    sent: Sender<Value>,
}

impl WebSocketStream for Socket {
    fn send(&mut self, frame: WebSocketMessage) -> PlatformFuture<'_, Result<(), TransportError>> {
        let WebSocketMessage::Text(text) = frame else { panic!("expected text RPC") };
        self.sent.try_send(serde_json::from_str(&text).unwrap()).unwrap();
        boxed_platform_future(async { Ok(()) })
    }

    fn recv(&mut self) -> PlatformFuture<'_, Option<Result<WebSocketMessage, TransportError>>> {
        boxed_platform_future(async {
            self.incoming.recv().await.ok().map(|value| Ok(WebSocketMessage::Text(value.to_string())))
        })
    }

    fn close(&mut self, _: Option<WebSocketCloseFrame>) -> PlatformFuture<'_, Result<(), TransportError>> {
        boxed_platform_future(async { Ok(()) })
    }
}

fn reply(peer: &Sender<Value>, id: i64, value: Value) {
    peer.try_send(json!({"_tag":"Exit","requestId":id,"exit":{"_tag":"Success","value":value}})).unwrap();
}

fn delta(peer: &Sender<Value>, run: &Value) {
    let mut summary = run.clone();
    for key in ["nodes", "phaseStates", "approvalReceipts", "externalGates"] {
        summary.as_object_mut().unwrap().remove(key);
    }
    summary["nodeCount"] = json!(28);
    peer.try_send(json!({"_tag":"Chunk","requestId":2,"values":[{
        "run":summary,"changedNodes":[run["nodes"]["T1"]],"phaseStates":[run["phaseStates"][0]],
        "approvalReceipts":run["approvalReceipts"]
    }]})).unwrap();
}

fn click(canvas: &mut ExecutionGraphCanvas, id: &str) -> ExecutionAction {
    let bounds = canvas.layout.nodes.iter().find(|n| n.id == id).unwrap().bounds;
    let point = canvas.viewport.project([bounds.x + 8., bounds.y + 8.]);
    canvas.pointer_down(point);
    canvas.pointer_up(point).unwrap().execution_action().unwrap()
}

#[test]
fn live_failure_inspection_gap_recovery_gate_and_history() {
    let mut model = DesktopWorkspaceModel::default();
    let env = model.active_environment_id.clone();
    let project = model.active_project_id.clone();
    model.capabilities = ExecutionPlanCapabilities { execution_plans_v1: true, execution_runs_v1: true };
    model.studio.set_capabilities(model.capabilities);
    model.open_execution_plans_route(env.clone(), project.clone(), None, 0).unwrap();
    model.set_execution_permission(&env, true);
    let (sent, requests) = async_channel::unbounded();
    let (peers, sockets) = async_channel::unbounded();
    let session = ExecutionSession::new(env, project, Arc::new(move |env| {
        assert_eq!(env.as_str(), "local");
        let (peer, incoming) = async_channel::unbounded();
        peers.try_send(peer).unwrap();
        let socket = Socket { incoming, sent: sent.clone() };
        boxed_platform_future(async move { Ok(Box::new(socket) as Box<dyn WebSocketStream>) })
    }));
    let (commands, rx) = async_channel::bounded(1);
    let (tx, updates) = async_channel::bounded(1);
    let mut drive = std::pin::pin!(session.drive(rx, tx));
    let mut pump = || assert!(drive.as_mut().now_or_never().is_none());
    let request = |tag: &str| {
        let frame = requests.try_recv().unwrap();
        assert_eq!(frame["tag"], tag);
        frame["payload"].clone()
    };
    let dispatch = |model: &mut DesktopWorkspaceModel, action| {
        let command = model.dispatch_execution(action, "request").unwrap().unwrap();
        commands.try_send(command).unwrap();
    };
    let receive = |model: &mut DesktopWorkspaceModel, reply| {
        let (is_reply, result) = updates.try_recv().unwrap();
        assert_eq!(is_reply, reply);
        model.receive_execution(is_reply, Ok(result.unwrap()))
    };

    let (plan, mut run) = fixture();
    model.studio.run_drawer.run_id = "run".into();
    dispatch(&mut model, Reconnect);
    pump();
    let first = sockets.try_recv().unwrap();
    assert_eq!(request("executionRuns.get")["runId"], "run");
    reply(&first, 1, json!({"run":run}));
    pump();
    assert_eq!(request("executionRuns.events")["afterRevision"], 1);
    assert_eq!(request("executionPlans.get")["planId"], "plan");
    reply(&sockets.try_recv().unwrap(), 1, json!({"plan":plan}));
    pump();
    receive(&mut model, true);
    let drawer = &model.studio.run_drawer;
    let mut canvas = ExecutionGraphCanvas::new(&drawer.plan.as_ref().unwrap().compiled, drawer.live.as_deref());
    assert_eq!(canvas.layout.lanes.len(), 6);
    assert_eq!(canvas.layout.nodes.iter().filter(|n| n.phase.is_some()).count(), 28);
    assert!(!canvas.layout.lanes[1].blocked);

    run["revision"] = json!(2);
    run["status"] = json!("failed");
    run["nodes"]["T1"]["status"] = json!("failed");
    run["nodes"]["T1"]["verificationRecords"] = json!([{"command":"cargo test","exitCode":1,
        "outputDigest":"failed-test","stdoutTail":"","stderrTail":"assertion failed","durationMs":10}]);
    run["phaseStates"][0]["status"] = json!("halted");
    run["phaseStates"][0]["haltedByThread"] = json!("T1");
    run["approvalReceipts"] = json!([{"receiptId":"audit-1","threadId":"T1","planRevision":"v1","workerAttempt":1,
        "reviewCycle":1,"repoCandidateShas":{},"diffDigest":"diff","verificationRecords":[],
        "reviewerIdentity":"reviewer","reviewerModel":"model","reasoningEffort":"high","verdict":"APPROVED",
        "issuedAt":TIME,"valid":false,"invalidatedReason":"new diff"}]);
    delta(&first, &run);
    pump();
    receive(&mut model, false);
    assert_eq!(requests.try_recv().unwrap()["_tag"], "Ack");
    canvas.update_run(model.studio.run_drawer.live.as_deref());
    assert_eq!(canvas.layout.lanes[0].halted_by.as_deref(), Some("T1"));
    assert!(canvas.layout.lanes[1].blocked);
    let status = |c: &ExecutionGraphCanvas, id: &str| c.layout.nodes.iter().find(|n| n.id == id).unwrap().status;
    assert_eq!(status(&canvas, "T1"), NodeStatus::Failed);
    assert_eq!(status(&canvas, "T14"), NodeStatus::BarrierBlocked);
    model.dispatch_execution(click(&mut canvas, "T1"), "select").unwrap();
    let id = PlanThreadId::new("T1").unwrap();
    assert_eq!(model.studio.inspector.selected_thread_id.as_deref(), Some("T1"));
    model.dispatch_execution(InspectFailure(id.clone()), "focus").unwrap();
    let inspector = model.execution_inspector().unwrap();
    assert_eq!(inspector.sections[0].title, "Verification");
    assert!(inspector.sections[0].rows.iter().any(|r| r.value.contains("assertion failed")));
    assert!(inspector.sections[1].rows.iter().any(|r| r.value == "audit-1"));
    assert!(inspector.sections[1].rows.iter().any(|r| r.value == "INVALIDATED: new diff"));

    drop(first);
    pump();
    receive(&mut model, false);
    assert_eq!(model.studio.run_drawer.connection, ConnectionState::Reconnecting);
    assert!(model.dispatch_execution(Retry(id.clone()), "offline").is_err());
    dispatch(&mut model, Reconnect);
    pump();
    let second = sockets.try_recv().unwrap();
    request("executionRuns.get");
    reply(&second, 1, json!({"run":run}));
    pump();
    receive(&mut model, true);
    assert_eq!(request("executionRuns.events")["afterRevision"], 2);
    run["revision"] = json!(5);
    run["status"] = json!("running");
    run["phaseStates"][0]["status"] = json!("active");
    run["phaseStates"][0]["haltedByThread"] = Value::Null;
    run["nodes"]["T1"]["attempt"] = json!(2);
    run["nodes"]["T1"]["status"] = json!("running");
    run["nodes"]["T1"]["verificationRecords"] = json!([]);
    delta(&second, &run);
    pump();
    receive(&mut model, false);
    assert_eq!(model.studio.run_drawer.connection, ConnectionState::Resyncing);
    assert_eq!(model.studio.run_drawer.current_revision(), Some(2));
    assert!(model.dispatch_execution(Retry(id), "stale").is_err());
    assert_eq!(requests.try_recv().unwrap()["_tag"], "Interrupt");
    request("executionRuns.get");
    reply(&second, 3, json!({"run":run}));
    pump();
    receive(&mut model, false);
    assert_eq!(request("executionRuns.events")["afterRevision"], 5);
    assert_eq!(model.studio.run_drawer.connection, ConnectionState::Live);
    assert_eq!(model.studio.inspector.selected_thread_id.as_deref(), Some("T1"));
    canvas.update_run(model.studio.run_drawer.live.as_deref());
    assert!(!canvas.layout.lanes[1].blocked);
    assert_eq!(status(&canvas, "T1"), NodeStatus::Running);
    assert_eq!(status(&canvas, "T14"), NodeStatus::GateBlocked);

    model.dispatch_execution(click(&mut canvas, "legal"), "select").unwrap();
    assert!(model.studio.inspector.selected_thread_id.is_none());
    let gate = model.execution_inspector().unwrap();
    let gate_id = gate.sections[0].rows.iter().find_map(|r| match &r.kind {
        RowKind::Link(InspectorAction::OpenResolveGate(id)) => Some(id.clone()),
        _ => None,
    }).unwrap();
    model.dispatch_execution(OpenGate(gate_id), "open").unwrap();
    let dialog = model.studio.run_drawer.dialog.as_mut().unwrap();
    dialog.evidence_ref = "ticket:42".into();
    dialog.note = "Signed off".into();
    dispatch(&mut model, ResolveGate);
    pump();
    assert_eq!(request("executionRuns.resolveGate"), json!({"projectId":"default","runId":"run","expectedRevision":5,
        "gateId":"legal","status":"satisfied","evidenceRef":"ticket:42","note":"Signed off"}));
    let resolution = json!({"gateId":"legal","status":"satisfied","resolvedBy":"Ada","actorKind":"human",
        "evidenceRef":"ticket:42","note":"Signed off","resolvedAt":TIME});
    reply(&sockets.try_recv().unwrap(), 1, json!({"runId":"run","revision":6,"resolution":resolution}));
    pump();
    request("executionRuns.get");
    run["revision"] = json!(6);
    run["externalGates"] = json!([resolution]);
    let third = sockets.try_recv().unwrap();
    reply(&third, 1, json!({"run":run}));
    pump();
    receive(&mut model, true);
    assert_eq!(request("executionRuns.events")["afterRevision"], 6);
    assert!(model.studio.run_drawer.dialog.is_none());
    canvas.update_run(model.studio.run_drawer.live.as_deref());
    assert_eq!(status(&canvas, "legal"), NodeStatus::Gate(ExternalGateStatus::Satisfied));
    let inspector = model.execution_inspector().unwrap();
    assert!(inspector.sections[0].rows.iter().any(|r| r.value == "ticket:42"));
    assert!(!inspector.sections[0].rows.iter().any(|r| matches!(r.kind, RowKind::Link(_))));
    dispatch(&mut model, Export(HistoryFormat::Json));
    pump();
    let history: Value = serde_json::from_str(&receive(&mut model, true).unwrap()).unwrap();
    assert_eq!(history["revision"], 6);
    let gap = &history["attemptGaps"][0];
    assert_eq!(gap["planThreadId"], "T1");
    assert_eq!(gap["lastObservedRevision"], 2);
    assert_eq!(gap["lastObservedVerificationRecords"][0]["exitCode"], 1);
    assert!(history["previousAttempts"]["T1"].is_null());
    assert_eq!(history["approvalReceipts"][0]["receiptId"], "audit-1");
    assert_eq!(history["externalGates"][0], resolution);
    drop(commands);
    assert!(drive.as_mut().now_or_never().is_some());
}
