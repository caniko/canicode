use std::fs;
use std::path::PathBuf;

use canicode_protocol::p5::{
    BodylessPreflightRequest, CanicodeInvocationRecord, CapabilityDecision,
    CapabilityDecisionScope, CapabilityReadiness, EXECUTION_RUNS_WS_METHODS, ExecutionBinding,
    ExecutionEvidenceRecord, ExecutionOutcome, ExecutionRun, ExecutionRunAuditEventRecord,
    ExecutionRunInputRecord, ExecutionRunNodeState, ExecutionRunRevisionRecord,
    ExecutionRunsCancelInput, ExecutionRunsEventsInput, ExecutionRunsEventsResult,
    ExecutionRunsGetInput, ExecutionRunsGetResult, ExecutionRunsListInput, ExecutionRunsListResult,
    ExecutionRunsPauseInput, ExecutionRunsResumeInput, ExecutionRunsRetryNodeInput,
    ExecutionRunsStartInput, ExecutionRunsStartResult, HandoffManifest, P5_WS_METHODS,
    P5DelegationRequest, SuppliedOnlyDelegationRequest, WireEffortLevel, decode_run_node_scope_id,
    encode_run_node_scope_id, validate_execution_run_events_stream,
};
use serde_json::Value;

fn load_p5_fixture(rel: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/p5")
        .join(rel);
    let raw = fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("failed to read fixture {}: {e}", path.display()));
    serde_json::from_str(&raw)
        .unwrap_or_else(|e| panic!("invalid JSON in {}: {e}", path.display()))
}

#[test]
fn capability_decision_v1_and_absent_version_fail_closed() {
    let pos = load_p5_fixture("positive/capability_decision.json");
    let neg = load_p5_fixture("negative/capability_and_preflight_rejections.json");

    let ready: CapabilityDecision = serde_json::from_value(pos["readyLive"].clone()).unwrap();
    assert!(ready.is_ready());
    assert_eq!(ready.version, Some(1));
    assert_eq!(ready.scope, CapabilityDecisionScope::Live);
    assert_eq!(serde_json::to_value(&ready).unwrap(), pos["readyLive"]);

    let blocked: CapabilityDecision =
        serde_json::from_value(pos["blockedPredicted"].clone()).unwrap();
    assert!(!blocked.is_ready());
    assert_eq!(blocked.readiness, CapabilityReadiness::Blocked);
    assert_eq!(blocked.scope, CapabilityDecisionScope::Predicted);
    assert_eq!(serde_json::to_value(&blocked).unwrap(), pos["blockedPredicted"]);

    let unknown: CapabilityDecision = serde_json::from_value(pos["unknownStale"].clone()).unwrap();
    assert!(!unknown.is_ready());
    assert_eq!(unknown.readiness, CapabilityReadiness::Unknown);
    assert_eq!(serde_json::to_value(&unknown).unwrap(), pos["unknownStale"]);

    // Absent version ALWAYS degrades fail-closed to `readiness = unknown`, even if raw JSON said `ready`.
    let downgraded: CapabilityDecision =
        serde_json::from_value(pos["absentVersionDowngradesReadyToUnknown"].clone()).unwrap();
    assert_eq!(downgraded.version, None);
    assert_eq!(downgraded.readiness, CapabilityReadiness::Unknown);
    assert!(!downgraded.is_ready());

    let downgraded_minimal: CapabilityDecision =
        serde_json::from_value(pos["absentVersionMinimalDowngradesToUnknown"].clone()).unwrap();
    assert_eq!(downgraded_minimal.version, None);
    assert_eq!(downgraded_minimal.readiness, CapabilityReadiness::Unknown);
    assert!(!downgraded_minimal.is_ready());

    for entry in neg["capabilityDecisionRejections"].as_array().unwrap() {
        let case = entry["case"].as_str().unwrap();
        assert!(
            serde_json::from_value::<CapabilityDecision>(entry["payload"].clone()).is_err(),
            "expected CapabilityDecision rejection `{case}` to fail"
        );
    }
}

