#![forbid(unsafe_code)]

//! SQLite persistence for P5 invocations (`canicode_invocations`) and execution evidence
//! (`canicode_execution_evidence`) over [`Storage`].
//!
//! Enforces:
//! - Server-side derivation of `(environment_id, project_id, scope_kind, scope_id, request_id)`
//!   with canonical JSON `encode_run_node_scope_id` for `run_node` scopes
//! - Strict CAS transitions `pending (reserved) -> starting -> running -> terminal`
//! - Single atomic commit of terminal state + `completed_at` + one of the 6 `ExecutionOutcome`s
//! - Missing or conflicting `observedTarget` is NEVER `verified_complete`
//! - Reboot reconciliation settles uncertain dispatches without ever relaunching workers

use canicode_protocol::p5::{
    BoundTargetV1, CanicodeInvocationRecord, EVIDENCE_VERSION_V1, ExecutionBinding,
    ExecutionEvidenceRecord, ExecutionEvidenceState, ExecutionOutcome, INVOCATION_VERSION_V1,
    InvocationScopeKind, ObservedTargetV1, RequestedTargetV1, encode_run_node_scope_id,
};
use canicode_protocol::primitives::{
    EnvironmentId, ExecutionRunId, IsoDateTime, PlanThreadId, PositiveInt, ProjectId, Sha256Hex,
    StrictNonEmptyString, StrictSingleLineId, ThreadId,
};
use rusqlite::{OptionalExtension, params};
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::storage::{Storage, StorageError};

#[derive(Debug, Error)]
pub enum EvidenceRepoError {
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid record: {0}")]
    Invalid(String),
    #[error("request conflict: {0}")]
    RequestConflict(String),
    #[error("state transition conflict: expected {expected}, actual {actual}")]
    StateConflict { expected: String, actual: String },
    #[error("not found: {0}")]
    NotFound(String),
    #[error("unverified completion cannot be committed as verified_complete: {0}")]
    UnverifiedCompletion(String),
}

/// Strictly server-side invocation scope: either a parent thread or an execution-run node.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InvocationScope {
    Thread {
        parent_thread_id: StrictSingleLineId,
    },
    RunNode {
        run_id: ExecutionRunId,
        plan_thread_id: PlanThreadId,
    },
}

impl InvocationScope {
    pub fn derive_scope(&self) -> Result<(InvocationScopeKind, StrictSingleLineId), EvidenceRepoError> {
        match self {
            Self::Thread { parent_thread_id } => {
                Ok((InvocationScopeKind::Thread, parent_thread_id.clone()))
            }
            Self::RunNode {
                run_id,
                plan_thread_id,
            } => {
                let encoded = encode_run_node_scope_id(run_id.as_str(), plan_thread_id.as_str())
                    .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?;
                let scope_id = StrictSingleLineId::new(encoded)
                    .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?;
                Ok((InvocationScopeKind::RunNode, scope_id))
            }
        }
    }

    pub fn run_node_ids(&self) -> (Option<ExecutionRunId>, Option<PlanThreadId>) {
        match self {
            Self::Thread { .. } => (None, None),
            Self::RunNode {
                run_id,
                plan_thread_id,
            } => (Some(run_id.clone()), Some(plan_thread_id.clone())),
        }
    }
}

/// Server-derived idempotency key `(environment_id, project_id, scope_kind, scope_id, request_id)`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InvocationKey {
    pub environment_id: EnvironmentId,
    pub project_id: ProjectId,
    pub scope_kind: InvocationScopeKind,
    pub scope_id: StrictSingleLineId,
    pub request_id: StrictSingleLineId,
}

impl InvocationKey {
    pub fn derive_server_side(
        environment_id: EnvironmentId,
        project_id: ProjectId,
        scope: &InvocationScope,
        request_id: StrictSingleLineId,
    ) -> Result<Self, EvidenceRepoError> {
        let (scope_kind, scope_id) = scope.derive_scope()?;
        Ok(Self {
            environment_id,
            project_id,
            scope_kind,
            scope_id,
            request_id,
        })
    }

