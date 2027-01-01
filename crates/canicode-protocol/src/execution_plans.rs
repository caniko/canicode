use std::collections::{BTreeMap, BTreeSet};

use serde::de;
use serde::{Deserialize, Deserializer, Serialize};

use crate::primitives::{
    EnvironmentId, IsoDateTime, ModelRoleId, ModelSelection, PlanId, PlanThreadId, PositiveInt,
    ProjectId, ProviderInstanceId, ProviderOptionDescriptor, ProviderOptionSelection, ThreadId,
    TrimmedNonEmptyString, is_valid_plan_thread_id, serde_helpers,
};

pub const EXECUTION_PLANS_PAGE_LIMIT: usize = 25;
pub const HANDOFF_MAX_WORDS: u32 = 250;
pub const REVIEW_MAX_PASSES: u8 = 1;
pub const REVIEW_MAX_FIX_CYCLES: u8 = 2;

pub const BUILTIN_MODEL_ROLES: [&str; 6] = [
    "contract_architect",
    "worker_standard",
    "worker_complex",
    "reviewer_standard",
    "reviewer_adversarial",
    "integrator",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThreadKind {
    Contract,
    Micro,
    Merge,
    Gate,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PlanSection {
    #[serde(rename = "B")]
    B,
    #[serde(rename = "C")]
    C,
    #[serde(rename = "D")]
    D,
    #[serde(rename = "E")]
    E,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelHint {
    pub raw: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub role: Option<ModelRoleId>,
}

/// `[providerInstanceId, modelSlug, effortChoiceId]`.
pub type Pin = (
    ProviderInstanceId,
    TrimmedNonEmptyString,
    TrimmedNonEmptyString,
);

/// Token budget enforcing `0 < target < handoff < stop < ceiling <= window`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetConfig {
    pub window: PositiveInt,
    pub ceiling: PositiveInt,
    pub target: PositiveInt,
    pub handoff: PositiveInt,
    pub stop: PositiveInt,
}

impl BudgetConfig {
    pub const DEFAULT: Self = Self {
        window: match PositiveInt::new(272_000) {
            Ok(v) => v,
            Err(_) => unreachable!(),
        },
        ceiling: match PositiveInt::new(258_000) {
            Ok(v) => v,
            Err(_) => unreachable!(),
        },
        target: match PositiveInt::new(150_000) {
            Ok(v) => v,
            Err(_) => unreachable!(),
        },
        handoff: match PositiveInt::new(180_000) {
            Ok(v) => v,
            Err(_) => unreachable!(),
        },
        stop: match PositiveInt::new(200_000) {
            Ok(v) => v,
            Err(_) => unreachable!(),
        },
    };

    pub fn validate(&self) -> Result<(), &'static str> {
        let target = self.target.get();
        let handoff = self.handoff.get();
        let stop = self.stop.get();
        let ceiling = self.ceiling.get();
        let window = self.window.get();
        if target < handoff && handoff < stop && stop < ceiling && ceiling <= window {
            Ok(())
        } else {
            Err("expected 0 < target < handoff < stop < ceiling <= window")
        }
    }
}

impl<'de> Deserialize<'de> for BudgetConfig {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            window: PositiveInt,
            ceiling: PositiveInt,
            target: PositiveInt,
            handoff: PositiveInt,
            stop: PositiveInt,
        }
        let raw = Raw::deserialize(deserializer)?;
        let cfg = Self {
            window: raw.window,
            ceiling: raw.ceiling,
            target: raw.target,
            handoff: raw.handoff,
            stop: raw.stop,
        };
        cfg.validate().map_err(de::Error::custom)?;
        Ok(cfg)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelRoleAssignmentSource {
    Workspace,
    Plan,
    Thread,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRoleAssignment {
    pub role: ModelRoleId,
    pub source: ModelRoleAssignmentSource,
    pub selection: ModelSelection,
    pub effort: TrimmedNonEmptyString,
    pub fresh_context: bool,
}

impl<'de> Deserialize<'de> for ModelRoleAssignment {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            role: ModelRoleId,
            source: ModelRoleAssignmentSource,
            selection: ModelSelection,
            effort: TrimmedNonEmptyString,
            fresh_context: bool,
        }
        let raw = Raw::deserialize(deserializer)?;
        if !raw.fresh_context {
            return Err(de::Error::custom(
                "ModelRoleAssignment requires freshContext = true",
            ));
        }
        Ok(Self {
            role: raw.role,
            source: raw.source,
            selection: raw.selection,
            effort: raw.effort,
            fresh_context: raw.fresh_context,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadNode {
    pub id: PlanThreadId,
    pub display_label: String,
    pub title: String,
    pub kind: ThreadKind,
    pub section: PlanSection,
    pub depends_on: Vec<PlanThreadId>,
    pub owned_files: Vec<String>,
    pub read_only_refs: Vec<String>,
    pub est_peak_context: u64,
    pub run_why: String,
    pub review_why: String,
    pub prompt: String,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub declared_wave: Option<u64>,
    pub run_role: ModelRoleId,
    pub review_role: ModelRoleId,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub run_hint: Option<ModelHint>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub review_hint: Option<ModelHint>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub run_model: Option<Pin>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub review_model: Option<Pin>,
    pub review_fresh: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceSpan {
    pub start: u64,
    pub end: u64,
    pub line: PositiveInt,
}

impl<'de> Deserialize<'de> for SourceSpan {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            start: u64,
            end: u64,
            line: PositiveInt,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.start > raw.end {
            return Err(de::Error::custom("SourceSpan requires start <= end"));
        }
        Ok(Self {
            start: raw.start,
            end: raw.end,
            line: raw.line,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSourceMap {
    pub section: SourceSpan,
    pub header: SourceSpan,
    pub metadata: SourceSpan,
    pub prompt: SourceSpan,
    pub fields: BTreeMap<String, SourceSpan>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ParseDiagnosticCode {
    Format,
    Incomplete,
    Limit,
    DuplicateId,
    Dependency,
    Cycle,
    Stage,
    Ownership,
    Glob,
    Conflict,
    Budget,
    Summary,
    Role,
    Effort,
    Fresh,
    Policy,
    Stale,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ParseDiagnosticSeverity {
    Error,
    Warning,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseDiagnostic {
    pub code: ParseDiagnosticCode,
    pub severity: ParseDiagnosticSeverity,
    pub line: PositiveInt,
    pub column: PositiveInt,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_id: Option<PlanThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub related_ids: Option<Vec<PlanThreadId>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub field: Option<String>,
    pub message: String,
    pub fix: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRolePin {
    pub role: ModelRoleId,
    pub pin: Pin,
}

/// At most one pin per model role.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct ModelRolePins(pub Vec<ModelRolePin>);

impl<'de> Deserialize<'de> for ModelRolePins {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let entries = Vec::<ModelRolePin>::deserialize(deserializer)?;
        let mut seen = BTreeSet::new();
        for entry in &entries {
            if !seen.insert(entry.role.as_str()) {
                return Err(de::Error::custom(
                    "ModelRolePins allows at most one pin per role",
                ));
            }
        }
        Ok(Self(entries))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanSourceMap {
    pub section_a: SourceSpan,
    pub threads: Vec<ThreadSourceMap>,
}

pub(crate) fn unique_thread_ids<'a>(ids: impl IntoIterator<Item = &'a PlanThreadId>) -> bool {
    let mut seen = BTreeSet::new();
    ids.into_iter().all(|id| seen.insert(id.as_str().to_ascii_lowercase()))
}

pub(crate) fn thread_ids<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    let ids = Vec::<String>::deserialize(d)?;
    if !ids.iter().all(|id| is_valid_plan_thread_id(id)) {
        return Err(de::Error::custom("invalid PlanThreadId"));
    }
    Ok(ids)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanDocument {
    pub title: String,
    pub budget: BudgetConfig,
    pub roles: ModelRolePins,
    pub threads: Vec<ThreadNode>,
    pub source_map: PlanSourceMap,
}

impl<'de> Deserialize<'de> for PlanDocument {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            title: String,
            budget: BudgetConfig,
            roles: ModelRolePins,
            threads: Vec<ThreadNode>,
            source_map: PlanSourceMap,
        }
        let raw = Raw::deserialize(deserializer)?;
        if !unique_thread_ids(raw.threads.iter().map(|t| &t.id)) {
            return Err(de::Error::custom("duplicate plan thread ID"));
        }
        if raw.threads.len() != raw.source_map.threads.len() {
            return Err(de::Error::custom(
                "PlanDocument requires one sourceMap entry per thread",
            ));
        }
        Ok(Self {
            title: raw.title,
            budget: raw.budget,
            roles: raw.roles,
            threads: raw.threads,
            source_map: raw.source_map,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphEdge {
    pub from: PlanThreadId,
    pub to: PlanThreadId,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphAnalysis {
    pub edges: Vec<GraphEdge>,
    pub waves: Vec<Vec<PlanThreadId>>,
    pub critical_path: Vec<PlanThreadId>,
    pub max_parallelism: u64,
    pub initial_frontier: Vec<PlanThreadId>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionPlanGraph {
    pub document: PlanDocument,
    pub analysis: GraphAnalysis,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModel {
    pub instance_id: ProviderInstanceId,
    pub model: TrimmedNonEmptyString,
    pub option_descriptors: Vec<ProviderOptionDescriptor>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub default_options: Option<Vec<ProviderOptionSelection>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub option_id: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub efforts: Option<Vec<TrimmedNonEmptyString>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub review_efforts: Option<Vec<TrimmedNonEmptyString>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnavailableRole {
    pub role: ModelRoleId,
    pub effort: TrimmedNonEmptyString,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutingContext {
    pub catalog: Vec<CatalogModel>,
    pub defaults: ModelRolePins,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub unavailable_roles: Option<Vec<UnavailableRole>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub project_default: Option<ModelSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub policy_required: Option<bool>,
    pub roles_revision: u64,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub policy_snapshot: Option<String>,
}

/// Frozen v1 review policy: `freshContext = true`, `inputs = ["acceptance","ownedDiff","testOutput"]`,
/// `maxPasses = 1`, `maxFixCycles = 2`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewPolicy {
    pub fresh_context: bool,
    pub inputs: [String; 3],
    pub max_passes: u8,
    pub max_fix_cycles: u8,
}

impl ReviewPolicy {
    pub fn v1() -> Self {
        Self {
            fresh_context: true,
            inputs: [
                "acceptance".to_owned(),
                "ownedDiff".to_owned(),
                "testOutput".to_owned(),
            ],
            max_passes: REVIEW_MAX_PASSES,
            max_fix_cycles: REVIEW_MAX_FIX_CYCLES,
        }
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        if !self.fresh_context {
            return Err("ReviewPolicy requires freshContext = true");
        }
        if self.inputs != ["acceptance", "ownedDiff", "testOutput"] {
            return Err(
                "ReviewPolicy requires exact inputs [\"acceptance\", \"ownedDiff\", \"testOutput\"]",
            );
        }
        if self.max_passes != REVIEW_MAX_PASSES {
            return Err("ReviewPolicy requires maxPasses = 1");
        }
        if self.max_fix_cycles != REVIEW_MAX_FIX_CYCLES {
            return Err("ReviewPolicy requires maxFixCycles = 2");
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for ReviewPolicy {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            fresh_context: bool,
            inputs: Vec<String>,
            max_passes: u8,
            max_fix_cycles: u8,
        }
        let raw = Raw::deserialize(deserializer)?;
        let inputs: [String; 3] = raw.inputs.try_into().map_err(|_| {
            de::Error::custom(
                "ReviewPolicy requires exact inputs [\"acceptance\", \"ownedDiff\", \"testOutput\"]",
            )
        })?;
        let policy = Self {
            fresh_context: raw.fresh_context,
            inputs,
            max_passes: raw.max_passes,
            max_fix_cycles: raw.max_fix_cycles,
        };
        policy.validate().map_err(de::Error::custom)?;
        Ok(policy)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningPromptConfig {
    pub roles: Vec<ModelRoleId>,
    pub budget: BudgetConfig,
    pub review_policy: ReviewPolicy,
    pub handoff_max_words: u32,
}

impl<'de> Deserialize<'de> for PlanningPromptConfig {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            roles: Vec<ModelRoleId>,
            budget: BudgetConfig,
            review_policy: ReviewPolicy,
            handoff_max_words: u32,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.handoff_max_words != HANDOFF_MAX_WORDS {
            return Err(de::Error::custom(
                "PlanningPromptConfig requires handoffMaxWords = 250",
            ));
        }
        Ok(Self {
            roles: raw.roles,
            budget: raw.budget,
            review_policy: raw.review_policy,
            handoff_max_words: raw.handoff_max_words,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeclaredPhase {
    pub phase_id: String,
    pub ordinal: usize,
    pub label: String,
    #[serde(deserialize_with = "thread_ids")]
    pub thread_ids: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PhaseBarrierPolicy {
    #[default]
    StrictPhaseBarrier,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RepoAccessMode {
    ReadWrite,
    ReadOnly,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RepositoryBinding {
    pub repo_id: String,
    pub workspace_root: String,
    pub base_revision: Option<String>,
    pub access: RepoAccessMode,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RepoScopedPath {
    pub repo_id: String,
    pub path: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExternalGateKind {
    HumanLegal,
    HumanOperational,
    ReleaseQualification,
    Custom,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExternalGateSpec {
    pub gate_id: String,
    pub label: String,
    pub kind: ExternalGateKind,
    #[serde(default = "default_human_only")]
    pub human_only: bool,
    #[serde(deserialize_with = "thread_ids")]
    pub required_by_threads: Vec<String>,
}

fn default_human_only() -> bool {
    true
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledThread {
    pub id: PlanThreadId,
    pub display_label: String,
    pub title: String,
    pub kind: ThreadKind,
    pub section: PlanSection,
    pub depends_on: Vec<PlanThreadId>,
    pub owned_files: Vec<String>,
    pub read_only_refs: Vec<String>,
    pub est_peak_context: u64,
    pub run_why: String,
    pub review_why: String,
    pub prompt: String,
    pub run: ModelRoleAssignment,
    pub review: ModelRoleAssignment,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledExecutionPlan {
    pub version: u32,
    pub environment_id: EnvironmentId,
    pub project_id: ProjectId,
    pub title: TrimmedNonEmptyString,
    pub budget: BudgetConfig,
    pub review_policy: ReviewPolicy,
    pub handoff_max_words: u32,
    pub threads: Vec<CompiledThread>,
    pub edges: Vec<GraphEdge>,
    pub waves: Vec<Vec<PlanThreadId>>,
    pub critical_path: Vec<PlanThreadId>,
    pub max_parallelism: u64,
    pub initial_frontier: Vec<PlanThreadId>,
    pub roles_revision: u64,
    pub policy_snapshot: Option<String>,
}

impl CompiledExecutionPlan {
    /// Computed visualization only. The v1 wire name is `waves`, not a phase barrier.
    pub fn dag_layers(&self) -> &[Vec<PlanThreadId>] {
        &self.waves
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        if self.version != 1 {
            return Err("CompiledExecutionPlan requires version = 1");
        }
        if self.handoff_max_words != HANDOFF_MAX_WORDS {
            return Err("CompiledExecutionPlan requires handoffMaxWords = 250");
        }
        self.budget.validate()?;
        self.review_policy.validate()?;

        if !unique_thread_ids(self.threads.iter().map(|t| &t.id)) {
            return Err("CompiledExecutionPlan contains duplicate compiled thread IDs");
        }
        let ids: BTreeSet<_> = self.threads.iter().map(|t| &t.id).collect();
        let known = |id: &PlanThreadId| ids.contains(id);
        if !self
            .threads
            .iter()
            .all(|t| t.depends_on.iter().all(known))
            || !self.edges.iter().all(|e| known(&e.from) && known(&e.to))
            || !self.waves.iter().all(|w| w.iter().all(known))
            || !self.critical_path.iter().all(known)
            || !self.initial_frontier.iter().all(known)
        {
            return Err("each thread reference must resolve to a unique compiled thread");
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for CompiledExecutionPlan {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        // Never silently downgrade a multi-repository or gated plan to one workspace.
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            version: u32,
            environment_id: EnvironmentId,
            project_id: ProjectId,
            title: TrimmedNonEmptyString,
            budget: BudgetConfig,
            review_policy: ReviewPolicy,
            handoff_max_words: u32,
            threads: Vec<CompiledThread>,
            edges: Vec<GraphEdge>,
            #[serde(alias = "dagLayers")]
            waves: Vec<Vec<PlanThreadId>>,
            critical_path: Vec<PlanThreadId>,
            max_parallelism: u64,
            initial_frontier: Vec<PlanThreadId>,
            roles_revision: u64,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            policy_snapshot: Option<String>,
        }
        let raw = Raw::deserialize(deserializer)?;
        let plan = Self {
            version: raw.version,
            environment_id: raw.environment_id,
            project_id: raw.project_id,
            title: raw.title,
            budget: raw.budget,
            review_policy: raw.review_policy,
            handoff_max_words: raw.handoff_max_words,
            threads: raw.threads,
            edges: raw.edges,
            waves: raw.waves,
            critical_path: raw.critical_path,
            max_parallelism: raw.max_parallelism,
            initial_frontier: raw.initial_frontier,
            roles_revision: raw.roles_revision,
            policy_snapshot: raw.policy_snapshot,
        };
        plan.validate().map_err(de::Error::custom)?;
        Ok(plan)
    }
}

/// Flat extension of the v1 plan. Keeping the v1 struct intact also preserves single-workspace
/// Rust literals; a Serde default alone would only preserve JSON readers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompiledRunPlan {
    pub plan: CompiledExecutionPlan,
    /// Empty selects the project's original single workspace.
    pub repositories: Vec<RepositoryBinding>,
    pub declared_phases: Vec<DeclaredPhase>,
    pub phase_barrier_policy: PhaseBarrierPolicy,
    pub external_gates: Vec<ExternalGateSpec>,
}

impl CompiledRunPlan {
    pub fn validate(&self) -> Result<(), &'static str> {
        self.plan.validate()?;
        self.validate_bindings()
    }

    fn validate_bindings(&self) -> Result<(), &'static str> {
        let mut repo_ids = BTreeSet::new();
        for repo in &self.repositories {
            if !repo_ids.insert(&repo.repo_id) {
                return Err("duplicate repository ID");
            }
        }
        if self.declared_phases.is_empty() && self.external_gates.is_empty() {
            return Ok(());
        }

        let mut phases: BTreeMap<_, _> = self
            .plan
            .threads
            .iter()
            .map(|thread| (thread.id.as_str(), None))
            .collect();
        let mut phase_ids = BTreeSet::new();
        let mut ordinals = BTreeSet::new();
        for phase in &self.declared_phases {
            if !phase_ids.insert(&phase.phase_id) || !ordinals.insert(phase.ordinal) {
                return Err("duplicate phase ID or ordinal");
            }
            for id in &phase.thread_ids {
                let slot = phases.get_mut(id.as_str()).ok_or("unknown phase thread")?;
                if slot.replace(phase.ordinal).is_some() {
                    return Err("a thread may belong to only one phase");
                }
            }
        }
        if !self.declared_phases.is_empty() {
            if phases.values().any(Option::is_none) {
                return Err("declared phases must cover all compiled threads");
            }
            let ordered = |from: &PlanThreadId, to: &PlanThreadId| {
                phases.get(from.as_str()) <= phases.get(to.as_str())
            };
            if self.plan.threads.iter().any(|thread| {
                thread.depends_on.iter().any(|dep| !ordered(dep, &thread.id))
            }) || self.plan.edges.iter().any(|edge| !ordered(&edge.from, &edge.to))
            {
                return Err("a thread cannot depend on a later phase");
            }
        }
        let mut gate_ids = BTreeSet::new();
        for gate in &self.external_gates {
            if !gate_ids.insert(&gate.gate_id) {
                return Err("duplicate external gate ID");
            }
            if !gate
                .required_by_threads
                .iter()
                .all(|id| phases.contains_key(id.as_str()))
            {
                return Err("external gate references an unknown compiled thread");
            }
        }
        Ok(())
    }
}

impl Serialize for CompiledRunPlan {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if self.repositories.is_empty()
            && self.declared_phases.is_empty()
            && self.external_gates.is_empty()
        {
            return self.plan.serialize(serializer);
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Wire<'a> {
            #[serde(flatten)]
            plan: &'a CompiledExecutionPlan,
            #[serde(skip_serializing_if = "<[_]>::is_empty")]
            repositories: &'a [RepositoryBinding],
            #[serde(skip_serializing_if = "<[_]>::is_empty")]
            declared_phases: &'a [DeclaredPhase],
            phase_barrier_policy: PhaseBarrierPolicy,
            #[serde(skip_serializing_if = "<[_]>::is_empty")]
            external_gates: &'a [ExternalGateSpec],
        }
        Wire {
            plan: &self.plan,
            repositories: &self.repositories,
            declared_phases: &self.declared_phases,
            phase_barrier_policy: self.phase_barrier_policy,
            external_gates: &self.external_gates,
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for CompiledRunPlan {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            #[serde(flatten)]
            plan: CompiledExecutionPlan,
            #[serde(default)]
            repositories: Vec<RepositoryBinding>,
            #[serde(default)]
            declared_phases: Vec<DeclaredPhase>,
            #[serde(default)]
            phase_barrier_policy: PhaseBarrierPolicy,
            #[serde(default)]
            external_gates: Vec<ExternalGateSpec>,
        }
        let raw = Raw::deserialize(deserializer)?;
        let plan = Self {
            plan: raw.plan,
            repositories: raw.repositories,
            declared_phases: raw.declared_phases,
            phase_barrier_policy: raw.phase_barrier_policy,
            external_gates: raw.external_gates,
        };
        plan.validate_bindings().map_err(de::Error::custom)?;
        Ok(plan)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedPlan {
    pub plan_id: PlanId,
    pub created_at: IsoDateTime,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub source_thread_id: Option<ThreadId>,
    pub source: String,
    pub compiled: CompiledExecutionPlan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedPlanSummary {
    pub plan_id: PlanId,
    pub created_at: IsoDateTime,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub source_thread_id: Option<ThreadId>,
    pub environment_id: EnvironmentId,
    pub project_id: ProjectId,
    pub title: TrimmedNonEmptyString,
    pub thread_count: u64,
}

/// 1. `executionPlans.context`
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionPlansContextInput {
    pub project_id: ProjectId,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionPlansContextResult {
    pub environment_id: EnvironmentId,
    pub routing: RoutingContext,
    pub planning_prompt: PlanningPromptConfig,
}

/// Bounded page limit (`1..=25`) shared by `executionPlans.list` and `executionRuns.list`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct PageLimit25(u8);

impl PageLimit25 {
    pub fn new(limit: u8) -> Result<Self, &'static str> {
        if (1..=(EXECUTION_PLANS_PAGE_LIMIT as u8)).contains(&limit) {
            Ok(Self(limit))
        } else {
            Err("page limit must be between 1 and 25")
        }
    }

    pub fn get(self) -> u8 {
        self.0
    }
}

impl<'de> Deserialize<'de> for PageLimit25 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = u8::deserialize(deserializer)?;
        Self::new(value).map_err(de::Error::custom)
    }
}

/// 2. `executionPlans.list`
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionPlansListInput {
    pub project_id: ProjectId,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub cursor: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub limit: Option<PageLimit25>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionPlansListResult {
    pub plans: Vec<PreparedPlanSummary>,
    pub next_cursor: Option<TrimmedNonEmptyString>,
}

impl<'de> Deserialize<'de> for ExecutionPlansListResult {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            plans: Vec<PreparedPlanSummary>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            next_cursor: Option<TrimmedNonEmptyString>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.plans.len() > EXECUTION_PLANS_PAGE_LIMIT {
            return Err(de::Error::custom(
                "ExecutionPlansListResult.plans exceeds maximum page size of 25",
            ));
        }
        Ok(Self {
            plans: raw.plans,
            next_cursor: raw.next_cursor,
        })
    }
}

/// 3. `executionPlans.get`
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionPlansGetInput {
    pub project_id: ProjectId,
    pub plan_id: PlanId,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionPlansGetResult {
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub plan: Option<PreparedPlan>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BindingCheckResult {
    pub thread_id: PlanThreadId,
    pub run: ModelRoleAssignment,
    pub review: ModelRoleAssignment,
}

/// At most one binding per plan thread ID.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct ThreadBindings(pub Vec<BindingCheckResult>);

impl<'de> Deserialize<'de> for ThreadBindings {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let bindings = Vec::<BindingCheckResult>::deserialize(deserializer)?;
        if !unique_thread_ids(bindings.iter().map(|b| &b.thread_id)) {
            return Err(de::Error::custom("expected at most one binding per plan threadId"));
        }
        Ok(Self(bindings))
    }
}

/// 4. `executionPlans.check`
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionPlansCheckInput {
    pub project_id: ProjectId,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub source_thread_id: Option<ThreadId>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionPlansCheckResult {
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub graph: Option<ExecutionPlanGraph>,
    pub diagnostics: Vec<ParseDiagnostic>,
    pub bindings: ThreadBindings,
    pub roles_revision: u64,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub policy_snapshot: Option<String>,
}

/// 5. `executionPlans.prepare`
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionPlansPrepareInput {
    pub project_id: ProjectId,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub source_thread_id: Option<ThreadId>,
    pub request_id: TrimmedNonEmptyString,
    pub expected_roles_revision: u64,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub expected_policy_snapshot: Option<String>,
    pub expected_bindings: ThreadBindings,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionPlansPrepareResult {
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub plan: Option<PreparedPlan>,
    pub diagnostics: Vec<ParseDiagnostic>,
}

/// 6. `executionPlans.delete`
pub type ExecutionPlansDeleteInput = ExecutionPlansGetInput;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionPlansDeleteResult {
    pub deleted: bool,
}

/// 7. `executionPlans.setDefaults`
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionPlansSetDefaultsInput {
    pub project_id: ProjectId,
    pub expected_revision: u64,
    pub defaults: ModelRolePins,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionPlansSetDefaultsResult {
    pub roles_revision: u64,
    pub defaults: ModelRolePins,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExecutionPlanStaleResolutionReason {
    RolesRevision,
    PolicySnapshot,
    Bindings,
}

/// Tagged error for stale execution-plan resolution (`_tag: "ExecutionPlanStaleResolutionError"`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "_tag")]
pub enum ExecutionPlanStaleResolutionError {
    #[serde(rename = "ExecutionPlanStaleResolutionError")]
    ExecutionPlanStaleResolutionError {
        reason: ExecutionPlanStaleResolutionReason,
        detail: String,
    },
}

/// 8. `executionPlans.commissioning`
pub type ExecutionPlansCommissioningInput = ExecutionPlansContextInput;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommissioningProfileReport {
    pub available: bool,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub model: Option<String>,
    pub efforts: Vec<String>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyCommissioningReport {
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub policy_pack_id: Option<String>,
    pub enabled: bool,
    pub commissioned: bool,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub routing_mode: Option<String>,
    pub model_slug_mismatches: Vec<String>,
    pub read_only_profile: CommissioningProfileReport,
    pub scoped_profile: CommissioningProfileReport,
}

pub type ExecutionPlansCommissioningResult = PolicyCommissioningReport;
