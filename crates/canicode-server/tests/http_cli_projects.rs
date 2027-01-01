use std::{
    fs,
    path::Path,
    process::{Output, Stdio},
    sync::Arc,
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use canicode_protocol::{
    auth::AuthEnvironmentScope,
    orchestration::{
        OrchestrationV2Actor, OrchestrationV2AppThreadLineage, OrchestrationV2CreationSource,
    },
    primitives::{
        CommandId, IsoDateTime, MessageId, ModelSelection, ProjectId, ProviderDriverKind,
        ProviderInteractionMode, RunId, RuntimeMode, ThreadId, TrimmedNonEmptyString, TurnItemId,
    },
};
use canicode_server::{
    auth::{AuthService, AuthServiceConfig, ClientPresentation, ServerMode, ServerSecretStore},
    http::{
        AssetService, P4aHttpState, build_environment_descriptor, build_p4a_router,
        load_or_create_environment_id,
    },
    mcp::{
        McpCallError, McpHttpServerState, McpInvocationScope, McpToolExecutor, McpToolkitRegistry,
        PaperclipProjectCheckout, StaticPaperclipDispatchResolver, build_mcp_router,
    },
    orchestration::{
        CommandReceiptStatus, DeciderContext, DispatchMode, OrchestrationCommand,
        OrchestrationRuntime,
    },
    policy::paperclip::{ADMISSION_PURPOSE_LAUNCH, ADMITTED_LAUNCH_TOOL, PaperclipDispatchPolicy},
    storage::{Storage, StorageConfig},
    systemd::PersistedServerRuntimeState,
    ws::StorageMcpAuthenticator,
};
use ed25519_dalek::{Signer, SigningKey};
use reqwest::{Client, Method, Response, StatusCode};
use rusqlite::Connection;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
};

const BIN: &str = env!("CARGO_BIN_EXE_canicode");

struct Server {
    root: TempDir,
    auth: Arc<AuthService>,
    origin: String,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Server {
    async fn start() -> Self {
        Self::with_routes(|_, _, _| axum::Router::new()).await
    }

    async fn with_routes(
        extra: impl FnOnce(Arc<AuthService>, &str, &Path) -> axum::Router,
    ) -> Self {
        let root = TempDir::new().unwrap();
        let home =
            canicode_native::product_home::claim_home(&root.path().join("home"), root.path())
                .unwrap();
        let state = home.join("userdata");
        let web = root.path().join("web");
        fs::create_dir_all(web.join("api")).unwrap();
        fs::write(web.join("index.html"), "<html>client</html>").unwrap();
        fs::write(web.join("api/shadow.js"), "reserved").unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let storage = Storage::open(StorageConfig::file(state.join("statev2.sqlite"))).unwrap();
        let secrets = Arc::new(ServerSecretStore::new(state.join("secrets")).unwrap());
        let environment_id = load_or_create_environment_id(&state).unwrap();
        let auth = Arc::new(
            AuthService::new(
                storage,
                secrets.clone(),
                AuthServiceConfig {
                    mode: ServerMode::Web,
                    host: Some("127.0.0.1".into()),
                    port,
                    state_dir: state.clone(),
                    environment_id: environment_id.clone(),
                    development: false,
                    extra_trusted_origins: vec![],
                },
            )
            .unwrap(),
        );
        let routes = extra(auth.clone(), &environment_id, root.path());
        let router = build_p4a_router(P4aHttpState {
            auth: auth.clone(),
            assets: Arc::new(
                AssetService::new(secrets, state.join("attachments"), Some(web)).unwrap(),
            ),
            descriptor: Arc::new(build_environment_descriptor(
                environment_id,
                "test".into(),
                "1.0".into(),
            )),
        })
        .merge(routes);
        let runtime =
            PersistedServerRuntimeState::new(None, port, false, "1.0".into(), "test".into(), None);
        runtime.persist(&state.join("server.json")).unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Self {
            root,
            auth,
            origin: runtime.origin,
            task,
        }
    }

    async fn token(&self, scopes: Vec<AuthEnvironmentScope>) -> String {
        let pair = self
            .auth
            .issue_pairing_credential(
                scopes,
                "test".into(),
                None,
                None,
                chrono::Duration::minutes(1),
            )
            .await
            .unwrap();
        self.auth
            .exchange_bootstrap_for_access_token(
                &pair.credential,
                None,
                ClientPresentation::default(),
                None,
            )
            .await
            .unwrap()
            .access_token
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.origin)
    }
}