    /// Deterministic invocation identifier derived strictly from the 5-tuple server key.
    pub fn deterministic_invocation_id(&self) -> StrictSingleLineId {
        let mut hasher = Sha256::new();
        hasher.update(self.environment_id.as_str().as_bytes());
        hasher.update(b"\0");
        hasher.update(self.project_id.as_str().as_bytes());
        hasher.update(b"\0");
        hasher.update(scope_kind_str(self.scope_kind).as_bytes());
        hasher.update(b"\0");
        hasher.update(self.scope_id.as_str().as_bytes());
        hasher.update(b"\0");
        hasher.update(self.request_id.as_str().as_bytes());
        let hex = hex::encode(hasher.finalize());
        StrictSingleLineId::new(format!("inv-{}", &hex[..32]))
            .expect("hex-prefixed invocation ID is always a valid StrictSingleLineId")
    }
}

#[derive(Clone, Debug)]
pub struct ReserveInvocationInput {
    pub environment_id: EnvironmentId,
    pub project_id: ProjectId,
    pub scope: InvocationScope,
    pub request_id: StrictSingleLineId,
    pub request_hash: Sha256Hex,
    pub requested_target: RequestedTargetV1,
    pub created_at: IsoDateTime,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReservedAttempt {
    pub invocation: CanicodeInvocationRecord,
    pub evidence: ExecutionEvidenceRecord,
    pub replayed: bool,
}

#[derive(Clone, Debug)]
pub struct StartingTransitionInput {
    pub invocation_id: StrictSingleLineId,
    pub attempt: PositiveInt,
    pub child_thread_id: ThreadId,
    pub binding: ExecutionBinding,
    pub bound_target: BoundTargetV1,
    pub packet_sha256: Option<Sha256Hex>,
    pub updated_at: IsoDateTime,
}

#[derive(Clone, Debug)]
pub struct TerminalCommitInput {
    pub invocation_id: StrictSingleLineId,
    pub attempt: PositiveInt,
    pub allowed_from_states: Vec<ExecutionEvidenceState>,
    pub observed_target: Option<ObservedTargetV1>,
    pub captured_packet_sha256: Option<Sha256Hex>,
    pub outcome: ExecutionOutcome,
    pub reason: Option<StrictNonEmptyString>,
    pub completed_at: IsoDateTime,
}

#[derive(Clone, Debug)]
pub struct CompletionVerificationInput {
    pub invocation_id: StrictSingleLineId,
    pub attempt: PositiveInt,
    pub observed_target: Option<ObservedTargetV1>,
    pub captured_packet_sha256: Option<Sha256Hex>,
    pub completed_at: IsoDateTime,
}

/// Validates that `observed_target` matches `bound_target` and (for `supplied_only` bindings)
/// that the captured inference packet SHA-256 matches `binding.packet_sha256`.
///
/// Missing or conflicting `observedTarget` is NEVER eligible for `verified_complete`.
pub fn verify_completion_evidence(
    bound_target: Option<&BoundTargetV1>,
    observed_target: Option<&ObservedTargetV1>,
    binding: Option<&ExecutionBinding>,
    recorded_packet_sha256: Option<&Sha256Hex>,
    captured_packet_sha256: Option<&Sha256Hex>,
) -> Result<(), String> {
    let Some(bound) = bound_target else {
        return Err("missing boundTarget; completion cannot be verified".to_owned());
    };
    let Some(observed) = observed_target else {
        return Err("missing observedTarget; completion cannot be verified".to_owned());
    };
    if observed.provider_instance_id.as_ref() != Some(&bound.provider_instance_id) {
        return Err("observedTarget.providerInstanceId conflicts with boundTarget".to_owned());
    }
    if observed.model.as_ref() != Some(&bound.model) {
        return Err("observedTarget.model conflicts with boundTarget".to_owned());
    }
    if let Some(bound_driver) = &bound.driver_kind
        && observed.driver_kind.as_ref() != Some(bound_driver)
    {
        return Err("observedTarget.driverKind conflicts with boundTarget".to_owned());
    }
    if let Some(bound_effort) = bound.effort
        && observed.effort != Some(bound_effort)
    {
        return Err("observedTarget.effort conflicts with boundTarget".to_owned());
    }
    if let Some(ExecutionBinding::SuppliedOnly { packet_sha256, .. }) = binding {
        if recorded_packet_sha256 != Some(packet_sha256) {
            return Err("persisted packetSha256 does not match supplied_only binding".to_owned());
        }
        if captured_packet_sha256 != Some(packet_sha256) {
            return Err(
                "controlled inference capture SHA-256 missing or mismatched for supplied_only"
                    .to_owned(),
            );
        }
    }
    Ok(())
}

/// Persistent SQLite repository for `canicode_invocations` and `canicode_execution_evidence`.
#[derive(Clone)]
pub struct InvocationRepository {
    storage: Storage,
}

impl InvocationRepository {
    pub fn new(storage: Storage) -> Self {
        Self { storage }
    }

