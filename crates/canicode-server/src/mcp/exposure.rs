#![forbid(unsafe_code)]

//! Deferred MCP tool listing and search (`McpToolExposure`).
//!
//! Exact parity with `apps/server/src/mcp/McpToolExposure.ts`:
//! - `DIRECT_TOOLS` = 4 tools (`orchestrator_capabilities`, `delegate_task`, `task_status`, `tool_search`)
//! - `PROXY_DIRECT_TOOLS` = 5 tools (`DIRECT_TOOLS` + `tool_call`)
//! - `MAX_SEARCH_RESULTS` = 10
//! - `MAX_PROXY_SCHEMA_BYTES` = 8,000 UTF-8 bytes
//! - `MAX_SESSIONS` = 256 LRU sessions

use std::collections::{BTreeSet, VecDeque};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::mcp::access::{
    McpInvocationScope, McpToolExposureMode, allows_tool, is_operator_request_tool,
    is_tool_discoverable_for_scope,
};
use crate::mcp::toolkits::{McpToolkitRegistry, TOOL_CALL_NAME, TOOL_SEARCH_NAME};

/// Exactly 4 direct tools listed to a `deferred` client prior to `tool_search`.
pub const DIRECT_TOOLS: [&str; 4] = [
    "orchestrator_capabilities",
    "delegate_task",
    "task_status",
    TOOL_SEARCH_NAME,
];

/// Direct tools listed to a `deferred-proxy` client (`DIRECT_TOOLS` + `tool_call`).
pub const PROXY_DIRECT_TOOLS: [&str; 5] = [
    "orchestrator_capabilities",
    "delegate_task",
    "task_status",
    TOOL_SEARCH_NAME,
    TOOL_CALL_NAME,
];

