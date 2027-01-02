use super::*;
use crate::auth::{AuthenticatedSession, MCP_CLIENT_SUBJECT};
use crate::execution_runs::execution_runs_v1_enabled_from_env;
use crate::mcp::{
    MAX_PROXY_SCHEMA_BYTES, McpCapability, McpClientAccess, McpToolPolicy, McpToolkitRegistry,
    ToolAccessClass, is_tool_discoverable_for_scope, parse_mode_limit, verify_dynamic_registration_coverage,
};
use canicode_protocol::auth::{AuthEnvironmentScope, ServerAuthSessionMethod};
use canicode_protocol::execution_plans::ExternalGateKind;
use canicode_protocol::primitives::RuntimeMode;

fn session(scopes: Vec<AuthEnvironmentScope>) -> AuthenticatedSession {
    AuthenticatedSession {
        session_id: "session".into(),
        subject: MCP_CLIENT_SUBJECT.into(),
        method: ServerAuthSessionMethod::BearerAccessToken,
        scopes,
        proof_key_thumbprint: None,
        runtime_mode_ceiling: None,
        peer_link: false,
        expires_at: chrono::DateTime::<chrono::Utc>::MAX_UTC,
    }
}

fn thread() -> McpInvocationScope {
    McpInvocationScope::thread_session("env", "thread", "session")
}

#[test]
fn discovery_and_calls_agree_on_exact_tools_and_permissions() {
    let kit = policy::toolkit(true).unwrap();
    let mut kits = McpToolkitRegistry::new_full().toolkits().to_vec();
    kits.retain(|k| k.id != kit.id);
    kits.push(kit.clone());
    let registry = McpToolkitRegistry::from_toolkits(kits);
    assert_eq!(verify_dynamic_registration_coverage(&registry), Ok(registry.total_tool_count()));
    let read = verified_client_scope("env", &session(vec![AuthEnvironmentScope::OrchestrationRead]));
    let mut missing = thread();
    missing.capabilities.remove(&McpCapability::Orchestration);
    let mut worker = thread();
    worker.thread.as_mut().unwrap().subagent = true;
    assert_eq!(kit.tools.len(), 11);
    for tool in &kit.tools {
        let name = tool.name.as_str();
        let (readonly, required) = match name {
            "plan_validate" => (true, "projectId source"),
            "plan_prepare" => (false, "projectId source requestId expectedRolesRevision expectedBindings"),
            "plan_graph" => (true, "projectId planId"),
            "run_start" => (false, "projectId preparedPlanId requestId baseBranchRef maxConcurrency expectedRolesRevision"),
            "run_status" => (true, "projectId runId"),
            "run_inspect" | "run_evidence" => (true, "projectId runId planThreadId"),
            "run_pause" | "run_resume" | "run_cancel" => (false, "projectId runId expectedRevision"),
            "run_retry" => (false, "projectId runId expectedRevision planThreadId"),
            _ => panic!("unexpected execution tool: {name}"),
        };
        let schema = &tool.input_schema;
        assert_eq!(schema["type"], "object");
        assert_eq!(schema["additionalProperties"], false);
        assert!(serde_json::to_vec(schema).unwrap().len() <= MAX_PROXY_SCHEMA_BYTES);
        let fields = schema["required"].as_array().unwrap();
        assert_eq!(fields.len(), required.split_whitespace().count());
        for field in required.split_whitespace() {
            assert!(fields.iter().any(|key| key == field));
            assert!(schema["properties"][field].is_object());
        }
        if matches!(name, "run_start" | "plan_prepare") {
            assert_eq!(schema["allOf"][0]["required"], json!(["expectedPolicySnapshot"]));
            assert_eq!(schema["properties"]["expectedPolicySnapshot"]["type"], json!(["string", "null"]));
        }
        let meta = tool.capability.as_ref().unwrap();
        assert_eq!(meta.required_capability, Some(if readonly {
            McpCapability::Orchestration
        } else {
            McpCapability::OrchestrationOperate
        }));
        assert_eq!(tool.read_only_hint, readonly);
        assert_eq!(meta.access_class, if readonly { ToolAccessClass::Read } else { ToolAccessClass::WriteEnvironment });
        let permission = if readonly { "orchestration:read" } else { "orchestration:operate" };
        assert!(meta.capability_explanation.contains(permission));
        assert!(meta.readiness_dimensions.iter().any(|s| s == permission));
        for (scope, allowed) in [(&thread(), true), (&read, readonly), (&worker, readonly), (&missing, false)] {
            assert_eq!(is_tool_discoverable_for_scope(scope, name, meta.access_class, meta.visibility, meta.required_capability), allowed, "{name}");
            assert_eq!(policy::authorize(true, "env", scope, name).is_ok(), allowed, "{name}");
        }
    }
}

