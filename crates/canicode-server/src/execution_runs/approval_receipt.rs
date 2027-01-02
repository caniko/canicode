use std::collections::BTreeMap;

use canicode_protocol::execution_runs::{ApprovalReceipt, ReviewVerdict, VerificationCommandRecord};
use canicode_protocol::p5::ExecutionRunNodeState;
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

use super::{BoundReviewWorker, ReviewOutcome, now_iso_str};

#[derive(Debug)]
pub struct ReviewCandidate {
    pub plan_revision: String,
    pub reviewed_repo_id: String,
    pub repo_candidate_shas: BTreeMap<String, String>,
    pub verification_records: Vec<VerificationCommandRecord>,
}

impl ReviewOutcome {
    pub(super) fn bind_candidate(
        &mut self,
        candidate: ReviewCandidate,
        node: &ExecutionRunNodeState,
        owned_diff: &str,
        worker: BoundReviewWorker,
    ) -> Result<(), ApprovalError> {
        let Self::Reviewed(report) = self else {
            return Ok(());
        };
        if report.verdict != ReviewVerdict::Approved {
            return Ok(());
        }
        let head = node.head_commit_sha.as_ref();
        if head.is_none() || candidate.repo_candidate_shas.get(&candidate.reviewed_repo_id) != head
        {
            return Err(ApprovalError::CandidateMismatch);
        }
        let receipt = issue_approval_receipt(ReceiptIssueInput {
            plan_revision: candidate.plan_revision,
            thread_id: node.plan_thread_id.as_str().to_owned(),
            worker_attempt: u32::try_from(node.attempt)
                .map_err(|_| ApprovalError::AttemptOutOfRange)?,
            review_cycle: node.fix_cycles_used.get().into(),
            repo_candidate_shas: candidate.repo_candidate_shas,
            diff_digest: hex::encode(Sha256::digest(owned_diff.as_bytes())),
            verification_records: candidate.verification_records,
            reviewer_identity: worker.reviewer_thread_id.as_str().to_owned(),
            reviewer_model: worker.model,
            reasoning_effort: worker.effort,
            verdict: report.verdict,
        })?;
        report.approval_receipt = Some(Box::new(receipt));
        Ok(())
    }
}

#[derive(Debug)]
pub struct ReceiptIssueInput {
    pub plan_revision: String,
    pub thread_id: String,
    pub worker_attempt: u32,
    pub review_cycle: u32,
    pub repo_candidate_shas: BTreeMap<String, String>,
    pub diff_digest: String,
    pub verification_records: Vec<VerificationCommandRecord>,
    pub reviewer_identity: String,
    pub reviewer_model: String,
    pub reasoning_effort: String,
    pub verdict: ReviewVerdict,
}

#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
pub enum ApprovalError {
    #[error("review did not approve the candidate")]
    NotApproved,
    #[error("missing verification evidence")]
    MissingVerification,
    #[error("verification command failed")]
    FailedVerification,
    #[error("missing repository candidate SHA")]
    MissingCandidate,
    #[error("reviewed head does not match the repository candidate")]
    CandidateMismatch,
    #[error("missing diff digest")]
    MissingDiffDigest,
    #[error("missing plan, thread or reviewer identity")]
    MissingIdentity,
    #[error("worker attempt exceeds receipt range")]
    AttemptOutOfRange,
}

fn check_evidence(
    verdict: ReviewVerdict,
    records: &[VerificationCommandRecord],
    shas: &BTreeMap<String, String>,
    diff_digest: &str,
) -> Result<(), ApprovalError> {
    if verdict != ReviewVerdict::Approved {
        return Err(ApprovalError::NotApproved);
    }
    if records.is_empty() {
        return Err(ApprovalError::MissingVerification);
    }
    for record in records {
        if record.exit_code != 0 {
            return Err(ApprovalError::FailedVerification);
        }
        if record.command.trim().is_empty() || record.output_digest.trim().is_empty() {
            return Err(ApprovalError::MissingVerification);
        }
    }
    if shas.is_empty()
        || shas
            .iter()
            .any(|(repo, sha)| repo.trim().is_empty() || sha.trim().is_empty())
    {
        return Err(ApprovalError::MissingCandidate);
    }
    if diff_digest.trim().is_empty() {
        return Err(ApprovalError::MissingDiffDigest);
    }
    Ok(())
}

pub fn issue_approval_receipt(input: ReceiptIssueInput) -> Result<ApprovalReceipt, ApprovalError> {
    check_evidence(
        input.verdict,
        &input.verification_records,
        &input.repo_candidate_shas,
        &input.diff_digest,
    )?;
    if [
        &input.plan_revision,
        &input.thread_id,
        &input.reviewer_identity,
        &input.reviewer_model,
        &input.reasoning_effort,
    ]
    .iter()
    .any(|field| field.trim().is_empty())
    {
        return Err(ApprovalError::MissingIdentity);
    }
    Ok(ApprovalReceipt {
        receipt_id: Uuid::new_v4().to_string(),
        plan_revision: input.plan_revision,
        thread_id: input.thread_id,
        worker_attempt: input.worker_attempt,
        review_cycle: input.review_cycle,
        repo_candidate_shas: input.repo_candidate_shas,
        diff_digest: input.diff_digest,
        verification_records: input.verification_records,
        reviewer_identity: input.reviewer_identity,
        reviewer_model: input.reviewer_model,
        reasoning_effort: input.reasoning_effort,
        verdict: input.verdict,
        issued_at: now_iso_str(),
        valid: true,
        invalidated_reason: None,
    })
}

#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
pub enum InvalidationReason {
    #[error("plan revision changed")]
    PlanRevisionChanged,
    #[error("repository candidates changed")]
    CandidateShasChanged,
    #[error("diff digest changed")]
    DiffDigestChanged,
    #[error("receipt is invalid or lacks passing evidence")]
    InvalidReceipt,
}

pub fn validate_receipt_current(
    receipt: &ApprovalReceipt,
    expected_plan_rev: &str,
    expected_shas: &BTreeMap<String, String>,
    expected_diff_digest: &str,
) -> Result<(), InvalidationReason> {
    if receipt.plan_revision != expected_plan_rev {
        return Err(InvalidationReason::PlanRevisionChanged);
    }
    if &receipt.repo_candidate_shas != expected_shas {
        return Err(InvalidationReason::CandidateShasChanged);
    }
    if receipt.diff_digest != expected_diff_digest {
        return Err(InvalidationReason::DiffDigestChanged);
    }
    if !receipt.valid || receipt.invalidated_reason.is_some() {
        return Err(InvalidationReason::InvalidReceipt);
    }
    check_evidence(
        receipt.verdict,
        &receipt.verification_records,
        &receipt.repo_candidate_shas,
        &receipt.diff_digest,
    )
    .map_err(|_| InvalidationReason::InvalidReceipt)
}
