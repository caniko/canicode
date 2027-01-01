use std::io::Write;
use std::process::Stdio;
use std::time::Duration;

use canicode_server::cli::CanicodeCli;
use clap::Parser;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::Command;
use tokio_tungstenite::{
    WebSocketStream, accept_hdr_async,
    tungstenite::{Message, handshake::server::Request},
};

#[test]
fn parses_commands_with_and_without_json() {
    for args in [
        "plan validate file",
        "plan prepare file",
        "plan graph plan",
        "run start plan",
        "run start plan --concurrency 16",
        "run status r",
        "run watch r",
        "run inspect r T1",
        "run pause r",
        "run resume r",
        "run retry r T1",
        "run cancel r",
        "run evidence r",
        "run resolve-gate r legal",
        "run resolve-gate r legal --evidence ref --note approved",
    ] {
        for json in [false, true] {
            let cli = CanicodeCli::try_parse_from(
                std::iter::once("canicode")
                    .chain(args.split_whitespace())
                    .chain(json.then_some("--json")),
            )
            .unwrap();
            assert_eq!(cli.server.json, json);
        }
    }
    for args in [
        "run watch r --state done",
        "run start p --concurrency 0",
        "run start p --concurrency 17",
    ] {
        assert_eq!(
            CanicodeCli::try_parse_from(std::iter::once("canicode").chain(args.split_whitespace()))
                .unwrap_err()
                .exit_code(),
            2
        );
    }
}

fn command(args: &[&str]) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_canicode"));
    cmd.args(args)
        .env("CANICODE_OSC_STATUS", "1")
        .env("CANICODE_PROJECT_ID", "app")
        .env("CANICODE_SERVER_TOKEN", "fixture")
        .kill_on_drop(true)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
}

#[tokio::test]
async fn validates_six_declared_phases_not_dag_layers() {
    let mut file = tempfile::NamedTempFile::new().unwrap();
    writeln!(file, "# Release").unwrap();
    for (phase, ids) in [
        ("Wave 0 Delta", "0-Delta"),
        ("Wave 1", "1 2 3 4A 4B 5 6 7 8 9 10 11 12"),
        ("Wave 2", "13 14 15 16 17 18"),
        ("Wave 3", "19"),
        ("Stage A", "S1A S1B S2 S3 S4 S5"),
        ("Stage B", "Final-Gate"),
    ] {
        writeln!(file, "## {phase}").unwrap();
        for id in ids.split_whitespace() {
            let deps = if id == "0-Delta" { "None" } else { "0-Delta" };
            writeln!(
                file,
                "### Thread {id} — Work {id}
- **Depends On:** {deps}
- **Owned Files:** src/{id}.rs
- **Run Thread With:** @integrator
- **Review Subagent Model:** @reviewer_standard
- **Est. Peak Context:** 100k
```text
Files to Edit/Create: None
Read-Only Reference Files & Symbols: None
Verification Commands: cargo check
End-of-Cycle Review: Fresh-context reviewer using @reviewer_standard, max 2 fix cycles.
```"
            )
            .unwrap();
        }
    }
    let validate = || command(&["plan", "validate", file.path().to_str().unwrap(), "--json"]);
    let result = validate().output().await.unwrap();
    assert!(result.status.success(), "{result:?}");
    let value: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(value["nodeCount"], 28);
    assert_eq!(value["phaseCount"], 6);
    assert_eq!(value["edges"].as_array().unwrap().len(), 27);
    assert_eq!(value["declaredPhases"][1]["threadIds"][3], "4A");
    let over_budget = std::fs::read_to_string(file.path())
        .unwrap()
        .replacen("100k", "200k", 1);
    std::fs::write(file.path(), over_budget).unwrap();
    let invalid = validate().output().await.unwrap();
    assert_eq!(invalid.status.code(), Some(1));
    let diagnostic = &serde_json::from_slice::<Value>(&invalid.stdout).unwrap()["diagnostics"][0];
    assert_eq!(diagnostic["field"], "estPeakContext");
    file.as_file().set_len(0).unwrap();
    let invalid = validate().output().await.unwrap();
    assert_eq!(invalid.status.code(), Some(1));
    assert_eq!(
        serde_json::from_slice::<Value>(&invalid.stdout).unwrap()["valid"],
        false
    );
}