    pub fn storage(&self) -> &Storage {
        &self.storage
    }

    /// Atomically reserves an invocation (deriving its key strictly server-side) and creates
    /// attempt 1 in `pending` (reserved) state. Replaying the exact same `(key, request_hash)`
    /// returns the existing invocation + latest attempt without mutating state.
    pub async fn reserve_invocation(
        &self,
        input: ReserveInvocationInput,
    ) -> Result<ReservedAttempt, EvidenceRepoError> {
        let key = InvocationKey::derive_server_side(
            input.environment_id.clone(),
            input.project_id.clone(),
            &input.scope,
            input.request_id.clone(),
        )?;
        let invocation_id = key.deterministic_invocation_id();
        let (run_id, plan_thread_id) = input.scope.run_node_ids();
        let requested_target_json = serde_json::to_string(&input.requested_target)?;

        self.storage
            .write_tx(move |tx| {
                let inserted = tx
                    .query_row(
                        "INSERT INTO canicode_invocations (
                            invocation_id, version, environment_id, project_id, scope_kind,
                            scope_id, request_id, request_hash, requested_target_json, created_at
                        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                        ON CONFLICT DO NOTHING
                        RETURNING invocation_id",
                        params![
                            invocation_id.as_str(),
                            INVOCATION_VERSION_V1 as i64,
                            key.environment_id.as_str(),
                            key.project_id.as_str(),
                            scope_kind_str(key.scope_kind),
                            key.scope_id.as_str(),
                            key.request_id.as_str(),
                            input.request_hash.as_str(),
                            requested_target_json,
                            input.created_at.as_str(),
                        ],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()?;

                if inserted.is_none() {
                    let existing = load_invocation_by_key(tx, &key)?.ok_or_else(|| {
                        EvidenceRepoError::RequestConflict(
                            "invocation_id collision without matching server-derived key".to_owned(),
                        )
                    })?;
                    if existing.request_hash != input.request_hash {
                        return Err(EvidenceRepoError::RequestConflict(
                            "idempotency request_hash mismatch for invocation key".to_owned(),
                        ));
                    }
                    let latest = load_latest_evidence(tx, existing.invocation_id.as_str())?
                        .ok_or_else(|| {
                            EvidenceRepoError::Invalid(
                                "existing invocation missing attempt evidence".to_owned(),
                            )
                        })?;
                    return Ok(ReservedAttempt {
                        invocation: existing,
                        evidence: latest,
                        replayed: true,
                    });
                }

                let attempt = PositiveInt::new(1).expect("1 is positive");
                let evidence = ExecutionEvidenceRecord {
                    invocation_id: invocation_id.clone(),
                    attempt,
                    version: EVIDENCE_VERSION_V1,
                    run_id,
                    plan_thread_id,
                    child_thread_id: None,
                    binding: None,
                    bound_target: None,
                    observed_target: None,
                    packet_sha256: None,
                    state: ExecutionEvidenceState::Pending,
                    outcome: None,
                    reason: None,
                    created_at: input.created_at.clone(),
                    updated_at: input.created_at.clone(),
                    completed_at: None,
                };
                evidence
                    .validate()
                    .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?;

                tx.execute(
                    "INSERT INTO canicode_execution_evidence (
                        invocation_id, attempt, version, run_id, plan_thread_id, child_thread_id,
                        binding_json, bound_target_json, observed_target_json, packet_sha256,
                        state, outcome, reason, created_at, updated_at, completed_at
                    ) VALUES (
                        ?1, ?2, ?3, ?4, ?5, NULL, NULL, NULL, NULL, NULL,
                        ?6, NULL, NULL, ?7, ?7, NULL
                    )",
                    params![
                        evidence.invocation_id.as_str(),
                        evidence.attempt.get() as i64,
                        evidence.version as i64,
                        evidence.run_id.as_ref().map(|v| v.as_str()),
                        evidence.plan_thread_id.as_ref().map(|v| v.as_str()),
                        state_str(evidence.state),
                        evidence.created_at.as_str(),
                    ],
                )?;

                let invocation = CanicodeInvocationRecord {
                    invocation_id,
                    version: INVOCATION_VERSION_V1,
                    environment_id: key.environment_id,
                    project_id: key.project_id,
                    scope_kind: key.scope_kind,
                    scope_id: key.scope_id,
                    request_id: key.request_id,
                    request_hash: input.request_hash,
                    requested_target: input.requested_target,
                    created_at: input.created_at,
                };

                Ok(ReservedAttempt {
                    invocation,
                    evidence,
                    replayed: false,
                })
            })
            .await
    }

