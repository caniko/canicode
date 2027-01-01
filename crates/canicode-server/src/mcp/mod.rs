#![forbid(unsafe_code)]

//! MCP HTTP server (`McpHttpServer`), all 18 `layerTools` toolkits + `layerToolSearch`,
//! `McpToolAccess`, `McpToolExposure`, side-effect-free `McpFamilyReadiness`, milestones,
//! and `acp-mcp-bridge`/`acp-mcp-call`.

pub mod access;
pub mod bridge;
pub mod execution_runs_tools;
pub mod exposure;
pub mod http;
pub mod readiness;
pub mod toolkits;

pub use access::{
    AgentFeedbackMode, ClientModes, LINK_EXPIRES_AT_HEADER, LinkedSenderThread, MODE_LIMIT_HEADER,
    McpCapability, McpClientAccess, McpClientCaller, McpInvocationScope, McpThreadCaller,
    McpToolExposureMode, McpToolPolicy, SENDER_THREAD_HEADER, TOOL_EXPOSURE_HEADER,
    ToolAccessClass, ToolAccessDenial, ToolVisibilityRule, allows_tool, authorize_tool_call,
    client_mode_ceiling, effective_caller_modes, intersect_modes, is_operator_request_tool,
    is_paperclip_detached_tool, is_tool_discoverable_for_scope, is_tool_visible_for_scope,
    narrow_client_mode_limit, parse_mode_limit, with_runtime_mode_ceiling,
};
pub use bridge::{
    AcpMcpBridgeError, AcpMcpCallOptions, AcpMcpStdioBridgeOptions, PaperclipAdmissionRejection,
    acp_mcp_call, parse_mcp_http_payload, run_acp_mcp_stdio_bridge,
};
pub use execution_runs_tools::{ExecutionRunsTools, verified_client_scope};
pub use exposure::{
    DIRECT_TOOLS, ListedToolEntry, MAX_EXPOSURE_SESSIONS, MAX_PROXY_SCHEMA_BYTES,
    MAX_SEARCH_RESULTS, McpToolExposure, PROXY_DIRECT_TOOLS, ToolSearchResult,
    serialized_search_payload_bytes,
};
pub use http::{
    EchoMcpToolExecutor, MCP_HTTP_PATH, MCP_PROTOCOL_SESSIONFUL, MCP_PROTOCOL_STATELESS,
    MILESTONE_DEFAULT_EVENTS, MILESTONE_MAX_EVENTS, McpAuthenticator, McpCallError,
    McpHttpServerState, McpToolExecutor, MilestoneEventHub, MilestoneFilterArgs,
    MilestonePollPage, MilestoneRecord, PaperclipDispatchResolver, PaperclipProjectCheckout,
    PaperclipThreadDispatchState, StaticMcpAuthenticator, StaticPaperclipDispatchResolver,
    THREAD_MILESTONE_TYPES, WORKFLOW_MILESTONE_TYPES, build_mcp_router, milestone_event_id,
    tool_listed_for_scope,
};
pub use readiness::{
    AccessRegistrationSnapshot, DeviceReadinessSnapshot, DiscoverySideEffectAudit,
    EXTERNAL_MCP_FAMILY, ExternalMcpServerSnapshot, IssuePrPermissions, IssuePrReadinessSnapshot,
    McpFamilyReadinessEvaluator, McpReadinessSnapshot, OwnerFamilySnapshot,
    PreviewReadinessSnapshot,
};
pub use toolkits::{
    IssuePrPermission, LAYER_TOOLS_TOOLKIT_IDS, McpToolkitRegistry, OperationCapabilityMetadata,
    RegisteredMcpTool, RegisteredMcpToolkit, TOOL_CALL_NAME, TOOL_SEARCH_NAME,
    TOOL_SEARCH_TOOLKIT_ID,
};

