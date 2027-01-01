use std::{collections::VecDeque, sync::{Arc, Mutex}};

use canicode_protocol::{
    execution_plans::{BudgetConfig, ReviewPolicy},
    primitives::{EnvironmentId, PlanThreadId, ThreadId},
};
use canicode_ui::{
    canicode_ext::execution_plan::{ExecutionPlanCapabilities, StudioPane, run_drawer::{
        ExecutionAction::{self, *}, ExecutionCommand, ExecutionSession, HistoryFormat,
    }},
    workspace::DesktopWorkspaceModel,
};
use futures_util::FutureExt;
use serde_json::{Value, json};
use t3_client::{PlatformFuture, TransportError, WebSocketCloseFrame, WebSocketMessage, WebSocketStream, boxed_platform_future};

const TIME: &str = "2026-01-01T00:00:00Z";

fn plan() -> Value {
    let role = json!({"role":"worker","source":"plan","selection":{"instanceId":"codex","model":"small"},"effort":"high","freshContext":true});
    json!({"planId":"plan", "source":"Build", "compiled":{
        "version":1,"environmentId":"local","projectId":"default","title":"Build",
        "budget":BudgetConfig::DEFAULT,"reviewPolicy":ReviewPolicy::v1(),"handoffMaxWords":250,
        "threads":[{"id":"T1","displayLabel":"1","title":"Build","kind":"micro","section":"B",
            "dependsOn":[],"ownedFiles":[],"readOnlyRefs":[],"estPeakContext":500,"runWhy":"", "reviewWhy":"",
            "prompt":"Build","run":role,"review":role}],
        "edges":[],"waves":[["T1"]],"criticalPath":["T1"],"maxParallelism":1,"initialFrontier":["T1"],
        "declaredPhases":[{"phaseId":"build","ordinal":0,"label":"Build","threadIds":["T1"]}],
        "externalGates":[{"gateId":"legal","label":"Clearance","kind":"human_legal","requiredByThreads":["T1"]}],
        "rolesRevision":7,"policySnapshot":"policy"
    }})
}

fn run(revision: u64, status: &str, phase: &str) -> Value {
    json!({"id":"run","environmentId":"local","projectId":"default","preparedPlanId":"plan",
        "baseBranchRef":"main","maxConcurrency":16,"status":status,"revision":revision,
        "createdAt":TIME,"updatedAt":TIME,"completedAt":null,
        "nodes":{"T1":{"planThreadId":"T1","status":"failed","attempt":1,"fixCyclesUsed":0,
            "runtimeThreadId":null,"reviewerThreadId":null,"worktreePath":null,"baseRefSha":null,
            "headCommitSha":null,"peakTokensObserved":0,"handoffs":[],"diffViolations":[],
            "blockingReason":"test failed","startedAt":TIME,"completedAt":TIME,
            "verificationRecords":[{"command":"cargo test","exitCode":1,"outputDigest":"failed-test",
                "stdoutTail":"","stderrTail":"panic","durationMs":10}]}},
        "phaseStates":[{"phaseId":"build","ordinal":0,"status":phase,"approvedThreads":0,"totalThreads":1,
            "haltedByThread":"T1","haltReason":"test failed","unconfirmedStopThreads":[]}],
        "approvalReceipts":[{"receiptId":"audit-1","threadId":"T1","planRevision":"v1","workerAttempt":1,
            "reviewCycle":1,"repoCandidateShas":{},"diffDigest":"diff","verificationRecords":[],
            "reviewerIdentity":"reviewer","reviewerModel":"model","reasoningEffort":"high","verdict":"APPROVED",
            "issuedAt":TIME,"valid":false,"invalidatedReason":"new diff"}]
    })
}

fn resolution() -> Value {
    json!({"gateId":"legal","status":"satisfied","resolvedBy":"operator","actorKind":"human",
        "evidenceRef":"ticket:42","note":"signed off","resolvedAt":TIME})
}

#[derive(Default)]
struct Wire {
    sent: Vec<Value>,
    incoming: VecDeque<Value>,
}

