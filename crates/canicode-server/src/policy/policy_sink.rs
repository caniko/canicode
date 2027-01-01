#![forbid(unsafe_code)]

//! Policy outcome, escalation, hook audit, and side-effect-free capability evaluation sink
//! implementing [`PolicySinkTrait`].

use std::sync::Arc;

use async_trait::async_trait;
use canicode_protocol::p5::{
    CAPABILITY_DECISION_VERSION_V1, CapabilityDecision, CapabilityEligibility, CapabilityExposure,
    CapabilityFreshness, CapabilityReadiness, PolicyCapabilityEvaluationRequest,
};
use canicode_protocol::primitives::StrictNonEmptyString;
use rusqlite::{OptionalExtension, params};

use crate::policy::core_ledger::{CoreLedger, LedgerTxError};
use crate::traits::{
    McpFamilyReadiness, PolicyEscalationRecord, PolicyHookAuditRecord, PolicyOutcomeRecord,
    PolicySinkTrait, TraitError,
};
fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Maps an operation slug (e.g. `preview_snapshot`, `pull_request_merge`, `mcp:fleetix:show`)
/// to its MCP family name for readiness lookup.
pub fn operation_to_mcp_family(operation: &str) -> Option<&str> {
    if let Some(rest) = operation
        .strip_prefix("mcp:")
        .or_else(|| operation.strip_prefix("external:"))
    {
        return rest.split(':').next().filter(|s| !s.is_empty());
    }
    if operation.starts_with("preview_") {
        Some("preview")
    } else if operation.starts_with("t3_preview_") {
        Some("previewControls")
    } else if operation.starts_with("device_") {
        Some("device")
    } else if operation.starts_with("t3_project_")
        || operation == "t3_thread_launch"
        || operation == "t3_paperclip_thread_launch"
        || operation == "t3_thread_import"
    {
        Some("project")
    } else if operation.starts_with("t3_environment_") || operation.starts_with("t3_mcp_server") {
        Some("environment")
    } else if operation.starts_with("t3_worktree_") {
        Some("worktree")
    } else if operation.contains("pull_request") || operation.starts_with("ci_") {
        Some("pullRequests")
    } else if operation.contains("issue") {
        Some("issues")
    } else if operation.starts_with("t3_operator_request") {
        Some("operatorRequest")
    } else if operation.starts_with("t3_attachment_") || operation == "t3_thread_send_attachments" {
        Some("attachment")
    } else if operation == "t3_workflow" {
        Some("workflow")
    } else if operation == "t3_feedback" {
        Some("feedback")
    } else if operation.starts_with("t3_theme_") {
        Some("theme")
    } else if operation.starts_with("evidence_") {
        Some("evidence")
    } else if operation.starts_with("html_") {
        Some("html")
    } else if operation == "send_to_user" {
        Some("message")
    } else if operation.starts_with("t3_thread_")
        || operation == "t3_queue"
        || operation == "t3_pending_request"
        || operation == "run_scheduled_task_now"
        || operation == "t3_submit_output"
    {
        Some("thread")
    } else if matches!(
        operation,
        "orchestrator_capabilities"
            | "delegate_task"
            | "task_status"
            | "task_cancel"
            | "t3_workflow_stop"
            | "t3_background_wait"
            | "schedule_task"
            | "list_scheduled_tasks"
            | "delete_scheduled_task"
            | "request_secret"
            | "create_threads"
    ) {
        Some("orchestrator")
    } else {
        None
    }
}

#[derive(Clone)]
pub struct PolicySink {
    ledger: CoreLedger,
    family_readiness: Option<Arc<dyn McpFamilyReadiness>>,
}

impl PolicySink {
    pub fn new(ledger: CoreLedger) -> Self {
        Self {
            ledger,
            family_readiness: None,
        }
    }

    pub fn from_storage(storage: crate::storage::Storage) -> Self {
        Self::new(CoreLedger::new(storage))
    }

    pub fn with_family_readiness(
        mut self,
        readiness: Arc<dyn McpFamilyReadiness>,
    ) -> Self {
        self.family_readiness = Some(readiness);
        self
    }

    pub fn ledger(&self) -> &CoreLedger {
        &self.ledger
    }
}

