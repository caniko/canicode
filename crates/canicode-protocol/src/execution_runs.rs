//! Extended `executionRuns.*` wire contracts. P5 inputs and list summaries are unchanged.

use std::collections::{BTreeMap, btree_map::Entry};
use std::fmt;

use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};

use crate::execution_plans::{CompiledRunPlan, RepositoryBinding, thread_ids, unique_thread_ids};
use crate::p5;
pub use crate::p5::{
    ExecutionMaxConcurrency, ExecutionRunStatus, ExecutionRunSummary, ExecutionRunsCancelInput,
    ExecutionRunsEventsInput, ExecutionRunsGetInput, ExecutionRunsListInput, ExecutionRunsListResult,
    ExecutionRunsPauseInput, ExecutionRunsResumeInput, ExecutionRunsRetryNodeInput,
    ExecutionRunsStartInput, WS_METHOD_EXECUTION_RUNS_CANCEL, WS_METHOD_EXECUTION_RUNS_EVENTS,
    WS_METHOD_EXECUTION_RUNS_GET, WS_METHOD_EXECUTION_RUNS_LIST, WS_METHOD_EXECUTION_RUNS_PAUSE,
    WS_METHOD_EXECUTION_RUNS_RESUME, WS_METHOD_EXECUTION_RUNS_RETRY_NODE,
    WS_METHOD_EXECUTION_RUNS_START,
};
use crate::primitives::{
    CanonicalAbsPath, EnvironmentId, ExecutionRunId, GitCommitSha, GitRefName, IsoDateTime,
    PlanThreadId, ProjectId, TrimmedNonEmptyString, serde_helpers,
};

pub const WS_METHOD_EXECUTION_RUNS_RESOLVE_GATE: &str = "executionRuns.resolveGate";
pub const WS_METHOD_EXECUTION_RUNS_EVIDENCE: &str = "executionRuns.evidence";
pub const EXECUTION_RUNS_WS_METHODS: [&str; 10] = [
    WS_METHOD_EXECUTION_RUNS_START,
    WS_METHOD_EXECUTION_RUNS_GET,
    WS_METHOD_EXECUTION_RUNS_LIST,
    WS_METHOD_EXECUTION_RUNS_PAUSE,
    WS_METHOD_EXECUTION_RUNS_RESUME,
    WS_METHOD_EXECUTION_RUNS_CANCEL,
    WS_METHOD_EXECUTION_RUNS_RETRY_NODE,
    WS_METHOD_EXECUTION_RUNS_EVENTS,
    WS_METHOD_EXECUTION_RUNS_RESOLVE_GATE,
    WS_METHOD_EXECUTION_RUNS_EVIDENCE,
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExternalGateStatus {
    Pending,
    Satisfied,
    Revoked,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExternalGateResolution {
    pub gate_id: String,
    pub status: ExternalGateStatus,
    pub resolved_by: String,
    pub actor_kind: String,
    pub evidence_ref: Option<String>,
    pub note: Option<String>,
    pub resolved_at: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ReviewVerdict {
    Approved,
    ChangesRequested,
    Rejected,
    Blocked,
    Incomplete,
}

// Derived unit-enum decoding also accepts {"APPROVED": null}. Only a string is a verdict.
impl<'de> Deserialize<'de> for ReviewVerdict {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Verdict;

        impl Visitor<'_> for Verdict {
            type Value = ReviewVerdict;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("an explicit SCREAMING_SNAKE_CASE review verdict")
            }

            fn visit_str<E: de::Error>(self, value: &str) -> Result<Self::Value, E> {
                match value {
                    "APPROVED" => Ok(ReviewVerdict::Approved),
                    "CHANGES_REQUESTED" => Ok(ReviewVerdict::ChangesRequested),
                    "REJECTED" => Ok(ReviewVerdict::Rejected),
                    "BLOCKED" => Ok(ReviewVerdict::Blocked),
                    "INCOMPLETE" => Ok(ReviewVerdict::Incomplete),
                    _ => Err(E::invalid_value(de::Unexpected::Str(value), &self)),
                }
            }
        }

        deserializer.deserialize_str(Verdict)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerificationCommandRecord {
    pub command: String,
    pub exit_code: i32,
    pub output_digest: String,
    pub stdout_tail: String,
    pub stderr_tail: String,
    pub duration_ms: u64,
}

fn thread_id<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    PlanThreadId::deserialize(d).map(PlanThreadId::into_string)
}

fn optional_thread_id<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(Option::<PlanThreadId>::deserialize(d)?.map(PlanThreadId::into_string))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApprovalReceipt {
    pub receipt_id: String,
    pub plan_revision: String,
    #[serde(deserialize_with = "thread_id")]
    pub thread_id: String,
    pub worker_attempt: u32,
    pub review_cycle: u32,
    #[serde(deserialize_with = "unique_map")]
    pub repo_candidate_shas: BTreeMap<String, String>,
    pub diff_digest: String,
    pub verification_records: Vec<VerificationCommandRecord>,
    pub reviewer_identity: String,
    pub reviewer_model: String,
    pub reasoning_effort: String,
    pub verdict: ReviewVerdict,
    pub issued_at: String,
    pub valid: bool,
    pub invalidated_reason: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PhaseRuntimeStatus {
    Pending,
    Active,
    Halted,
    HaltedUnconfirmedStop,
    Approved,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PhaseRuntimeState {
    pub phase_id: String,
    pub ordinal: usize,
    pub status: PhaseRuntimeStatus,
    pub approved_threads: u32,
    pub total_threads: u32,
    #[serde(default, deserialize_with = "optional_thread_id")]
    pub halted_by_thread: Option<String>,
    pub halt_reason: Option<String>,
    #[serde(deserialize_with = "thread_ids")]
    pub unconfirmed_stop_threads: Vec<String>,
}

/// Keep single-workspace fields and P5 handoff validation on the same node wire object.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunNodeState {
    #[serde(flatten)]
    pub node: p5::ExecutionRunNodeState,
    #[serde(
        default,
        skip_serializing_if = "BTreeMap::is_empty",
        deserialize_with = "unique_map"
    )]
    pub repo_worktrees: BTreeMap<String, String>,
    #[serde(
        default,
        skip_serializing_if = "BTreeMap::is_empty",
        deserialize_with = "unique_map"
    )]
    pub repo_candidate_shas: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub verification_records: Vec<VerificationCommandRecord>,
}

