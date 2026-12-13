use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use crate::contracts::canicode_policy::{DeclarativeRule, EffortLevel, Role, TierClass, UsdMicros};

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct PackPolicyDocument {
    pub schema_version: String,
    pub rules: Vec<DeclarativeRule>,
    pub settings: PackSettings,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct PackSettings {
    pub enabled: bool,
    pub commissioning_required: bool,
    pub default_route: String,
    pub default_effort: EffortLevel,
    pub allowed_tier_classes: Vec<TierClass>,
    pub allowed_execution_modes: Vec<ExecutionModeBinding>,
    pub premium_efforts_requiring_grant: Vec<EffortLevel>,
    pub context: ContextLimits,
    pub phase: PhaseLimits,
    pub delegation: DelegationLimits,
    pub recovery: RecoverySettings,
    pub routing: RoutingSettings,
    pub review: ReviewSettings,
    pub optimization: OptimizationSettings,
    pub output: OutputLimits,
    pub visual_hints: VisualHints,
    pub auxiliary_inference: AuxiliaryInference,
    pub objective_budget_usd_micros: Option<UsdMicros>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum ExecutionModeBinding {
    Standard,
    #[serde(rename = "background_2h")] Background2h,
    #[serde(rename = "background_8h")] Background8h,
    Batch,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum AuxiliaryInference { DisabledUnlessRegistered }
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum RoutingMode { ObservationOnly, Enabled }
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum ExactCountMode { ExactOrBlock }

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct ContextLimits {
    pub input_soft_tokens: u64,
    pub input_hard_tokens: u64,
    pub output_reserve_tokens: u64,
    pub checkpoint_reserve_tokens: u64,
    pub counting_mode: ExactCountMode,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct PhaseLimits {
    pub soft_turns: u32,
    pub hard_turns: u32,
    pub soft_active_seconds: u64,
    pub hard_active_seconds: u64,
    pub exclude_queue_and_approval_wait: bool,
}

impl PhaseLimits {
    pub(super) fn valid(&self) -> bool {
        use crate::provider::acp::{MAX_PHASE_ACTIVE_SECONDS, MAX_PHASE_TURNS};
        self.exclude_queue_and_approval_wait
            && 0 < self.soft_turns
            && self.soft_turns < self.hard_turns
            && self.hard_turns <= MAX_PHASE_TURNS
            && 0 < self.soft_active_seconds
            && self.soft_active_seconds < self.hard_active_seconds
            && self.hard_active_seconds <= MAX_PHASE_ACTIVE_SECONDS
    }

    #[cfg(feature = "wire-guard")]
    pub(super) fn budget(&self) -> Option<crate::provider::acp::PhaseBudget> {
        self.valid().then(|| {
            crate::provider::acp::PhaseBudget::from_seconds(
                self.soft_turns,
                self.hard_turns,
                self.soft_active_seconds,
                self.hard_active_seconds,
            )
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct DelegationLimits {
    pub max_coordinator_layers: u32,
    pub max_active_leaves: u32,
    pub scheduler_owner: String,
    pub unregistered_spawns_allowed: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct RecoverySettings {
    pub max_transient_retries_per_operation: u32,
    pub authority: String,
    pub model_idempotency_boolean_authorizes: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct RoutingSettings {
    pub mode: RoutingMode,
    pub minimum_savings_fraction: f64,
    pub unknown_economics_route: String,
    pub explicit_ineligible_action: String,
    pub capability_failure_action: String,
    pub budget_repair_passes: u32,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct ReviewSettings {
    pub route: String,
    pub effort: EffortLevel,
    pub max_review_passes: u32,
    pub same_model_second_pass: bool,
    pub external_gate_substitutable: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct OptimizationSettings {
    pub max_iterations: u32,
    pub plateau_patience: u32,
    pub default_effort: EffortLevel,
    pub plateau_effort: EffortLevel,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct OutputLimits {
    pub spill_bytes: u64,
    pub spill_lines: u32,
    pub summary_bytes: u64,
    pub raw_artifact_max_bytes: u64,
    pub result_summary_max_words: u32,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct VisualHints {
    pub enabled_by_default: bool,
    pub max_interventions_per_phase: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct PackCapabilityCatalog {
    pub schema_version: String,
    pub observed_at: Option<String>,
    pub canicode_commit: Option<String>,
    pub adapter_version: Option<String>,
    pub account_verified: bool,
    pub production_ready: bool,
    pub routes: Vec<RouteBinding>,
    pub notes: Vec<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct RouteBinding {
    pub route_id: String,
    pub provider: String,
    pub provider_model_id: String,
    pub display_model_id: String,
    pub allowed_roles: Vec<Role>,
    pub allowed_efforts: Vec<EffortLevel>,
    pub requires_grant: Vec<EffortLevel>,
    pub allowed_tier_classes: Vec<TierClass>,
    pub account_available: ObservationStatus,
    pub configuration_update: ObservationStatus,
    pub exact_input_count: ObservationStatus,
    pub discounted_background_windows: Vec<BackgroundWindow>,
    pub batch_verified: bool,
    pub persistent_verified: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum ObservationStatus { Unknown, Supported, Unsupported }
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub enum BackgroundWindow {
    #[serde(rename = "2h")] TwoHours,
    #[serde(rename = "8h")] EightHours,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct RateCatalog {
    pub schema_version: String,
    pub rate_card_id: String,
    pub currency: String,
    pub unit: String,
    pub effective_from: Option<String>,
    pub billing_route: String,
    pub verified: bool,
    pub source_urls: Vec<String>,
    pub entries: Vec<RateEntry>,
    pub notes: Vec<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct RateEntry {
    pub route_id: String,
    pub context_bracket: String,
    pub execution_mode: ExecutionModeBinding,
    pub uncached_input: Option<String>,
    pub cached_input: Option<String>,
    pub cache_write_30m: Option<String>,
    pub cache_write_12h: Option<String>,
    pub output: Option<String>,
}
