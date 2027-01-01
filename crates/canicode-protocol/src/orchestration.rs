use std::collections::BTreeMap;

use serde::de;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::auth::AuthMcpClientAccess;
use crate::composer_draft::{ChatAttachment, OrchestrationMessageContext};
use crate::environment::{RepositoryIdentity, ThreadEnvMode};
use crate::primitives::{
    CheckpointId, CheckpointScopeId, CommandId, ContextHandoffId, ContextTransferId, EnvironmentId,
    EventId, ExtraFields, GitRefName, GuestMessageId, IsoDateTime, MessageId, ModelSelection,
    NodeId, OptionalNullable, PlanId, PositiveInt, ProjectId, ProviderDriverKind,
    ProviderInstanceId, ProviderInteractionMode, ProviderSessionId, ProviderThreadId,
    ProviderTurnId, RawEventId, RunAttemptId, RunId, RuntimeMode, RuntimeRequestId,
    ScheduledTaskId, Sha256Hex, ThreadGroupId, ThreadId, TrimmedNonEmptyString, TurnItemId,
    has_no_unicode_control_chars, is_valid_uuid, js_utf16_len, serde_helpers,
};

pub const KNOWN_TURN_ITEM_TYPES: [&str; 29] = [
    "notification",
    "user_message",
    "assistant_message",
    "reasoning",
    "proposed_plan",
    "todo_list",
    "user_input_request",
    "file_change",
    "command_execution",
    "file_search",
    "web_search",
    "approval_request",
    "checkpoint",
    "run_interrupt_request",
    "run_interrupt_result",
    "system_notice",
    "error",
    "compaction",
    "handoff",
    "fork",
    "thread_created",
    "secret_request",
    "canix_secret_request",
    "link_request",
    "feedback_request",
    "handoff_request",
    "operator_request",
    "subagent",
    "dynamic_tool",
];

pub const KNOWN_DOMAIN_EVENT_TYPES: [&str; 51] = [
    "thread.created",
    "thread.archived",
    "thread.unarchived",
    "thread.deleted",
    "thread.settled",
    "thread.unsettled",
    "thread.snoozed",
    "thread.unsnoozed",
    "thread.pinned",
    "thread.auto-settle-set",
    "thread.unpinned",
    "thread.pin-reordered",
    "thread.active-reordered",
    "thread.tags-updated",
    "thread.group-updated",
    "thread.tool-overrides-updated",
    "thread.visited",
    "thread.marked-unread",
    "thread.metadata-updated",
    "thread.pull-request-synced",
    "thread.issue-synced",
    "thread.runtime-mode-updated",
    "thread.interaction-mode-updated",
    "thread.model-selection-updated",
    "thread.provider-switched",
    "thread.guest-share-updated",
    "thread.pull-request-link-updated",
    "thread.visit-recorded",
    "run.created",
    "run.updated",
    "run.background-work-cancelled",
    "run.output-submitted",
    "run-attempt.created",
    "run-attempt.updated",
    "node.updated",
    "subagent.updated",
    "provider-session.attached",
    "provider-session.updated",
    "provider-session.detached",
    "provider-thread.updated",
    "provider-turn.updated",
    "runtime-request.updated",
    "message.updated",
    "turn-item.updated",
    "plan.updated",
    "checkpoint-scope.created",
    "checkpoint.captured",
    "checkpoint.rollback-requested",
    "context-handoff.updated",
    "context-transfer.created",
    "context-transfer.updated",
];

pub fn is_known_turn_item_type(kind: &str) -> bool {
    KNOWN_TURN_ITEM_TYPES.contains(&kind)
}

pub fn is_known_domain_event_type(kind: &str) -> bool {
    KNOWN_DOMAIN_EVENT_TYPES.contains(&kind)
}

fn is_id_key(key: &str) -> bool {
    key == "id" || key.ends_with("Id")
}

fn is_id_list_key(key: &str) -> bool {
    key.ends_with("Ids")
}

fn expand_record_obj(record: &mut serde_json::Map<String, serde_json::Value>, ids: &[serde_json::Value]) {
    for (key, value) in record.iter_mut() {
        if let Some(index) = value.as_u64() {
            if is_id_key(key)
                && let Some(resolved) = usize::try_from(index).ok().and_then(|idx| ids.get(idx))
            {
                *value = resolved.clone();
            }
        } else if let Some(arr) = value.as_array_mut() {
            if is_id_list_key(key) {
                for entry in arr.iter_mut() {
                    if let Some(index) = entry.as_u64()
                        && let Some(resolved) =
                            usize::try_from(index).ok().and_then(|idx| ids.get(idx))
                    {
                        *entry = resolved.clone();
                    }
                }
            }
        } else if key == "item"
            && let Some(nested) = value.as_object_mut()
        {
            expand_record_obj(nested, ids);
        }
    }
}

fn expand_container(
    container: &mut serde_json::Map<String, serde_json::Value>,
    ids: &[serde_json::Value],
) {
    for value in container.values_mut() {
        if let Some(arr) = value.as_array_mut() {
            for record in arr.iter_mut() {
                if let Some(obj) = record.as_object_mut() {
                    expand_record_obj(obj, ids);
                }
            }
        } else if let Some(obj) = value.as_object_mut() {
            expand_record_obj(obj, ids);
        }
    }
}

/// Expands an optional `ids` compact table in-place, matching `orchestrationV2IdTable.ts`.
pub fn expand_record_id_table(
    raw: &mut serde_json::Value,
    container_key: Option<&str>,
) {
    let Some(root) = raw.as_object_mut() else {
        return;
    };
    let Some(ids_val) = root.get("ids") else {
        return;
    };
    if !ids_val.is_array() {
        return;
    }
    let Some(serde_json::Value::Array(ids)) = root.remove("ids") else {
        return;
    };
    match container_key {
        None => expand_container(root, &ids),
        Some(key) => {
            if let Some(target) = root.get_mut(key).and_then(serde_json::Value::as_object_mut) {
                expand_container(target, &ids);
            }
        }
    }
}

fn intern_value(
    value: serde_json::Value,
    ids: &mut Vec<serde_json::Value>,
    index: &mut BTreeMap<String, usize>,
) -> serde_json::Value {
    let key = match &value {
        serde_json::Value::String(s) => format!("s:{s}"),
        serde_json::Value::Number(n) => format!("n:{n}"),
        _ => return value,
    };
    if let Some(&pos) = index.get(&key) {
        return serde_json::Value::from(pos as u64);
    }
    let pos = ids.len();
    ids.push(value);
    index.insert(key, pos);
    serde_json::Value::from(pos as u64)
}

