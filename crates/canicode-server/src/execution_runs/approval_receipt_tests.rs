use std::collections::BTreeMap;

use canicode_protocol::execution_runs::VerificationCommandRecord;
use canicode_protocol::primitives::PlanThreadId;

use super::approval_receipt::{
    ApprovalError, InvalidationReason, ReceiptIssueInput, issue_approval_receipt,
    validate_receipt_current,
};
use super::*;
use crate::execution_runs::pending_node_state;

const APPROVED: &str = r#"{"verdict":"APPROVED","findings":[]}"#;

fn evidence() -> ReceiptIssueInput {
    ReceiptIssueInput {
        plan_revision: "plan-3".into(),
        thread_id: "T1".into(),
        worker_attempt: 4,
        review_cycle: 1,
        repo_candidate_shas: BTreeMap::from([
            ("app".into(), "a".repeat(40)),
            ("lib".into(), "b".repeat(40)),
        ]),
        diff_digest: "diff-1".into(),
        verification_records: vec![VerificationCommandRecord {
            command: "cargo test".into(),
            exit_code: 0,
            output_digest: "output-1".into(),
            stdout_tail: "passed".into(),
            stderr_tail: String::new(),
            duration_ms: 42,
        }],
        reviewer_identity: "reviewer-1".into(),
        reviewer_model: "review-model".into(),
        reasoning_effort: "high".into(),
        verdict: ReviewVerdict::Approved,
    }
}

fn bind(outcome: &mut ReviewOutcome, input: ReceiptIssueInput) -> Result<(), ApprovalError> {
    let mut node = pending_node_state(PlanThreadId::new("T1").unwrap());
    node.attempt = 4;
    node.head_commit_sha = Some("a".repeat(40));
    node.fix_cycles_used = canicode_protocol::p5::FixCyclesUsed::new(1).unwrap();
    outcome.bind_candidate(
        ReviewCandidate {
            plan_revision: input.plan_revision,
            reviewed_repo_id: "app".into(),
            repo_candidate_shas: input.repo_candidate_shas,
            verification_records: input.verification_records,
        },
        &node,
        "reviewed diff\n",
        BoundReviewWorker {
            reviewer_thread_id: ThreadId::new("reviewer-1").unwrap(),
            project_id: ProtocolProjectId::new("project").unwrap(),
            instance_id: "instance".into(),
            driver: "ohmypi".into(),
            model: "review-model".into(),
            effort: "high".into(),
            cwd: "/worktree".into(),
            worktree_project_root: Some("/worktree".into()),
            read_only_enforced: true,
            supports_supplied_only_v1: true,
            writable_mounts: vec![],
        },
    )
}

#[test]
fn approval_requires_a_receipt_bound_to_the_actual_review() {
    let mut outcome = ReviewOutcome::parse(ReviewRunStatus::Completed, Some(APPROVED));
    assert_eq!(outcome.verdict(), Some(ReviewVerdict::Approved));
    assert_eq!(
        evaluate_verdict_action(&outcome, 1, MAX_FIX_CYCLES),
        VerdictAction::HaltPhaseImmediate
    );
    bind(&mut outcome, evidence()).unwrap();
    let settled = evaluate_fix_cycle_decision(outcome, 1);
    assert_eq!(settled.action, VerdictAction::ApproveNode);
    assert_eq!(settled.decision, FixCycleDecisionKind::Pass);
    let receipt = settled.approval_receipt.unwrap();
    let expected = evidence();
    assert_eq!(receipt.verdict, ReviewVerdict::Approved);
    assert_eq!(receipt.plan_revision, expected.plan_revision);
    assert_eq!(receipt.thread_id, expected.thread_id);
    assert_eq!(receipt.worker_attempt, expected.worker_attempt);
    assert_eq!(receipt.review_cycle, expected.review_cycle);
    assert_eq!(receipt.repo_candidate_shas, expected.repo_candidate_shas);
    assert_eq!(
        receipt.diff_digest,
        hex::encode(Sha256::digest(b"reviewed diff\n"))
    );
    assert_eq!(receipt.verification_records, expected.verification_records);
    assert_eq!(receipt.reviewer_identity, expected.reviewer_identity);
    assert_eq!(receipt.reviewer_model, expected.reviewer_model);
    assert_eq!(receipt.reasoning_effort, expected.reasoning_effort);
}

