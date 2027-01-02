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
        ensure!(s.phase.valid(),"unsafe phase");
        ensure!(s.review.route=="primary" && s.review.effort==EffortLevel::High && s.review.same_model_second_pass && !s.review.external_gate_substitutable && s.review.max_review_passes==1 && s.routing.budget_repair_passes==0 && s.routing.unknown_economics_route=="primary" && s.routing.explicit_ineligible_action=="deny" && s.routing.capability_failure_action=="replace_with_primary" && (0.0..=1.0).contains(&s.routing.minimum_savings_fraction),"unsafe routing");
        ensure!(c.routes.len()==2 && self.binding("primary")?.provider_model_id!=self.binding("budget")?.provider_model_id,"ambiguous routes");
        for b in &c.routes {
            ensure!(b.provider=="openai-codex" && !b.provider_model_id.trim().is_empty() && b.display_model_id==format!("{}/{}",b.provider,b.provider_model_id) && !b.allowed_tier_classes.contains(&TierClass::Accelerated),"invalid route");
        }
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
        use ExecutionModeBinding::*;
        let s=&self.document.settings;
        let tier=if matches!(mode,Standard){TierClass::Standard}else{TierClass::Deferred};
        s.enabled && matches!(b.account_available,ObservationStatus::Supported) && matches!(b.exact_input_count,ObservationStatus::Supported) && s.allowed_tier_classes.contains(&tier) && b.allowed_tier_classes.contains(&tier) && s.allowed_execution_modes.iter().any(|m|std::mem::discriminant(m)==std::mem::discriminant(mode)) && match mode {
            Standard=>true, Batch=>b.batch_verified,
            Background2h=>b.discounted_background_windows.iter().any(|w|matches!(w,BackgroundWindow::TwoHours)),
            Background8h=>b.discounted_background_windows.iter().any(|w|matches!(w,BackgroundWindow::EightHours)),
        }
    }

    pub fn route(&self,req:&RouteRequest)->Result<Plan,&'static str> {
        let s=&self.document.settings;
        let budget=self.binding("budget").map_err(|_|"INVALID_PACK")?;
        let primary=self.binding("primary").map_err(|_|"INVALID_PACK")?;
        let economics=req.forecast.as_ref().and_then(|f| f.compare(&self.rates,&req.mode));
        let eligible=matches!(s.routing.mode,RoutingMode::Enabled) && req.role==Role::Leaf && self.supports(budget,&req.mode) && self.supports(primary,&ExecutionModeBinding::Standard) && req.forecast.as_ref().is_some_and(|f|f.eligible(&req.effort)) && economics.as_ref().is_some_and(|cost| cost.worthwhile(s.routing.minimum_savings_fraction,s.objective_budget_usd_micros.as_ref().map_or(0,UsdMicros::value)));
        let binding=match req.model.as_deref(){
            None=>if eligible{budget}else{primary},
            Some(m) if m==budget.display_model_id || m==budget.provider_model_id => if eligible{budget}else{return Err("BUDGET_ROUTE_INELIGIBLE")},
            Some(m) if m==primary.display_model_id || m==primary.provider_model_id => primary,
            _=>return Err("UNKNOWN_MODEL"),
        };
        if !self.supports(binding,&req.mode) || !binding.allowed_roles.contains(&req.role) || !binding.allowed_efforts.contains(&req.effort) || (req.effort==EffortLevel::Persistent && !binding.persistent_verified) {
            return Err("CAPABILITY_UNSUPPORTED");
        }
        if req.role == Role::Reviewer && (binding.route_id != "primary" || !req.isolated_read_only ||
            !matches!(req.effort, EffortLevel::Low | EffortLevel::Medium | EffortLevel::High | EffortLevel::Xhigh)) {
            return Err("CAPABILITY_UNSUPPORTED");
        }
        if (binding.requires_grant.contains(&req.effort) || matches!(req.effort,EffortLevel::Max|EffortLevel::Persistent)) && !req.grant {return Err("AUTHORIZATION_REQUIRED")}
        Ok(Plan{driver:"ohmypi",route:binding.route_id.clone(),model:binding.display_model_id.clone(),inspection:binding.route_id=="budget",prediction:economics})
    }

    pub fn classify(&self,state:&Value,input:&Value)->Result<&'static str,&'static str>{
        let nonempty=|v:&Value|v.as_str().is_some_and(|s|!s.trim().is_empty());
        if !["active_task_id","work_item_id","logical_operation_id"].iter().all(|k|nonempty(&state[*k])) {return Err("STALE_OWNER")}
        if input["failure_class"]=="infra_transient" {
            if state["transient_retries_used"]!=0 {return Err("RETRY_EXHAUSTED")}
            let proof=&state["replay_evidence"];
            return if nonempty(&proof["adapter_id"]) && nonempty(&proof["evidence_ref"]) && ((proof["kind"]=="verified_no_effect" && state["mutation_uncertain"]==false) || proof["kind"]=="provider_idempotency") {Ok("TRANSIENT_RETRY")} else {Err("RECONCILIATION_REQUIRED")};
        }
        if state["mutation_uncertain"]==true {return Err("RECONCILIATION_REQUIRED")}
        let matches=|id:&str,v:&Value|self.binding(id).is_ok_and(|b|v==&b.display_model_id || v==&b.provider_model_id);
        if !matches("budget",&state["model"]) || !matches("primary",&input["requested_replacement_model"]) || !state["prior_replacement_task_id"].is_null() || input["replaces"]!=state["active_task_id"] {return Err("REPLACEMENT_DENIED")}
        if matches!(input["failure_class"].as_str(),Some("capability_failure"|"logic_failure"|"new_verification_failure")) && input["baseline_passed"]==true && input["candidate_failed"]==true && nonempty(&input["diff_ref"]) && nonempty(&input["log_ref"]) {Ok("REPLACE_WITH_PRIMARY")}else{Err("INSUFFICIENT_EVIDENCE")}
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RouteRequest {
    pub model:Option<String>,pub role:Role,pub effort:EffortLevel,pub mode:ExecutionModeBinding,
    pub grant:bool,pub isolated_read_only:bool,pub forecast:Option<Forecast>,
}
#[derive(Serialize,Debug)]
pub struct Plan {pub driver:&'static str,pub route:String,pub model:String,pub inspection:bool,pub prediction:Option<economics::Comparison>}

// A server restart is an explicit pack boundary. No task observes a partially reloaded manifest.
static PACK:OnceLock<Pack>=OnceLock::new();

fn configured_pack()->Result<Pack>{
    let root=std::env::var_os("CANICODE_POLICY_PACK").context("pack not configured")?;
    Pack::load(Path::new(&root))
}

pub fn active()->Result<&'static Pack>{
    if let Some(pack)=PACK.get(){return Ok(pack)}
    let pack=configured_pack()?;
    ensure!(pack.document.settings.enabled,"pack disabled");
    let _=PACK.set(pack);
    PACK.get().context("missing snapshot")
}

pub fn evaluate(request:Value)->Result<Value>{
    let operation=request["operation"].as_str();
    // Diagnostics can inspect a configured pack before first use, but must never pin it.
    let preview;
    let pack=match (PACK.get(),operation) {
        (Some(pack),_)=>pack,
        (None,Some("check_commissioning"))=>{
            preview=configured_pack()?;
            PACK.get().unwrap_or(&preview)
        },
        _=>active()?,
    };
    let input=&request["input"];
    let state=&request["state"];
    let result=match operation{
        Some("check_commissioning")=>{
            let settings=&pack.document.settings;
            let primary=pack.route(&RouteRequest{
                model:None,role:Role::Main,effort:settings.default_effort.clone(),
                mode:ExecutionModeBinding::Standard,grant:false,isolated_read_only:false,forecast:None,
            });
            json!({
                "enabled":settings.enabled,
                "routingMode":settings.routing.mode,
                "models":pack.capabilities.routes.iter().map(|b|&b.display_model_id).collect::<Vec<_>>(),
                "primaryModel":primary.ok().map(|plan|plan.model),
            })
        },
        Some("route")=>{
            let req:RouteRequest=serde_json::from_value(input.clone())?;
            match pack.route(&req){
                Ok(plan)=>json!({"plan":plan,"prompt":pack.prompts.get(json!(req.role).as_str().context("role")?),
                    "maxActiveLeaves":pack.document.settings.delegation.max_active_leaves}),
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
            ensure!(receipt["maxActiveLeaves"]==pack.document.settings.delegation.max_active_leaves,"stale delegation limit");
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
