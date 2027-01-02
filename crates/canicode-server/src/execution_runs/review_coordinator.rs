#![forbid(unsafe_code)]

//! `ReviewCoordinator` — fresh-context isolated review orchestration wiring the full
//! `CoreSink.reserve` + `PolicySink.record` / `PolicySink.review` / `PolicySink.settleReview`
//! lifecycle, pre-launch linked-worktree `supplied_only.v1` compatibility rejection, and
//! strict 2-fix-cycle ceiling (`REVIEW_MAX_FIX_CYCLES = 2`), over `crate::traits` with zero
//! T3-chat projection imports.

#[path = "approval_receipt.rs"]
pub mod approval_receipt;
#[cfg(test)]
#[path = "approval_receipt_tests.rs"]
mod approval_receipt_tests;

use approval_receipt::ReviewCandidate;
use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use canicode_protocol::execution_plans::{CompiledThread, REVIEW_MAX_FIX_CYCLES};
use canicode_protocol::execution_runs::{ApprovalReceipt, ReviewVerdict};
use canicode_protocol::p5::{
    CapabilityDecisionScope, ExecutionNodeStatus, ExecutionRunNodeState,
    PolicyCapabilityEvaluationRequest, WriteScope,
};
use canicode_protocol::primitives::{
    ExecutionRunId, ModelSelection, ProjectId as ProtocolProjectId,
    ProviderOptionSelectionValue, StrictSingleLineId, ThreadId, TrimmedNonEmptyString,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

use rusqlite::params;

use crate::policy::core_ledger::{CoreLedger, PendingCoreEvent, canonical_digest, canonical_json};
use crate::storage::{Storage, StorageError};
use crate::traits::{
    CoreCheckpointRecord, CoreOutboxEntry, CoreSinkTrait,
    PolicyEscalationRecord, PolicyHookAuditRecord, PolicyOutcomeRecord, PolicySinkTrait,
    TraitError,
};

pub const MAX_FIX_CYCLES: u8 = REVIEW_MAX_FIX_CYCLES;

#[derive(Debug, Error)]
pub enum ReviewCoordinatorError {
    #[error("review denied ({code}): {detail}")]
    Denied { code: &'static str, detail: String },
    #[error("trait error: {0}")]
    Trait(#[from] TraitError),
    #[error("approval denied: {0}")]
    Approval(#[from] approval_receipt::ApprovalError),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewerEvidence {
    pub acceptance: String,
    pub owned_diff: String,
    pub test_output: String,
}

/// Builds the exact structured review evidence JSON payload (`acceptance`, `ownedDiff`, `testOutput`).
pub fn build_reviewer_evidence_prompt(evidence: &ReviewerEvidence) -> String {
    serde_json::to_string(evidence).expect("ReviewerEvidence serializes")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewFindingProof {
    Executed,
    StaticCounterexample,
    Advisory,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewFinding {
    pub location: TrimmedNonEmptyString,
    pub requirement: TrimmedNonEmptyString,
    pub consequence: TrimmedNonEmptyString,
    #[serde(deserialize_with = "string_proof")]
    pub proof: ReviewFindingProof,
    pub evidence: TrimmedNonEmptyString,
}

// Serde's enum and struct defaults also accept {"advisory": null} and positional
// arrays. Neither is a named finding with a string proof.
fn string_proof<'de, D: serde::Deserializer<'de>>(d: D) -> Result<ReviewFindingProof, D::Error> {
    use serde::de::IntoDeserializer;
    ReviewFindingProof::deserialize(String::deserialize(d)?.into_deserializer())
}

fn named_findings<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<ReviewFinding>, D::Error> {
    use serde::de::{MapAccess, Visitor, value::MapAccessDeserializer};

    struct Named(ReviewFinding);
    struct FindingVisitor;

    impl<'de> Visitor<'de> for FindingVisitor {
        type Value = Named;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("a finding object")
        }

        fn visit_map<M: MapAccess<'de>>(self, map: M) -> Result<Named, M::Error> {
            ReviewFinding::deserialize(MapAccessDeserializer::new(map)).map(Named)
        }
    }

    impl<'de> Deserialize<'de> for Named {
        fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
            d.deserialize_map(FindingVisitor)
        }
    }

    Ok(Vec::<Named>::deserialize(d)?.into_iter().map(|f| f.0).collect())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewReport {
    pub verdict: ReviewVerdict,
    #[serde(deserialize_with = "named_findings")]
    pub findings: Vec<ReviewFinding>,
    // Only the coordinator can attach a receipt; it is never reviewer input.
    #[serde(skip)]
    approval_receipt: Option<Box<ApprovalReceipt>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ReviewOutcome {
    Reviewed(ReviewReport),
    InvalidOrUnavailable,
}

impl ReviewOutcome {
    pub fn parse(status: ReviewRunStatus, output: Option<&str>) -> Self {
        let (ReviewRunStatus::Completed, Some(raw)) = (status, output) else {
            return Self::InvalidOrUnavailable;
        };
        // Serde also accepts positional arrays for structs; require named JSON fields.
        if !raw.trim_start().starts_with('{') {
            return Self::InvalidOrUnavailable;
        }
        let Ok(report) = serde_json::from_str::<ReviewReport>(raw) else {
            return Self::InvalidOrUnavailable;
        };
        if report.verdict == ReviewVerdict::Approved
            && report
                .findings
                .iter()
                .any(|f| f.proof != ReviewFindingProof::Advisory)
        {
            return Self::InvalidOrUnavailable;
        }
        Self::Reviewed(report)
    }

    fn verdict(&self) -> Option<ReviewVerdict> {
        match self {
            Self::Reviewed(report) => Some(report.verdict),
            Self::InvalidOrUnavailable => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VerdictAction {
    ApproveNode,
    RequestFixCycle,
    HaltPhaseTerminal,
    HaltPhaseImmediate,
}

pub fn evaluate_verdict_action(
    verdict: &ReviewOutcome,
    fix_cycles_used: u8,
    max_fix_cycles: u8,
) -> VerdictAction {
    let ReviewOutcome::Reviewed(report) = verdict else {
        return VerdictAction::HaltPhaseImmediate;
    };
    match report.verdict {
        ReviewVerdict::Approved
            if report.approval_receipt.is_some() && fix_cycles_used <= max_fix_cycles =>
        {
            VerdictAction::ApproveNode
        }
        ReviewVerdict::ChangesRequested if fix_cycles_used < max_fix_cycles => {
            VerdictAction::RequestFixCycle
        }
        ReviewVerdict::ChangesRequested => VerdictAction::HaltPhaseTerminal,
        ReviewVerdict::Approved
        | ReviewVerdict::Rejected
        | ReviewVerdict::Blocked
        | ReviewVerdict::Incomplete => VerdictAction::HaltPhaseImmediate,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FixCycleDecisionKind {
    Pass,
    Fix,
    BlockedHandoff,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FixCycleDecision {
    pub action: VerdictAction,
    pub decision: FixCycleDecisionKind,
    pub findings: Vec<ReviewFinding>,
    pub approval_receipt: Option<Box<ApprovalReceipt>>,
}

pub fn evaluate_fix_cycle_decision(
    outcome: ReviewOutcome,
    fix_cycles_used: u8,
) -> FixCycleDecision {
    let action = evaluate_verdict_action(&outcome, fix_cycles_used, MAX_FIX_CYCLES);
    let decision = match action {
        VerdictAction::ApproveNode => FixCycleDecisionKind::Pass,
        VerdictAction::RequestFixCycle => FixCycleDecisionKind::Fix,
        VerdictAction::HaltPhaseImmediate | VerdictAction::HaltPhaseTerminal => {
            FixCycleDecisionKind::BlockedHandoff
        }
    };
    let (findings, approval_receipt) = match outcome {
        ReviewOutcome::Reviewed(mut report) => {
            report.findings.retain(|f| f.proof != ReviewFindingProof::Advisory);
            (report.findings, report.approval_receipt)
        }
        ReviewOutcome::InvalidOrUnavailable => (Vec::new(), None),
    };
    FixCycleDecision {
        action,
        decision,
        findings,
        approval_receipt,
    }
}

#[derive(Clone, Debug)]
pub struct ReviewRequest {
    pub run_id: ExecutionRunId,
    pub parent_thread_id: ThreadId,
    pub project_id: ProtocolProjectId,
    pub thread: CompiledThread,
    pub node: ExecutionRunNodeState,
    pub evidence: ReviewerEvidence,
    /// When true, the linked-worktree reviewer assignment MUST hold `supplied_only.v1`.
    pub require_supplied_only_v1: bool,
    pub policy_governed: bool,
}

#[derive(Clone, Debug)]
pub struct ReviewTargetSpec {
    pub reviewer_thread_id: ThreadId,
    pub command_id: String,
    pub project_id: ProtocolProjectId,
    pub model_selection: ModelSelection,
    pub effort: String,
    pub worktree_path: String,
    pub write_scope: WriteScope,
    pub require_supplied_only_v1: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BoundReviewWorker {
    pub reviewer_thread_id: ThreadId,
    pub project_id: ProtocolProjectId,
    pub instance_id: String,
    pub driver: String,
    pub model: String,
    pub effort: String,
    pub cwd: String,
    pub worktree_project_root: Option<String>,
    pub read_only_enforced: bool,
    pub supports_supplied_only_v1: bool,
    pub writable_mounts: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct ReviewSessionLaunch {
    pub target: ReviewTargetSpec,
    pub parent_thread_id: ThreadId,
    pub fresh_context: bool,
    pub task: String,
    pub evidence_json: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReviewRunStatus {
    Completed,
    Failed,
    Cancelled,
    Interrupted,
}

#[derive(Clone, Debug)]
pub struct ReviewCompletion {
    pub status: ReviewRunStatus,
    pub evidence_ref: String,
    pub output: Option<String>,
}

/// Isolated fresh-context reviewer launcher boundary (zero T3-chat projection coupling).
#[async_trait]
pub trait ReviewRuntime: Send + Sync {
    async fn bind(&self, target: &ReviewTargetSpec) -> Result<BoundReviewWorker, TraitError>;

    async fn start_fresh_session(&self, session: ReviewSessionLaunch) -> Result<(), TraitError>;

    async fn await_result(
        &self,
        reviewer_thread_id: &ThreadId,
    ) -> Result<ReviewCompletion, TraitError>;
}

#[derive(Clone, Debug)]
pub struct CoreReserveReviewRequest {
    pub command_id: String,
    pub objective_id: String,
    pub review_cycle_id: String,
    pub parent_thread_id: ThreadId,
    pub reviewer_thread_id: ThreadId,
    pub revision_sha: String,
    pub model_route: String,
    pub effort: String,
}

#[derive(Clone, Debug)]
pub struct PolicyRecordReviewRequest {
    pub objective_id: String,
    pub review_cycle_id: String,
    pub reviewer_thread_id: ThreadId,
    pub revision_sha: String,
    pub model: String,
    pub driver: String,
    pub effort: String,
    pub policy_version: String,
}

#[derive(Clone, Debug)]
pub struct PolicyReviewRequest {
    pub objective_id: String,
    pub review_cycle_id: String,
    pub reviewer_thread_id: ThreadId,
    pub revision_sha: String,
    pub status: ReviewRunStatus,
    pub evidence_ref: String,
    pub verdict: Option<ReviewVerdict>,
    pub blocking_count: usize,
    pub decision: FixCycleDecisionKind,
}

#[derive(Clone, Debug)]
pub struct PolicySettleReviewRequest {
    pub objective_id: String,
    pub review_cycle_id: String,
    pub reviewer_thread_id: ThreadId,
    pub revision_sha: String,
    pub verdict: Option<ReviewVerdict>,
    pub decision: FixCycleDecisionKind,
    pub blocking_count: usize,
    pub fix_cycles_used: u8,
}

/// Full `CoreSink.reserve` + `PolicySink.record` / `review` / `settleReview` lifecycle trait.
#[async_trait]
pub trait ReviewLifecycleSink: Send + Sync {
    async fn core_reserve(&self, req: CoreReserveReviewRequest) -> Result<(), TraitError>;

    async fn policy_record(&self, req: PolicyRecordReviewRequest) -> Result<(), TraitError>;

    async fn policy_review(&self, req: PolicyReviewRequest) -> Result<(), TraitError>;

    async fn policy_settle_review(&self, req: PolicySettleReviewRequest) -> Result<(), TraitError>;
}

/// The injected core sink persists checkpoints and outbox entries. Event allocation
/// belongs to the ledger: a `CoreSinkTrait` can require an already numbered envelope.
pub struct TraitBackedReviewLifecycle {
    core_sink: Arc<dyn CoreSinkTrait>,
    policy_sink: Arc<dyn PolicySinkTrait>,
    ledger: CoreLedger,
}

impl TraitBackedReviewLifecycle {
    pub fn new(
        storage: Storage,
        core_sink: Arc<dyn CoreSinkTrait>,
        policy_sink: Arc<dyn PolicySinkTrait>,
    ) -> Self {
        Self {
            core_sink,
            policy_sink,
            ledger: CoreLedger::new(storage),
        }
    }

    async fn ensure_review_ledger_entities(
        &self,
        req: &CoreReserveReviewRequest,
    ) -> Result<(), TraitError> {
        let objective_id = req.objective_id.clone();
        let work_item_id = req.review_cycle_id.clone();
        let task_id = req.reviewer_thread_id.as_str().to_owned();
        let revision_sha = req.revision_sha.clone();
        let model_route = req.model_route.clone();
        let effort_level = req.effort.clone();
        let profile_ref = req.command_id.clone();
        self.ledger
            .storage()
            .write_tx(move |tx| -> Result<(), StorageError> {
                tx.execute(
                    "INSERT INTO core_objective(objective_id, requirements_version, current_revision_id, status)
                     VALUES(?1, 'v1', ?2, 'open') ON CONFLICT(objective_id) DO NOTHING",
                    params![objective_id, revision_sha],
                )?;
                tx.execute(
                    "INSERT INTO core_work_item(work_item_id, objective_id, child_key, state, active_task_id, write_scope_json)
                     VALUES(?1, ?2, ?1, 'reserved', NULL, '[]') ON CONFLICT(work_item_id) DO NOTHING",
                    params![work_item_id, objective_id],
                )?;
                tx.execute(
                    "INSERT INTO core_task(task_id, work_item_id, role, model_route, effort_level, tier_class,
                         execution_profile_ref, state, lease_epoch, policy_pack_id, policy_version,
                         capability_snapshot_ref, permission_snapshot_ref)
                     VALUES(?1, ?2, 'reviewer', ?3, ?4, 'standard', ?5, 'reserved', 0, 'canicode-review', 'v1', ?3, ?5)
                     ON CONFLICT(task_id) DO NOTHING",
                    params![task_id, work_item_id, model_route, effort_level, profile_ref],
                )?;
                tx.execute(
                    "UPDATE core_work_item SET active_task_id = ?1 WHERE work_item_id = ?2 AND active_task_id IS NULL",
                    params![task_id, work_item_id],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| TraitError::Internal(format!("failed to materialize review ledger rows: {e}")))
    }

    async fn update_review_ledger_state(
        &self,
        work_item_id: &str,
        task_id: &str,
        state: &'static str,
    ) -> Result<(), TraitError> {
        let work_item_id = work_item_id.to_owned();
        let task_id = task_id.to_owned();
        self.ledger
            .storage()
            .write_tx(move |tx| -> Result<(), StorageError> {
                tx.execute(
                    "UPDATE core_task SET state = ?1 WHERE task_id = ?2",
                    params![state, task_id],
                )?;
                tx.execute(
                    "UPDATE core_work_item SET state = ?1 WHERE work_item_id = ?2",
                    params![state, work_item_id],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| TraitError::Internal(format!("failed to update review ledger state: {e}")))
    }
}

fn now_iso_str() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn sha256_hex(parts: &[&str]) -> String {
    let mut h = Sha256::new();
    for p in parts {
        h.update(p.as_bytes());
        h.update(b"\0");
    }
    hex::encode(h.finalize())
}

fn review_hook_digest(
    method: &str,
    thread: &ThreadId,
    owner: &str,
    role: &str,
    state: serde_json::Value,
) -> String {
    // CoreSink.evaluate keys each snapshot by its canonical digest, excluding the call deadline.
    let empty = serde_json::json!({});
    canonical_digest(&serde_json::json!({
        "method": method,
        "thread": thread,
        "owner": owner,
        "role": role,
        "snapshots": {
            (canonical_digest(&empty)): empty,
            (canonical_digest(&state)): state,
        },
    }))
}

#[async_trait]
impl ReviewLifecycleSink for TraitBackedReviewLifecycle {
    async fn core_reserve(&self, req: CoreReserveReviewRequest) -> Result<(), TraitError> {
        let ts = now_iso_str();
        let cap = self
            .policy_sink
            .evaluate_capability(PolicyCapabilityEvaluationRequest {
                operation: StrictSingleLineId::new("delegate_task").expect("valid op"),
                scope: CapabilityDecisionScope::Live,
                environment_id: None,
                project_id: None,
                provider_instance_id: None,
                model: StrictSingleLineId::new(&req.model_route).ok(),
            })
            .await?;
        if !cap.is_ready() {
            return Err(TraitError::Unauthorized(
                cap.reason
                    .map(|r| r.as_str().to_owned())
                    .unwrap_or_else(|| "review reservation denied by policy".to_owned()),
            ));
        }

        self.ensure_review_ledger_entities(&req).await?;

        let event_id = format!("core.reserve:{}", req.command_id);
        let req_sha = review_hook_digest(
            "before_delegate_task",
            &req.parent_thread_id,
            &req.objective_id,
            "main",
            serde_json::json!({"depth": 0, "req": {
                "commandId": req.command_id,
                "reviewCycleId": req.review_cycle_id,
                "reviewerThreadId": req.reviewer_thread_id,
                "revision": req.revision_sha,
                "modelRoute": req.model_route,
                "effort": req.effort,
            }}),
        );
        self.ledger
            .append_chained_event(PendingCoreEvent {
                event_id: event_id.clone(),
                aggregate_id: req.objective_id.clone(),
                event_type: "core.reserve".to_owned(),
                objective_id: req.objective_id.clone(),
                occurred_at: ts.clone(),
                actor_id: req.parent_thread_id.as_str().to_owned(),
                actor_type: "core".to_owned(),
                causation_id: Some(req.command_id.clone()),
                correlation_id: req.command_id.clone(),
                policy_version: "v1".to_owned(),
                payload: serde_json::json!({
                    "reviewCycleId": req.review_cycle_id,
                    "reviewerThreadId": req.reviewer_thread_id.as_str(),
                    "revision": req.revision_sha,
                    "effort": req.effort,
                }),
            })
            .await?;

        self.core_sink
            .record_checkpoint(CoreCheckpointRecord {
                checkpoint_id: format!("chk:{}", req.command_id),
                task_id: req.reviewer_thread_id.as_str().to_owned(),
                session_generation: 0,
                revision_id: req.revision_sha.clone(),
                manifest_ref: req.command_id.clone(),
                semantic_ref: req.revision_sha.clone(),
                state: "preparing".to_owned(),
                policy_version: "v1".to_owned(),
                created_at: ts.clone(),
            })
            .await?;

        self.core_sink
            .record_outbox(CoreOutboxEntry {
                action_key: req.review_cycle_id,
                event_id: event_id.clone(),
                action_kind: "policy.review".to_owned(),
                payload: serde_json::json!({ "revision": req.revision_sha }),
                available_at: ts.clone(),
            })
            .await?;

        self.policy_sink
            .record_hook_audit(PolicyHookAuditRecord {
                hook_audit_id: format!("audit:reserve:{}", req.command_id),
                hook_call_id: format!("reserve:{}", req.command_id),
                event_id,
                hook_name: "before_delegate_task".to_owned(),
                implementation_id: "canicode-server.review".to_owned(),
                implementation_kind: "builtin".to_owned(),
                policy_version: "v1".to_owned(),
                request_sha256: req_sha,
                decision_kind: "allow".to_owned(),
                decision_ref: canonical_json(&serde_json::json!({
                    "decision": "allow", "code": "CORE_ONLY", "implementation": "builtin", "result": null
                })),
                duration_ms: Some(0),
                created_at: ts,
            })
            .await?;
        Ok(())
    }

    async fn policy_record(&self, req: PolicyRecordReviewRequest) -> Result<(), TraitError> {
        self.update_review_ledger_state(
            &req.review_cycle_id,
            req.reviewer_thread_id.as_str(),
            "running",
        )
        .await?;
        let ts = now_iso_str();
        let event_id = format!("policy.record:{}:{}", req.review_cycle_id, req.reviewer_thread_id.as_str());
        let req_sha = review_hook_digest(
            "on_verification_result",
            &req.reviewer_thread_id,
            &req.objective_id,
            "reviewer",
            serde_json::json!({"depth": 2, "verification": {
                "reviewCycleId": req.review_cycle_id,
                "revision": req.revision_sha,
                "model": req.model,
                "driver": req.driver,
                "effort": req.effort,
                "policyVersion": req.policy_version,
            }}),
        );
        self.ledger
            .append_chained_event(PendingCoreEvent {
                event_id: event_id.clone(),
                aggregate_id: req.objective_id.clone(),
                event_type: "policy.record".to_owned(),
                objective_id: req.objective_id,
                occurred_at: ts.clone(),
                actor_id: req.reviewer_thread_id.as_str().to_owned(),
                actor_type: "policy".to_owned(),
                causation_id: Some(req.review_cycle_id.clone()),
                correlation_id: req.review_cycle_id.clone(),
                policy_version: req.policy_version.clone(),
                payload: serde_json::json!({
                    "reviewCycleId": req.review_cycle_id,
                    "revision": req.revision_sha,
                    "driver": req.driver,
                    "model": req.model,
                    "effort": req.effort,
                }),
            })
            .await?;

        self.policy_sink
            .record_hook_audit(PolicyHookAuditRecord {
                hook_audit_id: format!("audit:record:{}", req.reviewer_thread_id.as_str()),
                hook_call_id: format!("record:{}", req.review_cycle_id),
                event_id,
                hook_name: "on_verification_result".to_owned(),
                implementation_id: "canicode-server.review".to_owned(),
                implementation_kind: "builtin".to_owned(),
                policy_version: req.policy_version,
                request_sha256: req_sha,
                decision_kind: "follow_up".to_owned(),
                decision_ref: canonical_json(&serde_json::json!({
                    "decision": "follow_up", "code": "CORE_ONLY", "implementation": "builtin", "result": []
                })),
                duration_ms: Some(0),
                created_at: ts,
            })
            .await?;
        Ok(())
    }

    async fn policy_review(&self, req: PolicyReviewRequest) -> Result<(), TraitError> {
        let ts = now_iso_str();
        let outcome_str = match req.status {
            ReviewRunStatus::Completed if req.decision != FixCycleDecisionKind::BlockedHandoff => {
                "ok"
            }
            ReviewRunStatus::Cancelled => "cancelled",
            _ => "blocked",
        };
        self.policy_sink
            .record_outcome(PolicyOutcomeRecord {
                outcome_id: format!("outcome:{}", req.reviewer_thread_id.as_str()),
                task_id: req.reviewer_thread_id.as_str().to_owned(),
                objective_id: req.objective_id.clone(),
                work_item_id: req.review_cycle_id.clone(),
                pack_id: "canicode-review".to_owned(),
                pack_version: "v1".to_owned(),
                model_route: "primary".to_owned(),
                outcome: outcome_str.to_owned(),
                baseline_revision_id: Some(req.revision_sha.clone()),
                candidate_revision_id: Some(req.revision_sha.clone()),
                evidence_ref: req.evidence_ref.clone(),
                total_cost_usd_micros: None,
                cost_kind: "unknown".to_owned(),
                created_at: ts.clone(),
            })
            .await?;

        let event_id = format!("policy.review:{}:{}", req.review_cycle_id, req.reviewer_thread_id.as_str());
        self.ledger
            .append_chained_event(PendingCoreEvent {
                event_id,
                aggregate_id: req.objective_id.clone(),
                event_type: "policy.review".to_owned(),
                objective_id: req.objective_id,
                occurred_at: ts,
                actor_id: req.reviewer_thread_id.as_str().to_owned(),
                actor_type: "policy".to_owned(),
                causation_id: Some(req.review_cycle_id.clone()),
                correlation_id: req.review_cycle_id,
                policy_version: "v1".to_owned(),
                payload: serde_json::json!({
                    "revision": req.revision_sha,
                    "verdict": req.verdict,
                    "blockingCount": req.blocking_count,
                }),
            })
            .await?;

        Ok(())
    }

    async fn policy_settle_review(
        &self,
        req: PolicySettleReviewRequest,
    ) -> Result<(), TraitError> {
        let ts = now_iso_str();
        let event_id = format!(
            "policy.settle_review:{}:{}",
            req.review_cycle_id,
            req.reviewer_thread_id.as_str()
        );
        self.ledger
            .append_chained_event(PendingCoreEvent {
                event_id,
                aggregate_id: req.objective_id.clone(),
                event_type: "policy.settle_review".to_owned(),
                objective_id: req.objective_id.clone(),
                occurred_at: ts,
                actor_id: req.reviewer_thread_id.as_str().to_owned(),
                actor_type: "policy".to_owned(),
                causation_id: Some(req.review_cycle_id.clone()),
                correlation_id: req.review_cycle_id.clone(),
                policy_version: "v1".to_owned(),
                payload: serde_json::json!({
                    "revision": req.revision_sha,
                    "decision": match req.decision {
                        FixCycleDecisionKind::Pass => "pass",
                        FixCycleDecisionKind::Fix => "fix",
                        FixCycleDecisionKind::BlockedHandoff => "blocked_handoff",
                    },
                    "fixCyclesUsed": req.fix_cycles_used,
                    "blockingCount": req.blocking_count,
                }),
            })
            .await?;

        let settled_state = match req.decision {
            FixCycleDecisionKind::Pass | FixCycleDecisionKind::Fix => "completed",
            FixCycleDecisionKind::BlockedHandoff => "blocked",
        };
        self.update_review_ledger_state(
            &req.review_cycle_id,
            req.reviewer_thread_id.as_str(),
            settled_state,
        )
        .await?;

        if req.decision == FixCycleDecisionKind::BlockedHandoff {
            self.policy_sink
                .record_escalation(PolicyEscalationRecord {
                    escalation_id: format!("esc:{}", req.reviewer_thread_id.as_str()),
                    action_key: format!("esc:{}", req.review_cycle_id),
                    source_task_id: req.reviewer_thread_id.as_str().to_owned(),
                    replacement_task_id: None,
                    work_item_id: req.review_cycle_id,
                    failure_class: if matches!(
                        req.verdict,
                        Some(
                            ReviewVerdict::Approved
                                | ReviewVerdict::ChangesRequested
                                | ReviewVerdict::Rejected
                        )
                    ) {
                        "new_verification_failure".to_owned()
                    } else {
                        "capability_failure".to_owned()
                    },
                    baseline_evidence_ref: req.revision_sha.clone(),
                    failure_evidence_ref: req.revision_sha.clone(),
                    diff_ref: req.revision_sha.clone(),
                    log_ref: req.reviewer_thread_id.as_str().to_owned(),
                    state: "blocked".to_owned(),
                })
                .await?;
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IsolatedReviewOutcome {
    pub verdict: Option<ReviewVerdict>,
    pub action: VerdictAction,
    pub reviewer_thread_id: ThreadId,
    pub decision: FixCycleDecisionKind,
    pub findings: Vec<ReviewFinding>,
    pub approval_receipt: Option<Box<ApprovalReceipt>>,
}

const REVIEW_INSTRUCTIONS: &str = "Review only the supplied evidence. Return a JSON object with \
    verdict (APPROVED, CHANGES_REQUESTED, REJECTED, BLOCKED or INCOMPLETE) and findings (array). \
    Each finding needs location, requirement, consequence, proof (executed, static_counterexample \
    or advisory), and evidence. Use INCOMPLETE if unable to finish.";

/// Deterministic reviewer command ID & thread ID per `(run_id, plan_thread_id, attempt, fix_cycles_used)`.
pub fn derive_reviewer_identity_for_attempt(
    run_id: &ExecutionRunId,
    plan_thread_id: &str,
    attempt: u64,
    fix_cycles_used: u8,
) -> (String, ThreadId) {
    let digest = sha256_hex(&[run_id.as_str(), plan_thread_id, &attempt.to_string(), &fix_cycles_used.to_string()]);
    let command_id = format!("review:{}", &digest[..32]);
    let thread_id = ThreadId::new(format!("rev-{}", &digest[..24])).expect("valid reviewer thread id");
    (command_id, thread_id)
}

pub struct ReviewCoordinator {
    lifecycle: Arc<dyn ReviewLifecycleSink>,
    runtime: Arc<dyn ReviewRuntime>,
}

impl ReviewCoordinator {
    pub fn new(
        lifecycle: Arc<dyn ReviewLifecycleSink>,
        runtime: Arc<dyn ReviewRuntime>,
    ) -> Self {
        Self { lifecycle, runtime }
    }

    /// Executes one fresh-context isolated review pass wired through:
    /// `bind + compatibility check` -> `CoreSink.reserve` -> `PolicySink.record` ->
    /// `start_fresh_session` -> `await_result` -> `PolicySink.review` -> `PolicySink.settleReview`.
    pub async fn dispatch_isolated_review(
        &self,
        input: ReviewRequest,
    ) -> Result<IsolatedReviewOutcome, ReviewCoordinatorError> {
        self.dispatch_isolated_review_with_evidence(input, None).await
    }

    /// Textual test output alone cannot authorize a pass.
    pub async fn dispatch_isolated_review_with_evidence(
        &self,
        input: ReviewRequest,
        candidate: Option<ReviewCandidate>,
    ) -> Result<IsolatedReviewOutcome, ReviewCoordinatorError> {
        let fix_cycles_used = input.node.fix_cycles_used.get();
        let revision = match &input.node.head_commit_sha {
            Some(sha) if !sha.is_empty() => sha.clone(),
            _ => {
                return Err(ReviewCoordinatorError::Denied {
                    code: "INCOMPLETE_REVIEW_SCOPE",
                    detail: "missing reviewed headCommitSha".to_owned(),
                });
            }
        };
        if input.node.status != ExecutionNodeStatus::Reviewing
            || input.node.plan_thread_id != input.thread.id
            || fix_cycles_used > MAX_FIX_CYCLES
            || !input.node.diff_violations.is_empty()
        {
            return Err(ReviewCoordinatorError::Denied {
                code: "INCOMPLETE_REVIEW_SCOPE",
                detail: "node is not in a clean reviewing state within fix-cycle bounds".to_owned(),
            });
        }
        let Some(worktree_path) = input.node.worktree_path.clone() else {
            return Err(ReviewCoordinatorError::Denied {
                code: "WRITE_SCOPE_UNSUPPORTED",
                detail: "missing worktreePath".to_owned(),
            });
        };
        if !Path::new(&worktree_path).is_absolute() {
            return Err(ReviewCoordinatorError::Denied {
                code: "WRITE_SCOPE_UNSUPPORTED",
                detail: "worktreePath must be absolute".to_owned(),
            });
        }

        let review_assignment = &input.thread.review;
        let selection = &review_assignment.selection;
        let effort = review_assignment.effort.as_str();
        if !review_assignment.fresh_context {
            return Err(ReviewCoordinatorError::Denied {
                code: "WRITE_SCOPE_UNSUPPORTED",
                detail: "review requires freshContext = true".to_owned(),
            });
        }

        // Deterministic reviewer identity per (runId, planThreadId, attempt, fixCyclesUsed).
        let (command_id, reviewer_thread_id) = derive_reviewer_identity_for_attempt(
            &input.run_id,
            input.thread.id.as_str(),
            input.node.attempt,
            fix_cycles_used,
        );

        let target = ReviewTargetSpec {
            reviewer_thread_id: reviewer_thread_id.clone(),
            command_id: command_id.clone(),
            project_id: input.project_id.clone(),
            model_selection: selection.clone(),
            effort: effort.to_owned(),
            worktree_path: worktree_path.clone(),
            write_scope: WriteScope::read_only(),
            require_supplied_only_v1: input.require_supplied_only_v1,
        };

        // Pre-launch binding & compatibility check BEFORE any worker launch.
        let worker = self.runtime.bind(&target).await?;
        if worker.reviewer_thread_id != reviewer_thread_id
            || worker.project_id != input.project_id
            || worker.cwd != worktree_path
            || worker.worktree_project_root.is_none()
            || !worker.read_only_enforced
            || !worker.writable_mounts.is_empty()
        {
            return Err(ReviewCoordinatorError::Denied {
                code: "WRITE_SCOPE_UNSUPPORTED",
                detail: "bound worker does not enforce isolated read-only worktree scope"
                    .to_owned(),
            });
        }
        if input.require_supplied_only_v1 && !worker.supports_supplied_only_v1 {
            return Err(ReviewCoordinatorError::Denied {
                code: "SUPPLIED_ONLY_V1_REQUIRED",
                detail: "linked-worktree reviewer target lacks supplied_only.v1 grant; refusing to launch worker, substitute model, weaken isolation, or auto-commission".to_owned(),
            });
        }
        if input.policy_governed && worker.driver == "ohmypi" && effort == "auto" {
            return Err(ReviewCoordinatorError::Denied {
                code: "INVALID_EFFORT",
                detail: "policy-governed ohmypi reviewer rejects 'auto' thinking tier".to_owned(),
            });
        }

        // Exact optionId parity: "thinking" for ohmypi, "effort" for Claude.
        let required_option_id = match worker.driver.as_str() {
            "ohmypi" => "thinking",
            "claudeAgent" | "claude" => "effort",
            _ => "thinking",
        };
        let opts = selection
            .options
            .as_ref()
            .map(|o| o.0.as_slice())
            .unwrap_or(&[]);
        let exact_opt = opts.len() == 1
            && opts[0].id.as_str() == required_option_id
            && matches!(
                &opts[0].value,
                ProviderOptionSelectionValue::String(v) if v.as_str() == effort
            );
        if worker.instance_id != selection.instance_id.as_str()
            || worker.model != selection.model.as_str()
            || worker.effort != effort
            || !exact_opt
        {
            return Err(ReviewCoordinatorError::Denied {
                code: "STALE_CAPABILITY",
                detail: "bound worker target or reasoning option does not match compiled review assignment".to_owned(),
            });
        }

        let objective_id = format!("{}:{}", input.run_id.as_str(), input.thread.id.as_str());
        let review_cycle_id = format!(
            "review:{objective_id}:a{}:{fix_cycles_used}",
            input.node.attempt
        );

        // 1. CoreSink.reserve
        self.lifecycle
            .core_reserve(CoreReserveReviewRequest {
                command_id: command_id.clone(),
                objective_id: objective_id.clone(),
                review_cycle_id: review_cycle_id.clone(),
                parent_thread_id: input.parent_thread_id.clone(),
                reviewer_thread_id: reviewer_thread_id.clone(),
                revision_sha: revision.clone(),
                model_route: worker.model.clone(),
                effort: worker.effort.clone(),
            })
            .await?;

        // 2. PolicySink.record
        self.lifecycle
            .policy_record(PolicyRecordReviewRequest {
                objective_id: objective_id.clone(),
                review_cycle_id: review_cycle_id.clone(),
                reviewer_thread_id: reviewer_thread_id.clone(),
                revision_sha: revision.clone(),
                model: worker.model.clone(),
                driver: worker.driver.clone(),
                effort: worker.effort.clone(),
                policy_version: "v1".to_owned(),
            })
            .await?;

        // 3. Launch fresh-context isolated reviewer session with strictly bounded evidence.
        //    If launch or await fails after reservation/recording, always settle the lifecycle
        //    via policy_review + policy_settle_review so the cycle is never left dangling.
        let evidence_json = build_reviewer_evidence_prompt(&input.evidence);
        let task = format!("{REVIEW_INSTRUCTIONS}\n{evidence_json}");
        let completion = match self
            .runtime
            .start_fresh_session(ReviewSessionLaunch {
                target,
                parent_thread_id: input.parent_thread_id,
                fresh_context: true,
                task,
                evidence_json,
            })
            .await
        {
            Ok(()) => match self.runtime.await_result(&reviewer_thread_id).await {
                Ok(c) => c,
                Err(_) => ReviewCompletion {
                    status: ReviewRunStatus::Failed,
                    evidence_ref: format!("review-await-error:{command_id}"),
                    output: None,
                },
            },
            Err(_) => ReviewCompletion {
                status: ReviewRunStatus::Failed,
                evidence_ref: format!("review-launch-error:{command_id}"),
                output: None,
            },
        };

        let mut outcome = ReviewOutcome::parse(completion.status, completion.output.as_deref());
        let approval = candidate.map(|candidate| {
            outcome.bind_candidate(candidate, &input.node, &input.evidence.owned_diff, worker)
        });
        let verdict = outcome.verdict();
        let settled = evaluate_fix_cycle_decision(outcome, fix_cycles_used);

        // The sinks record the decision; they cannot upgrade a failed review.
        self.lifecycle
            .policy_review(PolicyReviewRequest {
                objective_id: objective_id.clone(),
                review_cycle_id: review_cycle_id.clone(),
                reviewer_thread_id: reviewer_thread_id.clone(),
                revision_sha: revision.clone(),
                status: completion.status,
                evidence_ref: completion.evidence_ref,
                verdict,
                blocking_count: settled.findings.len(),
                decision: settled.decision,
            })
            .await?;

        self.lifecycle
            .policy_settle_review(PolicySettleReviewRequest {
                objective_id,
                review_cycle_id,
                reviewer_thread_id: reviewer_thread_id.clone(),
                revision_sha: revision,
                verdict,
                decision: settled.decision,
                blocking_count: settled.findings.len(),
                fix_cycles_used,
            })
            .await?;

        // Even a refused receipt must settle the reserved review before returning the error.
        approval.transpose()?;
        Ok(IsolatedReviewOutcome {
            verdict,
            action: settled.action,
            reviewer_thread_id,
            decision: settled.decision,
            findings: settled.findings,
            approval_receipt: settled.approval_receipt,
        })
    }
}
