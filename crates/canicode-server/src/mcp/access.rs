#![forbid(unsafe_code)]

//! MCP invocation context, credential scope, mode-limit narrowing, and `McpToolAccess` boundary.
//!
//! Parity with `apps/server/src/mcp/McpInvocationContext.ts` and `McpToolAccess.ts`.

use std::collections::BTreeSet;

use canicode_protocol::primitives::{ProviderInteractionMode, RuntimeMode};
use serde::{Deserialize, Serialize};

use crate::policy::paperclip::PaperclipAdmission;

pub const MODE_LIMIT_HEADER: &str = "t3-mode-limit";
pub const LINK_EXPIRES_AT_HEADER: &str = "t3-link-expires-at";
pub const SENDER_THREAD_HEADER: &str = "t3-sender-thread";
pub const TOOL_EXPOSURE_HEADER: &str = "t3-tool-exposure";

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum McpCapability {
    Preview,
    Orchestration,
    OrchestrationOperate,
    Worktree,
    Device,
    PullRequests,
    Issues,
    BackgroundWait,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum McpClientAccess {
    ReadOnly,
    ApprovalRequired,
    AutoAcceptEdits,
    Auto,
    FullAccess,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum McpToolPolicy {
    Default,
    Wrapped,
    OperatorRequestCreate,
    ScopedCoordinator,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum McpToolExposureMode {
    Deferred,
    DeferredProxy,
}

impl McpToolExposureMode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "deferred" => Some(Self::Deferred),
            "deferred-proxy" => Some(Self::DeferredProxy),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Deferred => "deferred",
            Self::DeferredProxy => "deferred-proxy",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentFeedbackMode {
    Off,
    Manual,
    Auto,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientModes {
    pub runtime_mode: RuntimeMode,
    pub interaction_mode: ProviderInteractionMode,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedSenderThread {
    pub environment_id: String,
    pub thread_id: String,
    pub title: String,
}

fn default_thread_runtime_mode() -> RuntimeMode {
    RuntimeMode::FullAccess
}

fn default_thread_interaction_mode() -> ProviderInteractionMode {
    ProviderInteractionMode::Default
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpThreadCaller {
    pub thread_id: String,
    pub provider_session_id: String,
    pub provider_instance_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operator_request_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_run_id: Option<String>,
    #[serde(default)]
    pub subagent: bool,
    #[serde(default)]
    pub coordinator: bool,
    #[serde(default)]
    pub has_paperclip_policy: bool,
    #[serde(default = "default_thread_runtime_mode")]
    pub runtime_mode: RuntimeMode,
    #[serde(default = "default_thread_interaction_mode")]
    pub interaction_mode: ProviderInteractionMode,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpClientCaller {
    pub session_id: String,
    pub label: String,
    pub access: McpClientAccess,
    #[serde(default)]
    pub local_operator: bool,
    #[serde(default)]
    pub linked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_expires_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub narrowed_to: Option<ClientModes>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_thread: Option<LinkedSenderThread>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpInvocationScope {
    pub environment_id: String,
    pub capabilities: BTreeSet<McpCapability>,
    pub request_namespace: String,
    pub thread: Option<McpThreadCaller>,
    pub client: Option<McpClientCaller>,
    pub tool_policy: McpToolPolicy,
    pub paperclip_admission: Option<PaperclipAdmission>,
    pub paperclip_admission_enabled: bool,
    pub linked_environments: bool,
    pub agent_feedback: AgentFeedbackMode,
    pub runtime_mode_ceiling: Option<RuntimeMode>,
    pub workflows: bool,
    pub forge: Option<bool>,
    pub tool_exposure: Option<McpToolExposureMode>,
}

impl McpInvocationScope {
    fn grants(&self, capability: McpCapability) -> bool {
        // Thread tokens carry the orchestration family grant. Verified client sessions
        // have independent read and operate permissions.
        let required = match capability {
            McpCapability::OrchestrationOperate if self.thread.is_some() => {
                McpCapability::Orchestration
            }
            other => other,
        };
        self.capabilities.contains(&required)
    }

    pub fn thread_session(
        environment_id: impl Into<String>,
        thread_id: impl Into<String>,
        provider_session_id: impl Into<String>,
    ) -> Self {
        Self {
            environment_id: environment_id.into(),
            capabilities: [
                McpCapability::Preview,
                McpCapability::Orchestration,
                McpCapability::Worktree,
                McpCapability::Device,
                McpCapability::PullRequests,
                McpCapability::Issues,
                McpCapability::BackgroundWait,
            ]
            .into_iter()
            .collect(),
            request_namespace: "thread".to_string(),
            thread: Some(McpThreadCaller {
                thread_id: thread_id.into(),
                provider_session_id: provider_session_id.into(),
                provider_instance_id: "ohmypi".to_string(),
                operator_request_run_id: None,
                active_run_id: None,
                subagent: false,
                coordinator: false,
                has_paperclip_policy: false,
                runtime_mode: RuntimeMode::FullAccess,
                interaction_mode: ProviderInteractionMode::Default,
            }),
            client: None,
            tool_policy: McpToolPolicy::Default,
            paperclip_admission: None,
            paperclip_admission_enabled: false,
            linked_environments: true,
            agent_feedback: AgentFeedbackMode::Manual,
            runtime_mode_ceiling: None,
            workflows: true,
            forge: Some(true),
            tool_exposure: None,
        }
    }

    pub fn outside_client(
        environment_id: impl Into<String>,
        session_id: impl Into<String>,
        access: McpClientAccess,
    ) -> Self {
        Self {
            environment_id: environment_id.into(),
            capabilities: [
                McpCapability::Preview,
                McpCapability::Orchestration,
                McpCapability::Worktree,
                McpCapability::Device,
                McpCapability::PullRequests,
                McpCapability::Issues,
                McpCapability::BackgroundWait,
            ]
            .into_iter()
            .collect(),
            request_namespace: "client".to_string(),
            thread: None,
            client: Some(McpClientCaller {
                session_id: session_id.into(),
                label: "external-mcp".to_string(),
                access,
                local_operator: false,
                linked: false,
                link_expires_at: None,
                narrowed_to: None,
                sender_thread: None,
            }),
            tool_policy: McpToolPolicy::Default,
            paperclip_admission: None,
            paperclip_admission_enabled: false,
            linked_environments: true,
            agent_feedback: AgentFeedbackMode::Manual,
            runtime_mode_ceiling: None,
            workflows: true,
            forge: Some(true),
            tool_exposure: None,
        }
    }
}

fn runtime_mode_rank(mode: RuntimeMode) -> u8 {
    match mode {
        RuntimeMode::ApprovalRequired => 0,
        RuntimeMode::AutoAcceptEdits => 1,
        RuntimeMode::Auto => 2,
        RuntimeMode::FullAccess => 3,
    }
}

fn interaction_mode_rank(mode: ProviderInteractionMode) -> u8 {
    match mode {
        ProviderInteractionMode::Plan => 0,
        ProviderInteractionMode::Default => 1,
    }
}

/// Parses `T3-Mode-Limit: <runtimeMode>/<interactionMode>`, returning `None` if malformed.
pub fn parse_mode_limit(raw: &str) -> Option<ClientModes> {
    let mut parts = raw.trim().split('/');
    let rt_str = parts.next()?;
    let int_str = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let runtime_mode = match rt_str {
        "approval-required" => RuntimeMode::ApprovalRequired,
        "auto-accept-edits" => RuntimeMode::AutoAcceptEdits,
        "auto" => RuntimeMode::Auto,
        "full-access" => RuntimeMode::FullAccess,
        _ => return None,
    };
    let interaction_mode = match int_str {
        "plan" => ProviderInteractionMode::Plan,
        "default" => ProviderInteractionMode::Default,
        _ => return None,
    };
    Some(ClientModes {
        runtime_mode,
        interaction_mode,
    })
}

/// Computes the effective narrowed mode ceiling for an outside client caller.
pub fn client_mode_ceiling(client: Option<&McpClientCaller>) -> ClientModes {
    let approved_rt = match client.map(|c| c.access) {
        None | Some(McpClientAccess::ReadOnly) | Some(McpClientAccess::ApprovalRequired) => {
            RuntimeMode::ApprovalRequired
        }
        Some(McpClientAccess::AutoAcceptEdits) => RuntimeMode::AutoAcceptEdits,
        Some(McpClientAccess::Auto) => RuntimeMode::Auto,
        Some(McpClientAccess::FullAccess) => RuntimeMode::FullAccess,
    };
    let approved = ClientModes {
        runtime_mode: approved_rt,
        interaction_mode: ProviderInteractionMode::Default,
    };
    let Some(asked) = client.and_then(|c| c.narrowed_to) else {
        return approved;
    };
    intersect_modes(approved, asked)
}

pub fn intersect_modes(a: ClientModes, b: ClientModes) -> ClientModes {
    ClientModes {
        runtime_mode: if runtime_mode_rank(a.runtime_mode) < runtime_mode_rank(b.runtime_mode) {
            a.runtime_mode
        } else {
            b.runtime_mode
        },
        interaction_mode: if interaction_mode_rank(a.interaction_mode)
            < interaction_mode_rank(b.interaction_mode)
        {
            a.interaction_mode
        } else {
            b.interaction_mode
        },
    }
}

/// Applies a `T3-Mode-Limit` header strictly by narrowing (never widening) any existing limit.
pub fn narrow_client_mode_limit(
    mut scope: McpInvocationScope,
    asked: ClientModes,
) -> McpInvocationScope {
    if let Some(client) = &mut scope.client {
        client.narrowed_to = Some(match client.narrowed_to {
            Some(existing) => intersect_modes(existing, asked),
            None => asked,
        });
    }
    scope
}

/// Computes the effective caller runtime & interaction mode limits (`threadAccess.ts:loadCaller`).
pub fn effective_caller_modes(scope: &McpInvocationScope) -> ClientModes {
    let base = if let Some(thread) = &scope.thread {
        ClientModes {
            runtime_mode: thread.runtime_mode,
            interaction_mode: thread.interaction_mode,
        }
    } else {
        client_mode_ceiling(scope.client.as_ref())
    };
    match scope.runtime_mode_ceiling {
        Some(ceiling) => intersect_modes(
            base,
            ClientModes {
                runtime_mode: ceiling,
                interaction_mode: ProviderInteractionMode::Default,
            },
        ),
        None => base,
    }
}

/// Applies an administrator runtime-mode ceiling to an invocation scope (narrowing only).
pub fn with_runtime_mode_ceiling(
    mut scope: McpInvocationScope,
    ceiling: Option<RuntimeMode>,
) -> McpInvocationScope {
    let Some(ceiling) = ceiling else {
        return scope;
    };
    let effective_ceiling = match scope.runtime_mode_ceiling {
        Some(existing) if runtime_mode_rank(existing) < runtime_mode_rank(ceiling) => existing,
        _ => ceiling,
    };
    scope.runtime_mode_ceiling = Some(effective_ceiling);
    if let Some(client) = &mut scope.client {
        let ceiling_modes = ClientModes {
            runtime_mode: effective_ceiling,
            interaction_mode: ProviderInteractionMode::Default,
        };
        client.narrowed_to = Some(match client.narrowed_to {
            Some(existing) => intersect_modes(existing, ceiling_modes),
            None => ceiling_modes,
        });
    }
    scope
}

// ---------------------------------------------------------------------------
// McpToolAccess boundary rules
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolAccessClass {
    Read,
    ReadHistory,
    Write,
    WriteEnvironment,
    WriteOwnerWork,
    OperatorRequestCreate,
    OperatorRequestResolve,
    OperatorRequestCancel,
    Meta,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolVisibilityRule {
    Always,
    HiddenFromThreads,
    HiddenFromOutsideClients,
    HiddenFromSubagents,
    HiddenWithoutForge,
    HiddenWithoutBackgroundWait,
    LinkedCallersOnly,
    RequiresLinkedEnvironments,
    RequiresFeedback,
    RequiresPaperclipAdmission,
}

pub fn is_operator_request_tool(name: &str) -> bool {
    name == "t3_operator_request" || name.starts_with("t3_operator_request_")
}

/// Exact parity with `apps/server/src/mcp/McpToolAccess.ts:allowsTool`.
pub fn allows_tool(scope: &McpInvocationScope, name: &str) -> bool {
    if name == "delegate_task"
        && scope
            .thread
            .as_ref()
            .is_some_and(|t| t.subagent && !t.coordinator)
    {
        return false;
    }
    match scope.tool_policy {
        McpToolPolicy::ScopedCoordinator => {
            scope.thread.as_ref().is_some_and(|t| t.coordinator)
                && matches!(
                    name,
                    "orchestrator_capabilities" | "delegate_task" | "task_status" | "task_cancel"
                )
        }
        McpToolPolicy::OperatorRequestCreate => name == "t3_operator_request",
        McpToolPolicy::Wrapped => !is_operator_request_tool(name),
        McpToolPolicy::Default => true,
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolAccessDenial {
    pub code: &'static str,
    pub message: String,
}

pub fn is_paperclip_detached_tool(name: &str) -> bool {
    matches!(
        name,
        "t3_thread_launch"
            | "create_threads"
            | "schedule_task"
            | "run_scheduled_task_now"
            | "delete_scheduled_task"
            | "t3_thread_send"
            | "t3_thread_send_attachments"
            | "t3_worktree_handoff"
            | "write_pull_request_guides"
    )
}

fn is_mutating_access(access: ToolAccessClass) -> bool {
    matches!(
        access,
        ToolAccessClass::Write
            | ToolAccessClass::WriteEnvironment
            | ToolAccessClass::WriteOwnerWork
            | ToolAccessClass::OperatorRequestCreate
            | ToolAccessClass::OperatorRequestResolve
            | ToolAccessClass::OperatorRequestCancel
    )
}

/// Checks whether a tool passes static caller visibility rules (`McpInvocationContext.ts:EnabledWhen`).
pub fn is_tool_visible_for_scope(
    scope: &McpInvocationScope,
    name: &str,
    visibility: ToolVisibilityRule,
    required_capability: Option<McpCapability>,
) -> bool {
    if !allows_tool(scope, name) {
        return false;
    }
    if let Some(cap) = required_capability
        && !scope.grants(cap)
    {
        return false;
    }
    match visibility {
        ToolVisibilityRule::Always => true,
        ToolVisibilityRule::HiddenFromThreads => scope.thread.is_none(),
        ToolVisibilityRule::HiddenFromOutsideClients => scope.thread.is_some(),
        ToolVisibilityRule::HiddenFromSubagents => {
            !scope.thread.as_ref().is_some_and(|t| t.subagent)
        }
        ToolVisibilityRule::HiddenWithoutForge => scope.forge != Some(false),
        ToolVisibilityRule::HiddenWithoutBackgroundWait => {
            scope.thread.is_some() && scope.capabilities.contains(&McpCapability::BackgroundWait)
        }
        ToolVisibilityRule::LinkedCallersOnly => scope.client.as_ref().is_some_and(|c| c.linked),
        ToolVisibilityRule::RequiresLinkedEnvironments => scope.linked_environments,
        ToolVisibilityRule::RequiresFeedback => scope.agent_feedback != AgentFeedbackMode::Off,
        ToolVisibilityRule::RequiresPaperclipAdmission => {
            scope.paperclip_admission_enabled
                && scope.thread.is_none()
                && scope
                    .client
                    .as_ref()
                    .is_some_and(|c| !c.linked && c.access != McpClientAccess::ReadOnly)
                && scope.capabilities.contains(&McpCapability::Orchestration)
        }
    }
}

fn check_caller_authorization(
    scope: &McpInvocationScope,
    name: &str,
    access: ToolAccessClass,
    visibility: ToolVisibilityRule,
    required_capability: Option<McpCapability>,
    require_admission_token: bool,
) -> Result<(), ToolAccessDenial> {
    if !allows_tool(scope, name) {
        return Err(ToolAccessDenial {
            code: "capability_denied",
            message: format!("Tool '{name}' is not permitted under this invocation policy."),
        });
    }
    if let Some(cap) = required_capability
        && !scope.grants(cap)
    {
        return Err(ToolAccessDenial {
            code: "capability_unavailable",
            message: format!("Required MCP capability '{cap:?}' is unavailable for '{name}'."),
        });
    }
    if !is_tool_visible_for_scope(scope, name, visibility, required_capability) {
        return Err(ToolAccessDenial {
            code: "capability_denied",
            message: format!("Tool '{name}' is not available to this caller context."),
        });
    }

    // Read-only outside clients cannot call or discover any mutating tool.
    if is_mutating_access(access)
        && scope
            .client
            .as_ref()
            .is_some_and(|c| c.access == McpClientAccess::ReadOnly)
    {
        return Err(ToolAccessDenial {
            code: "capability_denied",
            message:
                "This tool changes the environment, and this MCP client was approved for read-only access."
                    .to_string(),
        });
    }

    // Paperclip threads cannot mutate or discover detached/foreign writes outside their dispatch policy.
    if scope
        .thread
        .as_ref()
        .is_some_and(|t| t.has_paperclip_policy)
        && (is_paperclip_detached_tool(name)
            || matches!(
                access,
                ToolAccessClass::WriteEnvironment | ToolAccessClass::WriteOwnerWork
            )
            || (access == ToolAccessClass::Write
                && !matches!(
                    name,
                    "delegate_task" | "task_cancel" | "t3_submit_output" | "send_to_user"
                )))
    {
        return Err(ToolAccessDenial {
            code: "capability_denied",
            message: "Paperclip threads cannot change work outside their dispatch policy."
                .to_string(),
        });
    }

    let limits = effective_caller_modes(scope);
    let is_linked_caller = scope.client.as_ref().is_some_and(|c| c.linked);

    match access {
        // `McpToolAccess.ts:writesEnvironment` requires full-access/default (and blocks linked callers
        // except project registration/clone).
        ToolAccessClass::WriteEnvironment => {
            let linked_allowed = matches!(name, "t3_project_create" | "t3_project_clone");
            if is_linked_caller && !linked_allowed {
                return Err(ToolAccessDenial {
                    code: "capability_denied",
                    message: "Linked callers cannot change projects or environment settings."
                        .to_string(),
                });
            }
            if limits.runtime_mode != RuntimeMode::FullAccess
                || limits.interaction_mode != ProviderInteractionMode::Default
            {
                return Err(ToolAccessDenial {
                    code: "capability_denied",
                    message: format!(
                        "Changing projects or environment settings needs full-access/default; caller is limited to {:?}/{:?}.",
                        limits.runtime_mode, limits.interaction_mode
                    ),
                });
            }
        }
        // `McpToolAccess.ts:writesOwnerWork` requires broadest mode ceiling + default interaction,
        // and blocks linked callers.
        ToolAccessClass::WriteOwnerWork => {
            if is_linked_caller {
                return Err(ToolAccessDenial {
                    code: "capability_denied",
                    message: "Linked callers cannot drive owner work.".to_string(),
                });
            }
            let broadest = scope.runtime_mode_ceiling.unwrap_or(RuntimeMode::FullAccess);
            if runtime_mode_rank(limits.runtime_mode) < runtime_mode_rank(broadest)
                || limits.interaction_mode != ProviderInteractionMode::Default
            {
                return Err(ToolAccessDenial {
                    code: "capability_denied",
                    message: format!(
                        "Only a caller with {:?}/default access can drive owner work; caller is limited to {:?}/{:?}.",
                        broadest, limits.runtime_mode, limits.interaction_mode
                    ),
                });
            }
        }
        ToolAccessClass::OperatorRequestResolve => {
            let allowed = scope.thread.is_none()
                && scope.client.as_ref().is_some_and(|c| !c.linked);
            if !allowed {
                return Err(ToolAccessDenial {
                    code: "capability_denied",
                    message:
                        "Only a writable operator can decide requests. Active agents can withdraw their own."
                            .to_string(),
                });
            }
        }
        ToolAccessClass::OperatorRequestCancel => {
            let allowed_client = scope.thread.is_none()
                && scope.client.as_ref().is_some_and(|c| !c.linked);
            let allowed_self_agent = scope.thread.as_ref().is_some_and(|t| {
                t.operator_request_run_id.is_some()
                    && t.operator_request_run_id == t.active_run_id
            });
            if !allowed_client && !allowed_self_agent {
                return Err(ToolAccessDenial {
                    code: "capability_denied",
                    message:
                        "Only a writable operator can decide requests. Active agents can withdraw their own."
                            .to_string(),
                });
            }
        }
        _ => {}
    }

    // Paperclip launch tool requires verified Ed25519 admission on the request at call time.
    if require_admission_token
        && visibility == ToolVisibilityRule::RequiresPaperclipAdmission
        && scope.paperclip_admission.is_none()
    {
        return Err(ToolAccessDenial {
            code: "capability_denied",
            message: "A valid Paperclip Ed25519 admission token is required.".to_string(),
        });
    }

    Ok(())
}

/// Checks whether a tool's schema may be listed or discovered via `tools/list` / `tool_search`.
///
/// Enforces complete caller authorization (visibility + mode ceiling + read-only + Paperclip
/// detached restrictions) so forbidden schemas are never discoverable.
pub fn is_tool_discoverable_for_scope(
    scope: &McpInvocationScope,
    name: &str,
    access: ToolAccessClass,
    visibility: ToolVisibilityRule,
    required_capability: Option<McpCapability>,
) -> bool {
    check_caller_authorization(scope, name, access, visibility, required_capability, false).is_ok()
}

/// Authoritative server-side enforcement for invoking a tool (`McpToolAccess`).
pub fn authorize_tool_call(
    scope: &McpInvocationScope,
    name: &str,
    access: ToolAccessClass,
    visibility: ToolVisibilityRule,
    required_capability: Option<McpCapability>,
) -> Result<(), ToolAccessDenial> {
    check_caller_authorization(scope, name, access, visibility, required_capability, true)
}
