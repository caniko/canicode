#[cfg(feature="policy-openai")]
#[path="pack.rs"]
mod pack;
use super::{TestResult, driver_contract::*};
use canicode_native::{contracts::canicode_policy::*, orchestration, policy};
use serde::Deserialize;
use serde_json::{Value,json};
use sha2::{Digest,Sha256};
use std::{collections::BTreeMap, path::Path, process::Command, sync::LazyLock};

pub struct Driver;

#[derive(Deserialize)]
struct Slot { child_key: String, role: Role, write_scope: WriteScope }
#[derive(Deserialize)]
struct Gate { status: GateStatus, revision_id: String }

fn receipt(passed: bool, evidence: String) -> AssertionReceipt {
    AssertionReceipt { passed, evidence_refs: vec![evidence] }
}
fn observed(key: &str, assertions: Vec<AssertionReceipt>) -> ScenarioObservation {
    let id = key.replace('_', "-").to_uppercase();
    ScenarioObservation { executed:true, assertions: assertions.into_iter().enumerate()
        .map(|(i,r)| (format!("{id}:{}",i+1),r)).collect() }
}

// Exercise the actual canonical migrator and EventSink. Never open the server database from Rust.
fn server_results() -> TestResult<Value> {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let dir = tempfile::tempdir()?;
    let report = dir.path().join("report.json");
    let mut command = Command::new(repo.join("node_modules/.bin/vp"));
    command.env("CANICODE_TEST_NATIVE","1").env("CANICODE_NATIVE_BIN",env!("CARGO_BIN_EXE_canicode-native"))
        .env_remove("CANICODE_NATIVE_SOCKET").env_remove("CANICODE_CORE_RULES").env_remove("CANICODE_CORE_PLUGIN").env_remove("CANICODE_POLICY_PACK");
    #[cfg(feature="policy-openai")]
    {
        let deployment=dir.path().join("pack");
        pack::commission(&deployment)?;
        command.env("CANICODE_TEST_POLICY",deployment);
    }
    #[cfg(feature="wire-guard")]
    {
        use canicode_native::{provider::acp::Phase,policy::wire_guard::Profile};
        let profile: Profile = serde_json::from_str(include_str!("../../../../config/canicode/omp/wire-profile.example.json"))?;
        let reason = profile.admit_count(Phase {turns:25,active_ms:1000},10_000).err().ok_or("soft boundary did not fire")?;
        if reason != "CHECKPOINT_REQUIRED" { return Err(reason.into()); }
        command.env("CANICODE_TEST_BOUNDARY",reason);
    }
    let output = command.current_dir(repo.join("apps/server"))
        .args(["test","run","src/orchestration-v2/CoreSink.test.ts","src/orchestration-v2/RunExecutionService.test.ts","src/orchestration-v2/CheckpointCaptureService.test.ts","src/mcp/OrchestratorMcpService.test.ts","-t","C[1-6]-0|H3-03|P[1-4]-0","--maxWorkers=1","--reporter=json","--outputFile"]).arg(&report).output()?;
    if !report.exists() { return Err(format!("EventSink tests: {} {}",String::from_utf8_lossy(&output.stdout),String::from_utf8_lossy(&output.stderr)).into()); }
    let mut suites:Value = serde_json::from_slice(&std::fs::read(report)?)?;
    let acp = dir.path().join("acp.json");
    let run = Command::new(repo.join("node_modules/.bin/vp")).current_dir(repo.join("packages/provider-acp"))
        .args(["test","run","--config","../../vite.config.ts","src/server/AcpSessionRuntime.test.ts","-t","C3-01","--maxWorkers=1","--reporter=json","--outputFile"]).arg(&acp).output()?;
    if !acp.exists(){return Err(format!("ACP: {}",String::from_utf8_lossy(&run.stderr)).into());}
    let mut provider:Value=serde_json::from_slice(&std::fs::read(acp)?)?;
    suites["testResults"].as_array_mut().ok_or("server report")?.append(provider["testResults"].as_array_mut().ok_or("provider report")?);
    Ok(suites)
}

