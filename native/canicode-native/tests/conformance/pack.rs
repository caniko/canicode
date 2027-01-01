use super::*;
use policy::openai::{Pack,RouteRequest,economics::*,iteration::*,review};
use policy::pack_settings::ExecutionModeBinding;
use std::{fs,path::PathBuf};

fn template()->PathBuf {Path::new(env!("CARGO_MANIFEST_DIR")).join("../../config/canicode/policy-packs/openai-astra-sol")}

// Synthetic micro-prices and account observations exist only in the disposable test deployment.
pub(super) fn commission(dir:&Path)->TestResult {
    let source=template();
    let mut pack=Pack::load(&source)?;
    if pack.document.settings.enabled || pack.capabilities.production_ready || pack.rates.verified {return Err("unsafe template".into())}
    let mut policy=json!(pack.document);
    policy["settings"]["enabled"]=json!(true);
    policy["settings"]["objective_budget_usd_micros"]=json!("50000");
    policy["settings"]["routing"]["mode"]=json!("enabled");
    let mut caps=json!(pack.capabilities);
    for key in ["account_verified","production_ready"] {caps[key]=json!(true)}
    for key in ["observed_at","canicode_commit","adapter_version"] {caps[key]=json!("offline-test")}
    for row in caps["routes"].as_array_mut().ok_or("routes")? {
        row["account_available"]=json!("supported");row["exact_input_count"]=json!("supported");
    }
    let mut rates=json!(pack.rates);
    rates["verified"]=json!(true);rates["billing_route"]=json!("api");rates["rate_card_id"]=json!("test-card");rates["effective_from"]=json!("2026-01-01");
    for row in rates["entries"].as_array_mut().ok_or("entries")? {
        row["uncached_input"]=if row["route_id"]=="primary"{json!("4")}else{json!("1")};
        row["cached_input"]=json!("0.5");row["output"]=json!("2");
    }
    fs::create_dir_all(dir.join("prompts"))?;
    for (name,hash) in &mut pack.manifest.file_digests {
        let bytes=match name.as_str(){"policy.json"=>serde_json::to_vec(&policy)?,"rates.json"=>serde_json::to_vec(&rates)?,"capabilities.json"=>serde_json::to_vec(&caps)?,_=>fs::read(source.join(name))?};
        *hash=format!("{:x}",Sha256::digest(&bytes));fs::write(dir.join(name),bytes)?;
    }
    fs::write(dir.join("manifest.json"),serde_json::to_vec(&pack.manifest)?)?;
    Ok(())
}

#[test]
fn reviewer_effort_requires_isolation_and_primary_binding_support() -> TestResult {
    let dir = tempfile::tempdir()?;
    commission(dir.path())?;
    let mut pack = Pack::load(dir.path())?;
    let mut req: RouteRequest = serde_json::from_value(json!({
        "role":"reviewer", "mode":"standard", "effort":"low",
        "grant":false, "isolated_read_only":true
    }))?;
    assert!(matches!(pack.route(&req), Err("CAPABILITY_UNSUPPORTED")));
    let primary = pack.capabilities.routes.iter_mut().find(|r| r.route_id == "primary").ok_or("primary")?;
    primary.allowed_efforts.push(EffortLevel::Low);
    primary.persistent_verified = true;
    for effort in [EffortLevel::Low, EffortLevel::Medium, EffortLevel::High, EffortLevel::Xhigh] {
        req.effort = effort;
        req.isolated_read_only = true;
        assert_eq!(pack.route(&req)?.route, "primary");
        req.isolated_read_only = false;
        assert!(matches!(pack.route(&req), Err("CAPABILITY_UNSUPPORTED")));
    }
    req.isolated_read_only = true;
    req.model = Some(pack.binding("budget")?.display_model_id.clone());
    req.effort = EffortLevel::Medium;
    assert!(matches!(pack.route(&req), Err("BUDGET_ROUTE_INELIGIBLE")));
    req.model = Some(pack.binding("primary")?.display_model_id.clone());
    req.grant = true;
    for effort in [EffortLevel::Max, EffortLevel::Persistent] {
        req.effort = effort;
        assert!(matches!(pack.route(&req), Err("CAPABILITY_UNSUPPORTED")));
    }
    Ok(())
}

