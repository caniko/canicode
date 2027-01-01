#![forbid(unsafe_code)]

//! Verbatim `supplied_only` delegation admission, framing, and 3-checkpoint SHA-256 lifecycle.
//!
//! Guarantees:
//! - Rejects attachments, additional children, resume/follow-ups, remote/forwarded or nested
//!   launches, worktree paths, project switches, extra grant paths, and policies that rewrite,
//!   trim, or append to the prompt.
//! - Preserves verbatim packet UTF-8 bytes with NO generic role prefix, NO policy prompt, and
//!   NO `<t3_code_*>` framing wrapper.
//! - Hashes exact UTF-8 bytes and verifies SHA-256 at all three checkpoints:
//!   1. Pre-reservation (before inserting `canicode_execution_evidence`)
//!   2. Prompt boundary (immediately before `ProviderRuntime::start_turn`)
//!   3. Controlled inference capture (before settling `verified_complete`)

use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use canicode_protocol::p5::{
    BodylessPreflightRequest, BoundTargetV1, CapabilityDecisionScope, DelegationIsolation,
    ExecutionBinding, ExecutionEvidenceRecord, ExecutionEvidenceState, ExecutionOutcome,
    ObservedTargetV1, PreflightModeLiteral, PreflightTarget, RequestedTargetV1,
    SuppliedOnlyDelegationRequest, SuppliedOnlyProfileV1,
    TARGET_VERSION_V1, WriteScope, WriteScopeIsolation,
};
use canicode_protocol::primitives::{
    EnvironmentId, IsoDateTime, ProjectId as ProtocolProjectId, Sha256Hex, StrictNonEmptyString,
    StrictSingleLineId, ThreadId,
};
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::capabilities::evidence_repo::{
    CompletionVerificationInput, EvidenceRepoError, InvocationRepository, InvocationScope,
    ReserveInvocationInput, StartingTransitionInput, TerminalCommitInput,
};
use crate::capabilities::resolver::{
    CapabilityCatalogSource, CapabilityError, CapabilityResolver, PreflightEvaluationContext,
    provider_options, verify_linked_worktree_reviewer_compatibility,
};
use crate::prompts::orchestration_instructions::WorkerProfile;
use crate::traits::{
    ProjectId, ProviderRuntime, ProviderTurnHandle, ProviderTurnRequest, RunId, TraitError,
    WorkspaceHandle,
};

