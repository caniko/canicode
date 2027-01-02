#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use canicode_protocol::auth::AuthEnvironmentScope::{
    self, OrchestrationOperate, OrchestrationRead,
};
use canicode_protocol::environment::ROUTE_WEBSOCKET;
use canicode_protocol::execution_plans::{
    BudgetConfig, DeclaredPhase, ExternalGateKind, ExternalGateSpec, RepoAccessMode,
    RepositoryBinding, ReviewPolicy,
};
use canicode_protocol::execution_runs::*;
use canicode_protocol::primitives::*;
use canicode_protocol::wire::PROTOCOL_VERSION_TEXT;
use canicode_server::auth::{
    AuthService, AuthServiceConfig, ClientPresentation, PAIRING_LINK_SUBJECT, ServerMode,
    ServerSecretStore,
};
use canicode_server::execution_runs::repository::{
    CreateRunAtomicInput, RunBindings, TransitionMutations, pending_node_state,
};
use canicode_server::http::{assets::AssetService, router::build_environment_descriptor};
use canicode_server::storage::{Storage, StorageConfig, StorageError};
use canicode_server::ws::{UnifiedServerInit, UnifiedServerState, build_unified_router};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};
use tracing_subscriber::fmt::format::FmtSpan;

const AT: &str = "2026-01-01T00:00:00.000Z";
const PLAN: &str = "# private-plan-726";
const DIFF: &str = "+private-diff-234";
const HANDOFF: &str = "private-handoff-138";
const NOTE: &str = "private-gate-note-581";
const THREADS: [&str; 8] = ["T1", "T2", "0-Delta", "4A", "4B", "S1A", "S1B", "Final-Gate"];

// Matching the parent's flag is not isolation: concurrent servers also share tracing callsites.
fn isolated(test: &str, value: &str) -> bool {
    if std::env::var("CANICODE_WS_ISOLATED_TEST").as_deref() == Ok(test) {
        assert_eq!(std::env::var("CANICODE_EXECUTION_RUNS").as_deref(), Ok(value));
        return true;
    }
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", test, "--quiet"])
        .env("CANICODE_WS_ISOLATED_TEST", test)
        .env("CANICODE_EXECUTION_RUNS", value)
        .status()
        .unwrap();
    assert!(status.success());
    false
}

struct Server {
    state: UnifiedServerState,
    url: String,
    task: tokio::task::JoinHandle<()>,
    _dir: tempfile::TempDir,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.state.ws_shutdown.cancel();
        self.task.abort();
    }
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