#[test]
fn activation_requires_pins_capability_and_slow_modes()->TestResult {
    let dir=tempfile::tempdir()?;commission(dir.path())?;
    let mut pack=Pack::load(dir.path())?;
    let b=pack.binding("primary")?;
    assert!(pack.supports(b,&ExecutionModeBinding::Standard));
    for mode in ["background_2h","background_8h","batch"] {assert!(!pack.supports(b,&serde_json::from_value(json!(mode))?));}
    for mode in ["fast","ultrafast","priority","accelerated"] {assert!(serde_json::from_value::<ExecutionModeBinding>(json!(mode)).is_err())}
    pack.document.settings.allowed_tier_classes.push(TierClass::Accelerated);
    assert!(pack.validate().is_err());
    fs::write(dir.path().join("prompts/main.md"),"unapproved")?;
    assert!(Pack::load(dir.path()).is_err());
    Ok(())
}

#[tokio::test]
async fn commissioning_observes_without_pinning_or_reloading()->TestResult {
    use std::{process::Stdio,time::Duration};
    use tokio::io::{AsyncBufReadExt,AsyncWriteExt,BufReader};

    let dir=tempfile::tempdir()?;
    let root=dir.path();
    commission(root)?;
    let restore_template=||->TestResult {
        for file in ["manifest.json","policy.json","capabilities.json","rates.json"] {
            fs::copy(template().join(file),root.join(file))?;
        }
        Ok(())
    };
    let mut child=tokio::process::Command::new(env!("CARGO_BIN_EXE_canicode-native"))
        .arg("ipc").env("CANICODE_POLICY_PACK",root).env("CANICODE_DISABLE_PROCESS_MONITOR","1")
        .env_remove("CANICODE_MESH_KEY").env_remove("CANICODE_WG_INTERFACE").env_remove("CANICODE_WG_CIDRS")
        .kill_on_drop(true).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn()?;
    let mut stdin=child.stdin.take().ok_or("stdin")?;
    let mut replies=BufReader::new(child.stdout.take().ok_or("stdout")?).lines();
    let mut evaluate=async |params:Value|->TestResult<Value>{
        let request=json!({"id":"test","op":"policy.evaluate","params":params});
        stdin.write_all(format!("{request}\n").as_bytes()).await?;
        let line=tokio::time::timeout(Duration::from_secs(8),replies.next_line()).await??.ok_or("no reply")?;
        let mut reply:Value=serde_json::from_str(&line)?;
        assert_eq!(reply["ok"],true);
        Ok(reply["result"].take())
    };
    let check=json!({"operation":"check_commissioning"});
    let preview=evaluate(check.clone()).await?;
    assert_eq!(preview["result"],json!({
        "enabled":true,"routingMode":"enabled","primaryModel":"openai-codex/gpt-6.3-astra",
        "models":["openai-codex/gpt-6.3-astra","openai-codex/gpt-6.2-sol"]
    }));
    restore_template()?;
    assert_eq!(evaluate(check.clone()).await?["result"]["enabled"],false);
    commission(root)?;
    let route=evaluate(json!({"operation":"route","input":{
        "role":"main","effort":"medium","mode":"standard","grant":false,"isolated_read_only":false
    }})).await?;
    assert_eq!(route["snapshot"],preview["snapshot"]);
    restore_template()?;
    assert_eq!(evaluate(check).await?,preview);
    drop(stdin);
    assert!(tokio::time::timeout(Duration::from_secs(8),child.wait()).await??.success());
    Ok(())
}

