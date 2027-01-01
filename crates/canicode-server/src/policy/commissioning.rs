#![forbid(unsafe_code)]

//! Policy commissioning and bodyless preflight implementing [`PolicyCommissioningTrait`].
//!
//! Parity with `apps/server/src/executionPlans/PolicyCommissioning.ts`:
//! - Disabled by default (the shipped `openai-astra-sol` pack reports `enabled: false`,
//!   `commissioned: false`, `routingMode: "observation_only"`).
//! - Validates native pinned snapshot SHA-256 against `manifest.json`, `policy.json`,
//!   and `capabilities.json` (rejecting symlinks and oversized files > 512 KiB).
//! - Strictly redacts all host paths, `/nix/store`, `/run/user`, UIDs, socket paths,
//!   and non-allowlisted model display IDs (`"Invalid display model ID"`).

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use canicode_protocol::execution_plans::{CommissioningProfileReport, PolicyCommissioningReport};
use canicode_protocol::p5::{
    BodylessPreflightRequest, CAPABILITY_DECISION_VERSION_V1, CapabilityDecision,
    CapabilityDecisionScope, CapabilityEligibility, CapabilityExposure, CapabilityFreshness,
    CapabilityReadiness, DelegationIsolation, WriteScopeIsolation,
};
use canicode_protocol::primitives::{StrictNonEmptyString, StrictSingleLineId};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::traits::{PolicyCommissioningTrait, ProjectId, TraitError, WorkspaceHandle};

pub const COMMISSIONING_PACK_ID: &str = "openai-astra-sol";
pub const PUBLIC_POLICY_MODEL_IDS: [&str; 2] = [
    "openai-codex/gpt-6.3-astra",
    "openai-codex/gpt-6.2-sol",
];
pub const PUBLIC_ISOLATION_MODEL_IDS: [&str; 3] = [
    "openai-codex/gpt-6.3-astra",
    "openai-codex/gpt-6.2-sol",
    "antigravity/gemini-4-neon",
];
pub const REDACTED_DISPLAY_MODEL_ID: &str = "Invalid display model ID";
const MAX_POLICY_FILE_BYTES: u64 = 512 * 1024;

pub fn is_public_model_id(slug: &str) -> bool {
    PUBLIC_POLICY_MODEL_IDS.contains(&slug)
}

pub fn is_public_isolation_model_id(slug: &str) -> bool {
    PUBLIC_ISOLATION_MODEL_IDS.contains(&slug)
}