#[derive(Debug, Error)]
pub enum SuppliedOnlyError {
    #[error("supplied_only admission rejected: {0}")]
    AdmissionRejected(String),
    #[error("supplied_only packet SHA-256 verification failed at {stage}: expected {expected}, got {actual}")]
    PacketHashMismatch {
        stage: &'static str,
        expected: String,
        actual: String,
    },
    #[error("capability error: {0}")]
    Capability(#[from] CapabilityError),
    #[error("evidence repository error: {0}")]
    Evidence(#[from] EvidenceRepoError),
    #[error("trait error: {0}")]
    Trait(#[from] TraitError),
}

/// Computes lowercase hex SHA-256 over the exact UTF-8 bytes of `packet` without trimming.
pub fn sha256_utf8_hex(packet: &str) -> Sha256Hex {
    let digest = Sha256::digest(packet.as_bytes());
    Sha256Hex::new(hex::encode(digest)).expect("SHA-256 produces 64 lowercase hex digits")
}

/// Result returned by a policy prompt-framing check for `supplied_only` admission.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SuppliedOnlyPolicyVerdict {
    pub allowed: bool,
    /// If the policy attempts to rewrite, trim, prefix, or append to the prompt, it sets
    /// `proposed_prompt` (or `mutated_prompt = true`) which causes strict rejection.
    pub proposed_prompt: Option<String>,
    pub mutated_prompt: bool,
    pub denial_reason: Option<String>,
}

impl SuppliedOnlyPolicyVerdict {
    pub fn allow_verbatim() -> Self {
        Self {
            allowed: true,
            proposed_prompt: None,
            mutated_prompt: false,
            denial_reason: None,
        }
    }
}

/// Read-only hook evaluating whether active policy allows verbatim `supplied_only` dispatch
/// without rewriting, trimming, or appending any text.
#[async_trait]
pub trait SuppliedOnlyPolicyGate: Send + Sync {
    async fn evaluate_verbatim_policy(
        &self,
        request: &SuppliedOnlyDelegationRequest,
    ) -> Result<SuppliedOnlyPolicyVerdict, TraitError>;
}

/// Server-derived admission context for a `supplied_only` dispatch request.
#[derive(Clone, Debug)]
pub struct SuppliedOnlyAdmissionContext {
    pub local_environment_id: EnvironmentId,
    pub project_id: ProtocolProjectId,
    pub scope: InvocationScope,
    pub attachments_count: usize,
    pub children_count: usize,
    pub is_resume_or_followup: bool,
    pub existing_child_thread_id: Option<ThreadId>,
    pub forwarded_or_remote: bool,
    pub caller_is_nested: bool,
    pub caller_profile: WorkerProfile,
    pub requested_worktree_path: Option<String>,
    pub requested_project_switch: Option<ProtocolProjectId>,
    pub extra_grant_paths: Vec<String>,
    pub child_thread_id: ThreadId,
    pub now: IsoDateTime,
}

/// Controlled inference capture returned by the provider transport/proxy for checkpoint 3.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SuppliedOnlyInferenceCapture {
    pub captured_prompt_utf8: String,
    pub captured_sha256: Sha256Hex,
}

impl SuppliedOnlyInferenceCapture {
    pub fn from_verbatim_utf8(prompt: impl Into<String>) -> Self {
        let captured_prompt_utf8 = prompt.into();
        let captured_sha256 = sha256_utf8_hex(&captured_prompt_utf8);
        Self {
            captured_prompt_utf8,
            captured_sha256,
        }
    }
}

#[derive(Clone, Debug)]
pub struct SuppliedOnlyDispatchReceipt {
    pub invocation_id: StrictSingleLineId,
    pub packet_sha256: Sha256Hex,
    pub evidence: ExecutionEvidenceRecord,
    pub turn_handle: Option<ProviderTurnHandle>,
}

/// Coordinates strict verbatim `supplied_only.v1` admission, 3-checkpoint SHA-256 verification,
/// and zero-checkout / zero-framing dispatch.
pub struct SuppliedOnlyCoordinator {
    resolver: Arc<CapabilityResolver>,
    catalog: Arc<dyn CapabilityCatalogSource>,
    policy_gate: Arc<dyn SuppliedOnlyPolicyGate>,
    repo: InvocationRepository,
}

impl SuppliedOnlyCoordinator {
    pub fn new(
        resolver: Arc<CapabilityResolver>,
        catalog: Arc<dyn CapabilityCatalogSource>,
        policy_gate: Arc<dyn SuppliedOnlyPolicyGate>,
        repo: InvocationRepository,
    ) -> Self {
        Self {
            resolver,
            catalog,
            policy_gate,
            repo,
        }
    }

    /// Validates all strict `supplied_only` admission constraints BEFORE reservation or launch.
    pub fn validate_admission(
        request: &SuppliedOnlyDelegationRequest,
        ctx: &SuppliedOnlyAdmissionContext,
    ) -> Result<(), SuppliedOnlyError> {
        request
            .validate()
            .map_err(|e| SuppliedOnlyError::AdmissionRejected(e.to_owned()))?;

        if ctx.attachments_count > 0 {
            return Err(SuppliedOnlyError::AdmissionRejected(
                "supplied_only rejects attachments".to_owned(),
            ));
        }
        if ctx.children_count > 0 {
            return Err(SuppliedOnlyError::AdmissionRejected(
                "supplied_only rejects additional children".to_owned(),
            ));
        }
        if ctx.is_resume_or_followup || ctx.existing_child_thread_id.is_some() {
            return Err(SuppliedOnlyError::AdmissionRejected(
                "supplied_only rejects resume and follow-up turns".to_owned(),
            ));
        }
        if ctx.forwarded_or_remote {
            return Err(SuppliedOnlyError::AdmissionRejected(
                "supplied_only rejects remote or forwarded launches".to_owned(),
            ));
        }
        if let Some(target_env) = &request.target.environment_id
            && target_env.as_str() != ctx.local_environment_id.as_str()
        {
            return Err(SuppliedOnlyError::AdmissionRejected(
                "supplied_only rejects non-local target.environmentId".to_owned(),
            ));
        }
        if ctx.caller_is_nested || !ctx.caller_profile.is_interactive() {
            return Err(SuppliedOnlyError::AdmissionRejected(
                "supplied_only rejects nested or constrained-worker launches".to_owned(),
            ));
        }
        if ctx.requested_worktree_path.is_some() {
            return Err(SuppliedOnlyError::AdmissionRejected(
                "supplied_only rejects worktreePath".to_owned(),
            ));
        }
        if let Some(target_proj) = &ctx.requested_project_switch
            && target_proj != &ctx.project_id
        {
            return Err(SuppliedOnlyError::AdmissionRejected(
                "supplied_only rejects project switches".to_owned(),
            ));
        }
        if request.write_scope.isolation != WriteScopeIsolation::ReadOnly
            || !request.write_scope.paths.is_empty()
            || !ctx.extra_grant_paths.is_empty()
        {
            return Err(SuppliedOnlyError::AdmissionRejected(
                "supplied_only rejects non-read_only scope or extra grant paths".to_owned(),
            ));
        }
        Ok(())
    }

