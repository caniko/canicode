#![cfg(unix)]
#![forbid(unsafe_code)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use axum::{body::Body, http::Request};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use canicode_protocol::execution_plans::{BudgetConfig, ReviewPolicy};
use canicode_protocol::execution_runs::*;
use canicode_protocol::p5::{ExecutionNodeStatus, WireEffortLevel};
use canicode_protocol::primitives::*;
use canicode_server::auth::{AuthService, AuthServiceConfig, ServerMode, ServerSecretStore};
use canicode_server::execution_runs::repository::{CreateRunAtomicInput, RevisionTransitionInput};
use canicode_server::execution_runs::scheduler::{
    ExecutionWorkerRuntime, WorkerLaunchRequest, WorkerTurnOutcome,
};
use canicode_server::http::{assets::AssetService, router::build_environment_descriptor};
use canicode_server::mcp::{McpClientAccess, McpInvocationScope};
use canicode_server::policy::paperclip::*;
use canicode_server::providers::ohmypi::{
    OhMyPiLaunchSettings, OhMyPiRuntime, WorkerProfileConfig,
};
use canicode_server::storage::{Storage, StorageConfig, StorageError};
use canicode_server::traits::{ProviderRuntime, RunId as ProviderRunId, TraitError};
use canicode_server::ws::{
    UnifiedServerInit, UnifiedServerState, build_unified_router, spawn_orchestration_worker,
};
use chrono::Utc;
use ed25519_dalek::{Signer, SigningKey};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::time::timeout;
use tower::ServiceExt;

const AT: &str = "2026-01-01T00:00:00.000Z";
const MODEL: &str = "openai-codex/gpt-6.3-astra";
const PACKET: &str = "Review only this diff.";

fn key() -> SigningKey {
    SigningKey::from_bytes(&[71; 32])
}

fn sign(claim: &Value, purpose: &str) -> String {
    let body = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claim).unwrap());
    let signature = key().sign(format!("{purpose}.{body}").as_bytes());
    format!("{body}.{}", URL_SAFE_NO_PAD.encode(signature.to_bytes()))
}

async fn server(dir: &Path, worker: Option<Arc<dyn ExecutionWorkerRuntime>>) -> UnifiedServerState {
    let storage = Storage::open(StorageConfig::file(dir.join("statev2.sqlite"))).unwrap();
    let path = dir.canonicalize().unwrap();
    storage
        .write(move |conn| {
            conn.execute(
                "INSERT OR IGNORE INTO projection_projects
                    (project_id,title,workspace_root,scripts_json,created_at,updated_at)
                 VALUES ('p','Project',?1,'[]',?2,?2)",
                (path.to_str().unwrap(), AT),
            )?;
            Ok::<_, StorageError>(())
        })
        .await
        .unwrap();
    let secrets = Arc::new(ServerSecretStore::new(dir.join("secrets")).unwrap());
    let auth = Arc::new(
        AuthService::new(
            storage.clone(),
            secrets.clone(),
            AuthServiceConfig {
                mode: ServerMode::Web,
                host: Some("127.0.0.1".into()),
                port: 0,
                state_dir: dir.into(),
                environment_id: "local".into(),
                development: false,
                extra_trusted_origins: vec![],
            },
        )
        .unwrap(),
    );
    let pem = dir.join("admission.pem");
    fs::write(&pem, ed25519_spki_pem(&key().verifying_key())).unwrap();
    let mut omp = OhMyPiLaunchSettings::interactive_only(dir.join("omp"));
    omp.enforce_nix_launcher_pattern = false;
    omp.supplied_only = Some(WorkerProfileConfig {
        launcher_path: dir.join("omp"),
        listener_socket: dir.join("health.sock"),
        admitted_root: None,
        expected_profile_name: "supplied_only.v1".into(),
        expected_model: MODEL.into(),
        configured_efforts: vec![WireEffortLevel::Xhigh],
    });
    let state = UnifiedServerState::build_with_runtimes(
        UnifiedServerInit {
            auth,
            storage,
            environment_id: "local".into(),
            descriptor: Arc::new(build_environment_descriptor(
                "local".into(),
                "test".into(),
                "1.0.0".into(),
            )),
            assets: Arc::new(AssetService::new(secrets, dir.join("attachments"), None).unwrap()),
            base_dir: dir.into(),
            cwd: Some(dir.into()),
            state_dir: dir.into(),
            server_version: "1.0.0".into(),
            managed_policy: None,
            managed_policy_summary: None,
            bootstrap: None,
            hostname: None,
            env: [(
                ADMISSION_PUBLIC_KEY_FILE_ENV.into(),
                pem.to_str().unwrap().into(),
            )]
            .into(),
            is_tty: false,
            json_mode: false,
        },
        omp,
        worker,
    )
    .unwrap();
    state
        .mcp_auth
        .register_token(
            "client".into(),
            McpInvocationScope::outside_client("local", "operator", McpClientAccess::FullAccess),
        )
        .await;
    state
        .mcp_auth
        .register_token(
            "parent".into(),
            McpInvocationScope::thread_session("local", "parent", "session"),
        )
        .await;
    state
}