struct Socket(Arc<Mutex<Wire>>);
impl WebSocketStream for Socket {
    fn send(&mut self, message: WebSocketMessage) -> PlatformFuture<'_, Result<(), TransportError>> {
        let WebSocketMessage::Text(text) = message else { panic!("expected a text request") };
        self.0.lock().unwrap().sent.push(serde_json::from_str(&text).unwrap());
        boxed_platform_future(async { Ok(()) })
    }
    fn recv(&mut self) -> PlatformFuture<'_, Option<Result<WebSocketMessage, TransportError>>> {
        let frame = self.0.lock().unwrap().incoming.pop_front();
        boxed_platform_future(async move {
            match frame {
                Some(value) => Some(Ok(WebSocketMessage::Text(value.to_string()))),
                None => std::future::pending().await,
            }
        })
    }
    fn close(&mut self, _: Option<WebSocketCloseFrame>) -> PlatformFuture<'_, Result<(), TransportError>> {
        boxed_platform_future(async { Ok(()) })
    }
}

struct Fixture {
    model: DesktopWorkspaceModel,
    session: ExecutionSession,
    wire: Arc<Mutex<Wire>>,
}

impl Fixture {
    fn new() -> Self {
        let mut model = DesktopWorkspaceModel::default();
        model.capabilities = ExecutionPlanCapabilities { execution_plans_v1: true, execution_runs_v1: true };
        model.studio.set_capabilities(model.capabilities);
        let wire = Arc::new(Mutex::new(Wire::default()));
        let source = wire.clone();
        let session = ExecutionSession::new(model.active_environment_id.clone(), model.active_project_id.clone(), Arc::new(move |_| {
            let socket = Socket(source.clone());
            boxed_platform_future(async move { Ok(Box::new(socket) as Box<dyn WebSocketStream>) })
        }));
        Self { model, session, wire }
    }

    fn reply(&self, id: u64, value: Value) {
        self.wire.lock().unwrap().incoming.push_back(json!({"_tag":"Exit","requestId":id,"exit":{"_tag":"Success","value":value}}));
    }

    fn dispatch(&mut self, action: ExecutionAction) -> Option<String> {
        let command = self.model.dispatch_execution(action.clone(), "request-1").unwrap()?;
        assert!(self.model.execution_blocked(&action).is_some());
        let update = self.session.execute(command).now_or_never().expect("missing scripted response").unwrap();
        self.model.receive_execution(true, Ok(update))
    }

    fn reconnect(&mut self, run: Value) {
        self.model.studio.run_drawer.run_id = "run".into();
        self.reply(1, json!({"run":run}));
        if self.model.studio.run_drawer.plan.is_none() {
            self.reply(1, json!({"plan":plan()}));
        }
        self.dispatch(Reconnect);
    }

    fn take(&self, tag: &str) -> Value {
        let frame = self.wire.lock().unwrap().sent.remove(0);
        assert_eq!(frame["tag"], tag);
        frame["payload"].clone()
    }
}

#[test]
fn validate_prepare_start_pause_resume_cancel_use_authoritative_revisions() {
    let mut f = Fixture::new();
    let req = f.model.studio.coordinator.reset_source("Build".into(), 1).unwrap();
    let response = f.model.plan_processor.process(req);
    let _ = f.model.studio.coordinator.receive_response(response);
    let graph = json!({"document":{"title":"Build","budget":BudgetConfig::DEFAULT,"roles":[],"threads":[],
        "sourceMap":{"sectionA":{"start":0,"end":5,"line":1},"threads":[]}},
        "analysis":{"edges":[],"waves":[],"criticalPath":[],"maxParallelism":0,"initialFrontier":[]}});
    f.reply(1, json!({"graph":graph,"diagnostics":[],"bindings":[],"rolesRevision":7,"policySnapshot":"policy"}));
    f.reply(2, json!({"plan":plan(),"diagnostics":[]}));
    f.dispatch(Prepare);
    assert_eq!(f.take("executionPlans.check")["source"], "Build");
    let prepare = f.take("executionPlans.prepare");
    assert_eq!(prepare["expectedRolesRevision"], 7);
    assert_eq!(prepare["expectedPolicySnapshot"], "policy");
    assert_eq!(prepare["expectedBindings"], json!([]));
    for value in [0, 17] {
        f.model.studio.run_drawer.concurrency = value;
        assert!(f.model.dispatch_execution(Start, "start").is_err());
    }
    for value in [1, 16] {
        f.model.studio.run_drawer.concurrency = value;
        assert_eq!(f.model.execution_blocked(&Start), None);
    }
    for _ in 0..2 { f.reply(1, json!({"run":run(1,"running","active")})); }
    f.dispatch(Start);
    let start = f.take("executionRuns.start");
    assert_eq!(start["maxConcurrency"], 16);
    assert_eq!(start["preparedPlanId"], "plan");
    assert_eq!(start["expectedRolesRevision"], 7);
    assert_eq!(f.take("executionRuns.get")["runId"], "run");
    assert_eq!(f.take("executionRuns.events")["afterRevision"], 1);
    for (action, method, revision, status) in [
        (Pause,"executionRuns.pause",2,"paused"), (Resume,"executionRuns.resume",3,"running"),
        (Cancel,"executionRuns.cancel",4,"cancelled"),
    ] {
        f.reply(1, json!({"run":run(revision,status,"active")}));
        f.dispatch(action);
        assert_eq!(f.take(method)["expectedRevision"], revision - 1);
    }
    assert!(f.model.dispatch_execution(Pause,"pause").is_err());

    let mut restarted = run(1, "running", "active");
    restarted["id"] = json!("next-run");
    f.reply(1, json!({"run":restarted}));
    f.reply(1, json!({"run":null}));
    f.dispatch(Start);
    assert_eq!(f.model.studio.run_drawer.run_id, "next-run");
    assert!(f.model.dispatch_execution(Start, "duplicate").is_err());
    assert!(f.model.dispatch_execution(Pause, "disconnected").is_err());
    assert!(f.model.execution_blocked(&Reconnect).is_none());
}

