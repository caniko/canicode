use super::common::*;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum TargetRequest {
    Auto,
    Explicit { route_id: Id, effort: EffortLevel, grant_ref: Option<Id> },
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Isolation { ReadOnly, Worktree, SharedWorkspace }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct WriteScope { pub isolation: Isolation, pub paths: Vec<String> }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WakePolicy { GroupAll, PerChild }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct TaskBrief {
    pub objective: String,
    pub constraints: Vec<String>,
    pub input_artifact_refs: Vec<Id>,
    pub acceptance_checks: Vec<Id>,
    pub deliverable: String,
    pub baseline_revision_id: Id,
    pub permission_profile_ref: Id,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct DelegationChild {
    pub child_key: Id,
    pub title: String,
    pub role: Role,
    pub target: TargetRequest,
    pub extra: String,
    pub write_scope: WriteScope,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct DelegateRequest {
    pub schema_version: SchemaVersion,
    pub dispatch_key: Id,
    pub objective_id: Id,
    pub parent_task_id: Id,
    pub brief: TaskBrief,
    pub children: Vec<DelegationChild>,
    pub wake_policy: WakePolicy,
}
// Nonempty children, duplicate keys, topology, capabilities, resolved canonical
// path overlap and grants are validated against authoritative state before dispatch.
