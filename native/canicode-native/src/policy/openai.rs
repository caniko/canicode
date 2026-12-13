//! Compiled pack. No provider binding or price is a core capability.
use super::pack_settings::*;
use crate::contracts::canicode_policy::*;
use anyhow::{Result, ensure, bail, Context};
use serde::{Deserialize, Serialize};
use serde_json::{Value,json};
use sha2::{Digest,Sha256};
use std::{collections::BTreeMap, fs, path::Path, sync::OnceLock};

pub mod economics;
pub mod iteration;
pub mod review;
use economics::Forecast;

pub struct Pack {
    pub manifest: PolicyPackManifest,
    pub snapshot: String,
    pub document: PackPolicyDocument,
    pub capabilities: PackCapabilityCatalog,
    pub rates: RateCatalog,
    pub prompts: BTreeMap<String,String>,
}

fn resource(root:&Path, name:&str)->Result<Vec<u8>> {
    let path=root.join(name);
    let meta=path.symlink_metadata()?;
    ensure!(meta.is_file() && meta.len()<=512*1024 && path.canonicalize()?==path,"invalid pack resource: {name}");
    Ok(fs::read(path)?)
}

impl Pack {
    pub fn load(root:&Path)->Result<Self> {
        let root=root.canonicalize()?;
        let raw=resource(&root,"manifest.json")?;
        let manifest:PolicyPackManifest=serde_json::from_slice(&raw)?;
        use HookMethod::*;
        ensure!(manifest.pack_id=="openai-astra-sol" && !manifest.pack_version.is_empty() && matches!(&manifest.implementation,PackImplementation::Compiled{entry} if entry=="policy-openai"),"unsupported implementation");
        ensure!(manifest.required_hooks.len()==4 && [BeforeDelegateTask,OnTurnCompleted,OnVerificationResult,BeforeThreadSettle].iter().all(|h|manifest.required_hooks.contains(h)),"missing hook");
        ensure!(manifest.file_digests.len()==8,"unbound resources");
        let read=|name:&str, expected:&str| ->Result<Vec<u8>> {
            ensure!(name==expected,"invalid pack path");
            let data=resource(&root,name)?;
            ensure!(manifest.file_digests.get(name)==Some(&format!("{:x}",Sha256::digest(&data))),"pack digest mismatch: {name}");
            Ok(data)
        };
        let c=&manifest.config_refs;
        let document:PackPolicyDocument=serde_json::from_slice(&read(&c.policy,"policy.json")?)?;
        let capabilities:PackCapabilityCatalog=serde_json::from_slice(&read(&c.capabilities,"capabilities.json")?)?;
        let rates:RateCatalog=serde_json::from_slice(&read(&c.rates,"rates.json")?)?;
        let mut prompts=BTreeMap::new();
        for (role,path) in serde_json::from_value::<BTreeMap<String,String>>(json!(manifest.prompt_refs))? {
            let prompt=String::from_utf8(read(&path,&format!("prompts/{role}.md"))?)?;
            ensure!(!prompt.trim().is_empty(),"empty prompt");
            prompts.insert(role,prompt);
        }
        let pack=Self{manifest,snapshot:format!("{:x}",Sha256::digest(raw)),document,capabilities,rates,prompts};
        pack.validate()?;
        Ok(pack)
    }

