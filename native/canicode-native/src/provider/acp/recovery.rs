//! A checkpoint is input from the owning event stream, not proof of authority.
use crate::contracts::canicode_policy::{AuthorityContext, CapabilityProfile, CheckpointRecord, EffortLevel, GrantStore, Role, authorize_effort};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub struct Authority<'a> {
    pub capability: &'a CapabilityProfile,
    pub context: AuthorityContext<'a>,
    pub grant_ref: &'a str,
    pub store: &'a dyn GrantStore,
}
#[derive(Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EffectDisposition { Completed, Reconcile }

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Continuation {
    pub checkpoint: CheckpointRecord,
    pub role: Role,
    pub owner: String,
    pub permission_scope: String,
    pub inference_memory: bool,
    pub effects: BTreeMap<String, EffectDisposition>,
    pub effective_effort: EffortLevel,
    pub objective_deadline_ms: u64,
    pub spent_micros: u64,
    pub retry_refs: Vec<String>,
}

impl Continuation {
    pub fn remaining_ms(&self, now: u64) -> Result<u64, &'static str> {
        let deadline = self.checkpoint.absolute_authorization_expiry_unix_ms
            .unwrap_or(self.objective_deadline_ms).min(self.objective_deadline_ms);
        deadline.checked_sub(now).filter(|n| *n > 0).ok_or("ABSOLUTE_DEADLINE")
    }

    /// A clean executor inherits the owner's snapshot. A native session id or
    /// a model's claims about its role cannot authorize a replacement.
    pub fn replace(mut self, previous_generation: u64, new_session: String, now: u64,
        authority: Option<&Authority<'_>>) -> Result<Self, &'static str> {
        self.remaining_ms(now)?;
        let cp = &mut self.checkpoint;
        // A legacy checkpoint describes a past run, not a grandfathered grant.
        // This continuation format has no task-level effort justification.
        if self.effective_effort != EffortLevel::Medium || cp.persistent_run_id.is_some() {
            return Err("UNQUALIFIED_CONTINUATION");
        }
        if cp.session_generation != previous_generation || cp.session_id == new_session || new_session.trim().is_empty()
            || self.owner.trim().is_empty() || self.permission_scope.trim().is_empty()
            || (matches!(self.role, Role::Leaf | Role::Reviewer) && self.inference_memory)
            || cp.operation_refs.iter().any(|id| !self.effects.contains_key(id)) {
            return Err("UNVERIFIED_CHECKPOINT");
        }
        if !cp.grant_refs.is_empty() {
            let auth = authority.ok_or("AUTHORIZATION_REQUIRED")?;
            if auth.context.objective_id != cp.objective_id || auth.context.role != &self.role
                || auth.context.persistent_run_id != cp.persistent_run_id.as_deref() || auth.context.now_unix_ms != now {
                return Err("GRANT_SCOPE_MISMATCH");
            }
            let grant = authorize_effort(self.effective_effort.clone(), auth.capability, Some(auth.grant_ref),
                &auth.context, auth.store)?;
            if grant.level() != &self.effective_effort || grant.absolute_expiry_unix_ms() != cp.absolute_authorization_expiry_unix_ms
                || !grant.grant_id().is_some_and(|id| cp.grant_refs.iter().any(|key| key == id))
                || cp.remaining_budget_usd_micros.as_ref().is_none_or(|amount| amount.value() == 0) {
                return Err("GRANT_SCOPE_MISMATCH");
            }
        }
        cp.session_id = new_session;
        cp.session_generation = previous_generation.checked_add(1).ok_or("STALE_GENERATION")?;
        Ok(self)
    }

    pub fn admit_operation(&self, id: &str) -> Result<(), &'static str> {
        match self.effects.get(id) {
            Some(EffectDisposition::Completed) => Err("ALREADY_COMPLETED"),
            Some(EffectDisposition::Reconcile) => Err("RECONCILIATION_REQUIRED"),
            None if self.effects.values().any(|state| *state == EffectDisposition::Reconcile) => Err("RECONCILIATION_REQUIRED"),
            None => Ok(()),
        }
    }
}
