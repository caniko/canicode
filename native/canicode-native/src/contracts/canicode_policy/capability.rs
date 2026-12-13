use super::{common::*, usage::UsdMicros};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct CapabilityProfile {
    pub capability_id: Id,
    pub route_id: Id,
    pub allowed_roles: Vec<Role>,
    pub allowed_efforts: Vec<EffortLevel>,
    pub tier_class: TierClass,
    pub requires_grant: bool,
    pub max_review_passes: u32,
    pub available: bool,
    pub version: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct EffortAuthorizationGrant {
    pub grant_id: Id,
    pub objective_id: Id,
    pub thread_id: Option<Id>,
    pub route_id: Id,
    pub permitted_effort: EffortLevel,
    pub issued_at_unix_ms: u64,
    pub expires_at_unix_ms: u64,
    pub spend_ceiling_usd_micros: UsdMicros,
    pub approved_by: Id,
    pub revoked_at_unix_ms: Option<u64>,
    pub persistent_run_id: Option<Id>,
    pub active_phase_limit_seconds: Option<u32>,
}

/// Server-created authorization evidence. No Serialize/Deserialize or public fields.
/// Only the authority service may create it after resolving the live grant store,
/// authenticated issuer, revocation, scope, capability, budget and clock.
#[derive(Clone, Debug)]
pub struct AuthorizedEffort {
    level: EffortLevel,
    grant_id: Option<Id>,
    absolute_expiry_unix_ms: Option<u64>,
}
impl AuthorizedEffort {
    pub fn level(&self) -> &EffortLevel { &self.level }
    pub fn grant_id(&self) -> Option<&str> { self.grant_id.as_deref() }
    pub fn absolute_expiry_unix_ms(&self) -> Option<u64> { self.absolute_expiry_unix_ms }
    fn from_verified_authority(level: EffortLevel, grant: Option<&EffortAuthorizationGrant>) -> Result<Self, &'static str> {
        if matches!(level, EffortLevel::Max | EffortLevel::Persistent) && grant.is_none() {
            return Err("AUTHORIZATION_REQUIRED");
        }
        if let Some(g) = grant {
            if g.permitted_effort != level { return Err("GRANT_SCOPE_MISMATCH"); }
            if matches!(level, EffortLevel::Persistent) && g.persistent_run_id.is_none() {
                return Err("PERSISTENT_RUN_ID_REQUIRED");
            }
        }
        Ok(Self { level, grant_id: grant.map(|g| g.grant_id.clone()), absolute_expiry_unix_ms: grant.map(|g| g.expires_at_unix_ms) })
    }
}

/// Implemented by the authority service over one consistent transaction snapshot.
/// An external plugin cannot implement this in the host or pass a grant as proof.
pub trait GrantStore {
    fn resolve_current(&self, grant_ref: &str) -> Option<EffortAuthorizationGrant>;
    /// Includes THIS candidate's reservation in the same transaction. Unknown
    /// reservation size or missing reservation returns None, never a free budget.
    fn observed_and_reserved_usd_micros(&self, grant_ref: &str) -> Option<u128>;
}
pub struct AuthorityContext<'a> {
    pub objective_id: &'a str,
    pub thread_id: &'a str,
    pub route_id: &'a str,
    pub role: &'a Role,
    pub now_unix_ms: u64,
    pub persistent_run_id: Option<&'a str>,
}
pub fn authorize_effort(
    level: EffortLevel,
    capability: &CapabilityProfile,
    grant_ref: Option<&str>,
    ctx: &AuthorityContext<'_>,
    store: &dyn GrantStore,
) -> Result<AuthorizedEffort, &'static str> {
    if !capability.available || capability.route_id != ctx.route_id
        || !capability.allowed_roles.contains(ctx.role)
        || !capability.allowed_efforts.contains(&level) {
        return Err("CAPABILITY_DENIED");
    }
    let required = capability.requires_grant || matches!(level, EffortLevel::Max | EffortLevel::Persistent);
    if !required { return AuthorizedEffort::from_verified_authority(level, None); }
    let key = grant_ref.ok_or("AUTHORIZATION_REQUIRED")?;
    let grant = store.resolve_current(key).ok_or("GRANT_UNAVAILABLE")?;
    if grant.grant_id != key || grant.revoked_at_unix_ms.is_some()
        || ctx.now_unix_ms < grant.issued_at_unix_ms || ctx.now_unix_ms >= grant.expires_at_unix_ms {
        return Err("GRANT_INACTIVE");
    }
    if grant.objective_id != ctx.objective_id || grant.route_id != ctx.route_id
        || grant.thread_id.as_deref().is_some_and(|id| id != ctx.thread_id)
        || grant.permitted_effort != level {
        return Err("GRANT_SCOPE_MISMATCH");
    }
    let ceiling = u128::from(grant.spend_ceiling_usd_micros.value());
    let committed = store.observed_and_reserved_usd_micros(key).ok_or("BUDGET_UNKNOWN")?;
    if committed > ceiling { return Err("BUDGET_EXHAUSTED"); }
    if matches!(level, EffortLevel::Persistent)
        && (grant.persistent_run_id.is_none() || grant.persistent_run_id.as_deref() != ctx.persistent_run_id) {
        return Err("PERSISTENT_RUN_ID_MISMATCH");
    }
    AuthorizedEffort::from_verified_authority(level, Some(&grant))
}
// Recheck immediately before the external effect; reservation and authority
// version checks remain in the canonical transaction, not in this value alone.
// Equality with the ceiling is valid only because the current candidate
// reservation is already included; this factory never authorizes unreserved work.

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GateStatus { Pending, Satisfied, Rejected, Expired, Stale }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GateKind { HumanApproval, ExternalReview, RequiredCheck, UncertainOperation }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct PendingGate {
    pub gate_id: Id,
    pub objective_id: Id,
    pub revision_id: Id,
    pub kind: GateKind,
    pub authority_ref: Id,
    pub status: GateStatus,
    pub resolution_evidence: Option<NonEmptyEvidenceRefs>,
    pub version: u64,
}
// Non-substitutability is structural: PendingGate has no model-resolvable flag.