#[tokio::test]
async fn json_errors_preserve_exit_codes_and_gate_authority() {
    let mut cases = vec![
        (
            vec!["run", "watch", "r", "--state", "done", "--json"],
            2,
            "--state",
        ),
        (
            vec!["run", "resolve-gate", "r", "legal", "--json"],
            1,
            "CANICODE_SERVER_TOKEN",
        ),
    ];
    #[cfg(unix)]
    let dir = tempfile::tempdir().unwrap();
    #[cfg(unix)]
    let link = dir.path().join("link");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(dir.path(), &link).unwrap();
        cases.push((
            vec![
                "--base-dir",
                link.to_str().unwrap(),
                "run",
                "watch",
                "r",
                "--json",
            ],
            78,
            "symlink",
        ));
    }
    for (args, code, message) in cases {
        let result = command(&args)
            .env_remove("CANICODE_SERVER_TOKEN")
            .output()
            .await
            .unwrap();
        assert_eq!(result.status.code(), Some(code));
        assert!(result.stdout.is_empty());
        assert!(!result.stderr.contains(&27));
        let value: Value = serde_json::from_slice(&result.stderr).unwrap();
        assert!(
            value["error"].as_str().unwrap().contains(message),
            "{value}"
        );
    }
}

struct Peer(WebSocketStream<TcpStream>);

impl Peer {
    async fn accept(listener: &TcpListener) -> Self {
        Self(
            accept_hdr_async(
                listener.accept().await.unwrap().0,
                |request: &Request, response| {
                    assert_eq!(request.uri().path(), "/ws");
                    assert_eq!(request.headers()["x-t3-orchestration-protocol"], "2");
                    assert_eq!(request.headers()["authorization"], "Bearer fixture");
                    Ok(response)
                },
            )
            .await
            .unwrap(),
        )
    }
    async fn request(&mut self, tag: &str) -> Value {
        loop {
            let frame = self.0.next().await.unwrap().unwrap();
            let req: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            if req["_tag"] == "Ack" || req["_tag"] == "Interrupt" {
                continue;
            }
            assert_eq!(req["tag"], tag);
            assert_eq!(req["payload"]["projectId"], "app");
            if tag.starts_with("executionRuns.") && tag != "executionRuns.start" {
                assert_eq!(req["payload"]["runId"], "r");
            }
            return req;
        }
    }
    async fn send(&mut self, frame: Value) {
        self.0.send(Message::text(frame.to_string())).await.unwrap();
    }
    async fn success(&mut self, req: &Value, value: Value) {
        self.send(
            json!({"_tag":"Exit","requestId":req["id"],"exit":{"_tag":"Success","value":value}}),
        )
        .await;
    }
    async fn snapshot(&mut self, revision: u64, status: &str, phase: &str) {
        let req = self.request("executionRuns.get").await;
        self.success(&req, snapshot(revision, status, phase)).await;
    }
    async fn subscribe(&mut self, revision: u64) -> Value {
        let req = self.request("executionRuns.events").await;
        assert_eq!(req["payload"]["afterRevision"], revision);
        req["id"].clone()
    }
}

fn snapshot(revision: u64, status: &str, phase: &str) -> Value {
    let mut run = summary(revision, status);
    run.as_object_mut().unwrap().remove("nodeCount");
    run["nodes"] = json!({"T1":node("T1"),"T2":node("T2")});
    run["phaseStates"] = json!([phase_state(phase)]);
    json!({"run":run})
}

fn summary(revision: u64, status: &str) -> Value {
    json!({"id":"r","projectId":"app","environmentId":"env","preparedPlanId":"p","baseBranchRef":"main",
        "maxConcurrency":2,"revision":revision,"status":status,"nodeCount":2,
        "createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z","completedAt":null})
}

fn node(id: &str) -> Value {
    json!({"planThreadId":id,"status":"passed","attempt":1,"fixCyclesUsed":0,"runtimeThreadId":null,
        "reviewerThreadId":null,"worktreePath":null,"baseRefSha":null,"headCommitSha":null,"peakTokensObserved":1,
        "handoffs":[],"diffViolations":[],"blockingReason":null,"startedAt":null,"completedAt":null})
}