fn cli(root: &Path) -> Command {
    let mut command = Command::new(BIN);
    command
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("HOME", root)
        .env("CANICODE_HOME", root.join("home"));
    command
}

fn success(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

async fn json_response(response: Response, status: StatusCode) -> Value {
    assert_eq!(response.status(), status);
    assert!(
        response.headers()["content-type"]
            .to_str()
            .unwrap()
            .starts_with("application/json")
    );
    response.json().await.unwrap()
}

fn db(root: &Path) -> Connection {
    Connection::open_with_flags(
        root.join("home/userdata/statev2.sqlite"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap()
}

#[tokio::test]
async fn only_client_routes_fall_back_to_the_spa() {
    let server = Server::start().await;
    let client = Client::new();
    for path in [
        "/api/nope",
        "/api",
        "/api/shadow.js",
        "/mcp/nope",
        "/oauth/x",
        "/device-hub/x",
        "/android-share",
        "/.well-known/x",
    ] {
        for method in [
            Method::GET,
            Method::POST,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ] {
            let response = client
                .request(method, server.url(path))
                .send()
                .await
                .unwrap();
            assert!(
                json_response(response, StatusCode::NOT_FOUND)
                    .await
                    .is_object()
            );
        }
    }
    for path in ["/threads/abc", "/apiary/page", "/"] {
        assert_eq!(
            client
                .get(server.url(path))
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap(),
            "<html>client</html>"
        );
    }
}

#[tokio::test]
async fn authenticated_snapshot_is_json_even_with_a_static_index() {
    let server = Server::start().await;
    let token = server
        .token(vec![AuthEnvironmentScope::OrchestrationRead])
        .await;
    let response = Client::new()
        .get(server.url("/api/projects"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(
        json_response(response, StatusCode::OK).await["projects"],
        json!([])
    );
}

#[tokio::test]
async fn project_snapshot_and_crud_share_the_sqlite_projection() {
    use AuthEnvironmentScope::{OrchestrationOperate, OrchestrationRead};
    let server = Server::start().await;
    let token = server
        .token(vec![OrchestrationRead, OrchestrationOperate])
        .await;
    let url = server.url("/api/projects");
    let client = Client::new();
    let path = server.root.path();
    let added = json_response(
        client
            .post(&url)
            .bearer_auth(&token)
            .json(&json!({"title":"Original", "workspaceRoot":path}))
            .send()
            .await
            .unwrap(),
        StatusCode::CREATED,
    )
    .await;
    let id = added["id"].as_str().unwrap();
    let renamed = json_response(
        client
            .patch(&url)
            .bearer_auth(&token)
            .json(&json!({"projectId":id,"title":"New"}))
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(renamed["title"], "New");
    assert_ne!(renamed["updatedAt"], added["updatedAt"]);
    let snapshot = json_response(
        client.get(&url).bearer_auth(&token).send().await.unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(snapshot["projects"], json!([renamed]));
    assert_eq!(snapshot["projects"][0]["workspaceRoot"], json!(path));
    assert_eq!(snapshot["projects"][0]["trackedFolders"], json!([]));
    let deleted = json_response(
        client
            .delete(&url)
            .bearer_auth(&token)
            .json(&json!({"projectId":id}))
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert!(deleted["deletedAt"].is_string());
    let snapshot = json_response(
        client.get(&url).bearer_auth(&token).send().await.unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(snapshot["projects"], json!([]));
    let title: String = db(path)
        .query_row(
            "SELECT title FROM projection_projects WHERE project_id=? AND deleted_at IS NOT NULL",
            [id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(title, "New");
}

#[tokio::test]
async fn project_routes_enforce_authentication_and_distinct_scopes() {
    let server = Server::start().await;
    let client = Client::new();
    let url = server.url("/api/projects");
    json_response(
        client.get(&url).send().await.unwrap(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    let reader = server
        .token(vec![AuthEnvironmentScope::OrchestrationRead])
        .await;
    let writer = server
        .token(vec![AuthEnvironmentScope::OrchestrationOperate])
        .await;
    json_response(
        client.get(&url).bearer_auth(&writer).send().await.unwrap(),
        StatusCode::FORBIDDEN,
    )
    .await;
    let create = json!({"type":"project.create", "projectId":"from-held", "commandId":"test", "workspaceRoot":server.root.path(), "title":"Held"});
    for path in [
        "/api/projects",
        "/api/projects/mutate",
        "/api/projects/import",
    ] {
        json_response(
            client
                .post(server.url(path))
                .bearer_auth(&reader)
                .json(&create)
                .send()
                .await
                .unwrap(),
            StatusCode::FORBIDDEN,
        )
        .await;
    }
    let result = json_response(
        client
            .post(server.url("/api/projects/mutate"))
            .bearer_auth(writer)
            .json(&create)
            .send()
            .await
            .unwrap(),
        StatusCode::OK,
    )
    .await;
    assert_eq!(result["id"], "from-held");
    assert_eq!(result["deletedAt"], Value::Null);
}

#[tokio::test]
async fn paperclip_registers_then_reads_with_a_short_lived_scoped_session() {
    let server = Server::start().await;
    let root = server.root.path();
    let add = || {
        let mut cmd = cli(root);
        cmd.args(["project", "add"])
            .arg(root)
            .arg("--base-dir")
            .arg(root.join("home"));
        cmd
    };
    assert!(add().output().await.unwrap().status.success());
    let issued = success(
        cli(root)
            .args([
                "auth",
                "session",
                "issue",
                "--scope",
                "orchestration:read",
                "--ttl",
                "5m",
                "--label",
                "paperclip t3 adapter",
                "--json",
            ])
            .output()
            .await
            .unwrap(),
    );
    let token = issued["token"].as_str().unwrap();
    let client = Client::new();
    let url = server.url("/api/projects");
    let snapshot = json_response(
        client.get(&url).bearer_auth(token).send().await.unwrap(),
        StatusCode::OK,
    )
    .await;
    let project = &snapshot["projects"][0];
    assert_eq!(project["workspaceRoot"], json!(root));
    assert!(project["id"].is_string() && project["updatedAt"].is_string());
    assert_eq!(project["trackedFolders"], json!([]));
    let duplicate = add().output().await.unwrap();
    assert_eq!(duplicate.status.code(), Some(1));
    assert!(
        String::from_utf8_lossy(&duplicate.stderr)
            .trim_end()
            .ends_with(&format!(
                "ProjectAlreadyExistsError: An active project already exists for '{}'.",
                root.display()
            ))
    );
    let denied = add()
        .env("CANICODE_SERVER_TOKEN", token)
        .arg("--json")
        .output()
        .await
        .unwrap();
    assert!(!denied.status.success() && String::from_utf8_lossy(&denied.stderr).contains("403"));
    assert!(
        cli(root)
            .args([
                "auth",
                "session",
                "revoke",
                issued["sessionId"].as_str().unwrap()
            ])
            .output()
            .await
            .unwrap()
            .status
            .success()
    );
    json_response(
        client.get(&url).bearer_auth(token).send().await.unwrap(),
        StatusCode::UNAUTHORIZED,
    )
    .await;
}

struct LaunchTools(OrchestrationRuntime);

fn context(id: &str) -> DeciderContext {
    DeciderContext::new(
        IsoDateTime::new("2025-01-01T00:00:00Z").unwrap(),
        CommandId::new(id).unwrap(),
    )
}

#[async_trait::async_trait]
impl McpToolExecutor for LaunchTools {
    async fn execute(
        &self,
        scope: &McpInvocationScope,
        tool: &str,
        args: Value,
    ) -> Result<Value, McpCallError> {
        assert_eq!(
            scope.paperclip_admission.is_some(),
            tool == ADMITTED_LAUNCH_TOOL
        );
        let thread_id = ThreadId::new("thread-1").unwrap();
        let run_id = RunId::new("run-1").unwrap();
        let result = match tool {
            "t3_project_list" => json!({"projects":[{"id":"proj-1"}], "nextCursor":null}),
            ADMITTED_LAUNCH_TOOL => {
                let model: ModelSelection =
                    serde_json::from_value(args["modelSelection"].clone()).unwrap();
                let create = OrchestrationCommand::ThreadCreate {
                    thread_id: thread_id.clone(),
                    project_id: serde_json::from_value(args["projectId"].clone()).unwrap(),
                    title: TrimmedNonEmptyString::new(args["title"].as_str().unwrap()).unwrap(),
                    provider_instance_id: model.instance_id.clone(),
                    model_selection: model,
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: ProviderInteractionMode::Default,
                    branch: None,
                    worktree_path: None,
                    created_by: OrchestrationV2Actor::User,
                    creation_source: OrchestrationV2CreationSource::Mcp,
                    lineage: OrchestrationV2AppThreadLineage {
                        root_thread_id: thread_id.clone(),
                        parent_thread_id: None,
                        relationship_to_parent: None,
                        side_chat: None,
                        workflow_step: None,
                    },
                    forked_from: None,
                };
                let send = OrchestrationCommand::MessageDispatch {
                    thread_id: thread_id.clone(),
                    run_id: run_id.clone(),
                    message_id: MessageId::new("message").unwrap(),
                    turn_item_id: TurnItemId::new("item").unwrap(),
                    text: args["message"].as_str().unwrap().into(),
                    attachments: vec![],
                    requested_mode: DispatchMode::StartNew,
                    generate_initial_title: false,
                    created_by: OrchestrationV2Actor::User,
                    creation_source: OrchestrationV2CreationSource::Mcp,
                };
                for (id, command) in [("create", create), ("dispatch", send)] {
                    let result = self
                        .0
                        .sink
                        .dispatch_command(&context(id), &command, None)
                        .await
                        .unwrap();
                    assert_eq!(result.receipt.status, CommandReceiptStatus::Accepted);
                }
                json!({"threadId":thread_id, "projectId":args["projectId"], "runId":run_id})
            }
            "t3_thread_wait" => {
                assert_eq!(args["threadId"], json!(thread_id));
                assert_eq!(args["runId"], json!(run_id));
                let mut live = self.0.sink.subscribe_live();
                loop {
                    let projection = self
                        .0
                        .store
                        .load_thread_projection(&thread_id)
                        .await
                        .unwrap()
                        .unwrap();
                    let run = &projection.runs[0];
                    if run["status"] == "completed" {
                        break json!({"threadId":thread_id, "runId":run["id"], "status":run["status"], "timedOut":false});
                    }
                    live.recv().await.unwrap();
                }
            }
            "t3_thread_read" => {
                let projection = self
                    .0
                    .store
                    .load_thread_projection(&thread_id)
                    .await
                    .unwrap()
                    .unwrap();
                json!({"items":projection.messages, "hasMore":false})
            }
            "t3_thread_launch" => json!({"status":"accepted"}),
            _ => panic!("unexpected tool {tool}"),
        };
        Ok(json!({"structuredContent":result}))
    }
}

#[tokio::test]
async fn thread_start_admits_stdin_dispatch_before_waiting_and_rejects_bad_credentials() {
    let runtime = OrchestrationRuntime::with_git_checkpoints(
        Storage::open(StorageConfig::in_memory()).unwrap(),
    );
    let key = SigningKey::from_bytes(&[7; 32]);
    let updated = "2025-01-01T00:00:00Z";
    let server = Server::with_routes(|auth, environment, root| {
        let resolver = Arc::new(StaticPaperclipDispatchResolver::default());
        resolver.insert_project(PaperclipProjectCheckout {
            project_id: ProjectId::new("proj-1").unwrap(),
            project_updated_at: updated.into(),
            workspace_root: root.to_owned(),
        });
        resolver.insert_driver_kind("ohmypi", ProviderDriverKind::new("ohmypi").unwrap());
        build_mcp_router(
            McpHttpServerState::new(
                Arc::new(McpToolkitRegistry::new_full()),
                Arc::new(StorageMcpAuthenticator::new(auth, environment.into())),
                Arc::new(LaunchTools(runtime.clone())),
                PaperclipDispatchPolicy::with_key(key.verifying_key()),
            )
            .with_paperclip_resolver(resolver),
        )
    })
    .await;
    let root = server.root.path();
    let payload = URL_SAFE_NO_PAD.encode(
        json!({
            "action":"start", "projectId":"proj-1", "projectUpdatedAt":updated,
            "workspaceRoot":root.canonicalize().unwrap(), "requestId":"req-live-1",
            "expiresAt":chrono::Utc::now().timestamp() + 120,
            "primary":{"providerInstanceId":"ohmypi", "model":"openai-codex/gpt-6.3-astra",
                "options":[{"id":"thinking", "value":"medium"}]},
        })
        .to_string(),
    );
    let sign = |key: &SigningKey| {
        let signature = key.sign(format!("{ADMISSION_PURPOSE_LAUNCH}.{payload}").as_bytes());
        format!("{payload}.{}", URL_SAFE_NO_PAD.encode(signature.to_bytes()))
    };
    let token = sign(&key);
    let file = root.join("launch");
    fs::write(&file, format!("{token}\n")).unwrap();
    let start = || {
        let mut cmd = cli(root);
        cmd.args(["thread", "start", "proj-1", "go", "--json"]);
        cmd
    };
    let wrong = sign(&SigningKey::from_bytes(&[8; 32]));
    let mut invalid = start();
    invalid.args(["--admission", &wrong]);
    let mut denied = start();
    denied
        .args(["--admission", &token])
        .env("CANICODE_SERVER_TOKEN", "unauthorized");
    let mut mismatch = start();
    mismatch.args([
        "--admission",
        &token,
        "--provider",
        "ohmypi",
        "--model",
        "other",
    ]);
    let mut scoped = start();
    scoped
        .args(["--admission", &token])
        .env("T3CODE_THREAD_ID", "provider");
    for mut cmd in [invalid, denied, mismatch, scoped, start()] {
        let output = cmd.output().await.unwrap();
        assert_eq!(output.status.code(), Some(1));
        assert!(output.stdout.is_empty());
        assert!(!String::from_utf8_lossy(&output.stderr).contains(&token));
    }
    let thread_id = ThreadId::new("thread-1").unwrap();
    assert!(
        runtime
            .store
            .load_thread_projection(&thread_id)
            .await
            .unwrap()
            .is_none()
    );
    let prompt = "  Investigate\nline two\n";
    let mut child = cli(root)
        .args([
            "thread",
            "start",
            "proj-1",
            "-",
            "--provider",
            "ohmypi",
            "--model",
            "openai-codex/gpt-6.3-astra",
            "--option",
            "thinking=medium",
            "--title",
            "Review",
            "--wait",
            "--json",
            "--admission",
        ])
        .arg(&file)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(prompt.as_bytes())
        .await
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let line = lines.next_line().await.unwrap().unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&line).unwrap(),
        json!({"event":"admitted","threadId":"thread-1","runId":"run-1","admittedRunId":"run-1"})
    );
    let projection = runtime
        .store
        .load_thread_projection(&thread_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(projection.thread.title.as_str(), "Review");
    assert_eq!(projection.messages[0]["text"], prompt);
    assert_eq!(projection.runs[0]["status"], "starting");
    runtime
        .sink
        .dispatch_command(
            &context("done"),
            &OrchestrationCommand::RunComplete {
                thread_id,
                run_id: RunId::new("run-1").unwrap(),
                checkpoint_scope_id: None,
            },
            None,
        )
        .await
        .unwrap();
    let line = lines.next_line().await.unwrap().unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&line).unwrap(),
        json!({"threadId":"thread-1","runId":"run-1","admittedRunId":"run-1",
            "status":"completed","reply":null,"error":null})
    );
    assert!(child.wait().await.unwrap().success());
    let receipt = success(
        start()
            .args(["--admission", &token])
            .output()
            .await
            .unwrap(),
    );
    assert_eq!(
        receipt,
        json!({"threadId":"thread-1","projectId":"proj-1","runId":"run-1"})
    );
    let active: i64 = db(root)
        .query_row(
            "SELECT count(*) FROM auth_sessions WHERE revoked_at IS NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(active, 0);
}

#[tokio::test]
async fn thread_start_rejects_missing_or_malformed_admission_empty_input_and_offline_server() {
    let server = Server::start().await;
    let root = server.root.path();
    let path = root.join("launch");
    for contents in [None, Some("  \n"), Some("not.a.signature")] {
        if let Some(text) = contents {
            fs::write(&path, text).unwrap();
        }
        let output = cli(root)
            .args(["thread", "start", "project", "go", "--admission"])
            .arg(&path)
            .output()
            .await
            .unwrap();
        assert_eq!(output.status.code(), Some(1));
        assert!(output.stdout.is_empty());
        assert!(String::from_utf8_lossy(&output.stderr).contains("admission"));
    }
    let missing = cli(root)
        .args(["thread", "start", "project", "-", "--admission"])
        .output()
        .await
        .unwrap();
    assert_eq!(missing.status.code(), Some(2));
    let empty = cli(root)
        .args(["thread", "start", "project", "-"])
        .output()
        .await
        .unwrap();
    assert_eq!(empty.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&empty.stderr).contains("empty"));
    let offline = cli(root)
        .args(["thread", "start", "project", "go"])
        .env("CANICODE_SERVER_URL", "http://127.0.0.1:0")
        .env("CANICODE_SERVER_TOKEN", "unreachable")
        .output()
        .await
        .unwrap();
    assert_eq!(offline.status.code(), Some(1));
    assert!(offline.stdout.is_empty());
}

#[tokio::test]
async fn offline_project_commands_persist_without_a_running_server() {
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    let added = success(
        cli(root)
            .args(["project", "add"])
            .arg(root)
            .args(["--title", "Main", "--json"])
            .output()
            .await
            .unwrap(),
    );
    let id = added["id"]
        .as_str()
        .expect("project add must return the registered project");
    let title: String = db(root)
        .query_row(
            "SELECT title FROM projection_projects WHERE project_id=?",
            [id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(title, "Main");
    let rename = success(
        cli(root)
            .args(["project", "rename", id, "Edited", "--json"])
            .output()
            .await
            .unwrap(),
    );
    assert_eq!(rename["title"], "Edited");
    let second = root.join("second");
    fs::create_dir(&second).unwrap();
    let file = root.join("projects.json");
    fs::write(
        &file,
        json!([{"workspaceRoot":root,"title":"Ignore"},{"workspaceRoot":second,"title":"Second"}])
            .to_string(),
    )
    .unwrap();
    let summary = success(
        cli(root)
            .args(["project", "import", "--log-level", "none", "--file"])
            .arg(&file)
            .output()
            .await
            .unwrap(),
    );
    assert_eq!(summary["created"], 1);
    assert_eq!(summary["existing"], 1);
    let removed = success(
        cli(root)
            .args(["project", "remove", id, "--json"])
            .output()
            .await
            .unwrap(),
    );
    assert_eq!(removed["title"], "Edited");
    let sync = |allowed: &Path| {
        let mut cmd = cli(root);
        cmd.env("CANIX_WORKSPACE_ROOT", root)
            .args(["project", "sync", "--permitted-root"])
            .arg(allowed)
            .arg("--")
            .arg(BIN)
            .args(["project", "import", "--file"])
            .arg(&file);
        cmd
    };
    assert!(!sync(&second).output().await.unwrap().status.success());
    let synced = success(sync(root).output().await.unwrap());
    assert_eq!(synced["existing"], 1);
    assert_eq!(synced["created"], 1);
}

#[cfg(unix)]
#[tokio::test]
async fn project_add_refuses_missing_inaccessible_and_symlinked_paths() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let dir = TempDir::new().unwrap();
    let root = dir.path();
    fs::create_dir(root.join("closed")).unwrap();
    fs::set_permissions(root.join("closed"), fs::Permissions::from_mode(0)).unwrap();
    fs::write(root.join("file"), "not a directory").unwrap();
    symlink(root, root.join("link")).unwrap();
    for name in ["missing", "file", "link", "link/closed", "closed"] {
        let result = cli(root)
            .args(["project", "add"])
            .arg(root.join(name))
            .output()
            .await
            .unwrap();
        assert!(!result.status.success(), "{name}");
        assert!(result.stdout.is_empty());
    }
    fs::set_permissions(root.join("closed"), fs::Permissions::from_mode(0o700)).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn desktop_enrolls_a_verified_peer_reuses_the_session_and_revokes_failed_imports() {
    use std::os::unix::fs::PermissionsExt;
    let server = Server::start().await;
    let root = server.root.path();
    let home = root.join("home");
    let desktop = root.join("desktop");
    fs::write(&desktop, "#!/bin/sh\nset -eu\n[ \"$1 $2 $3\" = '--import-connections - --base-dir' ]\numask 077\ncat > \"$4/desktop-connection-catalog.json\"\n").unwrap();
    fs::set_permissions(&desktop, fs::Permissions::from_mode(0o700)).unwrap();
    let plan = root.join("enroll.json");
    fs::write(&plan, json!({"localHost":"test", "baseDir":home, "desktop":desktop, "peers":[{"host":"test","urls":[server.origin],"routes":["test"],"cli":BIN}]}).to_string()).unwrap();
    let connect = || {
        let mut cmd = cli(root);
        cmd.args(["desktop", "connect", "--config"])
            .arg(&plan)
            .arg("--json");
        cmd
    };
    let first = success(connect().output().await.unwrap());
    assert_eq!(first["peers"][0]["status"], "enrolled");
    let catalog: Value =
        serde_json::from_slice(&fs::read(home.join("desktop-connection-catalog.json")).unwrap())
            .unwrap();
    let token = catalog["credentials"][0]["credential"]["token"]
        .as_str()
        .unwrap();
    assert!(!first.to_string().contains(token));
    let session = server.auth.verify_session_token(token).await.unwrap();
    assert_eq!(session.subject, "canicode:desktop:test");
    let receipt = home.join("desktop-enrollment/test.session");
    assert!(
        fs::read_to_string(&receipt)
            .unwrap()
            .starts_with(&session.session_id)
    );
    assert_eq!(
        fs::metadata(&receipt).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(
        success(connect().output().await.unwrap())["peers"][0]["status"],
        "unchanged"
    );
    server
        .auth
        .revoke_session_unchecked(&session.session_id)
        .await
        .unwrap();
    fs::write(&desktop, "#!/bin/sh\nexit 1\n").unwrap();
    let failed = connect().output().await.unwrap();
    assert!(!failed.status.success());
    let remaining: i64 = db(root)
        .query_row(
            "SELECT count(*) FROM auth_sessions WHERE revoked_at IS NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(remaining, 0);
}
