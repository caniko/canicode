use super::*;
use canicode_protocol::execution_plans::ReviewPolicy;
use canicode_protocol::execution_runs::{ApprovalReceipt, ReviewVerdict};
use canicode_protocol::p5::ExecutionNodeStatus;
use serde_json::json;

const TIME: &str = "2026-02-01T10:00:00.000Z";
const SHA: &str = "0123456789abcdef0123456789abcdef01234567";

fn fixture() -> (CompiledRunPlan, ExecutionRun) {
    let role = |model: &str, effort: &str| {
        json!({
            "role": model, "source": "plan", "selection": {"instanceId": "codex", "model": model},
            "effort": effort, "freshContext": true
        })
    };
    let plan = serde_json::from_value(json!({
        "version": 1, "environmentId": "env", "projectId": "project", "title": "Release",
        "budget": BudgetConfig::DEFAULT, "reviewPolicy": ReviewPolicy::v1(), "handoffMaxWords": 250,
        "threads": [{
            "id": "T1", "displayLabel": "1", "title": "Build", "kind": "micro", "section": "C",
            "dependsOn": [], "ownedFiles": ["src/lib.rs"], "readOnlyRefs": [], "estPeakContext": 1000,
            "runWhy": "Compile", "reviewWhy": "Check", "run": role("worker", "high"),
            "review": role("reviewer", "medium"),
            "prompt": "Build\nAcceptance Criteria:\nPass both tests.\nVerification Commands: cargo test"
        }],
        "edges": [], "waves": [["T1"]], "criticalPath": ["T1"], "maxParallelism": 1,
        "initialFrontier": ["T1"], "rolesRevision": 1, "policySnapshot": null
    })).unwrap();
    let run = serde_json::from_value(json!({
        "id": "run", "environmentId": "env", "projectId": "project", "preparedPlanId": "plan",
        "baseBranchRef": "main", "maxConcurrency": 1, "status": "running", "revision": 9,
        "createdAt": TIME, "updatedAt": TIME, "completedAt": null,
        "nodes": {"T1": {
            "planThreadId": "T1", "status": "passed", "attempt": 2, "fixCyclesUsed": 0,
            "runtimeThreadId": "actual-worker", "reviewerThreadId": "actual-reviewer",
            "worktreePath": "/work/run", "baseRefSha": SHA, "headCommitSha": "a".repeat(40),
            "peakTokensObserved": 1200, "handoffs": [], "diffViolations": [],
            "blockingReason": null, "startedAt": TIME, "completedAt": TIME,
            "verificationRecords": [{"command": "cargo test", "exitCode": 0, "durationMs": 12,
                "stdoutTail": "2 passed", "stderrTail": "", "outputDigest": "b".repeat(64)}]
        }}
    }))
    .unwrap();
    (plan, run)
}

fn receipt(run: &ExecutionRun) -> ApprovalReceipt {
    ApprovalReceipt {
        receipt_id: "audit-1".into(),
        plan_revision: "rev-1".into(),
        thread_id: "T1".into(),
        worker_attempt: 2,
        review_cycle: 1,
        repo_candidate_shas: [("core".into(), SHA.into())].into(),
        diff_digest: "c".repeat(64),
        verification_records: run.nodes[&id()].verification_records.clone(),
        reviewer_identity: "reviewer-42".into(),
        reviewer_model: "reviewer".into(),
        reasoning_effort: "medium".into(),
        verdict: ReviewVerdict::Approved,
        issued_at: TIME.into(),
        valid: true,
        invalidated_reason: None,
    }
}

fn id() -> PlanThreadId {
    PlanThreadId::new("T1").unwrap()
}

fn row<'a>(view: &'a ThreadInspectorView, label: &str) -> &'a InspectorRow {
    view.sections
        .iter()
        .flat_map(|s| &s.rows)
        .find(|r| r.label == label)
        .unwrap_or_else(|| panic!("missing {label}"))
}

fn actions(view: &ThreadInspectorView) -> Vec<&InspectorAction> {
    view.sections
        .iter()
        .flat_map(|s| &s.rows)
        .filter_map(|r| match &r.kind {
            RowKind::Link(action) => Some(action),
            _ => None,
        })
        .collect()
}