impl Server {
    async fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().to_owned();
        let storage = Storage::open(StorageConfig::file(state_dir.join("statev2.sqlite"))).unwrap();
        let secrets = Arc::new(ServerSecretStore::new(state_dir.join("secrets")).unwrap());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let auth = Arc::new(
            AuthService::new(
                storage.clone(),
                secrets.clone(),
                AuthServiceConfig {
                    mode: ServerMode::Web,
                    host: Some("127.0.0.1".into()),
                    port: address.port(),
                    state_dir: state_dir.clone(),
                    environment_id: "local".into(),
                    development: false,
                    extra_trusted_origins: vec![],
                },
            )
            .unwrap(),
        );
        let state = UnifiedServerState::build(UnifiedServerInit {
            auth,
            storage,
            environment_id: "local".into(),
            descriptor: Arc::new(build_environment_descriptor(
                "local".into(),
                "test".into(),
                "1.0.0".into(),
            )),
            assets: Arc::new(
                AssetService::new(secrets, state_dir.join("attachments"), None).unwrap(),
            ),
            base_dir: state_dir.clone(),
            cwd: Some(state_dir.clone()),
            state_dir,
            server_version: "1.0.0".into(),
            managed_policy: None,
            managed_policy_summary: None,
            bootstrap: None,
            hostname: None,
            env: BTreeMap::new(),
            is_tty: false,
            json_mode: false,
        })
        .unwrap();
        let router = build_unified_router(state.clone());
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Self {
            state,
            task,
            _dir: dir,
            url: format!(
                "ws://{address}{ROUTE_WEBSOCKET}?orchestrationProtocol={PROTOCOL_VERSION_TEXT}"
            ),
        }
    }

    async fn connect(&self, subject: &str, scopes: &[AuthEnvironmentScope]) -> Socket {
        let auth = &self.state.auth;
        let credential = auth
            .issue_pairing_credential(
                scopes.to_vec(),
                subject.into(),
                None,
                None,
                chrono::Duration::minutes(1),
            )
            .await
            .unwrap();
        let token = auth
            .exchange_bootstrap_for_access_token(
                &credential.credential,
                None,
                ClientPresentation::default(),
                None,
            )
            .await
            .unwrap();
        let mut req = self.url.as_str().into_client_request().unwrap();
        req.headers_mut().insert(
            "authorization",
            format!("Bearer {}", token.access_token).parse().unwrap(),
        );
        connect_async(req).await.unwrap().0
    }

    async fn seed(&self) {
        let role = json!({"role":"worker", "source":"plan", "effort":"high", "freshContext":true,
            "selection":{"instanceId":"ohmypi", "model":"openai-codex/gpt-6.3-astra"}});
        let thread = |id: &str| {
            json!({
                "id":id, "displayLabel":id, "title":id, "kind":"micro", "section":"B", "dependsOn":[],
                "ownedFiles":[], "readOnlyRefs":[], "estPeakContext":100, "runWhy":"work", "reviewWhy":"verify",
                "prompt":PLAN, "run":role, "review":role
            })
        };
        let compiled = serde_json::from_value(json!({
            "version":1, "environmentId":"local", "projectId":"p", "title":"Run", "budget":BudgetConfig::DEFAULT,
            "reviewPolicy":ReviewPolicy::v1(), "handoffMaxWords":250, "threads":THREADS.map(thread),
            "edges":[], "waves":[THREADS], "criticalPath":["T1"], "maxParallelism":THREADS.len(),
            "initialFrontier":THREADS, "rolesRevision":1, "policySnapshot":null
        })).unwrap();
        self.state
            .execution_runs
            .repository()
            .create_run_with_inputs(
                CreateRunAtomicInput {
                    project_id: ProjectId::new("p").unwrap(),
                    run_id: ExecutionRunId::new("r").unwrap(),
                    request_id: TrimmedNonEmptyString::new("request").unwrap(),
                    request_hash: "hash".into(),
                    environment_id: EnvironmentId::new("local").unwrap(),
                    prepared_plan_id: TrimmedNonEmptyString::new("plan").unwrap(),
                    base_branch_ref: GitRefName::new("main").unwrap(),
                    max_concurrency: ExecutionMaxConcurrency::new(1).unwrap(),
                    compiled,
                    root_sha: GitCommitSha::new("a".repeat(40)).unwrap(),
                    workspace_root: CanonicalAbsPath::new("/repo").unwrap(),
                    created_at: IsoDateTime::new(AT).unwrap(),
                },
                RunBindings {
                    declared_phases: vec![DeclaredPhase {
                        phase_id: "build".into(),
                        ordinal: 1,
                        label: "Build".into(),
                        thread_ids: THREADS.map(String::from).into(),
                    }],
                    external_gates: vec![ExternalGateSpec {
                        gate_id: "legal".into(),
                        label: "Legal".into(),
                        kind: ExternalGateKind::HumanLegal,
                        human_only: true,
                        required_by_threads: vec!["T2".into()],
                    }],
                    repositories: vec![RepositoryBinding {
                        repo_id: "project".into(),
                        workspace_root: "/repo".into(),
                        base_revision: None,
                        access: RepoAccessMode::ReadWrite,
                    }],
                    root_shas: BTreeMap::from([(
                        "project".into(),
                        GitCommitSha::new("a".repeat(40)).unwrap(),
                    )]),
                },
            )
            .await
            .unwrap();
    }

    async fn record_evidence(&self) {
        let mut node = pending_node_state(PlanThreadId::new("T1").unwrap());
        node.handoffs.push(canicode_protocol::p5::HandoffManifest {
            thread_id: node.plan_thread_id.clone(),
            continuation_index: 1,
            word_count: 3,
            summary: HANDOFF.into(),
            changed_files: vec!["private-path".into()],
            verification_results: "passed".into(),
            remaining_work: "none".into(),
            created_at: IsoDateTime::new(AT).unwrap(),
        });
        let record = VerificationCommandRecord {
            command: "cargo test".into(),
            exit_code: 0,
            output_digest: "digest".into(),
            stdout_tail: DIFF.into(),
            stderr_tail: String::new(),
            duration_ms: 17,
        };
        let receipt = |id: &str| ApprovalReceipt {
            receipt_id: id.into(),
            thread_id: id.into(),
            plan_revision: "plan".into(),
            worker_attempt: 1,
            review_cycle: 1,
            repo_candidate_shas: BTreeMap::new(),
            diff_digest: "diff".into(),
            verification_records: vec![record.clone()],
            reviewer_identity: "reviewer".into(),
            reviewer_model: "model".into(),
            reasoning_effort: "high".into(),
            verdict: ReviewVerdict::Approved,
            issued_at: AT.into(),
            valid: true,
            invalidated_reason: None,
        };
        self.state
            .execution_runs
            .repository()
            .commit_transition(
                0,
                TransitionMutations {
                    project_id: ProjectId::new("p").unwrap(),
                    run_id: ExecutionRunId::new("r").unwrap(),
                    next_status: ExecutionRunStatus::Running,
                    approval_receipts: THREADS.map(receipt).into(),
                    changed_nodes: vec![ExecutionRunNodeState {
                        node,
                        repo_worktrees: BTreeMap::from([("project".into(), "/worktree".into())]),
                        repo_candidate_shas: BTreeMap::from([("project".into(), "c".repeat(40))]),
                        verification_records: vec![record],
                    }],
                    phase_states: vec![],
                    receipt_invalidations: vec![],
                    external_gates: vec![],
                    updated_at: IsoDateTime::new(AT).unwrap(),
                    completed_at: None,
                    audit_events: vec![],
                },
            )
            .await
            .unwrap();
    }
}