    /// Admits, verifies checkpoints 1 & 2, reserves evidence, and dispatches verbatim UTF-8
    /// packet text with zero role/policy prefix or wrapper.
    pub async fn dispatch(
        &self,
        request: &SuppliedOnlyDelegationRequest,
        ctx: SuppliedOnlyAdmissionContext,
        runtime: &dyn ProviderRuntime,
    ) -> Result<SuppliedOnlyDispatchReceipt, SuppliedOnlyError> {
        Self::validate_admission(request, &ctx)?;
        let packet_sha256 = sha256_utf8_hex(request.task.as_str());
        let driver = runtime.driver_kind();
        if request.target.driver_kind.as_ref().is_some_and(|kind| kind != &driver) {
            return Err(SuppliedOnlyError::AdmissionRejected("supplied_only driver substitution is forbidden".into()));
        }

        let effort = request
            .target
            .resolved_effort()
            .map_err(|e| SuppliedOnlyError::AdmissionRejected(e.to_owned()))?;
        let project_key = ProjectId::from(ctx.project_id.clone());

        // Live catalog check: target MUST hold supplied_only.v1 grant for exact (provider, model, effort).
        let snapshot = self.catalog.snapshot(&project_key).await?;
        if snapshot.environment_id != ctx.local_environment_id {
            return Err(SuppliedOnlyError::AdmissionRejected("supplied_only requires the local catalog".into()));
        }
        verify_linked_worktree_reviewer_compatibility(
            &snapshot,
            request.target.provider_instance_id.as_str(),
            request.target.model.as_str(),
            effort.as_str(),
            true,
        )?;

        // Check policy does NOT rewrite, trim, or append to the verbatim packet.
        let policy_verdict = self.policy_gate.evaluate_verbatim_policy(request).await?;
        if !policy_verdict.allowed {
            return Err(SuppliedOnlyError::AdmissionRejected(
                policy_verdict
                    .denial_reason
                    .unwrap_or_else(|| "policy denied supplied_only request".to_owned()),
            ));
        }
        if policy_verdict.mutated_prompt {
            return Err(SuppliedOnlyError::AdmissionRejected(
                "policy attempted to rewrite, trim, or append to supplied_only packet".to_owned(),
            ));
        }
        if let Some(proposed) = &policy_verdict.proposed_prompt
            && proposed.as_bytes() != request.task.as_str().as_bytes()
        {
            return Err(SuppliedOnlyError::AdmissionRejected(
                "policy altered supplied_only packet bytes (rewriting/trimming/appending forbidden)"
                    .to_owned(),
            ));
        }

        // Live bodyless preflight re-resolution.
        let preflight_req = BodylessPreflightRequest {
            mode: PreflightModeLiteral::Preflight,
            target: PreflightTarget {
                provider_instance_id: Some(request.target.provider_instance_id.clone()),
                driver_kind: Some(driver.clone()),
                model: Some(request.target.model.clone()),
                effort: Some(effort),
                options: request.target.options.clone(),
                environment_id: Some(StrictSingleLineId::new(ctx.local_environment_id.as_str())
                    .map_err(|e| SuppliedOnlyError::AdmissionRejected(e.into()))?),
                project_id: None,
            },
            isolation: DelegationIsolation::SuppliedOnly,
            write_scope: WriteScope::read_only(),
            worktree_path: None,
        };
        let decision = self
            .resolver
            .preflight_delegate_task(
                &preflight_req,
                &PreflightEvaluationContext {
                    project_id: project_key.clone(),
                    worker_profile: ctx.caller_profile,
                    linked_worktree_reviewer_requires_supplied_only: true,
                },
            )
            .await?;

        // Compare the admitted policy packet with the digest taken at ingress.
        let verbatim_packet = policy_verdict.proposed_prompt.as_deref().unwrap_or(request.task.as_str());
        let pre_reservation_check = sha256_utf8_hex(verbatim_packet);
        if pre_reservation_check != packet_sha256 {
            return Err(SuppliedOnlyError::PacketHashMismatch {
                stage: "pre_reservation",
                expected: packet_sha256.as_str().to_owned(),
                actual: pre_reservation_check.as_str().to_owned(),
            });
        }

        let request_hash = compute_supplied_only_request_hash(request, &packet_sha256);
        let requested_target = RequestedTargetV1 {
            version: TARGET_VERSION_V1,
            provider_instance_id: Some(request.target.provider_instance_id.clone()),
            driver_kind: request.target.driver_kind.clone(),
            model: Some(request.target.model.clone()),
            effort: Some(effort),
            options: request.target.options.clone(),
            environment_id: Some(ctx.local_environment_id.clone()),
            project_id: None,
        };

        let reserved = self
            .repo
            .reserve_invocation(ReserveInvocationInput {
                environment_id: ctx.local_environment_id,
                project_id: ctx.project_id,
                scope: ctx.scope,
                request_id: request.client_request_id.clone(),
                request_hash,
                requested_target,
                created_at: ctx.now.clone(),
            })
            .await?;

        if reserved.replayed {
            return Ok(SuppliedOnlyDispatchReceipt {
                invocation_id: reserved.invocation.invocation_id,
                packet_sha256,
                evidence: reserved.evidence,
                turn_handle: None,
            });
        }

        if !decision.is_ready() || decision.scope != CapabilityDecisionScope::Live {
            let reason = decision.reason.or_else(|| {
                StrictNonEmptyString::new("live preflight denied supplied_only dispatch").ok()
            });
            let denied = self
                .repo
                .commit_terminal(TerminalCommitInput {
                    invocation_id: reserved.invocation.invocation_id.clone(),
                    attempt: reserved.evidence.attempt,
                    allowed_from_states: vec![ExecutionEvidenceState::Pending],
                    observed_target: None,
                    captured_packet_sha256: None,
                    outcome: ExecutionOutcome::DeniedPreflight,
                    reason,
                    completed_at: ctx.now,
                })
                .await?;
            return Ok(SuppliedOnlyDispatchReceipt {
                invocation_id: reserved.invocation.invocation_id,
                packet_sha256,
                evidence: denied,
                turn_handle: None,
            });
        }

        let binding = ExecutionBinding::SuppliedOnly {
            profile: SuppliedOnlyProfileV1::V1,
            packet_sha256: packet_sha256.clone(),
        };
        let bound_target = BoundTargetV1 {
            version: TARGET_VERSION_V1,
            provider_instance_id: request.target.provider_instance_id.clone(),
            driver_kind: Some(driver),
            model: request.target.model.clone(),
            effort: Some(effort),
            options: request.target.options.clone(),
        };

        let mut options = provider_options(&bound_target, &binding)?;
        let starting = self
            .repo
            .transition_to_starting(StartingTransitionInput {
                invocation_id: reserved.invocation.invocation_id.clone(),
                attempt: reserved.evidence.attempt,
                child_thread_id: ctx.child_thread_id,
                binding,
                bound_target: bound_target.clone(),
                packet_sha256: Some(packet_sha256.clone()),
                updated_at: ctx.now.clone(),
            })
            .await?;

        // Build zero-checkout, zero-framing turn request: EXACT verbatim packet bytes only.
        options.insert(
            "isolation".to_owned(),
            serde_json::Value::String("supplied_only".to_owned()),
        );
        options.insert(
            "profile".to_owned(),
            serde_json::Value::String("supplied_only.v1".to_owned()),
        );

        let turn_request = ProviderTurnRequest {
            run_id: RunId::new(reserved.invocation.invocation_id.as_str()),
            // Zero-checkout handle (worktree_path = None; OhMyPiRuntime reads options.binding).
            workspace: WorkspaceHandle::new(project_key, PathBuf::from("/")),
            provider_instance_id: bound_target.provider_instance_id.as_str().to_owned(),
            model: bound_target.model.as_str().to_owned(),
            prompt: verbatim_packet.to_owned(),
            options,
            resume_cursor: None,
        };

        // Checkpoint 2 (prompt boundary): verify exact UTF-8 bytes SHA-256 right before dispatch.
        let prompt_boundary_sha = sha256_utf8_hex(&turn_request.prompt);
        if prompt_boundary_sha != packet_sha256 {
            let _ = self
                .repo
                .commit_terminal(TerminalCommitInput {
                    invocation_id: reserved.invocation.invocation_id.clone(),
                    attempt: starting.attempt,
                    allowed_from_states: vec![ExecutionEvidenceState::Starting],
                    observed_target: None,
                    captured_packet_sha256: None,
                    outcome: ExecutionOutcome::StartupFailed,
                    reason: StrictNonEmptyString::new(
                        "supplied_only prompt boundary SHA-256 mismatch",
                    )
                    .ok(),
                    completed_at: ctx.now,
                })
                .await;
            return Err(SuppliedOnlyError::PacketHashMismatch {
                stage: "prompt_boundary",
                expected: packet_sha256.as_str().to_owned(),
                actual: prompt_boundary_sha.as_str().to_owned(),
            });
        }

        match runtime.start_turn(turn_request).await {
            Ok(handle) => {
                let running = self
                    .repo
                    .transition_to_running(
                        reserved.invocation.invocation_id.clone(),
                        starting.attempt,
                        ctx.now,
                    )
                    .await?;
                Ok(SuppliedOnlyDispatchReceipt {
                    invocation_id: reserved.invocation.invocation_id,
                    packet_sha256,
                    evidence: running,
                    turn_handle: Some(handle),
                })
            }
            Err(err) => {
                let failed = self
                    .repo
                    .commit_terminal(TerminalCommitInput {
                        invocation_id: reserved.invocation.invocation_id.clone(),
                        attempt: starting.attempt,
                        allowed_from_states: vec![ExecutionEvidenceState::Starting],
                        observed_target: None,
                        captured_packet_sha256: None,
                        outcome: ExecutionOutcome::StartupFailed,
                        reason: StrictNonEmptyString::new(err.to_string()).ok(),
                        completed_at: ctx.now,
                    })
                    .await?;
                Ok(SuppliedOnlyDispatchReceipt {
                    invocation_id: reserved.invocation.invocation_id,
                    packet_sha256,
                    evidence: failed,
                    turn_handle: None,
                })
            }
        }
    }