pub const MAX_SEARCH_RESULTS: usize = 10;
pub const MAX_PROXY_SCHEMA_BYTES: usize = 8_000;
pub const MAX_EXPOSURE_SESSIONS: usize = 256;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedToolEntry {
    pub name: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_schema: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolSearchResult {
    pub tools: Vec<ListedToolEntry>,
    #[serde(skip)]
    pub announce_list_changed: bool,
}

#[derive(Clone, Debug)]
struct SessionLoadedTools {
    session_id: String,
    tools: BTreeSet<String>,
}

/// Manages per-session deferred tool exposure and 8,000-byte proxy schema budgeting.
#[derive(Clone)]
pub struct McpToolExposure {
    registry: Arc<McpToolkitRegistry>,
    sessions: Arc<Mutex<VecDeque<SessionLoadedTools>>>,
}

impl McpToolExposure {
    pub fn new(registry: Arc<McpToolkitRegistry>) -> Self {
        Self {
            registry,
            sessions: Arc::new(Mutex::new(VecDeque::new())),
        }
    }

    pub fn registry(&self) -> &McpToolkitRegistry {
        &self.registry
    }

    /// Returns whether `tool_name` should be included in `tools/list` for `provider_session_id`.
    pub fn is_listed(
        &self,
        provider_session_id: &str,
        tool_name: &str,
        mode: McpToolExposureMode,
    ) -> bool {
        match mode {
            McpToolExposureMode::DeferredProxy => PROXY_DIRECT_TOOLS.contains(&tool_name),
            McpToolExposureMode::Deferred => {
                if DIRECT_TOOLS.contains(&tool_name) {
                    return true;
                }
                self.sessions
                    .lock()
                    .ok()
                    .and_then(|q| {
                        q.iter()
                            .find(|entry| entry.session_id == provider_session_id)
                            .map(|entry| entry.tools.contains(tool_name))
                    })
                    .unwrap_or(false)
            }
        }
    }

    /// Returns all currently listed tools for `scope` honoring exposure mode and access visibility.
    pub fn listed_tool_names(&self, scope: &McpInvocationScope) -> Vec<String> {
        let provider_session_id = scope.thread.as_ref().map(|t| t.provider_session_id.as_str());
        let mode = scope.tool_exposure;
        let mut names = Vec::new();
        for tool in self.registry.all_tools() {
            let Some(meta) = &tool.capability else {
                continue;
            };
            if !is_tool_discoverable_for_scope(
                scope,
                &tool.name,
                meta.access_class,
                meta.visibility,
                meta.required_capability,
            ) {
                continue;
            }
            let listed = match (mode, provider_session_id) {
                (Some(m), Some(sid)) => self.is_listed(sid, &tool.name, m),
                _ => tool.name != TOOL_SEARCH_NAME && tool.name != TOOL_CALL_NAME,
            };
            if listed {
                names.push(tool.name.clone());
            }
        }
        names
    }

    /// Executes `tool_search` honoring `MAX_SEARCH_RESULTS = 10` and `MAX_PROXY_SCHEMA_BYTES = 8000`.
    pub fn search(
        &self,
        scope: &McpInvocationScope,
        provider_session_id: &str,
        query: &str,
        mode: McpToolExposureMode,
    ) -> ToolSearchResult {
        let mut terms: Vec<String> = query
            .to_ascii_lowercase()
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect();

        if mode == McpToolExposureMode::DeferredProxy
            && terms
                .iter()
                .any(|t| matches!(t.as_str(), "remind" | "reminder" | "reminders"))
        {
            terms.push("schedule_task".to_string());
        }

        let mut scored: Vec<(usize, u32)> = Vec::new();
        let all = self.registry.all_tools();
        for (idx, tool) in all.iter().enumerate() {
            if tool.name == TOOL_SEARCH_NAME || tool.name == TOOL_CALL_NAME {
                continue;
            }
            if !allows_tool(scope, &tool.name) {
                continue;
            }
            if mode == McpToolExposureMode::DeferredProxy && is_operator_request_tool(&tool.name) {
                continue;
            }
            let Some(meta) = &tool.capability else {
                continue;
            };
            if !is_tool_discoverable_for_scope(
                scope,
                &tool.name,
                meta.access_class,
                meta.visibility,
                meta.required_capability,
            ) {
                continue;
            }
            let s = score_tool(&tool.name, &tool.description, &terms);
            if s > 0 {
                scored.push((idx, s));
            }
        }

        // Stable descending score sort, capped strictly at MAX_SEARCH_RESULTS (10).
        scored.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        scored.truncate(MAX_SEARCH_RESULTS);

        let matched: Vec<_> = scored.into_iter().map(|(i, _)| all[i]).collect();

        if mode == McpToolExposureMode::DeferredProxy {
            let mut results: Vec<ListedToolEntry> = Vec::new();
            for tool in matched {
                let with_schema = ListedToolEntry {
                    name: tool.name.clone(),
                    description: tool.description.clone(),
                    input_schema: Some(tool.input_schema.clone()),
                };
                if proxy_payload_bytes(&results, Some(&with_schema)) <= MAX_PROXY_SCHEMA_BYTES {
                    results.push(with_schema);
                    continue;
                }
                let compact = ListedToolEntry {
                    name: tool.name.clone(),
                    description: tool.description.clone(),
                    input_schema: None,
                };
                if proxy_payload_bytes(&results, Some(&compact)) <= MAX_PROXY_SCHEMA_BYTES {
                    results.push(compact);
                    continue;
                }
                if results.is_empty() {
                    let prefix: String = tool.description.chars().take(200).collect();
                    results.push(ListedToolEntry {
                        name: tool.name.clone(),
                        description: format!("{prefix} (Truncated: exceeds response budget.)"),
                        input_schema: None,
                    });
                }
                break;
            }
            return ToolSearchResult {
                tools: results,
                announce_list_changed: false,
            };
        }

        let mut announce = false;
        if !matched.is_empty() {
            self.load_session_tools(
                provider_session_id,
                matched.iter().map(|t| t.name.as_str()),
            );
            announce = true;
        }
        ToolSearchResult {
            tools: matched
                .into_iter()
                .map(|t| ListedToolEntry {
                    name: t.name.clone(),
                    description: t.description.clone(),
                    input_schema: None,
                })
                .collect(),
            announce_list_changed: announce,
        }
    }

    fn load_session_tools<'a>(
        &self,
        provider_session_id: &str,
        names: impl IntoIterator<Item = &'a str>,
    ) {
        let Ok(mut guard) = self.sessions.lock() else {
            return;
        };
        let mut entry = if let Some(pos) = guard
            .iter()
            .position(|e| e.session_id == provider_session_id)
        {
            guard.remove(pos).expect("position exists")
        } else {
            SessionLoadedTools {
                session_id: provider_session_id.to_string(),
                tools: BTreeSet::new(),
            }
        };
        for name in names {
            entry.tools.insert(name.to_string());
        }
        guard.push_back(entry);
        while guard.len() > MAX_EXPOSURE_SESSIONS {
            guard.pop_front();
        }
    }
}

fn score_tool(name: &str, description: &str, terms: &[String]) -> u32 {
    let lower_name = name.to_ascii_lowercase();
    let lower_desc = description.to_ascii_lowercase();
    let mut total = 0u32;
    for term in terms {
        if term == &lower_name {
            total += 100;
        } else if lower_name.contains(term.as_str()) {
            total += 3;
        } else if lower_desc.contains(term.as_str()) {
            total += 1;
        }
    }
    total
}

/// Measures the exact serialized UTF-8 byte length of `{ "tools": [...] }` for the 8000-byte cap.
pub fn serialized_search_payload_bytes(tools: &[ListedToolEntry]) -> usize {
    serde_json::to_string(&json!({ "tools": tools }))
        .map(|s| s.len())
        .unwrap_or(usize::MAX)
}

fn proxy_payload_bytes(existing: &[ListedToolEntry], candidate: Option<&ListedToolEntry>) -> usize {
    let mut combined: Vec<&ListedToolEntry> = existing.iter().collect();
    if let Some(c) = candidate {
        combined.push(c);
    }
    serde_json::to_string(&json!({ "tools": combined }))
        .map(|s| s.len())
        .unwrap_or(usize::MAX)
}
