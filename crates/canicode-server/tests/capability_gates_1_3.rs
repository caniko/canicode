//! Server admission and packaged P7 isolation are separate gates: a working
//! launcher alone cannot qualify a server that failed to advertise or bind it.
#[path = "support/rollback_worker.rs"]
pub mod rollback_worker;

use std::{env, path::Path, process::Stdio};

use anyhow::{Context, Result, ensure};
use canicode_protocol::p5::{
    BodylessPreflightRequest, SUPPLIED_ONLY_MAX_TASK_CHARS, WireEffortLevel,
};
use canicode_server::providers::ohmypi::{
    OhMyPiLaunchSettings, OhMyPiRuntime, UnixListenerHealthProbe, WorkerProfileConfig,
    evaluate_four_way_profiles,
};
use canicode_server::traits::{
    ProjectId, ProviderRuntime, ProviderTurnRequest, RunId, WorkspaceHandle,
};
use rollback_worker::*;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const ABSENT: &str = "REVIEWER_SOCKET_UNAVAILABLE";
const UNSUPPORTED: &str = "WORKER_PROFILE_UNSUPPORTED";

fn settings() -> Result<OhMyPiLaunchSettings> {
    let mut settings = OhMyPiLaunchSettings::interactive_only(env::var("OMP")?);
    settings.custom_models = vec![MODEL.into()];
    let worker = |var: &str, profile: &str, socket: &str| -> Result<_> {
        Ok(WorkerProfileConfig {
            launcher_path: env::var(var)?.into(),
            listener_socket: Path::new(PROXY).join(socket),
            admitted_root: (profile != PROFILE).then(|| ROOT.as_str().into()),
            expected_profile_name: profile.into(),
            expected_model: MODEL.into(),
            configured_efforts: env::var("CANICODE_OMP_SCOPED_READ_ONLY_EFFORTS")?
                .split(',')
                .map(|s| WireEffortLevel::parse_strict(s).context("wire effort"))
                .collect::<Result<_>>()?,
        })
    };
    settings.scoped_write = Some(worker("SCOPED", "scoped", WRITER)?);
    // Atlas routes Astra checkout reviews through omp-scoped's reviewer role.
    // omp-read-only targets worker-google.sock, not astra-reviewer.sock.
    settings.checkout_read_only = Some(worker("SCOPED", "read_only", REVIEWER)?);
    settings.supplied_only = Some(worker("SUPPLIED", PROFILE, REVIEWER)?);
    Ok(settings)
}

async fn profiles(restored: bool) -> Result<()> {
    let settings = settings()?;
    let root = Some(Path::new(WORKSPACE.as_str()));
    let matrix = evaluate_four_way_profiles(
        &settings,
        &UnixListenerHealthProbe,
        root,
        root,
        Some(WireEffortLevel::Xhigh),
    )
    .await;
    ensure!(
        matrix.interactive.ready && matrix.scoped_write.ready,
        "unavailable interactive/scoped_write control"
    );
    ensure!(
        matrix.checkout_read_only.ready == restored
            && matrix.checkout_read_only.reason_code == (!restored).then_some(ABSENT),
        "checkout reviewer: {:?}",
        matrix.checkout_read_only.reason_code
    );
    ensure!(
        !matrix.supplied_only.ready
            && matrix.supplied_only.reason_code
                == Some(if restored { UNSUPPORTED } else { ABSENT }),
        "supplied reviewer: {:?}",
        matrix.supplied_only.reason_code
    );
    Ok(())
}

#[test]
fn atlas_profile_matrix() -> Result<()> {
    isolated("atlas_profile_matrix", &[], async {
        let markers = seed()?;
        let mut writer = Listener::bind(WRITER, "scoped", &[])?;
        profiles(false).await?;
        let mut checkout = Listener::bind(REVIEWER, "read_only", &markers)?;
        profiles(true).await?;
        writer.quiet(0).await?;
        checkout.quiet(0).await
    })
}

fn reason(value: &Value, code: &str) -> bool {
    match value {
        Value::Object(object) => object.values().any(|v| reason(v, code)),
        Value::Array(values) => values.iter().any(|v| reason(v, code)),
        Value::String(s) => s
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .any(|word| word == code),
        _ => false,
    }
}