#[test]
fn invalid_or_unavailable_reviews_never_authorize_even_with_passing_evidence() {
    let invalid = |status, output| {
        let mut outcome = ReviewOutcome::parse(status, output);
        assert_eq!(outcome, ReviewOutcome::InvalidOrUnavailable, "{output:?}");
        bind(&mut outcome, evidence()).unwrap();
        let settled = evaluate_fix_cycle_decision(outcome, 0);
        assert_eq!(settled.action, VerdictAction::HaltPhaseImmediate);
        assert_eq!(settled.decision, FixCycleDecisionKind::BlockedHandoff);
        assert!(settled.approval_receipt.is_none());
    };
    invalid(ReviewRunStatus::Completed, None);
    for raw in [
        "",
        " ",
        "{",
        r#"{"complete":true,"findings":[]}"#,
        r#"{"verdict":"APPROVED"}"#,
        r#"{"verdict":"APPROVED","findings":null}"#,
        r#"{"verdict":"approved","findings":[]}"#,
        r#"{"verdict":{"APPROVED":null},"findings":[]}"#,
        r#"["APPROVED",[]]"#,
        r#"{"verdict":"REJECTED","verdict":"APPROVED","findings":[]}"#,
        r#"{"verdict":"APPROVED","findings":[{}]}"#,
        r#"{"verdict":"APPROVED","findings":[["file:1","test","fails","advisory","exit 1"]]}"#,
        r#"{"verdict":"APPROVED","findings":[{"location":"file:1","requirement":"test",
            "consequence":"fails","proof":{"advisory":null},"evidence":"exit 1"}]}"#,
        r#"{"verdict":"APPROVED","findings":[],"approvalReceipt":{}}"#,
        r#"{"verdict":"APPROVED","findings":[{"location":"file:1","requirement":"test",
            "consequence":"fails","proof":"executed","evidence":"exit 1"}]}"#,
    ] {
        invalid(ReviewRunStatus::Completed, Some(raw));
    }
    for status in [
        ReviewRunStatus::Interrupted,
        ReviewRunStatus::Cancelled,
        ReviewRunStatus::Failed,
    ] {
        invalid(status, Some(APPROVED));
    }
}

#[test]
fn only_changes_requested_spends_fix_cycles_even_with_empty_findings() {
    for verdict in [
        ReviewVerdict::ChangesRequested,
        ReviewVerdict::Rejected,
        ReviewVerdict::Blocked,
        ReviewVerdict::Incomplete,
    ] {
        let raw = serde_json::json!({"verdict": verdict, "findings": []}).to_string();
        for used in 0..=2 {
            let mut outcome = ReviewOutcome::parse(ReviewRunStatus::Completed, Some(&raw));
            assert_eq!(outcome.verdict(), Some(verdict));
            bind(&mut outcome, evidence()).unwrap();
            let settled = evaluate_fix_cycle_decision(outcome, used);
            let expected = match verdict {
                ReviewVerdict::ChangesRequested if used < 2 => VerdictAction::RequestFixCycle,
                ReviewVerdict::ChangesRequested => VerdictAction::HaltPhaseTerminal,
                _ => VerdictAction::HaltPhaseImmediate,
            };
            assert_eq!(settled.action, expected, "{verdict:?}, cycle {used}");
            assert!(settled.approval_receipt.is_none());
        }
        let input = ReceiptIssueInput {
            verdict,
            ..evidence()
        };
        assert_eq!(issue_approval_receipt(input), Err(ApprovalError::NotApproved));
    }
}