#[test]
fn approved_links_real_sessions_and_keeps_issuance_evidence_separate() {
    let (plan, mut run) = fixture();
    let mut other = receipt(&run);
    other.thread_id = "T2".into();
    other.receipt_id = "foreign".into();
    run.approval_receipts = vec![other, receipt(&run)];
    let view = ThreadInspectorView::thread(&run, &plan, &id(), Default::default()).unwrap();
    assert_eq!(view.sections.len(), 7);
    assert_eq!(
        row(&view, "Original prompt").value,
        plan.plan.threads[0].prompt
    );
    assert_eq!(row(&view, "Acceptance criteria").value, "Pass both tests.");
    assert!(row(&view, "Worker").value.contains("worker · high"));
    assert!(row(&view, "Reviewer").value.contains("reviewer · medium"));
    assert_eq!(
        actions(&view),
        [
            &InspectorAction::OpenSession(ThreadId::new("actual-worker").unwrap()),
            &InspectorAction::OpenSession(ThreadId::new("actual-reviewer").unwrap()),
        ]
    );
    assert_eq!(row(&view, "Base SHA").value, SHA);
    assert_eq!(row(&view, "Fix cycles").value, "0 / 2");
    assert_eq!(row(&view, "Exit code").kind, RowKind::Pass);
    assert_eq!(row(&view, "Approval receipt").value, "audit-1");
    assert_eq!(row(&view, "Validity").value, "VALID");
    assert_eq!(
        row(&view, "Receipt candidate SHA").value,
        format!("core: {SHA}")
    );
    assert_eq!(row(&view, "Diff digest").value, "c".repeat(64));
    assert!(view.sections[6].rows.iter().any(|r| r.value == "2 passed"));
}

