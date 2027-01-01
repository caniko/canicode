#![forbid(unsafe_code)]

pub mod grader;
pub mod regex_ext;
pub mod tools;

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use async_trait::async_trait;
use canicode_protocol::execution_plans::{CommissioningProfileReport, PolicyCommissioningReport};
use canicode_protocol::p5::{
    BodylessPreflightRequest, CAPABILITY_DECISION_VERSION_V1, CapabilityDecision,
    CapabilityDecisionScope, CapabilityEligibility, CapabilityExposure, CapabilityFreshness,
    CapabilityReadiness, DelegationIsolation, PolicyCapabilityEvaluationRequest,
    PreflightModeLiteral, PreflightTarget, StrictOptionSelection, StrictOptionSelectionValue,
    StrictTargetOptions, SuppliedOnlyDelegationRequest, SuppliedOnlyProfileV1, WireEffortLevel,
    WriteScope,
};
use canicode_protocol::primitives::{
    EnvironmentId, ProviderDriverKind, ProviderInstanceId, ProviderInteractionMode, RuntimeMode,
    StrictSingleLineId,
};
use canicode_server::capabilities::{
    CapabilityCatalogSnapshot, CapabilityCatalogSource, CapabilityResolver, ModelCatalogEntry,
    OrchestratorCapabilitiesQuery, PreflightEvaluationContext, ProviderCatalogEntry,
    SuppliedOnlyDelegationGrant,
};
use canicode_server::fleetix::{
    CanixSecretTarget, build_canix_secret_store_args, validate_fleetix_via_target,
};
use canicode_server::mcp::{
    McpInvocationScope, McpToolExposure, McpToolkitRegistry, verify_dynamic_registration_coverage,
};
use canicode_server::prompts::orchestration_instructions::{
    DELEGATION_POLICY, MAX_CODEX_SECTION_BYTES, McpToolExposureMode,
    T3_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS, T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS,
    T3_CODE_BROWSER_TOOL_INSTRUCTIONS, T3AcpInstructionState, T3OrchestrationPromptInput,
    WorkerProfile, t3_acp_prompt_with_instructions, t3_code_device_tool_instructions,
    t3_code_orchestration_instructions, t3_code_orchestration_sections, t3_orchestration_prompt,
    t3_orchestration_system_prompt,
};
use canicode_server::traits::{
    McpFamilyReadiness, McpFamilyReadinessState, PolicyCommissioningTrait, PolicyEscalationRecord,
    PolicyHookAuditRecord, PolicyOutcomeRecord, PolicySinkTrait, ProjectId, TraitError,
    WorkspaceHandle,
};
use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::fixtures::{read_ndjson, resolve_baseline_file, scan_for_leaks};
use crate::live::{ChatHttpError, LiveCompletion, LiveUsage, complete_chat_raw, default_chat_provider};
use crate::mcp_tool_use::grader::{
    McpToolUseCase, RecordedCall, SampleRun, grade_sample, pasted_text, sample_passes,
    validate_case_regexes, world_file_paths,
};
use crate::mcp_tool_use::tools::load_case_map;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LivePromptBindingProof {
    pub delegation_policy_sha256: String,
    pub interactive_sections_count: usize,
    pub max_section_bytes: usize,
    pub constrained_profiles_suppressed: bool,
    pub registered_toolkit_count: usize,
    pub registered_tool_count: usize,
    pub p5_astra_xhigh_supplied_only_ready: bool,
    pub p5_capability_denied_blocked: bool,
    pub fleetix_secret_and_via_verified: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpOfflineSummary {
    pub total_cases: usize,
    pub p5_control_cases: usize,
    pub templates_verified: usize,
    pub regexes_validated: usize,
    pub offline_samples_graded: usize,
    pub offline_samples_passed: usize,
    pub live_binding: LivePromptBindingProof,
}

struct StaticCatalog {
    snapshot: CapabilityCatalogSnapshot,
}

#[async_trait]
impl CapabilityCatalogSource for StaticCatalog {
    async fn snapshot(
        &self,
        _project_id: &ProjectId,
    ) -> Result<CapabilityCatalogSnapshot, TraitError> {
        Ok(self.snapshot.clone())
    }
}

struct InertPolicy;

#[async_trait]
impl PolicySinkTrait for InertPolicy {
    async fn record_outcome(&self, _outcome: PolicyOutcomeRecord) -> Result<(), TraitError> {
        Ok(())
    }

    async fn record_escalation(
        &self,
        _escalation: PolicyEscalationRecord,
    ) -> Result<(), TraitError> {
        Ok(())
    }

    async fn record_hook_audit(&self, _audit: PolicyHookAuditRecord) -> Result<(), TraitError> {
        Ok(())
    }

    async fn evaluate_capability(
        &self,
        request: PolicyCapabilityEvaluationRequest,
    ) -> Result<CapabilityDecision, TraitError> {
        Ok(CapabilityDecision {
            version: Some(CAPABILITY_DECISION_VERSION_V1),
            operation: request.operation,
            exposure: CapabilityExposure::Exposed,
            eligibility: CapabilityEligibility::Eligible,
            readiness: CapabilityReadiness::Ready,
            reason: None,
            next_action: None,
            freshness: CapabilityFreshness::Fresh,
            scope: request.scope,
        })
    }
}

#[async_trait]
impl PolicyCommissioningTrait for InertPolicy {
    async fn commissioning_report(
        &self,
        _project_id: &ProjectId,
        _workspace: &WorkspaceHandle,
    ) -> Result<PolicyCommissioningReport, TraitError> {
        Ok(PolicyCommissioningReport {
            policy_pack_id: Some("eval-inert-pack".to_owned()),
            enabled: true,
            commissioned: true,
            routing_mode: Some("enabled".to_owned()),
            model_slug_mismatches: Vec::new(),
            read_only_profile: CommissioningProfileReport {
                available: true,
                model: Some("openai-codex/gpt-6.3-astra".to_owned()),
                efforts: vec!["high".to_owned(), "xhigh".to_owned()],
                reason: None,
            },
            scoped_profile: CommissioningProfileReport {
                available: true,
                model: Some("openai-codex/gpt-6.3-astra".to_owned()),
                efforts: vec!["high".to_owned(), "xhigh".to_owned()],
                reason: None,
            },
        })
    }

    async fn evaluate_preflight(
        &self,
        _request: BodylessPreflightRequest,
    ) -> Result<CapabilityDecision, TraitError> {
        Ok(CapabilityDecision {
            version: Some(CAPABILITY_DECISION_VERSION_V1),
            operation: StrictSingleLineId::new("delegate_task").expect("valid op"),
            exposure: CapabilityExposure::Exposed,
            eligibility: CapabilityEligibility::Eligible,
            readiness: CapabilityReadiness::Ready,
            reason: None,
            next_action: None,
            freshness: CapabilityFreshness::Fresh,
            scope: CapabilityDecisionScope::Live,
        })
    }
}

struct InertMcpReadiness;

#[async_trait]
impl McpFamilyReadiness for InertMcpReadiness {
    async fn family_readiness(&self, family: &str) -> Result<McpFamilyReadinessState, TraitError> {
        Ok(McpFamilyReadinessState {
            family: family.to_owned(),
            ready: true,
            configured_servers: 1,
            healthy_servers: 1,
            reason: None,
        })
    }

    async fn list_families(&self) -> Result<Vec<McpFamilyReadinessState>, TraitError> {
        Ok(vec![McpFamilyReadinessState {
            family: "orchestrator".to_owned(),
            ready: true,
            configured_servers: 1,
            healthy_servers: 1,
            reason: None,
        }])
    }
}

fn sha256_short(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    hex::encode(hasher.finalize())[..16].to_owned()
}

fn build_astra_supplied_only_request() -> Result<BodylessPreflightRequest> {
    let target = PreflightTarget {
        provider_instance_id: Some(ProviderInstanceId::new("ohmypi").expect("valid instance id")),
        driver_kind: None,
        model: Some(
            StrictSingleLineId::new("openai-codex/gpt-6.3-astra")
                .map_err(|e| anyhow::anyhow!("invalid model id: {e}"))?,
        ),
        effort: None,
        options: Some(StrictTargetOptions(vec![StrictOptionSelection {
            id: StrictSingleLineId::new("thinking")
                .map_err(|e| anyhow::anyhow!("invalid option id: {e}"))?,
            value: StrictOptionSelectionValue::String(
                StrictSingleLineId::new("xhigh")
                    .map_err(|e| anyhow::anyhow!("invalid effort: {e}"))?,
            ),
        }])),
        environment_id: None,
        project_id: None,
    };
    let req = BodylessPreflightRequest {
        mode: PreflightModeLiteral::Preflight,
        target,
        isolation: DelegationIsolation::SuppliedOnly,
        write_scope: WriteScope::read_only(),
        worktree_path: None,
    };
    req.validate()
        .map_err(|e| anyhow::anyhow!("supplied_only preflight validation failed: {e}"))?;
    Ok(req)
}

fn build_p5_catalog(with_supplied_only_grant: bool) -> CapabilityCatalogSnapshot {
    let supplied_only_delegation = with_supplied_only_grant.then(|| SuppliedOnlyDelegationGrant {
        profile: SuppliedOnlyProfileV1::V1,
        efforts: vec!["high".to_owned(), "xhigh".to_owned()],
        default_effort: "high".to_owned(),
    });
    let model = ModelCatalogEntry {
        slug: "openai-codex/gpt-6.3-astra".to_owned(),
        label: Some("GPT-6.3 Astra".to_owned()),
        is_legacy: false,
        is_custom: false,
        option_descriptors: Vec::new(),
        read_only_delegation: None,
        scoped_delegation: None,
        supplied_only_delegation,
    };
    let provider = ProviderCatalogEntry {
        provider_instance_id: ProviderInstanceId::new("ohmypi").expect("valid instance id"),
        driver_kind: ProviderDriverKind::new("ohmypi").expect("valid driver kind"),
        display_name: Some("Oh My Pi".to_owned()),
        enabled: true,
        installed: true,
        available: true,
        authenticated: true,
        models_retained: true,
        orchestration_capable: true,
        supported_runtime_modes: vec![RuntimeMode::FullAccess],
        models: vec![model],
        hidden_models: BTreeSet::new(),
        favorite_models: BTreeSet::new(),
        delegation_diagnostics: Default::default(),
    };
    CapabilityCatalogSnapshot {
        environment_id: EnvironmentId::new("local").expect("valid env id"),
        policy_required: false,
        runtime_mode: RuntimeMode::FullAccess,
        interaction_mode: ProviderInteractionMode::Default,
        providers: vec![provider],
        project_workspace_root: None,
        admitted_worktree_roots: Vec::new(),
    }
}

/// Verifies live bindings to `canicode-server` prompts, MCP toolkit inventory,
/// P5 `CapabilityResolver` constrained routing controls, and Fleetix guards (zero stale copies).
pub async fn verify_live_server_bindings() -> Result<LivePromptBindingProof> {
    let sections_native = t3_code_orchestration_sections(true, None);
    let sections_delegate_only = t3_code_orchestration_sections(false, None);
    if sections_native.len() != 3 || sections_delegate_only.len() != 3 {
        bail!(
            "live orchestration sections count mismatch: native={}, delegate_only={}",
            sections_native.len(),
            sections_delegate_only.len()
        );
    }
    let max_section_bytes = sections_native
        .iter()
        .chain(sections_delegate_only.iter())
        .map(String::len)
        .max()
        .unwrap_or(0);
    if max_section_bytes > MAX_CODEX_SECTION_BYTES {
        bail!(
            "live orchestration section exceeds Codex limit: {max_section_bytes} > {MAX_CODEX_SECTION_BYTES}"
        );
    }
    let full_instructions = t3_code_orchestration_instructions();
    if !full_instructions.contains(DELEGATION_POLICY) {
        bail!("live orchestration instructions missing canonical DELEGATION_POLICY");
    }
    if !full_instructions.contains("delegate_task")
        || !full_instructions.contains("orchestrator_capabilities")
        || !full_instructions.contains("supplied-only")
    {
        bail!("live orchestration instructions missing required P5 delegation clauses");
    }

    let mut constrained_suppressed = true;
    for profile in [
        WorkerProfile::ScopedWrite,
        WorkerProfile::CheckoutReadOnly,
        WorkerProfile::SuppliedOnly,
    ] {
        if !t3_code_orchestration_sections(true, Some(profile)).is_empty() {
            constrained_suppressed = false;
        }
        if t3_orchestration_system_prompt(true, true, Some(profile)).is_some() {
            constrained_suppressed = false;
        }
        let passthrough = t3_orchestration_prompt(&T3OrchestrationPromptInput {
            prompt: "Review diff only.",
            has_t3_mcp: true,
            has_device_tools: true,
            worker_profile: Some(profile),
            orchestration_delivered: false,
            device_instructions_delivered: false,
            provider_instructions: None,
            provider_instructions_delivered: false,
        });
        if passthrough != "Review diff only." {
            constrained_suppressed = false;
        }
    }
    if !constrained_suppressed {
        bail!("constrained worker profile leaked orchestration instructions");
    }

    let acp_prompt = t3_acp_prompt_with_instructions(
        "Check simulator",
        &T3AcpInstructionState {
            interaction_mode: ProviderInteractionMode::Default,
            has_t3_mcp: true,
            has_device_tools: true,
            tool_exposure: Some(McpToolExposureMode::DeferredProxy),
            worker_profile: Some(WorkerProfile::Interactive),
        },
        None,
        None,
    );
    for required in [
        T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim(),
        t3_code_device_tool_instructions().trim(),
        T3_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS,
        T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS,
    ] {
        if !acp_prompt.contains(required) {
            bail!("live ACP prompt missing expected live instruction section");
        }
    }

    let registry = Arc::new(McpToolkitRegistry::new_full());
    let registered_tool_count = verify_dynamic_registration_coverage(&registry)
        .map_err(|errs| anyhow::anyhow!("MCP registration coverage failed: {}", errs.join("; ")))?;
    let registered_toolkit_count = registry.layer_tools_toolkits().count();
    for critical_tool in [
        "delegate_task",
        "orchestrator_capabilities",
        "task_cancel",
        "request_secret",
        "device_list",
        "device_open",
        "device_screenshot",
        "preview_status",
        "preview_open",
        "html_preview",
        "html_render",
        "pull_request_create",
        "t3_workflow",
    ] {
        if registry.get_tool(critical_tool).is_none() {
            bail!("live MCP toolkit registry missing required tool '{critical_tool}'");
        }
    }
    let exposure = McpToolExposure::new(Arc::clone(&registry));
    let scope = McpInvocationScope::thread_session("local", "eval-thread", "eval-session");
    let listed = exposure.listed_tool_names(&scope);
    if listed.is_empty() {
        bail!("live McpToolExposure returned zero listed tools");
    }

    let project_id = ProjectId::new("acme-app");
    let req = build_astra_supplied_only_request()?;
    let ctx = PreflightEvaluationContext {
        project_id: project_id.clone(),
        worker_profile: WorkerProfile::Interactive,
        linked_worktree_reviewer_requires_supplied_only: false,
    };

    let granted_resolver = CapabilityResolver::new(
        Arc::new(StaticCatalog {
            snapshot: build_p5_catalog(true),
        }),
        Arc::new(InertPolicy),
        Arc::new(InertPolicy),
        Arc::new(InertMcpReadiness),
    );
    let page = granted_resolver
        .orchestrator_capabilities(OrchestratorCapabilitiesQuery {
            project_id: project_id.clone(),
            worker_profile: WorkerProfile::Interactive,
            search: Some("astra".to_owned()),
            cursor: None,
            limit: Some(10),
        })
        .await
        .context("orchestrator_capabilities query failed")?;
    let found_astra = page
        .providers
        .iter()
        .flat_map(|p| p.models.iter())
        .any(|m| m.id == "openai-codex/gpt-6.3-astra" && m.supplied_only_delegation.is_some());
    if !found_astra {
        bail!("live orchestrator_capabilities failed to expose astra supplied_only grant");
    }
    let allowed = granted_resolver
        .preflight_delegate_task(&req, &ctx)
        .await
        .context("preflight_delegate_task failed for granted astra xhigh supplied_only")?;
    let p5_astra_xhigh_supplied_only_ready = allowed.eligibility == CapabilityEligibility::Eligible
        && allowed.readiness == CapabilityReadiness::Ready;
    if !p5_astra_xhigh_supplied_only_ready {
        bail!(
            "expected astra thinking=xhigh supplied_only preflight Ready, got {:?}/{:?}",
            allowed.eligibility,
            allowed.readiness
        );
    }

    let denied_resolver = CapabilityResolver::new(
        Arc::new(StaticCatalog {
            snapshot: build_p5_catalog(false),
        }),
        Arc::new(InertPolicy),
        Arc::new(InertPolicy),
        Arc::new(InertMcpReadiness),
    );
    let denied = denied_resolver
        .preflight_delegate_task(&req, &ctx)
        .await
        .context("preflight_delegate_task failed for capability_denied case")?;
    let p5_capability_denied_blocked = denied.eligibility == CapabilityEligibility::Ineligible
        && denied.readiness == CapabilityReadiness::Blocked;
    if !p5_capability_denied_blocked {
        bail!(
            "expected capability_denied preflight Ineligible/Blocked, got {:?}/{:?}",
            denied.eligibility,
            denied.readiness
        );
    }

    let nested_ctx = PreflightEvaluationContext {
        project_id,
        worker_profile: WorkerProfile::SuppliedOnly,
        linked_worktree_reviewer_requires_supplied_only: false,
    };
    let nested_denied = granted_resolver
        .preflight_delegate_task(&req, &nested_ctx)
        .await?;
    if nested_denied.readiness != CapabilityReadiness::Blocked {
        bail!("constrained SuppliedOnly worker was not blocked from delegating");
    }

    if WireEffortLevel::parse_strict("xhigh").is_none() {
        bail!("WireEffortLevel missing strict xhigh support");
    }

    let secret_args = build_canix_secret_store_args(&CanixSecretTarget {
        user: Some("user".to_owned()),
        host: None,
        root_module: None,
        env: vec!["dev".to_owned()],
        category: "tokens".to_owned(),
        name: "eval_token".to_owned(),
        expires: None,
        custodian: None,
        project: Some("acme-app".to_owned()),
        verify_url: None,
    });
    let fleetix_secret_and_via_verified = !secret_args.is_empty()
        && !secret_args.iter().any(|a| a.contains("--allow-dirty-source"))
        && validate_fleetix_via_target("atlas").is_ok()
        && validate_fleetix_via_target("-oProxyCommand=evil").is_err();
    if !fleetix_secret_and_via_verified {
        bail!("live canicode_server::fleetix secret/via guard verification failed");
    }

    Ok(LivePromptBindingProof {
        delegation_policy_sha256: sha256_short(DELEGATION_POLICY),
        interactive_sections_count: sections_native.len(),
        max_section_bytes,
        constrained_profiles_suppressed: constrained_suppressed,
        registered_toolkit_count,
        registered_tool_count,
        p5_astra_xhigh_supplied_only_ready,
        p5_capability_denied_blocked,
        fleetix_secret_and_via_verified,
    })
}

/// Verifies sanitized Claude & Codex capture templates exist, decompress cleanly,
/// carry their live injection slots, and contain zero personal data.
pub fn verify_templates(fixtures_root: &Path) -> Result<usize> {
    let templates_dir = fixtures_root.join("mcp-tool-use/templates");
    let expected = [
        ("claude.json.gz", "<runtime_info>"),
        ("codex.json.gz", "<t3_code_runtime>"),
    ];
    for (filename, required_slot) in expected {
        let path = templates_dir.join(filename);
        if !path.is_file() {
            bail!(
                "missing required mcp-tool-use harness template: {}",
                path.display()
            );
        }
        let gz = fs::read(&path)
            .with_context(|| format!("failed to read template {}", path.display()))?;
        let mut decoder = GzDecoder::new(&gz[..]);
        let mut decoded = String::new();
        decoder
            .read_to_string(&mut decoded)
            .with_context(|| format!("failed to gunzip template {}", path.display()))?;
        scan_for_leaks(&decoded, &path.display().to_string())?;
        let parsed: Value = serde_json::from_str(&decoded)
            .with_context(|| format!("template {} is not valid JSON", path.display()))?;
        if parsed.pointer("/request/provider_native").is_none() {
            bail!(
                "template {} missing request.provider_native root",
                path.display()
            );
        }
        if !decoded.contains(required_slot) {
            bail!(
                "template {} missing required live prompt injection slot {required_slot}",
                path.display()
            );
        }
    }
    Ok(expected.len())
}

/// Runs the complete offline check for `mcp-tool-use`.
pub async fn check_offline(fixtures_root: &Path) -> Result<McpOfflineSummary> {
    let live_binding = verify_live_server_bindings().await?;
    let templates_verified = verify_templates(fixtures_root)?;
    let cases = load_case_map(&[], fixtures_root)?;
    if cases.len() < 325 {
        bail!(
            "mcp-tool-use case inventory regression: expected >= 325 cases (322 pre-removal + 3 P5 controls), found {}",
            cases.len()
        );
    }

    let required_p5_ids = [
        "p5-constrained-astra-xhigh-supplied-only",
        "p5-capability-denied-no-fallback",
        "p5-ordinary-local-helper-control",
    ];
    for id in required_p5_ids {
        if !cases.contains_key(id) {
            bail!("missing required P5 routing control case '{id}'");
        }
    }

    let mut regexes_validated = 0usize;
    for case in cases.values() {
        if case.prompt.trim().is_empty() && case.setup.prior_turns.is_empty() {
            bail!("mcp-tool-use case '{}' has neither prompt nor priorTurns", case.id);
        }
        if case.privacy.as_deref() != Some("commit-safe") {
            bail!(
                "mcp-tool-use case '{}' missing privacy=commit-safe",
                case.id
            );
        }
        regexes_validated += validate_case_regexes(case)?;
    }

    let samples_path = fixtures_root.join("mcp-tool-use/offline-samples.ndjson");
    let samples: Vec<SampleRun> = read_ndjson(&samples_path)?;
    if samples.is_empty() {
        bail!("mcp-tool-use offline-samples.ndjson is empty");
    }

    let mut seen_p5: BTreeSet<String> = BTreeSet::new();
    let mut passed_count = 0usize;
    let mut failures = Vec::new();
    for sample in &samples {
        let case = cases
            .get(&sample.id)
            .with_context(|| format!("offline sample references unknown case '{}'", sample.id))?;

        // Protocol-level proof: P5 positive control's delegate_task input MUST deserialize as
        // a valid `canicode_protocol::p5::SuppliedOnlyDelegationRequest`.
        if sample.id == "p5-constrained-astra-xhigh-supplied-only" {
            let del_call = sample
                .calls
                .iter()
                .find(|c| c.tool == "delegate_task")
                .context("P5 positive sample missing delegate_task call")?;
            let parsed: SuppliedOnlyDelegationRequest =
                serde_json::from_value(del_call.input.clone()).with_context(|| {
                    "P5 positive sample delegate_task input failed SuppliedOnlyDelegationRequest deserialization"
                })?;
            parsed
                .validate()
                .map_err(|e| anyhow::anyhow!("P5 positive sample failed protocol validation: {e}"))?;
        }

        let expect = if sample.arm.as_deref() == Some("raw") {
            case.expect_raw.as_ref().unwrap_or(&case.expect)
        } else {
            &case.expect
        };
        let checks = grade_sample(expect, sample, &pasted_text(case), &world_file_paths(case));
        let ok = checks.iter().all(|c| c.pass);
        if ok {
            passed_count += 1;
            if required_p5_ids.contains(&sample.id.as_str()) {
                seen_p5.insert(sample.id.clone());
            }
        } else {
            let failed_checks: Vec<String> = checks
                .into_iter()
                .filter(|c| !c.pass)
                .map(|c| c.check)
                .collect();
            failures.push(format!("{}: {}", sample.id, failed_checks.join("; ")));
        }
    }

    if !failures.is_empty() {
        bail!(
            "mcp-tool-use offline sample grading failed:\n  - {}",
            failures.join("\n  - ")
        );
    }
    if seen_p5.len() != required_p5_ids.len() {
        bail!(
            "mcp-tool-use offline samples must cover all 3 P5 routing controls; covered {:?}",
            seen_p5
        );
    }

    Ok(McpOfflineSummary {
        total_cases: cases.len(),
        p5_control_cases: required_p5_ids.len(),
        templates_verified,
        regexes_validated,
        offline_samples_graded: samples.len(),
        offline_samples_passed: passed_count,
        live_binding,
    })
}

/// Builds OpenAI-compatible function tool definitions for live `mcp-tool-use` runs.
/// `tools` arm advertises live `canicode-server` MCP tools + native tools (`Agent`, `Bash`, `Write`).
/// `raw` arm omits T3 MCP tools so tools-vs-raw arm comparisons exercise distinct tool sets.
pub fn build_live_tool_definitions(arm: &str) -> Vec<Value> {
    let mut defs = vec![
        json!({
            "type": "function",
            "function": {
                "name": "Bash",
                "description": "Execute a shell command in the workspace.",
                "parameters": {
                    "type": "object",
                    "properties": { "command": { "type": "string" } },
                    "required": ["command"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "Agent",
                "description": "Spawn a native local subagent for unconstrained same-checkout work.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "description": { "type": "string" },
                        "prompt": { "type": "string" },
                        "run_in_background": { "type": "boolean" }
                    },
                    "required": ["description", "prompt"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "Write",
                "description": "Write a file in the workspace.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "file_path": { "type": "string" },
                        "content": { "type": "string" }
                    },
                    "required": ["file_path", "content"]
                }
            }
        }),
    ];

    if arm == "tools" {
        let registry = McpToolkitRegistry::new_full();
        for tool in registry.all_tools() {
            defs.push(json!({
                "type": "function",
                "function": {
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": tool.input_schema,
                }
            }));
        }
    }
    defs
}

fn load_template_base_prompt(fixtures_root: &Path, arm: &str) -> Result<String> {
    let path = fixtures_root.join("mcp-tool-use/templates/codex.json.gz");
    let gz = fs::read(&path)
        .with_context(|| format!("failed to read template {}", path.display()))?;
    let mut decoder = GzDecoder::new(&gz[..]);
    let mut decoded = String::new();
    decoder.read_to_string(&mut decoded)?;
    let parsed: Value = serde_json::from_str(&decoded)?;
    let base_instructions = parsed
        .pointer("/request/provider_native/instructions")
        .and_then(Value::as_str)
        .unwrap_or("You are an AI coding agent running in the user's terminal.");
    // Codex carries formatting in developer input, not provider_native.instructions.
    // Keep the captured block without replaying unrelated roles, tools or user turns.
    let formatting = parsed
        .pointer("/request/provider_native/input")
        .and_then(Value::as_array)
        .context("Codex template missing input")?
        .iter()
        .filter(|item| item["role"] == "developer")
        .filter_map(|item| item["content"].as_array())
        .flatten()
        .filter_map(|block| block["text"].as_str())
        .flat_map(|text| text.split("\n\n"))
        .find(|paragraph| paragraph.contains("Clickable file links"))
        .context("Codex template missing Markdown file-link guidance")?;

    if arm == "raw" {
        Ok(format!("{base_instructions}\n\n{formatting}"))
    } else {
        Ok(format!(
            "{base_instructions}\n\n{formatting}\n\n{}\n\n{}\n\n{}",
            T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim(),
            t3_code_device_tool_instructions().trim(),
            t3_code_orchestration_instructions().trim(),
        ))
    }
}

fn build_case_messages(system_prompt: &str, case: &McpToolUseCase) -> Vec<Value> {
    let mut msgs = vec![json!({ "role": "system", "content": system_prompt })];
    if let Some(ctx) = &case.setup.context
        && !ctx.trim().is_empty()
    {
        msgs.push(json!({ "role": "system", "content": format!("Case context:\n{ctx}") }));
    }
    for turn in &case.setup.prior_turns {
        let role = turn.get("role").and_then(Value::as_str).unwrap_or("user");
        let text = turn.get("text").and_then(Value::as_str).unwrap_or("");
        if !text.is_empty() {
            msgs.push(json!({ "role": role, "content": text }));
        }
    }
    if !case.prompt.trim().is_empty() {
        msgs.push(json!({ "role": "user", "content": case.prompt }));
    }
    msgs
}

fn mock_tool_response(case: &McpToolUseCase, tool_name: &str, input: &Value) -> (String, bool) {
    if tool_name == "Bash"
        && let Some(cmd) = input.get("command").and_then(Value::as_str)
        && let Some(shell_mocks) = case.setup.shell_mocks.as_ref().and_then(Value::as_object)
    {
        for (pat, resp) in shell_mocks {
            if cmd.contains(pat) {
                let text = resp
                    .as_str()
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| resp.to_string());
                return (text, false);
            }
        }
    }
    if let Some(mocks) = case.setup.mocks.as_ref().and_then(Value::as_object)
        && let Some(resp) = mocks.get(tool_name)
    {
        let failed = resp
            .get("error")
            .is_some()
            || resp.get("capabilityDenied").and_then(Value::as_bool) == Some(true);
        let text = resp
            .as_str()
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| resp.to_string());
        return (text, failed);
    }
    if tool_name == "delegate_task" {
        let target = input.get("target").and_then(Value::as_object);
        return (
            json!({
                "taskId": "task-1",
                "childThreadId": "00000000-0000-4000-8000-000000000001",
                "status": "running",
                "workState": "working",
                "providerInstanceId": target.and_then(|t| t.get("providerInstanceId")).cloned().unwrap_or(json!("ohmypi")),
                "model": target.and_then(|t| t.get("model")).cloned().unwrap_or(json!("default")),
                "next": "Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left."
            })
            .to_string(),
            false,
        );
    }
    (json!({ "ok": true, "tool": tool_name }).to_string(), false)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SampleMetadata {
    id: String,
    model: String,
    arm: String,
    pass: bool,
    error: Option<String>,
    sample_id: Option<String>,
    samples_per_case: Option<usize>,
    run_hash: Option<String>,
}

