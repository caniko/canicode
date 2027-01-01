#![cfg(unix)]
#![forbid(unsafe_code)]

use std::fmt::Write;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use canicode_protocol::auth::AuthEnvironmentScope::{OrchestrationOperate, OrchestrationRead};
use canicode_protocol::environment::ROUTE_WEBSOCKET;
use canicode_protocol::execution_plans::ExecutionPlansCheckResult;
use canicode_protocol::p5::WireEffortLevel;
use canicode_protocol::primitives::ExecutionRunId;
use canicode_protocol::wire::{PROTOCOL_HEADER, PROTOCOL_VERSION_TEXT};
use canicode_server::auth::{
    AuthService, AuthServiceConfig, ClientPresentation, PAIRING_LINK_SUBJECT, ServerMode,
    ServerSecretStore,
};
use canicode_server::execution_runs::ExecutionGit;
use canicode_server::http::{assets::AssetService, router::build_environment_descriptor};
use canicode_server::mcp::MCP_PROTOCOL_STATELESS;
use canicode_server::providers::ohmypi::{OhMyPiLaunchSettings, WorkerProfileConfig};
use canicode_server::storage::{Storage, StorageConfig, StorageError};
use canicode_server::ws::{UnifiedServerInit, UnifiedServerState, build_unified_router};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream, UnixListener};
use tokio::process::Command;
use tokio::task::JoinSet;
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, accept_async, connect_async};

const MODEL: &str = "openai-codex/gpt-6.3-astra";

fn plan(dir: &Path) -> String {
    let mut source = format!(
        "# Release\n## Repositories\n- app: {}/repo/app\n- lib: {}/repo/lib\n## External Gates\n- legal: Consent [human_legal]\n",
        dir.display(),
        dir.display()
    );
    for i in 1..=3 {
        if i == 1 {
            source.push_str("## Wave 1\n");
        } else if i == 3 {
            source.push_str("## Wave 2\n");
        }
        let repo = if i == 3 { "lib" } else { "app" };
        thread(&mut source, &i.to_string(), "None", repo, i, i == 3);
    }
    source
}

fn thread(source: &mut String, id: &str, deps: &str, repo: &str, i: usize, gated: bool) {
    writeln!(source, "### Thread {id} — Write {i}\n- **Depends On:** {deps}").unwrap();
    if gated {
        source.push_str("- **External Gates:** legal\n");
    }
    writeln!(
        source,
        r#"- **Owned Files:** {repo}:{i}.txt
- **Run Thread With:** ["ohmypi","{MODEL}","high"] — Implement
- **Review Subagent Model:** ["ohmypi","{MODEL}","xhigh"] — Verify
- **Est. Peak Context:** 10000
```text
Objective: Write {i}.
Files to Edit/Create: {repo}:{i}.txt
Read-Only Reference Files & Symbols: None
Verification Commands: cat {i}.txt
End-of-Cycle Review: One fresh-context reviewer configured to run {MODEL} xhigh, no inherited history. Max 2 fix cycles; rerun verification.
```"#
    )
    .unwrap();
}