    /// CAS transition: `pending (reserved) -> starting`, attaching bound target, binding,
    /// child thread identity, and optional `packet_sha256`.
    pub async fn transition_to_starting(
        &self,
        input: StartingTransitionInput,
    ) -> Result<ExecutionEvidenceRecord, EvidenceRepoError> {
        input
            .binding
            .validate()
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?;
        let binding_json = serde_json::to_string(&input.binding)?;
        let bound_target_json = serde_json::to_string(&input.bound_target)?;

        self.storage
            .write_tx(move |tx| {
                let mut current =
                    load_evidence(tx, input.invocation_id.as_str(), input.attempt.get())?
                        .ok_or_else(|| {
                            EvidenceRepoError::NotFound(format!(
                                "{}:{}",
                                input.invocation_id.as_str(),
                                input.attempt.get()
                            ))
                        })?;
                if current.state != ExecutionEvidenceState::Pending {
                    return Err(EvidenceRepoError::StateConflict {
                        expected: state_str(ExecutionEvidenceState::Pending).to_owned(),
                        actual: state_str(current.state).to_owned(),
                    });
                }

                current.child_thread_id = Some(input.child_thread_id.clone());
                current.binding = Some(input.binding);
                current.bound_target = Some(input.bound_target);
                current.packet_sha256 = input.packet_sha256.clone();
                current.state = ExecutionEvidenceState::Starting;
                current.updated_at = input.updated_at.clone();
                current
                    .validate()
                    .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?;

                let changed = tx.execute(
                    "UPDATE canicode_execution_evidence
                     SET child_thread_id = ?1, binding_json = ?2, bound_target_json = ?3,
                         packet_sha256 = ?4, state = 'starting', updated_at = ?5
                     WHERE invocation_id = ?6 AND attempt = ?7 AND state = 'pending'",
                    params![
                        input.child_thread_id.as_str(),
                        binding_json,
                        bound_target_json,
                        input.packet_sha256.as_ref().map(|v| v.as_str()),
                        input.updated_at.as_str(),
                        input.invocation_id.as_str(),
                        input.attempt.get() as i64,
                    ],
                )?;
                if changed != 1 {
                    return Err(EvidenceRepoError::StateConflict {
                        expected: "pending".to_owned(),
                        actual: "concurrently modified".to_owned(),
                    });
                }
                Ok(current)
            })
            .await
    }

    /// CAS transition: `starting -> running`.
    pub async fn transition_to_running(
        &self,
        invocation_id: StrictSingleLineId,
        attempt: PositiveInt,
        updated_at: IsoDateTime,
    ) -> Result<ExecutionEvidenceRecord, EvidenceRepoError> {
        self.storage
            .write_tx(move |tx| {
                let mut current = load_evidence(tx, invocation_id.as_str(), attempt.get())?
                    .ok_or_else(|| {
                        EvidenceRepoError::NotFound(format!(
                            "{}:{}",
                            invocation_id.as_str(),
                            attempt.get()
                        ))
                    })?;
                if current.state != ExecutionEvidenceState::Starting {
                    return Err(EvidenceRepoError::StateConflict {
                        expected: state_str(ExecutionEvidenceState::Starting).to_owned(),
                        actual: state_str(current.state).to_owned(),
                    });
                }

                current.state = ExecutionEvidenceState::Running;
                current.updated_at = updated_at.clone();
                current
                    .validate()
                    .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?;

                let changed = tx.execute(
                    "UPDATE canicode_execution_evidence
                     SET state = 'running', updated_at = ?1
                     WHERE invocation_id = ?2 AND attempt = ?3 AND state = 'starting'",
                    params![
                        updated_at.as_str(),
                        invocation_id.as_str(),
                        attempt.get() as i64,
                    ],
                )?;
                if changed != 1 {
                    return Err(EvidenceRepoError::StateConflict {
                        expected: "starting".to_owned(),
                        actual: "concurrently modified".to_owned(),
                    });
                }
                Ok(current)
            })
            .await
    }