#[test]
fn failure_focus_gate_evidence_retry_and_history_share_the_live_run() {
    let mut f = Fixture::new();
    let id = PlanThreadId::new("T1").unwrap();
    let mut waiting = run(3, "running", "active");
    waiting["nodes"]["T1"]["status"] = json!("blocked");
    f.reconnect(waiting);
    assert_eq!(f.take("executionRuns.get")["runId"], "run");
    assert_eq!(f.take("executionRuns.events")["afterRevision"], 3);
    assert_eq!(f.take("executionPlans.get")["planId"], "plan");
    assert!(f.model.dispatch_execution(Retry(id.clone()), "retry").is_err());
    f.dispatch(SelectGate("legal".into()));
    assert_eq!(f.model.execution_inspector().unwrap().sections[0].title,"External gate");
    f.dispatch(OpenGate("legal".into()));
    for (evidence,note) in [(" ","signed off"),("ticket:42","\t")] {
        let d = f.model.studio.run_drawer.dialog.as_mut().unwrap();
        d.evidence_ref = evidence.into();
        d.note = note.into();
        assert!(f.model.dispatch_execution(ResolveGate,"resolve").is_err());
    }
    f.dispatch(DismissGate);
    f.dispatch(OpenGate("legal".into()));
    let dialog = f.model.studio.run_drawer.dialog.as_mut().unwrap();
    assert!(dialog.evidence_ref.is_empty());
    dialog.evidence_ref = " ticket:42 ".into();
    dialog.note = "signed off ".into();
    f.reply(1, json!({"runId":"run","revision":4,"resolution":resolution()}));
    let mut resolved = run(4, "running", "active");
    resolved["nodes"]["T1"]["status"] = json!("running");
    resolved["externalGates"] = json!([resolution()]);
    f.reply(1, json!({"run":resolved}));
    f.dispatch(ResolveGate);
    assert!(f.model.studio.run_drawer.dialog.is_none());
    assert_eq!(f.take("executionRuns.resolveGate"), json!({"projectId":"default","runId":"run","expectedRevision":3,
        "gateId":"legal","status":"satisfied","evidenceRef":"ticket:42","note":"signed off"}));
    f.take("executionRuns.get");
    assert_eq!(f.take("executionRuns.events")["afterRevision"], 4);
    assert!(f.model.dispatch_execution(OpenGate("legal".into()), "repeat").is_err());
    let mut failed = run(5, "failed", "halted");
    failed["externalGates"] = json!([resolution()]);
    failed["nodes"]["T1"]["reviewerThreadId"] = json!("reviewer");
    failed["nodes"]["T1"]["fixCyclesUsed"] = json!(2);
    f.reconnect(failed);
    f.take("executionRuns.get");
    assert_eq!(f.take("executionRuns.events")["afterRevision"], 5);
    f.dispatch(SelectThread(id.clone()));
    f.model.studio.active_pane = StudioPane::Source;
    f.dispatch(InspectFailure(id.clone()));
    assert_eq!(f.model.studio.active_pane, StudioPane::Canvas);
    assert_eq!(f.model.studio.inspector.selected_thread_id.as_deref(), Some("T1"));
    let view = f.model.execution_inspector().unwrap();
    assert_eq!(view.sections[0].title, "Verification");
    assert!(view.sections[0].rows.iter().any(|r| r.value.contains("panic")));
    let mut retried = resolved;
    retried["revision"] = json!(6);
    retried["nodes"]["T1"]["attempt"] = json!(2);
    f.reply(1, json!({"run":retried}));
    f.dispatch(Retry(id));
    let retry = f.take("executionRuns.retryNode");
    assert_eq!(retry["planThreadId"], "T1");
    assert_eq!(retry["expectedRevision"], 5);
    let history: Value = serde_json::from_str(&f.dispatch(Export(HistoryFormat::Json)).unwrap()).unwrap();
    assert_eq!(history["previousAttempts"]["T1"]["1"]["status"], "failed");
    assert_eq!(history["approvalReceipts"][0]["valid"], false);
    let md = f.dispatch(Export(HistoryFormat::Markdown)).unwrap();
    for text in ["audit-1", "ticket:42", "T1 attempt 1", "T1 attempt 2"] { assert!(md.contains(text)); }
}

