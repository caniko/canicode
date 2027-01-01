use canicode_protocol::execution_plans::{
    BudgetConfig, CompiledExecutionPlan, CompiledRunPlan, ExternalGateSpec, PhaseBarrierPolicy,
    RepoAccessMode, RepoScopedPath, ReviewPolicy,
};
use canicode_protocol::execution_runs::{
    ApprovalReceipt, ExecutionRunInputRecord, ExecutionRunsEventsResult, ExecutionRunsEvidenceInput,
    ExecutionRunsEvidenceResult, ExecutionRunsGetResult, ExecutionRunsResolveGateInput,
    ExecutionRunsResolveGateResult, ExecutionRunsRetryNodeInput, ExternalGateStatus,
    PhaseRuntimeStatus, ReviewVerdict,
};
use canicode_protocol::p5;
use canicode_protocol::primitives::PlanThreadId;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, from_value, json, to_value};

fn round_trip<T: DeserializeOwned + Serialize>(wire: Value) -> T {
    let decoded: T = serde_json::from_str(&wire.to_string()).unwrap();
    assert_eq!(to_value(&decoded).unwrap(), wire);
    decoded
}

fn repositories() -> Value {
    json!([
        {"repoId":"app", "workspaceRoot":"/app", "baseRevision":"main", "access":"read_write"},
        {"repoId":"docs", "workspaceRoot":"/docs", "baseRevision":null, "access":"read_only"}
    ])
}

fn legacy_plan() -> Value {
    let assignment = json!({
        "role":"worker_standard", "source":"workspace", "effort":"high", "freshContext":true,
        "selection":{"instanceId":"local", "model":"model"}
    });
    json!({
        "version":1, "environmentId":"env", "projectId":"project", "title":"Build",
        "budget":BudgetConfig::DEFAULT, "reviewPolicy":ReviewPolicy::v1(), "handoffMaxWords":250,
        "threads":[{
            "id":"T1", "displayLabel":"T1", "title":"Build", "kind":"micro", "section":"C",
            "dependsOn":[], "ownedFiles":["src/lib.rs"], "readOnlyRefs":[], "estPeakContext":100,
            "runWhy":"compile", "reviewWhy":"check", "prompt":"build", "run":assignment,
            "review":assignment
        }],
        "edges":[], "waves":[["T1"]], "criticalPath":["T1"], "maxParallelism":1,
        "initialFrontier":["T1"], "rolesRevision":2, "policySnapshot":null
    })
}

#[test]
fn thread_ids_keep_their_spelling_in_plans_and_commands() {
    for id in [
        "1", "19", "T0", "T19", "SI1", "FINAL", "0-Delta", "4A", "4B", "S1A", "S1B",
        "S2", "S3", "S4", "S5", "Final-Gate", "pkg_v2.1", "build.", "build.lock", &"a".repeat(64),
    ] {
        let mut plan = legacy_plan();
        plan["threads"][0]["id"] = json!(id);
        plan["waves"] = json!([[id]]);
        plan["criticalPath"] = json!([id]);
        plan["initialFrontier"] = json!([id]);
        round_trip::<CompiledRunPlan>(plan);
        round_trip::<ExecutionRunsRetryNodeInput>(json!({
            "projectId":"project", "runId":"run", "planThreadId":id, "expectedRevision":1
        }));
    }
}