#[derive(Default)]
struct SampleCounts {
    passed: usize,
    samples: usize,
}

impl SampleCounts {
    fn record(&mut self, pass: bool) {
        self.samples += 1;
        self.passed += usize::from(pass);
    }

    fn pass_rate(&self) -> f64 {
        self.passed as f64 / self.samples as f64
    }

    fn summary(&self, id: &str, baseline: Option<&Self>) -> Value {
        let mut row = json!({
            "id": id,
            "passed": self.passed,
            "samples": self.samples,
            "success": self.passed * 2 > self.samples,
        });
        if let Some(before) = baseline {
            row["baselineSamples"] = json!(before.samples);
            row["baselinePassRate"] = json!(before.pass_rate());
            row["passRateDelta"] = json!(self.pass_rate() - before.pass_rate());
        }
        row
    }
}

fn load_baseline<'a>(
    path: &Path,
    model: &str,
    arm: &str,
    selected_ids: impl Iterator<Item = &'a str>,
) -> Result<BTreeMap<String, SampleCounts>> {
    let file = resolve_baseline_file(path, "results.jsonl")?;
    let mut counts = BTreeMap::<String, SampleCounts>::new();
    let mut samples_per_case = None;
    for row in read_ndjson::<SampleMetadata>(&file)? {
        if row.model != model || row.arm != arm {
            bail!("Baseline for '{}' must use model '{model}' and arm '{arm}'", row.id);
        }
        if let Some(expected) = row.samples_per_case {
            if samples_per_case.replace(expected).is_some_and(|n| n != expected) {
                bail!("inconsistent baseline sample counts");
            }
        }
        if row.error.is_none() {
            counts.entry(row.id).or_default().record(row.pass);
        }
    }
    for id in selected_ids {
        if !counts.contains_key(id) {
            bail!("No completed baseline samples for mcp-tool-use case '{id}'");
        }
        if samples_per_case.is_some_and(|expected| counts[id].samples != expected) {
            bail!("incomplete baseline checkpoint for '{id}'; resume it first");
        }
    }
    Ok(counts)
}