#[test]
fn failed_reconnect_keeps_the_old_subscription_live_for_gap_recovery() {
    let mut f = Fixture::new();
    let id = PlanThreadId::new("T1").unwrap();
    let mut first = run(1, "paused", "halted_unconfirmed_stop");
    first["externalGates"] = json!([resolution()]);
    f.reconnect(first.clone());
    f.take("executionRuns.get"); f.take("executionRuns.events"); f.take("executionPlans.get");
    assert!(f.model.execution_blocked(&Retry(id.clone())).unwrap().contains("unconfirmed"));
    assert!(f.model.studio.run_drawer.build_retry_node_input(&id).is_none());
    assert!(!f.model.studio.run_drawer.node_rows()[0].can_retry);
    assert!(f.model.dispatch_execution(Resume,"resume").is_err());
    f.dispatch(InspectFailure(id.clone()));
    assert!(f.model.dispatch_execution(Cancel, "cancel").is_err());
    assert!(f.model.dispatch_execution(OpenGate("legal".into()), "gate").is_err());
    let mut confirmed = first;
    confirmed["status"] = json!("failed");
    confirmed["phaseStates"][0]["status"] = json!("halted");
    confirmed["revision"] = json!(3);
    f.reconnect(confirmed.clone());
    assert_eq!(f.take("executionRuns.get")["runId"], "run");
    assert_eq!(f.take("executionRuns.events")["afterRevision"], 3);
    assert_eq!(f.model.execution_blocked(&Retry(id.clone())),None);
    assert_eq!(f.model.studio.inspector.selected_thread_id.as_deref(),Some("T1"));
    f.reply(1, json!({"run":null}));
    let reconnect = f.model.dispatch_execution(Reconnect, "reconnect").unwrap().unwrap();
    let result = f.session.execute(reconnect).now_or_never().unwrap();
    assert!(result.is_err());
    f.model.receive_execution(true, result);
    f.take("executionRuns.get");
    confirmed["revision"] = json!(5);
    let mut summary = confirmed.clone();
    for key in ["nodes","phaseStates","externalGates","approvalReceipts"] { summary.as_object_mut().unwrap().remove(key); }
    summary["nodeCount"] = json!(1);
    f.wire.lock().unwrap().incoming.push_back(json!({"_tag":"Chunk","requestId":2,"values":[{"run":summary,"changedNodes":[]}]}));
    f.reply(3,json!({"run":confirmed}));
    let (_commands, requests) = async_channel::bounded(1);
    let (updates, results) = async_channel::bounded(4);
    assert!(f.session.drive(requests,updates).now_or_never().is_none());
    let (reply, gap) = results.try_recv().unwrap();
    f.model.receive_execution(reply, gap);
    assert!(f.model.dispatch_execution(Retry(id),"stale").is_err());
    let (reply, snapshot) = results.try_recv().unwrap();
    f.model.receive_execution(reply, snapshot);
    assert_eq!(f.model.studio.run_drawer.current_revision(), Some(5));
    let sent = &f.wire.lock().unwrap().sent;
    assert_eq!(sent[0]["_tag"], "Interrupt");
    assert_eq!(sent[1]["tag"], "executionRuns.get");
    assert_eq!(sent[2]["payload"]["afterRevision"], 5);
}