fn phase_state(status: &str) -> Value {
    let halted = status.starts_with("halted");
    json!({"phaseId":"build","ordinal":0,"status":status,"approvedThreads":if status=="approved" {2} else {1},
        "totalThreads":2,"haltedByThread":halted.then_some("T2"),"haltReason":halted.then_some("review rejected"),"unconfirmedStopThreads":[]})
}

fn event(rev: u64, status: &str, phase: &str) -> Value {
    json!({"run":summary(rev,status),"changedNodes":[],"phaseStates":[phase_state(phase)]})
}

async fn exercise(
    args: &[&str],
    server: impl AsyncFnOnce(&TcpListener, &mut tokio::process::Child),
) -> std::process::Output {
    tokio::time::timeout(Duration::from_secs(8), async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut child = command(args)
            .env(
                "CANICODE_SERVER_URL",
                format!("http://{}", listener.local_addr().unwrap()),
            )
            .spawn()
            .unwrap();
        server(&listener, &mut child).await;
        let result = child.wait_with_output().await.unwrap();
        assert!(!result.stdout.contains(&27));
        if args.contains(&"--json") {
            assert!(!result.stderr.contains(&27));
        }
        result
    })
    .await
    .expect("CLI did not finish")
}

#[tokio::test]
async fn watch_flushes_live_resyncs_skipped_revisions_and_reconnects() {
    let result = exercise(&["run","watch","r","--json"], async |listener, child| {
        let mut peer = Peer::accept(listener).await;
        peer.snapshot(1,"running","active").await;
        let sub = peer.subscribe(1).await;
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let initial: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(initial["approvedThreads"],1);
        peer.send(json!({"_tag":"Chunk","requestId":sub,"values":[event(1,"failed","halted"),event(2,"running","active"), event(4,"completed","approved")]})).await;
        peer.snapshot(5,"running","active").await;
        let sub = peer.subscribe(5).await;
        let mut gap = event(6,"completed","approved");
        gap["resyncRequired"] = json!(true);
        peer.send(json!({"_tag":"Chunk","requestId":sub,"values":[gap]})).await;
        peer.snapshot(7,"running","active").await;
        peer.subscribe(7).await;
        peer.0.close(None).await.unwrap();
        let mut peer = Peer::accept(listener).await;
        peer.snapshot(8,"running","active").await;
        let sub = peer.subscribe(8).await;
        peer.send(json!({"_tag":"Chunk","requestId":sub,"values":[event(9,"completed","approved")]})).await;
        for rev in [2,5,7,8,9] {
            let line = lines.next_line().await.unwrap().unwrap();
            let value: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(value["revision"], rev);
            assert_eq!(value["verifiedCompleted"],rev==9);
        }
        assert!(lines.next_line().await.unwrap().is_none());
    }).await;
    assert!(result.status.success(), "{result:?}");
    assert!(result.stderr.is_empty());
}

#[tokio::test]
async fn watch_exits_unsuccessfully_for_halts_cancellation_failure_or_missing_approval() {
    for (status, phase) in [
        ("paused", "halted"),
        ("running", "halted_unconfirmed_stop"),
        ("cancelled", "active"),
        ("failed", "active"),
        ("completed", "active"),
    ] {
        let result = exercise(&["run", "watch", "r"], async |listener, _| {
            let mut peer = Peer::accept(listener).await;
            peer.snapshot(1, "running", "active").await;
            let sub = peer.subscribe(1).await;
            peer.send(json!({"_tag":"Chunk","requestId":sub,"values":[event(2,status,phase)]}))
                .await;
        })
        .await;
        assert_eq!(result.status.code(), Some(1), "{result:?}");
        let text = String::from_utf8(result.stdout).unwrap();
        assert!(text.contains("1/2 APPROVED"));
        if phase.starts_with("halted") {
            assert!(text.contains("review rejected"));
        }
        let osc = String::from_utf8(result.stderr).unwrap();
        assert!(osc.contains("state=blocked"));
        assert!(!osc.contains("state=done"));
    }
}