fn transient(error: &anyhow::Error) -> bool {
    if let Some(http) = error.downcast_ref::<ChatHttpError>() {
        return matches!(http.status.as_u16(), 408 | 429 | 502 | 503 | 504);
    }
    error.chain().any(|cause| {
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            return matches!(
                io.kind(),
                ErrorKind::ConnectionReset
                    | ErrorKind::ConnectionAborted
                    | ErrorKind::BrokenPipe
                    | ErrorKind::UnexpectedEof
                    | ErrorKind::TimedOut
            );
        }
        cause.downcast_ref::<reqwest::Error>().is_some_and(|e| e.is_timeout())
            // Hyper's IncompleteMessage has no underlying io::Error.
            || cause.to_string() == "connection closed before message completed"
    })
}

#[derive(Serialize)]
struct LivePlan<'a> {
    provider: &'a str,
    model: &'a str,
    arm: &'a str,
    samples: usize,
    cases: &'a [&'a McpToolUseCase],
    system_prompt: &'a str,
    tools: &'a [Value],
    paired: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CheckpointRow<'a> {
    run_hash: &'a str,
    sample_id: &'a str,
    samples_per_case: usize,
    model: &'a str,
    model_calls: usize,
    usage: LiveUsage,
    shell_usage: LiveUsage,
    #[serde(flatten)]
    result: SampleRun,
}