#[async_trait]
impl PolicySinkTrait for PolicySink {
    async fn record_outcome(&self, outcome: PolicyOutcomeRecord) -> Result<(), TraitError> {
        if !matches!(
            outcome.outcome.as_str(),
            "ok" | "capability_fail" | "infra_fail" | "thrash" | "regressed" | "cancelled" | "blocked"
        ) {
            return Err(TraitError::InvalidArgument(format!(
                "invalid policy outcome '{}'",
                outcome.outcome
            )));
        }
        match outcome.cost_kind.as_str() {
            "unknown" if outcome.total_cost_usd_micros.is_some() => {
                return Err(TraitError::InvalidArgument(
                    "unknown cost_kind requires total_cost_usd_micros = None".to_string(),
                ));
            }
            "billed_actual" | "computed_from_usage" | "estimated"
                if outcome.total_cost_usd_micros.is_none() =>
            {
                return Err(TraitError::InvalidArgument(format!(
                    "cost_kind '{}' requires total_cost_usd_micros",
                    outcome.cost_kind
                )));
            }
            "unknown" | "billed_actual" | "computed_from_usage" | "estimated" => {}
            other => {
                return Err(TraitError::InvalidArgument(format!(
                    "invalid cost_kind '{other}'"
                )));
            }
        }

        self.ledger
            .storage()
            .write_tx(move |tx| -> Result<(), LedgerTxError> {
                let existing: Option<(
                    String,
                    String,
                    String,
                    String,
                    String,
                    String,
                    String,
                    Option<String>,
                    Option<String>,
                    String,
                    Option<i64>,
                    String,
                    String,
                )> = tx
                    .query_row(
                        "SELECT task_id, objective_id, work_item_id, pack_id, pack_version, model_route, \
                         outcome, baseline_revision_id, candidate_revision_id, evidence_ref, \
                         total_cost_usd_micros, cost_kind, created_at \
                         FROM policy_outcome WHERE outcome_id = ?1",
                        params![outcome.outcome_id],
                        |r| {
                            Ok((
                                r.get(0)?,
                                r.get(1)?,
                                r.get(2)?,
                                r.get(3)?,
                                r.get(4)?,
                                r.get(5)?,
                                r.get(6)?,
                                r.get(7)?,
                                r.get(8)?,
                                r.get(9)?,
                                r.get(10)?,
                                r.get(11)?,
                                r.get(12)?,
                            ))
                        },
                    )
                    .optional()?;
                if let Some((
                    tid,
                    oid,
                    wid,
                    pid,
                    pver,
                    route,
                    saved_outcome,
                    base_rev,
                    cand_rev,
                    saved_ref,
                    cost,
                    cost_kind,
                    created_at,
                )) = existing
                {
                    if tid != outcome.task_id
                        || oid != outcome.objective_id
                        || wid != outcome.work_item_id
                        || pid != outcome.pack_id
                        || pver != outcome.pack_version
                        || route != outcome.model_route
                        || saved_outcome != outcome.outcome
                        || base_rev != outcome.baseline_revision_id
                        || cand_rev != outcome.candidate_revision_id
                        || saved_ref != outcome.evidence_ref
                        || cost != outcome.total_cost_usd_micros
                        || cost_kind != outcome.cost_kind
                        || created_at != outcome.created_at
                    {
                        return Err(TraitError::Conflict("IDEMPOTENCY_CONFLICT".to_string()).into());
                    }
                    return Ok(());
                }
                tx.execute(
                    "INSERT INTO policy_outcome(outcome_id, task_id, objective_id, work_item_id, pack_id, \
                     pack_version, model_route, outcome, baseline_revision_id, candidate_revision_id, \
                     evidence_ref, total_cost_usd_micros, cost_kind, created_at) \
                     VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
                    params![
                        outcome.outcome_id,
                        outcome.task_id,
                        outcome.objective_id,
                        outcome.work_item_id,
                        outcome.pack_id,
                        outcome.pack_version,
                        outcome.model_route,
                        outcome.outcome,
                        outcome.baseline_revision_id,
                        outcome.candidate_revision_id,
                        outcome.evidence_ref,
                        outcome.total_cost_usd_micros,
                        outcome.cost_kind,
                        outcome.created_at
                    ],
                )?;
                Ok(())
            })
            .await
            .map_err(LedgerTxError::into_trait_error)
    }