async fn surfaces(app: &mut App, parent: &mut Parent, restored: bool) -> Result<()> {
    let code = if restored { UNSUPPORTED } else { ABSENT };
    let catalog = parent
        .call(
            "orchestrator_capabilities",
            json!({"projectId":PROJECT,"search":MODEL}),
        )
        .await?;
    let provider = catalog["providers"]
        .as_array()
        .context("provider catalog")?
        .iter()
        .find(|p| p["providerInstanceId"] == "ohmypi")
        .context("OMP catalog")?;
    let model = provider["models"]
        .as_array()
        .context("model catalog")?
        .iter()
        .find(|m| m["id"] == MODEL)
        .context("missing Astra")?;
    let granted = |grant: &str| {
        model[grant]["efforts"]
            .as_array()
            .is_some_and(|v| v.iter().any(|x| x == "xhigh"))
    };
    ensure!(
        model["options"]
            .as_array()
            .context("model options")?
            .iter()
            .any(|opt| opt["id"] == "thinking"
                && opt["values"]
                    .as_array()
                    .is_some_and(|v| v.iter().any(|x| x == "xhigh")))
            && model["scopedDelegation"]["efforts"]
                .as_array()
                .is_some_and(|v| v.iter().any(|x| x == "high")),
        "interactive xhigh or scoped write unavailable"
    );
    ensure!(
        granted("readOnlyDelegation") == restored
            && !granted("suppliedOnlyDelegation")
            && reason(provider, code),
        "catalog reviewer drift: expected {code}"
    );
    let tools = app
        .call("tools.list", json!({"projectId":PROJECT,"scope":"live"}))
        .await?;
    ensure!(
        tools["scope"] == "live"
            && tools["tools"]
                .as_array()
                .context("missing tools")?
                .iter()
                .any(|t| t["toolName"] == "delegate_task" && reason(&t["decision"], code)),
        "tools.list missing delegation reason {code}"
    );
    for isolation in ["existing_worktree", "supplied_only"] {
        let mut input = json!({"mode":"preflight","isolation":isolation,"target":{"providerInstanceId":"ohmypi","model":MODEL,"effort":"xhigh"},"writeScope":{"isolation":"read_only","paths":[]}});
        if isolation == "existing_worktree" {
            input["worktreePath"] = json!(format!("{}/review", *POOL));
        }
        serde_json::from_value::<BodylessPreflightRequest>(input.clone())?
            .validate()
            .map_err(anyhow::Error::msg)?;
        let verdict = parent.call("delegate_task", input.clone()).await?;
        if restored && isolation == "existing_worktree" {
            ensure!(
                verdict["readiness"] == "ready",
                "checkout route not restored"
            );
            continue;
        }
        ensure!(
            verdict["readiness"] == "blocked" && reason(&verdict, code),
            "preflight: expected {code}"
        );
        input["mode"] = json!("wait");
        input["task"] = json!("Review only this sentence.");
        input["clientRequestId"] = json!(format!("{code}-{isolation}"));
        let denial = parent.call("delegate_task", input).await?;
        ensure!(
            reason(&denial, code) && denial["childThreadId"].is_null(),
            "delegate_task: expected {code}"
        );
    }
    ensure!(children()? == 0, "denied delegation created a child");
    Ok(())
}

#[test]
fn atlas_drift() -> Result<()> {
    isolated("atlas_drift", &[RUST], async {
        let markers = seed()?;
        git(&[
            "worktree",
            "add",
            "--detach",
            &format!("{}/review", *POOL),
            "main",
        ])?;
        let mut writer = Listener::bind(WRITER, "scoped", &[])?;
        let mut google = Listener::bind("worker-google.sock", "checkout_read_only", &[])?;
        ensure!(
            !Path::new(PROXY).join(REVIEWER).try_exists()?,
            "reviewer must start absent"
        );
        let mut app = App::start(RUST).await?;
        app.create(PROJECT, &WORKSPACE, PARENT).await?;
        let mut parent = app.parent().await?;
        surfaces(&mut app, &mut parent, false).await?;
        let mut checkout = Listener::bind(REVIEWER, "read_only", &markers)?;
        surfaces(&mut app, &mut parent, true).await?;
        parent.finish(&app).await?;
        app.stop().await?;
        writer.quiet(0).await?;
        google.quiet(0).await?;
        checkout.quiet(0).await
    })
}

fn packet() -> String {
    let mut text = format!(
        "Review {}\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-\tbefore   \n+\t",
        uuid::Uuid::new_v4()
    );
    let remaining = SUPPLIED_ONLY_MAX_TASK_CHARS - text.len() - 1;
    let line = "  diff\t \r\n+";
    text.push_str(&line.repeat(remaining / line.len()));
    text.push_str(&" ".repeat(SUPPLIED_ONLY_MAX_TASK_CHARS - text.len() - 1));
    text.push('Z');
    text
}