async fn call(
    state: &UnifiedServerState,
    tool: &str,
    args: &Value,
    admission: Option<&str>,
) -> Value {
    let bearer = if tool == "delegate_task" {
        "parent"
    } else {
        "client"
    };
    let mut request = Request::post("/mcp")
        .header("content-type", "application/json")
        .header("mcp-protocol-version", "2026-07-28")
        .header("authorization", format!("Bearer {bearer}"));
    if let Some(token) = admission {
        request = request.header(ADMISSION_HEADER, token);
    }
    let rpc = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":tool,"arguments":args}});
    let response = build_unified_router(state.clone())
        .oneshot(request.body(Body::from(rpc.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    if bytes.is_empty() && status.is_client_error() {
        return json!({"error":status.as_u16()});
    }
    let mut body: Value = serde_json::from_slice(&bytes).unwrap();
    if let Some(mut result) = body.get_mut("result").map(Value::take) {
        if result["isError"] == true {
            result
        } else {
            assert!(
                result["content"].is_array(),
                "MCP tools/call result must include content array: {result}"
            );
            result
                .get_mut("structuredContent")
                .map(Value::take)
                .expect("MCP tools/call result must include structuredContent")
        }
    } else {
        body
    }
}

fn acp(dir: &Path, finish: &str) {
    let launcher = dir.join("omp");
    fs::write(
        &launcher,
        format!(
            r#"#!/bin/sh
set -eu
if [ "$1" = --version ]; then echo 1.0; exit; fi
read -r init
echo '{{"jsonrpc":"2.0","id":1,"result":{{}}}}'
read -r session
echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"observed"}}}}'
read -r prompt
{finish}
"#
        ),
    )
    .unwrap();
    fs::set_permissions(launcher, fs::Permissions::from_mode(0o700)).unwrap();
}

