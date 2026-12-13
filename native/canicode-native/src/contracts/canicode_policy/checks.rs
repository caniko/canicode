use super::common::*;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum CheckStatus {
    Passed { evidence: NonEmptyEvidenceRefs },
    Failed { evidence: NonEmptyEvidenceRefs },
    Unrun { reason: String },
    Blocked { reason: String, evidence: Vec<Id> },
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct VerificationResult {
    pub check_id: Id,
    pub revision_id: Id,
    pub check_version: String,
    pub environment_ref: Id,
    pub outcome: CheckStatus,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct WorkerResult {
    pub schema_version: SchemaVersion,
    pub task_id: Id,
    pub work_item_id: Id,
    pub status: WorkerStatus,
    pub summary: String,
    pub revision_id: Option<Id>,
    pub changed_paths: Vec<String>,
    pub artifact_refs: Vec<Id>,
    pub evidence_refs: Vec<Id>,
    pub checks: Vec<VerificationResult>,
    pub blockers: Vec<Blocker>,
    pub next_action: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct ReviewRequest {
    pub review_cycle_id: Id,
    pub change_set_id: Id,
    pub revision_id: Id,
    pub diff_artifact_ref: Id,
    pub risk_classes: Vec<String>,
    pub baseline_check_refs: Vec<Id>,
    pub rationale: String,
}