#[test]
fn bodyless_preflight_and_supplied_only_positive_and_rejections() {
    let pos = load_p5_fixture("positive/preflight_and_supplied_only.json");
    let neg = load_p5_fixture("negative/capability_and_preflight_rejections.json");

    for key in [
        "preflightShared",
        "preflightWorktree",
        "preflightExistingWorktree",
        "preflightSuppliedOnly",
    ] {
        let parsed: BodylessPreflightRequest = serde_json::from_value(pos[key].clone())
            .unwrap_or_else(|e| panic!("preflight positive fixture `{key}` failed: {e}"));
        assert_eq!(serde_json::to_value(&parsed).unwrap(), pos[key]);
        // Also accepted via unified envelope as Preflight variant.
        assert!(matches!(
            serde_json::from_value::<P5DelegationRequest>(pos[key].clone()).unwrap(),
            P5DelegationRequest::Preflight(_)
        ));
    }

    let sup_explicit: SuppliedOnlyDelegationRequest =
        serde_json::from_value(pos["suppliedOnlyExplicitEffort"].clone()).unwrap();
    assert_eq!(
        sup_explicit.target.resolved_effort().unwrap(),
        WireEffortLevel::Xhigh
    );
    assert!(sup_explicit.task.as_str().contains("\n   context line"));
    assert_eq!(
        serde_json::to_value(&sup_explicit).unwrap(),
        pos["suppliedOnlyExplicitEffort"]
    );

    let sup_opts: SuppliedOnlyDelegationRequest =
        serde_json::from_value(pos["suppliedOnlyOptionsEffortWithWait"].clone()).unwrap();
    assert_eq!(
        sup_opts.target.resolved_effort().unwrap(),
        WireEffortLevel::Xhigh
    );
    assert_eq!(sup_opts.timeout_ms, Some(30_000));
    assert!(matches!(
        serde_json::from_value::<P5DelegationRequest>(
            pos["suppliedOnlyOptionsEffortWithWait"].clone()
        )
        .unwrap(),
        P5DelegationRequest::SuppliedOnly(_)
    ));

    // Bodyless preflight rejections (task, children, clientRequestId, wait options, mixed modes).
    for entry in neg["bodylessPreflightRejections"].as_array().unwrap() {
        let case = entry["case"].as_str().unwrap();
        let payload = entry["payload"].clone();
        assert!(
            serde_json::from_value::<BodylessPreflightRequest>(payload.clone()).is_err(),
            "expected BodylessPreflightRequest rejection `{case}` to fail"
        );
        assert!(
            serde_json::from_value::<P5DelegationRequest>(payload).is_err(),
            "expected P5DelegationRequest rejection `{case}` to fail"
        );
    }

    // supplied_only rejections (worktreePath, target.projectId, extra grant paths, whitespace trimming, etc.).
    for entry in neg["suppliedOnlyRejections"].as_array().unwrap() {
        let case = entry["case"].as_str().unwrap();
        let payload = entry["payload"].clone();
        assert!(
            serde_json::from_value::<SuppliedOnlyDelegationRequest>(payload.clone()).is_err(),
            "expected SuppliedOnlyDelegationRequest rejection `{case}` to fail"
        );
        assert!(
            serde_json::from_value::<P5DelegationRequest>(payload).is_err(),
            "expected P5DelegationRequest rejection `{case}` to fail"
        );
    }
}

