//! Generate raw schema records and TypeScript for scripts/check_contract_drift.py.
use canicode_native::contracts::canicode_policy::*;
use schemars::{generate::SchemaSettings, JsonSchema};
use serde_json::json;
use std::{error::Error, fs, path::Path};
use ts_rs::{Config, TS};

fn emit<T: JsonSchema + TS + 'static>(out: &Path, cfg: &Config, module: &str, name: &str, root: bool) -> Result<(), Box<dyn Error>> {
    let generator = SchemaSettings::draft2020_12().for_deserialize().into_generator();
    let schema = generator.into_root_schema_for::<T>();
    let value = json!({
        "module": module,
        "public_name": name,
        "rust_schema_name": T::schema_name(),
        "root": root,
        "schema": schema
    });
    fs::write(out.join("raw").join(format!("{module}--{name}.json")), serde_json::to_vec_pretty(&value)?)?;
    T::export_all(cfg)?;
    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    let out = std::env::var("CANICODE_CONTRACT_OUTPUT")?;
    let out = Path::new(&out);
    if out.exists() && fs::read_dir(out)?.next().is_some() {
        return Err("export directory must be empty".into());
    }
    fs::create_dir_all(out.join("raw"))?;
    fs::create_dir_all(out.join("bindings"))?;
    // Wire counters/timestamps require the host's safe-integer boundary check.
    // Monetary values remain checked decimal strings rather than JS numbers.
    let cfg = Config::new()
        .with_out_dir(out.join("bindings"))
        .with_import_extension(Some("ts"))
        .with_large_int("number");
    macro_rules! reg {
        ($module:literal, $name:literal, $ty:ty) => { emit::<$ty>(out, &cfg, $module, $name, false)? };
        ($module:literal, $name:literal, $ty:ty, root) => { emit::<$ty>(out, &cfg, $module, $name, true)? };
    }
    reg!("common", "SchemaVersion", SchemaVersion);
    reg!("common", "Role", Role);
    reg!("common", "TierClass", TierClass);
    reg!("common", "EffortLevel", EffortLevel);
    reg!("common", "WorkerStatus", WorkerStatus);
    reg!("common", "EvidenceRef", EvidenceRef);
    reg!("common", "NonEmptyEvidenceRefs", NonEmptyEvidenceRefs, root);
    reg!("common", "ArtifactReference", ArtifactReference);
    reg!("common", "CommandSpec", CommandSpec);
    reg!("common", "Blocker", Blocker);
    reg!("capability", "CapabilityProfile", CapabilityProfile, root);
    reg!("capability", "EffortAuthorizationGrant", EffortAuthorizationGrant);
    reg!("capability", "GateStatus", GateStatus);
    reg!("capability", "GateKind", GateKind);
    reg!("capability", "PendingGate", PendingGate);
    reg!("delegation", "TargetRequest", TargetRequest);
    reg!("delegation", "Isolation", Isolation);
    reg!("delegation", "WriteScope", WriteScope);
    reg!("delegation", "WakePolicy", WakePolicy);
    reg!("delegation", "TaskBrief", TaskBrief);
    reg!("delegation", "DelegationChild", DelegationChild);
    reg!("delegation", "DelegateRequest", DelegateRequest, root);
    reg!("checks", "CheckStatus", CheckStatus);
    reg!("checks", "VerificationResult", VerificationResult, root);
    reg!("checks", "WorkerResult", WorkerResult);
    reg!("checks", "ReviewRequest", ReviewRequest);
    reg!("usage", "UsdMicros", UsdMicros);
    reg!("usage", "CostEstimate", CostEstimate);
    reg!("usage", "UsageTelemetry", UsageTelemetry);
    reg!("usage", "UsageRecord", UsageRecord, root);
    reg!("checkpoint", "SemanticCheckpoint", SemanticCheckpoint);
    reg!("checkpoint", "CheckpointRecord", CheckpointRecord, root);
    reg!("plugin-hooks", "HookContext", HookContext);
    reg!("plugin-hooks", "DelegateHookDecision", HookDecision<DelegateRequest>);
    reg!("plugin-hooks", "FollowUpAction", FollowUpAction);
    reg!("plugin-hooks", "SettleDecision", SettleDecision);
    reg!("plugin-hooks", "ThreadSnapshot", ThreadSnapshot);
    reg!("plugin-hooks", "HookError", HookError);
    reg!("plugin-hooks", "RpcVersion", RpcVersion);
    reg!("plugin-hooks", "HookMethod", HookMethod);
    reg!("plugin-hooks", "BeforeDelegateParams", BeforeDelegateParams);
    reg!("plugin-hooks", "TurnCompletedParams", TurnCompletedParams);
    reg!("plugin-hooks", "VerificationParams", VerificationParams);
    reg!("plugin-hooks", "SettleParams", SettleParams);
    reg!("plugin-hooks", "HookRpcRequest", HookRpcRequest, root);
    reg!("plugin-hooks", "RpcErrorBody", RpcErrorBody);
    reg!("plugin-hooks", "RpcErrorId", RpcErrorId);
    reg!("plugin-hooks", "RpcFailure", RpcFailure);
    reg!("plugin-hooks", "HookRpcSuccess", HookRpcSuccess);
    reg!("policy-pack", "ConfigRefs", ConfigRefs);
    reg!("policy-pack", "PromptRefs", PromptRefs);
    reg!("policy-pack", "PackImplementation", PackImplementation);
    reg!("policy-pack", "PolicyPackManifest", PolicyPackManifest, root);
    reg!("rules", "Predicate", Predicate);
    reg!("rules", "RulePatch", RulePatch);
    reg!("rules", "RuleEffect", RuleEffect);
    reg!("rules", "DeclarativeRule", DeclarativeRule);
    reg!("rules", "RuleSet", RuleSet, root);
    reg!("conformance-case", "ExpectedDecision", ExpectedDecision);
    reg!("conformance-case", "ExpectedCaseOutcome", ExpectedCaseOutcome);
    reg!("conformance-case", "ConformanceCase", ConformanceCase, root);
    Ok(())
}