#[test]
fn invalid_thread_ids_and_case_collisions_are_not_bindings() {
    for id in [
        "", " ", " x", "x ", "a b", "a/b", "a\\b", ".", "..", "a..b", ".a", "-a", "_a",
        "a\0b", "a\tb", "a\nb", "a\rb", "a\x7f", "Δ", "a:b", "a@{b", &"1".repeat(65),
    ] {
        assert!(PlanThreadId::new(id).is_err(), "{id:?}");
        assert!(from_value::<ExecutionRunsEvidenceInput>(json!({
            "projectId":"project", "runId":"run", "planThreadId":id
        })).is_err(), "{id:?}");
        let mut approval = receipt();
        approval["threadId"] = json!(id);
        assert!(from_value::<ApprovalReceipt>(approval).is_err(), "{id:?}");
    }
    let mut plan = legacy_plan();
    let mut other = plan["threads"][0].clone();
    other["id"] = json!("t1");
    plan["threads"].as_array_mut().unwrap().push(other);
    assert!(from_value::<CompiledRunPlan>(plan).is_err());

    let mut other = node();
    other["planThreadId"] = json!("t1");
    let mut run = run_header();
    run["nodes"] = json!({"T1":node(), "t1":other});
    let snapshot = json!({"run":run});
    assert!(from_value::<ExecutionRunsGetResult>(snapshot.clone()).is_err());
    assert!(from_value::<p5::ExecutionRunsGetResult>(snapshot).is_err());
    let mut summary = run_header();
    summary["nodeCount"] = json!(2);
    let event = json!({"run":summary, "changedNodes":[node(),other]});
    assert!(from_value::<ExecutionRunsEventsResult>(event.clone()).is_err());
    assert!(from_value::<p5::ExecutionRunsEventsResult>(event).is_err());

    let mut validator = p5::ExecutionRunEventsValidator::new(Some(6));
    let first = from_value(json!({"run":summary, "changedNodes":[node()]})).unwrap();
    validator.push(&first).unwrap();
    summary["revision"] = json!(8);
    let delta = from_value(json!({"run":summary, "changedNodes":[other]})).unwrap();
    assert!(validator.push(&delta).is_err());
    other["planThreadId"] = json!("T2");
    let corrected = from_value(json!({"run":summary, "changedNodes":[other]})).unwrap();
    validator.push(&corrected).unwrap();
}

#[test]
fn declared_phases_and_read_only_bindings_do_not_reinterpret_legacy_waves() {
    let mut wire = legacy_plan();
    let original = round_trip::<CompiledExecutionPlan>(wire.clone());
    let legacy = round_trip::<CompiledRunPlan>(wire.clone());
    assert_eq!(legacy.plan, original);
    assert!(legacy.repositories.is_empty());
    assert!(legacy.declared_phases.is_empty());
    assert!(legacy.external_gates.is_empty());
    assert_eq!(
        legacy.phase_barrier_policy,
        PhaseBarrierPolicy::StrictPhaseBarrier
    );

    wire["repositories"] = repositories();
    wire["declaredPhases"] = json!([{
        "phaseId":"build", "ordinal":3, "label":"Build", "threadIds":["T1"]
    }]);
    wire["phaseBarrierPolicy"] = json!("strict_phase_barrier");
    wire["externalGates"] = json!([{
        "gateId":"law", "label":"Legal", "kind":"human_legal", "humanOnly":true,
        "requiredByThreads":["T1"]
    }]);
    assert!(from_value::<CompiledExecutionPlan>(wire.clone()).is_err());
    let plan = round_trip::<CompiledRunPlan>(wire.clone());
    assert_eq!(plan.repositories[1].access, RepoAccessMode::ReadOnly);
    assert_eq!(plan.declared_phases[0].ordinal, 3);
    assert_eq!(plan.plan.dag_layers(), original.dag_layers());
    let inputs = round_trip::<ExecutionRunInputRecord>(json!({
        "runId":"run", "compiled":wire, "rootSha":"a".repeat(40), "workspaceRoot":"/app"
    }));
    assert_eq!(inputs.compiled, plan);
    round_trip::<RepoScopedPath>(json!({"repoId":"docs", "path":"guide.md"}));

    for (field, invalid) in [
        ("/repositories/1/repoId", json!("app")),
        ("/repositories/1/access", json!("write")),
        ("/declaredPhases/0/threadIds", json!(["T1", "T1"])),
        ("/externalGates/0/requiredByThreads", json!(["T2"])),
        ("/phaseBarrierPolicy", json!("waves")),
    ] {
        let mut bad = wire.clone();
        *bad.pointer_mut(field).unwrap() = invalid;
        assert!(from_value::<CompiledRunPlan>(bad).is_err(), "{field}");
    }
}

#[test]
fn strict_barriers_reject_later_prerequisites_in_threads_and_graph_edges() {
    let mut wire = legacy_plan();
    let mut second = wire["threads"][0].clone();
    second["id"] = json!("T2");
    wire["threads"].as_array_mut().unwrap().push(second);
    wire["declaredPhases"] = json!([
        {"phaseId":"last", "ordinal":2, "label":"Last", "threadIds":["T2"]},
        {"phaseId":"first", "ordinal":1, "label":"First", "threadIds":["T1"]}
    ]);
    wire["threads"][0]["dependsOn"] = json!(["T2"]);
    assert!(from_value::<CompiledRunPlan>(wire.clone()).is_err());
    wire["threads"][0]["dependsOn"] = json!([]);
    wire["edges"] = json!([{"from":"T2", "to":"T1"}]);
    assert!(from_value::<CompiledRunPlan>(wire.clone()).is_err());
    wire["edges"] = json!([{"from":"T1", "to":"T2"}]);
    wire["threads"][1]["dependsOn"] = json!(["T1"]);
    let plan: CompiledRunPlan = from_value(wire).unwrap();
    assert_eq!(
        plan.phase_barrier_policy,
        PhaseBarrierPolicy::StrictPhaseBarrier
    );
}