#[test]
fn disabled_feature_hides_and_denies_every_operation() {
    let caller = thread();
    let kit = policy::toolkit(execution_runs_v1_enabled_from_env(Some("1"))).unwrap();
    for flag in [None, Some("0"), Some("true"), Some(" 1"), Some("1\n")] {
        let enabled = execution_runs_v1_enabled_from_env(flag);
        assert!(policy::toolkit(enabled).is_none());
        for tool in &kit.tools {
            assert!(matches!(policy::authorize(enabled, "env", &caller, &tool.name), Err(McpCallError::Forbidden(_))));
        }
    }
}

#[test]
fn bearer_grants_and_caller_limits_survive_discovery_and_dispatch() {
    use AuthEnvironmentScope::{DiagnosticsRead, OrchestrationOperate, OrchestrationRead};
    let legacy = McpInvocationScope::outside_client("env", "session", McpClientAccess::FullAccess);
    let diagnostics = verified_client_scope("env", &session(vec![DiagnosticsRead]));
    let operate = verified_client_scope("env", &session(vec![OrchestrationOperate]));
    let mut grant = session(vec![OrchestrationRead, OrchestrationOperate]);
    grant.runtime_mode_ceiling = Some(RuntimeMode::ApprovalRequired);
    let restricted = verified_client_scope("env", &grant);
    grant.runtime_mode_ceiling = Some(RuntimeMode::FullAccess);
    let full = verified_client_scope("env", &grant);
    grant.peer_link = true;
    let peer = verified_client_scope("env", &grant);
    for tool in policy::toolkit(true).unwrap().tools {
        let name = &tool.name;
        let meta = tool.capability.unwrap();
        assert!(policy::authorize(true, "env", &legacy, name).is_err());
        for (caller, allowed) in [
            (&diagnostics, false),
            (&operate, !tool.read_only_hint),
            (&restricted, tool.read_only_hint),
            (&peer, tool.read_only_hint),
            (&full, true),
        ] {
            assert_eq!(is_tool_discoverable_for_scope(
                caller, name, meta.access_class, meta.visibility, meta.required_capability,
            ), allowed, "{name}");
            assert_eq!(policy::authorize(true, "env", caller, name).is_ok(), allowed, "{name}");
        }
    }
}

#[test]
fn direct_calls_cannot_override_caller_identity_policy_or_mode() {
    let mut caller = thread();
    assert!(policy::authorize(true, "other", &caller, "run_status").is_err());
    caller.tool_policy = McpToolPolicy::ScopedCoordinator;
    assert!(policy::authorize(true, "env", &caller, "run_status").is_err());
    let mut client = verified_client_scope("env", &session(vec![
        AuthEnvironmentScope::OrchestrationRead, AuthEnvironmentScope::OrchestrationOperate,
    ]));
    client.client.as_mut().unwrap().local_operator = true;
    for name in ["run_resolve_gate", "executionRuns.resolveGate", "run_approve", "run_submit_receipt"] {
        assert!(matches!(policy::authorize(true, "env", &client, name), Err(McpCallError::Forbidden(_))));
    }
    client.client.as_mut().unwrap().narrowed_to = parse_mode_limit("full-access/plan");
    assert!(policy::authorize(true, "env", &client, "run_start").is_err());
    client.client = None;
    assert!(policy::authorize(true, "env", &client, "run_status").is_err());
}