    /// Single atomic commit of `state = 'terminal'`, `completed_at`, `updated_at`,
    /// `observed_target_json`, `outcome`, and `reason`.
    ///
    /// Rejects `ExecutionOutcome::VerifiedComplete` if `observed_target` is missing or conflicts
    /// with `bound_target`, or if a `supplied_only` binding's capture SHA-256 does not match.
    pub async fn commit_terminal(
        &self,
        input: TerminalCommitInput,
    ) -> Result<ExecutionEvidenceRecord, EvidenceRepoError> {
        self.storage
            .write_tx(move |tx| {
                let mut current =
                    load_evidence(tx, input.invocation_id.as_str(), input.attempt.get())?
                        .ok_or_else(|| {
                            EvidenceRepoError::NotFound(format!(
                                "{}:{}",
                                input.invocation_id.as_str(),
                                input.attempt.get()
                            ))
                        })?;
                if input
                    .allowed_from_states
                    .contains(&ExecutionEvidenceState::Terminal)
                {
                    return Err(EvidenceRepoError::Invalid(
                        "terminal execution evidence is immutable and cannot be included in allowed_from_states".to_owned(),
                    ));
                }
                if current.state == ExecutionEvidenceState::Terminal {
                    return Err(EvidenceRepoError::StateConflict {
                        expected: "non-terminal".to_owned(),
                        actual: "terminal".to_owned(),
                    });
                }
                if !input.allowed_from_states.contains(&current.state) {
                    return Err(EvidenceRepoError::StateConflict {
                        expected: input
                            .allowed_from_states
                            .iter()
                            .map(|s| state_str(*s))
                            .collect::<Vec<_>>()
                            .join("|"),
                        actual: state_str(current.state).to_owned(),
                    });
                }
                if input.outcome == ExecutionOutcome::VerifiedComplete {
                    verify_completion_evidence(
                        current.bound_target.as_ref(),
                        input.observed_target.as_ref(),
                        current.binding.as_ref(),
                        current.packet_sha256.as_ref(),
                        input.captured_packet_sha256.as_ref(),
                    )
                    .map_err(EvidenceRepoError::UnverifiedCompletion)?;
                }

                let prev_state = state_str(current.state);
                let observed_json = input
                    .observed_target
                    .as_ref()
                    .map(serde_json::to_string)
                    .transpose()?;

                current.observed_target = input.observed_target;
                current.state = ExecutionEvidenceState::Terminal;
                current.outcome = Some(input.outcome);
                current.reason = input.reason.clone();
                current.updated_at = input.completed_at.clone();
                current.completed_at = Some(input.completed_at.clone());
                current
                    .validate()
                    .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?;

                let changed = tx.execute(
                    "UPDATE canicode_execution_evidence
                     SET observed_target_json = ?1, state = 'terminal', outcome = ?2,
                         reason = ?3, updated_at = ?4, completed_at = ?4
                     WHERE invocation_id = ?5 AND attempt = ?6 AND state = ?7 AND state != 'terminal'",
                    params![
                        observed_json,
                        input.outcome.as_str(),
                        input.reason.as_ref().map(|r| r.as_str()),
                        input.completed_at.as_str(),
                        input.invocation_id.as_str(),
                        input.attempt.get() as i64,
                        prev_state,
                    ],
                )?;
                if changed != 1 {
                    return Err(EvidenceRepoError::StateConflict {
                        expected: prev_state.to_owned(),
                        actual: "concurrently modified".to_owned(),
                    });
                }
                Ok(current)
            })
            .await
    }

    /// Atomically settles a completed running attempt into either `verified_complete` (only when
    /// `observed_target` matches `bound_target` and any `supplied_only` capture SHA-256 matches)
    /// or `unverified_complete` (when `observed_target` is missing/conflicting or capture fails).
    pub async fn settle_completed_attempt(
        &self,
        input: CompletionVerificationInput,
    ) -> Result<ExecutionEvidenceRecord, EvidenceRepoError> {
        let current = self
            .get_evidence(&input.invocation_id, input.attempt)
            .await?
            .ok_or_else(|| {
                EvidenceRepoError::NotFound(format!(
                    "{}:{}",
                    input.invocation_id.as_str(),
                    input.attempt.get()
                ))
            })?;
        let (outcome, reason) = match verify_completion_evidence(
            current.bound_target.as_ref(),
            input.observed_target.as_ref(),
            current.binding.as_ref(),
            current.packet_sha256.as_ref(),
            input.captured_packet_sha256.as_ref(),
        ) {
            Ok(()) => (ExecutionOutcome::VerifiedComplete, None),
            Err(mismatch) => (
                ExecutionOutcome::UnverifiedComplete,
                Some(
                    StrictNonEmptyString::new(mismatch)
                        .expect("non-empty verification mismatch reason"),
                ),
            ),
        };
        self.commit_terminal(TerminalCommitInput {
            invocation_id: input.invocation_id,
            attempt: input.attempt,
            allowed_from_states: vec![ExecutionEvidenceState::Running],
            observed_target: input.observed_target,
            captured_packet_sha256: input.captured_packet_sha256,
            outcome,
            reason,
            completed_at: input.completed_at,
        })
        .await
    }