fn gate() -> Value {
    json!({
        "gateId":"law", "status":"revoked", "resolvedBy":"counsel", "actorKind":"human",
        "evidenceRef":"ticket/4", "note":"withdrawn", "resolvedAt":"2026-01-02T00:00:00Z"
    })
}

#[test]
fn human_gate_defaults_closed_and_resolution_identity_is_not_request_data() {
    let mut spec = json!({
        "gateId":"law", "label":"Legal", "kind":"human_legal", "requiredByThreads":["T1"]
    });
    assert!(from_value::<ExternalGateSpec>(spec.clone()).unwrap().human_only);
    spec["humanOnly"] = json!(false);
    assert!(!round_trip::<ExternalGateSpec>(spec).human_only);
    let mut input = json!({
        "runId":"run", "projectId":"project", "expectedRevision":6, "gateId":"law",
        "status":"revoked", "evidenceRef":"ticket/4", "note":"withdrawn"
    });
    round_trip::<ExecutionRunsResolveGateInput>(input.clone());
    input["actorKind"] = json!("human");
    assert!(from_value::<ExecutionRunsResolveGateInput>(input).is_err());
    let result = round_trip::<ExecutionRunsResolveGateResult>(json!({
        "runId":"run", "revision":7, "resolution":gate()
    }));
    assert_eq!(result.resolution.status, ExternalGateStatus::Revoked);
}

fn receipt() -> Value {
    json!({
        "receiptId":"r1", "planRevision":"plan-hash", "threadId":"T1", "workerAttempt":2,
        "reviewCycle":1, "repoCandidateShas":{"app":"aaa", "docs":"bbb"}, "diffDigest":"diff",
        "verificationRecords":[{
            "command":"cargo check", "exitCode":0, "outputDigest":"out", "stdoutTail":"ok",
            "stderrTail":"", "durationMs":4294967296_u64
        }],
        "reviewerIdentity":"reviewer", "reviewerModel":"astra", "reasoningEffort":"xhigh",
        "verdict":"APPROVED", "issuedAt":"2026-01-01T00:00:00Z", "valid":false,
        "invalidatedReason":"candidate changed"
    })
}

#[test]
fn receipts_bind_every_verification_and_require_an_explicit_verdict() {
    for (token, verdict) in [
        ("APPROVED", ReviewVerdict::Approved),
        ("CHANGES_REQUESTED", ReviewVerdict::ChangesRequested),
        ("REJECTED", ReviewVerdict::Rejected),
        ("BLOCKED", ReviewVerdict::Blocked),
        ("INCOMPLETE", ReviewVerdict::Incomplete),
    ] {
        let mut wire = receipt();
        wire["verdict"] = json!(token);
        assert_eq!(round_trip::<ApprovalReceipt>(wire).verdict, verdict);
    }
    for invalid in [
        json!("approved"),
        json!("PASS"),
        json!(true),
        json!({"APPROVED": null}),
        json!({"complete": true}),
        Value::Null,
    ] {
        assert!(from_value::<ReviewVerdict>(invalid.clone()).is_err());
        let mut wire = receipt();
        wire["verdict"] = invalid;
        assert!(from_value::<ApprovalReceipt>(wire).is_err());
    }
    for key in receipt().as_object().unwrap().keys() {
        if key != "invalidatedReason" {
            let mut wire = receipt();
            wire.as_object_mut().unwrap().remove(key);
            assert!(from_value::<ApprovalReceipt>(wire).is_err(), "{key}");
        }
    }
    let mut legacy = receipt();
    legacy.as_object_mut().unwrap().remove("verdict");
    legacy["complete"] = json!(true);
    assert!(from_value::<ApprovalReceipt>(legacy).is_err());
    let duplicate = receipt().to_string().replace("\"app\":", "\"app\":\"other\",\"app\":");
    assert!(serde_json::from_str::<ApprovalReceipt>(&duplicate).is_err());
}

