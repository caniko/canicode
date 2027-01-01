//! Ephemeral in-memory staged plan import store keyed by opaque tokens.
//!
//! Ensures zero raw execution-plan Markdown ever appears in URLs or route query parameters.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};

use canicode_protocol::environment::ScopedProjectRef;
use canicode_protocol::primitives::{EnvironmentId, ProjectId};
use serde::{Deserialize, Serialize};

/// 5-minute lifetime matching `apps/web/src/components/executionPlan/planImport.ts`.
pub const STAGED_PLAN_IMPORT_TTL_MS: u64 = 5 * 60_000;

static NEXT_IMPORT_NONCE: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedPlanImport {
    pub environment_id: EnvironmentId,
    pub project_id: ProjectId,
    pub source: String,
    pub origin: String,
}

#[derive(Clone, Debug)]
struct StagedEntry {
    plan: StagedPlanImport,
    expires_at_ms: u64,
}

/// One-time token store holding staged plan Markdown between draft composer and `/execution-plans`.
#[derive(Clone, Debug, Default)]
pub struct PlanImportStore {
    entries: BTreeMap<String, StagedEntry>,
}

impl PlanImportStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Stages `plan` at `now_ms` and returns an opaque ASCII token containing zero plan content.
    pub fn stage(&mut self, plan: StagedPlanImport, now_ms: u64) -> String {
        self.prune_expired(now_ms);
        let nonce = NEXT_IMPORT_NONCE.fetch_add(1, Ordering::Relaxed);
        let token = format!(
            "{:08x}-{:08x}-{:08x}",
            (now_ms & 0xffff_ffff) as u32,
            ((now_ms >> 32) ^ nonce.wrapping_mul(0x9e37_79b9)) as u32,
            nonce as u32,
        );
        let expires_at_ms = now_ms.saturating_add(STAGED_PLAN_IMPORT_TTL_MS);
        self.entries.insert(
            token.clone(),
            StagedEntry {
                plan,
                expires_at_ms,
            },
        );
        token
    }

    /// Consumes a staged import once if unexpired and matching `expected_scope`.
    /// Always removes the token on lookup (one-time semantics, matching `consumePlanImport`).
    pub fn consume(
        &mut self,
        token: &str,
        expected_scope: &ScopedProjectRef,
        now_ms: u64,
    ) -> Option<StagedPlanImport> {
        let entry = self.entries.remove(token)?;
        if now_ms < entry.expires_at_ms
            && entry.plan.environment_id == expected_scope.environment_id
            && entry.plan.project_id == expected_scope.project_id
        {
            Some(entry.plan)
        } else {
            None
        }
    }

    pub fn prune_expired(&mut self, now_ms: u64) {
        self.entries.retain(|_, entry| now_ms < entry.expires_at_ms);
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// Validates that a token has strict opaque shape (`[0-9a-f-]+`, <= 64 bytes) with no plan text.
pub fn is_opaque_import_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 64
        && token
            .bytes()
            .all(|b| b.is_ascii_hexdigit() || b == b'-')
}