#[test]
fn typed_commands_refuse_verdict_gate_and_receipt_fields() {
    let control = json!({"projectId":"p", "runId":"r", "expectedRevision":1});
    assert!(decode::<ExecutionRunsPauseInput>(control.clone()).is_ok());
    assert!(decode::<ExecutionRunsPauseInput>(json!(["p","r",1])).is_err());
    for field in ["gateId", "actorKind", "externalGates", "verdict", "approvalReceipts", "force"] {
        let mut args = control.clone();
        args[field] = json!("APPROVED");
        assert!(decode::<ExecutionRunsPauseInput>(args.clone()).is_err());
        args["planThreadId"] = json!("T1");
        assert!(decode::<ExecutionRunsRetryNodeInput>(args).is_err());
    }
    let mut start = json!({"projectId":"p","preparedPlanId":"plan","requestId":"key",
        "baseBranchRef":"HEAD","maxConcurrency":1,"expectedPolicySnapshot":null,"expectedRolesRevision":1});
    assert!(decode::<ExecutionRunsStartInput>(start.clone()).is_ok());
    let mut missing = start.clone();
    missing.as_object_mut().unwrap().remove("expectedPolicySnapshot");
    assert!(decode::<ExecutionRunsStartInput>(missing).is_err());
    start["approvalReceipts"] = json!([{"valid":true,"verdict":"APPROVED"}]);
    assert!(decode::<ExecutionRunsStartInput>(start).is_err());
    let assignment = json!({"role":"worker","source":"plan","effort":"high","freshContext":true,
        "selection":{"instanceId":"local","model":"test"}});
    let mut prepare = json!({"projectId":"p","source":"plan","requestId":"key",
        "expectedRolesRevision":1,"expectedPolicySnapshot":null,
        "expectedBindings":[{"threadId":"T1","run":assignment,"review":assignment}]});
    assert!(prepare_input(prepare.clone()).is_ok());
    let mut missing = prepare.clone();
    missing.as_object_mut().unwrap().remove("expectedPolicySnapshot");
    assert!(prepare_input(missing).is_err());
    prepare["expectedBindings"][0]["review"]["verdict"] = json!("APPROVED");
    assert!(prepare_input(prepare).is_err());
}

#[test]
fn missing_revoked_or_nonhuman_resolution_keeps_operator_action_visible() {
    let gates = [ExternalGateSpec {
        gate_id: "legal".into(), label: "Legal".into(), kind: ExternalGateKind::HumanLegal,
        human_only: true, required_by_threads: vec!["T1".into()],
    }];
    let pending = gate_report(&gates, &[]);
    assert_eq!(pending["blocked_by_external_gate"], true);
    assert_eq!(pending["gateId"], "legal");
    let action = pending["next_action"].as_str().unwrap();
    assert!(action.contains("human operator") && action.contains("CLI") && action.contains("GPUI"));
    let mut resolution = ExternalGateResolution {
        gate_id: "legal".into(), status: ExternalGateStatus::Satisfied, resolved_by: "operator".into(),
        actor_kind: "human".into(), evidence_ref: None, note: Some("private".into()), resolved_at: "now".into(),
    };
    let report = |r: &ExternalGateResolution| gate_report(&gates, std::slice::from_ref(r));
    assert_eq!(report(&resolution), json!({"blocked_by_external_gate":false}));
    resolution.actor_kind = "reviewer".into();
    assert_eq!(report(&resolution), pending);
    resolution.actor_kind = "human".into();
    resolution.status = ExternalGateStatus::Revoked;
    assert_eq!(report(&resolution), pending);
    resolution.status = ExternalGateStatus::Pending;
    assert_eq!(report(&resolution), pending);
    let mut inspected = pending;
    add_detail(&mut inspected, "node", &"\n".repeat(MAX_RESPONSE_BYTES)).unwrap();
    assert_eq!(inspected["blocked_by_external_gate"], true);
    assert_eq!(inspected["truncated"], true);
    assert!(inspected.get("node").is_none());
    let envelope = tool_result(inspected).unwrap();
    assert_eq!(envelope["structuredContent"]["blocked_by_external_gate"], true);
    let text = envelope["content"][0]["text"].as_str().unwrap();
    assert_eq!(serde_json::from_str::<Value>(text).unwrap(), envelope["structuredContent"]);
    assert!(serde_json::to_vec(&envelope).unwrap().len() <= MAX_RESPONSE_BYTES);
    assert!(tool_result(json!({"node":"x".repeat(MAX_RESPONSE_BYTES / 2)})).is_err());
    assert!(check_size(&"\n".repeat(MAX_RESPONSE_BYTES / 2), MAX_RESPONSE_BYTES).is_err());
}