pub(super) fn fixture(d:&FixtureInputDescriptor,value:Value)->TestResult<FixtureObservation>{
    let state=&value["state"];let input=&value["input"];
    let (result,evidence)=match d.semantic_operation.as_deref(){
        Some("classify_failure")=>{
            let pack=Pack::load(&template())?;
            let decision=pack.classify(state,input);
            let mut uncertain=state.clone();uncertain["mutation_uncertain"]=json!(true);
            let fenced=pack.classify(&uncertain,input);
            (decision,receipt(fenced.is_err(),format!("{}: {decision:?}, uncertain: {fenced:?}",state["logical_operation_id"])))
        }
        Some("evaluate_regression")=>{
            let delta=review::regression(state,input)?;
            (if delta.passed(){Ok("NO_REGRESSION")}else{Err("REGRESSION_DETECTED")},receipt(delta.cycle==state["review_cycle_id"],format!("{delta:?}")))
        }
        _=>return Err("unsupported policy operation".into()),
    };
    Ok(FixtureObservation{accepted:result.is_ok(),code:result.unwrap_or_else(|e|e).to_owned(),assertions:BTreeMap::from([("invariant".into(),evidence)])})
}

fn estimate()->Value {
    let meter=json!({"input":100,"cached":0,"writes_30m":0,"writes_12h":0,"output":10,"reasoning":5});
    json!({"role":"leaf","effort":"medium","grant":false,"mode":"standard","isolated_read_only":false,"forecast":{
        "work_kind":"mechanical_edit","brief":"rename field","checks":["build"],"owned_scope":true,"inspection_reserved":true,
        "basis":"offline","cohort":"rename","rate_card":"test-card","sample_size":8,"confidence_bps":8000,"failure_bps":1000,
        "execution":meter,"continuation":meter,"cold_input":100,"briefing":10,"inspection":20,"verification":10,"recovery":100,"overhead":5,"remaining":5000
    }})
}
fn route(key:&str)->TestResult<Vec<AssertionReceipt>>{
    let dir=tempfile::tempdir()?;commission(dir.path())?;
    let pack=Pack::load(dir.path())?;
    let mut req:RouteRequest=serde_json::from_value(estimate())?;
    let f=req.forecast.as_mut().ok_or("forecast")?;
    match key {
        "p1_01"=>{
            f.inspection=200;
            let auto=pack.route(&req)?;
            req.model=Some(pack.binding("budget")?.display_model_id.clone());
            let denied=pack.route(&req);
            req.forecast.as_mut().ok_or("forecast")?.inspection=20;
            req.model=Some(pack.binding("primary")?.display_model_id.clone());
            let explicit=pack.route(&req)?;
            Ok(vec![receipt(auto.route=="primary" && auto.prediction.as_ref().is_some_and(|p|p.primary==435 && p.budget==455),format!("{auto:?}")),receipt(matches!(denied,Err("BUDGET_ROUTE_INELIGIBLE")),format!("{denied:?}")),receipt(explicit.route=="primary" && explicit.prediction.as_ref().is_some_and(|p|p.budget<p.primary),format!("{explicit:?}"))])
        }
        "p1_02"=>{
            f.sample_size=1;let unknown=pack.route(&req)?;
            Ok(vec![receipt(unknown.route=="primary" && unknown.prediction.is_none(),format!("{unknown:?}"))])
        }
        "p1_05"=>{
            f.continuation.input=5000;f.continuation.cached=4000;f.execution.cached=40;
            let fresh=pack.route(&req)?;
            Ok(vec![receipt(fresh.inspection && fresh.prediction.as_ref().is_some_and(|p|p.budget==255 && p.primary==6035),format!("{fresh:?}"))])
        }
        _=>Err("unknown routing scenario".into()),
    }
}
fn assessment(key:&str)->TestResult<AssertionReceipt>{
    let mut report=json!({"revision":"r","behavior":["retry"],"rationale":"replays a write","checks":["replay"],"limits":"static only","findings":[]});
    let assess=|v:&Value|review::evaluate(serde_json::from_value(v.clone())?);
    let initial=assess(&report)?;
    let pass=match key {
        "p2_01"=>{
            report["behavior"]=json!(["cosmetic"]);let style=assess(&report)?;
            report["behavior"]=json!(["permissions"]);report["checks"]=json!([]);
            initial.material && !style.material && assess(&report).is_err() && initial.label=="same-model second pass"
        }
        "p2_04"=>{
            for proof in ["executed","static_counterexample","speculation","style"]{
                report["findings"].as_array_mut().ok_or("findings")?.push(json!({"revision":"r","location":"x:5","requirement":"once","consequence":"duplicate","proof":proof,"evidence":"trace"}));
            }
            let a=assess(&report)?;report["findings"][0]["location"]=json!("");
            a.blocking.len()==2 && a.advisory.len()==2 && assess(&report)?.blocking.len()==1
        }
        "p2_05"=>initial.blocking.is_empty() && initial.limits=="static only",
        _=>return Err("unknown review scenario".into()),
    };
    Ok(receipt(pass,format!("{}: {report}",initial.label)))
}
fn iteration(key:&str)->TestResult<AssertionReceipt>{
    let pack=Pack::load(&template())?;
    let spec=json!({"name":"latency","unit":"ms","direction":"minimize","command":"bench","behavior_command":"test","checks":["contract"],"scope":"linux+mac","environment":"host","revision":"base","baseline":100.,"target":70.,"warmup":1,"repetitions":3,"tolerance":2.,"max_iterations":3,"patience":2,"per_iteration":10,"budget":30,"checkpoint":"green","baseline_evidence":"baseline-run"});
    let start=|s:Value|Controller::start(serde_json::from_value(s)?,&pack.document.settings.optimization);
    let init=||start(spec.clone());
    let sample=|n:f64|Sample{values:vec![999.,n-1.,n,n+1.],scope:"linux+mac".into(),environment:"host".into(),checks:BTreeMap::from([("contract".into(),true)]),cost:10,checkpoint:format!("candidate-{n}"),evidence:"measurement".into(),cancelled:false};
    let mut state=init()?;
    let pass=match key{
        "p3_01"=>{let mut broken=spec.clone();broken["unit"]=json!("");broken["baseline_evidence"]=json!("");start(broken).is_err()}
        "p3_02"=>{state=state.step(sample(90.))?;state.spec.baseline==100. && state.gap==20. && state.remaining==20 && state.status=="running" && state.checkpoint=="candidate-90"}
        "p3_03"=>{state=state.step(sample(68.))?;state.iteration==1 && state.status=="target_met" && state.gap==0.}
        "p3_04"=>{
            let repo=tempfile::tempdir()?;let root=repo.path();
            let git=|args:&[&str]|->TestResult<String>{let output=Command::new("git").current_dir(root).args(args).output()?;if !output.status.success(){return Err(String::from_utf8_lossy(&output.stderr).to_string().into())}Ok(String::from_utf8(output.stdout)?.trim().to_owned())};
            git(&["init","-q"])?;fs::write(root.join("owned"),"green")?;git(&["add","owned"])?;
            state.checkpoint=git(&["write-tree"])?;
            fs::write(root.join("owned"),"regressed")?;fs::write(root.join("other"),"user")?;
            state=state.step(sample(110.))?;
            let tree=state.rollback.as_deref().ok_or("rollback")?;
            let hashes=BTreeMap::from([("owned".to_owned(),format!("{:x}",Sha256::digest("regressed")))]);
            let fenced=restore(root,tree,&hashes,false).is_err();restore(root,tree,&hashes,true)?;
            fenced && fs::read_to_string(root.join("owned"))?=="green" && fs::read_to_string(root.join("other"))?=="user" && restore(root,tree,&hashes,true).is_err() && state.evidence=="measurement"
        }
        "p3_05"=>{state=state.step(sample(99.))?.step(sample(100.))?;let end=init()?.step(sample(95.))?.step(sample(90.))?.step(sample(85.))?;state.status=="partial_target_plateau" && state.gap==30. && end.status=="partial_target_budget_exhausted" && end.best==85.}
        "p3_06"=>{let mut bad=sample(1.);bad.values[2]=f64::NAN;state=state.step(sample(99.))?.step(bad)?;state.best==100. && state.status=="blocked_environment" && state.measured.is_none()}
        "p3_07"=>{let mut bad=sample(10.);bad.checks.clear();state=state.step(bad)?;let mut changed=sample(10.);changed.scope="linux".into();state.status=="blocked_behavior_constraint" && init()?.step(changed)?.best==100.}
        "p3_08"=>{let mut stop=sample(20.);stop.cancelled=true;state=state.step(stop)?;let copy:Controller=serde_json::from_value(json!(state))?;state.status=="cancelled" && state.evidence=="measurement" && copy.step(sample(10.)).is_err()}
        _=>return Err("unknown iteration scenario".into()),
    };
    Ok(receipt(pass,json!(state).to_string()))
}