async fn recv(ws: &mut Socket) -> Value {
    let frame = tokio::time::timeout(Duration::from_secs(5), ws.next())
        .await
        .expect("RPC reply")
        .unwrap()
        .unwrap();
    let value: Value = serde_json::from_slice(&frame.into_data()).unwrap();
    assert_eq!(value["requestId"], 1);
    value
}

async fn request(ws: &mut Socket, method: &str, payload: Value) -> Value {
    let frame = json!({"_tag":"Request", "id":1, "tag":method, "payload":payload, "headers":[]});
    ws.send(Message::Text(frame.to_string().into()))
        .await
        .unwrap();
    recv(ws).await
}

fn success(mut frame: Value) -> Value {
    assert_eq!(frame["exit"]["_tag"], "Success", "{frame}");
    frame["exit"]["value"].take()
}

fn failure(frame: Value) -> Value {
    assert_eq!(frame["exit"]["_tag"], "Failure", "{frame}");
    frame["exit"]["cause"][0]["error"].clone()
}

fn events(mut frame: Value) -> Vec<ExecutionRunsEventsResult> {
    assert_eq!(frame["_tag"], "Chunk", "{frame}");
    serde_json::from_value(frame["values"].take()).unwrap()
}

#[tokio::test]
async fn gated_methods() {
    if !isolated("gated_methods", "true") {
        return;
    }
    let server = Server::start().await;
    let mut operator = server
        .connect(
            PAIRING_LINK_SUBJECT,
            &[OrchestrationRead, OrchestrationOperate],
        )
        .await;
    for method in EXECUTION_RUNS_WS_METHODS {
        let err = failure(request(&mut operator, method, json!({})).await);
        assert_eq!(err["_tag"], "ExecutionRunsDisabledError", "{method}");
    }
}

#[tokio::test]
async fn operator_scopes() {
    if !isolated("operator_scopes", "1") {
        return;
    }
    let agents = [
        ("worker", OrchestrationOperate),
        ("reviewer", OrchestrationOperate),
        ("agent:worker", OrchestrationRead),
        ("unknown", OrchestrationOperate),
    ];
    let server = Server::start().await;
    server.seed().await;
    let mut reader = server
        .connect(PAIRING_LINK_SUBJECT, &[OrchestrationRead])
        .await;
    let mut operator = server
        .connect(PAIRING_LINK_SUBJECT, &[OrchestrationOperate])
        .await;
    for method in EXECUTION_RUNS_WS_METHODS {
        let (client, required) = match method {
            "executionRuns.get"
            | "executionRuns.list"
            | "executionRuns.events"
            | "executionRuns.evidence" => (&mut operator, "orchestration:read"),
            _ => (&mut reader, "orchestration:operate"),
        };
        assert_eq!(
            failure(request(client, method, json!({})).await)["requiredScope"],
            required,
            "{method}"
        );
    }
    for (subject, scope) in agents {
        let mut agent = server.connect(subject, &[scope]).await;
        let err = failure(request(&mut agent, "executionRuns.resolveGate", json!({
            "projectId":"p", "runId":"r", "gateId":"legal", "expectedRevision":0, "status":"satisfied",
        })).await);
        assert_eq!(err["_tag"], "FORBIDDEN", "{subject}");
    }
}