    /// Reconciles all non-terminal (`pending`, `starting`, `running`) evidence rows on server
    /// reboot without EVER relaunching uncertain dispatches:
    /// - `pending` / `starting` -> `terminal` + `startup_failed`
    /// - `running` -> `terminal` + `execution_failed`
    pub async fn reconcile_uncertain_dispatches_on_reboot(
        &self,
        settled_at: IsoDateTime,
    ) -> Result<Vec<ExecutionEvidenceRecord>, EvidenceRepoError> {
        self.storage
            .write_tx(move |tx| {
                let mut stmt = tx.prepare(
                    "SELECT invocation_id, attempt, state
                     FROM canicode_execution_evidence
                     WHERE state IN ('pending', 'starting', 'running')
                     ORDER BY created_at ASC, invocation_id ASC, attempt ASC",
                )?;
                let rows: Vec<(String, i64, String)> = stmt
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                drop(stmt);

                let mut settled = Vec::with_capacity(rows.len());
                for (inv_id, attempt, prev_state) in rows {
                    let (outcome, reason_text) = match prev_state.as_str() {
                        "pending" | "starting" => (
                            ExecutionOutcome::StartupFailed,
                            "uncertain dispatch abandoned on reboot; automatic relaunch prohibited",
                        ),
                        "running" => (
                            ExecutionOutcome::ExecutionFailed,
                            "in-flight dispatch interrupted on reboot; automatic relaunch prohibited",
                        ),
                        other => {
                            return Err(EvidenceRepoError::Invalid(format!(
                                "unexpected non-terminal state '{other}'"
                            )));
                        }
                    };
                    let changed = tx.execute(
                        "UPDATE canicode_execution_evidence
                         SET state = 'terminal', outcome = ?1, reason = ?2,
                             updated_at = ?3, completed_at = ?3
                         WHERE invocation_id = ?4 AND attempt = ?5 AND state = ?6",
                        params![
                            outcome.as_str(),
                            reason_text,
                            settled_at.as_str(),
                            inv_id,
                            attempt,
                            prev_state,
                        ],
                    )?;
                    if changed == 1
                        && let Some(rec) = load_evidence(tx, &inv_id, attempt as u64)?
                    {
                        settled.push(rec);
                    }
                }
                Ok(settled)
            })
            .await
    }

    pub async fn get_invocation(
        &self,
        invocation_id: &StrictSingleLineId,
    ) -> Result<Option<CanicodeInvocationRecord>, EvidenceRepoError> {
        let id = invocation_id.as_str().to_owned();
        self.storage
            .read(move |conn| load_invocation_by_id(conn, &id))
            .await
    }

    pub async fn get_evidence(
        &self,
        invocation_id: &StrictSingleLineId,
        attempt: PositiveInt,
    ) -> Result<Option<ExecutionEvidenceRecord>, EvidenceRepoError> {
        let id = invocation_id.as_str().to_owned();
        let attempt_num = attempt.get();
        self.storage
            .read(move |conn| load_evidence(conn, &id, attempt_num))
            .await
    }

    pub async fn count_invocations_and_evidence(&self) -> Result<(u64, u64), EvidenceRepoError> {
        self.storage
            .read(|conn| {
                let inv: i64 =
                    conn.query_row("SELECT COUNT(*) FROM canicode_invocations", [], |r| {
                        r.get(0)
                    })?;
                let ev: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM canicode_execution_evidence",
                    [],
                    |r| r.get(0),
                )?;
                Ok((inv as u64, ev as u64))
            })
            .await
    }
}

