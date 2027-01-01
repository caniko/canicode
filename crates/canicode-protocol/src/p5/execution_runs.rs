use std::collections::BTreeMap;
use std::fmt;

use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use crate::execution_plans::{
    CompiledExecutionPlan, EXECUTION_PLANS_PAGE_LIMIT, ExecutionPlansListInput, HANDOFF_MAX_WORDS,
    REVIEW_MAX_FIX_CYCLES, unique_thread_ids,
};
use crate::primitives::{
    CanonicalAbsPath, EnvironmentId, ExecutionRunId, GitCommitSha, GitRefName, IsoDateTime,
    PlanThreadId, ProjectId, ThreadId, TrimmedNonEmptyString, serde_helpers,
};

pub const EXECUTION_RUN_MAX_CONCURRENCY: u8 = 16;

/// All 8 P5 `executionRuns.*` WS RPC method names.
pub const WS_METHOD_EXECUTION_RUNS_START: &str = "executionRuns.start";
pub const WS_METHOD_EXECUTION_RUNS_GET: &str = "executionRuns.get";
pub const WS_METHOD_EXECUTION_RUNS_LIST: &str = "executionRuns.list";
pub const WS_METHOD_EXECUTION_RUNS_PAUSE: &str = "executionRuns.pause";
pub const WS_METHOD_EXECUTION_RUNS_RESUME: &str = "executionRuns.resume";
pub const WS_METHOD_EXECUTION_RUNS_CANCEL: &str = "executionRuns.cancel";
pub const WS_METHOD_EXECUTION_RUNS_RETRY_NODE: &str = "executionRuns.retryNode";
pub const WS_METHOD_EXECUTION_RUNS_EVENTS: &str = "executionRuns.events";

pub const EXECUTION_RUNS_WS_METHODS: [&str; 8] = [
    WS_METHOD_EXECUTION_RUNS_START,
    WS_METHOD_EXECUTION_RUNS_GET,
    WS_METHOD_EXECUTION_RUNS_LIST,
    WS_METHOD_EXECUTION_RUNS_PAUSE,
    WS_METHOD_EXECUTION_RUNS_RESUME,
    WS_METHOD_EXECUTION_RUNS_CANCEL,
    WS_METHOD_EXECUTION_RUNS_RETRY_NODE,
    WS_METHOD_EXECUTION_RUNS_EVENTS,
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionRunStatus {
    Running,
    Paused,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionNodeStatus {
    Pending,
    Assembling,
    Running,
    VerifyingDiff,
    Reviewing,
    Fixing,
    Handoff,
    Passed,
    Failed,
    Blocked,
    Cancelled,
}

/// Bounded run concurrency (`1..=16`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct ExecutionMaxConcurrency(u8);

impl ExecutionMaxConcurrency {
    pub fn new(value: u8) -> Result<Self, &'static str> {
        if (1..=EXECUTION_RUN_MAX_CONCURRENCY).contains(&value) {
            Ok(Self(value))
        } else {
            Err("maxConcurrency must be between 1 and 16")
        }
    }

    pub fn get(self) -> u8 {
        self.0
    }
}

impl<'de> Deserialize<'de> for ExecutionMaxConcurrency {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = u8::deserialize(deserializer)?;
        Self::new(value).map_err(de::Error::custom)
    }
}

/// Completed review fix cycles (`0..=2`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct FixCyclesUsed(u8);

impl FixCyclesUsed {
    pub fn new(value: u8) -> Result<Self, &'static str> {
        if value <= REVIEW_MAX_FIX_CYCLES {
            Ok(Self(value))
        } else {
            Err("fixCyclesUsed must be between 0 and 2")
        }
    }

    pub fn get(self) -> u8 {
        self.0
    }
}

impl<'de> Deserialize<'de> for FixCyclesUsed {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = u8::deserialize(deserializer)?;
        Self::new(value).map_err(de::Error::custom)
    }
}