    /// Checkpoint 3 (controlled inference capture): verifies the captured UTF-8 prompt bytes
    /// SHA-256 and `observedTarget` before settling into `verified_complete` (or
    /// `unverified_complete` on any missing/mismatched target or packet hash).
    pub async fn finalize_completion(
        &self,
        invocation_id: StrictSingleLineId,
        attempt: canicode_protocol::primitives::PositiveInt,
        observed_target: Option<ObservedTargetV1>,
        inference_capture: Option<SuppliedOnlyInferenceCapture>,
        completed_at: IsoDateTime,
    ) -> Result<ExecutionEvidenceRecord, SuppliedOnlyError> {
        let captured_sha = inference_capture.and_then(|cap| {
            let recomputed = sha256_utf8_hex(&cap.captured_prompt_utf8);
            (recomputed == cap.captured_sha256).then_some(recomputed)
        });
        let settled = self
            .repo
            .settle_completed_attempt(CompletionVerificationInput {
                invocation_id,
                attempt,
                observed_target,
                captured_packet_sha256: captured_sha,
                completed_at,
            })
            .await?;
        Ok(settled)
    }
}

fn compute_supplied_only_request_hash(
    request: &SuppliedOnlyDelegationRequest,
    packet_sha256: &Sha256Hex,
) -> Sha256Hex {
    let mut hasher = Sha256::new();
    hasher.update(
        serde_json::to_vec(request).expect("SuppliedOnlyDelegationRequest serializes"),
    );
    hasher.update(b"\0");
    hasher.update(packet_sha256.as_str().as_bytes());
    Sha256Hex::new(hex::encode(hasher.finalize())).expect("sha256 hex is valid")
}