// A duplicate node or repository must not silently replace the binding read first.
fn unique_map<'de, D, K, V>(deserializer: D) -> Result<BTreeMap<K, V>, D::Error>
where
    D: Deserializer<'de>,
    K: Ord + Deserialize<'de>,
    V: Deserialize<'de>,
{
    struct UniqueMap<K, V>(BTreeMap<K, V>);

    impl<'de, K: Ord + Deserialize<'de>, V: Deserialize<'de>> Visitor<'de> for UniqueMap<K, V> {
        type Value = BTreeMap<K, V>;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("a map with unique IDs")
        }

        fn visit_map<A: MapAccess<'de>>(mut self, mut map: A) -> Result<Self::Value, A::Error> {
            while let Some(key) = map.next_key()? {
                let Entry::Vacant(slot) = self.0.entry(key) else {
                    return Err(de::Error::custom("duplicate execution binding ID"));
                };
                slot.insert(map.next_value()?);
            }
            Ok(self.0)
        }
    }

    deserializer.deserialize_map(UniqueMap(BTreeMap::new()))
}

fn run_nodes<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<BTreeMap<PlanThreadId, ExecutionRunNodeState>, D::Error> {
    let nodes: BTreeMap<PlanThreadId, ExecutionRunNodeState> = unique_map(deserializer)?;
    if !unique_thread_ids(nodes.keys()) {
        return Err(de::Error::custom("duplicate execution node ID"));
    }
    if nodes.iter().any(|(id, state)| id != &state.node.plan_thread_id) {
        return Err(de::Error::custom("node key must match planThreadId"));
    }
    Ok(nodes)
}

/// Immutable run inputs. `rootSha` and `workspaceRoot` identify the original workspace.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunInputRecord {
    pub run_id: ExecutionRunId,
    pub compiled: CompiledRunPlan,
    pub root_sha: GitCommitSha,
    pub workspace_root: CanonicalAbsPath,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRun {
    pub id: ExecutionRunId,
    pub environment_id: EnvironmentId,
    pub project_id: ProjectId,
    pub prepared_plan_id: TrimmedNonEmptyString,
    pub base_branch_ref: GitRefName,
    pub max_concurrency: ExecutionMaxConcurrency,
    pub status: ExecutionRunStatus,
    pub revision: u64,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub completed_at: Option<IsoDateTime>,
    #[serde(deserialize_with = "run_nodes")]
    pub nodes: BTreeMap<PlanThreadId, ExecutionRunNodeState>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repositories: Vec<RepositoryBinding>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub phase_states: Vec<PhaseRuntimeState>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub approval_receipts: Vec<ApprovalReceipt>,
    /// A declared gate with no resolution is pending, regardless of reviewer verdicts.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub external_gates: Vec<ExternalGateResolution>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunsStartResult {
    pub run: ExecutionRun,
}