#[tokio::test]
async fn signed_launch_and_live_cancel_replay_once() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let events = dir.join("events");
    nix::unistd::mkfifo(&events, nix::sys::stat::Mode::S_IRWXU).unwrap();
    let mut pipe = BufReader::new(
        tokio::net::unix::pipe::OpenOptions::new()
            .read_write(true)
            .open_receiver(events)
            .unwrap(),
    )
    .lines();
    acp(
        dir,
        r#"echo "$session" >> launches
printf '%s\n' "$prompt" > events
read -r cancel
printf '%s\n' "$cancel" > events
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"cancelled"}}'"#,
    );
    let state = server(dir, None).await;
    let now = Utc::now().timestamp();
    let opts = json!([{"id":"thinking","value":"medium"}]);
    let claim = json!({"action":"start","environmentId":"local","projectId":"p","projectUpdatedAt":AT,
        "workspaceRoot":dir.canonicalize().unwrap(),"requestId":"launch-1","expiresAt":now+300,
        "primary":{"providerInstanceId":"ohmypi","model":MODEL,"options":opts}});
    let args = json!({"title":"Dispatch","projectId":"p","message":"go",
        "modelSelection":{"instanceId":"ohmypi","model":MODEL,"options":opts}});
    let token = sign(&claim, ADMISSION_PURPOSE_LAUNCH);
    let unsigned = call(&state, ADMITTED_LAUNCH_TOOL, &args, None).await;
    assert!(unsigned["isError"] == true || unsigned.get("error").is_some());
    let mut alternate = args.clone();
    alternate["worktreePath"] = json!(dir.join("unregistered"));
    let denied = call(&state, ADMITTED_LAUNCH_TOOL, &alternate, Some(&token)).await;
    assert_eq!(denied["isError"], true, "{denied}");
    let mut bad = vec![
        "invalid.token".into(),
        sign(&claim, ADMISSION_PURPOSE_SANDBOX),
    ];
    for (field, value) in [
        ("expiresAt", json!(now - 1)),
        ("expiresAt", json!(now + 600)),
        ("environmentId", json!("remote")),
        ("workspaceRoot", json!(dir.join("other"))),
        ("projectUpdatedAt", json!("old")),
    ] {
        let mut invalid = claim.clone();
        invalid[field] = value;
        bad.push(sign(&invalid, ADMISSION_PURPOSE_LAUNCH));
    }
    for invalid in bad {
        let reply = call(&state, ADMITTED_LAUNCH_TOOL, &args, Some(&invalid)).await;
        assert!(
            reply["isError"] == true || reply.get("error").is_some(),
            "{reply}"
        );
    }
    let mut missing = claim.clone();
    missing["projectId"] = json!("missing");
    let mut other = args.clone();
    other["projectId"] = json!("missing");
    assert_eq!(
        call(
            &state,
            ADMITTED_LAUNCH_TOOL,
            &other,
            Some(&sign(&missing, ADMISSION_PURPOSE_LAUNCH))
        )
        .await["isError"],
        true
    );
    let mut pending = claim.clone();
    pending["requestId"] = json!("pending");
    let pending = call(
        &state,
        ADMITTED_LAUNCH_TOOL,
        &args,
        Some(&sign(&pending, ADMISSION_PURPOSE_LAUNCH)),
    )
    .await;
    let stopped = call(
        &state,
        "t3_thread_interrupt",
        &json!({"threadId":pending["threadId"]}),
        None,
    )
    .await;
    assert!(stopped["receiptId"].is_string(), "{stopped}");
    let launch = || call(&state, ADMITTED_LAUNCH_TOOL, &args, Some(&token));
    let (a, b) = tokio::join!(launch(), launch());
    assert_eq!(a["projectId"], "p", "{a}");
    assert_eq!(a, b);
    let mut mutated = args.clone();
    mutated["message"] = json!("changed");
    let conflict = call(&state, ADMITTED_LAUNCH_TOOL, &mutated, Some(&token)).await;
    assert_eq!(conflict["isError"], true, "{conflict}");
    let tid = ThreadId::new(a["threadId"].as_str().unwrap()).unwrap();
    let run = a["runId"].as_str().unwrap();
    let worker = spawn_orchestration_worker(state.clone(), "http://127.0.0.1".into());
    let next = async || {
        timeout(Duration::from_secs(5), pipe.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
    };
    let mut next = next;
    assert!(next().await.contains("session/prompt"));
    let cancel = json!({"threadId":tid,"runId":run});
    let wrong = json!({"threadId":tid,"runId":"different"});
    assert_eq!(
        call(&state, "t3_thread_interrupt", &wrong, None).await["isError"],
        true
    );
    let receipt = call(&state, "t3_thread_interrupt", &cancel, None).await;
    assert_eq!(receipt["runId"], run, "{receipt}");
    assert!(next().await.contains("session/cancel"));
    assert!(
        state
            .mcp_state
            .paperclip
            .is_run_cancelled(tid.as_str(), run)
            .await
            .unwrap()
    );
    worker.abort();
    let _ = worker.await;
    drop(state);
    let reopened = server(dir, None).await;
    assert_eq!(
        a,
        call(&reopened, ADMITTED_LAUNCH_TOOL, &args, Some(&token)).await
    );
    let replay = call(&reopened, "t3_thread_interrupt", &cancel, None).await;
    assert!(receipt["receiptId"].is_string());
    assert_eq!(receipt["receiptId"], replay["receiptId"]);
    assert_eq!(replay["replayed"], true);
    let projection = reopened
        .orchestration
        .store
        .load_thread_projection(&tid)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(projection.runs.len(), 1);
    assert_eq!(projection.runs[0]["status"], "cancelled");
    let projects = call(&reopened, "t3_project_list", &json!({"cursor":0,"limit":100}), None).await;
    assert_eq!(projects["projects"][0]["id"], "p", "{projects}");
    assert!(projects.get("nextCursor").is_some_and(Value::is_null), "{projects}");
    let listed = call(&reopened, "t3_thread_list", &json!({"projectId":"p","limit":100,"cursor":0}), None).await;
    assert!(listed["threads"].as_array().is_some_and(|t| t.iter().any(|x| x["threadId"] == tid.as_str())), "{listed}");
    assert!(listed.get("nextCursor").is_some_and(Value::is_null), "{listed}");
    assert!(listed["total"].as_u64().is_some_and(|n| n >= 1), "{listed}");
    let waited = call(&reopened, "t3_thread_wait", &json!({"threadId":tid,"runId":run,"timeoutMs":1000,"untilDelegatedWorkSettled":true}), None).await;
    assert_eq!(waited["timedOut"], false, "{waited}");
    assert_eq!(waited["status"], "cancelled", "{waited}");
    assert_eq!(waited["resultRun"]["runId"], run, "{waited}");
    let read = call(&reopened, "t3_thread_read", &json!({"threadId":tid,"view":"messages","limit":100,"runLimit":50,"afterPosition":-1}), None).await;
    assert_eq!(read["thread"]["threadId"], tid.as_str(), "{read}");
    assert_eq!(read["thread"]["status"], "cancelled", "{read}");
    assert_eq!(read["recentRuns"][0]["runId"], run, "{read}");
    assert_eq!(read["recentRuns"][0]["ordinal"], 1, "{read}");
    assert_eq!(read["items"][0]["visibility"], "local", "{read}");
    assert_eq!(read["items"][0]["sourceThreadId"], tid.as_str(), "{read}");
    assert_eq!(read["items"][0]["status"], "completed", "{read}");
    assert_eq!(replay["status"], "cancelled", "{replay}");
    let launches = fs::read_to_string(dir.join("launches")).unwrap();
    assert_eq!(launches.lines().count(), 1);
    let session: Value = serde_json::from_str(&launches).unwrap();
    assert_eq!(session["params"]["cwd"], json!(dir.canonicalize().unwrap()));
    assert_eq!(session["params"]["model"], MODEL);
    assert_eq!(session["params"]["effort"], "medium");

    // An ACP notification alone is not a terminal acknowledgement.
    acp(
        dir,
        r#"printf '%s\n' "$prompt" > events
read -r cancel
exit 1"#,
    );
    let mut failing = claim;
    failing["requestId"] = json!("unconfirmed");
    let failing = call(
        &reopened,
        ADMITTED_LAUNCH_TOOL,
        &args,
        Some(&sign(&failing, ADMISSION_PURPOSE_LAUNCH)),
    )
    .await;
    let worker = spawn_orchestration_worker(reopened.clone(), "http://127.0.0.1".into());
    assert!(next().await.contains("session/prompt"));
    let denied = call(
        &reopened,
        "t3_thread_interrupt",
        &json!({"threadId":failing["threadId"]}),
        None,
    )
    .await;
    assert_eq!(denied["isError"], true, "{denied}");
    assert!(
        !reopened
            .mcp_state
            .paperclip
            .is_run_cancelled(
                failing["threadId"].as_str().unwrap(),
                failing["runId"].as_str().unwrap()
            )
            .await
            .unwrap()
    );
    worker.abort();
    let _ = worker.await;
}

