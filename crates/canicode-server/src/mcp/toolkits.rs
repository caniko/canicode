#![forbid(unsafe_code)]

//! Complete registry of all 18 `McpHttpServer.layerTools` toolkits plus `layerToolSearch`
//! (`tool_search` and `tool_call`), carrying mandatory per-operation capability explanation
//! metadata and compact advertised JSON schemas.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::mcp::access::{McpCapability, ToolAccessClass, ToolVisibilityRule};
use crate::policy::paperclip::ADMITTED_LAUNCH_TOOL;

/// Canonical identifiers of all 18 toolkits registered by `McpHttpServer.layerTools`.
pub const LAYER_TOOLS_TOOLKIT_IDS: [&str; 18] = [
    "preview",
    "orchestrator",
    "thread",
    "workflow",
    "operatorRequest",
    "attachment",
    "project",
    "feedback",
    "environment",
    "theme",
    "previewControls",
    "worktree",
    "pullRequests",
    "issues",
    "device",
    "evidence",
    "html",
    "message",
];

pub const TOOL_SEARCH_TOOLKIT_ID: &str = "toolSearch";
pub const TOOL_SEARCH_NAME: &str = "tool_search";
pub const TOOL_CALL_NAME: &str = "tool_call";

/// Granular permission axis for Issues & Pull Requests toolkits.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IssuePrPermission {
    Read,
    Write,
    Link,
    Watch,
}

/// Mandatory capability explanation metadata attached to EVERY registered MCP operation.
///
/// The dynamic registration-coverage test inspects every toolkit and fails if ANY registered
/// operation omits capability explanation metadata or declares discovery side effects.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationCapabilityMetadata {
    pub operation: String,
    pub toolkit: String,
    pub family: String,
    pub access_class: ToolAccessClass,
    pub visibility: ToolVisibilityRule,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required_capability: Option<McpCapability>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue_pr_permission: Option<IssuePrPermission>,
    pub capability_explanation: String,
    pub readiness_dimensions: Vec<String>,
    pub discovery_side_effect_free: bool,
}

/// One registered MCP tool definition with its compact advertised schema and capability metadata.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredMcpTool {
    pub name: String,
    pub toolkit: String,
    pub description: String,
    pub input_schema: Value,
    pub read_only_hint: bool,
    pub destructive_hint: bool,
    pub capability: Option<OperationCapabilityMetadata>,
}

/// One registered MCP toolkit grouping its owned tool operations.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredMcpToolkit {
    pub id: String,
    pub family: String,
    pub in_layer_tools: bool,
    pub tools: Vec<RegisteredMcpTool>,
}

/// Registry holding all 18 `layerTools` toolkits plus `layerToolSearch`.
#[derive(Clone, Debug)]
pub struct McpToolkitRegistry {
    toolkits: Vec<RegisteredMcpToolkit>,
    by_name: BTreeMap<String, (usize, usize)>,
}

impl Default for McpToolkitRegistry {
    fn default() -> Self {
        Self::new_full()
    }
}

impl McpToolkitRegistry {
    /// Builds the full registry containing all 18 `layerTools` toolkits + `layerToolSearch`.
    pub fn new_full() -> Self {
        Self::new_full_with(None)
    }

    pub(crate) fn new_full_with(extra: Option<RegisteredMcpToolkit>) -> Self {
        let mut toolkits = build_layer_tools_toolkits();
        toolkits.extend(extra);
        toolkits.push(build_tool_search_toolkit());
        Self::from_toolkits(toolkits)
    }

    /// Builds only the 18 `layerTools` toolkits (excluding `tool_search` and `tool_call`).
    pub fn new_layer_tools_only() -> Self {
        Self::from_toolkits(build_layer_tools_toolkits())
    }

    pub fn from_toolkits(toolkits: Vec<RegisteredMcpToolkit>) -> Self {
        let mut by_name = BTreeMap::new();
        for (ti, kit) in toolkits.iter().enumerate() {
            for (op_i, tool) in kit.tools.iter().enumerate() {
                by_name.insert(tool.name.clone(), (ti, op_i));
            }
        }
        Self { toolkits, by_name }
    }

    pub fn toolkits(&self) -> &[RegisteredMcpToolkit] {
        &self.toolkits
    }

    pub fn layer_tools_toolkits(&self) -> impl Iterator<Item = &RegisteredMcpToolkit> {
        self.toolkits.iter().filter(|k| k.in_layer_tools)
    }

    pub fn all_tools(&self) -> Vec<&RegisteredMcpTool> {
        self.toolkits
            .iter()
            .flat_map(|k| k.tools.iter())
            .collect()
    }

    pub fn get_tool(&self, name: &str) -> Option<&RegisteredMcpTool> {
        let &(ti, op_i) = self.by_name.get(name)?;
        self.toolkits.get(ti)?.tools.get(op_i)
    }

    pub fn total_tool_count(&self) -> usize {
        self.by_name.len()
    }
}

// ---------------------------------------------------------------------------
// Compact advertised schema builders (keeps proxy search responses well under 8000 bytes)
// ---------------------------------------------------------------------------

fn obj_schema(props: &[(&str, &str)], required: &[&str]) -> Value {
    let mut map = serde_json::Map::new();
    for (k, typ) in props {
        map.insert((*k).to_string(), json!({ "type": typ }));
    }
    if required.is_empty() {
        json!({ "type": "object", "properties": map })
    } else {
        json!({ "type": "object", "properties": map, "required": required })
    }
}