fn count_handoff_words(summary: &str, verification_results: &str, remaining_work: &str) -> usize {
    [summary, verification_results, remaining_work]
        .into_iter()
        .map(|text| {
            text.split(crate::primitives::is_js_whitespace)
                .filter(|token| !token.is_empty())
                .count()
        })
        .sum()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffManifest {
    pub thread_id: PlanThreadId,
    pub continuation_index: u64,
    pub word_count: u32,
    pub summary: String,
    pub changed_files: Vec<String>,
    pub verification_results: String,
    pub remaining_work: String,
    pub created_at: IsoDateTime,
}

impl HandoffManifest {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.word_count > HANDOFF_MAX_WORDS {
            return Err("HandoffManifest wordCount exceeds 250");
        }
        let actual = count_handoff_words(
            &self.summary,
            &self.verification_results,
            &self.remaining_work,
        );
        if actual != self.word_count as usize {
            return Err(
                "HandoffManifest wordCount must equal words in summary, verificationResults, and remainingWork",
            );
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for HandoffManifest {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            thread_id: PlanThreadId,
            continuation_index: u64,
            word_count: u32,
            summary: String,
            changed_files: Vec<String>,
            verification_results: String,
            remaining_work: String,
            created_at: IsoDateTime,
        }
        let raw = Raw::deserialize(deserializer)?;
        let manifest = Self {
            thread_id: raw.thread_id,
            continuation_index: raw.continuation_index,
            word_count: raw.word_count,
            summary: raw.summary,
            changed_files: raw.changed_files,
            verification_results: raw.verification_results,
            remaining_work: raw.remaining_work,
            created_at: raw.created_at,
        };
        manifest.validate().map_err(de::Error::custom)?;
        Ok(manifest)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionRunNodeState {
    pub plan_thread_id: PlanThreadId,
    pub status: ExecutionNodeStatus,
    pub attempt: u64,
    pub fix_cycles_used: FixCyclesUsed,
    pub runtime_thread_id: Option<ThreadId>,
    pub reviewer_thread_id: Option<ThreadId>,
    pub worktree_path: Option<String>,
    pub base_ref_sha: Option<String>,
    pub head_commit_sha: Option<String>,
    pub peak_tokens_observed: u64,
    pub handoffs: Vec<HandoffManifest>,
    pub diff_violations: Vec<String>,
    pub blocking_reason: Option<String>,
    pub started_at: Option<IsoDateTime>,
    pub completed_at: Option<IsoDateTime>,
}

impl ExecutionRunNodeState {
    pub fn validate(&self) -> Result<(), &'static str> {
        for handoff in &self.handoffs {
            handoff.validate()?;
            if handoff.thread_id != self.plan_thread_id {
                return Err("handoff threadId must match node planThreadId");
            }
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for ExecutionRunNodeState {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            plan_thread_id: PlanThreadId,
            status: ExecutionNodeStatus,
            attempt: u64,
            fix_cycles_used: FixCyclesUsed,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            runtime_thread_id: Option<ThreadId>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            reviewer_thread_id: Option<ThreadId>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            worktree_path: Option<String>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            base_ref_sha: Option<String>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            head_commit_sha: Option<String>,
            peak_tokens_observed: u64,
            handoffs: Vec<HandoffManifest>,
            diff_violations: Vec<String>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            blocking_reason: Option<String>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            started_at: Option<IsoDateTime>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            completed_at: Option<IsoDateTime>,
        }
        let raw = Raw::deserialize(deserializer)?;
        let node = Self {
            plan_thread_id: raw.plan_thread_id,
            status: raw.status,
            attempt: raw.attempt,
            fix_cycles_used: raw.fix_cycles_used,
            runtime_thread_id: raw.runtime_thread_id,
            reviewer_thread_id: raw.reviewer_thread_id,
            worktree_path: raw.worktree_path,
            base_ref_sha: raw.base_ref_sha,
            head_commit_sha: raw.head_commit_sha,
            peak_tokens_observed: raw.peak_tokens_observed,
            handoffs: raw.handoffs,
            diff_violations: raw.diff_violations,
            blocking_reason: raw.blocking_reason,
            started_at: raw.started_at,
            completed_at: raw.completed_at,
        };
        node.validate().map_err(de::Error::custom)?;
        Ok(node)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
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
    pub completed_at: Option<IsoDateTime>,
    pub nodes: BTreeMap<PlanThreadId, ExecutionRunNodeState>,
}

fn deserialize_unique_run_nodes<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<BTreeMap<PlanThreadId, ExecutionRunNodeState>, D::Error> {
    struct NodesVisitor;

    impl<'de> Visitor<'de> for NodesVisitor {
        type Value = BTreeMap<PlanThreadId, ExecutionRunNodeState>;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("a map of ExecutionRunNodeState keyed by planThreadId")
        }

        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut nodes = BTreeMap::new();
            while let Some(raw_key) = map.next_key::<String>()? {
                let key = PlanThreadId::new(raw_key).map_err(de::Error::custom)?;
                if nodes.contains_key(&key) {
                    return Err(de::Error::custom(format!(
                        "duplicate node key `{}` in ExecutionRun.nodes",
                        key.as_str()
                    )));
                }
                let node = map.next_value::<ExecutionRunNodeState>()?;
                if key != node.plan_thread_id {
                    return Err(de::Error::custom(
                        "each node in ExecutionRun.nodes must be keyed by its planThreadId",
                    ));
                }
                nodes.insert(key, node);
            }
            if !unique_thread_ids(nodes.keys()) {
                return Err(de::Error::custom("case-colliding node keys in ExecutionRun.nodes"));
            }
            Ok(nodes)
        }
    }

    deserializer.deserialize_map(NodesVisitor)
}

impl<'de> Deserialize<'de> for ExecutionRun {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            id: ExecutionRunId,
            environment_id: EnvironmentId,
            project_id: ProjectId,
            prepared_plan_id: TrimmedNonEmptyString,
            base_branch_ref: GitRefName,
            max_concurrency: ExecutionMaxConcurrency,
            status: ExecutionRunStatus,
            revision: u64,
            created_at: IsoDateTime,
            updated_at: IsoDateTime,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            completed_at: Option<IsoDateTime>,
            #[serde(deserialize_with = "deserialize_unique_run_nodes")]
            nodes: BTreeMap<PlanThreadId, ExecutionRunNodeState>,
        }
        let raw = Raw::deserialize(deserializer)?;
        Ok(Self {
            id: raw.id,
            environment_id: raw.environment_id,
            project_id: raw.project_id,
            prepared_plan_id: raw.prepared_plan_id,
            base_branch_ref: raw.base_branch_ref,
            max_concurrency: raw.max_concurrency,
            status: raw.status,
            revision: raw.revision,
            created_at: raw.created_at,
            updated_at: raw.updated_at,
            completed_at: raw.completed_at,
            nodes: raw.nodes,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunSummary {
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
    pub node_count: u64,
}

/// 1. `executionRuns.start`
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunsStartInput {
    pub project_id: ProjectId,
    pub request_id: TrimmedNonEmptyString,
    pub prepared_plan_id: TrimmedNonEmptyString,
    pub base_branch_ref: GitRefName,
    pub max_concurrency: ExecutionMaxConcurrency,
    pub expected_roles_revision: u64,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub expected_policy_snapshot: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunsStartResult {
    pub run: ExecutionRun,
}

/// 2. `executionRuns.get`
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunsGetInput {
    pub project_id: ProjectId,
    pub run_id: ExecutionRunId,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunsGetResult {
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub run: Option<ExecutionRun>,
}

/// 3. `executionRuns.list`
pub type ExecutionRunsListInput = ExecutionPlansListInput;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionRunsListResult {
    pub runs: Vec<ExecutionRunSummary>,
    pub next_cursor: Option<TrimmedNonEmptyString>,
}

impl<'de> Deserialize<'de> for ExecutionRunsListResult {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            runs: Vec<ExecutionRunSummary>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            next_cursor: Option<TrimmedNonEmptyString>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.runs.len() > EXECUTION_PLANS_PAGE_LIMIT {
            return Err(de::Error::custom(
                "ExecutionRunsListResult.runs exceeds maximum page size of 25",
            ));
        }
        Ok(Self {
            runs: raw.runs,
            next_cursor: raw.next_cursor,
        })
    }
}

/// 4-6. `executionRuns.pause`, `executionRuns.resume`, `executionRuns.cancel`
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunsPauseInput {
    pub project_id: ProjectId,
    pub run_id: ExecutionRunId,
    pub expected_revision: u64,
}

pub type ExecutionRunsPauseResult = ExecutionRunsStartResult;
pub type ExecutionRunsResumeInput = ExecutionRunsPauseInput;
pub type ExecutionRunsResumeResult = ExecutionRunsStartResult;
pub type ExecutionRunsCancelInput = ExecutionRunsPauseInput;
pub type ExecutionRunsCancelResult = ExecutionRunsStartResult;

/// 7. `executionRuns.retryNode`
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunsRetryNodeInput {
    pub project_id: ProjectId,
    pub run_id: ExecutionRunId,
    pub expected_revision: u64,
    pub plan_thread_id: PlanThreadId,
}

pub type ExecutionRunsRetryNodeResult = ExecutionRunsStartResult;

/// 8. `executionRuns.events` input — cursor is strictly `afterRevision`, never audit-log `seq`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunsEventsInput {
    pub project_id: ProjectId,
    pub run_id: ExecutionRunId,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "serde_helpers::optional_non_null"
    )]
    pub after_revision: Option<u64>,
}

/// Option B revision delta stored in `execution_run_revisions.delta_json` and streamed by
/// `executionRuns.events`: `{ run: ExecutionRunSummary, changedNodes: ExecutionRunNodeState[] }`.
///
/// Carries summary + ONLY changed nodes (never a full map duplicate or audit-log `seq`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionRunsEventsResult {
    pub run: ExecutionRunSummary,
    pub changed_nodes: Vec<ExecutionRunNodeState>,
}

impl ExecutionRunsEventsResult {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.changed_nodes.len() as u64 > self.run.node_count {
            return Err("changedNodes cannot exceed run.nodeCount");
        }
        if !unique_thread_ids(self.changed_nodes.iter().map(|n| &n.plan_thread_id)) {
            return Err("changedNodes must not contain duplicate planThreadId entries");
        }
        for node in &self.changed_nodes {
            node.validate()?;
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for ExecutionRunsEventsResult {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            run: ExecutionRunSummary,
            changed_nodes: Vec<ExecutionRunNodeState>,
        }
        let raw = Raw::deserialize(deserializer)?;
        let result = Self {
            run: raw.run,
            changed_nodes: raw.changed_nodes,
        };
        result.validate().map_err(de::Error::custom)?;
        Ok(result)
    }
}

/// Stateful validator enforcing strictly monotonic `revision` and changed-nodes-only deltas
/// over a sequence of Option B `ExecutionRunsEventsResult` items.
#[derive(Clone, Debug, Default)]
pub struct ExecutionRunEventsValidator {
    after_revision: Option<u64>,
    last_revision: Option<u64>,
    run_id: Option<ExecutionRunId>,
    project_id: Option<ProjectId>,
    node_count: Option<u64>,
    observed_nodes: BTreeMap<PlanThreadId, ExecutionRunNodeState>,
}

impl ExecutionRunEventsValidator {
    pub fn new(after_revision: Option<u64>) -> Self {
        Self {
            after_revision,
            ..Self::default()
        }
    }

    pub fn push(&mut self, event: &ExecutionRunsEventsResult) -> Result<(), &'static str> {
        event.validate()?;

        match (&self.run_id, &self.project_id, self.node_count) {
            (None, None, None) => {
                if let Some(cursor) = self.after_revision {
                    if event.run.revision <= cursor {
                        return Err(
                            "first ExecutionRunsEventsResult revision must be strictly greater than afterRevision",
                        );
                    }
                } else if event.changed_nodes.len() as u64 != event.run.node_count {
                    return Err(
                        "initial snapshot without afterRevision must include all run.nodeCount nodes",
                    );
                }
                self.run_id = Some(event.run.id.clone());
                self.project_id = Some(event.run.project_id.clone());
                self.node_count = Some(event.run.node_count);
                self.last_revision = Some(event.run.revision);
                for node in &event.changed_nodes {
                    self.observed_nodes
                        .insert(node.plan_thread_id.clone(), node.clone());
                }
            }
            (Some(run_id), Some(project_id), Some(node_count)) => {
                if &event.run.id != run_id || &event.run.project_id != project_id {
                    return Err("ExecutionRunsEventsResult stream changed runId or projectId");
                }
                if event.run.node_count != node_count {
                    return Err("ExecutionRunsEventsResult stream changed immutable run.nodeCount");
                }
                let prev_rev = self.last_revision.expect("initialized revision");
                if event.run.revision <= prev_rev {
                    return Err(
                        "ExecutionRunsEventsResult revision must be strictly monotonically increasing",
                    );
                }
                let mut new_distinct = 0u64;
                for node in &event.changed_nodes {
                    match self.observed_nodes.get(&node.plan_thread_id) {
                        Some(prev_node) if prev_node == node => {
                            return Err(
                                "ExecutionRunsEventsResult delta must carry ONLY changed nodes",
                            );
                        }
                        Some(_) => {}
                        None => {
                            if self.observed_nodes.keys().any(|id| {
                                id.as_str().eq_ignore_ascii_case(node.plan_thread_id.as_str())
                            }) {
                                return Err("ExecutionRunsEventsResult changed planThreadId case");
                            }
                            new_distinct += 1;
                        }
                    }
                }
                if (self.observed_nodes.len() as u64).saturating_add(new_distinct) > node_count {
                    return Err(
                        "ExecutionRunsEventsResult stream exceeded run.nodeCount distinct nodes",
                    );
                }
                for node in &event.changed_nodes {
                    self.observed_nodes
                        .insert(node.plan_thread_id.clone(), node.clone());
                }
                self.last_revision = Some(event.run.revision);
            }
            _ => unreachable!(),
        }

        Ok(())
    }
}