fn intern_record_obj(
    record: serde_json::Map<String, serde_json::Value>,
    ids: &mut Vec<serde_json::Value>,
    index: &mut BTreeMap<String, usize>,
) -> serde_json::Map<String, serde_json::Value> {
    let mut out = serde_json::Map::with_capacity(record.len());
    for (key, value) in record {
        let next = if is_id_key(&key) {
            intern_value(value, ids, index)
        } else if is_id_list_key(&key) {
            match value {
                serde_json::Value::Array(arr) => serde_json::Value::Array(
                    arr.into_iter()
                        .map(|v| intern_value(v, ids, index))
                        .collect(),
                ),
                other => other,
            }
        } else if key == "item" {
            match value {
                serde_json::Value::Object(obj) => {
                    serde_json::Value::Object(intern_record_obj(obj, ids, index))
                }
                other => other,
            }
        } else {
            value
        };
        out.insert(key, next);
    }
    out
}

fn intern_container(
    container: serde_json::Map<String, serde_json::Value>,
    ids: &mut Vec<serde_json::Value>,
    index: &mut BTreeMap<String, usize>,
) -> serde_json::Map<String, serde_json::Value> {
    let mut out = serde_json::Map::with_capacity(container.len());
    for (key, value) in container {
        let next = match value {
            serde_json::Value::Array(arr) => serde_json::Value::Array(
                arr.into_iter()
                    .map(|el| match el {
                        serde_json::Value::Object(obj) => {
                            serde_json::Value::Object(intern_record_obj(obj, ids, index))
                        }
                        other => other,
                    })
                    .collect(),
            ),
            serde_json::Value::Object(obj) => {
                serde_json::Value::Object(intern_record_obj(obj, ids, index))
            }
            other => other,
        };
        out.insert(key, next);
    }
    out
}