#[test]
fn bindings_six_outcomes_run_node_scope_id_and_evidence_codecs() {
    let pos = load_p5_fixture("positive/bindings_and_evidence.json");
    let neg = load_p5_fixture("negative/bindings_and_evidence_rejections.json");

    // Closed six outcomes.
    let outcomes: Vec<ExecutionOutcome> = serde_json::from_value(pos["outcomes"].clone()).unwrap();
    assert_eq!(outcomes.as_slice(), &ExecutionOutcome::ALL);
    assert_eq!(serde_json::to_value(&outcomes).unwrap(), pos["outcomes"]);

    for bad in neg["invalidOutcomes"].as_array().unwrap() {
        assert!(
            serde_json::from_value::<ExecutionOutcome>(bad.clone()).is_err(),
            "expected invalid outcome `{bad}` to fail"
        );
    }

    // Closed binding_json v1 union (4 variants).
    for (idx, raw) in pos["bindings"].as_array().unwrap().iter().enumerate() {
        let binding: ExecutionBinding = serde_json::from_value(raw.clone())
            .unwrap_or_else(|e| panic!("binding positive #{idx} failed: {e}"));
        assert_eq!(&serde_json::to_value(&binding).unwrap(), raw);
    }
    for entry in neg["invalidBindings"].as_array().unwrap() {
        let case = entry["case"].as_str().unwrap();
        assert!(
            serde_json::from_value::<ExecutionBinding>(entry["payload"].clone()).is_err(),
            "expected binding rejection `{case}` to fail"
        );
    }

    // Canonical run_node scope ID codec (compact JSON array, no delimiter join).
    for entry in pos["runNodeScopeIds"].as_array().unwrap() {
        let run_id = entry["runId"].as_str().unwrap();
        let plan_thread_id = entry["planThreadId"].as_str().unwrap();
        let expected = entry["encoded"].as_str().unwrap();
        let encoded = encode_run_node_scope_id(run_id, plan_thread_id).unwrap();
        assert_eq!(encoded, expected);
        assert_eq!(
            decode_run_node_scope_id(&encoded).unwrap(),
            (run_id.to_owned(), plan_thread_id.to_owned())
        );
    }
    for bad in neg["invalidRunNodeScopeIds"].as_array().unwrap() {
        let raw = bad.as_str().unwrap();
        assert!(
            decode_run_node_scope_id(raw).is_err(),
            "expected run_node scope ID `{raw}` to fail"
        );
    }

    // Versioned invocations & execution evidence.
    let inv_thread: CanicodeInvocationRecord =
        serde_json::from_value(pos["invocationThreadScope"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&inv_thread).unwrap(),
        pos["invocationThreadScope"]
    );
    let inv_node: CanicodeInvocationRecord =
        serde_json::from_value(pos["invocationRunNodeScope"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&inv_node).unwrap(),
        pos["invocationRunNodeScope"]
    );
    for (idx, raw) in pos["evidenceRecords"].as_array().unwrap().iter().enumerate() {
        let rec: ExecutionEvidenceRecord = serde_json::from_value(raw.clone())
            .unwrap_or_else(|e| panic!("evidence positive #{idx} failed: {e}"));
        assert_eq!(&serde_json::to_value(&rec).unwrap(), raw);
    }

    for entry in neg["invalidInvocations"].as_array().unwrap() {
        let case = entry["case"].as_str().unwrap();
        assert!(
            serde_json::from_value::<CanicodeInvocationRecord>(entry["payload"].clone()).is_err(),
            "expected invocation rejection `{case}` to fail"
        );
    }
    for entry in neg["invalidEvidenceRecords"].as_array().unwrap() {
        let case = entry["case"].as_str().unwrap();
        assert!(
            serde_json::from_value::<ExecutionEvidenceRecord>(entry["payload"].clone()).is_err(),
            "expected evidence rejection `{case}` to fail"
        );
    }
}