fn run_header() -> Value {
    json!({
        "id":"run", "projectId":"project", "environmentId":"env", "preparedPlanId":"plan",
        "baseBranchRef":"main", "maxConcurrency":2, "status":"paused", "revision":7,
        "createdAt":"2026-01-01T00:00:00Z", "updatedAt":"2026-01-02T00:00:00Z", "completedAt":null
    })
}

fn node() -> Value {
    json!({
        "planThreadId":"T1", "status":"blocked", "attempt":2, "fixCyclesUsed":1,
        "runtimeThreadId":null, "reviewerThreadId":null, "worktreePath":null, "baseRefSha":null,
        "headCommitSha":null, "peakTokensObserved":99, "handoffs":[], "diffViolations":[],
        "blockingReason":"halted", "startedAt":null, "completedAt":null
    })
}

#[test]
fn snapshots_and_deltas_preserve_legacy_nodes_and_report_replay_gaps() {
    let mut run = run_header();
    run["nodes"] = json!({"T1":node()});
    round_trip::<ExecutionRunsGetResult>(json!({"run":run}));
    let mut summary = run_header();
    summary["nodeCount"] = json!(1);
    let legacy = round_trip::<ExecutionRunsEventsResult>(json!({
        "run":summary, "changedNodes":[node()]
    }));
    assert!(!legacy.resync_required);
    assert_eq!(legacy.earliest_available_revision, None);

    let evidence = receipt();
    run["nodes"]["T1"]["repoWorktrees"] = json!({"app":"/work/app", "docs":"/work/docs"});
    run["nodes"]["T1"]["repoCandidateShas"] = evidence["repoCandidateShas"].clone();
    run["nodes"]["T1"]["verificationRecords"] = evidence["verificationRecords"].clone();
    run["repositories"] = repositories();
    run["phaseStates"] = json!([{
        "phaseId":"build", "ordinal":3, "status":"halted_unconfirmed_stop", "approvedThreads":0,
        "totalThreads":1, "haltedByThread":"T1", "haltReason":"timeout", "unconfirmedStopThreads":["T1"]
    }]);
    run["approvalReceipts"] = json!([evidence]);
    run["externalGates"] = json!([gate()]);
    let snapshot = round_trip::<ExecutionRunsGetResult>(json!({"run":run}))
        .run
        .unwrap();
    assert_eq!(
        snapshot.phase_states[0].status,
        PhaseRuntimeStatus::HaltedUnconfirmedStop
    );
    let event = round_trip::<ExecutionRunsEventsResult>(json!({
        "run":summary, "changedNodes":[run["nodes"]["T1"]], "phaseStates":run["phaseStates"],
        "approvalReceipts":run["approvalReceipts"], "externalGates":run["externalGates"],
        "earliestAvailableRevision":5, "resyncRequired":true
    }));
    assert!(event.resync_required);
    assert_eq!(event.earliest_available_revision, Some(5));
    assert_eq!(
        &event.changed_nodes[0],
        snapshot.nodes.values().next().unwrap()
    );
    run["nodes"]["T1"]["unknown"] = json!(true);
    assert!(from_value::<ExecutionRunsGetResult>(json!({"run":run})).is_err());
    run["nodes"]["T1"].as_object_mut().unwrap().remove("unknown");
    run["nodes"]["T1"]["planThreadId"] = json!("T2");
    assert!(from_value::<ExecutionRunsGetResult>(json!({"run":run})).is_err());
    for count in [1, 2] {
        summary["nodeCount"] = json!(count);
        assert!(from_value::<ExecutionRunsEventsResult>(json!({
            "run":summary, "changedNodes":[node(), node()]
        })).is_err());
    }
}

#[test]
fn evidence_returns_candidate_and_verification_data_for_the_requested_thread() {
    round_trip::<ExecutionRunsEvidenceInput>(json!({
        "projectId":"project", "runId":"run", "planThreadId":"T1"
    }));
    let evidence = receipt();
    let mut result = json!({
        "runId":"run", "revision":7, "planThreadId":"T1", "repoWorktrees":{"app":"/work/app"},
        "repoCandidateShas":evidence["repoCandidateShas"], "verificationRecords":evidence["verificationRecords"],
        "approvalReceipts":[evidence]
    });
    round_trip::<ExecutionRunsEvidenceResult>(result.clone());
    result["approvalReceipts"][0]["threadId"] = json!("T2");
    assert!(from_value::<ExecutionRunsEvidenceResult>(result).is_err());
}