#[test]
fn server_canary() -> Result<()> {
    isolated("server_canary", &[RUST], async {
        let markers = seed()?;
        let mut reviewer = Listener::bind(REVIEWER, PROFILE, &markers)?;
        let mut writer = Listener::bind(WRITER, "scoped", &[])?;
        let mut google = Listener::bind("worker-google.sock", "checkout_read_only", &[])?;
        let mut app = App::start(RUST).await?;
        app.create(PROJECT, &WORKSPACE, PARENT).await?;
        app.message("canary-history", &markers[0]).await?;
        let mut parent = app.parent().await?;
        let text = packet();
        ensure!(
            text.len() == SUPPLIED_ONLY_MAX_TASK_CHARS,
            "packet boundary"
        );
        let rejected = parent
            .call(
                "delegate_task",
                supplied_request("over-limit", &format!("{text}X")),
            )
            .await?;
        ensure!(
            rejected["isError"] == true && children()? == 0,
            "oversize request not rejected before launch"
        );
        reviewer.quiet(0).await?;
        review(&mut parent, &mut reviewer, "limit", &text).await?;
        parent.finish(&app).await?;
        app.stop().await?;
        reviewer.quiet(1).await?;
        writer.quiet(0).await?;
        google.quiet(0).await
    })
}

#[test]
fn adapter_rejects_oversize_before_launch() -> Result<()> {
    isolated("adapter_rejects_oversize_before_launch", &[], async {
        let markers = seed()?;
        let mut listener = Listener::bind(REVIEWER, PROFILE, &markers)?;
        let runtime = OhMyPiRuntime::new(settings()?);
        let prompt = format!("{}X", packet());
        let binding = json!({"version":1,"kind":"supplied_only","profile":PROFILE,"packetSha256":sha(prompt.as_bytes())});
        let error = runtime
            .start_turn(ProviderTurnRequest {
                run_id: RunId::new("over-limit"),
                workspace: WorkspaceHandle::new(ProjectId::new(PROJECT), WORKSPACE.as_str()),
                provider_instance_id: "ohmypi".into(),
                model: MODEL.into(),
                prompt,
                resume_cursor: None,
                options: [
                    ("binding".into(), binding),
                    ("effort".into(), json!("xhigh")),
                ]
                .into(),
            })
            .await
            .expect_err("oversize packet launched");
        ensure!(
            error
                .to_string()
                .contains("SUPPLIED_ONLY_LOCKOUT:extra_input"),
            "unexpected oversize denial"
        );
        listener.quiet(0).await
    })
}

// Independently pin the real worker boundary so an adapter failure can be
// distinguished from a bad worker package. This never satisfies server_canary.
#[test]
fn packaged_worker_boundary() -> Result<()> {
    isolated("packaged_worker_boundary", &[], async {
        let markers = seed()?;
        let mut reviewer = Listener::bind(REVIEWER, PROFILE, &markers)?;
        let packet = packet();
        let mut child = tokio::process::Command::new(env::var("SUPPLIED")?)
            .args([PROFILE, "xhigh"])
            .current_dir(WORKSPACE.as_str())
            .env("CANARY", &markers[0])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let mut input = child.stdin.take().context("ACP stdin")?;
        let mut output = BufReader::new(child.stdout.take().context("ACP stdout")?).lines();
        let mut session = Value::Null;
        for (id, method) in [(1, "initialize"), (2, "session/new"), (3, "session/prompt")] {
            let params = match id {
                1 => json!({"protocolVersion":1,"clientCapabilities":{}}),
                2 => json!({"cwd":"/work","mcpServers":[]}),
                _ => json!({"sessionId":session,"prompt":[{"type":"text","text":packet}]}),
            };
            let frame = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
            input.write_all(format!("{frame}\n").as_bytes()).await?;
            if id == 3 {
                let request = reviewer.next().await?;
                ensure!(
                    request.packet()?.as_bytes() == packet.as_bytes(),
                    "large diff changed in flight"
                );
                request.complete().await?;
            }
            loop {
                let line = output
                    .next_line()
                    .await?
                    .context("worker exited before ACP response")?;
                ensure!(!markers.iter().any(|m| line.contains(m)), "ACP canary leak");
                let reply: Value = serde_json::from_str(&line)?;
                ensure!(reply.get("error").is_none(), "{method}: ACP error");
                if reply["id"] != id {
                    ensure!(
                        matches!(
                            reply["params"]["update"]["sessionUpdate"].as_str(),
                            Some("agent_message_chunk" | "agent_thought_chunk" | "usage_update")
                        ),
                        "unexpected ACP callback"
                    );
                    continue;
                }
                let result = &reply["result"];
                match id {
                    1 => ensure!(
                        result["agentCapabilities"] == json!({}),
                        "nonempty ACP inventory"
                    ),
                    2 => session = json!(result["sessionId"].as_str().context("new session")?),
                    _ => ensure!(result["stopReason"] == "end_turn", "review did not settle"),
                }
                break;
            }
        }
        drop(input);
        ensure!(child.wait().await?.success(), "worker exit");
        reviewer.quiet(1).await
    })
}