#[test]
fn live_phase_barriers_reject_stale_gate_consent_and_ineligible_retries() {
    let mut f = Fixture::new();
    let gate = OpenGate("legal".into());
    let retry = Retry(PlanThreadId::new("T1").unwrap());
    f.reconnect(run(1, "paused", "active"));
    f.dispatch(gate.clone());
    let dialog = f.model.studio.run_drawer.dialog.as_mut().unwrap();
    dialog.note = "signed".into();
    dialog.evidence_ref = "ticket".into();
    f.reconnect(run(2, "running", "active"));
    assert!(f.model.dispatch_execution(ResolveGate, "stale").unwrap_err().contains("Run changed"));
    f.dispatch(DismissGate);

    for (revision, status, phase) in [
        (3, "failed", "active"),
        (5, "paused", "halted"),
        (7, "running", "halted"),
        (9, "running", "halted_unconfirmed_stop"),
        (11, "failed", "halted"),
    ] {
        let mut snapshot = run(revision, status, phase);
        f.reconnect(snapshot.clone());
        for action in [gate.clone(), Pause, Resume, Cancel, retry.clone()] {
            assert!(f.model.dispatch_execution(action, "blocked").is_err());
        }
        snapshot["revision"] = json!(revision + 1);
        snapshot["externalGates"] = json!([resolution()]);
        if status == "failed" && phase == "halted" {
            snapshot["phaseStates"][0]["unconfirmedStopThreads"] = json!(["T1"]);
        }
        f.reconnect(snapshot);
        assert!(f.model.dispatch_execution(retry.clone(), "blocked").is_err());
    }
}

#[test]
fn switching_environments_requires_a_fresh_operator_grant_even_after_reconnect() {
    let mut f = Fixture::new();
    let local = f.model.active_environment_id.clone();
    let remote = EnvironmentId::new("remote").unwrap();
    let capabilities = f.model.capabilities;
    let thread = ThreadId::new("thread").unwrap();
    f.model.select_thread(remote.clone(), thread.clone());
    f.model.select_thread(local.clone(), thread);
    f.model.capabilities = capabilities;
    f.model.studio.set_capabilities(capabilities);
    f.model.set_execution_permission(&remote, true);
    f.reconnect(run(1, "running", "active"));
    assert_eq!(f.model.execution_blocked(&Pause), Some("Operator permission required."));
    f.model.set_execution_permission(&local, true);
    assert_eq!(f.model.execution_blocked(&Pause), None);
    f.model.set_execution_permission(&local, false);
    assert!(f.model.dispatch_execution(Pause, "revoked").is_err());
}

#[test]
fn reconnect_uses_the_displayed_plan_for_preparation_and_implicit_wave_retries() {
    for (source, phase) in [
        ("# Release\n## Thread 1: Setup\n", "wave-0"),
        ("# Release\n## Thread 1: Setup\n- Wave: 2\n", "wave-2"),
    ] {
        let mut f = Fixture::new();
        let req = f.model.studio.coordinator.reset_source("Older draft".into(), 1).unwrap();
        let response = f.model.plan_processor.process(req);
        f.model.studio.coordinator.receive_response(response);
        let mut prepared = plan();
        prepared["source"] = json!(source);
        prepared["compiled"]["declaredPhases"] = json!([]);
        let mut failed = run(3, "failed", "halted");
        failed["phaseStates"][0]["phaseId"] = json!(phase);
        failed["externalGates"] = json!([resolution()]);
        f.model.studio.run_drawer.run_id = "run".into();
        f.reply(1, json!({"run":failed}));
        f.reply(1, json!({"plan":prepared}));
        f.dispatch(Reconnect);
        let id = PlanThreadId::new("T1").unwrap();
        assert_eq!(f.model.execution_blocked(&Retry(id)), None);
        f.model.studio.active_pane = StudioPane::Source;
        let Some(ExecutionCommand::Prepare(input, _)) =
            f.model.dispatch_execution(Prepare, "prepare").unwrap() else { panic!("expected prepare") };
        assert_eq!(input.source, source);
        assert_eq!(f.model.studio.coordinator.snapshot().source, "Older draft");
    }
}