#[test]
fn all_eight_execution_runs_rpcs_inputs_and_option_b_revision_deltas() {
    assert_eq!(EXECUTION_RUNS_WS_METHODS.len(), 8);
    assert_eq!(P5_WS_METHODS.len(), 9);

    let pos = load_p5_fixture("positive/execution_runs.json");
    let neg = load_p5_fixture("negative/execution_runs_rejections.json");

    // 1. executionRuns.start
    let start_in: ExecutionRunsStartInput =
        serde_json::from_value(pos["startInput"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&start_in).unwrap(), pos["startInput"]);
    let run: ExecutionRun = serde_json::from_value(pos["runSnapshot"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&run).unwrap(), pos["runSnapshot"]);
    let start_res = ExecutionRunsStartResult { run: run.clone() };
    assert_eq!(start_res.run.id.as_str(), "run-1");

    // 2. executionRuns.get
    let get_in: ExecutionRunsGetInput = serde_json::from_value(pos["getInput"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&get_in).unwrap(), pos["getInput"]);
    let get_null: ExecutionRunsGetResult =
        serde_json::from_value(pos["getResultNull"].clone()).unwrap();
    assert!(get_null.run.is_none());
    assert_eq!(serde_json::to_value(&get_null).unwrap(), pos["getResultNull"]);

    // 3. executionRuns.list
    let list_in: ExecutionRunsListInput = serde_json::from_value(pos["listInput"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&list_in).unwrap(), pos["listInput"]);
    let list_res: ExecutionRunsListResult =
        serde_json::from_value(pos["listResult"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&list_res).unwrap(), pos["listResult"]);

    // 4-7. pause, resume, cancel, retryNode
    let pause_in: ExecutionRunsPauseInput =
        serde_json::from_value(pos["pauseInput"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&pause_in).unwrap(), pos["pauseInput"]);
    let resume_in: ExecutionRunsResumeInput =
        serde_json::from_value(pos["resumeInput"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&resume_in).unwrap(), pos["resumeInput"]);
    let cancel_in: ExecutionRunsCancelInput =
        serde_json::from_value(pos["cancelInput"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&cancel_in).unwrap(), pos["cancelInput"]);
    let retry_in: ExecutionRunsRetryNodeInput =
        serde_json::from_value(pos["retryNodeInput"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&retry_in).unwrap(), pos["retryNodeInput"]);

    // 8. executionRuns.events (initial & resumed with afterRevision)
    let ev_init: ExecutionRunsEventsInput =
        serde_json::from_value(pos["eventsInputInitial"].clone()).unwrap();
    assert_eq!(ev_init.after_revision, None);
    let ev_resumed: ExecutionRunsEventsInput =
        serde_json::from_value(pos["eventsInputResumed"].clone()).unwrap();
    assert_eq!(ev_resumed.after_revision, Some(0));

    // Option B revision delta stream: monotonic revisions + changed-nodes-only deltas.
    let stream: Vec<ExecutionRunsEventsResult> =
        serde_json::from_value(pos["eventsStreamOptionB"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&stream).unwrap(),
        pos["eventsStreamOptionB"]
    );
    validate_execution_run_events_stream(None, &stream).unwrap();
    validate_execution_run_events_stream(Some(0), &stream[1..]).unwrap();

    // Non-monotonic revision (equal or decreasing) MUST fail.
    let mut dup_rev = stream.clone();
    dup_rev[1].run.revision = 0;
    assert!(validate_execution_run_events_stream(None, &dup_rev).is_err());

    let mut dec_rev = stream.clone();
    dec_rev[2].run.revision = 1;
    assert!(validate_execution_run_events_stream(None, &dec_rev).is_err());

    // Resumed stream with revision <= afterRevision MUST fail.
    assert!(validate_execution_run_events_stream(Some(1), &stream[1..]).is_err());

    // Initial snapshot without afterRevision missing nodes MUST fail.
    assert!(validate_execution_run_events_stream(None, &stream[1..]).is_err());

    // Unchanged node repeated in a subsequent delta MUST fail changed-nodes-only invariant.
    let mut unchanged_delta = stream.clone();
    unchanged_delta[1]
        .changed_nodes
        .push(stream[0].changed_nodes[0].clone());
    assert!(validate_execution_run_events_stream(None, &unchanged_delta).is_err());

    // execution_run_inputs, execution_run_revisions, and separate audit-log seq record.
    let run_input: ExecutionRunInputRecord =
        serde_json::from_value(pos["runInputRecord"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&run_input).unwrap(),
        pos["runInputRecord"]
    );
    let rev_record: ExecutionRunRevisionRecord =
        serde_json::from_value(pos["revisionRecord"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&rev_record).unwrap(),
        pos["revisionRecord"]
    );
    let audit_event: ExecutionRunAuditEventRecord =
        serde_json::from_value(pos["auditEventRecord"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&audit_event).unwrap(),
        pos["auditEventRecord"]
    );

    // Negative rejections.
    for entry in neg["startRejections"].as_array().unwrap() {
        let case = entry["case"].as_str().unwrap();
        assert!(
            serde_json::from_value::<ExecutionRunsStartInput>(entry["payload"].clone()).is_err(),
            "expected start rejection `{case}` to fail"
        );
    }
    for entry in neg["eventsInputRejections"].as_array().unwrap() {
        let case = entry["case"].as_str().unwrap();
        assert!(
            serde_json::from_value::<ExecutionRunsEventsInput>(entry["payload"].clone()).is_err(),
            "expected events input rejection `{case}` to fail"
        );
    }
    for entry in neg["eventsResultRejections"].as_array().unwrap() {
        let case = entry["case"].as_str().unwrap();
        assert!(
            serde_json::from_value::<ExecutionRunsEventsResult>(entry["payload"].clone()).is_err(),
            "expected events result rejection `{case}` to fail"
        );
    }
    let nh = &neg["nodeAndHandoffRejections"];
    assert!(serde_json::from_value::<ExecutionRunNodeState>(nh["fixCyclesThree"].clone()).is_err());
    assert!(
        serde_json::from_value::<HandoffManifest>(nh["handoffWordCountMismatch"].clone()).is_err()
    );
    assert!(
        serde_json::from_value::<ExecutionRunNodeState>(nh["handoffWrongThreadId"].clone())
            .is_err()
    );
    assert!(
        serde_json::from_value::<ExecutionRunRevisionRecord>(neg["revisionRecordMismatch"].clone())
            .is_err()
    );
    assert!(
        serde_json::from_value::<ExecutionRunInputRecord>(neg["runInputInvalidSha"].clone())
            .is_err()
    );
}

