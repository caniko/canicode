#![forbid(unsafe_code)]

//! Read-only `ExecutionPlanRouting` matching `apps/server/src/executionPlans/Routing.ts`.
//!
//! Enforces:
//! - Exact reasoning `optionId`: `"thinking"` for `ohmypi`, `"effort"` for Claude
//! - Rejects `"auto"` on policy-governed `ohmypi` bindings
//! - Calls read-only `PolicyRouteEvaluator` with `isolated_read_only: true` for reviewers
//! - Structurally guarantees ZERO `PolicySink` writes (`record_*`, `plan`) or `CoreSink` calls
//! - Rejects policy redirects, snapshot drift mid-check, swapped roles, nonstandard modes,
//!   and linked-worktree reviewer targets lacking required `supplied_only.v1` / read-only grants

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;

use async_trait::async_trait;
use canicode_protocol::execution_plans::{
    BindingCheckResult, CatalogModel, ModelRoleAssignment, ModelRolePin, ModelRolePins,
    ParseDiagnostic, ParseDiagnosticCode, ParseDiagnosticSeverity, RoutingContext, UnavailableRole,
};
use canicode_protocol::primitives::{
    ModelSelection, PositiveInt, ProjectId as ProtocolProjectId, ProviderDriverKind,
    ProviderInstanceId, ProviderOptionDescriptor, ProviderOptionSelection,
    ProviderOptionSelectionValue, SelectProviderOptionRole, TrimmedNonEmptyString,
};
use thiserror::Error;

use crate::execution_plans::repository::{ExecutionPlansRepoError, ExecutionPlansRepository};
use crate::traits::{ProjectId, TraitError};

const REASONING_IDS: [&str; 4] = ["thinking", "effort", "reasoningEffort", "thought_level"];
const LEDGER_EFFORTS: [&str; 6] = ["low", "medium", "high", "xhigh", "max", "persistent"];