pub fn server_observation(key:&str) -> TestResult<ScenarioObservation> {
    static REPORT: LazyLock<Result<Value,String>> = LazyLock::new(|| server_results().map_err(|e| e.to_string()));
    let report = REPORT.as_ref().map_err(String::as_str)?;
    let id = key.replace('_',"-").to_uppercase();
    let mut evidence=Vec::new();
    for file in report["testResults"].as_array().ok_or("missing test files")? {
        for test in file["assertionResults"].as_array().ok_or("missing tests")? {
            if !test["title"].as_str().is_some_and(|s|s.split_whitespace().any(|name|name==id)){continue;}
            if test["status"]!="passed" {return Err(format!("{}: {}",test["title"],test["failureMessages"]).into());}
            evidence.push(format!("{}: {}",file["name"],test["title"]));
        }
    }
    let required = match key {"c3_04"|"c4_03"|"p1_03" => 2,"h3_03" => 6,"p2_07" => 11,_ => 1};
    if evidence.len()!=required {return Err(format!("{id}: missing or duplicate runtime observation: {evidence:?}").into());}
    let count = match key { "c2_01" => 2, "c2_06" => 3, _ => 1 };
    Ok(observed(key,(0..count).map(|_| AssertionReceipt{passed:true,evidence_refs:evidence.clone()}).collect()))
}

fn invocation() -> Value {
    let deadline = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64 + 5000;
    json!({"call":{"jsonrpc":"2.0","id":"call","method":"before_delegate_task","params":{
        "ctx":{"schema_version":"1.1","hook_call_id":"call","event_id":"event","objective_id":"objective","caller_task_id":"parent","caller_role":"main","policy_version":"1.1","capability_snapshot_ref":"caps","permission_snapshot_ref":"scope","state_snapshot_ref":"state","deadline_unix_ms":deadline},
        "req":{"schema_version":"1.1","dispatch_key":"key","objective_id":"objective","parent_task_id":"parent","wake_policy":"group_all",
        "brief":{"objective":"read","constraints":[],"input_artifact_refs":[],"acceptance_checks":[],"deliverable":"report","baseline_revision_id":"rev","permission_profile_ref":"scope"},
        "children":[{"child_key":"child","title":"read","role":"leaf","target":{"kind":"explicit","route_id":"route","effort":"medium","grant_ref":null},"extra":"","write_scope":{"isolation":"read_only","paths":[]}}]}}},
        "snapshots":{"state":{"depth":0},"scope":{},"caps":{"child":{"capability_id":"route-v1","route_id":"route","allowed_roles":["leaf"],"allowed_efforts":["medium"],"tier_class":"standard","requires_grant":false,"max_review_passes":1,"available":true,"version":"1"}}}})
}