#[test]
fn p5_duplicate_keys_strict_targets_and_transactional_validator() {
    use canicode_protocol::p5::{
        BoundTargetV1, ExecutionRunEventsValidator, ObservedTargetV1, RequestedTargetV1,
    };
    use serde_json::json;

    // 1. P5DelegationRequest rejects duplicate keys at top level and inside target.options.
    let dup_mode_json = r#"{
        "mode": "preflight",
        "mode": "wait",
        "isolation": "supplied_only",
        "writeScope": { "isolation": "read_only", "paths": [] },
        "target": {
            "providerInstanceId": "ohmypi",
            "model": "openai-codex/gpt-6.3-astra",
            "effort": "xhigh"
        },
        "task": "Review diff.",
        "clientRequestId": "req-dup-1",
        "timeoutMs": 5000
    }"#;
    assert!(serde_json::from_str::<P5DelegationRequest>(dup_mode_json).is_err());

    let dup_nested_opt_json = r#"{
        "isolation": "supplied_only",
        "writeScope": { "isolation": "read_only", "paths": [] },
        "target": {
            "providerInstanceId": "ohmypi",
            "model": "openai-codex/gpt-6.3-astra",
            "options": { "effort": "low", "effort": "xhigh" }
        },
        "task": "Review diff.",
        "clientRequestId": "req-dup-2"
    }"#;
    assert!(serde_json::from_str::<P5DelegationRequest>(dup_nested_opt_json).is_err());

    // 2. BodylessPreflightRequest rejects worktree isolation with shared_workspace writeScope.
    let mismatched_worktree = json!({
        "mode": "preflight",
        "target": {
            "providerInstanceId": "ohmypi",
            "model": "openai-codex/gpt-6.3-astra"
        },
        "isolation": "worktree",
        "writeScope": { "isolation": "shared_workspace", "paths": [] }
    });
    assert!(serde_json::from_value::<BodylessPreflightRequest>(mismatched_worktree).is_err());

    // 3. ExecutionRun rejects duplicate node keys in raw JSON.
    let dup_run_nodes_json = r#"{
        "id": "run-1",
        "environmentId": "env-1",
        "projectId": "proj-1",
        "preparedPlanId": "plan-1",
        "baseBranchRef": "main",
        "maxConcurrency": 2,
        "status": "running",
        "revision": 1,
        "createdAt": "2026-12-26T10:00:00Z",
        "updatedAt": "2026-12-26T10:00:00Z",
        "completedAt": null,
        "nodes": {
            "T1": {
                "planThreadId": "T1",
                "status": "pending",
                "attempt": 0,
                "fixCyclesUsed": 0,
                "runtimeThreadId": null,
                "reviewerThreadId": null,
                "worktreePath": null,
                "baseRefSha": null,
                "headCommitSha": null,
                "peakTokensObserved": 0,
                "handoffs": [],
                "diffViolations": [],
                "blockingReason": null,
                "startedAt": null,
                "completedAt": null
            },
            "T1": {
                "planThreadId": "T1",
                "status": "running",
                "attempt": 1,
                "fixCyclesUsed": 0,
                "runtimeThreadId": null,
                "reviewerThreadId": null,
                "worktreePath": null,
                "baseRefSha": null,
                "headCommitSha": null,
                "peakTokensObserved": 0,
                "handoffs": [],
                "diffViolations": [],
                "blockingReason": null,
                "startedAt": null,
                "completedAt": null
            }
        }
    }"#;
    assert!(serde_json::from_str::<ExecutionRun>(dup_run_nodes_json).is_err());

    // 4. ExecutionRunEventsValidator.push is transactional on failure.
    let mk_node = |id: &str, status: &str, attempt: u64| {
        json!({
            "planThreadId": id,
            "status": status,
            "attempt": attempt,
            "fixCyclesUsed": 0,
            "runtimeThreadId": null,
            "reviewerThreadId": null,
            "worktreePath": null,
            "baseRefSha": null,
            "headCommitSha": null,
            "peakTokensObserved": 0,
            "handoffs": [],
            "diffViolations": [],
            "blockingReason": null,
            "startedAt": null,
            "completedAt": null
        })
    };
    let mk_event = |rev: u64, nodes: Value| -> ExecutionRunsEventsResult {
        serde_json::from_value(json!({
            "run": {
                "id": "run-1",
                "environmentId": "env-1",
                "projectId": "proj-1",
                "preparedPlanId": "plan-1",
                "baseBranchRef": "main",
                "maxConcurrency": 2,
                "status": "running",
                "revision": rev,
                "createdAt": "2026-12-26T10:00:00Z",
                "updatedAt": "2026-12-26T10:00:00Z",
                "completedAt": null,
                "nodeCount": 2
            },
            "changedNodes": nodes
        }))
        .unwrap()
    };
    let mut validator = ExecutionRunEventsValidator::new(None);
    let init = mk_event(1, json!([mk_node("T1", "pending", 0), mk_node("T2", "pending", 0)]));
    validator.push(&init).unwrap();
    // T1 changed, but T2 is unchanged -> fails AND must not record T1's mutated state.
    let bad_delta = mk_event(2, json!([mk_node("T1", "running", 1), mk_node("T2", "pending", 0)]));
    assert!(validator.push(&bad_delta).is_err());
    // Subsequent valid delta carrying T1's change must still succeed.
    let good_delta = mk_event(2, json!([mk_node("T1", "running", 1)]));
    validator.push(&good_delta).unwrap();

    // 5. Evidence target codecs reject conflicting effort and untrimmed provider/driver slugs.
    assert!(
        serde_json::from_value::<RequestedTargetV1>(json!({
            "version": 1,
            "effort": "low",
            "options": { "effort": "high" }
        }))
        .is_err()
    );
    assert!(
        serde_json::from_value::<BoundTargetV1>(json!({
            "version": 1,
            "providerInstanceId": " ohmypi ",
            "model": "openai-codex/gpt-6.3-astra"
        }))
        .is_err()
    );
    assert!(
        serde_json::from_value::<ObservedTargetV1>(json!({
            "version": 1,
            "driverKind": " codex "
        }))
        .is_err()
    );

    // 6. HandoffManifest wordCount matches JS /\S+/g on U+0085 (NEL is not JS whitespace).
    let handoff = json!({
        "threadId": "T1",
        "continuationIndex": 0,
        "wordCount": 1,
        "summary": "foo\u{0085}bar",
        "changedFiles": [],
        "verificationResults": "",
        "remainingWork": "",
        "createdAt": "2026-12-26T10:00:00Z"
    });
    assert!(serde_json::from_value::<HandoffManifest>(handoff).is_ok());
}