    pub fn validate(&self)->Result<()> {
        let s=&self.document.settings;
        let c=&self.capabilities;
        let r=&self.rates;
        ensure!(self.document.schema_version=="1.1" && c.schema_version=="1.1" && r.schema_version=="1.1" && self.document.rules.len()<=128,"incompatible policy");
        ensure!(s.commissioning_required && s.default_route=="primary" && s.default_effort==EffortLevel::Medium && !s.allowed_tier_classes.contains(&TierClass::Accelerated) && s.delegation.max_coordinator_layers<=1 && (1..=4).contains(&s.delegation.max_active_leaves) && !s.delegation.unregistered_spawns_allowed && s.recovery.max_transient_retries_per_operation<=1 && !s.recovery.model_idempotency_boolean_authorizes,"unsafe policy");
        let limits=&s.context;
        ensure!(limits.input_hard_tokens<=272000 && limits.input_soft_tokens>0 && limits.output_reserve_tokens>0 && limits.checkpoint_reserve_tokens>0 && limits.input_soft_tokens.saturating_add(limits.output_reserve_tokens).saturating_add(limits.checkpoint_reserve_tokens)<=limits.input_hard_tokens,"unsafe headroom");
        let phase=&s.phase;
        ensure!(phase.soft_turns>0 && phase.soft_turns<phase.hard_turns && phase.hard_turns<=35 && phase.soft_active_seconds>0 && phase.soft_active_seconds<phase.hard_active_seconds && phase.hard_active_seconds<=3600 && phase.exclude_queue_and_approval_wait,"unsafe phase");
        ensure!(s.review.route=="primary" && s.review.effort==EffortLevel::High && s.review.same_model_second_pass && !s.review.external_gate_substitutable && s.review.max_review_passes==1 && s.routing.budget_repair_passes==0 && s.routing.unknown_economics_route=="primary" && s.routing.explicit_ineligible_action=="deny" && s.routing.capability_failure_action=="deny","unsafe routing");
        ensure!(s.optimization.default_effort == EffortLevel::High && s.optimization.plateau_effort == EffortLevel::High
            && s.premium_efforts_requiring_grant.is_empty() && matches!(s.allowed_execution_modes.as_slice(), [ExecutionModeBinding::Standard])
            && s.allowed_tier_classes == [TierClass::Standard], "unsupported effort or mode");
        let b = self.binding("primary")?;
        ensure!(c.routes.len() == 1 && b.provider == "openai-codex" && b.provider_model_id == "gpt-6.3-astra"
            && b.display_model_id == "openai-codex/gpt-6.3-astra" && b.allowed_tier_classes == [TierClass::Standard]
            && b.allowed_efforts == [EffortLevel::Medium, EffortLevel::High] && b.requires_grant.is_empty()
            && !b.persistent_verified && !b.batch_verified && b.discounted_background_windows.is_empty(), "invalid route");
        ensure!(r.currency=="USD" && r.unit=="USD per 1000000 tokens" && !r.rate_card_id.trim().is_empty(),"invalid rate unit");
        for entry in &r.entries {
            self.binding(&entry.route_id)?;
            for price in [&entry.uncached_input,&entry.cached_input,&entry.cache_write_30m,&entry.cache_write_12h,&entry.output].into_iter().flatten(){
                ensure!(economics::decimal(price).is_some(),"invalid rate");
            }
        }
        if s.enabled {
            ensure!(c.account_verified && c.production_ready && [&c.observed_at,&c.canicode_commit,&c.adapter_version].iter().all(|v|v.as_deref().is_some_and(|s|!s.trim().is_empty())) && s.objective_budget_usd_micros.as_ref().is_some_and(|v|v.value()>0),"not commissioned");
        }
        Ok(())
    }

    pub fn binding(&self,id:&str)->Result<&RouteBinding> {
        self.capabilities.routes.iter().find(|r|r.route_id==id).context("unknown route")
    }

    pub fn supports(&self,b:&RouteBinding,mode:&ExecutionModeBinding)->bool {
        self.document.settings.enabled && b.route_id == "primary" && matches!(mode, ExecutionModeBinding::Standard)
            && matches!(b.account_available, ObservationStatus::Supported)
            && matches!(b.exact_input_count, ObservationStatus::Supported)
    }