#[allow(clippy::too_many_arguments)]
fn make_tool(
    name: &str,
    toolkit: &str,
    family: &str,
    description: &str,
    input_schema: Value,
    access_class: ToolAccessClass,
    visibility: ToolVisibilityRule,
    required_capability: Option<McpCapability>,
    issue_pr_permission: Option<IssuePrPermission>,
    readiness_dimensions: &[&str],
    explanation: &str,
) -> RegisteredMcpTool {
    let read_only = matches!(
        access_class,
        ToolAccessClass::Read | ToolAccessClass::ReadHistory
    );
    let destructive = name.contains("delete") || name.contains("discard") || name.contains("merge");
    RegisteredMcpTool {
        name: name.to_string(),
        toolkit: toolkit.to_string(),
        description: description.to_string(),
        input_schema,
        read_only_hint: read_only,
        destructive_hint: destructive,
        capability: Some(OperationCapabilityMetadata {
            operation: name.to_string(),
            toolkit: toolkit.to_string(),
            family: family.to_string(),
            access_class,
            visibility,
            required_capability,
            issue_pr_permission,
            capability_explanation: explanation.to_string(),
            readiness_dimensions: readiness_dimensions.iter().map(|s| (*s).to_string()).collect(),
            discovery_side_effect_free: true,
        }),
    }
}