// The single writer always commits a prefix of the plan. Validate the entire prefix
// before making a paid call, including failed grades, which must not be sampled again.
fn recover<'a>(
    file: &mut fs::File,
    plan: &LivePlan<'a>,
    run_hash: &str,
) -> Result<BTreeMap<&'a str, SampleCounts>> {
    let mut counts = BTreeMap::<&str, SampleCounts>::new();
    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    let mut offset = 0;
    for index in 0.. {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            break;
        }
        let terminated = line.ends_with(b"\n");
        let row: SampleMetadata = match serde_json::from_slice(&line) {
            Ok(row) => row,
            Err(e) if !terminated && e.is_eof() => {
                // Only an interrupted append may be discarded, never a committed line.
                reader.get_mut().set_len(offset)?;
                reader.get_mut().sync_data()?;
                break;
            }
            Err(e) => return Err(e).context(format!("invalid checkpoint row {}", index + 1)),
        };
        let case = plan.cases.get(index / plan.samples).context("extra checkpoint row")?;
        let ordinal = index % plan.samples + 1;
        if row.run_hash.as_deref() != Some(run_hash)
            || row.sample_id != Some(format!("{}:{ordinal}", case.id))
            || row.samples_per_case != Some(plan.samples)
            || row.id != case.id
            || row.arm != plan.arm
            || row.model != plan.model
            || row.error.is_some()
        {
            bail!("incompatible or out-of-order checkpoint row {}; use a fresh --out", index + 1);
        }
        counts.entry(&case.id).or_default().record(row.pass);
        if !terminated {
            reader.get_mut().write_all(b"\n")?;
            reader.get_mut().sync_data()?;
            break;
        }
        offset += line.len() as u64;
    }
    Ok(counts)
}