    async fn record_escalation(
        &self,
        esc: PolicyEscalationRecord,
    ) -> Result<(), TraitError> {
        if esc.replacement_task_id.as_deref() == Some(esc.source_task_id.as_str()) {
            return Err(TraitError::InvalidArgument(
                "replacement_task_id cannot equal source_task_id".to_string(),
            ));
        }
        if !matches!(
            esc.failure_class.as_str(),
            "capability_failure" | "logic_failure" | "new_verification_failure"
        ) {
            return Err(TraitError::InvalidArgument(format!(
                "invalid failure_class '{}'",
                esc.failure_class
            )));
        }
        if !matches!(
            esc.state.as_str(),
            "reserved" | "launching" | "running" | "completed" | "blocked" | "cancelled"
        ) {
            return Err(TraitError::InvalidArgument(format!(
                "invalid escalation state '{}'",
                esc.state
            )));
        }

        self.ledger
            .storage()
            .write_tx(move |tx| -> Result<(), LedgerTxError> {
                let existing_esc: Option<(
                    String,
                    String,
                    String,
                    String,
                    String,
                    String,
                    String,
                    String,
                )> = tx
                    .query_row(
                        "SELECT action_key, source_task_id, work_item_id, failure_class, \
                         baseline_evidence_ref, failure_evidence_ref, diff_ref, log_ref \
                         FROM policy_escalation WHERE escalation_id = ?1",
                        params![esc.escalation_id],
                        |r| {
                            Ok((
                                r.get(0)?,
                                r.get(1)?,
                                r.get(2)?,
                                r.get(3)?,
                                r.get(4)?,
                                r.get(5)?,
                                r.get(6)?,
                                r.get(7)?,
                            ))
                        },
                    )
                    .optional()?;
                if let Some((akey, src, wid, fclass, base_ev, fail_ev, diff_r, log_r)) = existing_esc
                {
                    if akey != esc.action_key
                        || src != esc.source_task_id
                        || wid != esc.work_item_id
                        || fclass != esc.failure_class
                        || base_ev != esc.baseline_evidence_ref
                        || fail_ev != esc.failure_evidence_ref
                        || diff_r != esc.diff_ref
                        || log_r != esc.log_ref
                    {
                        return Err(TraitError::Conflict("IDEMPOTENCY_CONFLICT".to_string()).into());
                    }
                    tx.execute(
                        "UPDATE policy_escalation SET state = ?2, replacement_task_id = ?3 \
                         WHERE escalation_id = ?1",
                        params![esc.escalation_id, esc.state, esc.replacement_task_id],
                    )?;
                    return Ok(());
                }
                tx.execute(
                    "INSERT INTO policy_escalation(escalation_id, action_key, source_task_id, replacement_task_id, \
                     work_item_id, failure_class, baseline_evidence_ref, failure_evidence_ref, diff_ref, log_ref, state) \
                     VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                    params![
                        esc.escalation_id,
                        esc.action_key,
                        esc.source_task_id,
                        esc.replacement_task_id,
                        esc.work_item_id,
                        esc.failure_class,
                        esc.baseline_evidence_ref,
                        esc.failure_evidence_ref,
                        esc.diff_ref,
                        esc.log_ref,
                        esc.state
                    ],
                )?;
                Ok(())
            })
            .await
            .map_err(LedgerTxError::into_trait_error)
    }

    async fn record_hook_audit(&self, audit: PolicyHookAuditRecord) -> Result<(), TraitError> {
        if !is_sha256_hex(&audit.request_sha256) {
            return Err(TraitError::InvalidArgument(
                "request_sha256 must be 64 lowercase hex characters".to_string(),
            ));
        }
        if !matches!(
            audit.hook_name.as_str(),
            "before_delegate_task"
                | "on_turn_completed"
                | "on_verification_result"
                | "before_thread_settle"
        ) {
            return Err(TraitError::InvalidArgument(format!(
                "invalid hook_name '{}'",
                audit.hook_name
            )));
        }
        if !matches!(
            audit.implementation_kind.as_str(),
            "declarative" | "builtin" | "stdio_rpc"
        ) {
            return Err(TraitError::InvalidArgument(format!(
                "invalid implementation_kind '{}'",
                audit.implementation_kind
            )));
        }
        if !matches!(
            audit.decision_kind.as_str(),
            "allow" | "rewrite" | "deny" | "ack" | "follow_up" | "block" | "error"
        ) {
            return Err(TraitError::InvalidArgument(format!(
                "invalid decision_kind '{}'",
                audit.decision_kind
            )));
        }

        self.ledger
            .storage()
            .write_tx(move |tx| -> Result<(), LedgerTxError> {
                let existing_call: Option<(
                    String,
                    String,
                    String,
                    String,
                    String,
                    String,
                    String,
                    String,
                    String,
                    Option<i64>,
                    String,
                )> = tx
                    .query_row(
                        "SELECT hook_audit_id, event_id, hook_name, implementation_id, \
                         implementation_kind, policy_version, request_sha256, decision_kind, \
                         decision_ref, duration_ms, created_at \
                         FROM core_hook_audit WHERE hook_call_id = ?1",
                        params![audit.hook_call_id],
                        |r| {
                            Ok((
                                r.get(0)?,
                                r.get(1)?,
                                r.get(2)?,
                                r.get(3)?,
                                r.get(4)?,
                                r.get(5)?,
                                r.get(6)?,
                                r.get(7)?,
                                r.get(8)?,
                                r.get(9)?,
                                r.get(10)?,
                            ))
                        },
                    )
                    .optional()?;
                if let Some((
                    aid,
                    ev_id,
                    hname,
                    impl_id,
                    impl_kind,
                    pver,
                    req_sha,
                    dkind,
                    dref,
                    dur,
                    created_at,
                )) = existing_call
                {
                    if aid != audit.hook_audit_id
                        || ev_id != audit.event_id
                        || hname != audit.hook_name
                        || impl_id != audit.implementation_id
                        || impl_kind != audit.implementation_kind
                        || pver != audit.policy_version
                        || req_sha != audit.request_sha256
                        || dkind != audit.decision_kind
                        || dref != audit.decision_ref
                        || dur != audit.duration_ms
                        || created_at != audit.created_at
                    {
                        return Err(TraitError::Conflict("IDEMPOTENCY_CONFLICT".to_string()).into());
                    }
                    return Ok(());
                }
                let existing_audit_id: Option<String> = tx
                    .query_row(
                        "SELECT hook_call_id FROM core_hook_audit WHERE hook_audit_id = ?1",
                        params![audit.hook_audit_id],
                        |r| r.get(0),
                    )
                    .optional()?;
                if existing_audit_id.is_some() {
                    return Err(TraitError::Conflict("IDEMPOTENCY_CONFLICT".to_string()).into());
                }
                tx.execute(
                    "INSERT INTO core_hook_audit(hook_audit_id, hook_call_id, event_id, hook_name, \
                     implementation_id, implementation_kind, policy_version, request_sha256, \
                     decision_kind, decision_ref, duration_ms, created_at) \
                     VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                    params![
                        audit.hook_audit_id,
                        audit.hook_call_id,
                        audit.event_id,
                        audit.hook_name,
                        audit.implementation_id,
                        audit.implementation_kind,
                        audit.policy_version,
                        audit.request_sha256,
                        audit.decision_kind,
                        audit.decision_ref,
                        audit.duration_ms,
                        audit.created_at
                    ],
                )?;
                Ok(())
            })
            .await
            .map_err(LedgerTxError::into_trait_error)
    }

    async fn evaluate_capability(
        &self,
        request: PolicyCapabilityEvaluationRequest,
    ) -> Result<CapabilityDecision, TraitError> {
        let Some(readiness) = &self.family_readiness else {
            return Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation: request.operation,
                exposure: CapabilityExposure::Unknown,
                eligibility: CapabilityEligibility::Unknown,
                readiness: CapabilityReadiness::Unknown,
                reason: StrictNonEmptyString::new(
                    "No MCP family readiness probe is registered for this policy sink.",
                )
                .ok(),
                next_action: StrictNonEmptyString::new(
                    "Attach an McpFamilyReadiness implementation before dispatching.",
                )
                .ok(),
                freshness: CapabilityFreshness::Unknown,
                scope: request.scope,
            });
        };

        let op_name = request.operation.as_str().to_string();
        let op_selector = format!("op:{op_name}");
        let family = operation_to_mcp_family(&op_name).map(ToOwned::to_owned);

        // Prefer operation-level readiness when the readiness evaluator returns a structured
        // `op-resolved:<readiness>:<exposure>:<op>` or `op-unknown:<op>` marker so unregistered
        // operations never fall back to coarse families and reason text never alters classification.
        let evaluated = match readiness.family_readiness(&op_selector).await {
            Ok(state) if state.family.starts_with("op-unknown:") => {
                return Ok(CapabilityDecision {
                    version: Some(CAPABILITY_DECISION_VERSION_V1),
                    operation: request.operation,
                    exposure: CapabilityExposure::Hidden,
                    eligibility: CapabilityEligibility::Ineligible,
                    readiness: CapabilityReadiness::Blocked,
                    reason: state
                        .reason
                        .and_then(|r| StrictNonEmptyString::new(r).ok())
                        .or_else(|| {
                            StrictNonEmptyString::new(format!(
                                "Operation '{op_name}' is not a registered MCP operation."
                            ))
                            .ok()
                        }),
                    next_action: None,
                    freshness: CapabilityFreshness::Fresh,
                    scope: request.scope,
                });
            }
            Ok(state) if state.family.starts_with("op-resolved:") => {
                let rest = state
                    .family
                    .strip_prefix("op-resolved:")
                    .unwrap_or_default();
                let mut parts = rest.splitn(3, ':');
                let r_tag = parts.next().unwrap_or("unknown");
                let e_tag = parts.next().unwrap_or("unknown");
                let readiness_val = match r_tag {
                    "ready" => CapabilityReadiness::Ready,
                    "blocked" => CapabilityReadiness::Blocked,
                    _ => CapabilityReadiness::Unknown,
                };
                let exposure_val = match e_tag {
                    "exposed" => CapabilityExposure::Exposed,
                    "hidden" => CapabilityExposure::Hidden,
                    "disabled" => CapabilityExposure::Disabled,
                    _ => CapabilityExposure::Unknown,
                };
                let eligibility_val = match readiness_val {
                    CapabilityReadiness::Ready => CapabilityEligibility::Eligible,
                    CapabilityReadiness::Blocked => CapabilityEligibility::Ineligible,
                    CapabilityReadiness::Unknown => CapabilityEligibility::Unknown,
                };
                let freshness_val = if readiness_val == CapabilityReadiness::Unknown {
                    CapabilityFreshness::Unknown
                } else {
                    CapabilityFreshness::Fresh
                };
                let label = family.unwrap_or_else(|| op_name.clone());
                let next_action = if readiness_val == CapabilityReadiness::Ready
                    || exposure_val == CapabilityExposure::Hidden
                {
                    None
                } else {
                    StrictNonEmptyString::new(format!(
                        "Verify configuration, permissions, and connectivity for '{label}'."
                    ))
                    .ok()
                };
                return Ok(CapabilityDecision {
                    version: Some(CAPABILITY_DECISION_VERSION_V1),
                    operation: request.operation,
                    exposure: exposure_val,
                    eligibility: eligibility_val,
                    readiness: readiness_val,
                    reason: state.reason.and_then(|r| StrictNonEmptyString::new(r).ok()),
                    next_action,
                    freshness: freshness_val,
                    scope: request.scope,
                });
            }
            Ok(_) | Err(TraitError::NotFound(_)) => {
                let Some(fam) = family else {
                    return Ok(CapabilityDecision {
                        version: Some(CAPABILITY_DECISION_VERSION_V1),
                        operation: request.operation,
                        exposure: CapabilityExposure::Unknown,
                        eligibility: CapabilityEligibility::Unknown,
                        readiness: CapabilityReadiness::Unknown,
                        reason: StrictNonEmptyString::new(
                            "Operation does not map to a known MCP capability family.",
                        )
                        .ok(),
                        next_action: None,
                        freshness: CapabilityFreshness::Unknown,
                        scope: request.scope,
                    });
                };
                readiness
                    .family_readiness(&fam)
                    .await
                    .map(|state| (fam, state))
            }
            Err(other) => Err(other),
        };

        match evaluated {
            Ok((label, state)) => {
                // If a coarse family-only probe reports `ready: true` with a partial-permission
                // reason on issues/pullRequests, enforce the operation's specific permission axis.
                let missing_specific_perm = if state.ready
                    && let Some(req_perm) = required_issue_pr_permission_label(&op_name)
                    && let Some(reason) = state.reason.as_deref()
                    && let Some(missing_part) = reason.split("Missing permissions").nth(1)
                {
                    missing_part
                        .split(|c: char| !c.is_ascii_alphabetic())
                        .any(|tok| tok == req_perm)
                } else {
                    false
                };

                if state.ready && !missing_specific_perm {
                    return Ok(CapabilityDecision {
                        version: Some(CAPABILITY_DECISION_VERSION_V1),
                        operation: request.operation,
                        exposure: CapabilityExposure::Exposed,
                        eligibility: CapabilityEligibility::Eligible,
                        readiness: CapabilityReadiness::Ready,
                        reason: None,
                        next_action: None,
                        freshness: CapabilityFreshness::Fresh,
                        scope: request.scope,
                    });
                }

                let lower_reason = state
                    .reason
                    .as_deref()
                    .map(str::to_ascii_lowercase)
                    .unwrap_or_default();
                let is_hidden_tool = lower_reason.contains("not in its known tool list");
                let is_unknown = !missing_specific_perm
                    && !is_hidden_tool
                    && (lower_reason.contains("unknown") || lower_reason.contains("unprobed"));
                let reason_text = if missing_specific_perm {
                    let req_perm = required_issue_pr_permission_label(&op_name).unwrap_or("required");
                    format!("Operation '{op_name}' requires missing '{req_perm}' permission in '{label}'.")
                } else {
                    state
                        .reason
                        .unwrap_or_else(|| format!("MCP family '{label}' is not ready."))
                };
                Ok(CapabilityDecision {
                    version: Some(CAPABILITY_DECISION_VERSION_V1),
                    operation: request.operation,
                    exposure: if is_hidden_tool {
                        CapabilityExposure::Hidden
                    } else if state.configured_servers > 0 {
                        CapabilityExposure::Exposed
                    } else {
                        CapabilityExposure::Disabled
                    },
                    eligibility: if is_unknown {
                        CapabilityEligibility::Unknown
                    } else {
                        CapabilityEligibility::Ineligible
                    },
                    readiness: if is_unknown {
                        CapabilityReadiness::Unknown
                    } else {
                        CapabilityReadiness::Blocked
                    },
                    reason: StrictNonEmptyString::new(reason_text).ok(),
                    next_action: StrictNonEmptyString::new(format!(
                        "Verify configuration, permissions, and connectivity for '{label}'."
                    ))
                    .ok(),
                    freshness: if is_unknown {
                        CapabilityFreshness::Unknown
                    } else {
                        CapabilityFreshness::Fresh
                    },
                    scope: request.scope,
                })
            }
            Err(_) => Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation: request.operation,
                exposure: CapabilityExposure::Unknown,
                eligibility: CapabilityEligibility::Unknown,
                readiness: CapabilityReadiness::Unknown,
                reason: StrictNonEmptyString::new(format!(
                    "MCP capability readiness for '{op_name}' could not be determined."
                ))
                .ok(),
                next_action: None,
                freshness: CapabilityFreshness::Unknown,
                scope: request.scope,
            }),
        }
    }
}

fn required_issue_pr_permission_label(op_name: &str) -> Option<&'static str> {
    match op_name {
        "pull_request_list"
        | "pull_request_read"
        | "ci_logs"
        | "read_pull_request_guide"
        | "list_issues"
        | "read_issue" => Some("read"),
        "pull_request_create"
        | "pull_request_update"
        | "pull_request_respond"
        | "pull_request_review"
        | "pull_request_merge"
        | "ci_rerun"
        | "write_pull_request_guides"
        | "create_issue"
        | "comment_on_issue"
        | "set_issue_state" => Some("write"),
        "link_pull_request"
        | "link_pull_requests"
        | "unlink_pull_request"
        | "unlink_pull_requests"
        | "list_thread_pull_requests"
        | "link_issue"
        | "unlink_issue"
        | "list_thread_issues" => Some("link"),
        "watch_pull_request" | "unwatch_pull_request" => Some("watch"),
        _ => None,
    }
}
