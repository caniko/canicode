#![forbid(unsafe_code)]

//! `ContextWatchdog` — evaluates worker token pressure and compaction warnings against
//! compiled context budgets, enforcing the strict max-3 continuation cap and <=250-word
//! `HandoffManifest` validation.

use canicode_plan::scheduler_state::{
    self, MAX_WATCHDOG_CONTINUATIONS, WatchdogDecision,
};
use canicode_protocol::execution_plans::{BudgetConfig, CompiledThread};
use canicode_protocol::p5::HandoffManifest;
use canicode_protocol::primitives::{IsoDateTime, PlanThreadId};

use crate::execution_plans::convert::{proto_budget_to_plan, proto_compiled_to_plan};

pub const MAX_CONTINUATIONS: u32 = MAX_WATCHDOG_CONTINUATIONS;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HandoffParseResult {
    Valid(HandoffManifest),
    Fallback(HandoffManifest),
}

impl HandoffParseResult {
    pub fn manifest(&self) -> &HandoffManifest {
        match self {
            Self::Valid(m) | Self::Fallback(m) => m,
        }
    }

    pub fn into_manifest(self) -> HandoffManifest {
        match self {
            Self::Valid(m) | Self::Fallback(m) => m,
        }
    }

    pub fn is_valid(&self) -> bool {
        matches!(self, Self::Valid(_))
    }
}

pub struct ContextWatchdog;

impl ContextWatchdog {
    /// Evaluates context pressure against `budget` and the strict max-3 continuation ceiling.
    ///
    /// - `continuations_used > 3` OR (`continuations_used == 3` and pressure/compaction hits)
    ///   -> `WatchdogAction::FailBudgetExhausted`
    /// - `compaction_warning` OR `tokens_used >= budget.stop` -> `WatchdogAction::BailoutHandoff`
    /// - `tokens_used >= budget.handoff` -> `WatchdogAction::WarnWrapUp`
    /// - otherwise -> `WatchdogAction::Continue`
    pub fn evaluate_pressure(
        tokens_used: u64,
        compaction_warning: bool,
        budget: BudgetConfig,
        continuations_used: u32,
    ) -> WatchdogDecision {
        let plan_budget = proto_budget_to_plan(budget);
        scheduler_state::evaluate_context_pressure(
            tokens_used,
            compaction_warning,
            &plan_budget,
            continuations_used,
        )
    }

    /// Parses and validates a worker's JSON handoff manifest (<=250 words, exact wordCount,
    /// matching `plan_thread_id` and `continuation_index`), returning a deterministic fallback
    /// manifest if missing or invalid.
    pub fn parse_and_validate_handoff(
        raw_text: Option<&str>,
        plan_thread_id: &PlanThreadId,
        continuation_index: u32,
    ) -> HandoffParseResult {
        match scheduler_state::parse_and_validate_handoff_manifest(
            raw_text,
            plan_thread_id.as_str(),
            continuation_index,
        ) {
            Ok(m) => HandoffParseResult::Valid(plan_manifest_to_proto(m)),
            Err(fallback) => HandoffParseResult::Fallback(plan_manifest_to_proto(fallback)),
        }
    }

    /// Builds a bounded continuation task prompt from the original compiled thread contract
    /// and validated handoff manifest.
    pub fn build_continuation_prompt(
        thread: &CompiledThread,
        worktree_path: Option<&str>,
        manifest: &HandoffManifest,
        budget: BudgetConfig,
    ) -> String {
        let plan_compiled = proto_compiled_to_plan(&synthetic_single_thread_plan(thread, budget));
        let plan_thread = &plan_compiled.threads[0];
        let plan_manifest = proto_manifest_to_plan(manifest);
        let plan_budget = proto_budget_to_plan(budget);
        scheduler_state::build_continuation_task_prompt(
            plan_thread,
            worktree_path,
            &plan_manifest,
            &plan_budget,
        )
    }
}

pub fn plan_manifest_to_proto(m: scheduler_state::HandoffManifest) -> HandoffManifest {
    HandoffManifest {
        thread_id: PlanThreadId::new(m.thread_id).expect("validated thread id"),
        continuation_index: u64::from(m.continuation_index),
        word_count: m.word_count,
        summary: m.summary,
        changed_files: m.changed_files,
        verification_results: m.verification_results,
        remaining_work: m.remaining_work,
        created_at: IsoDateTime::new(m.created_at)
            .unwrap_or_else(|_| IsoDateTime::new("1970-01-01T00:00:00.000Z").expect("epoch iso")),
    }
}

pub fn proto_manifest_to_plan(m: &HandoffManifest) -> scheduler_state::HandoffManifest {
    scheduler_state::HandoffManifest {
        thread_id: m.thread_id.as_str().to_owned(),
        continuation_index: m.continuation_index as u32,
        word_count: m.word_count,
        summary: m.summary.clone(),
        changed_files: m.changed_files.clone(),
        verification_results: m.verification_results.clone(),
        remaining_work: m.remaining_work.clone(),
        created_at: m.created_at.as_str().to_owned(),
    }
}

fn synthetic_single_thread_plan(
    thread: &CompiledThread,
    budget: BudgetConfig,
) -> canicode_protocol::execution_plans::CompiledExecutionPlan {
    use canicode_protocol::execution_plans::{CompiledExecutionPlan, HANDOFF_MAX_WORDS, ReviewPolicy};
    use canicode_protocol::primitives::{EnvironmentId, ProjectId, TrimmedNonEmptyString};

    CompiledExecutionPlan {
        version: 1,
        environment_id: EnvironmentId::new("env-local").expect("valid env"),
        project_id: ProjectId::new("proj-local").expect("valid proj"),
        title: TrimmedNonEmptyString::new("continuation").expect("valid title"),
        budget,
        review_policy: ReviewPolicy::v1(),
        handoff_max_words: HANDOFF_MAX_WORDS,
        threads: vec![thread.clone()],
        edges: Vec::new(),
        waves: vec![vec![thread.id.clone()]],
        critical_path: vec![thread.id.clone()],
        max_parallelism: 1,
        initial_frontier: vec![thread.id.clone()],
        roles_revision: 0,
        policy_snapshot: None,
    }
}

pub use scheduler_state::{WatchdogAction as ContextWatchdogAction, WatchdogDecision as ContextWatchdogDecision};