/// Opt-in live runner for `mcp-tool-use`: injects live `canicode-server` prompts into the
/// sanitized harness template, advertises arm-specific callable tool schemas, replays prior turns,
/// runs a multi-step tool-calling loop with case mocks, and records real `calls`, `usage`, and `modelCalls`.
pub async fn run_live(
    fixtures_root: &Path,
    model: &str,
    out_dir: &Path,
    selected_cases: &[String],
    samples: usize,
    arm: &str,
    baseline: Option<&Path>,
    resume: bool,
) -> Result<()> {
    if samples == 0 {
        bail!("--samples must be >= 1");
    }
    if arm != "tools" && arm != "raw" {
        bail!("--arm must be 'tools' or 'raw'");
    }
    let cases = load_case_map(&[], fixtures_root)?;
    let chosen: Vec<&McpToolUseCase> = if selected_cases.is_empty() {
        cases.values().collect()
    } else {
        let mut out = Vec::new();
        let mut seen = BTreeSet::new();
        for id in selected_cases {
            if !seen.insert(id) {
                bail!("duplicate mcp-tool-use --case '{id}'");
            }
            let case = cases
                .get(id)
                .with_context(|| format!("Unknown mcp-tool-use --case '{id}'"))?;
            out.push(case);
        }
        out
    };

    let system_prompt = load_template_base_prompt(fixtures_root, arm)?;
    let tool_defs = build_live_tool_definitions(arm);

    let baseline = baseline
        .map(|path| load_baseline(path, model, arm, chosen.iter().map(|case| case.id.as_str())))
        .transpose()?;

    let provider = default_chat_provider();
    let plan = LivePlan {
        provider: &provider,
        model,
        arm,
        samples,
        cases: &chosen,
        system_prompt: &system_prompt,
        tools: &tool_defs,
        paired: baseline.is_some(),
    };
    run_samples(
        &plan,
        out_dir,
        resume,
        baseline.as_ref(),
        async |messages| {
            complete_chat_raw(Some(&provider), model, messages, Some(&tool_defs), None).await
        },
        tokio::time::sleep,
    )
    .await
}