fn scope_kind_str(kind: InvocationScopeKind) -> &'static str {
    match kind {
        InvocationScopeKind::Thread => "thread",
        InvocationScopeKind::RunNode => "run_node",
    }
}

fn parse_scope_kind(raw: &str) -> Result<InvocationScopeKind, EvidenceRepoError> {
    match raw {
        "thread" => Ok(InvocationScopeKind::Thread),
        "run_node" => Ok(InvocationScopeKind::RunNode),
        other => Err(EvidenceRepoError::Invalid(format!(
            "invalid scope_kind '{other}'"
        ))),
    }
}

fn state_str(state: ExecutionEvidenceState) -> &'static str {
    match state {
        ExecutionEvidenceState::Pending => "pending",
        ExecutionEvidenceState::Starting => "starting",
        ExecutionEvidenceState::Running => "running",
        ExecutionEvidenceState::Terminal => "terminal",
    }
}

fn parse_state(raw: &str) -> Result<ExecutionEvidenceState, EvidenceRepoError> {
    match raw {
        "pending" => Ok(ExecutionEvidenceState::Pending),
        "starting" => Ok(ExecutionEvidenceState::Starting),
        "running" => Ok(ExecutionEvidenceState::Running),
        "terminal" => Ok(ExecutionEvidenceState::Terminal),
        other => Err(EvidenceRepoError::Invalid(format!(
            "invalid evidence state '{other}'"
        ))),
    }
}

fn parse_outcome(raw: &str) -> Result<ExecutionOutcome, EvidenceRepoError> {
    match raw {
        "denied_preflight" => Ok(ExecutionOutcome::DeniedPreflight),
        "startup_failed" => Ok(ExecutionOutcome::StartupFailed),
        "execution_failed" => Ok(ExecutionOutcome::ExecutionFailed),
        "cancelled" => Ok(ExecutionOutcome::Cancelled),
        "unverified_complete" => Ok(ExecutionOutcome::UnverifiedComplete),
        "verified_complete" => Ok(ExecutionOutcome::VerifiedComplete),
        other => Err(EvidenceRepoError::Invalid(format!(
            "invalid execution outcome '{other}'"
        ))),
    }
}

fn decode_invocation_row(row: &rusqlite::Row<'_>) -> Result<CanicodeInvocationRecord, EvidenceRepoError> {
    let invocation_id: String = row.get(0)?;
    let version: i64 = row.get(1)?;
    let environment_id: String = row.get(2)?;
    let project_id: String = row.get(3)?;
    let scope_kind: String = row.get(4)?;
    let scope_id: String = row.get(5)?;
    let request_id: String = row.get(6)?;
    let request_hash: String = row.get(7)?;
    let requested_target_json: String = row.get(8)?;
    let created_at: String = row.get(9)?;

    Ok(CanicodeInvocationRecord {
        invocation_id: StrictSingleLineId::new(invocation_id)
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
        version: version as u32,
        environment_id: EnvironmentId::new(environment_id)
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
        project_id: ProjectId::new(project_id)
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
        scope_kind: parse_scope_kind(&scope_kind)?,
        scope_id: StrictSingleLineId::new(scope_id)
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
        request_id: StrictSingleLineId::new(request_id)
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
        request_hash: Sha256Hex::new(request_hash)
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
        requested_target: serde_json::from_str(&requested_target_json)?,
        created_at: IsoDateTime::new(created_at)
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
    })
}

fn load_invocation_by_id(
    conn: &rusqlite::Connection,
    invocation_id: &str,
) -> Result<Option<CanicodeInvocationRecord>, EvidenceRepoError> {
    let mut stmt = conn.prepare(
        "SELECT invocation_id, version, environment_id, project_id, scope_kind,
                scope_id, request_id, request_hash, requested_target_json, created_at
         FROM canicode_invocations
         WHERE invocation_id = ?1",
    )?;
    let mut rows = stmt.query(params![invocation_id])?;
    match rows.next()? {
        Some(row) => Ok(Some(decode_invocation_row(row)?)),
        None => Ok(None),
    }
}