#[tokio::test]
async fn watch_only_emits_done_for_verified_snapshot() {
    let result = exercise(&["run", "watch", "r"], async |listener, _| {
        Peer::accept(listener)
            .await
            .snapshot(5, "completed", "approved")
            .await;
    })
    .await;
    assert!(result.status.success());
    assert!(
        String::from_utf8(result.stdout)
            .unwrap()
            .contains("2/2 APPROVED")
    );
    assert!(
        String::from_utf8(result.stderr)
            .unwrap()
            .contains("state=done")
    );
}

#[tokio::test]
async fn evidence_collects_every_thread_and_gate_uses_current_revision() {
    let result = exercise(&["run","evidence","r","--json"],async |listener,_| {
        let mut peer = Peer::accept(listener).await;
        peer.snapshot(12,"paused","active").await;
        for id in ["T1","T2"] {
            let req = peer.request("executionRuns.evidence").await;
            assert_eq!(req["payload"]["planThreadId"],id);
            peer.success(&req,json!({"runId":"r","revision":12,"planThreadId":id,"repoWorktrees":{},"repoCandidateShas":{"repo":id},"verificationRecords":[],"approvalReceipts":[]})).await;
        }
    }).await;
    assert!(result.status.success(), "{result:?}");
    let data: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(data["evidence"][1]["repoCandidateShas"]["repo"], "T2");
    let result = exercise(&["run","resolve-gate","r","legal","--evidence","ref","--note","signed off","--json"],async |listener,_| {
        let mut peer = Peer::accept(listener).await;
        peer.snapshot(15,"paused","active").await;
        let req = peer.request("executionRuns.resolveGate").await;
        assert_eq!(req["payload"],json!({"projectId":"app","runId":"r","gateId":"legal","status":"satisfied","expectedRevision":15,"evidenceRef":"ref","note":"signed off"}));
        peer.success(&req,json!({"runId":"r","revision":16,"resolution":{"gateId":"legal","status":"satisfied","resolvedBy":"operator","actorKind":"human","resolvedAt":"2026-01-02T00:00:00Z"}})).await;
    }).await;
    assert!(result.status.success(), "{result:?}");
    assert_eq!(
        serde_json::from_slice::<Value>(&result.stdout).unwrap()["resolution"]["resolvedBy"],
        "operator"
    );
}