#[derive(Debug, Error)]
pub enum RoutingError {
    #[error("project not found: {0}")]
    ProjectNotFound(String),
    #[error("trait error: {0}")]
    Trait(#[from] TraitError),
    #[error("repository error: {0}")]
    Repo(#[from] ExecutionPlansRepoError),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PolicyRouteRole {
    Leaf,
    Coordinator,
    Reviewer,
}

impl PolicyRouteRole {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Leaf => "leaf",
            Self::Coordinator => "coordinator",
            Self::Reviewer => "reviewer",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PolicyRouteRequest {
    pub model: String,
    pub role: PolicyRouteRole,
    pub effort: String,
    pub mode: String,
    pub grant: bool,
    pub isolated_read_only: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PolicyRouteDecision {
    pub snapshot: String,
    pub allowed: bool,
    pub plan_model: String,
    pub plan_driver: String,
    pub plan_route: String,
}

/// Strictly read-only policy route evaluator invoked by `ExecutionPlanRouting` during
/// `context`, `check`, `prepare`, and `setDefaults`. Never mutates `PolicySink` or `CoreSink`.
#[async_trait]
pub trait PolicyRouteEvaluator: Send + Sync {
    async fn evaluate_route(
        &self,
        project_id: &ProjectId,
        request: PolicyRouteRequest,
    ) -> Result<PolicyRouteDecision, TraitError>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IsolationProfileDescriptor {
    pub model: String,
    pub efforts: Vec<String>,
    pub reviewer_efforts: Option<Vec<String>>,
    pub read_only_disabled: bool,
    pub existing_worktree: bool,
    pub supplied_only_v1: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoutingModelEntry {
    pub slug: String,
    pub option_descriptors: Vec<ProviderOptionDescriptor>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoutingProviderEntry {
    pub instance_id: ProviderInstanceId,
    pub driver: ProviderDriverKind,
    pub enabled: bool,
    pub installed: bool,
    pub available: bool,
    pub authenticated: bool,
    pub models: Vec<RoutingModelEntry>,
    pub hidden_models: BTreeSet<String>,
    pub scoped_profile: Option<IsolationProfileDescriptor>,
    pub read_only_profile: Option<IsolationProfileDescriptor>,
    /// Optional explicit `supplied_only.v1` grants keyed by model slug -> allowed efforts.
    pub supplied_only_v1_grants: BTreeMap<String, Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoutingCatalogSnapshot {
    pub policy_required: bool,
    pub managed_reviews: bool,
    pub project_default: Option<ModelSelection>,
    pub providers: Vec<RoutingProviderEntry>,
}

/// Read-only source of project/provider routing catalog snapshots.
#[async_trait]
pub trait RoutingCatalogSource: Send + Sync {
    async fn load_routing_catalog(
        &self,
        project_id: &ProjectId,
    ) -> Result<Option<RoutingCatalogSnapshot>, TraitError>;

    async fn project_default_selection(
        &self,
        project_id: &ProjectId,
    ) -> Result<Option<ModelSelection>, TraitError>;
}

#[derive(Clone, Debug)]
struct Candidate {
    instance_id: ProviderInstanceId,
    driver: ProviderDriverKind,
    model: RoutingModelEntry,
    option_id: String,
    option_choices: Vec<String>,
    option_current_value: Option<String>,
    /// `None` = unmanaged host; `Some(vec)` = enforced read-only reviewer efforts.
    isolated_efforts: Option<Vec<String>>,
    /// Granted `supplied_only.v1` efforts for this model, if any.
    supplied_only_v1_efforts: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CheckBindingsOutput {
    pub results: Vec<BindingCheckResult>,
    pub diagnostics: Vec<ParseDiagnostic>,
    pub policy_snapshot: Option<String>,
}

/// Returns the authoritative reasoning option descriptor for `(driver, model)`.
///
/// Exact invariants:
/// - `ohmypi` MUST use `"thinking"`
/// - Claude (`claudeAgent` / `claude`) MUST use `"effort"`
/// - Other drivers select `role == Reasoning`, falling back to conventional reasoning IDs.
pub fn reasoning_option<'a>(
    driver: &str,
    descriptors: &'a [ProviderOptionDescriptor],
) -> Option<(&'a str, Vec<String>, Option<String>)> {
    let required_id = match driver {
        "ohmypi" => Some("thinking"),
        "claudeAgent" | "claude" => Some("effort"),
        _ => None,
    };
    let mut conventional: Option<(&'a str, Vec<String>, Option<String>)> = None;
    for desc in descriptors {
        let ProviderOptionDescriptor::Select {
            id,
            options,
            current_value,
            role,
            ..
        } = desc
        else {
            continue;
        };
        if *role == Some(SelectProviderOptionRole::Mode) {
            continue;
        }
        let choices = options.iter().map(|c| c.id.as_str().to_owned()).collect::<Vec<_>>();
        let cur = current_value.as_ref().map(|v| v.as_str().to_owned());
        if let Some(req) = required_id {
            if id.as_str() == req {
                return Some((id.as_str(), choices, cur));
            }
            continue;
        }
        if *role == Some(SelectProviderOptionRole::Reasoning) {
            return Some((id.as_str(), choices, cur));
        }
        if REASONING_IDS.contains(&id.as_str()) {
            conventional = Some((id.as_str(), choices, cur));
        }
    }
    conventional
}

fn requests_nonstandard_mode(
    descriptors: &[ProviderOptionDescriptor],
    selection: &ModelSelection,
) -> bool {
    let Some(opts) = &selection.options else {
        return false;
    };
    for opt in &opts.0 {
        match &opt.value {
            ProviderOptionSelectionValue::Boolean(false) => continue,
            ProviderOptionSelectionValue::String(s) if s.as_str() == "standard" => continue,
            _ => {}
        }
        let is_mode = descriptors.iter().any(|d| match d {
            ProviderOptionDescriptor::Select { id, role, .. } => {
                id.as_str() == opt.id.as_str() && *role == Some(SelectProviderOptionRole::Mode)
            }
            ProviderOptionDescriptor::Boolean { id, role, .. } => {
                id.as_str() == opt.id.as_str() && role.is_some()
            }
        });
        if is_mode {
            return true;
        }
    }
    false
}

fn validate_model_options(
    descriptors: &[ProviderOptionDescriptor],
    options: Option<&[ProviderOptionSelection]>,
) -> Result<Vec<ProviderOptionSelection>, &'static str> {
    let Some(opts) = options else {
        return Ok(Vec::new());
    };
    let mut validated = Vec::with_capacity(opts.len());
    let mut seen = BTreeSet::new();
    for sel in opts {
        if !seen.insert(sel.id.as_str()) {
            return Err("duplicate option selection");
        }
        let Some(desc) = descriptors.iter().find(|d| match d {
            ProviderOptionDescriptor::Select { id, .. }
            | ProviderOptionDescriptor::Boolean { id, .. } => id.as_str() == sel.id.as_str(),
        }) else {
            return Err("unknown model option");
        };
        match (desc, &sel.value) {
            (
                ProviderOptionDescriptor::Select { options, .. },
                ProviderOptionSelectionValue::String(val),
            ) => {
                if !options.iter().any(|choice| choice.id == *val) {
                    return Err("unsupported option value");
                }
            }
            (
                ProviderOptionDescriptor::Boolean { .. },
                ProviderOptionSelectionValue::Boolean(_),
            ) => {}
            _ => return Err("option value type mismatch"),
        }
        validated.push(sel.clone());
    }
    Ok(validated)
}

fn delegation_effort(driver: &str, option_id: &str, tier: &str) -> Option<String> {
    // Policy-governed ohmypi MUST reject "auto" and map only explicit ledger efforts.
    if driver == "ohmypi" && (option_id != "thinking" || tier == "auto") {
        return None;
    }
    if (driver == "claudeAgent" || driver == "claude") && option_id != "effort" {
        return None;
    }
    LEDGER_EFFORTS
        .contains(&tier)
        .then(|| tier.to_owned())
}

pub fn policy_role_for(role: &str) -> PolicyRouteRole {
    if role == "reviewer" || role.starts_with("reviewer_") {
        PolicyRouteRole::Reviewer
    } else if role == "contract_architect" || role == "integrator" || role == "coordinator" {
        PolicyRouteRole::Coordinator
    } else {
        PolicyRouteRole::Leaf
    }
}

fn catalog_descriptors(
    candidate: &Candidate,
    efforts: &[String],
    review_efforts: &[String],
) -> Vec<ProviderOptionDescriptor> {
    if efforts.len() == candidate.option_choices.len() {
        return candidate.model.option_descriptors.clone();
    }
    candidate
        .model
        .option_descriptors
        .iter()
        .map(|desc| match desc {
            ProviderOptionDescriptor::Select {
                id,
                label,
                description,
                options,
                current_value,
                prompt_injected_values,
                role,
            } if id.as_str() == candidate.option_id => {
                let filtered: Vec<_> = options
                    .iter()
                    .filter(|c| efforts.iter().any(|e| e == c.id.as_str()) || review_efforts.iter().any(|e| e == c.id.as_str()))
                    .cloned()
                    .collect();
                let next_current = current_value
                    .as_ref()
                    .filter(|cv| filtered.iter().any(|c| &c.id == *cv))
                    .cloned();
                ProviderOptionDescriptor::Select {
                    id: id.clone(),
                    label: label.clone(),
                    description: description.clone(),
                    options: filtered,
                    current_value: next_current,
                    prompt_injected_values: prompt_injected_values.clone(),
                    role: *role,
                }
            }
            other => other.clone(),
        })
        .collect()
}

/// Per-check read-only policy preflight state. Never reused across separate checks.
struct PolicyPreflightSession<'a> {
    project_id: &'a ProjectId,
    evaluator: &'a dyn PolicyRouteEvaluator,
    decisions: HashMap<(String, String, PolicyRouteRole, String), bool>,
    snapshot: Option<String>,
    unavailable: bool,
}

impl<'a> PolicyPreflightSession<'a> {
    fn new(project_id: &'a ProjectId, evaluator: &'a dyn PolicyRouteEvaluator) -> Self {
        Self {
            project_id,
            evaluator,
            decisions: HashMap::new(),
            snapshot: None,
            unavailable: false,
        }
    }

    async fn allows(&mut self, candidate: &Candidate, role: PolicyRouteRole, tier: &str) -> bool {
        let Some(effort) =
            delegation_effort(candidate.driver.as_str(), &candidate.option_id, tier)
        else {
            return false;
        };
        if self.unavailable {
            return false;
        }
        let key = (
            candidate.instance_id.as_str().to_owned(),
            candidate.model.slug.clone(),
            role,
            effort.clone(),
        );
        if let Some(&cached) = self.decisions.get(&key) {
            return cached;
        }

        let res = self
            .evaluator
            .evaluate_route(
                self.project_id,
                PolicyRouteRequest {
                    model: candidate.model.slug.clone(),
                    role,
                    effort,
                    mode: "standard".to_owned(),
                    grant: false,
                    isolated_read_only: role == PolicyRouteRole::Reviewer,
                },
            )
            .await;

        let Ok(decision) = res else {
            self.unavailable = true;
            self.snapshot = None;
            return false;
        };
        if decision.snapshot.trim().is_empty()
            || self
                .snapshot
                .as_deref()
                .is_some_and(|prev| prev != decision.snapshot)
        {
            self.unavailable = true;
            self.snapshot = None;
            return false;
        }
        self.snapshot = Some(decision.snapshot);
        let allowed = decision.allowed
            && decision.plan_model == candidate.model.slug
            && decision.plan_driver == candidate.driver.as_str()
            && (role != PolicyRouteRole::Reviewer || decision.plan_route == "primary");
        self.decisions.insert(key, allowed);
        allowed
    }
}

/// Side-effect-free execution plan routing engine.
pub struct ExecutionPlanRouting {
    catalog: Arc<dyn RoutingCatalogSource>,
    plans_repo: ExecutionPlansRepository,
    policy_evaluator: Option<Arc<dyn PolicyRouteEvaluator>>,
}

impl ExecutionPlanRouting {
    pub fn new(
        catalog: Arc<dyn RoutingCatalogSource>,
        plans_repo: ExecutionPlansRepository,
        policy_evaluator: Option<Arc<dyn PolicyRouteEvaluator>>,
    ) -> Self {
        Self {
            catalog,
            plans_repo,
            policy_evaluator,
        }
    }

    pub async fn get_project_default(
        &self,
        project_id: &ProtocolProjectId,
    ) -> Result<Option<ModelSelection>, RoutingError> {
        let pid = ProjectId::from(project_id.clone());
        Ok(self.catalog.project_default_selection(&pid).await?)
    }

    async fn load_candidates(
        &self,
        project_id: &ProtocolProjectId,
    ) -> Result<(BTreeMap<String, BTreeMap<String, Candidate>>, bool, Option<ModelSelection>), RoutingError>
    {
        let pid = ProjectId::from(project_id.clone());
        let Some(snapshot) = self.catalog.load_routing_catalog(&pid).await? else {
            return Err(RoutingError::ProjectNotFound(project_id.as_str().to_owned()));
        };
        let mut candidates: BTreeMap<String, BTreeMap<String, Candidate>> = BTreeMap::new();
        for provider in snapshot.providers {
            if !provider.enabled
                || !provider.installed
                || !provider.available
                || !provider.authenticated
            {
                continue;
            }
            let require_isolation = snapshot.policy_required
                || (provider.driver.as_str() == "ohmypi" && snapshot.managed_reviews);
            let mut models = BTreeMap::new();
            for model in provider.models {
                if provider.hidden_models.contains(&model.slug) {
                    continue;
                }
                let Some((option_id, option_choices, option_current_value)) =
                    reasoning_option(provider.driver.as_str(), &model.option_descriptors)
                else {
                    continue;
                };
                if option_choices.is_empty() {
                    continue;
                }
                let option_id = option_id.to_owned();
                let isolated_efforts = if !require_isolation {
                    None
                } else {
                    // Scoped launcher also enforces read-only mounts and wins for its exact model.
                    let profile = provider
                        .scoped_profile
                        .as_ref()
                        .filter(|p| p.model == model.slug)
                        .or(provider.read_only_profile.as_ref());
                    match profile {
                        Some(p) if p.model == model.slug && !p.read_only_disabled => {
                            Some(p.reviewer_efforts.clone().unwrap_or_else(|| p.efforts.clone()))
                        }
                        _ => Some(Vec::new()),
                    }
                };
                let supplied_only_v1_efforts = provider
                    .supplied_only_v1_grants
                    .get(&model.slug)
                    .cloned()
                    .or_else(|| {
                        let p = provider
                            .scoped_profile
                            .as_ref()
                            .filter(|p| p.model == model.slug && p.supplied_only_v1)
                            .or_else(|| {
                                provider
                                    .read_only_profile
                                    .as_ref()
                                    .filter(|p| p.model == model.slug && p.supplied_only_v1)
                            });
                        p.map(|prof| {
                            prof.reviewer_efforts
                                .clone()
                                .unwrap_or_else(|| prof.efforts.clone())
                        })
                    })
                    .unwrap_or_default();
                let slug = model.slug.clone();
                models.insert(
                    slug,
                    Candidate {
                        instance_id: provider.instance_id.clone(),
                        driver: provider.driver.clone(),
                        model,
                        option_id,
                        option_choices,
                        option_current_value,
                        isolated_efforts,
                        supplied_only_v1_efforts,
                    },
                );
            }
            candidates.insert(provider.instance_id.as_str().to_owned(), models);
        }
        Ok((candidates, snapshot.policy_required, snapshot.project_default))
    }

    pub async fn build_routing_context(
        &self,
        project_id: &ProtocolProjectId,
    ) -> Result<RoutingContext, RoutingError> {
        let (candidates, policy_required, selection) = self.load_candidates(project_id).await?;
        let pid = ProjectId::from(project_id.clone());
        let saved_defaults = self.plans_repo.get_role_defaults(project_id).await?;

        let mut policy = if policy_required {
            self.policy_evaluator
                .as_deref()
                .map(|eval| PolicyPreflightSession::new(&pid, eval))
        } else {
            None
        };
        let policy_missing = policy_required && policy.is_none();

        let mut catalog: Vec<CatalogModel> = Vec::new();
        let mut project_default: Option<ModelSelection> = None;

        'providers: for models in candidates.values() {
            if policy_missing {
                break;
            }
            for candidate in models.values() {
                let mut efforts = Vec::new();
                let mut review_efforts = Vec::new();

                for tier in &candidate.option_choices {
                    if let Some(p) = policy.as_mut() {
                        if candidate.driver.as_str() == "ohmypi" && tier == "auto" {
                            continue;
                        }
                        if p.allows(candidate, PolicyRouteRole::Leaf, tier).await
                            || p.allows(candidate, PolicyRouteRole::Coordinator, tier)
                                .await
                        {
                            efforts.push(tier.clone());
                        }
                        if candidate
                            .isolated_efforts
                            .as_ref()
                            .is_some_and(|es| es.contains(tier))
                            && p.allows(candidate, PolicyRouteRole::Reviewer, tier).await
                        {
                            review_efforts.push(tier.clone());
                        }
                        if p.unavailable {
                            break 'providers;
                        }
                    } else {
                        efforts.push(tier.clone());
                        match &candidate.isolated_efforts {
                            None => review_efforts.push(tier.clone()),
                            Some(es) if es.contains(tier) => review_efforts.push(tier.clone()),
                            Some(_) => {}
                        }
                    }
                }

                if efforts.is_empty() && review_efforts.is_empty() {
                    continue;
                }

                if let Some(sel) = &selection
                    && sel.instance_id == candidate.instance_id
                    && sel.model.as_str() == candidate.model.slug
                    && !(policy_required
                        && requests_nonstandard_mode(&candidate.model.option_descriptors, sel))
                    && validate_model_options(
                        &candidate.model.option_descriptors,
                        sel.options.as_ref().map(|o| o.0.as_slice()),
                    )
                    .is_ok()
                {
                    let tier_ok = match sel.options.as_ref().and_then(|opts| {
                        opts.0
                            .iter()
                            .find(|o| o.id.as_str() == candidate.option_id)
                            .map(|o| &o.value)
                    }) {
                        None => true,
                        Some(ProviderOptionSelectionValue::String(tier)) => {
                            efforts.iter().any(|e| e == tier.as_str())
                        }
                        Some(ProviderOptionSelectionValue::Boolean(_)) => false,
                    };
                    if tier_ok {
                        project_default = Some(sel.clone());
                    }
                }

                let descriptors = catalog_descriptors(candidate, &efforts, &review_efforts);
                let _ = &candidate.option_current_value;
                catalog.push(CatalogModel {
                    instance_id: candidate.instance_id.clone(),
                    model: TrimmedNonEmptyString::new(candidate.model.slug.clone())
                        .expect("valid slug"),
                    option_descriptors: descriptors,
                    default_options: None,
                    option_id: TrimmedNonEmptyString::new(candidate.option_id.clone()).ok(),
                    efforts: Some(
                        efforts
                            .into_iter()
                            .filter_map(|e| TrimmedNonEmptyString::new(e).ok())
                            .collect(),
                    ),
                    review_efforts: Some(
                        review_efforts
                            .into_iter()
                            .filter_map(|e| TrimmedNonEmptyString::new(e).ok())
                            .collect(),
                    ),
                });
            }
        }

        let unavailable = policy_missing || policy.as_ref().is_some_and(|p| p.unavailable);
        let mut defaults: Vec<ModelRolePin> = Vec::new();
        let mut unavailable_roles: Vec<UnavailableRole> = Vec::new();
        if !unavailable {
            for saved in saved_defaults.defaults.0 {
                let (ref instance_id, ref model, ref effort) = saved.pin;
                let is_review = policy_role_for(saved.role.as_str()) == PolicyRouteRole::Reviewer;
                let candidate = candidates
                    .get(instance_id.as_str())
                    .and_then(|m| m.get(model.as_str()));
                let catalog_entry = catalog
                    .iter()
                    .find(|c| &c.instance_id == instance_id && &c.model == model);
                let effort_permitted = candidate.is_some()
                    && !(policy_required
                        && candidate.is_some_and(|c| c.driver.as_str() == "ohmypi")
                        && effort.as_str() == "auto")
                    && catalog_entry.is_some_and(|entry| {
                        let allowed = if is_review {
                            entry.review_efforts.as_deref()
                        } else {
                            entry.efforts.as_deref()
                        };
                        allowed.is_some_and(|list| list.iter().any(|e| e == effort))
                    });
                if effort_permitted {
                    defaults.push(saved);
                } else {
                    unavailable_roles.push(UnavailableRole {
                        role: saved.role,
                        effort: effort.clone(),
                    });
                }
            }
        }

        Ok(RoutingContext {
            catalog: if unavailable { Vec::new() } else { catalog },
            defaults: if unavailable {
                ModelRolePins::default()
            } else {
                ModelRolePins(defaults)
            },
            unavailable_roles: (!unavailable_roles.is_empty()).then_some(unavailable_roles),
            project_default: (!unavailable).then_some(project_default).flatten(),
            policy_required: Some(policy_required),
            roles_revision: saved_defaults.roles_revision,
            policy_snapshot: if unavailable {
                None
            } else {
                policy.and_then(|p| p.snapshot)
            },
        })
    }

    pub async fn check_bindings(
        &self,
        project_id: &ProtocolProjectId,
        bindings: &[BindingCheckResult],
    ) -> Result<CheckBindingsOutput, RoutingError> {
        self.check_bindings_with_options(project_id, bindings, false)
            .await
    }

    /// Validates all thread `(run, review)` bindings against live catalog, exact reasoning
    /// `optionId`, read-only isolation profiles, optional `supplied_only.v1` reviewer requirement,
    /// and read-only policy route evaluation (ZERO `PolicySink` writes / `CoreSink` calls).
    pub async fn check_bindings_with_options(
        &self,
        project_id: &ProtocolProjectId,
        bindings: &[BindingCheckResult],
        require_supplied_only_v1_reviewers: bool,
    ) -> Result<CheckBindingsOutput, RoutingError> {
        let (candidates, policy_required, _) = self.load_candidates(project_id).await?;
        let pid = ProjectId::from(project_id.clone());
        let mut policy = if policy_required {
            self.policy_evaluator
                .as_deref()
                .map(|eval| PolicyPreflightSession::new(&pid, eval))
        } else {
            None
        };
        let policy_missing = policy_required && policy.is_none();

        let mut results = Vec::new();
        let mut diagnostics = Vec::new();

        for binding in bindings {
            let before = diagnostics.len();
            for (side_name, is_review, assignment) in [
                ("run", false, &binding.run),
                ("review", true, &binding.review),
            ] {
                let mut reject = |code: ParseDiagnosticCode, reason: &str| {
                    diagnostics.push(ParseDiagnostic {
                        code,
                        severity: ParseDiagnosticSeverity::Error,
                        line: PositiveInt::new(1).expect("1 > 0"),
                        column: PositiveInt::new(1).expect("1 > 0"),
                        thread_id: Some(binding.thread_id.clone()),
                        related_ids: None,
                        field: Some(format!("{side_name}Model")),
                        message: format!(
                            "{}/{} at {}: {reason}",
                            assignment.selection.instance_id.as_str(),
                            assignment.selection.model.as_str(),
                            assignment.effort.as_str()
                        ),
                        fix: format!(
                            "Choose an available {side_name} model and an explicitly supported effort."
                        ),
                    });
                };

                let Some(candidate) = candidates
                    .get(assignment.selection.instance_id.as_str())
                    .and_then(|models| models.get(assignment.selection.model.as_str()))
                else {
                    reject(
                        ParseDiagnosticCode::Role,
                        "Model is not selectable in this project.",
                    );
                    continue;
                };

                let validated_opts = validate_model_options(
                    &candidate.model.option_descriptors,
                    assignment
                        .selection
                        .options
                        .as_ref()
                        .map(|o| o.0.as_slice()),
                );
                let Ok(opts) = validated_opts else {
                    reject(
                        ParseDiagnosticCode::Effort,
                        "Options do not match the advertised reasoning choice.",
                    );
                    continue;
                };
                let has_exact_reasoning = opts.iter().any(|choice| {
                    choice.id.as_str() == candidate.option_id
                        && matches!(
                            &choice.value,
                            ProviderOptionSelectionValue::String(v)
                                if v.as_str() == assignment.effort.as_str()
                        )
                });
                let has_other_reasoning = opts.iter().any(|choice| {
                    choice.id.as_str() != candidate.option_id
                        && REASONING_IDS.contains(&choice.id.as_str())
                });
                if !has_exact_reasoning || has_other_reasoning {
                    reject(
                        ParseDiagnosticCode::Effort,
                        "Options do not match the advertised reasoning choice.",
                    );
                    continue;
                }

                let role = policy_role_for(assignment.role.as_str());
                if is_review != (role == PolicyRouteRole::Reviewer) {
                    reject(
                        ParseDiagnosticCode::Role,
                        &format!(
                            "Role {} cannot be used for {side_name}.",
                            assignment.role.as_str()
                        ),
                    );
                    continue;
                }

                if role == PolicyRouteRole::Reviewer {
                    if let Some(isolated) = &candidate.isolated_efforts
                        && (!isolated.iter().any(|e| e == assignment.effort.as_str())
                            || opts.len() != 1)
                    {
                        reject(
                            ParseDiagnosticCode::Policy,
                            "No read-only profile can enforce this review selection.",
                        );
                        continue;
                    }
                    if require_supplied_only_v1_reviewers
                        && !candidate
                            .supplied_only_v1_efforts
                            .iter()
                            .any(|e| e == assignment.effort.as_str())
                    {
                        reject(
                            ParseDiagnosticCode::Policy,
                            "Linked-worktree reviewer lacks supplied_only.v1 grant.",
                        );
                        continue;
                    }
                }

                if !policy_required {
                    continue;
                }
                if policy_missing {
                    reject(ParseDiagnosticCode::Policy, "Policy could not be verified.");
                    continue;
                }
                if candidate.driver.as_str() == "ohmypi" && assignment.effort.as_str() == "auto" {
                    reject(
                        ParseDiagnosticCode::Policy,
                        "Policy requires an explicit thinking tier.",
                    );
                    continue;
                }
                if requests_nonstandard_mode(
                    &candidate.model.option_descriptors,
                    &assignment.selection,
                ) {
                    reject(
                        ParseDiagnosticCode::Policy,
                        "Only standard mode can be preflighted.",
                    );
                    continue;
                }
                let p = policy.as_mut().expect("policy evaluator present");
                if !p.allows(candidate, role, assignment.effort.as_str()).await {
                    reject(
                        ParseDiagnosticCode::Policy,
                        if p.unavailable {
                            "Policy could not be verified."
                        } else {
                            match role {
                                PolicyRouteRole::Leaf => "Policy does not allow this leaf route.",
                                PolicyRouteRole::Coordinator => {
                                    "Policy does not allow this coordinator route."
                                }
                                PolicyRouteRole::Reviewer => {
                                    "Policy does not allow this reviewer route."
                                }
                            }
                        },
                    );
                }
            }
            if diagnostics.len() == before {
                results.push(binding.clone());
            }
        }

        let unavailable = policy_missing || policy.as_ref().is_some_and(|p| p.unavailable);
        Ok(CheckBindingsOutput {
            results: if unavailable { Vec::new() } else { results },
            diagnostics,
            policy_snapshot: if unavailable {
                None
            } else {
                policy.and_then(|p| p.snapshot)
            },
        })
    }
}

pub fn check_single_assignment_is_review(assignment: &ModelRoleAssignment) -> bool {
    policy_role_for(assignment.role.as_str()) == PolicyRouteRole::Reviewer
}