#[tokio::test]
async fn supplied_only_requires_independent_target_and_inference_capture() {
    let tmp = tempfile::tempdir().unwrap();
    let socket = tmp.path().join("health.sock");
    let listener = tokio::net::UnixListener::bind(&socket).unwrap();
    fs::set_permissions(socket, fs::Permissions::from_mode(0o600)).unwrap();
    let health = tokio::spawn(async move {
        let reply = format!(
            "{}\n",
            json!({"ok":true,"profile":"supplied_only.v1","model":MODEL,"efforts":["xhigh"],"supportsSuppliedOnly":true})
        );
        loop {
            let (mut client, _) = listener.accept().await.unwrap();
            let mut line = String::new();
            BufReader::new(&mut client)
                .read_line(&mut line)
                .await
                .unwrap();
            client.write_all(reply.as_bytes()).await.unwrap();
        }
    });
    let state = server(tmp.path(), None).await;
    let target = json!({"version":1,"providerInstanceId":"ohmypi","driverKind":"ohmypi","model":MODEL,"effort":"xhigh"});
    let digest = hex::encode(Sha256::digest(PACKET.as_bytes()));
    let good = json!({"observedTarget":target,"executedModel":MODEL,"capturedPacketSha256":digest});
    let mut wrong_effort = good.clone();
    wrong_effort["observedTarget"]["effort"] = json!("medium");
    let mut wrong_model = good.clone();
    wrong_model["executedModel"] = json!("other");
    let mut wrong_observation = good.clone();
    wrong_observation["observedTarget"]["model"] = json!("other");
    let mut partial = good.clone();
    partial["observedTarget"]
        .as_object_mut()
        .unwrap()
        .remove("effort");
    for (id, metadata, expected) in [
        ("absent", json!({}), "unverified_complete"),
        (
            "no-capture",
            json!({"observedTarget":target}),
            "unverified_complete",
        ),
        ("no-effort", partial, "unverified_complete"),
        (
            "no-target",
            json!({"capturedPacketSha256":digest,"executedModel":MODEL}),
            "unverified_complete",
        ),
        ("observed-model", wrong_observation, "execution_failed"),
        (
            "executed-effort",
            json!({"executedEffort":"low"}),
            "execution_failed",
        ),
        ("effort", wrong_effort, "execution_failed"),
        ("model", wrong_model, "execution_failed"),
        (
            "packet",
            json!({"observedTarget":target,"capturedPacketSha256":"0".repeat(64)}),
            "execution_failed",
        ),
        ("matching", good.clone(), "verified_complete"),
    ] {
        let frame = json!({"jsonrpc":"2.0","id":3,"result":{
            "stopReason":"end_turn","text":good.to_string(),"_meta":{"canicode":metadata}
        }});
        acp(tmp.path(), &format!("printf '%s\\n' '{frame}'"));
        let args = json!({
            "isolation":"supplied_only",
            "target":{"providerInstanceId":"ohmypi","model":MODEL,"effort":"xhigh"},
            "writeScope":{"isolation":"read_only","paths":[]},
            "clientRequestId":id,"task":PACKET,"mode":"wait","timeoutMs":30000
        });
        let reply = call(&state, "delegate_task", &args, None).await;
        assert_eq!(reply["evidence"]["outcome"], expected, "{id}: {reply}");
        if id == "absent" {
            assert!(reply["evidence"]["observedTarget"].is_null());
            assert!(reply["executedModel"].is_null());
        }
        if id == "matching" {
            assert_eq!(reply["evidence"]["observedTarget"], target);
            assert_eq!(reply["executedModel"], MODEL);
        }
        if expected == "execution_failed" {
            assert_eq!(reply["isError"], true);
        }
        let replay = call(&state, "delegate_task", &args, None).await;
        assert_eq!(replay["evidence"], reply["evidence"]);
    }
    health.abort();
    let _ = health.await;
}