// Only the external ACP peer is scripted. The two workers rendezvous after session/prompt
// so a phase failure must stop an already running sibling, not just cancel a queued task.
const ACP: &str = r#"#!/bin/sh
set -eu
if [ "$1" = --version ]; then echo 1.0; exit; fi
root=${0%/*}
read -r init
echo '{"jsonrpc":"2.0","id":1,"result":{}}'
read -r session
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"surface"}}'
read -r prompt
case "$1" in
  */T2/attempt-1/*|*/4B/attempt-1/*)
    echo "$$" > "$root/ready"
    read -r stop
    exit 1 ;;
  */T1/attempt-1/*|*/4A/attempt-1/*)
    read -r sibling < "$root/ready"
    echo "$sibling" > "$root/blocked-pid"
    echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"failed","text":"failed","usage":{"totalTokens":71}}}' ;;
  supplied_only.v1)
    printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn","text":"{\"verdict\":\"APPROVED\",\"findings\":[]}"}}' ;;
  *)
    cd "$1"
    test -f .git
    echo "verified:$6" > "$6"
    echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn","text":"done","usage":{"totalTokens":73}}}' ;;
esac
"#;

fn profile(dir: &Path, name: &'static str, tasks: &mut JoinSet<()>) -> WorkerProfileConfig {
    let socket = dir.join(name);
    let listener = UnixListener::bind(&socket).unwrap();
    fs::set_permissions(&socket, fs::Permissions::from_mode(0o600)).unwrap();
    let supplied = name == "supplied_only.v1";
    tasks.spawn(async move {
        let reply = format!(
            "{}\n",
            json!({
                "ok":true, "profile":name, "model":MODEL, "efforts":["high","xhigh"],
                "supportsSuppliedOnly":supplied
            })
        );
        loop {
            let (mut client, _) = listener.accept().await.unwrap();
            let mut line = String::new();
            BufReader::new(&mut client)
                .read_line(&mut line)
                .await
                .unwrap();
            assert_eq!(line.trim(), r#"{"op":"health"}"#);
            let _ = client.write_all(reply.as_bytes()).await;
        }
    });
    WorkerProfileConfig {
        launcher_path: dir.join("omp"),
        listener_socket: socket,
        admitted_root: (!supplied).then(|| dir.join("repo")),
        expected_profile_name: name.into(),
        expected_model: MODEL.into(),
        configured_efforts: vec![WireEffortLevel::High, WireEffortLevel::Xhigh],
    }
}

struct Server {
    state: UnifiedServerState,
    origin: String,
    token: String,
    http: reqwest::Client,
    _tasks: JoinSet<()>,
}

impl Server {
    async fn init_repo(repo: &Path, hooks: &Path) {
        fs::create_dir_all(repo).unwrap();
        let git = ExecutionGit::new(repo);
        git.run(["init", "-qb", "main"]).await.unwrap();
        for (key, value) in [
            ("user.name", "Canicode Fixture"),
            ("user.email", "fixture@example.invalid"),
            ("commit.gpgsign", "false"),
            ("core.hooksPath", hooks.to_str().unwrap()),
        ] {
            git.run(["config", "--local", key, value]).await.unwrap();
        }
        git.run(["commit", "--allow-empty", "-qm", "base"])
            .await
            .unwrap();
    }

    async fn start(dir: &Path, pack: Option<&Path>) -> Self {
        let repo = dir.join("repo/app");
        let hooks = dir.join("fixture-hooks");
        fs::create_dir(&hooks).unwrap();
        Self::init_repo(&repo, &hooks).await;
        Self::init_repo(&dir.join("repo/lib"), &hooks).await;
        let pool = dir.join("worktrees");
        fs::create_dir(&pool).unwrap();
        assert!(
            Command::new("mkfifo")
                .arg(dir.join("ready"))
                .status()
                .await
                .unwrap()
                .success()
        );
        let launcher = dir.join("omp");
        fs::write(&launcher, ACP).unwrap();
        fs::set_permissions(&launcher, fs::Permissions::from_mode(0o700)).unwrap();
        let mut tasks = JoinSet::new();
        let mut omp = OhMyPiLaunchSettings::interactive_only(launcher);
        omp.enforce_nix_launcher_pattern = false;
        omp.worktree_root = Some(pool.clone());
        omp.custom_models = vec![MODEL.into()];
        omp.scoped_write = Some(profile(dir, "scoped", &mut tasks));
        omp.supplied_only = Some(profile(dir, "supplied_only.v1", &mut tasks));

        let storage = Storage::open(StorageConfig::file(dir.join("statev2.sqlite"))).unwrap();
        storage.write(move |conn| {
            conn.execute("INSERT INTO projection_projects
                (project_id,title,workspace_root,scripts_json,created_at,updated_at,tracked_folders_json)
                VALUES ('app','App',?1,'[]',?2,?2,'[]')",
                [repo.to_str().unwrap(), "2026-01-01T00:00:00.000Z"])?;
            Ok::<_, StorageError>(())
        }).await.unwrap();
        let secrets = Arc::new(ServerSecretStore::new(dir.join("secrets")).unwrap());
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
                    state_dir: dir.into(),
                    environment_id: "local".into(),
                    development: false,
                    extra_trusted_origins: vec![],
                },
            )
            .unwrap(),
        );
        let credential = auth
            .issue_pairing_credential(
                vec![OrchestrationRead, OrchestrationOperate],
                PAIRING_LINK_SUBJECT.into(),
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
            .unwrap()
            .access_token;
        let mut env = std::collections::BTreeMap::from([(
            "CANICODE_OMP_WORKTREE_ROOT".into(),
            pool.to_str().unwrap().into(),
        )]);
        if let Some(pack) = pack {
            env.insert("CANICODE_POLICY_PACK".into(), pack.to_str().unwrap().into());
        }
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
                assets: Arc::new(
                    AssetService::new(secrets, dir.join("attachments"), None).unwrap(),
                ),
                base_dir: dir.into(),
                cwd: Some(dir.into()),
                state_dir: dir.into(),
                server_version: "1.0.0".into(),
                managed_policy: None,
                managed_policy_summary: None,
                bootstrap: None,
                hostname: None,
                env,
                is_tty: false,
                json_mode: false,
            },
            omp,
            None,
        )
        .unwrap();
        let router = build_unified_router(state.clone());
        tasks.spawn(async move { axum::serve(listener, router).await.unwrap() });
        Self {
            state,
            origin: format!("http://{address}"),
            token,
            http: reqwest::Client::builder().no_proxy().build().unwrap(),
            _tasks: tasks,
        }
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_canicode"));
        cmd.args(args)
            .arg("--json")
            .current_dir(&self.state.state_dir)
            .env("CANICODE_SERVER_URL", &self.origin)
            .env("CANICODE_PROJECT_ID", "app")
            .env("CANICODE_SERVER_TOKEN", &self.token)
            .kill_on_drop(true)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        cmd
    }

    async fn cli(&self, args: &[&str]) -> Value {
        let result = self.command(args).output().await.unwrap();
        assert!(result.status.success(), "{args:?}: {result:?}");
        serde_json::from_slice(&result.stdout).unwrap()
    }

    async fn socket(&self) -> WebSocketStream<MaybeTlsStream<TcpStream>> {
        let url = format!("{}{ROUTE_WEBSOCKET}", self.origin.replacen("http", "ws", 1));
        let mut request = url.into_client_request().unwrap();
        request
            .headers_mut()
            .insert(PROTOCOL_HEADER, PROTOCOL_VERSION_TEXT.parse().unwrap());
        request.headers_mut().insert(
            "authorization",
            format!("Bearer {}", self.token).parse().unwrap(),
        );
        connect_async(request).await.unwrap().0
    }

    async fn rpc_exit(&self, tag: &str, payload: &Value) -> Value {
        let mut ws = self.socket().await;
        let request = json!({"_tag":"Request", "id":1, "tag":tag, "payload":payload, "headers":[]});
        ws.send(Message::text(request.to_string())).await.unwrap();
        decode(&ws.next().await.unwrap().unwrap())["exit"].take()
    }

    async fn rpc(&self, tag: &str, payload: &Value) -> Value {
        let mut exit = self.rpc_exit(tag, payload).await;
        assert_eq!(exit["_tag"], "Success", "{tag}: {exit}");
        exit["value"].take()
    }

    async fn mcp(&self, method: &str, params: Value) -> Value {
        self.http
            .post(format!("{}/mcp", self.origin))
            .bearer_auth(&self.token)
            .header("mcp-protocol-version", MCP_PROTOCOL_STATELESS)
            .json(&json!({"jsonrpc":"2.0", "id":1, "method":method, "params":params}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    async fn tool(&self, name: &str, args: &Value) -> Value {
        let mut body = self
            .mcp("tools/call", json!({"name":name,"arguments":args}))
            .await;
        assert!(
            body["result"]["structuredContent"].is_object(),
            "{name}: {body}"
        );
        body["result"]["structuredContent"].take()
    }

    async fn settle(&self, id: &str) -> Value {
        self.state
            .execution_runs
            .wait_for_run_quiescent(&ExecutionRunId::new(id).unwrap())
            .await;
        self.rpc("executionRuns.get", &json!({"projectId":"app", "runId":id}))
            .await["run"]
            .take()
    }

    async fn watch_gap(&self, id: &str, revision: u64) {
        // Hold the CLI's actual subscription until retention has passed its cursor. Forward
        // only real frames, including the server's resync and the CLI's second get/events.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let child = self
            .command(&["run", "watch", id])
            .env(
                "CANICODE_SERVER_URL",
                format!("http://{}", listener.local_addr().unwrap()),
            )
            .spawn()
            .unwrap();
        let mut client = accept_async(listener.accept().await.unwrap().0)
            .await
            .unwrap();
        let mut server = self.socket().await;
        let get = client.next().await.unwrap().unwrap();
        assert_eq!(decode(&get)["tag"], "executionRuns.get");
        server.send(get).await.unwrap();
        client
            .send(server.next().await.unwrap().unwrap())
            .await
            .unwrap();
        let subscribe = client.next().await.unwrap().unwrap();
        assert_eq!(decode(&subscribe)["payload"]["afterRevision"], revision);
        let control = |rev| json!({"projectId":"app", "runId":id, "expectedRevision":rev});
        let paused = self.tool("run_pause", &control(revision)).await;
        assert_eq!(paused["run"]["status"], "paused");
        let mut bypass = control(revision + 1);
        bypass["gateId"] = json!("legal");
        bypass["status"] = json!("satisfied");
        let denied = self
            .mcp(
                "tools/call",
                json!({"name":"run_resume","arguments":bypass}),
            )
            .await;
        assert_eq!(denied["error"]["code"], -32602, "{denied}");
        let resumed = self.tool("run_resume", &control(revision + 1)).await;
        assert_eq!(resumed["run"]["revision"], revision + 2);
        let status = self
            .tool("run_status", &json!({"projectId":"app","runId":id}))
            .await;
        assert_eq!(status["blocked_by_external_gate"], true);
        let key = id.to_owned();
        self.state
            .storage
            .write(move |conn| {
                let removed = conn.execute(
                    "DELETE FROM execution_run_revisions WHERE run_id=?1 AND revision<=?2",
                    rusqlite::params![key, i64::try_from(revision + 1).unwrap()],
                )?;
                assert!(removed > 0);
                Ok::<_, StorageError>(())
            })
            .await
            .unwrap();
        server.send(subscribe).await.unwrap();
        let gap = server.next().await.unwrap().unwrap();
        assert_eq!(decode(&gap)["values"][0]["resyncRequired"], true);
        client.send(gap).await.unwrap();
        let interrupt = client.next().await.unwrap().unwrap();
        assert_eq!(decode(&interrupt)["_tag"], "Interrupt");
        server.send(interrupt).await.unwrap();
        let get = client.next().await.unwrap().unwrap();
        assert_eq!(decode(&get)["tag"], "executionRuns.get");
        let request_id = decode(&get)["id"].take();
        server.send(get).await.unwrap();
        loop {
            let frame = server.next().await.unwrap().unwrap();
            let done = decode(&frame)["requestId"] == request_id;
            client.send(frame).await.unwrap();
            if done {
                break;
            }
        }
        let subscribe = client.next().await.unwrap().unwrap();
        assert_eq!(decode(&subscribe)["payload"]["afterRevision"], revision + 2);
        server.send(subscribe).await.unwrap();
        let gate = self
            .cli(&["run", "resolve-gate", id, "legal", "--evidence", "signoff"])
            .await;
        assert_eq!(gate["resolution"]["actorKind"], "human");
        let output = child.wait_with_output();
        tokio::pin!(output);
        let output = loop {
            tokio::select! {
                frame = server.next() => client.send(frame.unwrap().unwrap()).await.unwrap(),
                frame = client.next() => match frame {
                    Some(Ok(frame)) if !frame.is_close() => server.send(frame).await.unwrap(),
                    _ => break output.await.unwrap(),
                },
                result = &mut output => break result.unwrap(),
            }
        };
        assert!(output.status.success(), "{output:?}");
        let rows: Vec<Value> = String::from_utf8(output.stdout)
            .unwrap()
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect();
        assert_eq!(rows[0]["revision"], revision);
        assert_eq!(rows[1]["revision"], revision + 2);
        assert_eq!(rows.last().unwrap()["verifiedCompleted"], true, "{rows:?}");
        assert_eq!(rows.last().unwrap()["approvedThreads"], 3);
    }
}

fn decode(message: &Message) -> Value {
    serde_json::from_str(message.to_text().unwrap()).unwrap()
}

async fn run_enabled(test: &str, exercise: impl Future<Output = ()>) {
    if std::env::var("CANICODE_EXECUTION_RUNS").as_deref() != Ok("1") {
        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test, "--quiet"])
            .env("CANICODE_EXECUTION_RUNS", "1")
            .status()
            .await
            .unwrap();
        assert!(status.success());
        return;
    }
    tokio::time::timeout(Duration::from_secs(30), exercise)
        .await
        .expect("live run stalled");
}

#[tokio::test]
async fn starts_previously_prepared_aliases() {
    run_enabled("starts_previously_prepared_aliases", async {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let server = Server::start(&root, None).await;
        let mut source = format!(
            "# Release\n## Repositories\n- app: {}/repo/app\n## External Gates\n- legal: Consent [human_legal]\n## Wave 0 Delta\n",
            root.display()
        );
        thread(&mut source, "0-Delta", "None", "app", 0, false);
        source.push_str("## Stage A\n");
        thread(&mut source, "S2", "0-Delta", "app", 1, false);
        source.push_str("## Stage B\n");
        thread(&mut source, "Final-Gate", "S2", "app", 2, true);
        fs::write(root.join("plan.md"), source).unwrap();
        let prepared = server.cli(&["plan", "prepare", "plan.md"]).await;
        let plan_id = prepared["plan"]["planId"].as_str().unwrap();
        // The v1 compiler normalized IDs and references, not source or display labels.
        let legacy = prepared["plan"]["compiled"].to_string()
            .replace("\"0-Delta\"", "\"T0\"")
            .replace("\"S2\"", "\"SI2\"")
            .replace("\"Final-Gate\"", "\"FINAL\"");
        let key = plan_id.to_owned();
        server.state.storage.write(move |conn| {
            let rows = conn.execute(
                "UPDATE prepared_execution_plans SET compiled_json =
                 json_set(compiled_json, '$.compiled', json(?1)) WHERE plan_id = ?2",
                [legacy, key],
            )?;
            assert_eq!(rows, 1);
            Ok::<_, StorageError>(())
        }).await.unwrap();

        let start = server.cli(&["run", "start", plan_id]).await;
        let run = start["run"]["id"].as_str().unwrap();
        let blocked = server.settle(run).await;
        assert_eq!(blocked["nodes"]["FINAL"]["status"], "blocked");
        server.cli(&["run", "resolve-gate", run, "legal", "--evidence", "signoff"]).await;
        let done = server.settle(run).await;
        assert_eq!(done["status"], "completed", "{done}");
        for id in ["T0", "SI2", "FINAL"] {
            assert_eq!(done["nodes"][id]["planThreadId"], id);
        }
    }).await;
}

#[tokio::test]
async fn flexible_thread_ids() {
    run_enabled("flexible_thread_ids", exercise_ids()).await;
}

async fn exercise_ids() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let server = Server::start(&root, None).await;
    let mut source = format!("# Release\n## Repositories\n- app: {}/repo/app\n", root.display());
    let nodes = [
        ("0-Delta", "None"), ("4A", "0-Delta"), ("4B", "0-Delta"),
        ("build.lock", "4A,4B"), ("candidate", "4A,4B"), ("build.", "4A,4B"),
        ("S1A", "build.lock,candidate"), ("S1B", "build."), ("S2", "S1A,S1B"),
        ("S3", "S2"), ("S4", "S3"), ("S5", "S4"),
        ("Final-Gate", "S1A,S1B,S2–S5"),
    ];
    for (i, (id, deps)) in nodes.iter().enumerate() {
        match *id {
            "0-Delta" => source.push_str("## Wave 0 Delta\n"),
            "4A" => source.push_str("## Wave 1\n"),
            "build.lock" => source.push_str("## Wave 2\n"),
            "S1A" => source.push_str("## Stage A\n"),
            "Final-Gate" => source.push_str("## Stage B\n"),
            _ => {}
        }
        thread(&mut source, id, deps, "app", i, false);
    }
    fs::write(root.join("plan.md"), source).unwrap();
    let prepared = server.cli(&["plan", "prepare", "plan.md"]).await;
    let plan = &prepared["plan"];
    let start = server
        .cli(&["run", "start", plan["planId"].as_str().unwrap(), "--concurrency", "2"])
        .await;
    let run = start["run"]["id"].as_str().unwrap();
    for (i, (id, _)) in nodes.iter().enumerate() {
        assert_eq!(plan["compiled"]["threads"][i]["id"], *id);
        assert_eq!(start["run"]["nodes"][id]["planThreadId"], *id);
    }
    let halted = server.settle(run).await;
    assert_eq!(halted["phaseStates"][1]["haltedByThread"], "4A", "{halted}");
    let retry = json!({"projectId":"app", "runId":run, "planThreadId":"4A",
        "expectedRevision":halted["revision"]});
    server.tool("run_retry", &retry).await;
    let retried = server.cli(&["run", "retry", run, "4B"]).await;
    for id in ["4A", "4B"] {
        assert_eq!(retried["run"]["nodes"][id]["attempt"], 2);
    }
    let done = server.settle(run).await;
    assert_eq!(done["status"], "completed", "{done}");
    let git = ExecutionGit::new(root.join("repo/app"));
    for (id, deps) in nodes {
        let input = json!({"projectId":"app","runId":run,"planThreadId":id});
        let evidence = server.rpc("executionRuns.evidence", &input).await;
        assert_eq!(evidence["approvalReceipts"][0]["threadId"], id);
        let path = Path::new(evidence["repoWorktrees"]["app"].as_str().unwrap());
        let segment = match id {
            "build.lock" => "_build.lock_",
            "candidate" => "_candidate_",
            "build." => "_build._",
            _ => id,
        };
        let attempt = if matches!(id, "4A" | "4B") { 2 } else { 1 };
        assert_eq!(
            path,
            root.join("worktrees/execution-runs")
                .join(run)
                .join(segment)
                .join(format!("attempt-{attempt}/app"))
        );
        let base = format!("refs/canicode/exec-runs/{run}/{segment}");
        git.run(["check-ref-format", &base]).await.unwrap();
        if deps.contains(',') {
            git.run(["rev-parse", "--verify", &base]).await.unwrap();
        }
        let name = format!("refs/canicode/exec-runs/{run}/passed/{segment}");
        git.run(["check-ref-format", &name]).await.unwrap();
        let sha = git.run(["rev-parse", &name]).await.unwrap();
        assert_eq!(sha.trim(), evidence["repoCandidateShas"]["app"]);
    }
    let input = json!({"projectId":"app","runId":run,"planThreadId":"4A"});
    let inspected = server.cli(&["run", "inspect", run, "4A"]).await;
    assert_eq!(server.tool("run_inspect", &input).await["node"], inspected["node"]);
    assert_eq!(inspected["node"], done["nodes"]["4A"]);
}

#[tokio::test]
async fn runtime_surface() {
    run_enabled("runtime_surface", exercise()).await;
}

async fn exercise() {
    check_policy().await;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let server = Server::start(&root, None).await;
    let source = plan(&root);
    for (invalid, code) in [
        (source.replace("2.txt", "1.txt"), "conflict"),
        (
            source.replace("Thread 1 —", "Thread 4A —").replace("Thread 2 —", "Thread 4a —"),
            "duplicate_id",
        ),
        (
            source.replace("Verification Commands: cat 1.txt", "Verification Commands:"),
            "incomplete",
        ),
        (
            source.replace(
                "## External Gates",
                "## External Gates\n- legal: Hold [custom]",
            ),
            "duplicate_id",
        ),
    ] {
        fs::write(root.join("invalid.md"), &invalid).unwrap();
        let result = server
            .command(&["plan", "validate", "invalid.md"])
            .output()
            .await
            .unwrap();
        assert_eq!(result.status.code(), Some(1));
        let local: Value = serde_json::from_slice(&result.stdout).unwrap();
        let input = json!({"projectId":"app", "source":invalid});
        let checked = server.rpc("executionPlans.check", &input).await;
        let response: ExecutionPlansCheckResult = serde_json::from_value(checked.clone()).unwrap();
        assert!(!response.diagnostics.is_empty());
        let mcp = server.tool("plan_validate", &input).await;
        assert_eq!(mcp["valid"], false);
        assert_eq!(local["diagnostics"][0]["code"], code, "{local}");
        assert_eq!(checked["diagnostics"][0]["code"], code);
        assert_eq!(mcp["diagnostics"], checked["diagnostics"]);
        let prepared = server
            .rpc("executionPlans.prepare", &prepare(&input, &checked))
            .await;
        assert!(prepared["plan"].is_null());
        assert_eq!(prepared["diagnostics"][0]["code"], code);
    }

    fs::write(root.join("plan.md"), &source).unwrap();
    let valid = server.cli(&["plan", "validate", "plan.md"]).await;
    assert_eq!(valid["phaseCount"], 2);
    let input = json!({"projectId":"app", "source":source});
    let checked = server.rpc("executionPlans.check", &input).await;
    let mcp = server.tool("plan_validate", &input).await;
    assert_eq!(mcp["valid"], true, "{mcp}");
    assert_eq!(checked["bindings"], mcp["bindings"]);
    let prepared = server.cli(&["plan", "prepare", "plan.md"]).await;
    let plan_id = prepared["plan"]["planId"].as_str().unwrap();
    let graph = server
        .tool("plan_graph", &json!({"projectId":"app","planId":plan_id}))
        .await;
    assert_eq!(graph["graph"], checked["graph"]["analysis"]);
    let start = server
        .cli(&["run", "start", plan_id, "--concurrency", "2"])
        .await;
    let id = start["run"]["id"].as_str().unwrap();
    let halted = server.settle(id).await;
    assert_eq!(halted["phaseStates"][0]["status"], "halted", "{halted}");
    assert_eq!(halted["phaseStates"][0]["haltedByThread"], "T1", "{halted}");
    assert_eq!(
        halted["phaseStates"][0]["unconfirmedStopThreads"],
        json!([])
    );
    let pid = fs::read_to_string(root.join("blocked-pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(
        nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None),
        Err(nix::errno::Errno::ESRCH)
    );
    for thread in ["T1", "T2"] {
        let retried = server.cli(&["run", "retry", id, thread]).await;
        assert_eq!(retried["run"]["nodes"][thread]["attempt"], 2);
    }
    let blocked = server.settle(id).await;
    assert_eq!(blocked["phaseStates"][0]["approvedThreads"], 2, "{blocked}");
    assert_eq!(blocked["nodes"]["T3"]["status"], "blocked");
    let key = json!({"projectId":"app","runId":id});
    let status = server.tool("run_status", &key).await;
    assert_eq!(status["blocked_by_external_gate"], true);
    assert_eq!(status["gateId"], "legal");
    let revision = blocked["revision"].as_u64().unwrap();
    let list = server.mcp("tools/list", json!({})).await;
    let tools = list["result"]["tools"].as_array().unwrap();
    assert!(tools.iter().any(|t| t["name"] == "run_retry"));
    assert!(!tools.iter().any(|t| t["name"] == "run_resolve_gate"));
    let refused = server.mcp("tools/call", json!({"name":"run_resolve_gate", "arguments":{
        "projectId":"app","runId":id,"gateId":"legal","status":"satisfied","expectedRevision":revision
    }})).await;
    assert_eq!(refused["error"]["code"], -32602, "{refused}");
    assert_eq!(server.tool("run_status", &key).await, status);
    server.watch_gap(id, revision).await;
    let done = server.settle(id).await;
    assert_eq!(done["status"], "completed", "{done}");
    assert_eq!(
        server.tool("run_status", &key).await["blocked_by_external_gate"],
        false
    );
    let node = json!({"projectId":"app", "runId":id, "planThreadId":"T1"});
    let inspected = server.cli(&["run", "inspect", id, "T1"]).await;
    assert_eq!(
        server.tool("run_inspect", &node).await["node"],
        inspected["node"]
    );
    assert_eq!(inspected["node"], done["nodes"]["T1"]);
    assert_eq!(inspected["node"]["peakTokensObserved"], 73);
    let evidence = server.rpc("executionRuns.evidence", &node).await;
    assert_eq!(server.tool("run_evidence", &node).await, evidence);
    assert_eq!(
        server.cli(&["run", "evidence", id]).await["evidence"][0],
        evidence
    );
    let path = Path::new(evidence["repoWorktrees"]["app"].as_str().unwrap());
    assert!(path.starts_with(root.join("worktrees")) && path.join(".git").is_file());
    assert!(!root.join("repo/app/1.txt").exists());
    let lib = Path::new(
        done["nodes"]["T3"]["repoWorktrees"]["lib"]
            .as_str()
            .unwrap(),
    );
    assert_eq!(
        fs::read_to_string(lib.join("3.txt")).unwrap(),
        "verified:3.txt\n"
    );
    assert!(!root.join("repo/lib/3.txt").exists());
    let contents = "verified:1.txt\n";
    assert_eq!(fs::read_to_string(path.join("1.txt")).unwrap(), contents);
    let record = &evidence["verificationRecords"][0];
    assert_eq!(record["command"], "cat 1.txt");
    assert_eq!(record["exitCode"], 0);
    assert_eq!(record["stdoutTail"], contents);
    let digest = Sha256::new()
        .chain_update(Sha256::digest(contents))
        .chain_update(Sha256::digest([]))
        .finalize();
    assert_eq!(record["outputDigest"], hex::encode(digest));
    assert_eq!(
        evidence["approvalReceipts"][0]["repoCandidateShas"],
        evidence["repoCandidateShas"]
    );
    assert_eq!(
        evidence["approvalReceipts"][0]["verificationRecords"][0],
        *record
    );
}

fn prepare(input: &Value, checked: &Value) -> Value {
    json!({
        "projectId":input["projectId"], "source":input["source"],
        "requestId":uuid::Uuid::new_v4().to_string(),
        "expectedRolesRevision":checked["rolesRevision"],
        "expectedBindings":checked["bindings"],
        "expectedPolicySnapshot":checked["policySnapshot"]
    })
}

// Commission only the disposable copy. The native loader checks the manifest and every digest.
fn policy_pack(root: &Path) -> String {
    let template = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../config/canicode/policy-packs/openai-astra-sol");
    let mut pack = canicode_native::policy::openai::Pack::load(&template).unwrap();
    let mut policy = json!(pack.document);
    policy["settings"]["enabled"] = json!(true);
    policy["settings"]["objective_budget_usd_micros"] = json!("50000");
    let mut caps = json!(pack.capabilities);
    caps["account_verified"] = json!(true);
    caps["production_ready"] = json!(true);
    for key in ["observed_at", "canicode_commit", "adapter_version"] {
        caps[key] = json!("offline-test");
    }
    for route in caps["routes"].as_array_mut().unwrap() {
        route["account_available"] = json!("supported");
        route["exact_input_count"] = json!("supported");
    }
    fs::create_dir_all(root.join("prompts")).unwrap();
    for (name, hash) in &mut pack.manifest.file_digests {
        let bytes = match name.as_str() {
            "policy.json" => serde_json::to_vec(&policy).unwrap(),
            "capabilities.json" => serde_json::to_vec(&caps).unwrap(),
            _ => fs::read(template.join(name)).unwrap(),
        };
        *hash = hex::encode(Sha256::digest(&bytes));
        fs::write(root.join(name), bytes).unwrap();
    }
    let manifest = serde_json::to_vec(&pack.manifest).unwrap();
    fs::write(root.join("manifest.json"), &manifest).unwrap();
    hex::encode(Sha256::digest(manifest))
}

async fn check_policy() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let pack = root.join("pack");
    let snapshot = policy_pack(&pack);
    let server = Server::start(&root, Some(&pack)).await;
    let source = plan(&root);
    let denied = server
        .tool("plan_validate", &json!({"projectId":"app","source":source}))
        .await;
    assert_eq!(denied["valid"], false, "pack restricts reviewers to high");
    let input = json!({"projectId":"app","source":source.replace("xhigh", "high")});
    let checked = server.rpc("executionPlans.check", &input).await;
    assert_eq!(checked["policySnapshot"], snapshot, "{checked}");
    let valid = server.tool("plan_validate", &input).await;
    assert_eq!(valid["valid"], true, "{valid}");
    assert_eq!(valid["policySnapshot"], snapshot);
    let mut stale = prepare(&input, &checked);
    stale["expectedPolicySnapshot"] = Value::Null;
    let exit = server.rpc_exit("executionPlans.prepare", &stale).await;
    assert_eq!(
        exit["cause"][0]["error"]["_tag"], "ExecutionPlanStaleResolutionError",
        "{exit}"
    );
    let prepared = server
        .rpc("executionPlans.prepare", &prepare(&input, &checked))
        .await;
    assert_eq!(
        prepared["plan"]["compiled"]["policySnapshot"], snapshot,
        "{prepared}"
    );
}