    pub fn route(&self,req:&RouteRequest)->Result<Plan,&'static str> {
        let binding = self.binding("primary").map_err(|_| "INVALID_PACK")?;
        if req.model.as_ref().is_some_and(|m| m != &binding.display_model_id && m != &binding.provider_model_id) {
            return Err("UNKNOWN_MODEL");
        }
        if req.grant || !self.supports(binding, &req.mode) || !binding.allowed_roles.contains(&req.role)
            || !binding.allowed_efforts.contains(&req.effort) {
            return Err("CAPABILITY_UNSUPPORTED");
        }
        if req.role == Role::Reviewer && (req.effort != EffortLevel::High || !req.isolated_read_only) {
            return Err("INVALID_REVIEWER");
        }
        if req.effort == EffortLevel::High {
            let evidence = req.justification.as_ref().ok_or("TASK_EVIDENCE_REQUIRED")?;
            if !review::assess(evidence).is_ok_and(|material| material) {
                return Err("TASK_EVIDENCE_REQUIRED");
            }
        }
        Ok(Plan { driver:"ohmypi", route:binding.route_id.clone(), model:binding.display_model_id.clone(), inspection:false, prediction:None })
    }

    pub fn classify(&self,state:&Value,input:&Value)->Result<&'static str,&'static str>{
        let nonempty=|v:&Value|v.as_str().is_some_and(|s|!s.trim().is_empty());
        if !["active_task_id","work_item_id","logical_operation_id"].iter().all(|k|nonempty(&state[*k])) {return Err("STALE_OWNER")}
        let primary = self.binding("primary").map_err(|_| "INVALID_PACK")?;
        if state["model"] != primary.display_model_id && state["model"] != primary.provider_model_id {
            return Err("MODEL_NOT_ADMITTED");
        }
        if input["failure_class"]=="infra_transient" {
            if state["transient_retries_used"]!=0 {return Err("RETRY_EXHAUSTED")}
            let proof=&state["replay_evidence"];
            return if nonempty(&proof["adapter_id"]) && nonempty(&proof["evidence_ref"]) && proof["kind"]=="verified_no_effect" && state["mutation_uncertain"]==false {Ok("TRANSIENT_RETRY")} else {Err("RECONCILIATION_REQUIRED")};
        }
        if state["mutation_uncertain"]==true {return Err("RECONCILIATION_REQUIRED")}
        if input["requested_replacement_model"] != primary.display_model_id || !state["prior_replacement_task_id"].is_null() || input["replaces"]!=state["active_task_id"] {return Err("REPLACEMENT_DENIED")}
        if matches!(input["failure_class"].as_str(),Some("logic_failure"|"new_verification_failure")) && input["baseline_passed"]==true && input["candidate_failed"]==true && nonempty(&input["diff_ref"]) && nonempty(&input["log_ref"]) {Ok("REPLACE_WITH_PRIMARY")}else{Err("INSUFFICIENT_EVIDENCE")}
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RouteRequest {
    pub model:Option<String>,pub role:Role,pub effort:EffortLevel,pub mode:ExecutionModeBinding,
    pub grant:bool,pub isolated_read_only:bool,pub forecast:Option<Forecast>,
    pub justification: Option<review::Review>,
}
#[derive(Serialize,Debug)]
pub struct Plan {pub driver:&'static str,pub route:String,pub model:String,pub inspection:bool,pub prediction:Option<economics::Comparison>}

// A server restart is an explicit pack boundary. No task observes a partially reloaded manifest.
pub fn active()->Result<&'static Pack>{
    static PACK:OnceLock<Pack>=OnceLock::new();
    if let Some(pack)=PACK.get(){return Ok(pack)}
    let root=std::env::var_os("CANICODE_POLICY_PACK").context("pack not configured")?;
    let pack=Pack::load(Path::new(&root))?;
    ensure!(pack.document.settings.enabled,"pack disabled");
    let _=PACK.set(pack);
    PACK.get().context("missing snapshot")
}

pub fn evaluate(request:Value)->Result<Value>{
    let pack=active()?;
    let input=&request["input"];
    let state=&request["state"];
    let result=match request["operation"].as_str(){
        Some("route")=>{
            let req:RouteRequest=serde_json::from_value(input.clone())?;
            match pack.route(&req){
                Ok(plan)=>json!({"plan":plan,"prompt":pack.prompts.get(json!(req.role).as_str().context("role")?)}),
                Err(code)=>json!({"deny":code}),
            }
        },
        Some("classify_failure")=>match pack.classify(state,input){Ok(code)=>json!({"action":code}),Err(code)=>json!({"deny":code})},
        Some("evaluate_regression")=>json!(review::regression(state,input)?),
        Some("review")=>json!(review::evaluate(serde_json::from_value(input.clone())?)?),
        Some("start")=>{
            let spec:iteration::IterativeTargetSpec=serde_json::from_value(input.clone())?;
            ensure!(pack.document.settings.objective_budget_usd_micros.as_ref().is_some_and(|v|spec.budget<=v.value()),"iteration exceeds objective ceiling");
            json!(iteration::Controller::start(spec,&pack.document.settings.optimization)?)
        },
        Some("step")=>json!(serde_json::from_value::<iteration::Controller>(state.clone())?.step(serde_json::from_value(input.clone())?)?),
        Some("restore")=>{
            let root=std::env::var_os("CANICODE_POLICY_WORKTREE").context("no approved worktree")?;
            let tree=input["tree"].as_str().context("missing checkpoint tree")?;
            let files=serde_json::from_value(input["files"].clone())?;
            iteration::restore(Path::new(&root),tree,&files,input["fence"].as_str().is_some_and(|s|!s.trim().is_empty()))?;
            json!({"restored":tree})
        },
        Some("report")=>json!(economics::report(serde_json::from_value(input.clone())?)?),
        _=>bail!("unknown pack operation"),
    };
    Ok(json!({"pack":pack.manifest.pack_id,"version":pack.manifest.pack_version,"snapshot":pack.snapshot,"result":result}))
}

pub(super) fn hook(call:&HookRpcRequest,snapshots:&BTreeMap<String,Value>)->Result<Box<dyn PolicyHook>> {
    let pack=active()?;
    let mut budget_eligible=false;
    if let HookRpcRequest::BeforeDelegateTask{params,..}=call {
        let proof=snapshots.get("admission").context("missing admission")?;
        for child in &params.req.children {
            let TargetRequest::Explicit{route_id,effort,grant_ref}=&child.target else {bail!("unresolved route")};
            let receipt=&proof[&child.child_key];
            ensure!(receipt["snapshot"]==pack.snapshot,"stale policy");
            let req:RouteRequest=serde_json::from_value(receipt["input"].clone())?;
            let plan=pack.route(&req).map_err(anyhow::Error::msg)?;
            ensure!(plan.route==*route_id && req.effort==*effort && req.role==child.role && req.grant==grant_ref.is_some(),"admission mismatch");
            budget_eligible|=plan.inspection;
        }
    }
    Ok(Box::new(super::Declarative{rules:pack.document.rules.clone(),facts:json!({
        "resolved_tier_class":"standard","authority_class":"execution","budget_route_eligible":budget_eligible,
        "automatic_routing_enabled":false,"work_kind":"resolved","review_requested":false
    })}))
}