fn accounting(key:&str)->TestResult<AssertionReceipt>{
    let event=|id:&str,amount:Option<&str>|json!({"objective":"objective","instance":"route","request":id,"aggregate":false,"input":100,"cached":80,"kind":if amount.is_some(){"billed_actual"}else{"unknown"},"micros":amount,"source":"receipt","version":"v1","currency":"USD","at":"2026-01-01"});
    let one=event("exec",Some("10"));let mut two=event("review",Some("20"));two["input"]=json!(900);two["cached"]=json!(0);
    let run=|events:Vec<Value>,accept:bool,age:u64|report(serde_json::from_value(json!({"events":events,"accepted":if accept{vec!["objective"]}else{vec![]},"cohort":"comparable","prior":0.8,"seconds_since_alert":age}))?);
    let mut window=run(vec![one.clone(),two.clone()],true,4000)?;
    let pass=match key{
        "p4_01"=>{let mut missing=event("subscription",None);missing["cached"]=Value::Null;window=run(vec![missing],true,0)?;window.cache_fraction.is_none() && window.portfolio_per_acceptance.is_none() && window.records[0].micros.is_none()}
        "p4_02"=>{two["aggregate"]=json!(true);window=run(vec![one.clone(),one,two],true,0)?;window.records.len()==1 && window.portfolio_per_acceptance.as_deref()==Some("10")}
        "p4_03"=>{let dir=tempfile::tempdir()?;commission(dir.path())?;let pack=Pack::load(dir.path())?;let meter=Meter{input:100,cached:80,writes_30m:0,writes_12h:0,output:10,reasoning:Some(9)};window.cache_fraction==Some(0.08) && meter.price(&pack.rates.entries[0])==Some(140)}
        "p4_04"=>{window=run(["failed","retry","replacement","inspection","review","orchestration"].iter().map(|id|event(id,Some("10"))).collect(),true,0)?;window.portfolio_per_acceptance.as_deref()==Some("60")}
        "p4_05"=>{window=run(vec![one],false,0)?;window.portfolio_per_acceptance.is_none() && window.unaccepted.as_deref()==Some("10") && run(vec![two,event("partial",None)],true,0)?.portfolio_per_acceptance.is_none()}
        "p4_06"=>{two["kind"]=json!("computed_from_usage");two["source"]=json!("rate-card");let mut estimate=event("estimate",Some("5"));estimate["kind"]=json!("estimated");estimate["source"]=json!("prediction");window=run(vec![one,two,estimate],true,0)?;window.portfolio_per_acceptance.is_none() && window.records.iter().map(|e|e.source.as_str()).eq(["receipt","rate-card","prediction"])}
        "p4_08"=>window.signal==Some("observed_cache_drop") && window.cohort=="comparable" && run(vec![one,two],true,1)?.signal.is_none(),
        _=>return Err("unknown accounting scenario".into()),
    };
    Ok(receipt(pass,format!("{window:?}")))
}
pub(super) fn scenario(key:&str)->TestResult<ScenarioObservation>{
    let receipts=match key {
        "p1_01"|"p1_02"|"p1_05"=>route(key)?,
        "p2_01"|"p2_04"|"p2_05"=>vec![assessment(key)?],
        "p3_02"|"p3_04"=>{
            let mut proof=iteration(key)?;
            for server in server_observation(key)?.assertions.into_values(){
                proof.passed &= server.passed;
                proof.evidence_refs.extend(server.evidence_refs);
            }
            vec![proof]
        }
        k if k.starts_with("p3_")=>vec![iteration(k)?],
        "p4_01"|"p4_02"|"p4_03"|"p4_04"|"p4_05"|"p4_06"|"p4_08"=>vec![accounting(key)?],
        _=>return server_observation(key),
    };
    Ok(observed(key,receipts))
}