#[tokio::test]
async fn rpc_failure_is_not_a_successful_watch() {
    let result = exercise(&["--json","run","watch","r"],async |listener,_| {
        let mut peer = Peer::accept(listener).await;
        let req = peer.request("executionRuns.get").await;
        peer.send(json!({"_tag":"Exit","requestId":req["id"],"exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"message":"denied"}}]}})).await;
    }).await;
    assert_eq!(result.status.code(), Some(1));
    assert!(result.stdout.is_empty());
    assert!(
        serde_json::from_slice::<Value>(&result.stderr).unwrap()["error"]
            .as_str()
            .unwrap()
            .contains("denied")
    );
}

#[tokio::test]
async fn prepare_graph_and_start_use_the_checked_policy_and_bindings() {
    use canicode_protocol::execution_plans::{BudgetConfig, ReviewPolicy};
    let mut file = tempfile::NamedTempFile::new().unwrap();
    file.write_all(b"# Build").unwrap();
    let assignment = json!({"source":"workspace","role":"integrator","freshContext":true,
        "selection":{"instanceId":"sandbox","model":"standard"},"effort":"high"});
    let bindings = json!([{"threadId":"T1","run":assignment,"review":assignment}]);
    let plan = json!({"planId":"p","createdAt":"2026-01-01T00:00:00.000Z","source":"# Build",
        "compiled":{"version":1,"environmentId":"env","projectId":"app","title":"Build",
            "budget":BudgetConfig::DEFAULT,"reviewPolicy":ReviewPolicy::v1(),"handoffMaxWords":250,
            "threads":[{"id":"T1","displayLabel":"Thread 1","title":"Compile","kind":"micro",
                "section":"B","dependsOn":[],"ownedFiles":["build.rs"],"readOnlyRefs":[],
                "estPeakContext":1000,"runWhy":"build","reviewWhy":"check","prompt":"Compile",
                "run":assignment,"review":assignment}],
            "edges":[],"waves":[["T1"]],"criticalPath":["T1"],"maxParallelism":1,
            "initialFrontier":["T1"],"rolesRevision":17,"policySnapshot":"policy"}});
    let result = exercise(&["plan", "prepare", file.path().to_str().unwrap(), "--json"], async |listener, _| {
        let mut peer = Peer::accept(listener).await;
        let check = peer.request("executionPlans.check").await;
        assert_eq!(check["payload"]["source"], "# Build");
        peer.success(&check, json!({"graph":{
            "document":{"title":"Build","budget":BudgetConfig::DEFAULT,"roles":[],"threads":[],
                "sourceMap":{"sectionA":{"start":0,"end":0,"line":1},"threads":[]}},
            "analysis":{"edges":[],"waves":[],"criticalPath":[],"maxParallelism":1,"initialFrontier":[]}},
            "diagnostics":[],"bindings":bindings,"rolesRevision":17,"policySnapshot":"policy"})).await;
        let prepare = peer.request("executionPlans.prepare").await;
        assert_eq!(prepare["payload"]["expectedBindings"], bindings);
        assert_eq!(prepare["payload"]["expectedRolesRevision"], 17);
        assert_eq!(prepare["payload"]["expectedPolicySnapshot"], "policy");
        peer.success(&prepare, json!({"plan":plan,"diagnostics":[]})).await;
    }).await;
    assert!(result.status.success(), "{result:?}");
    assert_eq!(
        serde_json::from_slice::<Value>(&result.stdout).unwrap()["plan"]["planId"],
        "p"
    );
    for args in [
        &["plan", "graph", "p"][..],
        &["run", "start", "p", "--concurrency", "2", "--json"],
    ] {
        let result = exercise(args, async |listener, _| {
            let mut peer = Peer::accept(listener).await;
            let get = peer.request("executionPlans.get").await;
            assert_eq!(get["payload"]["planId"], "p");
            peer.success(&get, json!({"plan":plan})).await;
            if args[0] == "run" {
                let start = peer.request("executionRuns.start").await;
                let input = &start["payload"];
                assert_eq!(input["preparedPlanId"], "p");
                assert_eq!(input["maxConcurrency"], 2);
                assert_eq!(input["expectedRolesRevision"], 17);
                assert_eq!(input["expectedPolicySnapshot"], "policy");
                peer.success(&start, snapshot(1, "running", "active")).await;
            }
        })
        .await;
        assert!(result.status.success(), "{result:?}");
        if args[0] == "plan" {
            assert!(
                String::from_utf8(result.stdout)
                    .unwrap()
                    .contains("T1: Compile")
            );
        } else {
            assert_eq!(
                serde_json::from_slice::<Value>(&result.stdout).unwrap()["run"]["id"],
                "r"
            );
        }
    }
}

#[tokio::test]
async fn controls_use_snapshot_revision_and_inspect_selects_one_thread() {
    for (action, method) in [
        ("pause", "pause"),
        ("resume", "resume"),
        ("cancel", "cancel"),
        ("retry", "retryNode"),
        ("status", ""),
        ("inspect", ""),
    ] {
        let mut args = vec!["run", action, "r", "--json"];
        if matches!(action, "retry" | "inspect") {
            args.push("T2");
        }
        let result = exercise(&args, async |listener, _| {
            let mut peer = Peer::accept(listener).await;
            peer.snapshot(14, "running", "active").await;
            if !method.is_empty() {
                let req = peer.request(&format!("executionRuns.{method}")).await;
                assert_eq!(req["payload"]["expectedRevision"], 14);
                if action == "retry" {
                    assert_eq!(req["payload"]["planThreadId"], "T2");
                }
                peer.success(&req, snapshot(15, "running", "active")).await;
            }
        })
        .await;
        assert!(result.status.success(), "{result:?}");
        let value: Value = serde_json::from_slice(&result.stdout).unwrap();
        if action == "inspect" {
            assert_eq!(value["node"]["planThreadId"], "T2");
        } else {
            assert_eq!(
                value["run"]["revision"],
                if action == "status" { 14 } else { 15 }
            );
        }
    }
}
