//! Discovery and direct invocation use the same closed operation table.

use crate::auth::AuthenticatedSession;
use crate::mcp::{
    McpCallError, McpCapability, McpClientAccess, McpInvocationScope, OperationCapabilityMetadata,
    RegisteredMcpTool, RegisteredMcpToolkit, ToolAccessClass, ToolVisibilityRule, authorize_tool_call,
};
use canicode_protocol::auth::AuthEnvironmentScope;
use canicode_protocol::p5::EXECUTION_RUN_MAX_CONCURRENCY;
use canicode_protocol::primitives::RuntimeMode;
use serde_json::{Value, json};

const TOOLKIT: &str = "executionRuns";
const FAMILY: &str = "orchestrator";

// The legacy "client" namespace loses both the grant and the authenticated mode ceiling.
// Only the authenticator, never tool arguments, constructs invocation scopes.
const VERIFIED_CLIENT: &str = "verified-client";

/// Project a verified session before MCP discovery and request-mode narrowing.
pub fn verified_client_scope(
    environment_id: &str,
    session: &AuthenticatedSession,
) -> McpInvocationScope {
    let read = session.has_scope(AuthEnvironmentScope::OrchestrationRead);
    let operate = session.has_scope(AuthEnvironmentScope::OrchestrationOperate);
    let access = match (operate, session.runtime_mode_ceiling) {
        (false, _) => McpClientAccess::ReadOnly,
        (true, Some(RuntimeMode::ApprovalRequired)) => McpClientAccess::ApprovalRequired,
        (true, Some(RuntimeMode::AutoAcceptEdits)) => McpClientAccess::AutoAcceptEdits,
        (true, Some(RuntimeMode::Auto)) => McpClientAccess::Auto,
        (true, Some(RuntimeMode::FullAccess) | None) => McpClientAccess::FullAccess,
    };
    let mut scope = McpInvocationScope::outside_client(environment_id, &session.session_id, access);
    if !read {
        scope.capabilities.remove(&McpCapability::Orchestration);
    }
    if operate {
        scope.capabilities.insert(McpCapability::OrchestrationOperate);
    }
    if let Some(client) = &mut scope.client {
        client.linked = session.peer_link;
    }
    scope.request_namespace = VERIFIED_CLIENT.into();
    scope
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Operation {
    Validate,
    Prepare,
    Graph,
    Start,
    Status,
    Inspect,
    Pause,
    Resume,
    Retry,
    Cancel,
    Evidence,
}

use Operation::*;

const OPERATIONS: [(&str, Operation, &str); 11] = [
    ("plan_validate", Validate, "Check plan Markdown and return diagnostics, bindings and policy revision."),
    ("plan_prepare", Prepare, "Prepare checked Markdown using the bindings and revisions from plan_validate."),
    ("plan_graph", Graph, "Read a prepared plan's dependency graph and launch revisions."),
    ("run_start", Start, "Start a prepared plan with its checked revisions and an idempotency key."),
    ("run_status", Status, "Read run status, revision and pending external gates."),
    ("run_inspect", Inspect, "Inspect one plan thread, its review receipts and run gates."),
    ("run_pause", Pause, "Pause a run at the observed revision."),
    ("run_resume", Resume, "Resume a paused run without overriding reviews or external gates."),
    ("run_retry", Retry, "Retry a plan thread at the observed run revision."),
    ("run_cancel", Cancel, "Cancel a run at the observed revision."),
    ("run_evidence", Evidence, "Read verification records and approval receipts for one plan thread."),
];

pub(super) fn handles(name: &str) -> bool {
    OPERATIONS.iter().any(|(n, _, _)| *n == name)
}

impl Operation {
    fn access(self) -> (ToolAccessClass, ToolVisibilityRule, McpCapability, &'static str) {
        match self {
            Validate | Graph | Status | Inspect | Evidence => (
                ToolAccessClass::Read,
                ToolVisibilityRule::Always,
                McpCapability::Orchestration,
                "orchestration:read",
            ),
            Prepare | Start | Pause | Resume | Retry | Cancel => (
                ToolAccessClass::WriteEnvironment,
                ToolVisibilityRule::HiddenFromSubagents,
                McpCapability::OrchestrationOperate,
                "orchestration:operate",
            ),
        }
    }

    fn schema(self) -> Value {
        let string = json!({"type":"string", "minLength":1});
        let revision = json!({"type":"integer", "minimum":0});
        let mut properties = serde_json::Map::new();
        properties.insert("projectId".into(), string.clone());
        match self {
            Validate | Prepare => {
                properties.insert("source".into(), json!({"type":"string", "minLength":1}));
            }
            Graph => {
                properties.insert("planId".into(), string.clone());
            }
            Start => {
                properties.insert("preparedPlanId".into(), string.clone());
                properties.insert("baseBranchRef".into(), string.clone());
                properties.insert("maxConcurrency".into(), json!({
                    "type":"integer", "minimum":1, "maximum":EXECUTION_RUN_MAX_CONCURRENCY
                }));
            }
            Status | Inspect | Pause | Resume | Retry | Cancel | Evidence => {
                properties.insert("runId".into(), string.clone());
            }
        }
        if matches!(self, Prepare | Start) {
            properties.insert("requestId".into(), string.clone());
            properties.insert("expectedRolesRevision".into(), revision.clone());
            properties.insert("expectedPolicySnapshot".into(), json!({"type":["string","null"]}));
        }
        if self == Prepare {
            let assignment = json!({
                "type":"object", "additionalProperties":false,
                "required":["role","source","selection","effort","freshContext"],
                "properties":{
                    "role":string,"source":{"enum":["workspace","plan","thread"]},
                    "effort":string,"freshContext":{"const":true},
                    "selection":{"type":"object","additionalProperties":false,
                        "required":["instanceId","model"],
                        "properties":{"instanceId":string,"model":string,
                            "options":{"type":"array","items":{"type":"object",
                                "additionalProperties":false,"required":["id","value"],
                                "properties":{"id":string,"value":{"type":["string","boolean"]}}}}}}
                }
            });
            properties.insert("expectedBindings".into(), json!({
                "type":"array", "description":"Use bindings from plan_validate verbatim.",
                "items":{"type":"object", "additionalProperties":false,
                    "required":["threadId","run","review"],
                    "properties":{"threadId":string,"run":assignment,"review":assignment}}
            }));
        }
        if matches!(self, Pause | Resume | Retry | Cancel) {
            properties.insert("expectedRevision".into(), revision);
        }
        if matches!(self, Inspect | Retry | Evidence) {
            properties.insert("planThreadId".into(), string.clone());
        }
        // The MCP transport rejects null in top-level required fields. Keep this key
        // required in the full schema and in the RPC decoder, including explicit null.
        let required: Vec<_> = properties.keys()
            .filter(|key| *key != "expectedPolicySnapshot")
            .cloned()
            .collect();
        if matches!(self, Validate | Prepare) {
            properties.insert("sourceThreadId".into(), string);
        }
        let mut schema = json!({
            "type":"object", "properties":properties, "required":required, "additionalProperties":false
        });
        if matches!(self, Prepare | Start) {
            schema["allOf"] = json!([{"required":["expectedPolicySnapshot"]}]);
        }
        schema
    }
}

pub(super) fn toolkit(enabled: bool) -> Option<RegisteredMcpToolkit> {
    enabled.then(|| RegisteredMcpToolkit {
        id: TOOLKIT.into(),
        family: FAMILY.into(),
        in_layer_tools: true,
        tools: OPERATIONS.into_iter().map(|(name, op, description)| {
            let (access_class, visibility, capability, scope) = op.access();
            RegisteredMcpTool {
                name: name.into(),
                toolkit: TOOLKIT.into(),
                description: description.into(),
                input_schema: op.schema(),
                read_only_hint: access_class == ToolAccessClass::Read,
                destructive_hint: op == Cancel,
                capability: Some(OperationCapabilityMetadata {
                    operation: name.into(),
                    toolkit: TOOLKIT.into(),
                    family: FAMILY.into(),
                    access_class,
                    visibility,
                    required_capability: Some(capability),
                    issue_pr_permission: None,
                    capability_explanation: format!(
                        "{description} Requires {scope} and CANICODE_EXECUTION_RUNS=1."
                    ),
                    readiness_dimensions: vec![
                        "access".into(),
                        "target_registration".into(),
                        "executionRunsV1".into(),
                        scope.into(),
                    ],
                    discovery_side_effect_free: true,
                }),
            }
        }).collect(),
    })
}

pub(super) fn authorize(
    enabled: bool,
    environment_id: &str,
    scope: &McpInvocationScope,
    name: &str,
) -> Result<Operation, McpCallError> {
    if !enabled {
        return Err(McpCallError::Forbidden("Execution runs require CANICODE_EXECUTION_RUNS=1.".into()));
    }
    if scope.environment_id != environment_id
        || scope.client.is_some() == scope.thread.is_some()
        || (scope.client.is_some() && scope.request_namespace != VERIFIED_CLIENT)
    {
        return Err(McpCallError::Forbidden("Invalid execution caller.".into()));
    }
    let (_, op, _) = OPERATIONS.iter().find(|(n, _, _)| *n == name)
        .ok_or_else(|| McpCallError::Forbidden("Unsupported execution operation.".into()))?;
    let (access, visibility, capability, _) = op.access();
    authorize_tool_call(scope, name, access, visibility, Some(capability))
        .map_err(|denial| McpCallError::Forbidden(denial.message))?;
    Ok(*op)
}
