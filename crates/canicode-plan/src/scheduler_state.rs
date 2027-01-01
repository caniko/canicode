use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::compile::HANDOFF_MAX_WORDS;
use crate::dag::{FrontierStatus, compare_ids};
use crate::grammar::{
    BudgetConfig, CompiledExecutionPlan, CompiledThread, DependencyEdge, PlanThreadId,
    is_valid_plan_thread_id, utf16_len,
};

#[path = "phase_barrier.rs"]
pub mod phase_barrier;

pub const MAX_WATCHDOG_CONTINUATIONS: u32 = 3;
const MAX_FIELD_UNITS: usize = 4_096;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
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

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffManifest {
    pub thread_id: PlanThreadId,
    pub continuation_index: u32,
    pub word_count: u32,
    pub summary: String,
    pub changed_files: Vec<String>,
    pub verification_results: String,
    pub remaining_work: String,
    pub created_at: String,
}

impl HandoffManifest {
    pub fn is_valid(&self) -> bool {
        if !is_valid_plan_thread_id(&self.thread_id) || self.word_count > HANDOFF_MAX_WORDS {
            return false;
        }
        let mut count: u32 = 0;
        for text in [
            &self.summary,
            &self.verification_results,
            &self.remaining_work,
        ] {
            for _ in text.split_whitespace() {
                count = count.saturating_add(1);
                if count > self.word_count {
                    return false;
                }
            }
        }
        count == self.word_count
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionRunNodeState {
    pub plan_thread_id: PlanThreadId,
    pub status: ExecutionNodeStatus,
    pub attempt: u32,
    pub fix_cycles_used: u32,
    pub runtime_thread_id: Option<String>,
    pub reviewer_thread_id: Option<String>,
    pub worktree_path: Option<String>,
    pub base_ref_sha: Option<String>,
    pub head_commit_sha: Option<String>,
    pub peak_tokens_observed: u64,
    pub handoffs: Vec<HandoffManifest>,
    pub diff_violations: Vec<String>,
    pub blocking_reason: Option<String>,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
}

pub type RunNodes = BTreeMap<PlanThreadId, ExecutionRunNodeState>;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedulerPlan {
    pub threads: Vec<PlanThreadId>,
    pub edges: Vec<DependencyEdge>,
    pub waves: Vec<Vec<PlanThreadId>>,
    pub critical_path: Vec<PlanThreadId>,
}

impl From<&CompiledExecutionPlan> for SchedulerPlan {
    fn from(plan: &CompiledExecutionPlan) -> Self {
        Self {
            threads: plan.threads.iter().map(|t| t.id.clone()).collect(),
            edges: plan.edges.clone(),
            waves: plan.waves.clone(),
            critical_path: plan.critical_path.clone(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedulerRun {
    pub nodes: RunNodes,
    pub status: ExecutionRunStatus,
    pub max_concurrency: usize,
}

fn pending_node(plan_thread_id: PlanThreadId, attempt: u32) -> ExecutionRunNodeState {
    ExecutionRunNodeState {
        plan_thread_id,
        status: ExecutionNodeStatus::Pending,
        attempt,
        fix_cycles_used: 0,
        runtime_thread_id: None,
        reviewer_thread_id: None,
        worktree_path: None,
        base_ref_sha: None,
        head_commit_sha: None,
        peak_tokens_observed: 0,
        handoffs: Vec::new(),
        diff_violations: Vec::new(),
        blocking_reason: None,
        started_at: None,
        completed_at: None,
    }
}

pub fn init_execution_run_nodes(compiled: &SchedulerPlan) -> RunNodes {
    let mut nodes = BTreeMap::new();
    for id in &compiled.threads {
        nodes.insert(id.clone(), pending_node(id.clone(), 0));
    }
    nodes
}

fn frontier_status(status: ExecutionNodeStatus) -> FrontierStatus {
    match status {
        ExecutionNodeStatus::Pending => FrontierStatus::Pending,
        ExecutionNodeStatus::Passed => FrontierStatus::Passed,
        ExecutionNodeStatus::Failed => FrontierStatus::Failed,
        ExecutionNodeStatus::Blocked | ExecutionNodeStatus::Cancelled => FrontierStatus::Blocked,
        ExecutionNodeStatus::Assembling
        | ExecutionNodeStatus::Running
        | ExecutionNodeStatus::VerifyingDiff
        | ExecutionNodeStatus::Reviewing
        | ExecutionNodeStatus::Fixing
        | ExecutionNodeStatus::Handoff => FrontierStatus::Running,
    }
}

fn prioritize(
    mut ready: Vec<&str>,
    critical_path: &[PlanThreadId],
    slots: usize,
) -> Vec<PlanThreadId> {
    if ready.len() > 1 {
        let critical: HashSet<_> = critical_path.iter().map(String::as_str).collect();
        ready.sort_unstable_by(|a, b| {
            critical
                .contains(b)
                .cmp(&critical.contains(a))
                .then_with(|| compare_ids(a, b))
        });
    }
    ready.into_iter().take(slots).map(str::to_owned).collect()
}

/// V1 has only waves and terminal `Passed` states. Declared plans use `phase_barrier`
/// directly; projecting their DAG layers onto these waves would discard approvals and gates.
pub fn select_next_dispatchable_nodes(
    compiled: &SchedulerPlan,
    run: &SchedulerRun,
) -> Vec<PlanThreadId> {
    if run.status != ExecutionRunStatus::Running || run.max_concurrency == 0 {
        return Vec::new();
    }
    let mut slots = run.max_concurrency;
    for node in run.nodes.values() {
        match frontier_status(node.status) {
            FrontierStatus::Failed | FrontierStatus::Blocked => return Vec::new(),
            FrontierStatus::Running => {
                slots -= 1;
                if slots == 0 {
                    return Vec::new();
                }
            }
            _ => {}
        }
    }
    let passed = |id: &str| {
        run.nodes
            .get(id)
            .is_some_and(|node| node.status == ExecutionNodeStatus::Passed)
    };
    let Some(wave) = compiled
        .waves
        .iter()
        .find(|wave| !wave.iter().all(|id| passed(id)))
    else {
        return Vec::new();
    };
    let blocked: HashSet<_> = compiled
        .edges
        .iter()
        .filter(|edge| !passed(&edge.from))
        .map(|edge| edge.to.as_str())
        .collect();
    let ready = wave
        .iter()
        .filter(|id| {
            run.nodes
                .get(*id)
                .is_some_and(|node| node.status == ExecutionNodeStatus::Pending)
                && !blocked.contains(id.as_str())
        })
        .map(String::as_str)
        .collect();
    prioritize(ready, &compiled.critical_path, slots)
}

fn update_descendants(compiled: &SchedulerPlan, mut nodes: RunNodes, root: &str) -> RunNodes {
    let mut inputs: HashMap<&str, Vec<&str>> = HashMap::new();
    for edge in &compiled.edges {
        inputs
            .entry(edge.to.as_str())
            .or_default()
            .push(edge.from.as_str());
    }
    let mut changed: HashSet<String> = HashSet::new();
    changed.insert(root.to_string());

    for wave in &compiled.waves {
        for id in wave {
            let Some(parents) = inputs.get(id.as_str()) else {
                continue;
            };
            if !parents.iter().any(|&from| changed.contains(from)) {
                continue;
            }
            let Some(node) = nodes.get(id) else {
                continue;
            };
            if !matches!(
                node.status,
                ExecutionNodeStatus::Pending | ExecutionNodeStatus::Blocked
            ) {
                continue;
            }
            let blocker = parents.iter().copied().find(|&from| {
                nodes.get(from).is_some_and(|p| {
                    matches!(
                        frontier_status(p.status),
                        FrontierStatus::Failed | FrontierStatus::Blocked
                    )
                })
            });
            let status = if blocker.is_some() {
                ExecutionNodeStatus::Blocked
            } else {
                ExecutionNodeStatus::Pending
            };
            let blocking_reason = blocker.map(|from| format!("Blocked by {from}."));
            if node.status != status {
                changed.insert(id.clone());
            }
            if node.status != status || node.blocking_reason != blocking_reason {
                let mut updated = node.clone();
                updated.status = status;
                updated.blocking_reason = blocking_reason;
                nodes.insert(id.clone(), updated);
            }
        }
    }
    nodes
}

pub fn apply_node_failure_cascade(
    compiled: &SchedulerPlan,
    nodes: &RunNodes,
    failed_id: &str,
) -> RunNodes {
    if nodes
        .get(failed_id)
        .is_none_or(|n| n.status != ExecutionNodeStatus::Failed)
    {
        return nodes.clone();
    }
    update_descendants(compiled, nodes.clone(), failed_id)
}

pub fn reset_node_for_retry(
    compiled: &SchedulerPlan,
    nodes: &RunNodes,
    retry_id: &str,
) -> Result<RunNodes, String> {
    let Some(node) = nodes.get(retry_id) else {
        return Err(format!("{retry_id} is not failed or blocked."));
    };
    if !matches!(
        node.status,
        ExecutionNodeStatus::Failed | ExecutionNodeStatus::Blocked
    ) {
        return Err(format!("{retry_id} is not failed or blocked."));
    }
    for edge in &compiled.edges {
        if edge.to == retry_id
            && nodes
                .get(&edge.from)
                .is_none_or(|n| n.status != ExecutionNodeStatus::Passed)
        {
            return Err(format!("{retry_id} requires {} to pass first.", edge.from));
        }
    }
    let mut next = nodes.clone();
    next.insert(
        retry_id.to_string(),
        pending_node(retry_id.to_string(), node.attempt + 1),
    );
    Ok(update_descendants(compiled, next, retry_id))
}

pub fn derive_run_status(run: &SchedulerRun) -> ExecutionRunStatus {
    if run.status == ExecutionRunStatus::Cancelled {
        return ExecutionRunStatus::Cancelled;
    }
    let mut all_passed = true;
    for node in run.nodes.values() {
        if node.status == ExecutionNodeStatus::Failed {
            return ExecutionRunStatus::Failed;
        }
        all_passed &= node.status == ExecutionNodeStatus::Passed;
    }
    if all_passed {
        ExecutionRunStatus::Completed
    } else if run.status == ExecutionRunStatus::Paused {
        ExecutionRunStatus::Paused
    } else {
        ExecutionRunStatus::Running
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WatchdogAction {
    Continue,
    WarnWrapUp,
    BailoutHandoff,
    FailBudgetExhausted,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchdogDecision {
    pub action: WatchdogAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Evaluates context pressure against compiled budget thresholds and the max-3 continuation cap.
pub fn evaluate_context_pressure(
    tokens_used: u64,
    compaction_warning: bool,
    budget: &BudgetConfig,
    continuations_used: u32,
) -> WatchdogDecision {
    let needs_handoff = compaction_warning || tokens_used >= budget.stop;
    if continuations_used > MAX_WATCHDOG_CONTINUATIONS
        || (continuations_used == MAX_WATCHDOG_CONTINUATIONS && needs_handoff)
    {
        return WatchdogDecision {
            action: WatchdogAction::FailBudgetExhausted,
            reason: Some("Continuation limit reached.".to_string()),
        };
    }
    if needs_handoff {
        return WatchdogDecision {
            action: WatchdogAction::BailoutHandoff,
            reason: Some(if compaction_warning {
                "Provider warned of compaction.".to_string()
            } else {
                "Context stop reached.".to_string()
            }),
        };
    }
    WatchdogDecision {
        action: if tokens_used >= budget.handoff {
            WatchdogAction::WarnWrapUp
        } else {
            WatchdogAction::Continue
        },
        reason: None,
    }
}

fn fallback_manifest(thread_id: &str, continuation_index: u32) -> HandoffManifest {
    let summary = "No valid worker handoff was received.";
    let verification_results = "Unknown.";
    let remaining_work =
        "Inspect the current worktree and verify the original acceptance criteria.";
    let word_count = (summary.split_whitespace().count()
        + verification_results.split_whitespace().count()
        + remaining_work.split_whitespace().count()) as u32;
    HandoffManifest {
        thread_id: thread_id.to_string(),
        continuation_index,
        word_count,
        summary: summary.to_string(),
        changed_files: Vec::new(),
        verification_results: verification_results.to_string(),
        remaining_work: remaining_work.to_string(),
        created_at: "1970-01-01T00:00:00.000Z".to_string(),
    }
}

/// Parses and validates a worker HandoffManifest JSON payload, returning `Err(fallback)` on failure.
#[expect(
    clippy::result_large_err,
    reason = "Both outcomes carry a manifest; boxing only the fallback cannot shrink the result"
)]
pub fn parse_and_validate_handoff_manifest(
    raw_text: Option<&str>,
    plan_thread_id: &str,
    continuation_index: u32,
) -> Result<HandoffManifest, HandoffManifest> {
    if let Some(raw) = raw_text
        && let Ok(manifest) = serde_json::from_str::<HandoffManifest>(raw)
        && manifest.thread_id == plan_thread_id
        && manifest.continuation_index == continuation_index
        && manifest.is_valid()
    {
        return Ok(manifest);
    }
    Err(fallback_manifest(plan_thread_id, continuation_index))
}

fn format_paths(paths: &[String]) -> String {
    let mut result = String::new();
    let mut u16_len = 0usize;
    for path in paths {
        let path_u16 = utf16_len(path);
        if u16_len + path_u16 + 3 > MAX_FIELD_UNITS {
            result.push_str("\n- [truncated]");
            return result;
        }
        result.push_str("\n- ");
        result.push_str(path);
        u16_len += path_u16 + 3;
    }
    result
}

fn is_js_whitespace(ch: char) -> bool {
    ch.is_whitespace() || ch == '\u{FEFF}'
}

fn bounded_text(text: &str, limit: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= limit {
        return text.to_string();
    }
    let half = limit / 2;
    let start_raw = String::from_utf16_lossy(&units[..half]);
    let end_raw = String::from_utf16_lossy(&units[units.len() - half..]);
    let start = start_raw.trim_end_matches(is_js_whitespace);
    let end = end_raw.trim_start_matches(is_js_whitespace);
    if start.is_empty() && end.is_empty() {
        String::new()
    } else {
        format!("{start}…{end}")
    }
}

pub fn build_continuation_task_prompt(
    thread: &CompiledThread,
    worktree_path: Option<&str>,
    manifest: &HandoffManifest,
    budget: &BudgetConfig,
) -> String {
    let fallback;
    let handoff = if manifest.thread_id == thread.id && manifest.is_valid() {
        manifest
    } else {
        fallback = fallback_manifest(&thread.id, manifest.continuation_index);
        &fallback
    };
    let contract_limit = 64_000u64.min(budget.target) as usize;
    let contract = bounded_text(&thread.prompt, contract_limit);
    let worktree = match worktree_path {
        Some(p) if !p.is_empty() && utf16_len(p) <= MAX_FIELD_UNITS => p,
        _ => "Use the current worktree.",
    };
    [
        format!("Worktree: {worktree}"),
        format!(
            "Original contract and acceptance criteria ({}):\n{contract}",
            thread.id
        ),
        format!(
            "Owned files (edit only; reads unrestricted):{}",
            format_paths(&thread.owned_files)
        ),
        format!(
            "Reference files (starting points):{}",
            format_paths(&thread.read_only_refs)
        ),
        format!(
            "Handoff Manifest ({}, continuation {}):",
            handoff.thread_id, handoff.continuation_index
        ),
        format!(
            "Summary: {}",
            bounded_text(&handoff.summary, MAX_FIELD_UNITS)
        ),
        format!("Changed files:{}", format_paths(&handoff.changed_files)),
        format!(
            "Verification: {}",
            bounded_text(&handoff.verification_results, MAX_FIELD_UNITS)
        ),
        format!(
            "Remaining work: {}",
            bounded_text(&handoff.remaining_work, MAX_FIELD_UNITS)
        ),
    ]
    .join("\n\n")
}
