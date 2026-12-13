use super::{capability::PendingGate, checks::*, common::*, delegation::*};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::{future::Future, pin::Pin};
use ts_rs::TS;

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct HookContext {
    pub schema_version: SchemaVersion,
    pub hook_call_id: Id,
    pub event_id: Id,
    pub objective_id: Id,
    pub caller_task_id: Id,
    pub caller_role: Role,
    pub policy_version: String,
    pub capability_snapshot_ref: Id,
    pub permission_snapshot_ref: Id,
    pub state_snapshot_ref: Id,
    pub deadline_unix_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum HookDecision<T> {
    Allow { decision_id: Id },
    Rewrite { decision_id: Id, request: T, reason: String },
    Deny { decision_id: Id, code: String, reason: String },
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum FollowUpAction {
    ReplaceTask { action_key: Id, failed_task_id: Id, target: TargetRequest, evidence: NonEmptyEvidenceRefs },
    RequestReview { action_key: Id, change_set_id: Id, revision_id: Id },
    ContinueOptimization { action_key: Id, objective_id: Id, iteration: u32 },
    AddGate { action_key: Id, gate: PendingGate },
    RecordOnly { action_key: Id, evidence_refs: Vec<Id> },
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "decision", rename_all = "snake_case", deny_unknown_fields)]
pub enum SettleDecision {
    Allow,
    Block { pending_gate_refs: Vec<Id>, code: String, reason: String },
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct ThreadSnapshot {
    pub thread_id: Id,
    pub objective_id: Id,
    pub revision_id: Id,
    pub pending_gates: Vec<PendingGate>,
    pub uncertain_operation_refs: Vec<Id>,
    pub active_work_item_refs: Vec<Id>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct HookError { pub code: String, pub message: String }

pub type HookFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, HookError>> + Send + 'a>>;

/// Object-safe and shared by built-in implementations and the stdio bridge.
/// Context is host-authenticated, immutable and bounded. Results are proposals.
pub trait PolicyHook: Send + Sync {
    fn before_delegate_task<'a>(&'a self, ctx: &'a HookContext, req: &'a DelegateRequest) -> HookFuture<'a, HookDecision<DelegateRequest>>;
    fn on_turn_completed<'a>(&'a self, ctx: &'a HookContext, turn: &'a WorkerResult) -> HookFuture<'a, ()>;
    fn on_verification_result<'a>(&'a self, ctx: &'a HookContext, verification: &'a VerificationResult) -> HookFuture<'a, Vec<FollowUpAction>>;
    fn before_thread_settle<'a>(&'a self, ctx: &'a HookContext, thread: &'a ThreadSnapshot) -> HookFuture<'a, SettleDecision>;
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
pub enum RpcVersion { #[serde(rename = "2.0")] V2 }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HookMethod { BeforeDelegateTask, OnTurnCompleted, OnVerificationResult, BeforeThreadSettle }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct RpcRequest<T> { pub jsonrpc: RpcVersion, pub id: Id, pub method: HookMethod, pub params: T }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct BeforeDelegateParams { pub ctx: HookContext, pub req: DelegateRequest }
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct TurnCompletedParams { pub ctx: HookContext, pub turn: WorkerResult }
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct VerificationParams { pub ctx: HookContext, pub verification: VerificationResult }
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct SettleParams { pub ctx: HookContext, pub thread: ThreadSnapshot }

/// A concrete registration table makes method/params mismatches undecodable.
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "method", rename_all = "snake_case", deny_unknown_fields)]
pub enum HookRpcRequest {
    BeforeDelegateTask { jsonrpc: RpcVersion, id: Id, params: BeforeDelegateParams },
    OnTurnCompleted { jsonrpc: RpcVersion, id: Id, params: TurnCompletedParams },
    OnVerificationResult { jsonrpc: RpcVersion, id: Id, params: VerificationParams },
    BeforeThreadSettle { jsonrpc: RpcVersion, id: Id, params: SettleParams },
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct RpcSuccess<T> { pub jsonrpc: RpcVersion, pub id: Id, pub result: T }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(untagged)]
pub enum HookRpcSuccess {
    Delegation(RpcSuccess<HookDecision<DelegateRequest>>),
    TurnCompleted(RpcSuccess<()>),
    Verification(RpcSuccess<Vec<FollowUpAction>>),
    Settlement(RpcSuccess<SettleDecision>),
}
// Union deserialization is only transport parsing; the pending call's method
// selects the specific allowed result type before any proposal is accepted.
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct RpcErrorBody { pub code: i32, pub message: String, pub data: Option<HookError> }
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(untagged)]
pub enum RpcErrorId { Known(Id), Unidentified(()) }
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct RpcFailure { pub jsonrpc: RpcVersion, pub id: RpcErrorId, pub error: RpcErrorBody }
// The dispatcher maps each method to its concrete Params/Result type, checks the
// envelope method before deserializing params. Unit completion uses result:null.