/// Validates a full sequence of Option B `ExecutionRunsEventsResult` items against `after_revision`.
pub fn validate_execution_run_events_stream(
    after_revision: Option<u64>,
    events: &[ExecutionRunsEventsResult],
) -> Result<(), &'static str> {
    let mut validator = ExecutionRunEventsValidator::new(after_revision);
    for event in events {
        validator.push(event)?;
    }
    Ok(())
}

/// Immutable `execution_run_inputs` storage record (Migration 142).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunInputRecord {
    pub run_id: ExecutionRunId,
    pub compiled: CompiledExecutionPlan,
    pub root_sha: GitCommitSha,
    pub workspace_root: CanonicalAbsPath,
}

/// Revision delta row stored in `execution_run_revisions` (`delta_json`, Migration 142).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionRunRevisionRecord {
    pub run_id: ExecutionRunId,
    pub revision: u64,
    pub delta: ExecutionRunsEventsResult,
}

impl<'de> Deserialize<'de> for ExecutionRunRevisionRecord {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            run_id: ExecutionRunId,
            revision: u64,
            delta: ExecutionRunsEventsResult,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.delta.run.id != raw.run_id {
            return Err(de::Error::custom(
                "ExecutionRunRevisionRecord runId must match delta.run.id",
            ));
        }
        if raw.delta.run.revision != raw.revision {
            return Err(de::Error::custom(
                "ExecutionRunRevisionRecord revision must match delta.run.revision",
            ));
        }
        Ok(Self {
            run_id: raw.run_id,
            revision: raw.revision,
            delta: raw.delta,
        })
    }
}

/// Separate append-only audit-log event row (`execution_run_events`, keyed by `seq`).
/// Distinct from `ExecutionRunRevisionRecord` so audit `seq` is never conflated with `afterRevision`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRunAuditEventRecord {
    pub seq: i64,
    pub run_id: ExecutionRunId,
    #[serde(rename = "type")]
    pub event_type: TrimmedNonEmptyString,
    pub payload: serde_json::Value,
    pub created_at: IsoDateTime,
}