fn build_layer_tools_toolkits() -> Vec<RegisteredMcpToolkit> {
    let preview_dims = &[
        "tool_availability",
        "connected_host",
        "supported_platform",
        "attached_tab",
    ];
    let device_dims = &[
        "tool_availability",
        "connected_host",
        "supported_platform",
        "attached_device",
    ];
    let access_reg_dims = &[
        "access",
        "target_registration",
        "independent_of_checkout_review",
    ];
    let issue_pr_dims = &["read", "write", "link", "watch", "forge_availability"];
    let owner_meta_dims = &["registration_metadata", "owner_check"];

    vec![
        // 1. preview (12 tools)
        RegisteredMcpToolkit {
            id: "preview".to_string(),
            family: "preview".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("preview_status", "preview", "preview", "Inspect attached browser preview status without opening a tab.", obj_schema(&[], &[]), ToolAccessClass::Read, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Preview), None, preview_dims, "Inspects preview tool availability, host attachment, and existing tab state without opening a tab."),
                make_tool("preview_open", "preview", "preview", "Open a URL in the shared preview browser.", obj_schema(&[("url", "string")], &["url"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Preview), None, preview_dims, "Requires preview tool availability and attached preview host."),
                make_tool("preview_dialog", "preview", "preview", "Handle a browser dialog in the active preview tab.", obj_schema(&[("action", "string"), ("text", "string")], &["action"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Preview), None, preview_dims, "Requires preview host and an existing attached preview tab."),
                make_tool("preview_navigate", "preview", "preview", "Navigate the active preview tab to a URL or history step.", obj_schema(&[("url", "string")], &[]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Preview), None, preview_dims, "Requires preview host and attached preview tab."),
                make_tool("preview_resize", "preview", "preview", "Resize the active preview viewport.", obj_schema(&[("width", "integer"), ("height", "integer")], &["width", "height"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Preview), None, preview_dims, "Requires preview host and attached preview tab."),
                make_tool("preview_set_appearance", "preview", "preview", "Toggle dark or light color scheme in the active preview tab.", obj_schema(&[("appearance", "string")], &["appearance"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Preview), None, preview_dims, "Requires preview host and attached preview tab."),
                make_tool("preview_snapshot", "preview", "preview", "Capture bounded DOM/ARIA snapshot and screenshot of the active preview tab.", obj_schema(&[("screenshot", "boolean")], &[]), ToolAccessClass::Read, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Preview), None, preview_dims, "Requires preview host and attached preview tab without opening new tabs."),
                make_tool("preview_act", "preview", "preview", "Perform a locator-based click, fill, or key interaction in the active preview tab.", obj_schema(&[("action", "string"), ("locator", "string")], &["action"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Preview), None, preview_dims, "Requires preview host and attached preview tab."),
                make_tool("preview_evaluate", "preview", "preview", "Evaluate read-only or interactive JS expression in the active preview tab.", obj_schema(&[("expression", "string")], &["expression"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Preview), None, preview_dims, "Requires preview host and attached preview tab."),
                make_tool("preview_wait_for", "preview", "preview", "Wait for text, selector, or network condition in the active preview tab.", obj_schema(&[("text", "string"), ("timeoutMs", "integer")], &[]), ToolAccessClass::Read, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Preview), None, preview_dims, "Requires preview host and attached preview tab."),
                make_tool("preview_recording_start", "preview", "preview", "Start video recording of the active preview tab.", obj_schema(&[], &[]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Preview), None, preview_dims, "Requires preview host and attached preview tab."),
                make_tool("preview_recording_stop", "preview", "preview", "Stop video recording and save the capture artifact.", obj_schema(&[], &[]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Preview), None, preview_dims, "Requires preview host and attached preview tab."),
            ],
        },
        // 2. orchestrator (22 tools)
        RegisteredMcpToolkit {
            id: "orchestrator".to_string(),
            family: "orchestrator".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("orchestrator_capabilities", "orchestrator", "orchestrator", "Inspect live provider instances, models, efforts, and isolation grants.", obj_schema(&[("environmentId", "string"), ("search", "string")], &[]), ToolAccessClass::Read, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks orchestration access and target environment registration independently of checkout review eligibility."),
                make_tool("delegate_task", "orchestrator", "orchestrator", "Delegate a scoped task to an app-owned child thread. For read-only or supplied_only reviews, always pass target.providerInstanceId, writeScope:{isolation:\"read_only\",paths:[]}, and a non-empty clientRequestId.", json!({
                    "type": "object",
                    "properties": {
                        "task": { "type": "string", "description": "Complete self-contained brief or supplied diff." },
                        "mode": { "type": "string", "enum": ["async", "wait", "preflight"], "description": "Default async; wait only when needed; preflight checks readiness without launching." },
                        "isolation": { "type": "string", "enum": ["shared", "worktree", "existing_worktree", "supplied_only"], "description": "Isolation mode; for supplied_only reviews always pair with writeScope:{isolation:\"read_only\",paths:[]} and explicit target.providerInstanceId." },
                        "target": {
                            "type": "object",
                            "description": "Explicit provider/model target from orchestrator_capabilities. Always include providerInstanceId whenever specifying model or supplied_only.",
                            "properties": {
                                "providerInstanceId": { "type": "string", "description": "Required when specifying target.model or supplied_only; copy exact providerInstanceId from orchestrator_capabilities." },
                                "model": { "type": "string", "description": "Exact model id from orchestrator_capabilities." },
                                "options": { "type": "object", "description": "Model options such as {\"thinking\":\"xhigh\"}." },
                                "projectId": { "type": "string" }
                            }
                        },
                        "writeScope": {
                            "type": "object",
                            "description": "Required for read-only and supplied_only delegations: pass {isolation:\"read_only\",paths:[]}.",
                            "properties": {
                                "isolation": { "type": "string", "enum": ["read_only", "worktree", "shared_workspace"] },
                                "paths": { "type": "array", "items": { "type": "string" } }
                            },
                            "required": ["isolation", "paths"]
                        },
                        "worktreePath": { "type": "string" },
                        "clientRequestId": { "type": "string", "description": "Unique idempotency token for this delegation request (required when launching)." },
                        "timeoutMs": { "type": "integer" }
                    },
                    "required": [],
                    "additionalProperties": false
                }), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks orchestration write access, coordinator/subagent policy, and target registration."),
                make_tool("task_status", "orchestrator", "orchestrator", "Check status of a delegated task run.", obj_schema(&[("taskId", "string")], &["taskId"]), ToolAccessClass::Read, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks orchestration read access for a registered delegated task."),
                make_tool("task_cancel", "orchestrator", "orchestrator", "Cancel an active delegated task run.", obj_schema(&[("taskId", "string"), ("reason", "string"), ("clientRequestId", "string")], &["taskId"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Orchestration), None, access_reg_dims, "Requires orchestration write access for a registered delegated task."),
                make_tool("t3_workflow_stop", "orchestrator", "orchestrator", "Stop a running workflow execution.", obj_schema(&[("workflowRunId", "string")], &["workflowRunId"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Requires orchestration write access for a registered workflow run."),
                make_tool("t3_background_wait", "orchestrator", "orchestrator", "Wait for background delegated tasks to settle.", obj_schema(&[("timeoutMs", "integer")], &[]), ToolAccessClass::Read, ToolVisibilityRule::HiddenWithoutBackgroundWait, Some(McpCapability::BackgroundWait), None, access_reg_dims, "Requires background-wait orchestration capability on an active thread."),
                make_tool("schedule_task", "orchestrator", "orchestrator", "Schedule a recurring or delayed task prompt (also used for reminders).", obj_schema(&[("prompt", "string"), ("cron", "string")], &["prompt"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Requires orchestration write access for scheduled tasks."),
                make_tool("list_scheduled_tasks", "orchestrator", "orchestrator", "List scheduled tasks for this environment.", obj_schema(&[], &[]), ToolAccessClass::Read, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks orchestration read access for scheduled tasks."),
                make_tool("delete_scheduled_task", "orchestrator", "orchestrator", "Delete a scheduled task by ID.", obj_schema(&[("taskId", "string")], &["taskId"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Requires orchestration write access for scheduled tasks."),
                make_tool("request_secret", "orchestrator", "orchestrator", "Request a secret or token from the user interactively.", obj_schema(&[("prompt", "string"), ("delivery", "string")], &["prompt"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Orchestration), None, access_reg_dims, "Requires active thread orchestration access to prompt user for a secret."),
                make_tool("create_threads", "orchestrator", "orchestrator", "Create one or more top-level threads.", obj_schema(&[("threads", "array"), ("clientRequestId", "string")], &["threads"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks orchestration write access and target project registration."),
                make_tool("t3_thread_list", "orchestrator", "thread", "List threads with optional project and status filters.", obj_schema(&[("projectId", "string"), ("limit", "integer")], &[]), ToolAccessClass::ReadHistory, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks thread read access and target registration independently of checkout review eligibility."),
                make_tool("t3_thread_read", "orchestrator", "thread", "Read a thread's messages, runs, and metadata.", obj_schema(&[("threadId", "string")], &["threadId"]), ToolAccessClass::ReadHistory, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks thread read access and target registration independently of checkout review eligibility."),
                make_tool("t3_thread_update", "orchestrator", "thread", "Update a thread's title or metadata.", obj_schema(&[("threadId", "string"), ("title", "string")], &["threadId"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks thread write access and target registration."),
                make_tool("t3_thread_move", "orchestrator", "thread", "Move a thread to another project or group.", obj_schema(&[("threadId", "string"), ("projectId", "string")], &["threadId"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks thread write access and target registration."),
                make_tool("t3_thread_send", "orchestrator", "thread", "Send or queue a message to a registered thread.", obj_schema(&[("environmentId", "string"), ("threadId", "string"), ("message", "string"), ("mode", "string"), ("freshContext", "boolean"), ("clientRequestId", "string")], &["threadId", "message"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks thread write access and target registration independently of checkout review eligibility."),
                make_tool("t3_thread_wait", "orchestrator", "thread", "Wait until a thread's active run settles.", obj_schema(&[("threadId", "string"), ("timeoutMs", "integer")], &["threadId"]), ToolAccessClass::Read, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks thread read access and target registration."),
                make_tool("t3_thread_interrupt", "orchestrator", "thread", "Interrupt an active turn in a thread.", obj_schema(&[("threadId", "string")], &["threadId"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks thread write access and target registration."),
                make_tool("t3_thread_handoff", "orchestrator", "thread", "Hand off a thread to a linked peer environment.", obj_schema(&[("threadId", "string"), ("environmentId", "string")], &["threadId", "environmentId"]), ToolAccessClass::Write, ToolVisibilityRule::RequiresLinkedEnvironments, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks linked environment registration and thread write access."),
                make_tool("t3_environment_links", "orchestrator", "environment", "List linked peer environments.", obj_schema(&[], &[]), ToolAccessClass::Read, ToolVisibilityRule::RequiresLinkedEnvironments, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks environment link access and target registration."),
                make_tool("t3_environment_link", "orchestrator", "environment", "Initiate linking with another T3 Code environment.", obj_schema(&[("hint", "string")], &[]), ToolAccessClass::WriteEnvironment, ToolVisibilityRule::RequiresLinkedEnvironments, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks environment link write access."),
                make_tool("t3_environment_unlink", "orchestrator", "environment", "Unlink a peer environment.", obj_schema(&[("environmentId", "string")], &["environmentId"]), ToolAccessClass::WriteEnvironment, ToolVisibilityRule::RequiresLinkedEnvironments, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks environment link write access and target registration."),
            ],
        },
        // 3. thread (8 tools)
        RegisteredMcpToolkit {
            id: "thread".to_string(),
            family: "thread".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("t3_thread_organize", "thread", "thread", "Settle, archive, pin, or snooze a thread.", obj_schema(&[("threadId", "string"), ("action", "string")], &["threadId"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks thread write access and registration independently of checkout review eligibility."),
                make_tool("t3_queue", "thread", "thread", "Inspect or manage queued messages on a thread.", obj_schema(&[("threadId", "string")], &[]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks thread queue access and target registration."),
                make_tool("t3_pending_request", "thread", "thread", "Inspect or resolve pending approval/input requests on a thread.", obj_schema(&[("threadId", "string")], &[]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks thread pending-request access and target registration."),
                make_tool("t3_thread_configure", "thread", "thread", "Configure model selection, runtime mode, or interaction mode for a thread.", obj_schema(&[("threadId", "string"), ("modelSelection", "object"), ("runtimeMode", "string"), ("interactionMode", "string")], &["threadId"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks thread write access, mode ceiling, and target registration."),
                make_tool("t3_thread_transfer", "thread", "thread", "Transfer a thread across providers or worktrees.", obj_schema(&[("threadId", "string"), ("action", "string")], &["threadId"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks thread transfer access and target registration."),
                make_tool("t3_thread_search", "thread", "thread", "Full-text search across thread messages and titles.", obj_schema(&[("query", "string"), ("limit", "integer")], &["query"]), ToolAccessClass::ReadHistory, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks thread read access across registered threads."),
                make_tool("run_scheduled_task_now", "thread", "thread", "Trigger an existing scheduled task immediately.", obj_schema(&[("taskId", "string")], &["taskId"]), ToolAccessClass::WriteEnvironment, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks scheduled-task execution access and target registration."),
                make_tool("t3_submit_output", "thread", "thread", "Submit structured final output for the active thread run.", obj_schema(&[("output", "string")], &["output"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks active thread ownership and output submission access."),
            ],
        },
        // 4. workflow (1 tool)
        RegisteredMcpToolkit {
            id: "workflow".to_string(),
            family: "workflow".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("t3_workflow", "workflow", "workflow", "Inspect or launch a configured workflow from an outside client.", obj_schema(&[("action", "string"), ("workflow", "string")], &["action"]), ToolAccessClass::WriteOwnerWork, ToolVisibilityRule::HiddenFromThreads, Some(McpCapability::Orchestration), None, owner_meta_dims, "Covered via workflow registration metadata and outside-client owner check."),
            ],
        },
        // 5. operatorRequest (5 tools)
        RegisteredMcpToolkit {
            id: "operatorRequest".to_string(),
            family: "operatorRequest".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("t3_operator_request", "operatorRequest", "operatorRequest", "Create an operator request card awaiting approval or input.", obj_schema(&[("title", "string"), ("body", "string")], &["title"]), ToolAccessClass::OperatorRequestCreate, ToolVisibilityRule::Always, None, None, owner_meta_dims, "Covered via operator-request registration metadata and caller owner check."),
                make_tool("t3_operator_request_status", "operatorRequest", "operatorRequest", "Read status of an operator request.", obj_schema(&[("requestId", "string")], &["requestId"]), ToolAccessClass::Read, ToolVisibilityRule::Always, None, None, owner_meta_dims, "Covered via operator-request registration metadata and owner check."),
                make_tool("t3_operator_request_list", "operatorRequest", "operatorRequest", "List open and recent operator requests.", obj_schema(&[("status", "string")], &[]), ToolAccessClass::Read, ToolVisibilityRule::Always, None, None, owner_meta_dims, "Covered via operator-request registration metadata and owner check."),
                make_tool("t3_operator_request_resolve", "operatorRequest", "operatorRequest", "Resolve a pending operator request as a writable non-linked operator.", obj_schema(&[("requestId", "string"), ("decision", "string")], &["requestId", "decision"]), ToolAccessClass::OperatorRequestResolve, ToolVisibilityRule::Always, None, None, owner_meta_dims, "Covered via operator-request registration metadata and writable operator check."),
                make_tool("t3_operator_request_cancel", "operatorRequest", "operatorRequest", "Cancel an operator request (writable operator or owning active run).", obj_schema(&[("requestId", "string")], &["requestId"]), ToolAccessClass::OperatorRequestCancel, ToolVisibilityRule::Always, None, None, owner_meta_dims, "Covered via operator-request registration metadata and owner/run check."),
            ],
        },
        // 6. attachment (3 tools)
        RegisteredMcpToolkit {
            id: "attachment".to_string(),
            family: "attachment".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("t3_attachment_prepare_upload", "attachment", "attachment", "Mint a signed short-lived upload URL for an attachment.", obj_schema(&[("filename", "string"), ("mimeType", "string")], &["filename"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, owner_meta_dims, "Covered via attachment registration metadata and upload owner check."),
                make_tool("t3_attachment_discard", "attachment", "attachment", "Discard a pending unattached upload owned by the caller.", obj_schema(&[("attachmentId", "string")], &["attachmentId"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, owner_meta_dims, "Covered via attachment registration metadata and upload owner check."),
                make_tool("t3_thread_send_attachments", "attachment", "attachment", "Attach uploaded files to a thread message.", obj_schema(&[("threadId", "string"), ("attachmentIds", "array")], &["threadId", "attachmentIds"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, owner_meta_dims, "Covered via attachment registration metadata and thread/upload owner check."),
            ],
        },
        // 7. project (9 tools)
        RegisteredMcpToolkit {
            id: "project".to_string(),
            family: "project".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("t3_project_list", "project", "project", "List registered projects in this environment.", obj_schema(&[("cursor", "integer"), ("limit", "integer")], &[]), ToolAccessClass::Read, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks project read access and registration independently of checkout review eligibility."),
                make_tool("t3_project_read", "project", "project", "Read metadata and workspace root of a registered project.", obj_schema(&[("projectId", "string")], &["projectId"]), ToolAccessClass::Read, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks project read access and target registration independently of checkout review eligibility."),
                make_tool("t3_project_create", "project", "project", "Register a new project workspace.", obj_schema(&[("title", "string"), ("workspaceRoot", "string")], &["title"]), ToolAccessClass::WriteEnvironment, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks project write access and workspace registration."),
                make_tool("t3_project_update", "project", "project", "Update registered project settings or title.", obj_schema(&[("projectId", "string"), ("title", "string")], &["projectId"]), ToolAccessClass::WriteEnvironment, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks project write access and target registration."),
                make_tool("t3_project_delete", "project", "project", "Remove a registered project.", obj_schema(&[("projectId", "string"), ("force", "boolean")], &["projectId"]), ToolAccessClass::WriteEnvironment, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks project write access and target registration."),
                make_tool("t3_project_clone", "project", "project", "Clone a git repository into managed project storage.", obj_schema(&[("url", "string")], &["url"]), ToolAccessClass::WriteEnvironment, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks project write access and clone destination registration."),
                make_tool("t3_thread_launch", "project", "project", "Launch a new top-level thread in a registered project.", obj_schema(&[("environmentId", "string"), ("projectId", "string"), ("scratch", "boolean"), ("title", "string"), ("message", "string"), ("modelSelection", "object"), ("runtimeMode", "string"), ("interactionMode", "string"), ("workspaceStrategy", "object"), ("clientRequestId", "string")], &["title"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks project write access and target registration independently of checkout review eligibility."),
                make_tool(ADMITTED_LAUNCH_TOOL, "project", "project", "Launch a Paperclip-admitted thread authenticated by an Ed25519 admission token.", obj_schema(&[("projectId", "string"), ("scratch", "boolean"), ("title", "string"), ("message", "string"), ("modelSelection", "object"), ("runtimeMode", "string"), ("interactionMode", "string"), ("workspaceStrategy", "object"), ("clientRequestId", "string")], &["title"]), ToolAccessClass::Write, ToolVisibilityRule::RequiresPaperclipAdmission, Some(McpCapability::Orchestration), None, access_reg_dims, "Requires valid Paperclip Ed25519 admission and matching project checkout registration."),
                make_tool("t3_thread_import", "project", "project", "Import an existing provider session into a registered project.", obj_schema(&[("source", "object"), ("projectId", "string"), ("title", "string"), ("modelSelection", "object"), ("runtimeMode", "string"), ("interactionMode", "string")], &["source", "projectId", "title", "modelSelection"]), ToolAccessClass::Write, ToolVisibilityRule::LinkedCallersOnly, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks linked-caller project write access and target registration."),
            ],
        },
        // 8. feedback (1 tool)
        RegisteredMcpToolkit {
            id: "feedback".to_string(),
            family: "feedback".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("t3_feedback", "feedback", "feedback", "Record structured agent feedback when feedback mode is enabled.", obj_schema(&[("summary", "string")], &["summary"]), ToolAccessClass::Write, ToolVisibilityRule::RequiresFeedback, None, None, owner_meta_dims, "Covered via feedback registration metadata and environment feedback mode owner check."),
            ],
        },
        // 9. environment (4 tools)
        RegisteredMcpToolkit {
            id: "environment".to_string(),
            family: "environment".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("t3_environment_read", "environment", "environment", "Read current environment descriptor and preferences.", obj_schema(&[], &[]), ToolAccessClass::Read, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks environment read access and registration independently of checkout review eligibility."),
                make_tool("t3_environment_preferences_update", "environment", "environment", "Update environment preferences.", obj_schema(&[("preferences", "object")], &["preferences"]), ToolAccessClass::WriteEnvironment, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks environment write access and registration."),
                make_tool("t3_mcp_servers_read", "environment", "environment", "List configured external MCP servers for this environment.", obj_schema(&[], &[]), ToolAccessClass::Read, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks environment MCP configuration read access without triggering side-effect probes."),
                make_tool("t3_mcp_server_update", "environment", "environment", "Add, update, or remove a configured MCP server entry.", obj_schema(&[("name", "string"), ("enabled", "boolean")], &["name"]), ToolAccessClass::WriteEnvironment, ToolVisibilityRule::Always, Some(McpCapability::Orchestration), None, access_reg_dims, "Checks environment write access and MCP server registration."),
            ],
        },
        // 10. theme (2 tools)
        RegisteredMcpToolkit {
            id: "theme".to_string(),
            family: "theme".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("t3_theme_read", "theme", "theme", "Read the current UI theme settings.", obj_schema(&[], &[]), ToolAccessClass::Read, ToolVisibilityRule::Always, None, None, owner_meta_dims, "Covered via theme registration metadata and owner check."),
                make_tool("t3_theme_set", "theme", "theme", "Update the environment UI theme.", obj_schema(&[("theme", "string")], &["theme"]), ToolAccessClass::WriteEnvironment, ToolVisibilityRule::Always, None, None, owner_meta_dims, "Covered via theme registration metadata and writable owner check."),
            ],
        },
        // 11. previewControls (2 tools)
        RegisteredMcpToolkit {
            id: "previewControls".to_string(),
            family: "previewControls".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("t3_preview_list", "previewControls", "previewControls", "List currently open preview tabs without opening new tabs.", obj_schema(&[], &[]), ToolAccessClass::Read, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Preview), None, preview_dims, "Lists open preview tabs using host/tab readiness without opening any tab."),
                make_tool("t3_preview_close", "previewControls", "previewControls", "Close an open preview tab by ID.", obj_schema(&[("tabId", "string")], &["tabId"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Preview), None, preview_dims, "Requires preview host availability and an existing open tab."),
            ],
        },
        // 12. worktree (3 tools)
        RegisteredMcpToolkit {
            id: "worktree".to_string(),
            family: "worktree".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("t3_worktree_handoff", "worktree", "worktree", "Hand off worktree changes or branch context.", obj_schema(&[("worktreePath", "string")], &["worktreePath"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Worktree), None, access_reg_dims, "Checks worktree write access and target registration independently of checkout review eligibility."),
                make_tool("t3_worktree_status", "worktree", "worktree", "Inspect git status of a registered worktree.", obj_schema(&[("worktreePath", "string")], &[]), ToolAccessClass::Read, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Worktree), None, access_reg_dims, "Checks worktree read access and target registration independently of checkout review eligibility."),
                make_tool("t3_worktree_list", "worktree", "worktree", "List registered linked git worktrees for a project.", obj_schema(&[("projectId", "string")], &[]), ToolAccessClass::Read, ToolVisibilityRule::Always, Some(McpCapability::Worktree), None, access_reg_dims, "Checks worktree read access and project registration independently of checkout review eligibility."),
            ],
        },
        // 13. pullRequests (18 tools)
        RegisteredMcpToolkit {
            id: "pullRequests".to_string(),
            family: "pullRequests".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("link_pull_request", "pullRequests", "pullRequests", "Link a pull request URL to the current thread.", obj_schema(&[("url", "string")], &["url"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::PullRequests), Some(IssuePrPermission::Link), issue_pr_dims, "Requires pull-request link permission and forge/thread association."),
                make_tool("link_pull_requests", "pullRequests", "pullRequests", "Link multiple pull request URLs to the current thread.", obj_schema(&[("urls", "array")], &["urls"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::PullRequests), Some(IssuePrPermission::Link), issue_pr_dims, "Requires pull-request link permission."),
                make_tool("unlink_pull_request", "pullRequests", "pullRequests", "Unlink a pull request URL from the current thread.", obj_schema(&[("url", "string")], &["url"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::PullRequests), Some(IssuePrPermission::Link), issue_pr_dims, "Requires pull-request link permission."),
                make_tool("unlink_pull_requests", "pullRequests", "pullRequests", "Unlink multiple pull request URLs from the current thread.", obj_schema(&[("urls", "array")], &["urls"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::PullRequests), Some(IssuePrPermission::Link), issue_pr_dims, "Requires pull-request link permission."),
                make_tool("list_thread_pull_requests", "pullRequests", "pullRequests", "List pull requests linked to a thread.", obj_schema(&[("threadId", "string")], &[]), ToolAccessClass::Read, ToolVisibilityRule::Always, Some(McpCapability::PullRequests), Some(IssuePrPermission::Link), issue_pr_dims, "Requires pull-request link read access."),
                make_tool("watch_pull_request", "pullRequests", "pullRequests", "Watch a pull request for CI or review changes.", obj_schema(&[("url", "string")], &["url"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromSubagents, Some(McpCapability::PullRequests), Some(IssuePrPermission::Watch), issue_pr_dims, "Requires pull-request watch permission."),
                make_tool("unwatch_pull_request", "pullRequests", "pullRequests", "Stop watching a pull request.", obj_schema(&[("url", "string")], &["url"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromSubagents, Some(McpCapability::PullRequests), Some(IssuePrPermission::Watch), issue_pr_dims, "Requires pull-request watch permission."),
                make_tool("write_pull_request_guides", "pullRequests", "pullRequests", "Write repository pull-request review guide notes.", obj_schema(&[("guide", "string")], &["guide"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::PullRequests), Some(IssuePrPermission::Write), issue_pr_dims, "Requires pull-request write permission."),
                make_tool("read_pull_request_guide", "pullRequests", "pullRequests", "Read repository pull-request review guide notes.", obj_schema(&[], &[]), ToolAccessClass::Read, ToolVisibilityRule::Always, Some(McpCapability::PullRequests), Some(IssuePrPermission::Read), issue_pr_dims, "Requires pull-request read permission."),
                make_tool("pull_request_read", "pullRequests", "pullRequests", "Read pull request metadata, diff summary, and checks.", obj_schema(&[("url", "string")], &["url"]), ToolAccessClass::Read, ToolVisibilityRule::HiddenWithoutForge, Some(McpCapability::PullRequests), Some(IssuePrPermission::Read), issue_pr_dims, "Requires pull-request read permission and forge availability."),
                make_tool("pull_request_list", "pullRequests", "pullRequests", "List pull requests in a repository.", obj_schema(&[("state", "string")], &[]), ToolAccessClass::Read, ToolVisibilityRule::HiddenWithoutForge, Some(McpCapability::PullRequests), Some(IssuePrPermission::Read), issue_pr_dims, "Requires pull-request read permission and forge availability."),
                make_tool("pull_request_create", "pullRequests", "pullRequests", "Create a new pull request on the target forge.", obj_schema(&[("title", "string"), ("body", "string")], &["title"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenWithoutForge, Some(McpCapability::PullRequests), Some(IssuePrPermission::Write), issue_pr_dims, "Requires pull-request write permission and forge availability."),
                make_tool("pull_request_update", "pullRequests", "pullRequests", "Update pull request title, body, or draft state.", obj_schema(&[("url", "string"), ("title", "string")], &["url"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenWithoutForge, Some(McpCapability::PullRequests), Some(IssuePrPermission::Write), issue_pr_dims, "Requires pull-request write permission and forge availability."),
                make_tool("pull_request_respond", "pullRequests", "pullRequests", "Respond to pull request review comments.", obj_schema(&[("url", "string"), ("body", "string")], &["url", "body"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenWithoutForge, Some(McpCapability::PullRequests), Some(IssuePrPermission::Write), issue_pr_dims, "Requires pull-request write permission and forge availability."),
                make_tool("pull_request_review", "pullRequests", "pullRequests", "Submit a pull request review.", obj_schema(&[("url", "string"), ("event", "string")], &["url", "event"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenWithoutForge, Some(McpCapability::PullRequests), Some(IssuePrPermission::Write), issue_pr_dims, "Requires pull-request write permission and forge availability."),
                make_tool("pull_request_merge", "pullRequests", "pullRequests", "Merge an approved pull request.", obj_schema(&[("url", "string"), ("method", "string")], &["url"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenWithoutForge, Some(McpCapability::PullRequests), Some(IssuePrPermission::Write), issue_pr_dims, "Requires pull-request write permission and forge availability."),
                make_tool("ci_logs", "pullRequests", "pullRequests", "Read CI job logs for a pull request check run.", obj_schema(&[("url", "string"), ("runId", "string")], &["url"]), ToolAccessClass::Read, ToolVisibilityRule::HiddenWithoutForge, Some(McpCapability::PullRequests), Some(IssuePrPermission::Read), issue_pr_dims, "Requires pull-request read permission and forge CI availability."),
                make_tool("ci_rerun", "pullRequests", "pullRequests", "Rerun failed CI jobs on a pull request.", obj_schema(&[("url", "string"), ("runId", "string")], &["url"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenWithoutForge, Some(McpCapability::PullRequests), Some(IssuePrPermission::Write), issue_pr_dims, "Requires pull-request write permission and forge CI availability."),
            ],
        },
        // 14. issues (8 tools)
        RegisteredMcpToolkit {
            id: "issues".to_string(),
            family: "issues".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("list_issues", "issues", "issues", "List issues in the configured tracker.", obj_schema(&[("state", "string")], &[]), ToolAccessClass::Read, ToolVisibilityRule::Always, Some(McpCapability::Issues), Some(IssuePrPermission::Read), issue_pr_dims, "Requires issue read permission and forge/tracker availability."),
                make_tool("read_issue", "issues", "issues", "Read details and comments of an issue.", obj_schema(&[("issue", "string")], &["issue"]), ToolAccessClass::Read, ToolVisibilityRule::Always, Some(McpCapability::Issues), Some(IssuePrPermission::Read), issue_pr_dims, "Requires issue read permission and forge/tracker availability."),
                make_tool("create_issue", "issues", "issues", "Create a new issue in the tracker.", obj_schema(&[("title", "string"), ("body", "string")], &["title"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Issues), Some(IssuePrPermission::Write), issue_pr_dims, "Requires issue write permission and forge/tracker availability."),
                make_tool("comment_on_issue", "issues", "issues", "Post a comment on an existing issue.", obj_schema(&[("issue", "string"), ("body", "string")], &["issue", "body"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Issues), Some(IssuePrPermission::Write), issue_pr_dims, "Requires issue write permission and forge/tracker availability."),
                make_tool("set_issue_state", "issues", "issues", "Change open/closed state of an issue.", obj_schema(&[("issue", "string"), ("state", "string")], &["issue", "state"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Issues), Some(IssuePrPermission::Write), issue_pr_dims, "Requires issue write permission and forge/tracker availability."),
                make_tool("link_issue", "issues", "issues", "Link an issue to the current thread.", obj_schema(&[("issue", "string")], &["issue"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Issues), Some(IssuePrPermission::Link), issue_pr_dims, "Requires issue link permission."),
                make_tool("unlink_issue", "issues", "issues", "Unlink an issue from the current thread.", obj_schema(&[("issue", "string")], &["issue"]), ToolAccessClass::Write, ToolVisibilityRule::Always, Some(McpCapability::Issues), Some(IssuePrPermission::Link), issue_pr_dims, "Requires issue link permission."),
                make_tool("list_thread_issues", "issues", "issues", "List issues linked to a thread.", obj_schema(&[("threadId", "string")], &[]), ToolAccessClass::Read, ToolVisibilityRule::Always, Some(McpCapability::Issues), Some(IssuePrPermission::Link), issue_pr_dims, "Requires issue link read access."),
            ],
        },
        // 15. device (4 tools)
        RegisteredMcpToolkit {
            id: "device".to_string(),
            family: "device".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("device_list", "device", "device", "List available iOS Simulator / Android Emulator devices without opening a session.", obj_schema(&[], &[]), ToolAccessClass::Read, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Device), None, device_dims, "Checks device tool availability, connected host, supported platform, and attached devices without opening a session."),
                make_tool("device_open", "device", "device", "Open a controlled session for a simulator or emulator device.", obj_schema(&[("hostId", "string"), ("deviceId", "string")], &["hostId", "deviceId"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Device), None, device_dims, "Requires device tool availability, connected host, supported platform, and target device."),
                make_tool("device_screenshot", "device", "device", "Capture a screenshot from an attached device session.", obj_schema(&[("hostId", "string"), ("deviceId", "string")], &["hostId", "deviceId"]), ToolAccessClass::Read, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Device), None, device_dims, "Requires connected host and open device session."),
                make_tool("device_close", "device", "device", "Close an active device session.", obj_schema(&[("hostId", "string"), ("deviceId", "string")], &["hostId", "deviceId"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Device), None, device_dims, "Requires connected host and open device session."),
            ],
        },
        // 16. evidence (2 tools)
        RegisteredMcpToolkit {
            id: "evidence".to_string(),
            family: "evidence".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("evidence_import", "evidence", "evidence", "Import a verification artifact into run evidence storage.", obj_schema(&[("path", "string"), ("label", "string")], &["path"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Orchestration), None, owner_meta_dims, "Covered via evidence registration metadata and writable owner check."),
                make_tool("evidence_list", "evidence", "evidence", "List stored evidence artifacts for a run or thread.", obj_schema(&[("runId", "string")], &[]), ToolAccessClass::Read, ToolVisibilityRule::HiddenFromOutsideClients, Some(McpCapability::Orchestration), None, owner_meta_dims, "Covered via evidence registration metadata and owner check."),
            ],
        },
        // 17. html (2 tools)
        RegisteredMcpToolkit {
            id: "html".to_string(),
            family: "html".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("html_preview", "html", "html", "Preview self-contained HTML and return PNG + layout height.", obj_schema(&[("path", "string"), ("html", "string"), ("width", "integer")], &[]), ToolAccessClass::Read, ToolVisibilityRule::HiddenFromOutsideClients, None, None, owner_meta_dims, "Covered via HTML preview registration metadata and owner check."),
                make_tool("html_render", "html", "html", "Render a finished HTML visual inline in the caller's thread.", obj_schema(&[("path", "string"), ("html", "string"), ("title", "string"), ("height", "integer")], &["title", "height"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, None, None, owner_meta_dims, "Covered via HTML render registration metadata and active thread owner check."),
            ],
        },
        // 18. message (1 tool)
        RegisteredMcpToolkit {
            id: "message".to_string(),
            family: "message".to_string(),
            in_layer_tools: true,
            tools: vec![
                make_tool("send_to_user", "message", "message", "Show a verbatim Markdown message in this thread mid-turn.", obj_schema(&[("message", "string")], &["message"]), ToolAccessClass::Write, ToolVisibilityRule::HiddenFromOutsideClients, None, None, owner_meta_dims, "Covered via message registration metadata and active thread owner check."),
            ],
        },
    ]
}

fn build_tool_search_toolkit() -> RegisteredMcpToolkit {
    let dims = &["registration_metadata", "owner_check"];
    RegisteredMcpToolkit {
        id: TOOL_SEARCH_TOOLKIT_ID.to_string(),
        family: "toolSearch".to_string(),
        in_layer_tools: false,
        tools: vec![
            make_tool(
                TOOL_SEARCH_NAME,
                TOOL_SEARCH_TOOLKIT_ID,
                "toolSearch",
                "Find T3 Code tools you do not have yet by name or purpose.",
                obj_schema(&[("query", "string")], &["query"]),
                ToolAccessClass::Meta,
                ToolVisibilityRule::HiddenFromOutsideClients,
                None,
                None,
                dims,
                "Covered via tool-search registration metadata and active thread session check.",
            ),
            make_tool(
                TOOL_CALL_NAME,
                TOOL_SEARCH_TOOLKIT_ID,
                "toolSearch",
                "Invoke any T3 Code MCP tool by exact name (find schemas with tool_search first).",
                json!({
                    "type": "object",
                    "properties": {
                        "name": { "type": "string", "description": "Exact T3 MCP tool name." },
                        "arguments": { "type": "object", "description": "Arguments object for that tool." }
                    },
                    "required": ["name"]
                }),
                ToolAccessClass::Meta,
                ToolVisibilityRule::HiddenFromOutsideClients,
                None,
                None,
                dims,
                "Covered via tool-call proxy registration metadata and active thread session check.",
            ),
        ],
    }
}