fn is_safe_effort_label(effort: &str) -> bool {
    matches!(
        effort,
        "off" | "auto" | "low" | "medium" | "high" | "xhigh" | "max"
    )
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatedIsolationProfile {
    pub model: String,
    pub efforts: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct IsolationProfiles {
    pub worker_present: bool,
    pub read_only: Option<ValidatedIsolationProfile>,
    pub scoped: Option<ValidatedIsolationProfile>,
    pub supplied_only: Option<ValidatedIsolationProfile>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeCommissioningSnapshot {
    pub pack: String,
    pub snapshot: String,
    pub enabled: bool,
    pub routing_mode: String,
    pub models: Vec<String>,
    pub primary_model: Option<String>,
}

/// Evaluates the native policy snapshot (`check_commissioning`).
#[async_trait]
pub trait NativeCommissioningEvaluator: Send + Sync {
    async fn check_commissioning(&self) -> Option<NativeCommissioningSnapshot>;
}

/// Default native evaluator calling `canicode_native::policy::openai::evaluate` in-process.
pub struct InProcessNativeCommissioningEvaluator;

#[async_trait]
impl NativeCommissioningEvaluator for InProcessNativeCommissioningEvaluator {
    async fn check_commissioning(&self) -> Option<NativeCommissioningSnapshot> {
        let value =
            canicode_native::policy::openai::evaluate(json!({ "operation": "check_commissioning" }))
                .ok()?;
        parse_native_commissioning_value(&value)
    }
}

pub fn parse_native_commissioning_value(value: &Value) -> Option<NativeCommissioningSnapshot> {
    let pack = value.get("pack")?.as_str()?;
    if pack != COMMISSIONING_PACK_ID {
        return None;
    }
    let snapshot = value.get("snapshot")?.as_str()?.to_string();
    let result = value.get("result")?;
    let enabled = result.get("enabled")?.as_bool()?;
    let routing_mode = result.get("routingMode")?.as_str()?;
    if routing_mode != "observation_only" && routing_mode != "enabled" {
        return None;
    }
    let models = result
        .get("models")?
        .as_array()?
        .iter()
        .map(|v| v.as_str().map(ToOwned::to_owned))
        .collect::<Option<Vec<String>>>()?;
    let primary_model = match result.get("primaryModel") {
        Some(Value::Null) | None => None,
        Some(Value::String(s)) => Some(s.clone()),
        _ => return None,
    };
    Some(NativeCommissioningSnapshot {
        pack: pack.to_string(),
        snapshot,
        enabled,
        routing_mode: routing_mode.to_string(),
        models,
        primary_model,
    })
}

/// Supplies verified `ohmypi` model slugs and isolation profiles for a project without leaking host paths.
#[async_trait]
pub trait CommissioningProjectProbe: Send + Sync {
    /// Returns `Some(models)` advertised by the project's enabled `ohmypi` instance, or `None` if unavailable.
    async fn project_omp_models(
        &self,
        project_id: &ProjectId,
        workspace: &WorkspaceHandle,
    ) -> Option<BTreeSet<String>>;

    /// Returns host-validated isolation profiles for `ohmypi`.
    async fn isolation_profiles(
        &self,
        project_id: &ProjectId,
        workspace: &WorkspaceHandle,
    ) -> IsolationProfiles;
}

/// Static probe useful for tests and standalone preflight wiring.
#[derive(Clone, Debug, Default)]
pub struct StaticCommissioningProbe {
    pub models: Option<BTreeSet<String>>,
    pub profiles: IsolationProfiles,
}

#[async_trait]
impl CommissioningProjectProbe for StaticCommissioningProbe {
    async fn project_omp_models(
        &self,
        _project_id: &ProjectId,
        _workspace: &WorkspaceHandle,
    ) -> Option<BTreeSet<String>> {
        self.models.clone()
    }

    async fn isolation_profiles(
        &self,
        _project_id: &ProjectId,
        _workspace: &WorkspaceHandle,
    ) -> IsolationProfiles {
        self.profiles.clone()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PackManifest {
    pack_id: String,
    file_digests: PackFileDigests,
}

#[derive(Deserialize)]
struct PackFileDigests {
    #[serde(rename = "policy.json")]
    policy_json: String,
    #[serde(rename = "capabilities.json")]
    capabilities_json: String,
}

#[derive(Deserialize)]
struct PackPolicy {
    settings: PackPolicySettings,
}

#[derive(Deserialize)]
struct PackPolicySettings {
    enabled: bool,
    commissioning_required: bool,
    routing: PackRouting,
    review: PackReview,
}

#[derive(Deserialize)]
struct PackRouting {
    mode: String,
}

#[derive(Deserialize)]
struct PackReview {
    route: String,
    effort: String,
}

#[derive(Deserialize)]
struct PackCapabilities {
    account_verified: bool,
    production_ready: bool,
    routes: Vec<PackRoute>,
}

#[derive(Deserialize)]
struct PackRoute {
    route_id: String,
    display_model_id: String,
    account_available: String,
    exact_input_count: String,
}

struct VerifiedDiskPack {
    enabled: bool,
    routing_mode: String,
    route_models: Vec<String>,
    commissioned: bool,
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn read_regular_pack_file(base: &Path, name: &str) -> Option<Vec<u8>> {
    let candidate = base.join(name);
    let meta = fs::symlink_metadata(&candidate).ok()?;
    if !meta.file_type().is_file() || meta.len() > MAX_POLICY_FILE_BYTES {
        return None;
    }
    let canonical = fs::canonicalize(&candidate).ok()?;
    if canonical != candidate {
        return None;
    }
    fs::read(&candidate).ok()
}

fn inspect_disk_pack(
    root: &Path,
    active: Option<&NativeCommissioningSnapshot>,
) -> Option<VerifiedDiskPack> {
    let base = fs::canonicalize(root).ok()?;
    let manifest_bytes = read_regular_pack_file(&base, "manifest.json")?;
    let manifest: PackManifest = serde_json::from_slice(&manifest_bytes).ok()?;
    if manifest.pack_id != COMMISSIONING_PACK_ID {
        return None;
    }
    if let Some(native) = active
        && native.snapshot != sha256_hex(&manifest_bytes)
    {
        return None;
    }

    let policy_bytes = read_regular_pack_file(&base, "policy.json")?;
    let policy: PackPolicy = serde_json::from_slice(&policy_bytes).ok()?;
    if policy.settings.routing.mode != "observation_only"
        && policy.settings.routing.mode != "enabled"
    {
        return None;
    }

    let caps_bytes = read_regular_pack_file(&base, "capabilities.json")?;
    let caps: PackCapabilities = serde_json::from_slice(&caps_bytes).ok()?;

    if active.is_some()
        && (manifest.file_digests.policy_json != sha256_hex(&policy_bytes)
            || manifest.file_digests.capabilities_json != sha256_hex(&caps_bytes))
    {
        return None;
    }

    let primary = caps.routes.iter().find(|r| r.route_id == "primary");
    let commissioned = active.is_some_and(|native| {
        native.enabled
            && policy.settings.enabled
            && policy.settings.commissioning_required
            && policy.settings.review.route == "primary"
            && policy.settings.review.effort == "high"
            && caps.account_verified
            && caps.production_ready
            && native.models.len() == caps.routes.len()
            && caps.routes.iter().enumerate().all(|(idx, r)| {
                native.models.get(idx).map(String::as_str) == Some(r.display_model_id.as_str())
                    && r.account_available == "supported"
                    && r.exact_input_count == "supported"
            })
            && native.primary_model.as_deref() == primary.map(|p| p.display_model_id.as_str())
    });

    Some(VerifiedDiskPack {
        enabled: policy.settings.enabled,
        routing_mode: policy.settings.routing.mode,
        route_models: caps
            .routes
            .into_iter()
            .map(|r| r.display_model_id)
            .collect(),
        commissioned,
    })
}

fn profile_report(
    profile: Option<&ValidatedIsolationProfile>,
    models: Option<&BTreeSet<String>>,
) -> CommissioningProfileReport {
    let validated = profile.filter(|p| {
        is_public_isolation_model_id(&p.model)
            && !p.efforts.is_empty()
            && p.efforts.iter().all(|e| is_safe_effort_label(e))
    });
    if let (Some(p), Some(m)) = (validated, models)
        && m.contains(&p.model)
    {
        return CommissioningProfileReport {
            available: true,
            model: Some(p.model.clone()),
            efforts: p.efforts.clone(),
            reason: None,
        };
    }
    let reason = if models.is_none() {
        "OMP is unavailable for this project."
    } else if validated.is_none() {
        "OMP isolation is not configured or failed host validation."
    } else {
        "OMP does not advertise the isolation model for this project."
    };
    CommissioningProfileReport {
        available: false,
        model: None,
        efforts: Vec::new(),
        reason: Some(reason.to_string()),
    }
}

pub struct PolicyCommissioning {
    pack_root: Option<PathBuf>,
    native_evaluator: Option<Arc<dyn NativeCommissioningEvaluator>>,
    probe: Arc<dyn CommissioningProjectProbe>,
}

impl PolicyCommissioning {
    pub fn new(
        pack_root: Option<PathBuf>,
        native_evaluator: Option<Arc<dyn NativeCommissioningEvaluator>>,
        probe: Arc<dyn CommissioningProjectProbe>,
    ) -> Self {
        Self {
            pack_root,
            native_evaluator,
            probe,
        }
    }

    pub async fn get_report(
        &self,
        project_id: &ProjectId,
        workspace: &WorkspaceHandle,
    ) -> PolicyCommissioningReport {
        self.get_report_with_supplied_only(project_id, workspace)
            .await
            .0
    }

    async fn get_report_with_supplied_only(
        &self,
        project_id: &ProjectId,
        workspace: &WorkspaceHandle,
    ) -> (PolicyCommissioningReport, CommissioningProfileReport) {
        let active = match (&self.pack_root, &self.native_evaluator) {
            (Some(_), Some(eval)) => eval.check_commissioning().await,
            _ => None,
        };
        let disk_pack = self
            .pack_root
            .as_deref()
            .and_then(|root| inspect_disk_pack(root, active.as_ref()));

        let models = self.probe.project_omp_models(project_id, workspace).await;
        let profiles = if models.is_some() {
            self.probe.isolation_profiles(project_id, workspace).await
        } else {
            IsolationProfiles::default()
        };

        let mut model_slug_mismatches = Vec::new();
        let route_slugs: Option<&[String]> = active
            .as_ref()
            .map(|a| a.models.as_slice())
            .or_else(|| disk_pack.as_ref().map(|d| d.route_models.as_slice()));

        if let Some(slugs) = route_slugs {
            for slug in slugs {
                let present = models.as_ref().is_some_and(|m| m.contains(slug));
                if !present {
                    model_slug_mismatches.push(if is_public_model_id(slug) {
                        slug.clone()
                    } else {
                        REDACTED_DISPLAY_MODEL_ID.to_string()
                    });
                }
            }
        }

        let policy_pack_id = if active.is_some() || disk_pack.is_some() {
            Some(COMMISSIONING_PACK_ID.to_string())
        } else {
            None
        };
        let enabled = active
            .as_ref()
            .map(|a| a.enabled)
            .or_else(|| disk_pack.as_ref().map(|d| d.enabled))
            .unwrap_or(false);
        let routing_mode = active
            .as_ref()
            .map(|a| a.routing_mode.clone())
            .or_else(|| disk_pack.as_ref().map(|d| d.routing_mode.clone()));
        let commissioned = disk_pack.as_ref().is_some_and(|d| d.commissioned)
            && profiles.worker_present
            && model_slug_mismatches.is_empty();

        let read_only_profile = profile_report(profiles.read_only.as_ref(), models.as_ref());
        let scoped_profile = profile_report(profiles.scoped.as_ref(), models.as_ref());
        let supplied_only_profile = profile_report(
            profiles.supplied_only.as_ref().or(profiles.read_only.as_ref()),
            models.as_ref(),
        );
        (
            PolicyCommissioningReport {
                policy_pack_id,
                enabled,
                commissioned,
                routing_mode,
                model_slug_mismatches,
                read_only_profile,
                scoped_profile,
            },
            supplied_only_profile,
        )
    }
}

#[async_trait]
impl PolicyCommissioningTrait for PolicyCommissioning {
    async fn commissioning_report(
        &self,
        project_id: &ProjectId,
        workspace: &WorkspaceHandle,
    ) -> Result<PolicyCommissioningReport, TraitError> {
        Ok(self.get_report(project_id, workspace).await)
    }

    async fn evaluate_preflight(
        &self,
        request: BodylessPreflightRequest,
    ) -> Result<CapabilityDecision, TraitError> {
        let operation = StrictSingleLineId::new("delegate_task.preflight")
            .map_err(|e| TraitError::Internal(e.to_string()))?;

        if let Err(reason) = request.validate() {
            return Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation,
                exposure: CapabilityExposure::Exposed,
                eligibility: CapabilityEligibility::Ineligible,
                readiness: CapabilityReadiness::Blocked,
                reason: StrictNonEmptyString::new(reason).ok(),
                next_action: StrictNonEmptyString::new(
                    "Fix the preflight target, isolation, or writeScope arguments.",
                )
                .ok(),
                freshness: CapabilityFreshness::Fresh,
                scope: CapabilityDecisionScope::Predicted,
            });
        }

        if let Some(pid) = &request.target.provider_instance_id
            && pid.as_str() != "ohmypi"
        {
            return Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation,
                exposure: CapabilityExposure::Exposed,
                eligibility: CapabilityEligibility::Unknown,
                readiness: CapabilityReadiness::Unknown,
                reason: StrictNonEmptyString::new(
                    "PolicyCommissioning attests ohmypi isolation profiles only; non-ohmypi preflight readiness is unknown.",
                )
                .ok(),
                next_action: None,
                freshness: CapabilityFreshness::Unknown,
                scope: CapabilityDecisionScope::Predicted,
            });
        }

        let project_id = request
            .target
            .project_id
            .as_ref()
            .map(|p| ProjectId::new(p.as_str()))
            .unwrap_or_else(|| ProjectId::new("preflight"));
        let root = request
            .worktree_path
            .as_ref()
            .map(|p| PathBuf::from(p.as_str()))
            .unwrap_or_else(|| PathBuf::from("/"));
        let workspace = WorkspaceHandle::new(project_id.clone(), root);
        let (report, supplied_only_profile) = self
            .get_report_with_supplied_only(&project_id, &workspace)
            .await;

        let requested_effort = request
            .target
            .resolved_effort()
            .ok()
            .flatten()
            .map(|e| e.as_str());
        let requested_model = request.target.model.as_ref().map(|m| m.as_str());

        let profile = if request.isolation == DelegationIsolation::SuppliedOnly {
            &supplied_only_profile
        } else if request.write_scope.isolation == WriteScopeIsolation::ReadOnly
            || request.isolation == DelegationIsolation::ExistingWorktree
        {
            &report.read_only_profile
        } else {
            &report.scoped_profile
        };
        if !profile.available {
            return Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation,
                exposure: CapabilityExposure::Exposed,
                eligibility: CapabilityEligibility::Ineligible,
                readiness: CapabilityReadiness::Blocked,
                reason: profile
                    .reason
                    .as_deref()
                    .and_then(|r| StrictNonEmptyString::new(r).ok()),
                next_action: StrictNonEmptyString::new(
                    "Configure and validate the required OMP isolation profile before delegating.",
                )
                .ok(),
                freshness: CapabilityFreshness::Fresh,
                scope: CapabilityDecisionScope::Predicted,
            });
        }

        if let Some(model) = requested_model
            && profile.model.as_deref() != Some(model)
        {
            return Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation,
                exposure: CapabilityExposure::Exposed,
                eligibility: CapabilityEligibility::Ineligible,
                readiness: CapabilityReadiness::Blocked,
                reason: StrictNonEmptyString::new(
                    "Requested model does not match the validated isolation profile model.",
                )
                .ok(),
                next_action: None,
                freshness: CapabilityFreshness::Fresh,
                scope: CapabilityDecisionScope::Predicted,
            });
        }

        if let Some(effort) = requested_effort
            && !profile.efforts.iter().any(|e| e == effort)
        {
            return Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation,
                exposure: CapabilityExposure::Exposed,
                eligibility: CapabilityEligibility::Ineligible,
                readiness: CapabilityReadiness::Blocked,
                reason: StrictNonEmptyString::new(
                    "Requested effort is not admitted by the validated isolation profile.",
                )
                .ok(),
                next_action: None,
                freshness: CapabilityFreshness::Fresh,
                scope: CapabilityDecisionScope::Predicted,
            });
        }

        Ok(CapabilityDecision {
            version: Some(CAPABILITY_DECISION_VERSION_V1),
            operation,
            exposure: CapabilityExposure::Exposed,
            eligibility: CapabilityEligibility::Eligible,
            readiness: CapabilityReadiness::Ready,
            reason: None,
            next_action: None,
            freshness: CapabilityFreshness::Fresh,
            scope: CapabilityDecisionScope::Predicted,
        })
    }
}