#[test]
fn failed_verification_preserves_exit_tails_findings_and_handoff() {
    let (plan, mut run) = fixture();
    let state = run.nodes.get_mut(&id()).unwrap();
    state.node.status = ExecutionNodeStatus::Failed;
    state.node.reviewer_thread_id = None;
    state.node.fix_cycles_used = serde_json::from_value(json!(2)).unwrap();
    state.node.handoffs.push(serde_json::from_value(json!({
        "threadId":"T1", "continuationIndex":1, "wordCount":3, "summary":"Built",
        "changedFiles":["src/lib.rs"], "verificationResults":"Failed", "remainingWork":"Retry", "createdAt":TIME
    })).unwrap());
    let check = &mut state.verification_records[0];
    check.exit_code = 101;
    check.stdout_tail = "one failed".into();
    check.stderr_tail = "error\nlast detail".into();
    let findings = ["full finding\n".repeat(1000)];
    let view = ThreadInspectorView::thread(
        &run,
        &plan,
        &id(),
        InspectorEvidence {
            expected_commands: &["cargo test".into(), "cargo check".into()],
            live_tokens: Some(180_001),
            review_findings: Some(&findings),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(actions(&view).len(), 1);
    assert_eq!(row(&view, "Exit code").value, "101 · FAIL");
    assert_eq!(row(&view, "Exit code").kind, RowKind::Fail);
    assert_eq!(row(&view, "Output digest").value, "b".repeat(64));
    assert_eq!(row(&view, "stdout tail").value, "one failed");
    assert_eq!(row(&view, "stderr tail").value, "error\nlast detail");
    assert_eq!(row(&view, "Missing command evidence").value, "cargo check");
    assert_eq!(row(&view, "Live tokens").value, "180001");
    assert_eq!(row(&view, "Compaction risk").kind, RowKind::Warning);
    assert_eq!(row(&view, "Remaining work").value, "Retry");
    assert_eq!(row(&view, "Finding").value, findings[0]);
    assert_eq!(row(&view, "Fix cycles").value, "2 / 2");
}

#[test]
fn invalidated_receipt_cannot_borrow_passing_checks_from_a_retry() {
    let (plan, mut run) = fixture();
    let mut old = receipt(&run);
    old.worker_attempt = 1;
    old.valid = false;
    old.invalidated_reason = Some("candidate moved".into());
    old.verification_records.clear();
    run.approval_receipts.push(old);
    let view = ThreadInspectorView::thread(&run, &plan, &id(), Default::default()).unwrap();
    assert_eq!(row(&view, "Previous attempt receipt").value, "audit-1");
    assert_eq!(row(&view, "Validity").value, "INVALIDATED: candidate moved");
    assert_eq!(row(&view, "Validity").kind, RowKind::Fail);
    assert_eq!(
        row(&view, "Verification").value,
        "Missing verification evidence"
    );
    assert_eq!(row(&view, "Approval receipt").kind, RowKind::Warning);
}

#[test]
fn multi_repo_keeps_sparse_worktrees_and_full_candidates_with_bounded_utf8_diff() {
    let (plan, mut run) = fixture();
    run.repositories = serde_json::from_value(json!([
        {"repoId":"api", "workspaceRoot":"/api", "baseRevision":"main", "access":"read_write"},
        {"repoId":"ui", "workspaceRoot":"/ui", "baseRevision":"d".repeat(40), "access":"read_write"}
    ]))
    .unwrap();
    let state = run.nodes.get_mut(&id()).unwrap();
    state
        .repo_worktrees
        .insert("api".into(), "/work/run".into());
    state
        .repo_worktrees
        .insert("ui".into(), "/tmp/work/ui".into());
    state.repo_candidate_shas.insert("ui".into(), SHA.into());
    state
        .repo_candidate_shas
        .insert("api".into(), "f".repeat(40));
    let bases = BTreeMap::from([("ui".into(), "e".repeat(40))]);
    let diff = format!("{}é", "x".repeat(65535));
    let view = ThreadInspectorView::thread(
        &run,
        &plan,
        &id(),
        InspectorEvidence {
            repo_base_shas: Some(&bases),
            diff: Some(&diff),
            ..Default::default()
        },
    )
    .unwrap();
    let repos = &view.sections[2].rows;
    let assembled: Vec<_> = repos
        .iter()
        .filter(|r| r.label == "Assembled base SHA")
        .map(|r| r.value.as_str())
        .collect();
    assert_eq!(
        assembled,
        [format!("api: {SHA}"), format!("ui: {}", "e".repeat(40))]
    );
    for value in [
        SHA.to_string(),
        "d".repeat(40),
        format!("ui: {SHA}"),
        format!("api: {}", "f".repeat(40)),
        "ui: /tmp/work/ui".into(),
    ] {
        assert!(repos.iter().any(|r| r.value == value), "missing {value}");
    }
    assert_eq!(row(&view, "Owned files").value, "src/lib.rs");
    assert_eq!(row(&view, "Diff").value.len(), 65535);
    assert_eq!(row(&view, "Diff preview").kind, RowKind::Warning);
    let lines = "+line\n".repeat(501);
    let view = ThreadInspectorView::thread(
        &run,
        &plan,
        &id(),
        InspectorEvidence {
            diff: Some(&lines),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(row(&view, "Diff").value.lines().count(), 500);
    assert!(view.sections[2].rows.iter().any(|r| {
        r.label == "Assembled base SHA"
            && r.value == "ui: Not recorded"
            && r.kind == RowKind::Warning
    }));
}

#[test]
fn unresolved_external_gate_blocks_even_with_approval_and_opens_its_own_resolution() {
    let (mut plan, mut run) = fixture();
    run.nodes.get_mut(&id()).unwrap().node.status = ExecutionNodeStatus::Blocked;
    run.approval_receipts.push(receipt(&run));
    plan.external_gates = serde_json::from_value(json!([{
        "gateId":"legal", "label":"Sign off", "kind":"human_legal", "requiredByThreads":["T1"]
    }]))
    .unwrap();
    let view = ThreadInspectorView::thread(&run, &plan, &id(), Default::default()).unwrap();
    assert_eq!(row(&view, "Gate status").value, "Pending · blocked");
    let resolve = InspectorAction::OpenResolveGate("legal".into());
    assert!(actions(&view).contains(&&resolve));
    let gate = &plan.external_gates[0];
    assert_eq!(actions(&ThreadInspectorView::gate(&run, gate)), [&resolve]);
    run.external_gates = serde_json::from_value(json!([{
        "gateId":"legal", "status":"revoked", "resolvedBy":"Ada", "actorKind":"human",
        "evidenceRef":"ticket/9", "note":"Scope changed", "resolvedAt":TIME
    }]))
    .unwrap();
    let view = ThreadInspectorView::gate(&run, gate);
    assert_eq!(row(&view, "Gate status").kind, RowKind::Fail);
    assert_eq!(row(&view, "Evidence").value, "ticket/9");
    assert_eq!(row(&view, "Note").value, "Scope changed");
    assert_eq!(actions(&view), [&resolve]);
}