#[derive(Default, Clone)]
struct Capture(Arc<Mutex<Vec<u8>>>);
impl std::io::Write for Capture {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn replay_and_evidence() {
    if !isolated("replay_and_evidence", "1") {
        return;
    }
    let trace = Capture::default();
    let writer = trace.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_env_filter("canicode_server=trace")
        .with_writer(move || writer.clone())
        .with_span_events(FmtSpan::NEW | FmtSpan::CLOSE)
        .finish();
    let _guard = tracing::subscriber::set_default(subscriber);
    let server = Server::start().await;
    server.seed().await;
    let mut operator = server
        .connect(PAIRING_LINK_SUBJECT, &[OrchestrationOperate])
        .await;
    let read = || server.connect(PAIRING_LINK_SUBJECT, &[OrchestrationRead]);
    let mut reader = read().await;
    let mut stream = read().await;
    let key = json!({"projectId":"p", "runId":"r"});
    let after = |revision: u64| json!({"projectId":"p", "runId":"r", "afterRevision":revision});
    let command =
        |revision: u64| json!({"projectId":"p", "runId":"r", "expectedRevision":revision});
    let initial = events(request(&mut stream, "executionRuns.events", key.clone()).await);
    assert_eq!(initial[0].run.revision, 0);
    assert_eq!(initial[0].changed_nodes.len(), THREADS.len());
    let start = json!({"projectId":"p", "requestId":"init", "preparedPlanId":"missing", "baseBranchRef":"main",
        "maxConcurrency":1, "expectedRolesRevision":0, "expectedPolicySnapshot":PLAN});
    assert_eq!(
        failure(request(&mut operator, "executionRuns.start", start).await)["_tag"],
        "ExecutionRunNotFoundError"
    );
    let list = success(request(&mut reader, "executionRuns.list", json!({"projectId":"p"})).await);
    assert_eq!(list["runs"][0]["id"], "r");
    // Commit one revision without a scheduler broadcast; the next live delta must repair the jump.
    server.record_evidence().await;
    let paused = success(request(&mut operator, "executionRuns.pause", command(1)).await);
    assert_eq!(paused["run"]["status"], "paused");
    let changes = events(recv(&mut stream).await);
    assert_eq!(
        changes.iter().map(|d| d.run.revision).collect::<Vec<_>>(),
        [1, 2]
    );
    let evidence: ExecutionRunsEvidenceResult = serde_json::from_value(success(
        request(
            &mut reader,
            "executionRuns.evidence",
            json!({"projectId":"p", "runId":"r", "planThreadId":"T1"}),
        )
        .await,
    ))
    .unwrap();
    assert_eq!(evidence.revision, 2);
    assert_eq!(evidence.verification_records[0].stdout_tail, DIFF);
    assert_eq!(evidence.approval_receipts.len(), 1);
    assert_eq!(evidence.approval_receipts[0].thread_id, "T1");
    for id in THREADS {
        let input = json!({"projectId":"p", "runId":"r", "planThreadId":id});
        let result = success(request(&mut reader, "executionRuns.evidence", input).await);
        assert_eq!(result["planThreadId"], id);
        assert_eq!(result["approvalReceipts"].as_array().unwrap().len(), 1);
        assert_eq!(result["approvalReceipts"][0]["threadId"], id);
    }
    let gate = json!({"projectId":"p", "runId":"r", "gateId":"legal", "status":"satisfied",
        "expectedRevision":2, "note":NOTE, "evidenceRef":"ticket:5"});
    let mut spoof = gate.clone();
    spoof["resolvedBy"] = json!("client");
    assert_eq!(
        failure(request(&mut operator, "executionRuns.resolveGate", spoof).await)["_tag"],
        "ExecutionRunInvalidError"
    );
    let resolved: ExecutionRunsResolveGateResult = serde_json::from_value(success(
        request(&mut operator, "executionRuns.resolveGate", gate.clone()).await,
    ))
    .unwrap();
    assert_eq!(resolved.revision, 3);
    assert_eq!(resolved.resolution.actor_kind, "human");
    assert_eq!(resolved.resolution.note.as_deref(), Some(NOTE));
    assert_eq!(
        events(recv(&mut stream).await)[0].external_gates,
        [resolved.resolution]
    );
    assert_eq!(
        failure(request(&mut operator, "executionRuns.resolveGate", gate).await)["_tag"],
        "ExecutionRunConflictError"
    );
    // Repository bindings are immutable run metadata on get, not event fields.
    let baseline: ExecutionRunsGetResult = serde_json::from_value(success(
        request(&mut reader, "executionRuns.get", key.clone()).await,
    ))
    .unwrap();
    let repositories = baseline.run.unwrap().repositories;
    assert_eq!(repositories[0].repo_id, "project");
    stream.close(None).await.unwrap();
    let mut reconnect = read().await;
    let replay = events(request(&mut reconnect, "executionRuns.events", after(0)).await);
    assert_eq!(
        replay.iter().map(|d| d.run.revision).collect::<Vec<_>>(),
        [1, 2, 3]
    );
    let mut nodes = BTreeMap::new();
    let mut receipts = BTreeMap::new();
    let mut phases = BTreeMap::new();
    for delta in initial.iter().chain(&replay) {
        for entry in &delta.changed_nodes {
            nodes.insert(entry.node.plan_thread_id.clone(), entry.clone());
        }
        for receipt in &delta.approval_receipts {
            receipts.insert(&receipt.receipt_id, receipt);
        }
        for phase in &delta.phase_states {
            phases.insert(&phase.phase_id, phase);
        }
    }
    let current: ExecutionRunsGetResult = serde_json::from_value(success(
        request(&mut reader, "executionRuns.get", key).await,
    ))
    .unwrap();
    let run = current.run.unwrap();
    assert_eq!(run.repositories, repositories);
    assert_eq!(run.nodes, nodes);
    for id in THREADS {
        assert_eq!(run.nodes[&PlanThreadId::new(id).unwrap()].node.plan_thread_id.as_str(), id);
    }
    assert_eq!(run.external_gates, replay[2].external_gates);
    assert!(run.approval_receipts.iter().eq(receipts.into_values()));
    assert!(run.phase_states.iter().eq(phases.into_values()));
    assert_eq!(run.status, replay[2].run.status);
    assert_eq!(
        failure(request(&mut reader, "executionRuns.events", after(4)).await)["_tag"],
        "ExecutionRunFutureRevisionError"
    );
    assert_eq!(
        failure(
            request(
                &mut reader,
                "executionRuns.events",
                json!({"projectId":"other", "runId":"r", "afterRevision":0})
            )
            .await
        )["_tag"],
        "ExecutionRunNotFoundError"
    );
    server
        .state
        .storage
        .write(|conn| {
            conn.execute(
                "DELETE FROM execution_run_revisions WHERE run_id='r' AND revision=2",
                [],
            )?;
            Ok::<_, StorageError>(())
        })
        .await
        .unwrap();
    let mut gap = read().await;
    let resync = events(request(&mut gap, "executionRuns.events", after(1)).await);
    assert_eq!(resync.len(), 1);
    let snapshot = &resync[0];
    assert!(snapshot.resync_required);
    assert_eq!(snapshot.earliest_available_revision, Some(1));
    assert_eq!(snapshot.run.revision, 3);
    assert_eq!(
        snapshot.changed_nodes,
        run.nodes.into_values().collect::<Vec<_>>()
    );
    assert_eq!(snapshot.phase_states, run.phase_states);
    assert_eq!(snapshot.approval_receipts, run.approval_receipts);
    assert_eq!(snapshot.external_gates, run.external_gates);
    let mut equal = read().await;
    let wait =
        tokio::spawn(async move { request(&mut equal, "executionRuns.events", after(3)).await });
    let cancelled = success(request(&mut operator, "executionRuns.cancel", command(3)).await);
    assert_eq!(cancelled["run"]["status"], "cancelled");
    for frame in [
        wait.await.unwrap(),
        recv(&mut gap).await,
        recv(&mut reconnect).await,
    ] {
        let delta = events(frame);
        assert_eq!(delta.len(), 1);
        assert_eq!(delta[0].run.revision, 4);
        assert!(!delta[0].resync_required);
    }
    for name in ["executionRuns.resume", "executionRuns.retryNode"] {
        let mut input = command(4);
        if name.ends_with("retryNode") {
            input["planThreadId"] = json!("4A");
        }
        assert_eq!(
            failure(request(&mut operator, name, input).await)["_tag"],
            "ExecutionRunFailedError"
        );
    }
    let captured = String::from_utf8(trace.0.lock().unwrap().clone()).unwrap();
    for method in EXECUTION_RUNS_WS_METHODS {
        assert!(captured.contains(method), "missing method span {method}");
    }
    for secret in [PLAN, HANDOFF, DIFF, NOTE, "private-path"] {
        assert!(!captured.contains(secret), "execution payload in telemetry");
    }
}