pub type ExecutionRunsPauseResult = ExecutionRunsStartResult;
pub type ExecutionRunsResumeResult = ExecutionRunsStartResult;
pub type ExecutionRunsCancelResult = ExecutionRunsStartResult;
pub type ExecutionRunsRetryNodeResult = ExecutionRunsStartResult;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunsGetResult {
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub run: Option<ExecutionRun>,
}

/// Deltas carry changed entries by ID. On a gap, fetch `executionRuns.get` instead of applying them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionRunsEventsResult {
    pub run: ExecutionRunSummary,
    pub changed_nodes: Vec<ExecutionRunNodeState>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub phase_states: Vec<PhaseRuntimeState>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub approval_receipts: Vec<ApprovalReceipt>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub external_gates: Vec<ExternalGateResolution>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub earliest_available_revision: Option<u64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub resync_required: bool,
}

impl<'de> Deserialize<'de> for ExecutionRunsEventsResult {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            run: ExecutionRunSummary,
            changed_nodes: Vec<ExecutionRunNodeState>,
            #[serde(default)]
            phase_states: Vec<PhaseRuntimeState>,
            #[serde(default)]
            approval_receipts: Vec<ApprovalReceipt>,
            #[serde(default)]
            external_gates: Vec<ExternalGateResolution>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            earliest_available_revision: Option<u64>,
            #[serde(default)]
            resync_required: bool,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.changed_nodes.len() as u64 > raw.run.node_count {
            return Err(de::Error::custom("changedNodes cannot exceed run.nodeCount"));
        }
        if !unique_thread_ids(raw.changed_nodes.iter().map(|s| &s.node.plan_thread_id)) {
            return Err(de::Error::custom("duplicate planThreadId in changedNodes"));
        }
        Ok(Self {
            run: raw.run,
            changed_nodes: raw.changed_nodes,
            phase_states: raw.phase_states,
            approval_receipts: raw.approval_receipts,
            external_gates: raw.external_gates,
            earliest_available_revision: raw.earliest_available_revision,
            resync_required: raw.resync_required,
        })
    }
}

/// `executionRuns.resolveGate`: identity, actor kind and time belong to the authenticated responder.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunsResolveGateInput {
    pub project_id: ProjectId,
    pub run_id: ExecutionRunId,
    pub expected_revision: u64,
    pub gate_id: String,
    pub status: ExternalGateStatus,
    pub evidence_ref: Option<String>,
    pub note: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunsResolveGateResult {
    pub run_id: ExecutionRunId,
    pub revision: u64,
    pub resolution: ExternalGateResolution,
}

/// `executionRuns.evidence` returns one plan thread's evidence at a single run revision.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunsEvidenceInput {
    pub project_id: ProjectId,
    pub run_id: ExecutionRunId,
    pub plan_thread_id: PlanThreadId,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionRunsEvidenceResult {
    pub run_id: ExecutionRunId,
    pub revision: u64,
    pub plan_thread_id: PlanThreadId,
    pub repo_worktrees: BTreeMap<String, String>,
    pub repo_candidate_shas: BTreeMap<String, String>,
    pub verification_records: Vec<VerificationCommandRecord>,
    pub approval_receipts: Vec<ApprovalReceipt>,
}

impl<'de> Deserialize<'de> for ExecutionRunsEvidenceResult {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            run_id: ExecutionRunId,
            revision: u64,
            plan_thread_id: PlanThreadId,
            #[serde(deserialize_with = "unique_map")]
            repo_worktrees: BTreeMap<String, String>,
            #[serde(deserialize_with = "unique_map")]
            repo_candidate_shas: BTreeMap<String, String>,
            verification_records: Vec<VerificationCommandRecord>,
            approval_receipts: Vec<ApprovalReceipt>,
        }
        let raw = Raw::deserialize(deserializer)?;
        for receipt in &raw.approval_receipts {
            if receipt.thread_id != raw.plan_thread_id.as_str() {
                return Err(de::Error::custom("receipt threadId must match evidence planThreadId"));
            }
        }
        Ok(Self {
            run_id: raw.run_id,
            revision: raw.revision,
            plan_thread_id: raw.plan_thread_id,
            repo_worktrees: raw.repo_worktrees,
            repo_candidate_shas: raw.repo_candidate_shas,
            verification_records: raw.verification_records,
            approval_receipts: raw.approval_receipts,
        })
    }
}
