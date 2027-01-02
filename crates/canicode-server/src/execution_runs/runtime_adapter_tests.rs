use std::io::ErrorKind;
use std::process::Command;

use async_trait::async_trait;
use canicode_protocol::primitives::{
    CanonicalAbsPath, ProviderDriverKind, RelativeGrantPath, StrictSingleLineId,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use tempfile::TempDir;

use super::*;
use crate::execution_runs::context_watchdog::ContextWatchdogAction;
use crate::execution_runs::verification_runner::TAIL_BYTES;
use crate::providers::RecordedAcpTransport;
use crate::providers::pi::{PiScanState, parse_omp_line};
use crate::traits::{
    ProjectId, ProviderCapabilitiesSnapshot, ProviderRuntimeHealth, WorkspaceHandle,
};

const TIMEOUT: Duration = Duration::from_secs(5);

fn launch() -> (TempDir, ProductionWorkerLaunch) {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().canonicalize().unwrap();
    for args in [
        &["init", "-q", "repo"][..],
        &[
            "-C", "repo", "worktree", "add", "-q", "--orphan", "-b", "worker", "../wt",
        ],
    ] {
        assert!(
            Command::new("git")
                .current_dir(&dir)
                .args(args)
                .status()
                .unwrap()
                .success()
        );
    }
    let primary = dir.join("wt");
    let binding = ExecutionBinding::ScopedWrite {
        checkout: CanonicalAbsPath::new(primary.to_str().unwrap()).unwrap(),
        identity: StrictSingleLineId::new("base-sha").unwrap(),
        paths: vec![RelativeGrantPath::new("src").unwrap()],
    };
    (
        tmp,
        ProductionWorkerLaunch {
            worktree_paths: BTreeMap::from([("project".into(), primary.clone())]),
            primary_worktree: primary,
            turn: ProviderTurnRequest {
                run_id: RunId::new("worker-1"),
                workspace: WorkspaceHandle::new(ProjectId::new("project"), dir.join("repo")),
                provider_instance_id: "ohmypi".into(),
                model: "worker".into(),
                prompt: "implement".into(),
                options: BTreeMap::from([(
                    "binding".into(),
                    serde_json::to_value(binding).unwrap(),
                )]),
                resume_cursor: None,
            },
            verification_commands: vec!["pwd".into()],
            verification_timeout: TIMEOUT,
            budget: BudgetConfig::DEFAULT,
            continuations_used: 0,
        },
    )
}

#[derive(Clone, Copy)]
enum Provider {
    Acknowledge,
    Fail,
    Hang,
}

#[async_trait]
impl ProviderRuntime for Provider {
    fn driver_kind(&self) -> ProviderDriverKind {
        ProviderDriverKind::new_strict("ohmypi").unwrap()
    }

    async fn start_turn(
        &self,
        turn: ProviderTurnRequest,
    ) -> Result<ProviderTurnHandle, TraitError> {
        let cwd = turn.workspace.effective_root();
        assert_ne!(cwd, turn.workspace.workspace_root);
        assert_eq!(turn.options["binding"]["checkout"], cwd.to_str().unwrap());
        assert_eq!(turn.options["profile"], "scoped_write");
        Ok(ProviderTurnHandle {
            run_id: turn.run_id,
            provider_session_id: "session".into(),
            provider_turn_id: Some("turn".into()),
        })
    }

    async fn interrupt_turn(&self, run_id: &RunId) -> Result<(), TraitError> {
        assert_eq!(run_id.as_str(), "worker-1");
        match self {
            Self::Acknowledge => Ok(()),
            Self::Fail => Err(TraitError::Unavailable("transport closed".into())),
            Self::Hang => std::future::pending().await,
        }
    }

    async fn capabilities(
        &self,
        _: &WorkspaceHandle,
    ) -> Result<ProviderCapabilitiesSnapshot, TraitError> {
        unreachable!()
    }

    async fn health(&self) -> Result<ProviderRuntimeHealth, TraitError> {
        unreachable!()
    }
}

async fn report(
    handle: ProviderTurnHandle,
    compaction: bool,
) -> Result<ProviderTurnReport, TraitError> {
    let capture = OmpCapture::default();
    let transport = ObservedTransport {
        prompt: capture.prompt.clone(),
        inner: RecordedAcpTransport::from_script(vec![
            JsonRpcMessage::notification(
                "session/update",
                json!({
                    "sessionId": "session", "update": {"sessionUpdate": "usage_update", "used": 180050}
                }),
            ),
            JsonRpcMessage::notification(
                OMP_COMPACTION_START_METHOD,
                json!({
                    "sessionId": if compaction { "session" } else { "another-session" }
                }),
            ),
            JsonRpcMessage::ok_response(json!(3), json!({"stopReason":"end_turn"})),
        ]),
    };
    transport
        .send(JsonRpcMessage::request(
            3,
            "session/prompt",
            json!({"sessionId":"session"}),
        ))
        .await?;
    while transport.recv().await?.is_some() {}
    capture.outputs.record(
        handle.run_id.as_str(),
        "All tests passed. tokens_used: 1".into(),
    );
    capture.report(handle).await
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn stop_reaps_the_provider_and_verifier_after_dispatch_is_dropped() {
    use crate::providers::AcpSpawnSpec;
    let (_tmp, mut launch) = launch();
    let listener = tokio::net::UnixListener::bind(launch.primary_worktree.join("ready")).unwrap();
    launch.verification_commands = vec![
        r#"python3 -c 'import socket; s=socket.socket(socket.AF_UNIX); s.connect("ready"); s.recv(1)'"#.into(),
    ];
    let processes = Arc::new(TurnProcesses::default());
    let provider = StdioAcpTransport::spawn(&AcpSpawnSpec {
        command: "sh".into(),
        args: vec!["-c".into(),
            r#"printf '{"jsonrpc":"2.0","method":"ready","params":{"pid":%s}}\n' "$$"; exec cat"#.into()],
        cwd: None,
        env: BTreeMap::new(),
        clear_env: false,
    }).unwrap();
    let provider = processes.track(Arc::new(provider)).unwrap();
    let Some(JsonRpcMessage::Notification { params: Some(params), .. }) =
        provider.recv().await.unwrap() else { panic!("missing child PID") };
    let pid = params["pid"].as_u64().unwrap();
    drop(provider);
    let adapter = WorkerRuntimeAdapter::with_processes(
        Arc::new(Provider::Acknowledge), launch, processes.clone(),
    );
    let (connection, _) = tokio::select! {
        ready = tokio::time::timeout(TIMEOUT, listener.accept()) => ready.unwrap().unwrap(),
        result = adapter.run_worker_turn(|handle| report(handle, false)) => panic!("{result:?}"),
    };
    let verifier = connection.peer_cred().unwrap().pid().unwrap();
    let children = [format!("/proc/{pid}"), format!("/proc/{verifier}")];
    assert!(children.iter().all(|p| Path::new(p).exists()));
    tokio::time::timeout(TIMEOUT, processes.stop()).await.unwrap().unwrap();
    assert!(children.iter().all(|p| !Path::new(p).exists()));
}

#[tokio::test]
async fn rejects_workspace_root_unprovisioned_checkout_and_binding_mismatch() {
    let (_tmp, mut launch) = launch();
    let primary = launch.primary_worktree.clone();
    let root = launch.turn.workspace.workspace_root.clone();
    launch.worktree_paths.insert("project".into(), root.clone());
    launch.primary_worktree = root.clone();
    assert!(matches!(launch.bind(), Err(TraitError::Unauthorized(_))));
    assert!(
        VerificationRunner::run_commands(&root, &["pwd".into()], TIMEOUT)
            .await
            .is_err()
    );
    launch.primary_worktree = primary.clone();
    assert!(matches!(launch.bind(), Err(TraitError::Unauthorized(_))));
    launch.worktree_paths.insert("project".into(), primary);
    launch.turn.options.get_mut("binding").unwrap()["checkout"] = root.to_str().unwrap().into();
    assert!(matches!(launch.bind(), Err(TraitError::Unauthorized(_))));
}

#[tokio::test]
async fn watchdog_and_reviewer_receive_provider_usage_and_independent_command_evidence() {
    for (compaction, expected) in [
        (false, ContextWatchdogAction::WarnWrapUp),
        (true, ContextWatchdogAction::BailoutHandoff),
    ] {
        let (_tmp, mut launch) = launch();
        let worktree = launch.primary_worktree.clone();
        launch.verification_commands.push("false".into());
        let result = WorkerRuntimeAdapter::new(Arc::new(Provider::Acknowledge), launch)
            .run_worker_turn(|handle| report(handle, compaction))
            .await
            .unwrap();
        assert_eq!(result.tokens_used, 180_050);
        assert_eq!(result.compaction_warning, compaction);
        assert_eq!(result.pressure.action, expected);
        let evidence: Vec<VerificationCommandRecord> =
            serde_json::from_str(&result.test_output).unwrap();
        assert_eq!(evidence, result.verification_records);
        assert_eq!(evidence[0].stdout_tail.trim(), worktree.to_str().unwrap());
        assert_eq!(evidence[0].exit_code, 0);
        assert_eq!(evidence[1].exit_code, 1);
    }
}

fn driver_turn(handle: ProviderTurnHandle, events: Vec<DriverStreamEvent>) -> TurnExecutionOutcome {
    TurnExecutionOutcome {
        handle,
        events,
        text: String::new(),
        executed_model: None,
        usage: None,
        cancelled: false,
    }
}

#[tokio::test]
async fn absent_or_cost_only_usage_cannot_become_zero_token_success() {
    for cost_only in [false, true] {
        let (_tmp, launch) = launch();
        let result = WorkerRuntimeAdapter::new(Arc::new(Provider::Acknowledge), launch)
            .run_worker_turn(|handle| async move {
                let mut turn = driver_turn(handle, vec![DriverStreamEvent::TurnCompleted { text: None }]);
                if cost_only {
                    turn.usage = parse_omp_line(
                        r#"{"type":"usage","id":"msg","timestamp":"2026-01-02T03:04:05Z","usage":{"cost":{"total":0.01}}}"#,
                        &mut PiScanState {session_id: "session".into()},
                    ).pop();
                    assert!(turn.usage.is_some());
                }
                ProviderTurnReport::from_driver(turn, false)
            }).await;
        assert!(matches!(result, Err(TraitError::Unavailable(_))));
    }
}

#[tokio::test]
async fn codex_request_deltas_sharing_a_turn_key_both_reach_the_watchdog() {
    let (_tmp, launch) = launch();
    let result = WorkerRuntimeAdapter::new(Arc::new(Provider::Acknowledge), launch)
        .run_worker_turn(|handle| async move {
            let mut delta = parse_omp_line(
                r#"{"type":"usage","id":"msg","timestamp":"2026-01-02T03:04:05Z","usage":{"input":99000,"output":1000}}"#,
                &mut PiScanState {session_id: "session".into()},
            ).pop().unwrap();
            delta.provider = "codex".into();
            delta.dedupe_key = Some("codex:session:turn".into());
            let turn = driver_turn(handle, vec![
                DriverStreamEvent::UsageObserved { usage: delta.clone() },
                DriverStreamEvent::UsageObserved { usage: delta },
                DriverStreamEvent::TurnCompleted { text: None },
            ]);
            ProviderTurnReport::from_driver(turn, false)
        }).await.unwrap();
    assert_eq!(result.tokens_used, 200_000);
    assert_eq!(
        result.pressure.action,
        ContextWatchdogAction::BailoutHandoff
    );
}

#[tokio::test(start_paused = true)]
async fn a_local_cancel_flag_or_failed_verifier_cannot_confirm_exit() {
    for local_cancel in [true, false] {
        let (_tmp, mut launch) = launch();
        launch.verification_commands = vec!["pwd && false".into()];
        let id = launch.turn.run_id.clone();
        let adapter = WorkerRuntimeAdapter::new(Arc::new(Provider::Acknowledge), launch);
        let control = adapter.interrupt_handle();
        let result = adapter
            .run_worker_turn(|handle| async move {
                if !local_cancel {
                    return report(handle, false).await;
                }
                let mut turn = driver_turn(
                    handle,
                    vec![DriverStreamEvent::TurnCancelled {
                        reason: "cancelled".into(),
                    }],
                );
                turn.cancelled = true;
                ProviderTurnReport::from_driver(turn, false)
            })
            .await;
        let message = result.unwrap_err().to_string();
        assert!(message.contains(if local_cancel {
            "missing terminal driver event"
        } else {
            "verification failed"
        }));
        assert!(matches!(
            control.interrupt_and_confirm(&id, TIMEOUT).await,
            Err(InterruptError::UnconfirmedStop { .. })
        ));
    }
}

#[tokio::test]
async fn both_pipes_are_drained_and_hashed_beyond_the_retained_tails() {
    let (_tmp, launch) = launch();
    let commands = [
        "python3 -c 'import sys; sys.stdout.write(\"x\"*131072); sys.stderr.write(\"y\"*131072); sys.exit(23)'".into(),
        "printf '%s' 'literal ; $(touch injected)'".into(),
    ];
    let results = VerificationRunner::run_commands(&launch.primary_worktree, &commands, TIMEOUT)
        .await
        .unwrap();
    let first = &results[0];
    assert_eq!(first.exit_code, 23);
    assert_eq!(first.stdout_tail, "x".repeat(TAIL_BYTES));
    assert_eq!(first.stderr_tail, "y".repeat(TAIL_BYTES));
    let expected = Sha256::new()
        .chain_update(Sha256::digest(vec![b'x'; 131072]))
        .chain_update(Sha256::digest(vec![b'y'; 131072]))
        .finalize();
    assert_eq!(first.output_digest, hex::encode(expected));
    assert_eq!(results[1].exit_code, 0);
    assert_eq!(results[1].stdout_tail, "literal ; $(touch injected)");
    assert!(!launch.primary_worktree.join("injected").exists());
}

#[tokio::test]
async fn refuses_chaining_and_times_out_a_command_with_open_pipes() {
    let (_tmp, launch) = launch();
    let path = &launch.primary_worktree;
    let invalid =
        VerificationRunner::run_commands(path, &["pwd && touch injected".into()], TIMEOUT)
            .await
            .unwrap_err();
    assert_eq!(invalid.kind(), ErrorKind::InvalidInput);
    assert!(!path.join("injected").exists());
    let timed_out =
        VerificationRunner::run_commands(path, &["sleep 60".into()], Duration::from_millis(50))
            .await
            .unwrap_err();
    assert_eq!(timed_out.kind(), ErrorKind::TimedOut);
}

#[tokio::test]
async fn interrupt_acknowledgement_waits_for_matching_terminal_turn() {
    let (_tmp, launch) = launch();
    let id = launch.turn.run_id.clone();
    let adapter = WorkerRuntimeAdapter::new(Arc::new(Provider::Acknowledge), launch);
    let control = adapter.interrupt_handle();
    let (ready, running) = tokio::sync::oneshot::channel();
    let (finish, exit) = tokio::sync::oneshot::channel();
    let run = adapter.run_worker_turn(|handle| async move {
        ready.send(()).unwrap();
        exit.await.unwrap();
        report(handle, false).await
    });
    let stop = async {
        running.await.unwrap();
        let mut stop = std::pin::pin!(control.interrupt_and_confirm(&id, TIMEOUT));
        assert!(futures::poll!(&mut stop).is_pending());
        finish.send(()).unwrap();
        stop.await.unwrap()
    };
    let (outcome, confirmation) = tokio::join!(run, stop);
    assert_eq!(confirmation.session_id, id);
    let outcome = outcome.unwrap();
    assert_eq!(outcome.status, WorkerTurnStatus::Interrupted);
    assert!(outcome.verification_records.is_empty());
}

#[tokio::test(start_paused = true)]
async fn transport_error_hung_interrupt_and_missing_exit_all_block_the_scheduler() {
    for provider in [Provider::Fail, Provider::Hang, Provider::Acknowledge] {
        let (_tmp, launch) = launch();
        let id = launch.turn.run_id.clone();
        let adapter = WorkerRuntimeAdapter::new(Arc::new(provider), launch);
        let err = adapter
            .interrupt_handle()
            .interrupt_and_confirm(&id, TIMEOUT)
            .await
            .unwrap_err();
        let InterruptError::UnconfirmedStop { session_id, source } = err;
        assert_eq!(session_id, id);
        match provider {
            Provider::Fail => assert!(
                matches!(source, TraitError::Unavailable(reason) if reason == "transport closed")
            ),
            _ => assert!(source.to_string().contains("timed out")),
        }
    }
}