fn load_invocation_by_key(
    conn: &rusqlite::Connection,
    key: &InvocationKey,
) -> Result<Option<CanicodeInvocationRecord>, EvidenceRepoError> {
    let mut stmt = conn.prepare(
        "SELECT invocation_id, version, environment_id, project_id, scope_kind,
                scope_id, request_id, request_hash, requested_target_json, created_at
         FROM canicode_invocations
         WHERE environment_id = ?1 AND project_id = ?2 AND scope_kind = ?3
           AND scope_id = ?4 AND request_id = ?5",
    )?;
    let mut rows = stmt.query(params![
        key.environment_id.as_str(),
        key.project_id.as_str(),
        scope_kind_str(key.scope_kind),
        key.scope_id.as_str(),
        key.request_id.as_str(),
    ])?;
    match rows.next()? {
        Some(row) => Ok(Some(decode_invocation_row(row)?)),
        None => Ok(None),
    }
}

fn decode_evidence_row(row: &rusqlite::Row<'_>) -> Result<ExecutionEvidenceRecord, EvidenceRepoError> {
    let invocation_id: String = row.get(0)?;
    let attempt: i64 = row.get(1)?;
    let version: i64 = row.get(2)?;
    let run_id: Option<String> = row.get(3)?;
    let plan_thread_id: Option<String> = row.get(4)?;
    let child_thread_id: Option<String> = row.get(5)?;
    let binding_json: Option<String> = row.get(6)?;
    let bound_target_json: Option<String> = row.get(7)?;
    let observed_target_json: Option<String> = row.get(8)?;
    let packet_sha256: Option<String> = row.get(9)?;
    let state: String = row.get(10)?;
    let outcome: Option<String> = row.get(11)?;
    let reason: Option<String> = row.get(12)?;
    let created_at: String = row.get(13)?;
    let updated_at: String = row.get(14)?;
    let completed_at: Option<String> = row.get(15)?;

    let record = ExecutionEvidenceRecord {
        invocation_id: StrictSingleLineId::new(invocation_id)
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
        attempt: PositiveInt::new(attempt as u64)
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
        version: version as u32,
        run_id: run_id
            .map(ExecutionRunId::new)
            .transpose()
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
        plan_thread_id: plan_thread_id
            .map(PlanThreadId::new)
            .transpose()
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
        child_thread_id: child_thread_id
            .map(ThreadId::new)
            .transpose()
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
        binding: binding_json
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?,
        bound_target: bound_target_json
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?,
        observed_target: observed_target_json
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?,
        packet_sha256: packet_sha256
            .map(Sha256Hex::new)
            .transpose()
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
        state: parse_state(&state)?,
        outcome: outcome.as_deref().map(parse_outcome).transpose()?,
        reason: reason
            .map(StrictNonEmptyString::new)
            .transpose()
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
        created_at: IsoDateTime::new(created_at)
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
        updated_at: IsoDateTime::new(updated_at)
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
        completed_at: completed_at
            .map(IsoDateTime::new)
            .transpose()
            .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?,
    };
    record
        .validate()
        .map_err(|e| EvidenceRepoError::Invalid(e.to_owned()))?;
    Ok(record)
}

fn load_evidence(
    conn: &rusqlite::Connection,
    invocation_id: &str,
    attempt: u64,
) -> Result<Option<ExecutionEvidenceRecord>, EvidenceRepoError> {
    let mut stmt = conn.prepare(
        "SELECT invocation_id, attempt, version, run_id, plan_thread_id, child_thread_id,
                binding_json, bound_target_json, observed_target_json, packet_sha256,
                state, outcome, reason, created_at, updated_at, completed_at
         FROM canicode_execution_evidence
         WHERE invocation_id = ?1 AND attempt = ?2",
    )?;
    let mut rows = stmt.query(params![invocation_id, attempt as i64])?;
    match rows.next()? {
        Some(row) => Ok(Some(decode_evidence_row(row)?)),
        None => Ok(None),
    }
}

fn load_latest_evidence(
    conn: &rusqlite::Connection,
    invocation_id: &str,
) -> Result<Option<ExecutionEvidenceRecord>, EvidenceRepoError> {
    let mut stmt = conn.prepare(
        "SELECT invocation_id, attempt, version, run_id, plan_thread_id, child_thread_id,
                binding_json, bound_target_json, observed_target_json, packet_sha256,
                state, outcome, reason, created_at, updated_at, completed_at
         FROM canicode_execution_evidence
         WHERE invocation_id = ?1
         ORDER BY attempt DESC
         LIMIT 1",
    )?;
    let mut rows = stmt.query(params![invocation_id])?;
    match rows.next()? {
        Some(row) => Ok(Some(decode_evidence_row(row)?)),
        None => Ok(None),
    }
}