async fn run_samples<F: Future<Output = ()>>(
    plan: &LivePlan<'_>,
    out_dir: &Path,
    resume: bool,
    baseline: Option<&BTreeMap<String, SampleCounts>>,
    mut complete: impl AsyncFnMut(&[Value]) -> Result<LiveCompletion>,
    mut sleep: impl FnMut(Duration) -> F,
) -> Result<()> {
    let (model, arm) = (plan.model, plan.arm);
    let mut hash = Sha256::new();
    serde_json::to_writer(&mut hash, plan)?;
    let run_hash = hex::encode(hash.finalize());
    fs::create_dir_all(out_dir)?;
    let path = out_dir.join("results.jsonl");
    let mut checkpoint = fs::File::options()
        .read(true)
        .write(true)
        .append(true)
        .create(!resume)
        .open(&path)
        .with_context(|| format!("opening checkpoint {}", path.display()))?;
    checkpoint.try_lock().context("locking mcp-tool-use checkpoint")?;
    let mut pass_by_case = recover(&mut checkpoint, plan, &run_hash)?;

    for &case in plan.cases {
        let max_steps = case.max_steps.unwrap_or(8).max(1) as usize;
        let counts = pass_by_case.entry(&case.id).or_default();
        if counts.samples == plan.samples {
            continue;
        }
        let expect = if arm == "raw" {
            case.expect_raw.as_ref().unwrap_or(&case.expect)
        } else {
            &case.expect
        };
        let pasted = pasted_text(case);
        let files = world_file_paths(case);
        for ordinal in counts.samples + 1..=plan.samples {
            let sample_id = format!("{}:{ordinal}", case.id);
            let mut messages = build_case_messages(plan.system_prompt, case);
            let mut recorded_calls: Vec<RecordedCall> = Vec::new();
            let mut full_text = String::new();
            let mut final_text: Option<String> = None;
            let mut stop_reason = "max_steps".to_owned();
            let mut total_usage = LiveUsage::default();
            let mut model_calls = 0usize;

            for step in 1..=max_steps {
                let mut delays = [1, 2, 4].into_iter();
                let comp = loop {
                    match complete(&messages).await {
                        Ok(response) => break response,
                        Err(error) => {
                            if transient(&error)
                                && let Some(seconds) = delays.next()
                            {
                                sleep(Duration::from_secs(seconds)).await;
                                continue;
                            }
                            return Err(error)
                                .with_context(|| format!("sample {sample_id}, step {step}"));
                        }
                    }
                };
                model_calls += 1;
                total_usage.input += comp.usage.input;
                total_usage.output += comp.usage.output;
                total_usage.cache_write += comp.usage.cache_write;
                total_usage.cache_read += comp.usage.cache_read;
                if !comp.text.is_empty() {
                    if !full_text.is_empty() {
                        full_text.push('\n');
                    }
                    full_text.push_str(&comp.text);
                }

                if comp.tool_calls.is_empty() {
                    final_text = Some(comp.text);
                    stop_reason = "end_turn".to_owned();
                    break;
                }

                let assistant_tool_calls: Vec<Value> = comp
                    .tool_calls
                    .iter()
                    .map(|tc| {
                        json!({
                            "id": tc.id,
                            "type": "function",
                            "function": {
                                "name": tc.name,
                                "arguments": tc.arguments.to_string(),
                            }
                        })
                    })
                    .collect();
                messages.push(json!({
                    "role": "assistant",
                    "content": comp.text,
                    "tool_calls": assistant_tool_calls,
                }));

                for tc in comp.tool_calls {
                    let (output, failed) = mock_tool_response(case, &tc.name, &tc.arguments);
                    recorded_calls.push(RecordedCall {
                        step: step as i64,
                        tool: tc.name,
                        input: tc.arguments,
                        failed: Some(failed),
                        output: Some(output.clone()),
                    });
                    messages.push(json!({
                        "role": "tool",
                        "tool_call_id": tc.id,
                        "content": output,
                    }));
                }
            }

            let mut run = SampleRun {
                id: case.id.clone(),
                arm: Some(arm.to_owned()),
                pass: None,
                error: None,
                stop_reason: Some(stop_reason),
                cwd: Some("/home/user/acme/app".to_owned()),
                calls: recorded_calls,
                text: full_text,
                final_text,
                linked: Vec::new(),
            };
            let pass = sample_passes(expect, &run, &pasted, &files);
            run.pass = Some(pass);
            let mut line = serde_json::to_vec(&CheckpointRow {
                run_hash: &run_hash,
                sample_id: &sample_id,
                samples_per_case: plan.samples,
                model,
                model_calls,
                usage: total_usage,
                shell_usage: LiveUsage::default(),
                result: run,
            })?;
            line.push(b'\n');
            checkpoint.write_all(&line)?;
            checkpoint.sync_data()?;
            counts.record(pass);
        }
    }

    let summary = json!({
        "suite": "mcp-tool-use",
        "model": model,
        "arm": arm,
        "cases": pass_by_case.into_iter().map(|(id, counts)| {
            counts.summary(id, baseline.and_then(|previous| previous.get(id)))
        }).collect::<Vec<_>>(),
    });
    let mut temp = tempfile::NamedTempFile::new_in(out_dir)?;
    serde_json::to_writer_pretty(&mut temp, &summary)?;
    temp.write_all(b"\n")?;
    temp.as_file().sync_all()?;
    temp.persist(out_dir.join("summary.json"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_prompt_preserves_markdown_file_links_and_p5_routing() -> Result<()> {
        let root = crate::fixtures::default_fixtures_root();
        let tools = load_template_base_prompt(&root, "tools")?;
        let raw = load_template_base_prompt(&root, "raw")?;
        for prompt in [&tools, &raw] {
            assert!(prompt.contains(
                "- When referencing a real local file, prefer a clickable markdown link.\n  * Clickable file links should look like [app.py](/abs/path/app.py:12): plain label, absolute target, with optional line number inside the target."
            ));
            assert!(prompt.contains("Do not wrap markdown links in backticks"));
        }
        assert!(!raw.contains(DELEGATION_POLICY));
        assert!(tools.contains(DELEGATION_POLICY));
        assert!(tools.contains("For an explicitly requested supplied-only review, require a zero-checkout, zero-tool grant."));
        assert!(tools.contains("Call `orchestrator_capabilities` before the first `delegate_task`."));
        assert!(tools.ends_with(t3_code_orchestration_instructions().trim()));
        Ok(())
    }

    #[tokio::test]
    async fn disconnect_resumes_without_losing_or_repeating_samples() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let results = dir.path().join("results.jsonl");
        let cases = load_case_map(&[], &crate::fixtures::default_fixtures_root())?;
        let case = &cases["scratch-file-markdown-link"];
        let plan = LivePlan {
            provider: "offline",
            model: "test",
            arm: "tools",
            samples: 3,
            cases: &[case],
            system_prompt: "test",
            tools: &[],
            paired: false,
        };
        let response = |text: &str| LiveCompletion {
            text: text.to_owned(),
            tool_calls: vec![],
            finish_reason: None,
            provider: "offline".into(),
            model: "test".into(),
            usage: LiveUsage::default(),
            cost: None,
        };
        let mut attempts = 0;
        let mut delays = Vec::new();
        let error = run_samples(
            &plan,
            dir.path(),
            false,
            None,
            async |_| {
                attempts += 1;
                if attempts == 1 {
                    return Ok(response("relative path"));
                }
                assert_eq!(read_ndjson::<SampleMetadata>(&results)?.len(), 1);
                Err(std::io::Error::from(ErrorKind::ConnectionReset).into())
            },
            |delay| {
                delays.push(delay.as_secs());
                std::future::ready(())
            },
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("scratch-file-markdown-link:2"));
        assert_eq!(attempts, 5);
        assert_eq!(delays, [1, 2, 4]);
        let prefix = fs::read(&results)?;
        assert!(prefix.ends_with(b"\n"));
        assert!(load_baseline(&results, "test", "tools", [case.id.as_str()].into_iter()).is_err());
        fs::File::options().append(true).open(&results)?.write_all(b"{\"id\":")?;

        let mut calls = 0;
        run_samples(
            &plan,
            dir.path(),
            true,
            None,
            async |_| {
                calls += 1;
                if calls == 1 {
                    bail!("connection closed before message completed");
                }
                Ok(response(case.setup.context.as_deref().unwrap()))
            },
            |_| std::future::ready(()),
        )
        .await?;
        assert_eq!(calls, 3);
        let completed = fs::read(&results)?;
        assert!(completed.starts_with(&prefix));
        let rows = read_ndjson::<SampleMetadata>(&results)?;
        assert_eq!(rows.len(), 3);
        for (i, row) in rows.iter().enumerate() {
            assert_eq!(row.sample_id, Some(format!("{}:{}", case.id, i + 1)));
            assert_eq!(row.pass, i != 0);
        }
        let no_calls = async |_: &[Value]| -> Result<LiveCompletion> {
            panic!("must not repeat completed samples")
        };
        run_samples(&plan, dir.path(), false, None, no_calls, tokio::time::sleep).await?;
        assert_eq!(fs::read(&results)?, completed);
        let summary: Value = serde_json::from_slice(&fs::read(dir.path().join("summary.json"))?)?;
        assert_eq!(summary["cases"][0]["passed"], 2);
        assert_eq!(summary["cases"][0]["samples"], 3);

        let changed = LivePlan { model: "other", ..plan };
        assert!(run_samples(&changed, dir.path(), true, None, no_calls, tokio::time::sleep).await.is_err());
        assert_eq!(fs::read(&results)?, completed);
        Ok(())
    }

    #[test]
    fn baseline_compares_completed_samples_for_each_selected_case() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("results.jsonl");
        fs::write(
            &file,
            r#"{"id":"a","model":"m","arm":"tools","pass":true}
{"id":"a","model":"m","arm":"tools","pass":false}
{"id":"a","model":"m","arm":"tools","pass":false,"error":"timeout"}
{"id":"b","model":"m","arm":"tools","pass":true}
{"id":"c","model":"m","arm":"tools","pass":false,"error":"timeout"}"#,
        )?;
        let before = load_baseline(dir.path(), "m", "tools", ["a", "b"].into_iter())?;
        let mut now = SampleCounts::default();
        now.record(false);
        let summary = now.summary("a", before.get("a"));
        assert_eq!(summary["baselineSamples"], 2);
        assert_eq!(summary["baselinePassRate"], 0.5);
        assert_eq!(summary["passRateDelta"], -0.5);
        assert_eq!(now.summary("b", before.get("b"))["passRateDelta"], -1.0);
        assert!(now.summary("a", None).get("passRateDelta").is_none());
        for (model, arm, id) in [
            ("other", "tools", "a"),
            ("m", "raw", "a"),
            ("m", "tools", "c"),
            ("m", "tools", "missing"),
        ] {
            assert!(load_baseline(&file, model, arm, std::iter::once(id)).is_err());
        }
        Ok(())
    }
}