#[test]
fn changes_requested_preserves_verified_findings_and_obeys_custom_limits() {
    let raw = r#"{"verdict":"CHANGES_REQUESTED","findings":[
        {"location":"file:1","requirement":"test","consequence":"fails",
         "proof":"executed","evidence":"exit 1"}
    ]}"#;
    let outcome = ReviewOutcome::parse(ReviewRunStatus::Completed, Some(raw));
    assert_eq!(
        evaluate_verdict_action(&outcome, 0, 0),
        VerdictAction::HaltPhaseTerminal
    );
    let settled = evaluate_fix_cycle_decision(outcome, 0);
    assert_eq!(settled.decision, FixCycleDecisionKind::Fix);
    assert_eq!(settled.findings[0].evidence.as_str(), "exit 1");
}

#[test]
fn failed_or_absent_commands_and_wrong_head_cannot_pass() {
    let mut missing = evidence();
    missing.verification_records.clear();
    let mut failed = evidence();
    failed.verification_records.push(VerificationCommandRecord {
        exit_code: 1,
        ..failed.verification_records[0].clone()
    });
    let mut wrong_head = evidence();
    wrong_head
        .repo_candidate_shas
        .insert("app".into(), "b".repeat(40));
    for (input, reason) in [
        (missing, ApprovalError::MissingVerification),
        (failed, ApprovalError::FailedVerification),
        (wrong_head, ApprovalError::CandidateMismatch),
    ] {
        let mut outcome = ReviewOutcome::parse(ReviewRunStatus::Completed, Some(APPROVED));
        assert_eq!(bind(&mut outcome, input), Err(reason));
        let settled = evaluate_fix_cycle_decision(outcome, 1);
        assert_eq!(settled.action, VerdictAction::HaltPhaseImmediate);
        assert!(settled.approval_receipt.is_none());
    }
}

#[test]
fn candidate_and_diff_must_be_present() {
    let mut missing = evidence();
    missing.repo_candidate_shas.clear();
    assert_eq!(
        issue_approval_receipt(missing),
        Err(ApprovalError::MissingCandidate)
    );
    let mut empty = evidence();
    empty.repo_candidate_shas.insert("lib".into(), String::new());
    assert_eq!(
        issue_approval_receipt(empty),
        Err(ApprovalError::MissingCandidate)
    );
    let mut no_diff = evidence();
    no_diff.diff_digest.clear();
    assert_eq!(
        issue_approval_receipt(no_diff),
        Err(ApprovalError::MissingDiffDigest)
    );
}

#[test]
fn receipt_requires_exact_plan_all_candidate_shas_and_diff() {
    let mut receipt = issue_approval_receipt(evidence()).unwrap();
    let mut shas = evidence().repo_candidate_shas;
    assert_eq!(
        validate_receipt_current(&receipt, "plan-3", &shas, "diff-1"),
        Ok(())
    );
    assert_eq!(
        validate_receipt_current(&receipt, "plan-4", &shas, "diff-1"),
        Err(InvalidationReason::PlanRevisionChanged)
    );
    assert_eq!(
        validate_receipt_current(&receipt, "plan-3", &shas, "diff-2"),
        Err(InvalidationReason::DiffDigestChanged)
    );
    shas.insert("lib".into(), "c".repeat(40));
    assert_eq!(
        validate_receipt_current(&receipt, "plan-3", &shas, "diff-1"),
        Err(InvalidationReason::CandidateShasChanged)
    );
    shas.remove("lib");
    assert_eq!(
        validate_receipt_current(&receipt, "plan-3", &shas, "diff-1"),
        Err(InvalidationReason::CandidateShasChanged)
    );
    receipt.valid = false;
    assert_eq!(
        validate_receipt_current(&receipt, "plan-3", &receipt.repo_candidate_shas, "diff-1"),
        Err(InvalidationReason::InvalidReceipt)
    );
}