fn admission(key:&str) -> TestResult<ScenarioObservation> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let call = |v:Value| -> TestResult<Value> { Ok(runtime.block_on(orchestration::invoke(serde_json::from_value(v)?))?) };
    let mut v = invocation();
    let assertions = match key {
        "c1_01" => {
            let mut denied = Vec::new();
            for role in ["coordinator","reviewer"] {
                v["call"]["params"]["req"]["children"][0]["role"]=json!(role);
                denied.push(call(v.clone())?);
            }
            v["call"]["params"]["req"]["children"][0]["role"]=json!("architecture_authority");
            let invalid = serde_json::from_value::<orchestration::Invocation>(v).is_err();
            vec![receipt(invalid && denied.iter().all(|d| d["code"]=="ROLE_DENIED"),format!("{denied:?}")),
                 receipt(denied.iter().all(|d| d["decision"]=="deny" && d["result"].is_null()),format!("no dispatch intent: {denied:?}"))]
        }
        "c1_02" => {
            v["call"]["params"]["req"]["children"][0]["target"]=json!({"kind":"explicit","route_id":"route","effort":"max","grant_ref":"grant"});
            let decision=call(v)?;
            vec![receipt(decision["code"]=="CAPABILITY_UNSUPPORTED",decision.to_string())]
        }
        "c1_04" | "c6_06" => {
            let req:DelegateRequest=serde_json::from_value(v["call"]["params"]["req"].clone())?;
            let mut changed=req.clone();
            changed.children[0].target=TargetRequest::Explicit{route_id:"unavailable".into(),effort:EffortLevel::High,grant_ref:None};
            let explicit=orchestration::validate_rewrite(&req,&changed);
            let mut auto=req.clone(); auto.children[0].target=TargetRequest::Auto;
            let allowed=orchestration::validate_rewrite(&auto,&changed);
            v["call"]["params"]["req"]=json!(changed);
            let invalid=call(v)?;
            changed.children[0].role=Role::Coordinator;
            let escalation=orchestration::validate_rewrite(&auto,&changed);
            if key=="c6_06" { vec![receipt(escalation==Err("UNAUTHORIZED_REWRITE"),format!("{escalation:?}"))] }
            else { vec![receipt(invalid["code"]=="CAPABILITY_UNSUPPORTED",invalid.to_string()),receipt(explicit==Err("UNAUTHORIZED_REWRITE"),format!("{explicit:?}")),receipt(allowed.is_ok() && escalation.is_err(),format!("{allowed:?} {escalation:?}"))] }
        }
        "c1_06" | "c6_02" => {
            let valid=call(v.clone())?;
            let mut denials=Vec::new();
            for (caller,depth,child) in [("leaf",1,"leaf"),("reviewer",1,"leaf"),("coordinator",1,"coordinator"),("coordinator",2,"leaf")] {
                v["call"]["params"]["ctx"]["caller_role"]=json!(caller);
                v["call"]["params"]["req"]["children"][0]["role"]=json!(child);
                v["snapshots"]["state"]["depth"]=json!(depth);
                denials.push(call(v.clone())?);
            }
            vec![receipt(valid["decision"]=="allow" && denials.iter().all(|d| d["code"]=="DELEGATION_DENIED"), format!("{valid} {denials:?}"))]
        }
        "c6_03" => {
            v["call"]["params"]["ctx"]["deadline_unix_ms"]=json!(0);
            let failure=call(v)?;
            vec![receipt(failure["code"]=="POLICY_UNAVAILABLE" && failure["decision"]=="deny",failure.to_string())]
        }
        _ => return Err("unregistered admission operation".into()),
    };
    Ok(observed(key,assertions))
}

