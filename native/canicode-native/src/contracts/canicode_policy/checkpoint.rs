use super::{common::*, usage::UsdMicros};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct SemanticCheckpoint {
    pub decisions: Vec<String>,
    pub constraints: Vec<String>,
    pub artifact_refs: Vec<Id>,
    pub completed_check_refs: Vec<Id>,
    pub next_action: String,
    pub open_questions: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct CheckpointRecord {
    pub schema_version: SchemaVersion,
    pub checkpoint_id: Id,
    pub objective_id: Id,
    pub work_item_id: Id,
    pub task_id: Id,
    pub session_id: Id,
    pub session_generation: u64,
    pub created_at_unix_ms: u64,
    pub semantic: SemanticCheckpoint,
    pub workspace_manifest_ref: Id,
    pub revision_id: Id,
    pub operation_refs: Vec<Id>,
    pub gate_refs: Vec<Id>,
    pub grant_refs: Vec<Id>,
    pub review_cycle_id: Option<Id>,
    pub persistent_run_id: Option<Id>,
    pub absolute_authorization_expiry_unix_ms: Option<u64>,
    pub remaining_budget_usd_micros: Option<UsdMicros>,
    pub policy_version: String,
    pub capability_snapshot_ref: Id,
}