#[derive(Default)]
struct Stops(AtomicUsize);

#[async_trait]
impl ExecutionWorkerRuntime for Stops {
    async fn run_worker_turn(
        &self,
        _: WorkerLaunchRequest,
    ) -> Result<WorkerTurnOutcome, TraitError> {
        unreachable!()
    }
    async fn stop_worker(&self, id: &ThreadId) -> Result<(), TraitError> {
        OhMyPiRuntime::new(OhMyPiLaunchSettings::interactive_only("omp"))
            .interrupt_turn(&ProviderRunId::new(id.as_str()))
            .await
    }
    async fn interrupt_and_confirm(&self, id: &ThreadId) -> Result<(), TraitError> {
        match self.0.fetch_add(1, Ordering::SeqCst) {
            0 => self.stop_worker(id).await,
            1 => Err(TraitError::Unavailable("exit not confirmed".into())),
            _ => Ok(()),
        }
    }
}

#[tokio::test]
async fn failed_interruption_blocks_until_startup_confirms_exit() {
    if std::env::var("CANICODE_EXECUTION_RUNS").as_deref() != Ok("1") {
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "failed_interruption_blocks_until_startup_confirms_exit",
                "--quiet",
            ])
            .env("CANICODE_EXECUTION_RUNS", "1")
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let stops = Arc::new(Stops::default());
    let state = server(tmp.path(), Some(stops.clone())).await;
    let repo = state.execution_runs.repository();
    let role = json!({
        "role":"worker","source":"plan","effort":"high","freshContext":true,
        "selection":{"instanceId":"ohmypi","model":MODEL}
    });
    let compiled = serde_json::from_value(json!({
        "version":1,"environmentId":"local","projectId":"p","title":"Run","budget":BudgetConfig::DEFAULT,
        "reviewPolicy":ReviewPolicy::v1(),"handoffMaxWords":250,
        "threads":[{
            "id":"T1","displayLabel":"T1","title":"Work","kind":"micro","section":"B",
            "dependsOn":[],"ownedFiles":[],"readOnlyRefs":[],"estPeakContext":100,
            "runWhy":"work","reviewWhy":"verify","prompt":"do work","run":role,"review":role
        }],
        "edges":[],"waves":[["T1"]],"criticalPath":["T1"],"maxParallelism":1,
        "initialFrontier":["T1"],"rolesRevision":1,"policySnapshot":null
    })).unwrap();
    let run = repo
        .create_run_idempotent(CreateRunAtomicInput {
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
        })
        .await
        .unwrap()
        .run;
    let tid = PlanThreadId::new("T1").unwrap();
    let mut node = run.nodes[&tid].clone();
    node.status = ExecutionNodeStatus::Running;
    node.runtime_thread_id = Some(ThreadId::new("worker").unwrap());
    let active = repo
        .apply_revision_transition(RevisionTransitionInput {
            project_id: run.project_id.clone(),
            run_id: run.id.clone(),
            expected_revision: run.revision,
            next_status: ExecutionRunStatus::Running,
            changed_nodes: vec![node],
            updated_at: run.updated_at,
            completed_at: None,
            audit_events: vec![],
        })
        .await
        .unwrap()
        .run;
    let cancelled = state
        .execution_runs
        .cancel(ExecutionRunsCancelInput {
            project_id: run.project_id.clone(),
            run_id: run.id.clone(),
            expected_revision: active.revision,
        })
        .await
        .unwrap()
        .run;
    assert_eq!(stops.0.load(Ordering::SeqCst), 1);
    assert_eq!(
        cancelled.nodes[&tid].node.status,
        ExecutionNodeStatus::Blocked
    );
    drop(state);
    let restart = server(tmp.path(), Some(stops)).await;
    let repo = restart.execution_runs.repository();
    assert_eq!(
        restart
            .execution_runs
            .recover_active_runs_on_startup()
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        repo.list_runs_needing_recovery().await.unwrap(),
        [(run.project_id.clone(), run.id.clone())]
    );
    let log = repo.list_audit_events(&run.id).await.unwrap();
    assert!(
        log.iter()
            .any(|e| e.event_type.as_str() == "run.stop_pending")
    );
    assert!(!log.iter().any(|e| e.event_type.as_str() == "run.stopped"));
    assert_eq!(
        restart
            .execution_runs
            .recover_active_runs_on_startup()
            .await
            .unwrap(),
        1
    );
    assert!(repo.list_runs_needing_recovery().await.unwrap().is_empty());
    assert_eq!(
        repo.list_audit_events(&run.id)
            .await
            .unwrap()
            .last()
            .unwrap()
            .event_type
            .as_str(),
        "run.stopped"
    );
    let done = repo
        .get_run_snapshot(&run.project_id, &run.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(done.nodes[&tid].node.status, ExecutionNodeStatus::Cancelled);
}