/// Encodes with `ids` compact table when `idTable: true` is present, matching `orchestrationV2IdTable.ts`.
pub fn intern_record_id_table(
    mut encoded: serde_json::Value,
    container_key: Option<&str>,
) -> serde_json::Value {
    let Some(root) = encoded.as_object_mut() else {
        return encoded;
    };
    if root.get("idTable") != Some(&serde_json::Value::Bool(true)) {
        return encoded;
    }
    root.remove("idTable");
    let mut ids = Vec::new();
    let mut index = BTreeMap::new();
    match container_key {
        None => {
            let owned = std::mem::take(root);
            let mut interned = intern_container(owned, &mut ids, &mut index);
            interned.insert("ids".to_owned(), serde_json::Value::Array(ids));
            serde_json::Value::Object(interned)
        }
        Some(key) => {
            if let Some(serde_json::Value::Object(target)) = root.remove(key) {
                let interned = intern_container(target, &mut ids, &mut index);
                root.insert(key.to_owned(), serde_json::Value::Object(interned));
                root.insert("ids".to_owned(), serde_json::Value::Array(ids));
            }
            encoded
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OrchestrationV2Actor {
    User,
    Agent,
    System,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OrchestrationV2CreationSource {
    Web,
    Mobile,
    Mcp,
    Provider,
    Server,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrchestrationV2ThreadHistoryOrigin {
    Native,
    V1Import,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2LinkOrigin {
    pub session_id: TrimmedNonEmptyString,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub access: Option<AuthMcpClientAccess>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_true")]
    pub adopted: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2DelegatedFrom {
    pub environment_id: EnvironmentId,
    pub thread_id: ThreadId,
    pub title: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2LinkedSender {
    pub environment_id: EnvironmentId,
    pub thread_id: ThreadId,
    pub title: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2WorkflowOrigin {
    pub environment_id: EnvironmentId,
    pub run_id: TrimmedNonEmptyString,
    pub workflow: TrimmedNonEmptyString,
    pub step: TrimmedNonEmptyString,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OrchestrationV2NativeRefStrength {
    Strong,
    Weak,
    None,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2ProviderRef {
    pub driver: ProviderDriverKind,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub native_id: Option<TrimmedNonEmptyString>,
    pub strength: OrchestrationV2NativeRefStrength,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub fingerprint: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub ordinal: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThreadRelationshipToParent {
    Fork,
    Subagent,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2AppThreadLineage {
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub parent_thread_id: Option<ThreadId>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub relationship_to_parent: Option<ThreadRelationshipToParent>,
    pub root_thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub side_chat: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub workflow_step: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum OrchestrationV2ForkedFrom {
    #[serde(rename = "run", rename_all = "camelCase")]
    Run {
        thread_id: ThreadId,
        run_id: RunId,
    },
    #[serde(rename = "node", rename_all = "camelCase")]
    Node { node_id: NodeId },
    #[serde(rename = "provider_thread", rename_all = "camelCase")]
    ProviderThread {
        provider_thread_id: ProviderThreadId,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        provider_turn_id: Option<ProviderTurnId>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrchestrationV2RunStatus {
    Queued,
    Preparing,
    Starting,
    Running,
    Waiting,
    Interrupting,
    Completed,
    Interrupted,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrchestrationV2ShellThreadStatus {
    Idle,
    Queued,
    Preparing,
    Starting,
    Running,
    Waiting,
    Interrupting,
    Completed,
    Interrupted,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThreadSettledOverride {
    Settled,
    Active,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OrchestrationV2TurnItemStatus {
    Pending,
    Running,
    Waiting,
    Completed,
    Interrupted,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct ThreadGroupTitle(String);

impl ThreadGroupTitle {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let trimmed = TrimmedNonEmptyString::new(value)?.into_inner();
        if js_utf16_len(&trimmed) > 120 || !has_no_unicode_control_chars(&trimmed) {
            return Err("ThreadGroupTitle must be single-line and at most 120 characters");
        }
        Ok(Self(trimmed))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for ThreadGroupTitle {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2ThreadGroup {
    pub id: ThreadGroupId,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub title: Option<ThreadGroupTitle>,
}

/// Closed Paperclip admission request ID (`^[a-zA-Z0-9_-]{1,128}$`).
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct PaperclipAdmissionRequestId(String);

impl PaperclipAdmissionRequestId {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if raw.is_empty()
            || raw.len() > 128
            || !raw
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err("invalid PaperclipAdmissionRequestId");
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for PaperclipAdmissionRequestId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Closed Paperclip admission receipt lookup input (`deny_unknown_fields`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", deny_unknown_fields)]
pub enum PaperclipAdmissionReceiptInput {
    #[serde(rename = "start", rename_all = "camelCase")]
    Start {
        request_id: PaperclipAdmissionRequestId,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        thread_id: Option<ThreadId>,
    },
    #[serde(rename = "send", rename_all = "camelCase")]
    Send {
        request_id: PaperclipAdmissionRequestId,
        thread_id: ThreadId,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperclipAdmissionReceipt {
    pub found: bool,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub thread_id: Option<ThreadId>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub admitted_run_id: Option<RunId>,
}

/// Closed Paperclip run drain state input (`deny_unknown_fields`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PaperclipRunDrainStateInput {
    pub thread_id: ThreadId,
    pub admitted_run_id: RunId,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperclipRunDrainState {
    pub thread_exists: bool,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub project_id: Option<ProjectId>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub worktree_path: Option<String>,
    pub admitted_run_present: bool,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub admitted_run_status: Option<OrchestrationV2RunStatus>,
    pub admitted_run_queue_held: bool,
    pub drained: bool,
    pub pending_background_task_count: u64,
    pub live_family_thread_count: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PaperclipSandboxPermissions {
    ReadOnly,
    ScopedEdit,
}

/// Closed Paperclip sandbox policy matching `orchestrationV2.ts:PaperclipSandbox` (`deny_unknown_fields`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperclipSandbox {
    pub permissions: PaperclipSandboxPermissions,
    pub auth_id: String,
}

impl<'de> Deserialize<'de> for PaperclipSandbox {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            permissions: PaperclipSandboxPermissions,
            auth_id: String,
        }
        let raw = Raw::deserialize(deserializer)?;
        if !is_valid_uuid(&raw.auth_id, Some(4)) {
            return Err(de::Error::custom(
                "PaperclipSandbox.authId must be a valid UUID v4",
            ));
        }
        Ok(Self {
            permissions: raw.permissions,
            auth_id: raw.auth_id,
        })
    }
}

/// Closed Paperclip thread policy matching `orchestrationV2.ts:OrchestrationV2PaperclipPolicy` (`deny_unknown_fields`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OrchestrationV2PaperclipPolicy {
    pub root_thread_id: ThreadId,
    pub project_id: ProjectId,
    pub project_updated_at: TrimmedNonEmptyString,
    pub workspace_root: TrimmedNonEmptyString,
    pub primary: ModelSelection,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub can_delegate: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub task_snapshot: Option<Sha256Hex>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub sandbox: Option<PaperclipSandbox>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AppThreadKind {
    Autopilot,
}

/// Extensible persisted app thread record with legacy defaults (`settledOverride`, `settledAt`, `lastVisitedAt`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2AppThread {
    pub created_by: OrchestrationV2Actor,
    pub creation_source: OrchestrationV2CreationSource,
    pub id: ThreadId,
    pub project_id: ProjectId,
    pub title: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub thread_kind: Option<AppThreadKind>,
    pub provider_instance_id: ProviderInstanceId,
    pub model_selection: ModelSelection,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: ProviderInteractionMode,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub branch: Option<GitRefName>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub worktree_path: Option<TrimmedNonEmptyString>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub active_provider_thread_id: Option<ProviderThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub history_origin: Option<OrchestrationV2ThreadHistoryOrigin>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub link_origin: Option<OrchestrationV2LinkOrigin>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub paperclip_policy: Option<OrchestrationV2PaperclipPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub delegated_from: Option<OrchestrationV2DelegatedFrom>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub workflow_run: Option<OrchestrationV2WorkflowOrigin>,
    pub lineage: OrchestrationV2AppThreadLineage,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub forked_from: Option<OrchestrationV2ForkedFrom>,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub archived_at: Option<IsoDateTime>,
    #[serde(default = "serde_helpers::default_null")]
    pub settled_override: Option<ThreadSettledOverride>,
    #[serde(default = "serde_helpers::default_null")]
    pub settled_at: Option<IsoDateTime>,
    #[serde(default, skip_serializing_if = "OptionalNullable::is_absent")]
    pub unsettled_at: OptionalNullable<IsoDateTime>,
    #[serde(default, skip_serializing_if = "OptionalNullable::is_absent")]
    pub snoozed_until: OptionalNullable<IsoDateTime>,
    #[serde(default, skip_serializing_if = "OptionalNullable::is_absent")]
    pub pinned_at: OptionalNullable<IsoDateTime>,
    #[serde(default = "serde_helpers::default_null")]
    pub last_visited_at: Option<IsoDateTime>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub deleted_at: Option<IsoDateTime>,
    #[serde(flatten, default, skip_serializing_if = "ExtraFields::is_empty")]
    pub extra: ExtraFields,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2ThreadVisit {
    #[serde(default = "serde_helpers::default_null")]
    pub last_visited_at: Option<IsoDateTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opens: Option<serde_json::Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2ProviderSessionDetached {
    pub provider_session_id: ProviderSessionId,
    pub detached_at: IsoDateTime,
    #[serde(flatten, default, skip_serializing_if = "ExtraFields::is_empty")]
    pub extra: ExtraFields,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2ThreadShell {
    pub created_by: OrchestrationV2Actor,
    pub creation_source: OrchestrationV2CreationSource,
    pub id: ThreadId,
    pub project_id: ProjectId,
    pub title: String,
    pub provider_instance_id: ProviderInstanceId,
    pub model_selection: ModelSelection,
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: ProviderInteractionMode,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub branch: Option<GitRefName>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub worktree_path: Option<TrimmedNonEmptyString>,
    pub lineage: OrchestrationV2AppThreadLineage,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub forked_from: Option<OrchestrationV2ForkedFrom>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub active_provider_thread_id: Option<ProviderThreadId>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub latest_run_id: Option<RunId>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub active_run_id: Option<RunId>,
    pub status: OrchestrationV2ShellThreadStatus,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub pending_runtime_request: Option<serde_json::Value>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub latest_visible_message: Option<serde_json::Value>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub latest_user_message_at: Option<IsoDateTime>,
    pub has_actionable_proposed_plan: bool,
    #[serde(default = "serde_helpers::default_empty_vec")]
    pub pending_background_tasks: Vec<serde_json::Value>,
    #[serde(default = "serde_helpers::default_empty_vec")]
    pub provider_instance_history: Vec<ProviderInstanceId>,
    pub item_count: u64,
    pub visible_item_count: u64,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub archived_at: Option<IsoDateTime>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub settled_override: Option<ThreadSettledOverride>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub settled_at: Option<IsoDateTime>,
    #[serde(flatten, default, skip_serializing_if = "ExtraFields::is_empty")]
    pub extra: ExtraFields,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationProjectShell {
    pub id: ProjectId,
    pub title: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub has_custom_title: Option<bool>,
    pub workspace_root: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "OptionalNullable::is_absent")]
    pub repository_identity: OptionalNullable<RepositoryIdentity>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub default_model_selection: Option<ModelSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub default_thread_env_mode: Option<ThreadEnvMode>,
    pub scripts: Vec<serde_json::Value>,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
    #[serde(flatten, default, skip_serializing_if = "ExtraFields::is_empty")]
    pub extra: ExtraFields,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2ShellSnapshot {
    pub schema_version: PositiveInt,
    pub snapshot_sequence: u64,
    pub threads: Vec<OrchestrationV2ThreadShell>,
    pub archived_threads: Vec<OrchestrationV2ThreadShell>,
    pub projects: Vec<OrchestrationProjectShell>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_json_object")]
    pub older_settled: Option<serde_json::Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2ShellHttpSnapshot {
    pub schema_version: PositiveInt,
    pub snapshot_sequence: u64,
    pub threads: Vec<OrchestrationV2ThreadShell>,
    pub archived_threads: Vec<OrchestrationV2ThreadShell>,
    pub projects: Vec<OrchestrationProjectShell>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_json_object")]
    pub older_settled: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub project_identities: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct OrchestrationV2ShellResumable {
    pub resumable: bool,
}

impl<'de> Deserialize<'de> for OrchestrationV2ShellResumable {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Raw {
            resumable: bool,
        }
        let raw = Raw::deserialize(deserializer)?;
        if !raw.resumable {
            return Err(de::Error::custom(
                "OrchestrationV2ShellResumable requires resumable = true",
            ));
        }
        Ok(Self { resumable: true })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ShellThreadLocation {
    Active,
    Archive,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum OrchestrationV2ShellStreamItem {
    #[serde(rename = "synchronized")]
    Synchronized {},
    #[serde(rename = "snapshot-required")]
    SnapshotRequired {},
    #[serde(rename = "snapshot", rename_all = "camelCase")]
    Snapshot {
        snapshot: OrchestrationV2ShellSnapshot,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        resolved_repository_identity_roots: Option<Vec<String>>,
    },
    #[serde(rename = "project.updated", rename_all = "camelCase")]
    ProjectUpdated {
        sequence: u64,
        project: OrchestrationProjectShell,
    },
    #[serde(rename = "project.removed", rename_all = "camelCase")]
    ProjectRemoved { sequence: u64, project_id: ProjectId },
    #[serde(rename = "thread.updated", rename_all = "camelCase")]
    ThreadUpdated {
        sequence: u64,
        location: ShellThreadLocation,
        thread: OrchestrationV2ThreadShell,
    },
    #[serde(rename = "thread.removed", rename_all = "camelCase")]
    ThreadRemoved {
        sequence: u64,
        location: ShellThreadLocation,
        thread_id: ThreadId,
    },
}

/// Shared base fields present on every `OrchestrationV2TurnItem`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2TurnItemBase {
    pub id: TurnItemId,
    pub thread_id: ThreadId,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub run_id: Option<RunId>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub node_id: Option<NodeId>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub provider_thread_id: Option<ProviderThreadId>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub provider_turn_id: Option<ProviderTurnId>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub native_item_ref: Option<OrchestrationV2ProviderRef>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub parent_item_id: Option<TurnItemId>,
    pub ordinal: u64,
    pub status: OrchestrationV2TurnItemStatus,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub title: Option<String>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub started_at: Option<IsoDateTime>,
    #[serde(deserialize_with = "serde_helpers::required_nullable")]
    pub completed_at: Option<IsoDateTime>,
    pub updated_at: IsoDateTime,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrchestrationV2UserMessageInputIntent {
    TurnStart,
    QueuedTurn,
    Steer,
    PromotedQueuedToSteer,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SystemNoticeLevel {
    Info,
    Warning,
    Error,
}

/// Validated known turn item: enforces required variant fields for every known `type`,
/// while preserving extensible extra fields.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2TurnItem {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(flatten)]
    pub base: OrchestrationV2TurnItemBase,
    #[serde(flatten)]
    pub fields: ExtraFields,
}

impl<'de> Deserialize<'de> for OrchestrationV2TurnItem {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(deserializer)?;
        let kind = value
            .get("type")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| de::Error::missing_field("type"))?
            .to_owned();
        if !is_known_turn_item_type(&kind) {
            return Err(de::Error::custom(format!("unknown turn item type '{kind}'")));
        }

        let base: OrchestrationV2TurnItemBase =
            serde_json::from_value(value.clone()).map_err(de::Error::custom)?;

        // Validate variant-specific required fields for known turn item types so broken
        // payloads for known types ALWAYS fail instead of being silently dropped.
        match kind.as_str() {
            "system_notice" => {
                if !value.get("message").is_some_and(serde_json::Value::is_string) {
                    return Err(de::Error::missing_field("message"));
                }
                if let Some(level) = value.get("level") {
                    let _: SystemNoticeLevel =
                        serde_json::from_value(level.clone()).map_err(de::Error::custom)?;
                }
            }
            "user_message" => {
                let _: MessageId = serde_json::from_value(
                    value
                        .get("messageId")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("messageId"))?,
                )
                .map_err(de::Error::custom)?;
                let _: OrchestrationV2UserMessageInputIntent = serde_json::from_value(
                    value
                        .get("inputIntent")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("inputIntent"))?,
                )
                .map_err(de::Error::custom)?;
                if !value.get("text").is_some_and(serde_json::Value::is_string) {
                    return Err(de::Error::missing_field("text"));
                }
                let _: Vec<ChatAttachment> = serde_json::from_value(
                    value
                        .get("attachments")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("attachments"))?,
                )
                .map_err(de::Error::custom)?;
                if let Some(ctx) = value.get("context") {
                    let _: OrchestrationMessageContext =
                        serde_json::from_value(ctx.clone()).map_err(de::Error::custom)?;
                }
            }
            "assistant_message" => {
                let _: MessageId = serde_json::from_value(
                    value
                        .get("messageId")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("messageId"))?,
                )
                .map_err(de::Error::custom)?;
                if !value.get("text").is_some_and(serde_json::Value::is_string) {
                    return Err(de::Error::missing_field("text"));
                }
                if !value.get("streaming").is_some_and(serde_json::Value::is_boolean) {
                    return Err(de::Error::missing_field("streaming"));
                }
            }
            "reasoning" => {
                if !value.get("text").is_some_and(serde_json::Value::is_string) {
                    return Err(de::Error::missing_field("text"));
                }
                if !value.get("streaming").is_some_and(serde_json::Value::is_boolean) {
                    return Err(de::Error::missing_field("streaming"));
                }
            }
            "proposed_plan" => {
                let _: PlanId = serde_json::from_value(
                    value
                        .get("planId")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("planId"))?,
                )
                .map_err(de::Error::custom)?;
                if !value.get("markdown").is_some_and(serde_json::Value::is_string) {
                    return Err(de::Error::missing_field("markdown"));
                }
                if !value.get("streaming").is_some_and(serde_json::Value::is_boolean) {
                    return Err(de::Error::missing_field("streaming"));
                }
            }
            "command_execution" => {
                if !value.get("input").is_some_and(serde_json::Value::is_string) {
                    return Err(de::Error::missing_field("input"));
                }
            }
            "file_change" => {
                let _: TrimmedNonEmptyString = serde_json::from_value(
                    value
                        .get("fileName")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("fileName"))?,
                )
                .map_err(de::Error::custom)?;
            }
            "checkpoint" => {
                let _: CheckpointId = serde_json::from_value(
                    value
                        .get("checkpointId")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("checkpointId"))?,
                )
                .map_err(de::Error::custom)?;
                let _: CheckpointScopeId = serde_json::from_value(
                    value
                        .get("scopeId")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("scopeId"))?,
                )
                .map_err(de::Error::custom)?;
                if !value.get("files").is_some_and(serde_json::Value::is_array) {
                    return Err(de::Error::missing_field("files"));
                }
            }
            "run_interrupt_request" | "run_interrupt_result" => {
                if !value.get("message").is_some_and(serde_json::Value::is_string) {
                    return Err(de::Error::missing_field("message"));
                }
            }
            "error" => {
                if !value.get("failure").is_some_and(serde_json::Value::is_object) {
                    return Err(de::Error::missing_field("failure"));
                }
            }
            "subagent" => {
                let _: NodeId = serde_json::from_value(
                    value
                        .get("subagentId")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("subagentId"))?,
                )
                .map_err(de::Error::custom)?;
                if !value.get("prompt").is_some_and(serde_json::Value::is_string) {
                    return Err(de::Error::missing_field("prompt"));
                }
            }
            "dynamic_tool" => {
                let _: Option<TrimmedNonEmptyString> = serde_json::from_value(
                    value
                        .get("toolName")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("toolName"))?,
                )
                .map_err(de::Error::custom)?;
                if !value.as_object().is_some_and(|m| m.contains_key("input")) {
                    return Err(de::Error::missing_field("input"));
                }
            }
            "handoff" => {
                let _: ContextHandoffId = serde_json::from_value(
                    value
                        .get("contextHandoffId")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("contextHandoffId"))?,
                )
                .map_err(de::Error::custom)?;
            }
            "thread_created" => {
                let _: ThreadId = serde_json::from_value(
                    value
                        .get("targetThreadId")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("targetThreadId"))?,
                )
                .map_err(de::Error::custom)?;
            }
            "todo_list" => {
                let _: PlanId = serde_json::from_value(
                    value
                        .get("planId")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("planId"))?,
                )
                .map_err(de::Error::custom)?;
                if !value.get("steps").is_some_and(serde_json::Value::is_array) {
                    return Err(de::Error::missing_field("steps"));
                }
            }
            "user_input_request" => {
                let _: RuntimeRequestId = serde_json::from_value(
                    value
                        .get("requestId")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("requestId"))?,
                )
                .map_err(de::Error::custom)?;
                if !value.get("questions").is_some_and(serde_json::Value::is_array) {
                    return Err(de::Error::missing_field("questions"));
                }
            }
            "approval_request" => {
                let _: RuntimeRequestId = serde_json::from_value(
                    value
                        .get("requestId")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("requestId"))?,
                )
                .map_err(de::Error::custom)?;
                if !value.get("requestKind").is_some_and(serde_json::Value::is_string) {
                    return Err(de::Error::missing_field("requestKind"));
                }
            }
            "fork" => {
                let _: OrchestrationV2ForkedFrom = serde_json::from_value(
                    value
                        .get("source")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("source"))?,
                )
                .map_err(de::Error::custom)?;
                let _: ThreadId = serde_json::from_value(
                    value
                        .get("targetThreadId")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("targetThreadId"))?,
                )
                .map_err(de::Error::custom)?;
            }
            "compaction" => {
                let _: Option<ProviderDriverKind> = serde_json::from_value(
                    value
                        .get("driver")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("driver"))?,
                )
                .map_err(de::Error::custom)?;
            }
            "secret_request" => {
                if !value.get("secretStatus").is_some_and(serde_json::Value::is_string) {
                    return Err(de::Error::missing_field("secretStatus"));
                }
            }
            "canix_secret_request" => {
                if !value.get("canixStatus").is_some_and(serde_json::Value::is_string) {
                    return Err(de::Error::missing_field("canixStatus"));
                }
            }
            "link_request" => {
                if !value.get("linkStatus").is_some_and(serde_json::Value::is_string) {
                    return Err(de::Error::missing_field("linkStatus"));
                }
            }
            "feedback_request" => {
                if !value.get("feedbackStatus").is_some_and(serde_json::Value::is_string) {
                    return Err(de::Error::missing_field("feedbackStatus"));
                }
            }
            "handoff_request" => {
                if !value.get("handoffStatus").is_some_and(serde_json::Value::is_string) {
                    return Err(de::Error::missing_field("handoffStatus"));
                }
            }
            "operator_request"
                if !value.get("request").is_some_and(serde_json::Value::is_object) =>
            {
                return Err(de::Error::missing_field("request"));
            }
            _ => {}
        }

        let mut fields = match value {
            serde_json::Value::Object(map) => map.into_iter().collect::<ExtraFields>(),
            _ => ExtraFields::new(),
        };
        for base_key in [
            "type",
            "id",
            "threadId",
            "runId",
            "nodeId",
            "providerThreadId",
            "providerTurnId",
            "nativeItemRef",
            "parentItemId",
            "ordinal",
            "status",
            "title",
            "startedAt",
            "completedAt",
            "updatedAt",
        ] {
            fields.remove(base_key);
        }

        Ok(Self { kind, base, fields })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectedTurnItemVisibility {
    Local,
    Inherited,
    Synthetic,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2ProjectedTurnItem {
    pub position: u64,
    pub visibility: ProjectedTurnItemVisibility,
    pub source_thread_id: ThreadId,
    pub source_item_id: TurnItemId,
    pub item: OrchestrationV2TurnItem,
}

fn deserialize_forward_compat_turn_items<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<OrchestrationV2TurnItem>, D::Error> {
    let raw_items = Vec::<serde_json::Value>::deserialize(deserializer)?;
    let mut out = Vec::with_capacity(raw_items.len());
    for raw in raw_items {
        let kind = raw
            .get("type")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| de::Error::missing_field("type"))?;
        if !is_known_turn_item_type(kind) {
            continue;
        }
        let item: OrchestrationV2TurnItem =
            serde_json::from_value(raw).map_err(de::Error::custom)?;
        out.push(item);
    }
    Ok(out)
}

fn deserialize_forward_compat_projected_turn_items<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<OrchestrationV2ProjectedTurnItem>, D::Error> {
    let raw_rows = Vec::<serde_json::Value>::deserialize(deserializer)?;
    let mut out = Vec::with_capacity(raw_rows.len());
    for raw in raw_rows {
        let item_type = raw
            .get("item")
            .and_then(|v| v.get("type"))
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| de::Error::missing_field("item.type"))?;
        if !is_known_turn_item_type(item_type) {
            continue;
        }
        let row: OrchestrationV2ProjectedTurnItem =
            serde_json::from_value(raw).map_err(de::Error::custom)?;
        out.push(row);
    }
    Ok(out)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2ThreadProjection {
    pub thread: OrchestrationV2AppThread,
    pub runs: Vec<serde_json::Value>,
    pub attempts: Vec<serde_json::Value>,
    pub nodes: Vec<serde_json::Value>,
    pub subagents: Vec<serde_json::Value>,
    pub provider_sessions: Vec<serde_json::Value>,
    pub provider_threads: Vec<serde_json::Value>,
    pub provider_turns: Vec<serde_json::Value>,
    pub runtime_requests: Vec<serde_json::Value>,
    pub messages: Vec<serde_json::Value>,
    pub plans: Vec<serde_json::Value>,
    #[serde(deserialize_with = "deserialize_forward_compat_turn_items")]
    pub turn_items: Vec<OrchestrationV2TurnItem>,
    pub checkpoint_scopes: Vec<serde_json::Value>,
    pub checkpoints: Vec<serde_json::Value>,
    pub context_handoffs: Vec<serde_json::Value>,
    pub context_transfers: Vec<serde_json::Value>,
    #[serde(deserialize_with = "deserialize_forward_compat_projected_turn_items")]
    pub visible_turn_items: Vec<OrchestrationV2ProjectedTurnItem>,
    pub updated_at: IsoDateTime,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2DomainEvent {
    pub id: EventId,
    #[serde(rename = "type")]
    pub event_type: String,
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<RunId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver: Option<ProviderDriverKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_instance_id: Option<ProviderInstanceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_event_id: Option<RawEventId>,
    pub occurred_at: IsoDateTime,
    pub payload: serde_json::Value,
}

impl<'de> Deserialize<'de> for OrchestrationV2DomainEvent {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            id: EventId,
            #[serde(rename = "type")]
            event_type: String,
            thread_id: ThreadId,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            run_id: Option<RunId>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            node_id: Option<NodeId>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            driver: Option<ProviderDriverKind>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            provider_instance_id: Option<ProviderInstanceId>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            raw_event_id: Option<RawEventId>,
            occurred_at: IsoDateTime,
            payload: serde_json::Value,
        }
        let raw = Raw::deserialize(deserializer)?;
        if !is_known_domain_event_type(&raw.event_type) {
            return Err(de::Error::custom(format!(
                "unknown domain event type '{}'",
                raw.event_type
            )));
        }
        // Validate strict payloads for known event types so malformed known events fail.
        match raw.event_type.as_str() {
            "provider-session.detached" => {
                let _: OrchestrationV2ProviderSessionDetached =
                    serde_json::from_value(raw.payload.clone()).map_err(de::Error::custom)?;
            }
            "turn-item.updated" => {
                let _: OrchestrationV2TurnItem =
                    serde_json::from_value(raw.payload.clone()).map_err(de::Error::custom)?;
            }
            "thread.visit-recorded" => {
                let _: OrchestrationV2ThreadVisit =
                    serde_json::from_value(raw.payload.clone()).map_err(de::Error::custom)?;
            }
            "thread.created"
            | "thread.archived"
            | "thread.unarchived"
            | "thread.deleted"
            | "thread.settled"
            | "thread.unsettled"
            | "thread.snoozed"
            | "thread.unsnoozed"
            | "thread.pinned"
            | "thread.auto-settle-set"
            | "thread.unpinned"
            | "thread.pin-reordered"
            | "thread.active-reordered"
            | "thread.tags-updated"
            | "thread.group-updated"
            | "thread.tool-overrides-updated"
            | "thread.visited"
            | "thread.marked-unread"
            | "thread.metadata-updated"
            | "thread.pull-request-synced"
            | "thread.issue-synced"
            | "thread.runtime-mode-updated"
            | "thread.interaction-mode-updated"
            | "thread.model-selection-updated"
            | "thread.provider-switched"
            | "thread.guest-share-updated" => {
                let _: OrchestrationV2AppThread =
                    serde_json::from_value(raw.payload.clone()).map_err(de::Error::custom)?;
            }
            _ => {
                if !raw.payload.is_object() {
                    return Err(de::Error::custom("domain event payload must be an object"));
                }
            }
        }
        Ok(Self {
            id: raw.id,
            event_type: raw.event_type,
            thread_id: raw.thread_id,
            run_id: raw.run_id,
            node_id: raw.node_id,
            driver: raw.driver,
            provider_instance_id: raw.provider_instance_id,
            raw_event_id: raw.raw_event_id,
            occurred_at: raw.occurred_at,
            payload: raw.payload,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2ThreadDetailSnapshot {
    pub snapshot_sequence: u64,
    pub projection: OrchestrationV2ThreadProjection,
    #[serde(default, skip_serializing_if = "OptionalNullable::is_absent")]
    pub history_cursor: OptionalNullable<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub has_more_history: Option<bool>,
    #[serde(default, skip_serializing_if = "OptionalNullable::is_absent")]
    pub latest_local_turn_ordinal: OptionalNullable<u64>,
}

/// Bounded thread snapshot supporting optional `ids` compact table expansion/interning.
#[derive(Clone, Debug, PartialEq)]
pub struct OrchestrationV2ThreadBoundedSnapshot {
    pub snapshot_sequence: u64,
    pub projection: OrchestrationV2ThreadProjection,
    pub history_cursor: Option<TrimmedNonEmptyString>,
    pub has_more_history: bool,
    pub latest_local_turn_ordinal: Option<u64>,
    pub turn_items_omit_local_visible: Option<bool>,
    pub id_table: Option<bool>,
}

impl Serialize for OrchestrationV2ThreadBoundedSnapshot {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Wire<'a> {
            snapshot_sequence: u64,
            projection: &'a OrchestrationV2ThreadProjection,
            history_cursor: &'a Option<TrimmedNonEmptyString>,
            has_more_history: bool,
            latest_local_turn_ordinal: Option<u64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            turn_items_omit_local_visible: Option<bool>,
            #[serde(skip_serializing_if = "Option::is_none")]
            id_table: Option<bool>,
        }
        let wire = Wire {
            snapshot_sequence: self.snapshot_sequence,
            projection: &self.projection,
            history_cursor: &self.history_cursor,
            has_more_history: self.has_more_history,
            latest_local_turn_ordinal: self.latest_local_turn_ordinal,
            turn_items_omit_local_visible: self.turn_items_omit_local_visible,
            id_table: self.id_table,
        };
        let encoded = serde_json::to_value(&wire).map_err(serde::ser::Error::custom)?;
        let final_val = intern_record_id_table(encoded, Some("projection"));
        final_val.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for OrchestrationV2ThreadBoundedSnapshot {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            snapshot_sequence: u64,
            projection: OrchestrationV2ThreadProjection,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            history_cursor: Option<TrimmedNonEmptyString>,
            has_more_history: bool,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            latest_local_turn_ordinal: Option<u64>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            turn_items_omit_local_visible: Option<bool>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            id_table: Option<bool>,
        }
        let mut raw_val = serde_json::Value::deserialize(deserializer)?;
        expand_record_id_table(&mut raw_val, Some("projection"));
        let raw: Raw = serde_json::from_value(raw_val).map_err(de::Error::custom)?;
        if raw.turn_items_omit_local_visible == Some(false) || raw.id_table == Some(false) {
            return Err(de::Error::custom(
                "turnItemsOmitLocalVisible and idTable markers must be true when present",
            ));
        }
        Ok(Self {
            snapshot_sequence: raw.snapshot_sequence,
            projection: raw.projection,
            history_cursor: raw.history_cursor,
            has_more_history: raw.has_more_history,
            latest_local_turn_ordinal: raw.latest_local_turn_ordinal,
            turn_items_omit_local_visible: raw.turn_items_omit_local_visible,
            id_table: raw.id_table,
        })
    }
}

/// Thread history page with `ids` compact table support and forward-compatible unknown item skipping.
#[derive(Clone, Debug, PartialEq)]
pub struct OrchestrationV2ThreadHistoryPage {
    pub snapshot_sequence: u64,
    pub items: Vec<OrchestrationV2ProjectedTurnItem>,
    pub next_cursor: Option<TrimmedNonEmptyString>,
    pub has_more_history: bool,
    pub subagents: Option<Vec<serde_json::Value>>,
    pub detached: Option<bool>,
    pub has_earlier_user_message: Option<bool>,
    pub id_table: Option<bool>,
}

impl Serialize for OrchestrationV2ThreadHistoryPage {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Wire<'a> {
            snapshot_sequence: u64,
            items: &'a [OrchestrationV2ProjectedTurnItem],
            next_cursor: &'a Option<TrimmedNonEmptyString>,
            has_more_history: bool,
            #[serde(skip_serializing_if = "Option::is_none")]
            subagents: &'a Option<Vec<serde_json::Value>>,
            #[serde(skip_serializing_if = "Option::is_none")]
            detached: Option<bool>,
            #[serde(skip_serializing_if = "Option::is_none")]
            has_earlier_user_message: Option<bool>,
            #[serde(skip_serializing_if = "Option::is_none")]
            id_table: Option<bool>,
        }
        let wire = Wire {
            snapshot_sequence: self.snapshot_sequence,
            items: &self.items,
            next_cursor: &self.next_cursor,
            has_more_history: self.has_more_history,
            subagents: &self.subagents,
            detached: self.detached,
            has_earlier_user_message: self.has_earlier_user_message,
            id_table: self.id_table,
        };
        let encoded = serde_json::to_value(&wire).map_err(serde::ser::Error::custom)?;
        let final_val = intern_record_id_table(encoded, None);
        final_val.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for OrchestrationV2ThreadHistoryPage {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            snapshot_sequence: u64,
            #[serde(deserialize_with = "deserialize_forward_compat_projected_turn_items")]
            items: Vec<OrchestrationV2ProjectedTurnItem>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            next_cursor: Option<TrimmedNonEmptyString>,
            has_more_history: bool,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            subagents: Option<Vec<serde_json::Value>>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            detached: Option<bool>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            has_earlier_user_message: Option<bool>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            id_table: Option<bool>,
        }
        let mut raw_val = serde_json::Value::deserialize(deserializer)?;
        expand_record_id_table(&mut raw_val, None);
        let raw: Raw = serde_json::from_value(raw_val).map_err(de::Error::custom)?;
        if raw.detached == Some(false)
            || raw.has_earlier_user_message == Some(false)
            || raw.id_table == Some(false)
        {
            return Err(de::Error::custom(
                "detached, hasEarlierUserMessage, and idTable markers must be true when present",
            ));
        }
        Ok(Self {
            snapshot_sequence: raw.snapshot_sequence,
            items: raw.items,
            next_cursor: raw.next_cursor,
            has_more_history: raw.has_more_history,
            subagents: raw.subagents,
            detached: raw.detached,
            has_earlier_user_message: raw.has_earlier_user_message,
            id_table: raw.id_table,
        })
    }
}

/// Thread stream item supporting `ids` table expansion and decode-only `UnknownEvent` for
/// future event types or future turn-item types while still rejecting broken known events.
#[derive(Clone, Debug, PartialEq)]
pub enum OrchestrationV2ThreadStreamItem {
    Synchronized,
    Snapshot {
        snapshot_sequence: u64,
        projection: Box<OrchestrationV2ThreadProjection>,
        history_cursor: OptionalNullable<TrimmedNonEmptyString>,
        has_more_history: Option<bool>,
        latest_local_turn_ordinal: OptionalNullable<u64>,
        turn_items_omit_local_visible: Option<bool>,
        id_table: Option<bool>,
    },
    Event {
        sequence: u64,
        event: OrchestrationV2DomainEvent,
    },
    /// Decode-only: unknown event type or `turn-item.updated` with unknown item type.
    UnknownEvent {
        sequence: u64,
        event_type: String,
    },
}

impl Serialize for OrchestrationV2ThreadStreamItem {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Synchronized => {
                #[derive(Serialize)]
                struct Wire {
                    kind: &'static str,
                }
                Wire {
                    kind: "synchronized",
                }
                .serialize(serializer)
            }
            Self::Snapshot {
                snapshot_sequence,
                projection,
                history_cursor,
                has_more_history,
                latest_local_turn_ordinal,
                turn_items_omit_local_visible,
                id_table,
            } => {
                #[derive(Serialize)]
                #[serde(rename_all = "camelCase")]
                struct Wire<'a> {
                    kind: &'static str,
                    snapshot_sequence: u64,
                    projection: &'a OrchestrationV2ThreadProjection,
                    #[serde(skip_serializing_if = "OptionalNullable::is_absent")]
                    history_cursor: &'a OptionalNullable<TrimmedNonEmptyString>,
                    #[serde(skip_serializing_if = "Option::is_none")]
                    has_more_history: Option<bool>,
                    #[serde(skip_serializing_if = "OptionalNullable::is_absent")]
                    latest_local_turn_ordinal: &'a OptionalNullable<u64>,
                    #[serde(skip_serializing_if = "Option::is_none")]
                    turn_items_omit_local_visible: Option<bool>,
                    #[serde(skip_serializing_if = "Option::is_none")]
                    id_table: Option<bool>,
                }
                let encoded = serde_json::to_value(Wire {
                    kind: "snapshot",
                    snapshot_sequence: *snapshot_sequence,
                    projection,
                    history_cursor,
                    has_more_history: *has_more_history,
                    latest_local_turn_ordinal,
                    turn_items_omit_local_visible: *turn_items_omit_local_visible,
                    id_table: *id_table,
                })
                .map_err(serde::ser::Error::custom)?;
                intern_record_id_table(encoded, Some("projection")).serialize(serializer)
            }
            Self::Event { sequence, event } => {
                #[derive(Serialize)]
                struct Wire<'a> {
                    kind: &'static str,
                    sequence: u64,
                    event: &'a OrchestrationV2DomainEvent,
                }
                Wire {
                    kind: "event",
                    sequence: *sequence,
                    event,
                }
                .serialize(serializer)
            }
            Self::UnknownEvent { .. } => Err(serde::ser::Error::custom(
                "Servers never send unknown thread events.",
            )),
        }
    }
}

impl<'de> Deserialize<'de> for OrchestrationV2ThreadStreamItem {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut value = serde_json::Value::deserialize(deserializer)?;
        let kind = value
            .get("kind")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| de::Error::missing_field("kind"))?
            .to_owned();
        match kind.as_str() {
            "synchronized" => Ok(Self::Synchronized),
            "snapshot" => {
                expand_record_id_table(&mut value, Some("projection"));
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct RawSnap {
                    snapshot_sequence: u64,
                    projection: Box<OrchestrationV2ThreadProjection>,
                    #[serde(default)]
                    history_cursor: OptionalNullable<TrimmedNonEmptyString>,
                    #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
                    has_more_history: Option<bool>,
                    #[serde(default)]
                    latest_local_turn_ordinal: OptionalNullable<u64>,
                    #[serde(default, deserialize_with = "serde_helpers::optional_true")]
                    turn_items_omit_local_visible: Option<bool>,
                    #[serde(default, deserialize_with = "serde_helpers::optional_true")]
                    id_table: Option<bool>,
                }
                let snap: RawSnap = serde_json::from_value(value).map_err(de::Error::custom)?;
                Ok(Self::Snapshot {
                    snapshot_sequence: snap.snapshot_sequence,
                    projection: snap.projection,
                    history_cursor: snap.history_cursor,
                    has_more_history: snap.has_more_history,
                    latest_local_turn_ordinal: snap.latest_local_turn_ordinal,
                    turn_items_omit_local_visible: snap.turn_items_omit_local_visible,
                    id_table: snap.id_table,
                })
            }
            "event" => {
                let sequence: u64 = serde_json::from_value(
                    value
                        .get("sequence")
                        .cloned()
                        .ok_or_else(|| de::Error::missing_field("sequence"))?,
                )
                .map_err(de::Error::custom)?;
                let event_val = value
                    .get("event")
                    .cloned()
                    .ok_or_else(|| de::Error::missing_field("event"))?;
                let event_type = event_val
                    .get("type")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| de::Error::missing_field("event.type"))?
                    .to_owned();

                if !is_known_domain_event_type(&event_type) {
                    return Ok(Self::UnknownEvent {
                        sequence,
                        event_type,
                    });
                }
                if event_type == "turn-item.updated"
                    && let Some(payload_type) = event_val
                        .get("payload")
                        .and_then(|p| p.get("type"))
                        .and_then(serde_json::Value::as_str)
                    && !is_known_turn_item_type(payload_type)
                {
                    return Ok(Self::UnknownEvent {
                        sequence,
                        event_type,
                    });
                }
                let event: OrchestrationV2DomainEvent =
                    serde_json::from_value(event_val).map_err(de::Error::custom)?;
                Ok(Self::Event { sequence, event })
            }
            other => Err(de::Error::custom(format!(
                "unknown OrchestrationV2ThreadStreamItem kind '{other}'"
            ))),
        }
    }
}

/// Client-dispatched orchestration commands (explicitly excludes server-internal commands like `checkpoint.rollback.fail`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum OrchestrationV2ClientCommand {
    #[serde(rename = "thread.stop", rename_all = "camelCase")]
    ThreadStop {
        command_id: CommandId,
        thread_id: ThreadId,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        expected_run_id: Option<RunId>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        reason: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        stop_delegated_tasks: Option<bool>,
    },
    #[serde(rename = "thread.archive", rename_all = "camelCase")]
    ThreadArchive {
        command_id: CommandId,
        thread_id: ThreadId,
    },
    #[serde(rename = "thread.unarchive", rename_all = "camelCase")]
    ThreadUnarchive {
        command_id: CommandId,
        thread_id: ThreadId,
    },
    #[serde(rename = "thread.delete", rename_all = "camelCase")]
    ThreadDelete {
        command_id: CommandId,
        thread_id: ThreadId,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        only_if_unused: Option<bool>,
    },
    #[serde(rename = "thread.settle", rename_all = "camelCase")]
    ThreadSettle {
        command_id: CommandId,
        thread_id: ThreadId,
    },
    #[serde(rename = "thread.unsettle", rename_all = "camelCase")]
    ThreadUnsettle {
        command_id: CommandId,
        thread_id: ThreadId,
    },
    #[serde(rename = "thread.guest-share.close", rename_all = "camelCase")]
    ThreadGuestShareClose {
        command_id: CommandId,
        thread_id: ThreadId,
    },
    #[serde(rename = "thread.guest-message.dismiss", rename_all = "camelCase")]
    ThreadGuestMessageDismiss {
        command_id: CommandId,
        thread_id: ThreadId,
        guest_message_id: GuestMessageId,
    },
    #[serde(rename = "checkpoint.rollback", rename_all = "camelCase")]
    CheckpointRollback {
        command_id: CommandId,
        thread_id: ThreadId,
        scope_id: CheckpointScopeId,
        checkpoint_id: CheckpointId,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2DispatchCommandResult {
    pub sequence: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2SubscribeShellInput {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub after_sequence: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_true")]
    pub http_snapshot_fallback: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub known_project_identities: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub request_completion_marker: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub omit_idle_subagents: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub omit_older_settled: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationV2SubscribeThreadInput {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub after_sequence: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub request_completion_marker: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub accept_bounded_snapshot: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub accept_deferred_work: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub accept_compact_turn_items: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub accept_deduped_bodies: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub accept_compact_ids: Option<bool>,
}

/// Tagged orchestration RPC errors (`_tag` discriminant).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "_tag")]
pub enum OrchestrationV2Error {
    #[serde(rename = "OrchestrationV2DispatchCommandError", rename_all = "camelCase")]
    DispatchCommand {
        command_id: CommandId,
        command_type: String,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
        detail: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cause: Option<serde_json::Value>,
    },
    #[serde(rename = "OrchestrationV2GetThreadProjectionError", rename_all = "camelCase")]
    GetThreadProjection {
        thread_id: ThreadId,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_true")]
        missing: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cause: Option<serde_json::Value>,
    },
    #[serde(rename = "OrchestrationV2GetShellSnapshotError", rename_all = "camelCase")]
    GetShellSnapshot {
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cause: Option<serde_json::Value>,
    },
    #[serde(rename = "OrchestrationV2ThreadLaunchError", rename_all = "camelCase")]
    ThreadLaunch {
        command_id: CommandId,
        project_id: ProjectId,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cause: Option<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_true")]
        thread_id_taken: Option<bool>,
    },
}

/// Keep unused ID imports clean if extended later.
#[allow(dead_code)]
fn _unused_ids(_: (ContextTransferId, RunAttemptId, RuntimeRequestId, ScheduledTaskId)) {}