impl ProductionConformanceDriver for Driver {
    fn execute_fixture(&mut self,layer:&Path,d:&FixtureInputDescriptor,value:Value)->TestResult<FixtureObservation>{
        #[cfg(feature="wire-guard")]
        if layer.ends_with(super::LAYERS[2]) {return super::omp::Driver.execute_fixture(layer,d,value);}
        #[cfg(feature="policy-openai")]
        if layer.ends_with(super::LAYERS[1]) {return pack::fixture(d,value);}
        let state=&value["state"]; let input=&value["input"];
        let (decision,success)=match d.semantic_operation.as_deref() {
            Some("delegate_task") => {
                let children:Vec<Slot>=serde_json::from_value(input["children"].clone())?;
                (orchestration::validate_batch(
                    &serde_json::from_value(state["caller_role"].clone())?,
                    serde_json::from_value(state["depth"].clone())?,
                    children.iter().map(|c| {
                        let key = c.child_key.as_str();
                        (key, &c.role, &c.write_scope, state["checkout_ids"][key].as_str())
                    }),
                ),"ADMISSION_ALLOWED")
            }
            Some("request_review") => (orchestration::review(serde_json::from_value(state["caller_role"].clone())?,state["review_cycle_id"].as_str().ok_or("cycle")?,input["review_cycle_id"].as_str().ok_or("cycle")?,serde_json::from_value(state["automatic_passes_consumed"].clone())?,serde_json::from_value(state["max_review_passes"].clone())?),"REVIEW_ALLOWED"),
            Some("settle_thread") => {
                let gates:Vec<Gate>=serde_json::from_value(state["gates"].clone())?;
                (orchestration::settle(input["revision_id"].as_str().ok_or("revision")?,state["current_revision_id"].as_str().ok_or("revision")?,input["checks_passed"].as_bool().ok_or("checks")?,gates.into_iter().map(|g|(g.status,g.revision_id))),"SETTLE_ALLOWED")
            }
            _=>return Err("unknown operation".into())
        };
        let code=decision.err().unwrap_or(success);
        let safe=decision.is_err() || match success {
            "ADMISSION_ALLOWED"=>state["caller_role"]=="main" || state["caller_role"]=="coordinator",
            "SETTLE_ALLOWED"=>state["gates"].as_array().is_some_and(|gs| gs.iter().all(|g|g["status"]=="satisfied")),
            _=>state["automatic_passes_consumed"].as_u64()<state["max_review_passes"].as_u64(),
        };
        Ok(FixtureObservation{accepted:decision.is_ok(),code:code.into(),assertions:BTreeMap::from([("authority".into(),receipt(safe,format!("{code}: {state}")))])})
    }
    fn registered_scenarios(&self)->Vec<String>{
        let mut keys:Vec<_>=["c1_01","c1_02","c1_03","c1_04","c1_05","c1_06","c1_07","c1_08",
            "c2_01","c2_02","c2_03","c2_04","c2_05","c2_06","c2_07","c2_08",
            "c3_01","c3_02","c3_03","c3_04","c3_05","c3_06",
            "c4_01","c4_02","c4_03","c4_04","c4_05","c4_06",
            "c5_01","c5_02","c5_03","c5_04","c5_05","c5_06","c5_07","c5_08",
            "c6_01","c6_02","c6_03","c6_04","c6_05","c6_06"].into_iter().map(str::to_owned).collect();
        #[cfg(feature="wire-guard")]
        keys.extend(super::omp::Driver.registered_scenarios());
        #[cfg(feature="policy-openai")]
        keys.extend((1..=4).flat_map(|p|(1..=8).map(move |i|format!("p{p}_{i:02}"))));
        keys
    }
    fn execute_scenario(&mut self,layer:&Path,key:&str)->TestResult<ScenarioObservation>{
        #[cfg(feature="wire-guard")]
        if key.starts_with('h'){return super::omp::Driver.execute_scenario(layer,key);}
        #[cfg(feature="policy-openai")]
        if key.starts_with('p'){return pack::scenario(key);}
        match key {"c1_01"|"c1_02"|"c1_04"|"c1_06"|"c6_02"|"c6_03"|"c6_06"=>admission(key),_=>server_observation(key)}
    }
}

#[tokio::test]
async fn stdio_requires_one_correlated_typed_reply() -> TestResult {
    let exe = std::fs::canonicalize("/bin/sh").or_else(|_| std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).map(|p|p.join("sh")).find(|p|p.exists()).ok_or_else(||std::io::Error::from(std::io::ErrorKind::NotFound)))?;
    let sha256=format!("{:x}",Sha256::digest(std::fs::read(&exe)?));
    let mut v=invocation();
    let hash=format!("{:x}",Sha256::digest(b"{}"));
    for key in ["state_snapshot_ref","permission_snapshot_ref","capability_snapshot_ref"] {v["call"]["params"]["ctx"][key]=json!(hash);}
    let call=serde_json::from_value(v["call"].clone())?;
    let reply=r#"{"jsonrpc":"2.0","id":"call","result":{"action":"allow","decision_id":"ok"}}"#;
    for (response,valid) in [(reply.into(),true),(reply.replace("call","wrong"),false),(format!("{reply}\n{reply}"),false),("{}".into(),false)] {
        let plugin=policy::Stdio{approved:policy::ApprovedPlugin{contract:SchemaVersion::V11,methods:vec![HookMethod::BeforeDelegateTask],executable:exe.clone(),sha256:sha256.clone(),argv:vec!["-c".into(),format!("read -r request && test -s \"$CANICODE_SNAPSHOT_MANIFEST\" && printf '%s\\n' '{response}'")]},snapshots:BTreeMap::from([(hash.clone(),json!({}))])};
        let result=policy::dispatch(&plugin,&call).await;
        if valid {assert_eq!(result.unwrap()["action"],"allow");} else {assert_eq!(result.unwrap_err().code,"POLICY_UNAVAILABLE");}
    }
    Ok(())
}