/// Dynamic registration-coverage invariant validator.
///
/// Enumerates EVERY registered toolkit and EVERY operation in `registry`, returning
/// `Ok(operation_count)` only when:
/// - All 18 `layerTools` toolkits are registered
/// - Every toolkit has at least one tool
/// - No duplicate tool names exist across toolkits
/// - Every single operation carries non-empty capability explanation metadata, non-empty
///   readiness dimensions, matching operation/toolkit fields, and `discovery_side_effect_free == true`
/// - Every Issues / Pull Requests operation declares an explicit `IssuePrPermission`.
pub fn verify_dynamic_registration_coverage(
    registry: &McpToolkitRegistry,
) -> Result<usize, Vec<String>> {
    let mut violations = Vec::new();
    let mut seen_toolkits = std::collections::BTreeSet::new();
    let mut seen_tools = std::collections::BTreeSet::new();
    let mut covered_ops = 0usize;

    for kit in registry.toolkits() {
        if !seen_toolkits.insert(kit.id.clone()) {
            violations.push(format!("duplicate toolkit registration '{}'", kit.id));
        }
        if kit.tools.is_empty() {
            violations.push(format!("toolkit '{}' registered zero tools", kit.id));
        }
        for tool in &kit.tools {
            if !seen_tools.insert(tool.name.clone()) {
                violations.push(format!("duplicate tool name '{}'", tool.name));
            }
            match &tool.capability {
                None => violations.push(format!(
                    "operation '{}' in toolkit '{}' lacks capability explanation metadata",
                    tool.name, kit.id
                )),
                Some(meta) => {
                    if meta.operation != tool.name {
                        violations.push(format!(
                            "operation '{}' metadata mismatch: '{}'",
                            tool.name, meta.operation
                        ));
                    }
                    if meta.toolkit != kit.id {
                        violations.push(format!(
                            "operation '{}' toolkit mismatch: '{}' != '{}'",
                            tool.name, meta.toolkit, kit.id
                        ));
                    }
                    if meta.capability_explanation.trim().is_empty() {
                        violations.push(format!(
                            "operation '{}' has empty capability_explanation",
                            tool.name
                        ));
                    }
                    if meta.readiness_dimensions.is_empty() {
                        violations.push(format!(
                            "operation '{}' has empty readiness_dimensions",
                            tool.name
                        ));
                    }
                    if !meta.discovery_side_effect_free {
                        violations.push(format!(
                            "operation '{}' must be discovery_side_effect_free",
                            tool.name
                        ));
                    }
                    if matches!(meta.family.as_str(), "issues" | "pullRequests")
                        && meta.issue_pr_permission.is_none()
                    {
                        violations.push(format!(
                            "operation '{}' in '{}' missing IssuePrPermission (read/write/link/watch)",
                            tool.name, meta.family
                        ));
                    }
                    covered_ops += 1;
                }
            }
        }
    }

    for required_kit in LAYER_TOOLS_TOOLKIT_IDS {
        if !seen_toolkits.contains(required_kit) {
            violations.push(format!("missing required layerTools toolkit '{required_kit}'"));
        }
    }

    if violations.is_empty() {
        Ok(covered_ops)
    } else {
        Err(violations)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::paperclip::{ADMISSION_HEADER, ADMISSION_PURPOSE_LAUNCH, PaperclipDispatchPolicy};
    use crate::traits::McpFamilyReadiness;
    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode};
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use canicode_protocol::p5::{CapabilityDecisionScope, CapabilityReadiness};
    use chrono::Utc;
    use ed25519_dalek::{Signer, SigningKey};
    use http_body_util::BodyExt;
    use serde_json::{Value, json};
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use tower::ServiceExt;

    #[test]
    fn dynamic_registration_coverage_enumerates_all_18_toolkits_and_fails_on_missing_metadata() {
        let registry = McpToolkitRegistry::new_full();
        assert_eq!(registry.layer_tools_toolkits().count(), 18);
        assert_eq!(registry.toolkits().len(), 19); // 18 layerTools + toolSearch

        let covered = verify_dynamic_registration_coverage(&registry)
            .expect("every registered operation must have capability explanation metadata");
        assert_eq!(covered, registry.total_tool_count());
        // 107 tools in the 18 layerTools toolkits + 2 in toolSearch (tool_search, tool_call) = 109
        assert_eq!(covered, 109);

        // Negative proof: dropping capability metadata from ANY single tool causes coverage failure.
        let mut broken_toolkits = registry.toolkits().to_vec();
        broken_toolkits[0].tools[0].capability = None;
        let broken_registry = McpToolkitRegistry::from_toolkits(broken_toolkits);
        let errs = verify_dynamic_registration_coverage(&broken_registry).unwrap_err();
        assert!(
            errs.iter()
                .any(|e| e.contains("lacks capability explanation metadata")),
            "expected missing capability metadata failure, got {errs:?}"
        );
    }

    #[tokio::test]
    async fn every_family_readiness_handles_ready_blocked_unknown_with_zero_discovery_side_effects() {
        let registry = Arc::new(McpToolkitRegistry::new_full());

        let ready_eval =
            McpFamilyReadinessEvaluator::new(Arc::clone(&registry), McpReadinessSnapshot::all_ready());
        let blocked_eval = McpFamilyReadinessEvaluator::new(
            Arc::clone(&registry),
            McpReadinessSnapshot::all_blocked(),
        );
        let unknown_eval = McpFamilyReadinessEvaluator::new(
            Arc::clone(&registry),
            McpReadinessSnapshot::all_unknown(),
        );

        // Exercise EVERY registered tool across ready, blocked, and unknown snapshots.
        for tool in registry.all_tools() {
            let r = ready_eval
                .explain_operation(&tool.name, CapabilityDecisionScope::Live)
                .unwrap();
            assert_eq!(
                r.readiness,
                CapabilityReadiness::Ready,
                "expected ready for {}",
                tool.name
            );
            assert!(r.validate().is_ok());

            let b = blocked_eval
                .explain_operation(&tool.name, CapabilityDecisionScope::Live)
                .unwrap();
            assert_eq!(
                b.readiness,
                CapabilityReadiness::Blocked,
                "expected blocked for {}",
                tool.name
            );
            assert!(b.validate().is_ok());

            let u = unknown_eval
                .explain_operation(&tool.name, CapabilityDecisionScope::Live)
                .unwrap();
            assert_eq!(
                u.readiness,
                CapabilityReadiness::Unknown,
                "expected unknown for {}",
                tool.name
            );
            assert!(u.validate().is_ok());
        }

        // Exercise trait list_families() and external MCP readiness across all three states.
        let ready_fams = ready_eval.list_families().await.unwrap();
        assert!(ready_fams.iter().all(|f| f.ready));
        assert!(
            ready_eval
                .family_readiness(EXTERNAL_MCP_FAMILY)
                .await
                .unwrap()
                .ready
        );
        assert!(
            !blocked_eval
                .family_readiness(EXTERNAL_MCP_FAMILY)
                .await
                .unwrap()
                .ready
        );
        let ext_unknown = unknown_eval
            .explain_external_mcp("fleetix", Some("fleetix_show"), CapabilityDecisionScope::Live)
            .unwrap();
        assert_eq!(ext_unknown.readiness, CapabilityReadiness::Unknown);

        // Verify zero discovery side effects across all evaluations.
        assert_eq!(ready_eval.audit().total_side_effects(), 0);
        assert_eq!(blocked_eval.audit().total_side_effects(), 0);
        assert_eq!(unknown_eval.audit().total_side_effects(), 0);
    }

    #[test]
    fn per_family_contracts_distinguish_granular_dimensions_without_side_effects() {
        let registry = Arc::new(McpToolkitRegistry::new_full());

        // 1. Preview & Devices: tool available + connected host + supported platform, no tab/device attached.
        let mut snap = McpReadinessSnapshot::all_ready();
        snap.preview.attached_tab = Some(false);
        snap.device.attached_device = Some(false);
        let eval = McpFamilyReadinessEvaluator::new(Arc::clone(&registry), snap);
        // Status/open/list stay ready, while tab/device-bound actions report blocked (no tab/device attached).
        assert_eq!(
            eval.explain_operation("preview_status", CapabilityDecisionScope::Live)
                .unwrap()
                .readiness,
            CapabilityReadiness::Ready
        );
        assert_eq!(
            eval.explain_operation("preview_snapshot", CapabilityDecisionScope::Live)
                .unwrap()
                .readiness,
            CapabilityReadiness::Blocked
        );
        assert_eq!(
            eval.explain_operation("device_list", CapabilityDecisionScope::Live)
                .unwrap()
                .readiness,
            CapabilityReadiness::Ready
        );
        assert_eq!(
            eval.explain_operation("device_screenshot", CapabilityDecisionScope::Live)
                .unwrap()
                .readiness,
            CapabilityReadiness::Blocked
        );
        assert_eq!(eval.audit().total_side_effects(), 0);

        // 2. Projects, Environments, Threads & Worktrees: independent of checkout_review_eligible.
        let mut access_snap = McpReadinessSnapshot::all_ready();
        for fam in ["project", "environment", "thread", "worktree"] {
            access_snap.access_registration.get_mut(fam).unwrap().checkout_review_eligible =
                Some(false);
        }
        let access_eval = McpFamilyReadinessEvaluator::new(Arc::clone(&registry), access_snap);
        for op in [
            "t3_project_list",
            "t3_environment_read",
            "t3_thread_list",
            "t3_worktree_list",
        ] {
            assert_eq!(
                access_eval
                    .explain_operation(op, CapabilityDecisionScope::Live)
                    .unwrap()
                    .readiness,
                CapabilityReadiness::Ready
            );
        }

        // 3. Issues & PRs distinguish read, write, link, and watch permissions independently.
        let mut pr_snap = McpReadinessSnapshot::all_ready();
        pr_snap.pull_requests.permissions = IssuePrPermissions {
            read: true,
            write: false,
            link: true,
            watch: false,
        };
        pr_snap.issues.permissions = IssuePrPermissions {
            read: true,
            write: false,
            link: false,
            watch: false,
        };
        let pr_eval = McpFamilyReadinessEvaluator::new(Arc::clone(&registry), pr_snap);
        assert_eq!(
            pr_eval
                .explain_operation("pull_request_read", CapabilityDecisionScope::Live)
                .unwrap()
                .readiness,
            CapabilityReadiness::Ready
        );
        assert_eq!(
            pr_eval
                .explain_operation("link_pull_request", CapabilityDecisionScope::Live)
                .unwrap()
                .readiness,
            CapabilityReadiness::Ready
        );
        assert_eq!(
            pr_eval
                .explain_operation("pull_request_merge", CapabilityDecisionScope::Live)
                .unwrap()
                .readiness,
            CapabilityReadiness::Blocked
        );
        assert_eq!(
            pr_eval
                .explain_operation("watch_pull_request", CapabilityDecisionScope::Live)
                .unwrap()
                .readiness,
            CapabilityReadiness::Blocked
        );
        assert_eq!(
            pr_eval
                .explain_operation("list_issues", CapabilityDecisionScope::Live)
                .unwrap()
                .readiness,
            CapabilityReadiness::Ready
        );
        assert_eq!(
            pr_eval
                .explain_operation("link_issue", CapabilityDecisionScope::Live)
                .unwrap()
                .readiness,
            CapabilityReadiness::Blocked
        );

        // 4. External MCPs distinguish configured, connected, known tools, and unreachable -> unknown.
        let mut ext_snap = McpReadinessSnapshot::all_ready();
        ext_snap.external_mcps.insert(
            "connected_missing_tool".to_string(),
            ExternalMcpServerSnapshot {
                server_name: "connected_missing_tool".to_string(),
                configured: true,
                connected: Some(true),
                unreachable: false,
                known_tools: Some(vec!["known_tool".to_string()]),
            },
        );
        ext_snap.external_mcps.insert(
            "connected_unknown_tools".to_string(),
            ExternalMcpServerSnapshot {
                server_name: "connected_unknown_tools".to_string(),
                configured: true,
                connected: Some(true),
                unreachable: false,
                known_tools: None,
            },
        );
        ext_snap.external_mcps.insert(
            "unreachable_srv".to_string(),
            ExternalMcpServerSnapshot {
                server_name: "unreachable_srv".to_string(),
                configured: true,
                connected: Some(false),
                unreachable: true,
                known_tools: None,
            },
        );
        let ext_eval = McpFamilyReadinessEvaluator::new(Arc::clone(&registry), ext_snap);
        assert_eq!(
            ext_eval
                .explain_external_mcp(
                    "connected_missing_tool",
                    Some("known_tool"),
                    CapabilityDecisionScope::Live
                )
                .unwrap()
                .readiness,
            CapabilityReadiness::Ready
        );
        assert_eq!(
            ext_eval
                .explain_external_mcp(
                    "connected_missing_tool",
                    Some("missing_tool"),
                    CapabilityDecisionScope::Live
                )
                .unwrap()
                .readiness,
            CapabilityReadiness::Blocked
        );
        assert_eq!(
            ext_eval
                .explain_external_mcp(
                    "connected_unknown_tools",
                    Some("any_tool"),
                    CapabilityDecisionScope::Live
                )
                .unwrap()
                .readiness,
            CapabilityReadiness::Unknown
        );
        assert_eq!(
            ext_eval
                .explain_external_mcp("unreachable_srv", None, CapabilityDecisionScope::Live)
                .unwrap()
                .readiness,
            CapabilityReadiness::Unknown
        );
    }

    #[test]
    fn mcp_tool_exposure_enforces_exact_budgets_direct_4_search_max_10_and_golden_8000_bytes() {
        assert_eq!(DIRECT_TOOLS.len(), 4);
        assert_eq!(PROXY_DIRECT_TOOLS.len(), 5);
        assert_eq!(MAX_SEARCH_RESULTS, 10);
        assert_eq!(MAX_PROXY_SCHEMA_BYTES, 8_000);

        let registry = Arc::new(McpToolkitRegistry::new_full());
        let exposure = McpToolExposure::new(Arc::clone(&registry));

        let mut deferred_scope = McpInvocationScope::thread_session("env-1", "t-1", "ps-deferred");
        deferred_scope.tool_exposure = Some(McpToolExposureMode::Deferred);
        let listed_deferred = exposure.listed_tool_names(&deferred_scope);
        assert_eq!(listed_deferred.len(), 4);
        for name in DIRECT_TOOLS {
            assert!(listed_deferred.contains(&name.to_string()));
        }

        let mut proxy_scope = McpInvocationScope::thread_session("env-1", "t-2", "ps-proxy");
        proxy_scope.tool_exposure = Some(McpToolExposureMode::DeferredProxy);
        let listed_proxy = exposure.listed_tool_names(&proxy_scope);
        assert_eq!(listed_proxy.len(), 5);
        for name in PROXY_DIRECT_TOOLS {
            assert!(listed_proxy.contains(&name.to_string()));
        }

        // Broad query matching >10 tools must cap strictly at 10 and stay <= 8000 UTF-8 bytes.
        let broad = exposure.search(&proxy_scope, "ps-proxy", "pull request thread preview", McpToolExposureMode::DeferredProxy);
        assert_eq!(broad.tools.len(), 10);
        assert!(!broad.announce_list_changed);
        let payload_bytes = serialized_search_payload_bytes(&broad.tools);
        assert!(
            payload_bytes <= MAX_PROXY_SCHEMA_BYTES,
            "proxy search payload {payload_bytes} exceeded 8000 bytes"
        );

        // Golden budget test: inject huge schemas and verify the 8000-byte ceiling is strictly honored.
        let mut big_toolkits = registry.toolkits().to_vec();
        for tool in &mut big_toolkits[0].tools {
            tool.input_schema = json!({
                "type": "object",
                "description": "x".repeat(2_500),
                "properties": { "a": { "type": "string" } }
            });
        }
        let big_exposure = McpToolExposure::new(Arc::new(McpToolkitRegistry::from_toolkits(big_toolkits)));
        let budgeted = big_exposure.search(
            &proxy_scope,
            "ps-proxy",
            "preview",
            McpToolExposureMode::DeferredProxy,
        );
        assert!(!budgeted.tools.is_empty());
        assert!(budgeted.tools.len() <= MAX_SEARCH_RESULTS);
        let big_bytes = serialized_search_payload_bytes(&budgeted.tools);
        assert!(
            big_bytes <= MAX_PROXY_SCHEMA_BYTES,
            "golden schema budget violated: {big_bytes} > 8000"
        );

        // Proxy reminder synonym finds `schedule_task` and keeps operator-request tools excluded.
        let reminder = exposure.search(
            &proxy_scope,
            "ps-proxy",
            "remind me tomorrow",
            McpToolExposureMode::DeferredProxy,
        );
        assert!(reminder.tools.iter().any(|t| t.name == "schedule_task"));
        let op_req = exposure.search(
            &proxy_scope,
            "ps-proxy",
            "t3_operator_request",
            McpToolExposureMode::DeferredProxy,
        );
        assert!(op_req.tools.is_empty());

        // Dynamic deferred mode loads matched tools into tools/list and signals listChanged.
        let dyn_search = exposure.search(
            &deferred_scope,
            "ps-deferred",
            "preview_open",
            McpToolExposureMode::Deferred,
        );
        assert!(dyn_search.announce_list_changed);
        assert!(dyn_search.tools.iter().all(|t| t.input_schema.is_none()));
        assert!(exposure.listed_tool_names(&deferred_scope).contains(&"preview_open".to_string()));
    }

    async fn post_rpc(
        router: &axum::Router,
        token: &str,
        extra_headers: &[(&str, &str)],
        body: Value,
    ) -> (StatusCode, axum::http::HeaderMap, Value) {
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri(MCP_HTTP_PATH)
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {token}"));
        for (k, v) in extra_headers {
            builder = builder.header(*k, *v);
        }
        let req = builder
            .body(Body::from(serde_json::to_vec(&body).unwrap()))
            .unwrap();
        let resp = router.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let headers = resp.headers().clone();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let json_body = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        };
        (status, headers, json_body)
    }

    #[tokio::test]
    async fn mcp_http_server_enforces_origin_access_stateless_session_tool_call_milestones_and_bridge()
    {
        let signing = SigningKey::from_bytes(&[11u8; 32]);
        let verifying = signing.verifying_key();
        let auth = Arc::new(StaticMcpAuthenticator::default());

        let mut proxy_thread = McpInvocationScope::thread_session("env-1", "thr-1", "ps-http-1");
        proxy_thread.tool_exposure = Some(McpToolExposureMode::DeferredProxy);
        auth.insert("thread-tok", proxy_thread);

        let ro_client = McpInvocationScope::outside_client("env-1", "sess-ro", McpClientAccess::ReadOnly);
        auth.insert("ro-tok", ro_client);

        let rw_client = McpInvocationScope::outside_client("env-1", "sess-rw", McpClientAccess::FullAccess);
        auth.insert("rw-tok", rw_client);

        let tmp = tempfile::TempDir::new().unwrap();
        let checkout_dir = std::fs::canonicalize(tmp.path()).unwrap();
        let resolver = Arc::new(StaticPaperclipDispatchResolver::default());
        resolver.insert_project(PaperclipProjectCheckout {
            project_id: canicode_protocol::primitives::ProjectId::new("proj-1").unwrap(),
            project_updated_at: "2026-01-01T00:00:00Z".to_string(),
            workspace_root: checkout_dir.clone(),
        });
        resolver.insert_driver_kind(
            "ohmypi",
            canicode_protocol::primitives::ProviderDriverKind::new("ohmypi").unwrap(),
        );

        let registry = Arc::new(McpToolkitRegistry::new_full());
        let state = McpHttpServerState::new(
            registry,
            auth,
            Arc::new(EchoMcpToolExecutor),
            PaperclipDispatchPolicy::with_key(verifying),
        )
        .with_paperclip_resolver(resolver.clone());
        state.milestones.push(
            "ms-before",
            "thread.run_settled",
            json!({ "id": "before", "projectId": "proj-1", "threadId": "thr-1" }),
        );
        let router = build_mcp_router(state.clone());

        // 1. Browser Origin rejected with 403 before auth.
        let (st, hdrs, _) = post_rpc(
            &router,
            "thread-tok",
            &[("origin", "https://evil.example")],
            json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
        assert_eq!(hdrs.get(ADMISSION_HEADER).unwrap(), "v1");

        // 2. Stateless protocol unknown notification -> HTTP 202.
        let (st, _, _) = post_rpc(
            &router,
            "thread-tok",
            &[("mcp-protocol-version", MCP_PROTOCOL_STATELESS)],
            json!({ "jsonrpc": "2.0", "method": "notifications/roots/list_changed" }),
        )
        .await;
        assert_eq!(st, StatusCode::ACCEPTED);

        // 3. Read-only client denied on mutating tool AND never discovers mutating schemas in tools/list.
        let (st, _, body) = post_rpc(
            &router,
            "ro-tok",
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "t3_project_delete", "arguments": { "projectId": "p1" } }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body.pointer("/result/isError"), Some(&json!(true)));
        assert!(
            body.pointer("/result/content/0/text")
                .unwrap()
                .as_str()
                .unwrap()
                .contains("read-only")
        );
        let (_, _, ro_list) = post_rpc(
            &router,
            "ro-tok",
            &[],
            json!({ "jsonrpc": "2.0", "id": 201, "method": "tools/list" }),
        )
        .await;
        let ro_names: Vec<&str> = ro_list
            .pointer("/result/tools")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t.get("name").and_then(Value::as_str))
            .collect();
        assert!(!ro_names.contains(&"t3_project_delete"));
        assert!(!ro_names.contains(&"t3_thread_send"));
        assert!(!ro_names.contains(&"preview_open"));
        assert!(!ro_names.contains(&"device_open"));
        assert!(!ro_names.contains(&"delegate_task"));
        assert!(!ro_names.contains(&"t3_thread_import"));
        assert!(ro_names.contains(&"t3_project_list"));

        // 4. `tool_call` proxy invokes optional tool, blocks meta/operator-request, and returns schema on bad args.
        let (_, _, ok_proxy) = post_rpc(
            &router,
            "thread-tok",
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": { "name": "tool_call", "arguments": { "name": "schedule_task", "arguments": { "prompt": "check CI" } } }
            }),
        )
        .await;
        assert_eq!(
            ok_proxy.pointer("/result/structuredContent/tool"),
            Some(&json!("schedule_task"))
        );

        // Wire-compatible tool schemas: task_status/task_cancel use `taskId`, t3_thread_send uses `message`,
        // and null required parameters are rejected.
        let (_, _, ok_status) = post_rpc(
            &router,
            "thread-tok",
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 301,
                "method": "tools/call",
                "params": { "name": "task_status", "arguments": { "taskId": "node-1" } }
            }),
        )
        .await;
        assert_eq!(ok_status.pointer("/result/structuredContent/tool"), Some(&json!("task_status")));
        let (_, _, null_send) = post_rpc(
            &router,
            "rw-tok",
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 302,
                "method": "tools/call",
                "params": { "name": "t3_thread_send", "arguments": { "threadId": null, "message": "hi" } }
            }),
        )
        .await;
        assert!(null_send.get("error").is_some());
        let (_, _, ok_send) = post_rpc(
            &router,
            "rw-tok",
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 303,
                "method": "tools/call",
                "params": { "name": "t3_thread_send", "arguments": { "threadId": "thr-1", "message": "hi" } }
            }),
        )
        .await;
        assert_eq!(ok_send.pointer("/result/structuredContent/tool"), Some(&json!("t3_thread_send")));

        let (_, _, blocked_meta) = post_rpc(
            &router,
            "thread-tok",
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": { "name": "tool_call", "arguments": { "name": "tool_call", "arguments": {} } }
            }),
        )
        .await;
        assert!(
            blocked_meta
                .pointer("/error/message")
                .unwrap()
                .as_str()
                .unwrap()
                .contains("Cannot invoke 'tool_call'")
        );

        let (_, _, bad_args) = post_rpc(
            &router,
            "thread-tok",
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": { "name": "tool_call", "arguments": { "name": "schedule_task", "arguments": {} } }
            }),
        )
        .await;
        assert_eq!(bad_args.pointer("/result/isError"), Some(&json!(true)));
        assert!(
            bad_args
                .pointer("/result/content/0/text")
                .unwrap()
                .as_str()
                .unwrap()
                .contains("Expected inputSchema")
        );

        // 5. SEP-3415 milestones: `params.name`, null bootstrap -> string cursor, filters,
        //    `truncated`/`hasMore`, Mcp-Name validation, stream, subscribe/unsubscribe, hidden from threads.
        let (_, _, ms_list_client) = post_rpc(
            &router,
            "rw-tok",
            &[],
            json!({ "jsonrpc": "2.0", "id": 6, "method": "events/list" }),
        )
        .await;
        assert_eq!(
            ms_list_client.pointer("/result/events").unwrap().as_array().unwrap().len(),
            12
        );

        let (mismatch_st, _, mismatch_body) = post_rpc(
            &router,
            "rw-tok",
            &[
                ("mcp-protocol-version", MCP_PROTOCOL_STATELESS),
                ("mcp-name", "thread.needs_input"),
            ],
            json!({ "jsonrpc": "2.0", "id": 70, "method": "events/poll", "params": { "name": "thread.run_settled", "cursor": null } }),
        )
        .await;
        assert_eq!(mismatch_st, StatusCode::BAD_REQUEST);
        assert_eq!(mismatch_body.pointer("/error/code"), Some(&json!(-32020)));

        let (_, _, bootstrap) = post_rpc(
            &router,
            "rw-tok",
            &[
                ("mcp-protocol-version", MCP_PROTOCOL_STATELESS),
                ("mcp-name", "thread.run_settled"),
            ],
            json!({ "jsonrpc": "2.0", "id": 7, "method": "events/poll", "params": { "name": "thread.run_settled", "cursor": null } }),
        )
        .await;
        assert_eq!(bootstrap.pointer("/result/events").unwrap().as_array().unwrap().len(), 0);
        assert_eq!(bootstrap.pointer("/result/truncated"), Some(&json!(false)));
        assert_eq!(bootstrap.pointer("/result/hasMore"), Some(&json!(false)));
        let boot_cursor = bootstrap.pointer("/result/cursor").unwrap().as_str().unwrap().to_string();

        state.milestones.push("ms-a", "thread.run_settled", json!({ "id": "a", "projectId": "proj-a" }));
        state.milestones.push("ms-b", "thread.run_settled", json!({ "id": "b", "projectId": "proj-b" }));
        state.milestones.push("ms-c", "thread.run_settled", json!({ "id": "c", "projectId": "proj-a" }));

        let (_, _, first_page) = post_rpc(
            &router,
            "rw-tok",
            &[
                ("mcp-protocol-version", MCP_PROTOCOL_STATELESS),
                ("mcp-name", "thread.run_settled"),
            ],
            json!({
                "jsonrpc": "2.0",
                "id": 71,
                "method": "events/poll",
                "params": {
                    "name": "thread.run_settled",
                    "cursor": boot_cursor,
                    "arguments": { "projectIds": ["proj-a"] },
                    "maxEvents": 1
                }
            }),
        )
        .await;
        assert_eq!(first_page.pointer("/result/events/0/data/id"), Some(&json!("a")));
        assert_eq!(first_page.pointer("/result/hasMore"), Some(&json!(true)));
        assert_eq!(first_page.pointer("/result/truncated"), Some(&json!(false)));
        let page_cursor = first_page.pointer("/result/cursor").unwrap().as_str().unwrap().to_string();

        let (_, _, second_page) = post_rpc(
            &router,
            "rw-tok",
            &[
                ("mcp-protocol-version", MCP_PROTOCOL_STATELESS),
                ("mcp-name", "thread.run_settled"),
            ],
            json!({
                "jsonrpc": "2.0",
                "id": 72,
                "method": "events/poll",
                "params": {
                    "name": "thread.run_settled",
                    "cursor": page_cursor,
                    "arguments": { "projectIds": ["proj-a"] }
                }
            }),
        )
        .await;
        assert_eq!(second_page.pointer("/result/events/0/data/id"), Some(&json!("c")));
        assert_eq!(second_page.pointer("/result/hasMore"), Some(&json!(false)));

        let (_, _, stale_page) = post_rpc(
            &router,
            "rw-tok",
            &[],
            json!({ "jsonrpc": "2.0", "id": 73, "method": "events/poll", "params": { "name": "thread.run_settled", "cursor": "old-boot.1" } }),
        )
        .await;
        assert_eq!(stale_page.pointer("/result/truncated"), Some(&json!(true)));
        assert_eq!(stale_page.pointer("/result/events").unwrap().as_array().unwrap().len(), 4);

        // events/stream returns SSE starting with `notifications/events/active`.
        let stream_resp = router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(MCP_HTTP_PATH)
                    .header("content-type", "application/json")
                    .header("accept", "text/event-stream")
                    .header("authorization", "Bearer rw-tok")
                    .header("mcp-protocol-version", MCP_PROTOCOL_STATELESS)
                    .header("mcp-name", "thread.run_settled")
                    .body(Body::from(
                        serde_json::to_vec(&json!({
                            "jsonrpc": "2.0",
                            "id": 77,
                            "method": "events/stream",
                            "params": { "name": "thread.run_settled", "cursor": null, "heartbeatMs": 5000 }
                        }))
                        .unwrap(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(stream_resp.status(), StatusCode::OK);
        assert!(
            stream_resp
                .headers()
                .get("content-type")
                .unwrap()
                .to_str()
                .unwrap()
                .contains("text/event-stream")
        );
        let mut stream_body = stream_resp.into_body();
        let first_frame = stream_body.frame().await.unwrap().unwrap().into_data().unwrap();
        let first_msgs = parse_mcp_http_payload(
            Some("text/event-stream"),
            std::str::from_utf8(&first_frame).unwrap(),
        )
        .unwrap();
        assert_eq!(first_msgs[0].get("method"), Some(&json!("notifications/events/active")));
        assert_eq!(
            first_msgs[0].pointer("/params/_meta/io.modelcontextprotocol~1subscriptionId"),
            Some(&json!(77))
        );

        // events/subscribe + events/unsubscribe enforce https/public IP/secret rules.
        let valid_secret = format!("whsec_{}", URL_SAFE_NO_PAD.encode([7u8; 32]));
        let (_, _, bad_sub) = post_rpc(
            &router,
            "rw-tok",
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 74,
                "method": "events/subscribe",
                "params": { "name": "thread.run_settled", "delivery": { "mode": "webhook", "url": "https://10.0.0.1/hook", "secret": valid_secret } }
            }),
        )
        .await;
        assert_eq!(bad_sub.pointer("/error/code"), Some(&json!(-32602)));
        let (_, _, ok_sub) = post_rpc(
            &router,
            "rw-tok",
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 75,
                "method": "events/subscribe",
                "params": { "name": "thread.run_settled", "delivery": { "mode": "webhook", "url": "https://example.com/hook", "secret": valid_secret } }
            }),
        )
        .await;
        let sub_id = ok_sub.pointer("/result/id").unwrap().as_str().unwrap().to_string();
        assert!(sub_id.starts_with("sub_"));
        assert_eq!(state.active_subscription_count(), 1);
        let (_, _, unsub) = post_rpc(
            &router,
            "rw-tok",
            &[],
            json!({ "jsonrpc": "2.0", "id": 76, "method": "events/unsubscribe", "params": { "id": sub_id } }),
        )
        .await;
        assert!(unsub.get("result").is_some());
        assert_eq!(state.active_subscription_count(), 0);

        let (_, _, ms_list_thread) = post_rpc(
            &router,
            "thread-tok",
            &[],
            json!({ "jsonrpc": "2.0", "id": 8, "method": "events/list" }),
        )
        .await;
        assert!(ms_list_thread.pointer("/result/events").unwrap().as_array().unwrap().is_empty());

        // 6. Paperclip admission header check & full primary + checkout binding verification.
        let (bad_st, bad_hdrs, _) = post_rpc(
            &router,
            "rw-tok",
            &[(ADMISSION_HEADER, "invalid.token")],
            json!({ "jsonrpc": "2.0", "id": 9, "method": "ping" }),
        )
        .await;
        assert_eq!(bad_st, StatusCode::FORBIDDEN);
        assert_eq!(bad_hdrs.get(ADMISSION_HEADER).unwrap(), "rejected");

        let claim = json!({
            "action": "start",
            "environmentId": "env-1",
            "projectId": "proj-1",
            "projectUpdatedAt": "2026-01-01T00:00:00Z",
            "workspaceRoot": checkout_dir.to_string_lossy(),
            "requestId": "req-live-1",
            "expiresAt": Utc::now().timestamp() + 120,
            "primary": {
                "providerInstanceId": "ohmypi",
                "model": "openai-codex/gpt-6.3-astra",
                "options": [{ "id": "thinking", "value": "medium" }]
            }
        });
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claim).unwrap());
        let sig = signing.sign(format!("{ADMISSION_PURPOSE_LAUNCH}.{payload}").as_bytes());
        let good_admission = format!("{payload}.{}", URL_SAFE_NO_PAD.encode(sig.to_bytes()));

        // Launching without matching primary modelSelection MUST fail closed.
        let (_, _, missing_primary) = post_rpc(
            &router,
            "rw-tok",
            &[(ADMISSION_HEADER, &good_admission)],
            json!({
                "jsonrpc": "2.0",
                "id": 91,
                "method": "tools/call",
                "params": {
                    "name": "t3_paperclip_thread_launch",
                    "arguments": { "projectId": "proj-1", "title": "Paperclip run", "message": "go" }
                }
            }),
        )
        .await;
        assert_eq!(missing_primary.pointer("/result/isError"), Some(&json!(true)));
        assert!(missing_primary.to_string().contains("modelSelection"));

        // 7. Live HTTP listener exercising `acp-mcp-call` (with verified Paperclip checkout + primary),
        //    `acp-mcp-bridge` SSE deferred `tool_search` (`notifications/tools/list_changed`), and
        //    session teardown on failed admission negotiation (`PaperclipAdmissionUnsupported`).
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_router = build_mcp_router(state.clone());
        tokio::spawn(async move {
            axum::serve(listener, server_router).await.unwrap();
        });
        let endpoint = format!("http://{addr}{MCP_HTTP_PATH}");

        let mut extra = BTreeMap::new();
        extra.insert(ADMISSION_HEADER.to_string(), good_admission);
        let call_res = acp_mcp_call(AcpMcpCallOptions {
            endpoint: endpoint.clone(),
            authorization: "Bearer rw-tok".to_string(),
            client_name: "test-acp-cli".to_string(),
            tool: "t3_paperclip_thread_launch".to_string(),
            arguments: json!({
                "projectId": "proj-1",
                "title": "Paperclip run",
                "message": "go",
                "modelSelection": {
                    "instanceId": "ohmypi",
                    "model": "openai-codex/gpt-6.3-astra",
                    "options": [{ "id": "thinking", "value": "medium" }]
                }
            }),
            extra_headers: extra,
            require_paperclip_admission: true,
        })
        .await
        .unwrap();
        assert_eq!(
            call_res.pointer("/structuredContent/tool"),
            Some(&json!("t3_paperclip_thread_launch"))
        );
        assert_eq!(state.active_session_count(), 0);

        // `acp-mcp-bridge` stdio relay round-trip including deferred SSE `tool_search` (`list_changed` + result).
        let stdio_in = format!(
            "{}\n{}\n{}\n",
            json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": MCP_PROTOCOL_SESSIONFUL } }),
            json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
            json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "tool_search", "arguments": { "query": "browser" } } })
        );
        let mut stdio_out = Vec::new();
        run_acp_mcp_stdio_bridge(
            AcpMcpStdioBridgeOptions {
                endpoint: endpoint.clone(),
                authorization: "Bearer thread-tok".to_string(),
                tool_exposure: Some(McpToolExposureMode::Deferred),
            },
            tokio::io::BufReader::new(stdio_in.as_bytes()),
            &mut stdio_out,
        )
        .await
        .unwrap();
        let out_str = String::from_utf8(stdio_out).unwrap();
        let lines: Vec<Value> = out_str
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0].pointer("/result/protocolVersion"), Some(&json!(MCP_PROTOCOL_SESSIONFUL)));
        assert_eq!(lines[1].pointer("/result/tools").unwrap().as_array().unwrap().len(), 4);
        assert_eq!(lines[2].get("method"), Some(&json!("notifications/tools/list_changed")));
        assert_eq!(lines[3].get("id"), Some(&json!(3)));
        assert_eq!(state.active_session_count(), 0);

        // Failed Paperclip admission negotiation MUST tear down the newly initialized session (no leak!).
        let no_pc_auth = Arc::new(StaticMcpAuthenticator::default());
        no_pc_auth.insert(
            "rw-tok",
            McpInvocationScope::outside_client("env-1", "sess-nopc", McpClientAccess::FullAccess),
        );
        let no_pc_state = McpHttpServerState::new(
            Arc::new(McpToolkitRegistry::new_full()),
            no_pc_auth,
            Arc::new(EchoMcpToolExecutor),
            PaperclipDispatchPolicy::disabled(),
        );
        let no_pc_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let no_pc_addr = no_pc_listener.local_addr().unwrap();
        let no_pc_router = build_mcp_router(no_pc_state.clone());
        tokio::spawn(async move {
            axum::serve(no_pc_listener, no_pc_router).await.unwrap();
        });
        let err = acp_mcp_call(AcpMcpCallOptions {
            endpoint: format!("http://{no_pc_addr}{MCP_HTTP_PATH}"),
            authorization: "Bearer rw-tok".to_string(),
            client_name: "test-acp-cli".to_string(),
            tool: "t3_project_list".to_string(),
            arguments: json!({}),
            extra_headers: BTreeMap::new(),
            require_paperclip_admission: true,
        })
        .await
        .unwrap_err();
        assert_eq!(err.paperclip_rejection(), Some(PaperclipAdmissionRejection::Unsupported));
        assert_eq!(no_pc_state.active_session_count(), 0);

        // 8. Scoped-coordinator, Paperclip thread discovery, mode ceilings, visibility, and session 404 checks.
        let mut coord = McpInvocationScope::thread_session("env-1", "thr-coord", "ps-coord");
        coord.tool_policy = McpToolPolicy::ScopedCoordinator;
        if let Some(t) = &mut coord.thread {
            t.coordinator = true;
        }
        let mut pc_thread = McpInvocationScope::thread_session("env-1", "thr-pc", "ps-pc");
        pc_thread.tool_exposure = Some(McpToolExposureMode::DeferredProxy);
        if let Some(t) = &mut pc_thread.thread {
            t.has_paperclip_policy = true;
        }
        let mut subagent_no_forge = McpInvocationScope::thread_session("env-1", "thr-sub", "ps-sub");
        subagent_no_forge.forge = Some(false);
        if let Some(t) = &mut subagent_no_forge.thread {
            t.subagent = true;
        }
        let mut approval_client =
            McpInvocationScope::outside_client("env-1", "sess-app", McpClientAccess::ApprovalRequired);
        if let Some(c) = &mut approval_client.client {
            c.narrowed_to = Some(ClientModes {
                runtime_mode: canicode_protocol::primitives::RuntimeMode::ApprovalRequired,
                interaction_mode: canicode_protocol::primitives::ProviderInteractionMode::Plan,
            });
        }
        let mut linked_client =
            McpInvocationScope::outside_client("env-1", "sess-link", McpClientAccess::FullAccess);
        if let Some(c) = &mut linked_client.client {
            c.linked = true;
        }

        let auth_coord = Arc::new(StaticMcpAuthenticator::default());
        auth_coord.insert("coord-tok", coord);
        auth_coord.insert("pc-thread-tok", pc_thread);
        auth_coord.insert("sub-tok", subagent_no_forge);
        auth_coord.insert("app-tok", approval_client);
        auth_coord.insert("link-tok", linked_client);
        auth_coord.insert("thread-tok", McpInvocationScope::thread_session("env-1", "thr-1", "ps-1"));
        auth_coord.insert("rw-tok", McpInvocationScope::outside_client("env-1", "sess-rw", McpClientAccess::FullAccess));
        let hardened_state = McpHttpServerState::new(
            Arc::new(McpToolkitRegistry::new_full()),
            auth_coord,
            Arc::new(EchoMcpToolExecutor),
            PaperclipDispatchPolicy::with_key(verifying),
        );
        let hardened_router = build_mcp_router(hardened_state);

        // Paperclip thread's proxy search MUST NOT return `schedule_task` schema.
        let (_, _, pc_search) = post_rpc(
            &hardened_router,
            "pc-thread-tok",
            &[],
            json!({ "jsonrpc": "2.0", "id": 101, "method": "tools/call", "params": { "name": "tool_search", "arguments": { "query": "schedule_task reminder" } } }),
        )
        .await;
        assert!(!pc_search.to_string().contains("schedule_task"));

        // Approval-required client CANNOT call `t3_project_delete` (even if trying to widen via T3-Mode-Limit!).
        let (_, _, app_del) = post_rpc(
            &hardened_router,
            "app-tok",
            &[(MODE_LIMIT_HEADER, "full-access/default")],
            json!({ "jsonrpc": "2.0", "id": 102, "method": "tools/call", "params": { "name": "t3_project_delete", "arguments": { "projectId": "p1" } } }),
        )
        .await;
        assert_eq!(app_del.pointer("/result/isError"), Some(&json!(true)));
        assert!(app_del.to_string().contains("full-access/default"));

        // Subagent with forge=false cannot invoke `watch_pull_request` or `pull_request_merge`.
        let (_, _, sub_watch) = post_rpc(
            &hardened_router,
            "sub-tok",
            &[],
            json!({ "jsonrpc": "2.0", "id": 103, "method": "tools/call", "params": { "name": "watch_pull_request", "arguments": { "url": "https://example.com/pr/1" } } }),
        )
        .await;
        assert_eq!(sub_watch.pointer("/result/isError"), Some(&json!(true)));
        let (_, _, no_forge_pr) = post_rpc(
            &hardened_router,
            "sub-tok",
            &[],
            json!({ "jsonrpc": "2.0", "id": 104, "method": "tools/call", "params": { "name": "pull_request_merge", "arguments": { "url": "https://example.com/pr/1" } } }),
        )
        .await;
        assert_eq!(no_forge_pr.pointer("/result/isError"), Some(&json!(true)));

        // Linked client CAN invoke `t3_thread_import`, non-linked outside client CANNOT.
        let import_args = json!({
            "source": { "environmentId": "env-remote", "threadId": "thr-src", "handoffId": "ho-1" },
            "projectId": "p1",
            "title": "Imported",
            "modelSelection": { "instanceId": "ohmypi", "model": "openai-codex/gpt-6.3-astra" }
        });
        let (_, _, non_linked_imp) = post_rpc(
            &hardened_router,
            "rw-tok",
            &[],
            json!({ "jsonrpc": "2.0", "id": 105, "method": "tools/call", "params": { "name": "t3_thread_import", "arguments": import_args } }),
        )
        .await;
        assert_eq!(non_linked_imp.pointer("/result/isError"), Some(&json!(true)));
        let (_, _, linked_imp) = post_rpc(
            &hardened_router,
            "link-tok",
            &[],
            json!({ "jsonrpc": "2.0", "id": 106, "method": "tools/call", "params": { "name": "t3_thread_import", "arguments": import_args } }),
        )
        .await;
        assert_eq!(linked_imp.pointer("/result/structuredContent/tool"), Some(&json!("t3_thread_import")));
        let (_, _, coord_search) = post_rpc(
            &hardened_router,
            "coord-tok",
            &[],
            json!({ "jsonrpc": "2.0", "id": 10, "method": "tools/call", "params": { "name": "tool_search", "arguments": { "query": "preview" } } }),
        )
        .await;
        assert!(coord_search.get("error").is_some());

        let (_, _, hidden_schema_probe) = post_rpc(
            &hardened_router,
            "thread-tok",
            &[],
            json!({ "jsonrpc": "2.0", "id": 11, "method": "tools/call", "params": { "name": "tool_call", "arguments": { "name": "t3_workflow", "arguments": {} } } }),
        )
        .await;
        assert!(hidden_schema_probe.get("error").is_some());
        assert!(!hidden_schema_probe.to_string().contains("Expected inputSchema"));

        // 9. Unknown/terminated/cross-principal `Mcp-Session-Id` returns HTTP 404 consistently across
        //    POST (including initialize & stateless) AND DELETE.
        let (st_404, _, _) = post_rpc(
            &hardened_router,
            "thread-tok",
            &[("mcp-session-id", "mcp-sess-nonexistent")],
            json!({ "jsonrpc": "2.0", "id": 12, "method": "ping" }),
        )
        .await;
        assert_eq!(st_404, StatusCode::NOT_FOUND);

        let (st_404_init, _, _) = post_rpc(
            &hardened_router,
            "thread-tok",
            &[("mcp-session-id", "mcp-sess-nonexistent")],
            json!({ "jsonrpc": "2.0", "id": 121, "method": "initialize", "params": {} }),
        )
        .await;
        assert_eq!(st_404_init, StatusCode::NOT_FOUND);

        let (st_404_stateless, _, _) = post_rpc(
            &hardened_router,
            "thread-tok",
            &[
                ("mcp-protocol-version", MCP_PROTOCOL_STATELESS),
                ("mcp-session-id", "mcp-sess-nonexistent"),
            ],
            json!({ "jsonrpc": "2.0", "id": 122, "method": "ping" }),
        )
        .await;
        assert_eq!(st_404_stateless, StatusCode::NOT_FOUND);

        let del_unknown = hardened_router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::DELETE)
                    .uri(MCP_HTTP_PATH)
                    .header("authorization", "Bearer thread-tok")
                    .header("mcp-session-id", "mcp-sess-nonexistent")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(del_unknown.status(), StatusCode::NOT_FOUND);

        // 10. Paperclip admission action/project/checkout binding rejects mismatched projectId & cross-action use.
        let claim_b = json!({
            "action": "start",
            "environmentId": "env-1",
            "projectId": "proj-allowed",
            "projectUpdatedAt": "2026-01-01T00:00:00Z",
            "workspaceRoot": checkout_dir.to_string_lossy(),
            "requestId": "req-bind-1",
            "expiresAt": Utc::now().timestamp() + 120,
            "primary": {
                "providerInstanceId": "ohmypi",
                "model": "openai-codex/gpt-6.3-astra",
                "options": [{ "id": "thinking", "value": "medium" }]
            }
        });
        let p_b = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claim_b).unwrap());
        let s_b = signing.sign(format!("{ADMISSION_PURPOSE_LAUNCH}.{p_b}").as_bytes());
        let tok_b = format!("{p_b}.{}", URL_SAFE_NO_PAD.encode(s_b.to_bytes()));

        let (_, _, wrong_proj) = post_rpc(
            &hardened_router,
            "rw-tok",
            &[(ADMISSION_HEADER, &tok_b)],
            json!({
                "jsonrpc": "2.0",
                "id": 13,
                "method": "tools/call",
                "params": {
                    "name": "t3_paperclip_thread_launch",
                    "arguments": {
                        "projectId": "proj-other",
                        "title": "Run",
                        "message": "hi",
                        "modelSelection": {
                            "instanceId": "ohmypi",
                            "model": "openai-codex/gpt-6.3-astra",
                            "options": [{ "id": "thinking", "value": "medium" }]
                        }
                    }
                }
            }),
        )
        .await;
        assert_eq!(wrong_proj.pointer("/result/isError"), Some(&json!(true)));
        assert!(wrong_proj.to_string().contains("projectId does not match"));

        let (_, _, cross_action) = post_rpc(
            &hardened_router,
            "rw-tok",
            &[(ADMISSION_HEADER, &tok_b)],
            json!({ "jsonrpc": "2.0", "id": 14, "method": "tools/call", "params": { "name": "t3_thread_send", "arguments": { "threadId": "thr-1", "message": "hijack" } } }),
        )
        .await;
        assert_eq!(cross_action.pointer("/result/isError"), Some(&json!(true)));
        assert!(cross_action.to_string().contains("cannot authorize t3_thread_send"));
    }

    #[tokio::test]
    async fn mcp_cycle2_webhook_delivery_hmac_rotation_and_ssrf_guards() {
        use axum::Router;
        use axum::http::HeaderMap;
        use axum::routing::post;
        use base64::engine::general_purpose::STANDARD;
        use hmac::{Hmac, Mac};
        use sha2::Sha256;
        use std::time::Duration;

        let verify_sig = |secret_bytes: &[u8], hdrs: &HeaderMap, raw_body: &str| -> bool {
            let Some(wid) = hdrs.get("webhook-id").and_then(|v| v.to_str().ok()) else {
                return false;
            };
            let Some(ts) = hdrs.get("webhook-timestamp").and_then(|v| v.to_str().ok()) else {
                return false;
            };
            let Some(sig_hdr) = hdrs.get("webhook-signature").and_then(|v| v.to_str().ok()) else {
                return false;
            };
            let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(secret_bytes).unwrap();
            mac.update(format!("{wid}.{ts}.{raw_body}").as_bytes());
            let expected = format!("v1,{}", STANDARD.encode(mac.finalize().into_bytes()));
            sig_hdr.split(' ').any(|part| part == expected)
        };

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(HeaderMap, String)>();
        let hook_router = Router::new().route(
            "/hook",
            post(move |headers: HeaderMap, body: String| {
                let tx = tx.clone();
                async move {
                    let _ = tx.send((headers, body));
                    StatusCode::OK
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hook_addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, hook_router).await.unwrap();
        });
        let hook_url = format!("http://{hook_addr}/hook");

        let signing = SigningKey::from_bytes(&[19u8; 32]);
        let auth = Arc::new(StaticMcpAuthenticator::default());
        auth.insert(
            "rw-tok",
            McpInvocationScope::outside_client("env-1", "sess-wh", McpClientAccess::FullAccess),
        );
        let state = McpHttpServerState::new(
            Arc::new(McpToolkitRegistry::new_full()),
            auth,
            Arc::new(EchoMcpToolExecutor),
            PaperclipDispatchPolicy::with_key(signing.verifying_key()),
        )
        .with_webhook_allowed_host("127.0.0.1");
        let router = build_mcp_router(state.clone());

        // Origin + Paperclip admission header -> 403 + rejected (not v1).
        let (origin_st, origin_hdrs, _) = post_rpc(
            &router,
            "rw-tok",
            &[
                ("origin", "https://evil.example"),
                (ADMISSION_HEADER, "any.token"),
            ],
            json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }),
        )
        .await;
        assert_eq!(origin_st, StatusCode::FORBIDDEN);
        assert_eq!(origin_hdrs.get(ADMISSION_HEADER).unwrap(), "rejected");

        let secret1_raw = [5u8; 32];
        let secret2_raw = [9u8; 32];
        let secret1 = format!("whsec_{}", STANDARD.encode(secret1_raw));
        let secret2 = format!("whsec_{}", STANDARD.encode(secret2_raw));

        // SSRF blocks IPv4-mapped IPv6 and non-global IANA ranges.
        for blocked_url in [
            "https://[::ffff:10.0.0.1]/hook",
            "https://[::ffff:127.0.0.1]/hook",
            "https://198.18.0.1/hook",
            "https://[fc00::1]/hook",
        ] {
            let (_, _, bad) = post_rpc(
                &router,
                "rw-tok",
                &[],
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "events/subscribe",
                    "params": {
                        "name": "thread.run_settled",
                        "delivery": { "mode": "webhook", "url": blocked_url, "secret": secret1 }
                    }
                }),
            )
            .await;
            assert_eq!(bad.pointer("/error/code"), Some(&json!(-32602)), "url={blocked_url}");
        }

        // Subscribe and verify real signed delivery on push.
        let (_, _, sub_resp) = post_rpc(
            &router,
            "rw-tok",
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "events/subscribe",
                "params": {
                    "name": "thread.run_settled",
                    "delivery": { "mode": "webhook", "url": hook_url, "secret": secret1 }
                }
            }),
        )
        .await;
        let sub_id = sub_resp.pointer("/result/id").unwrap().as_str().unwrap().to_string();
        assert!(sub_id.starts_with("sub_"));
        assert_eq!(state.active_subscription_count(), 1);

        state.milestones.push(
            "ms-wh-1",
            "thread.run_settled",
            json!({ "id": "ms-wh-1", "projectId": "proj-1", "threadId": "thr-1" }),
        );
        let (hdrs1, raw1) = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .expect("webhook delivery timed out")
            .expect("webhook channel closed");
        let body1: Value = serde_json::from_str(&raw1).unwrap();
        assert_eq!(body1.pointer("/name"), Some(&json!("thread.run_settled")));
        assert_eq!(body1.pointer("/data/id"), Some(&json!("ms-wh-1")));
        assert_eq!(
            hdrs1.get("x-mcp-subscription-id").and_then(|v| v.to_str().ok()),
            Some(sub_id.as_str())
        );
        assert_eq!(
            hdrs1.get("webhook-id").and_then(|v| v.to_str().ok()),
            body1.pointer("/eventId").and_then(Value::as_str)
        );
        assert!(verify_sig(&secret1_raw, &hdrs1, &raw1));

        // Refresh with rotated secret reuses subscription ID, signs with both secrets, and avoids duplicates.
        let (_, _, refresh_resp) = post_rpc(
            &router,
            "rw-tok",
            &[],
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "events/subscribe",
                "params": {
                    "name": "thread.run_settled",
                    "delivery": { "mode": "webhook", "url": hook_url, "secret": secret2 }
                }
            }),
        )
        .await;
        assert_eq!(refresh_resp.pointer("/result/id").and_then(Value::as_str), Some(sub_id.as_str()));
        assert_eq!(state.active_subscription_count(), 1);

        state.milestones.push(
            "ms-wh-2",
            "thread.run_settled",
            json!({ "id": "ms-wh-2", "projectId": "proj-1", "threadId": "thr-1" }),
        );
        let (hdrs2, raw2) = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .expect("rotated webhook delivery timed out")
            .expect("webhook channel closed");
        assert!(verify_sig(&secret1_raw, &hdrs2, &raw2));
        assert!(verify_sig(&secret2_raw, &hdrs2, &raw2));

        // Unsubscribe stops further deliveries.
        let (_, _, unsub) = post_rpc(
            &router,
            "rw-tok",
            &[],
            json!({ "jsonrpc": "2.0", "id": 5, "method": "events/unsubscribe", "params": { "id": sub_id } }),
        )
        .await;
        assert!(unsub.get("result").is_some());
        assert_eq!(state.active_subscription_count(), 0);

        state.milestones.push(
            "ms-wh-3",
            "thread.run_settled",
            json!({ "id": "ms-wh-3", "projectId": "proj-1", "threadId": "thr-1" }),
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(120), rx.recv())
                .await
                .is_err(),
            "no webhook delivery should occur after unsubscribe"
        );
    }

    #[tokio::test]
    async fn mcp_cycle2_stream_backpressure_gap_disconnect_cleanup_and_heartbeats() {
        use std::time::Duration;

        let auth = Arc::new(StaticMcpAuthenticator::default());
        auth.insert(
            "rw-tok",
            McpInvocationScope::outside_client("env-1", "sess-stream", McpClientAccess::FullAccess),
        );
        let state = McpHttpServerState::new(
            Arc::new(McpToolkitRegistry::new_full()),
            auth,
            Arc::new(EchoMcpToolExecutor),
            PaperclipDispatchPolicy::disabled(),
        );
        let router = build_mcp_router(state.clone());

        let open_stream = |params: Value, id: i64| {
            let router = router.clone();
            async move {
                let resp = router
                    .oneshot(
                        Request::builder()
                            .method(Method::POST)
                            .uri(MCP_HTTP_PATH)
                            .header("content-type", "application/json")
                            .header("accept", "text/event-stream")
                            .header("authorization", "Bearer rw-tok")
                            .header("mcp-protocol-version", MCP_PROTOCOL_STATELESS)
                            .header("mcp-name", "thread.run_settled")
                            .body(Body::from(
                                serde_json::to_vec(&json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "method": "events/stream",
                                    "params": params
                                }))
                                .unwrap(),
                            ))
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(resp.status(), StatusCode::OK);
                resp.into_body()
            }
        };

        async fn next_sse(body: &mut Body) -> Vec<Value> {
            let frame = tokio::time::timeout(Duration::from_secs(3), body.frame())
                .await
                .expect("SSE frame timed out")
                .expect("SSE stream ended unexpectedly")
                .expect("SSE frame error")
                .into_data()
                .unwrap();
            parse_mcp_http_payload(
                Some("text/event-stream"),
                std::str::from_utf8(&frame).unwrap(),
            )
            .unwrap()
        }

        // Finding 4: Pushing 257 events synchronously (overflowing the 256-slot broadcast buffer)
        // resyncs from the 1,000-entry hub without losing any events.
        let mut body = open_stream(json!({ "name": "thread.run_settled", "cursor": null }), 10).await;
        let active = next_sse(&mut body).await;
        assert_eq!(active[0].get("method"), Some(&json!("notifications/events/active")));

        for i in 0..257 {
            state.milestones.push(
                &format!("burst-{i}"),
                "thread.run_settled",
                json!({ "id": format!("burst-{i}"), "projectId": "p1", "threadId": "t1" }),
            );
        }
        let mut received_ids = Vec::with_capacity(257);
        while received_ids.len() < 257 {
            for msg in next_sse(&mut body).await {
                assert_eq!(msg.get("method"), Some(&json!("notifications/events/event")));
                received_ids.push(
                    msg.pointer("/params/data/id")
                        .unwrap()
                        .as_str()
                        .unwrap()
                        .to_string(),
                );
            }
        }
        assert_eq!(received_ids.first().map(String::as_str), Some("burst-0"));
        assert_eq!(received_ids.last().map(String::as_str), Some("burst-256"));

        // Pushing > MILESTONE_MAX_EVENTS (1,050) without consuming triggers an explicit gap notification.
        for i in 0..1_050 {
            state.milestones.push(
                &format!("gap-{i}"),
                "thread.run_settled",
                json!({ "id": format!("gap-{i}"), "projectId": "p1", "threadId": "t1" }),
            );
        }
        let mut saw_gap = false;
        for _ in 0..10 {
            for msg in next_sse(&mut body).await {
                if msg.get("method") == Some(&json!("notifications/events/gap")) {
                    saw_gap = true;
                    break;
                }
            }
            if saw_gap {
                break;
            }
        }
        assert!(saw_gap, "expected notifications/events/gap when hub buffer evicted unread events");
        drop(body);

        // Finding 6: Disconnecting an SSE stream without heartbeatMs terminates its background task
        // promptly even when no subsequent events are pushed.
        let mut idle_body = open_stream(json!({ "name": "thread.run_settled", "cursor": null }), 11).await;
        let active2 = next_sse(&mut idle_body).await;
        assert_eq!(active2[0].get("method"), Some(&json!("notifications/events/active")));
        assert!(state.active_stream_count() >= 1);
        drop(idle_body);
        for _ in 0..50 {
            if state.active_stream_count() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            state.active_stream_count(),
            0,
            "disconnected SSE stream task must exit promptly"
        );

        // Heartbeat fires on schedule even while non-matching milestones arrive continuously.
        let mut hb_body = open_stream(
            json!({ "name": "thread.run_settled", "cursor": null, "heartbeatMs": 60 }),
            12,
        )
        .await;
        let _ = next_sse(&mut hb_body).await;
        let hub_clone = state.milestones.clone();
        let noise = tokio::spawn(async move {
            for i in 0..10 {
                hub_clone.push(
                    &format!("noise-{i}"),
                    "thread.needs_input",
                    json!({ "id": format!("noise-{i}"), "projectId": "p1", "threadId": "t1" }),
                );
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        });
        let hb_msgs = next_sse(&mut hb_body).await;
        assert_eq!(hb_msgs[0].get("method"), Some(&json!("notifications/events/heartbeat")));
        noise.abort();
        drop(hb_body);
    }

    #[tokio::test]
    async fn mcp_cycle2_tool_search_validation_bridge_streaming_teardown_and_response_matching() {
        use axum::Router;
        use axum::http::HeaderMap;
        use axum::response::IntoResponse;
        use axum::routing::post;
        use std::time::Duration;
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let auth = Arc::new(StaticMcpAuthenticator::default());
        let mut thread_scope = McpInvocationScope::thread_session("env-1", "thr-1", "ps-c2");
        thread_scope.tool_exposure = Some(McpToolExposureMode::Deferred);
        auth.insert("thread-tok", thread_scope);
        auth.insert(
            "rw-tok",
            McpInvocationScope::outside_client("env-1", "sess-c2", McpClientAccess::FullAccess),
        );
        let state = McpHttpServerState::new(
            Arc::new(McpToolkitRegistry::new_full()),
            auth,
            Arc::new(EchoMcpToolExecutor),
            PaperclipDispatchPolicy::disabled(),
        );
        let router = build_mcp_router(state.clone());

        // Finding 11: tool_search rejects missing, null, non-string, empty, and >500-char queries.
        let overlong = "a".repeat(501);
        for bad_args in [
            json!({}),
            json!({ "query": null }),
            json!({ "query": 42 }),
            json!({ "query": "" }),
            json!({ "query": overlong }),
        ] {
            let (_, _, resp) = post_rpc(
                &router,
                "thread-tok",
                &[],
                json!({
                    "jsonrpc": "2.0",
                    "id": 100,
                    "method": "tools/call",
                    "params": { "name": "tool_search", "arguments": bad_args }
                }),
            )
            .await;
            assert_eq!(
                resp.pointer("/error/code"),
                Some(&json!(-32602)),
                "expected -32602 for invalid tool_search args: {resp}"
            );
        }

        // Finding 5: acp-mcp-bridge streams `events/stream` incrementally without hanging stdin.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_router = build_mcp_router(state.clone());
        tokio::spawn(async move {
            axum::serve(listener, server_router).await.unwrap();
        });
        let endpoint = format!("http://{addr}{MCP_HTTP_PATH}");

        let (mut stdin_tx, stdin_rx) = tokio::io::duplex(8192);
        let (stdout_tx, stdout_rx) = tokio::io::duplex(8192);
        let bridge_handle = tokio::spawn(run_acp_mcp_stdio_bridge(
            AcpMcpStdioBridgeOptions {
                endpoint: endpoint.clone(),
                authorization: "Bearer rw-tok".to_string(),
                tool_exposure: None,
            },
            BufReader::new(stdin_rx),
            stdout_tx,
        ));
        let mut stdout_lines = BufReader::new(stdout_rx).lines();
        async fn read_line(
            lines: &mut tokio::io::Lines<BufReader<tokio::io::DuplexStream>>,
        ) -> Value {
            let raw = tokio::time::timeout(Duration::from_secs(3), lines.next_line())
                .await
                .expect("bridge stdout timed out")
                .expect("bridge stdout read error")
                .expect("bridge stdout closed early");
            serde_json::from_str::<Value>(&raw).unwrap()
        }

        stdin_tx
            .write_all(
                format!(
                    "{}\n",
                    json!({
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "initialize",
                        "params": { "protocolVersion": MCP_PROTOCOL_SESSIONFUL }
                    })
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let init_out = read_line(&mut stdout_lines).await;
        assert_eq!(init_out.get("id"), Some(&json!(1)));

        stdin_tx
            .write_all(
                format!(
                    "{}\n",
                    json!({
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "events/stream",
                        "params": { "name": "thread.run_settled", "cursor": null }
                    })
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let active_out = read_line(&mut stdout_lines).await;
        assert_eq!(
            active_out.get("method"),
            Some(&json!("notifications/events/active"))
        );
        assert_eq!(
            active_out.pointer("/params/_meta/io.modelcontextprotocol~1subscriptionId"),
            Some(&json!(2))
        );

        // Send `ping` while the SSE stream remains open; bridge must stay responsive.
        stdin_tx
            .write_all(
                format!("{}\n", json!({ "jsonrpc": "2.0", "id": 3, "method": "ping" })).as_bytes(),
            )
            .await
            .unwrap();
        let ping_out = read_line(&mut stdout_lines).await;
        assert_eq!(ping_out.get("id"), Some(&json!(3)));

        // Push a live milestone and verify it flows immediately through the open stream.
        state.milestones.push(
            "live-bridge-1",
            "thread.run_settled",
            json!({ "id": "live-bridge-1", "projectId": "p1", "threadId": "t1" }),
        );
        let ev_out = read_line(&mut stdout_lines).await;
        assert_eq!(ev_out.get("method"), Some(&json!("notifications/events/event")));
        assert_eq!(ev_out.pointer("/params/data/id"), Some(&json!("live-bridge-1")));

        drop(stdin_tx);
        tokio::time::timeout(Duration::from_secs(3), bridge_handle)
            .await
            .expect("bridge shutdown timed out")
            .unwrap()
            .unwrap();
        assert_eq!(state.active_session_count(), 0);
        for _ in 0..50 {
            if state.active_stream_count() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(state.active_stream_count(), 0);

        // Finding 7: Session teardown runs when initialize returns a newly allocated session ID
        // followed by a truncated HTTP body (body-read failure).
        let raw_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let raw_addr = raw_listener.local_addr().unwrap();
        let (del_tx, mut del_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut sock, _)) = raw_listener.accept().await else {
                    break;
                };
                let del_tx = del_tx.clone();
                tokio::spawn(async move {
                    let mut reader = BufReader::new(&mut sock);
                    let mut first_line = String::new();
                    let _ = reader.read_line(&mut first_line).await;
                    let mut sid = None;
                    let mut content_len = 0usize;
                    loop {
                        let mut hdr = String::new();
                        if reader.read_line(&mut hdr).await.unwrap_or(0) == 0 || hdr == "\r\n" {
                            break;
                        }
                        if let Some((k, v)) = hdr.split_once(':') {
                            if k.eq_ignore_ascii_case("mcp-session-id") {
                                sid = Some(v.trim().to_string());
                            } else if k.eq_ignore_ascii_case("content-length") {
                                content_len = v.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                    if content_len > 0 {
                        let mut body_buf = vec![0u8; content_len];
                        let _ = tokio::io::AsyncReadExt::read_exact(&mut reader, &mut body_buf).await;
                    }
                    drop(reader);
                    if first_line.starts_with("POST ") {
                        let _ = sock
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: sess-trunc-1\r\nContent-Length: 500\r\nConnection: close\r\n\r\n{\"partial\":",
                            )
                            .await;
                        let _ = sock.shutdown().await;
                    } else if first_line.starts_with("DELETE ") {
                        if let Some(s) = sid {
                            let _ = del_tx.send(s);
                        }
                        let _ = sock
                            .write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                            .await;
                    }
                });
            }
        });
        let trunc_err = acp_mcp_call(AcpMcpCallOptions {
            endpoint: format!("http://{raw_addr}{MCP_HTTP_PATH}"),
            authorization: "Bearer rw-tok".to_string(),
            client_name: "test-trunc".to_string(),
            tool: "orchestrator_capabilities".to_string(),
            arguments: json!({}),
            extra_headers: BTreeMap::new(),
            require_paperclip_admission: false,
        })
        .await
        .unwrap_err();
        assert!(matches!(trunc_err, AcpMcpBridgeError::Transport(_)));
        let deleted_sid = tokio::time::timeout(Duration::from_secs(3), del_rx.recv())
            .await
            .expect("DELETE teardown timed out")
            .expect("DELETE channel closed");
        assert_eq!(deleted_sid, "sess-trunc-1");

        // Finding 12: Single-shot acp_mcp_call rejects SSE replies containing only notifications
        // instead of falling back to the last frame and returning Ok(null).
        let (notif_del_tx, mut notif_del_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let notif_router = Router::new().route(
            MCP_HTTP_PATH,
            post(|axum::Json(body): axum::Json<Value>| async move {
                let method = body.get("method").and_then(Value::as_str).unwrap_or("");
                let id = body.get("id").cloned().unwrap_or(Value::Null);
                match method {
                    "initialize" => (
                        StatusCode::OK,
                        [("mcp-session-id", "sess-notif-only")],
                        axum::Json(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "protocolVersion": MCP_PROTOCOL_SESSIONFUL }
                        })),
                    )
                        .into_response(),
                    "notifications/initialized" => StatusCode::ACCEPTED.into_response(),
                    "tools/call" => (
                        StatusCode::OK,
                        [("content-type", "text/event-stream")],
                        "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\",\"params\":{}}\n\n",
                    )
                        .into_response(),
                    _ => StatusCode::BAD_REQUEST.into_response(),
                }
            })
            .delete(move |headers: HeaderMap| {
                let tx = notif_del_tx.clone();
                async move {
                    if let Some(sid) = headers
                        .get("mcp-session-id")
                        .and_then(|v| v.to_str().ok())
                    {
                        let _ = tx.send(sid.to_string());
                    }
                    StatusCode::ACCEPTED
                }
            }),
        );
        let notif_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let notif_addr = notif_listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(notif_listener, notif_router).await.unwrap();
        });
        let notif_err = acp_mcp_call(AcpMcpCallOptions {
            endpoint: format!("http://{notif_addr}{MCP_HTTP_PATH}"),
            authorization: "Bearer rw-tok".to_string(),
            client_name: "test-notif-only".to_string(),
            tool: "tool_search".to_string(),
            arguments: json!({ "query": "browser" }),
            extra_headers: BTreeMap::new(),
            require_paperclip_admission: false,
        })
        .await
        .unwrap_err();
        assert!(
            matches!(
                notif_err,
                AcpMcpBridgeError::RpcFailure { ref method, .. } if method == "tools/call"
            ),
            "expected RpcFailure for tools/call, got {notif_err:?}"
        );
        let notif_del_sid = tokio::time::timeout(Duration::from_secs(3), notif_del_rx.recv())
            .await
            .expect("DELETE teardown timed out for notification-only SSE")
            .expect("DELETE channel closed");
        assert_eq!(notif_del_sid, "sess-notif-only");
    }
}
