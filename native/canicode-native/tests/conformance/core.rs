#[cfg(feature="policy-openai")]
#[path="pack.rs"]
mod pack;
use super::{TestResult, driver_contract::*};
use canicode_native::{contracts::canicode_policy::*, orchestration, policy, provider::acp};
use serde::Deserialize;
use serde_json::{Value,json};
use sha2::{Digest,Sha256};
use std::{collections::BTreeMap, path::Path};
#[cfg(feature="policy-openai")]
use std::process::Command;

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

// Replay the native side of the server boundary. These are contract observations,
// not evidence of a live server, provider process or database migration.
pub fn server_observation(key: &str) -> TestResult<ScenarioObservation> {
    let proof = match key {
        "c1_03" | "c1_05" | "c1_08" | "c5_06" | "p4_07" => grant_replay(key)?,
        "c1_07" | "c2_02" | "c2_03" | "c6_01" => return admission(key),
        "c2_01" | "c2_05" | "c2_06" => return group_replay(key),
        "c3_01" | "c3_02" | "c3_03" | "c3_06" => provider_replay(key)?,
        "c4_01" | "c4_02" | "c4_03" | "c4_04" | "c4_06" => setup_replay(key)?,
        "c5_05" | "c5_07" | "p2_08" => {
            let (status, revision) = match key {
                "c5_07" => (GateStatus::Satisfied, "old"),
                "p2_08" => (GateStatus::Stale, "current"),
                _ => (GateStatus::Pending, "current"),
            };
            let result = orchestration::settle("current", "current", true, [(status, revision.into())].into_iter());
            receipt(result == Err("PENDING_GATE"), format!("{revision}: {result:?}"))
        }
        #[cfg(feature="policy-openai")]
        "p1_03" | "p1_04" | "p1_06" | "p1_07" | "p1_08" | "p2_02" | "p2_03"
        | "p2_06" | "p2_07" | "c5_01" | "c5_02" | "c5_03" | "c5_04" => policy_replay(key)?,
        _ => recovery_replay(key)?,
    };
    Ok(observed(key, vec![proof]))
}

fn grant_replay(key: &str) -> TestResult<AssertionReceipt> {
    struct Grants(EffortAuthorizationGrant);
    impl GrantStore for Grants {
        fn resolve_current(&self, id: &str) -> Option<EffortAuthorizationGrant> {
            (self.0.grant_id == id).then(|| self.0.clone())
        }
        fn observed_and_reserved_usd_micros(&self, _: &str) -> Option<u128> { Some(3_000_000) }
    }
    let wire = super::fixture_root().join(super::LAYERS[2]).join("wire");
    let mut store = Grants(super::read_json(&wire.join("grants/persistent.example.json"))?);
    let mut cap: CapabilityProfile = super::read_json(&wire.join("capabilities/persistent.example.json"))?;
    let mut ctx = AuthorityContext {
        objective_id: "objective-persistent-fixture", thread_id: "thread-main-fixture",
        route_id: "primary", role: &Role::Main, now_unix_ms: 1796992200000,
        persistent_run_id: Some("persistent-run-fixture-001"),
    };
    let admit = |cap: &CapabilityProfile, ctx: &AuthorityContext, store: &Grants| {
        authorize_effort(EffortLevel::Persistent, cap, Some("grant-persistent-fixture-001"), ctx, store)
    };
    let first = admit(&cap, &ctx, &store)?;
    let again = admit(&cap, &ctx, &store)?;
    let denied = match key {
        "c1_03" => {
            ctx.objective_id = "other";
            let wrong_objective = admit(&cap, &ctx, &store).err();
            ctx.objective_id = &store.0.objective_id;
            ctx.thread_id = "other";
            wrong_objective == Some("GRANT_SCOPE_MISMATCH") && admit(&cap, &ctx, &store).err() == wrong_objective
        }
        "c1_05" | "c1_08" => {
            let caps: Value = serde_json::from_str(include_str!(
                "../../../../crates/canicode-protocol/tests/fixtures/p5/positive/capability_decision.json"))?;
            let decision = &caps[if key == "c1_05" { "unknownStale" } else { "blockedPredicted" }];
            cap.version = decision["version"].as_u64().ok_or("missing capability version")?.to_string();
            cap.available = decision["readiness"] == "ready" && decision["freshness"] == "fresh";
            admit(&cap, &ctx, &store).err() == Some("CAPABILITY_DENIED")
        }
        "c5_06" | "p4_07" => {
            let expiry = store.0.expires_at_unix_ms;
            let expired = admit(&cap, &AuthorityContext { now_unix_ms: expiry, ..ctx }, &store);
            store.0.revoked_at_unix_ms = Some(ctx.now_unix_ms);
            expired.err() == Some("GRANT_INACTIVE") && admit(&cap, &ctx, &store).err() == Some("GRANT_INACTIVE")
                && first.absolute_expiry_unix_ms() == Some(expiry)
        }
        _ => return Err("unknown grant replay".into()),
    };
    Ok(receipt(denied && first.grant_id() == Some(store.0.grant_id.as_str())
        && again.grant_id() == first.grant_id(), format!("{first:?}, reused={again:?}")))
}

fn group_replay(key: &str) -> TestResult<ScenarioObservation> {
    let mut batch: Value = super::read_json(&super::fixture_root().join(super::LAYERS[0])
        .join("tests/main-delegation.valid.json"))?;
    let children = batch["input"]["children"].as_array_mut().ok_or("missing children")?;
    for id in ["c", "d"] {
        children.push(json!({"child_key":id,"role":"leaf","write_scope":{"isolation":"read_only","paths":[]}}));
    }
    let slots: Vec<Slot> = serde_json::from_value(batch["input"]["children"].take())?;
    orchestration::validate_batch(&Role::Main, 0, slots.iter().map(|s| (s.child_key.as_str(), &s.role, &s.write_scope, None)))?;
    let mut active: BTreeMap<_, _> = slots.iter().map(|s| (s.child_key.as_str(), s.child_key.as_str())).collect();
    let mut call = invocation()["call"].take();
    call["method"] = json!("before_thread_settle");
    call["params"].as_object_mut().ok_or("params")?.remove("req");
    let hook = policy::Declarative { rules: vec![], facts: json!({}) };
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let mut wakes = Vec::new();
    let mut results = Vec::new();
    // Slot b remains active across the failed attempt, replacement and verification.
    for (slot, attempt, status, next) in [
        ("d","d","completed",None), ("b","b","failed",Some("replacement")),
        ("a","a","completed",None), ("c","c","cancelled",None),
        ("b","replacement","completed",Some("verify")), ("b","b","failed",None),
        ("b","verify","completed",None), ("b","verify","completed",None),
    ] {
        let Some(&owner) = active.get(slot) else { continue };
        let worker = acp::output::Worker { role: Role::Leaf, task_id: owner.into(), work_item_id: slot.into(), revision: "r".into() };
        let bytes = serde_json::to_vec(&json!({"schema_version":"1.1","task_id":attempt,"work_item_id":slot,
            "status":status,"summary":"done","revision_id":"r","changed_paths":[],"artifact_refs":[],
            "evidence_refs":[attempt],"checks":[],"blockers":[]}))?;
        let result = match worker.validate(&bytes) {
            Err("INVALID_WORKER_RESULT") if attempt != owner => continue,
            other => other?,
        };
        results.push((result.task_id, result.status, result.evidence_refs));
        if let Some(next) = next { active.insert(slot, next); } else { active.remove(slot); }
        call["params"]["thread"] = json!({"thread_id":"t","objective_id":"objective","revision_id":"r",
            "pending_gates":[],"uncertain_operation_refs":[],"active_work_item_refs":active.keys().collect::<Vec<_>>()});
        match runtime.block_on(policy::dispatch(&hook, &serde_json::from_value(call.clone())?)) {
            Ok(value) if value["decision"] == "allow" => wakes.push(attempt),
            Err(error) if error.code == "PENDING_GATE" => (),
            other => return Err(format!("unexpected settlement: {other:?}").into()),
        }
    }
    let wake = receipt(wakes == ["verify"], format!("group_all: {wakes:?}"));
    let lineage = receipt(results.iter().map(|r| r.0.as_str()).eq(["d","b","a","c","replacement","verify"])
        && results.iter().all(|(id,_,refs)| refs.first() == Some(id)), format!("{results:?}"));
    let checks = match key {
        "c2_01" => vec![receipt(slots.len() == 4, format!("admitted {} slots", slots.len())), wake],
        "c2_05" => vec![wake],
        "c2_06" => vec![wake, lineage, receipt(results.iter().any(|(id,status,_)| id=="c" && *status==WorkerStatus::Cancelled)
            && active.is_empty(), format!("terminal: {results:?}"))],
        _ => return Err("unknown group replay".into()),
    };
    Ok(observed(key, checks))
}

fn provider_replay(key: &str) -> TestResult<AssertionReceipt> {
    use acp::OmpAcpSupport as Acp;
    match key {
        "c3_01" | "c3_03" => {
            // ACP initialize reply from the stored-account, tracked-prompt transcript.
            let reply: RpcSuccess<Value> = serde_json::from_str(r#"{
                "jsonrpc":"2.0","id":"initialize","result":{
                    "protocolVersion":1,"agentInfo":{"name":"fixture","version":"2.1.3"},
                    "agentCapabilities":{"loadSession":false,"promptCapabilities":{"image":true,"audio":false}},
                    "authMethods":[{"id":"stored","name":"Existing account"}]
                }}"#)?;
            let caps = &reply.result["agentCapabilities"];
            let method = &reply.result["authMethods"][0]["id"];
            let mut command = json!({"executable":"provider","argv":[],"cwd":".","environment_refs":[method],"timeout_seconds":10});
            let spec: CommandSpec = serde_json::from_value(command.clone())?;
            command["credentials"] = json!("inline");
            let pass = if key == "c3_01" {
                reply.id == "initialize" && reply.result["protocolVersion"] == 1
                    && reply.result["agentInfo"]["version"] == "2.1.3" && caps["loadSession"] == false
                    && caps["promptCapabilities"]["image"] == true && caps["promptCapabilities"]["audio"] == false
            } else {
                serde_json::from_value::<CommandSpec>(command).is_err() && spec.environment_refs == ["stored"]
            };
            Ok(receipt(pass, reply.result.to_string()))
        }
        "c3_02" => {
            let modes = ["approval-required", "full-access", "unknown"].map(|m| Acp::check_mode(m, "approval-required"));
            Ok(receipt(modes == [Ok(()), Err("UNVERIFIED_PERMISSION_MODE"), Err("UNVERIFIED_PERMISSION_MODE")],
                format!("{modes:?}")))
        }
        "c3_06" => {
            let usage: UsageRecord = serde_json::from_value(json!({"schema_version":"1.1","provider_request_id":"request",
                "route_instance_id":"instance","task_id":"child","objective_id":"objective","route_id":"primary",
                "effort":"medium","tier_class":"standard","cost":{"kind":"unknown","reason":"aggregate"}}))?;
            Ok(receipt(usage.task_id == "child" && usage.provider_request_id == "request"
                && matches!(usage.cost, CostEstimate::Unknown { .. }), format!("{usage:?}")))
        }
        _ => Err("unknown provider replay".into()),
    }
}

fn setup_replay(key: &str) -> TestResult<AssertionReceipt> {
    let approved = format!("{:x}", Sha256::digest("setup-v1"));
    let mut decisions = Vec::new();
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let call = serde_json::from_value(invocation()["call"].take())?;
    let mut hook = policy::Declarative { rules: vec![], facts: Value::Null };
    for (path, value, code) in [("configured",json!(false),"not_configured"),
        ("approved",json!(false),"skipped_unapproved"), ("permitted",json!(false),"blocked"),
        ("exit",json!(1),"setup_failed")] {
        hook.rules.push(DeclarativeRule { id: code.into(), hook: HookMethod::BeforeDelegateTask,
            when: Predicate::Eq { path: format!("/context/{path}"), value },
            effect: RuleEffect::Deny { code: code.into(), reason: "setup".into() } });
    }
    for (script, permitted, exit) in [("",true,0), ("setup-v2",true,0), ("setup-v1",false,0),
        ("setup-v1",true,1), ("setup-v1",true,0)] {
        hook.facts = json!({"configured":!script.is_empty(),
            "approved":format!("{:x}",Sha256::digest(script))==approved,"permitted":permitted,"exit":exit});
        let reply = runtime.block_on(policy::dispatch(&hook, &call)).map_err(|e| e.code)?;
        decisions.push(reply.get("code").unwrap_or(&reply["action"]).clone());
    }
    let pass = match key {
        "c4_01" => decisions[4] == "allow",
        "c4_02" => decisions[1] == "skipped_unapproved",
        "c4_03" => decisions[2] == "blocked",
        "c4_04" => decisions[3] == "setup_failed",
        "c4_06" => decisions == ["not_configured","skipped_unapproved","blocked","setup_failed","allow"],
        _ => return Err("unknown setup replay".into()),
    };
    Ok(receipt(pass, format!("{key}: {decisions:?}")))
}

fn recovery_replay(key: &str) -> TestResult<AssertionReceipt> {
    use acp::recovery::{Continuation, EffectDisposition};
    let snapshot = json!({
        "role":"leaf","owner":"parent","permission_scope":"read-only","inference_memory":false,
        "effective_effort":"medium","objective_deadline_ms":1000,"spent_micros":10,"retry_refs":["op:1"],
        "effects":{"op":"completed","setup":"reconcile"},
        "checkpoint":{"schema_version":"1.1","checkpoint_id":"cp","objective_id":"objective",
            "work_item_id":"slot","task_id":"worker","session_id":"before","session_generation":1,
            "created_at_unix_ms":1,"workspace_manifest_ref":"files","revision_id":"best",
            "operation_refs":["op","setup"],"gate_refs":[],"grant_refs":[],"remaining_budget_usd_micros":"90",
            "policy_version":"1.1","capability_snapshot_ref":"caps","semantic":{"decisions":["retain"],
                "constraints":["read-only"],"artifact_refs":["log"],"completed_check_refs":["test"],
                "next_action":"reconcile","open_questions":[]}}
    });
    let bytes = serde_json::to_vec(&snapshot)?;
    let load = || serde_json::from_slice::<Continuation>(&bytes);
    let mut resumed = load()?.replace(1, "after".into(), 2, None)?;
    let completed = resumed.admit_operation("op");
    let uncertain = resumed.admit_operation("setup");
    let pending = resumed.admit_operation("new");
    let pass = match key {
        "c2_04" | "c3_05" | "c6_05" => {
            resumed.effects.insert("setup".into(), EffectDisposition::Completed);
            completed == Err("ALREADY_COMPLETED") && pending == Err("RECONCILIATION_REQUIRED")
                && resumed.admit_operation("new").is_ok() && resumed.admit_operation("setup") == completed
        }
        "c2_07" => {
            let deadline = resumed.objective_deadline_ms;
            resumed.remaining_ms(deadline - 1) == Ok(1)
                && resumed.replace(2, "late".into(), deadline, None).err() == Some("ABSOLUTE_DEADLINE")
        }
        "c2_08" => load()?.replace(0, "stale".into(), 2, None).err() == Some("UNVERIFIED_CHECKPOINT"),
        "c3_04" => acp::OmpAcpSupport::require_complete("cancelled", false, true) == Err("CANCELLED")
            && uncertain == Err("RECONCILIATION_REQUIRED"),
        "c4_05" => uncertain == Err("RECONCILIATION_REQUIRED") && pending == uncertain,
        #[cfg(not(feature="policy-openai"))]
        "c5_01" | "c5_02" | "c5_03" | "c5_04" => resumed.retry_refs == ["op:1"]
            && completed == Err("ALREADY_COMPLETED") && uncertain == Err("RECONCILIATION_REQUIRED"),
        "c5_08" => {
            let mut partial = load()?;
            partial.effects.remove("op");
            completed == Err("ALREADY_COMPLETED") && partial.replace(1,"partial".into(),2,None).err() == Some("UNVERIFIED_CHECKPOINT")
        }
        "c6_04" => {
            let action: FollowUpAction = serde_json::from_value(json!({"kind":"continue_optimization",
                "action_key":"op","objective_id":"objective","iteration":2}))?;
            matches!(action, FollowUpAction::ContinueOptimization { action_key, .. }
                if resumed.admit_operation(&action_key) == Err("ALREADY_COMPLETED"))
        }
        "p3_02" | "p3_04" => resumed.checkpoint.revision_id == "best" && resumed.checkpoint.semantic.artifact_refs == ["log"]
            && resumed.checkpoint.remaining_budget_usd_micros.as_ref().map(UsdMicros::value) == Some(90),
        #[cfg(feature="wire-guard")]
        "h3_03" => {
            let profile: policy::wire_guard::Profile = serde_json::from_str(include_str!(
                "../../../../config/canicode/omp/wire-profile.example.json"))?;
            profile.admit_count(acp::Phase { turns: 25, active_ms: 1000 }, 10_000).err() == Some("CHECKPOINT_REQUIRED")
                && resumed.checkpoint.session_generation == 2 && resumed.retry_refs == ["op:1"]
                && json!(resumed.checkpoint.semantic) == snapshot["checkpoint"]["semantic"]
                && resumed.checkpoint.revision_id == "best"
        }
        _ => return Err(format!("unregistered server replay: {key}").into()),
    };
    Ok(receipt(pass, format!("{key}: {completed:?}, {uncertain:?}, {}", snapshot["checkpoint"]["checkpoint_id"])))
}

#[cfg(feature="policy-openai")]
fn policy_replay(key: &str) -> TestResult<AssertionReceipt> {
    use policy::openai::{Pack, review};
    let tests = super::fixture_root().join(super::LAYERS[1]).join("tests");
    let read = |file: &str| super::read_json::<ConformanceCase>(&tests.join(file));
    match key {
        "p2_02" | "p2_03" => {
            let first = orchestration::review(Role::Main, "cycle", "cycle", 0, 1);
            let second = orchestration::review(Role::Main, "cycle", "cycle", 1, 1);
            let renamed = orchestration::review(Role::Main, "cycle", "new", 0, 1);
            Ok(receipt(first.is_ok() && second == Err("REVIEW_LIMIT_REACHED") && renamed == second,
                format!("{first:?} {second:?} {renamed:?}")))
        }
        "p2_06" | "p2_07" => {
            let bad = read("post-fix-regression.invalid.json")?;
            let delta = review::regression(&bad.state, &bad.input)?;
            let good = read("post-fix-no-regression.valid.json")?;
            let mut pass = delta.failed == ["contract-check"] && delta.regression == Some(20.)
                && review::regression(&good.state, &good.input)?.passed();
            let mut removed = good.input.clone();
            removed["candidate_checks"] = json!({});
            pass &= review::regression(&good.state, &removed)?.failed == ["contract-check"];
            for field in ["requirements","environment","check_versions"] {
                let mut changed = good.input.clone();
                changed[field] = json!("changed");
                pass &= review::regression(&good.state, &changed)?.failed == [field];
            }
            Ok(receipt(pass, format!("{delta:?}")))
        }
        "p1_07" | "p1_08" => {
            let dir = tempfile::tempdir()?;
            pack::commission(dir.path())?;
            let pack = Pack::load(dir.path())?;
            let mut request: policy::openai::RouteRequest = serde_json::from_value(json!({
                "role":"leaf","effort":"medium","grant":false,"mode":"standard","isolated_read_only":false,
                "forecast":{"work_kind":"mechanical_edit","brief":"rename","checks":["test"],"owned_scope":true,
                    "inspection_reserved":true,"basis":"offline","cohort":"rename","rate_card":"test-card",
                    "sample_size":8,"confidence_bps":8000,"failure_bps":1000,"cold_input":100,"briefing":10,
                    "inspection":20,"verification":10,"recovery":100,"overhead":5,"remaining":5000,
                    "execution":{"input":100,"cached":0,"writes_30m":0,"writes_12h":0,"output":10},
                    "continuation":{"input":100,"cached":0,"writes_30m":0,"writes_12h":0,"output":10}}}))?;
            let plan = pack.route(&request)?;
            let forecast = request.forecast.as_mut().ok_or("missing forecast")?;
            if key == "p1_07" { forecast.inspection_reserved = false; } else { forecast.sample_size = 1; }
            let fallback = pack.route(&request)?;
            Ok(receipt(plan.inspection && plan.prediction.as_ref().is_some_and(|p| p.basis=="offline" && p.cohort=="rename")
                && fallback.route=="primary" && (key!="p1_08" || fallback.prediction.is_none()), format!("{plan:?} {fallback:?}")))
        }
        _ => {
            let pack = Pack::load(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../../config/canicode/policy-packs/openai-astra-sol"))?;
            let escalation = matches!(key, "p1_03" | "p1_04" | "p1_06");
            let mut case = read(if escalation { "sol-capability-escalation.valid.json" } else { "sol-transient-retry.valid.json" })?;
            let first = pack.classify(&case.state, &case.input);
            let expected = match key {
                "p1_03" => { case.state["prior_replacement_task_id"] = json!("replacement"); "REPLACEMENT_DENIED" }
                "p1_04" => { case.input["baseline_passed"] = json!(false); "INSUFFICIENT_EVIDENCE" }
                "p1_06" => { case.state["active_task_id"] = json!("replacement"); "REPLACEMENT_DENIED" }
                "c5_02" => { case.state["replay_evidence"] = json!({"kind":"verified_no_effect"}); "RECONCILIATION_REQUIRED" }
                "c5_01" | "c5_03" | "c5_04" => {
                    case.state["transient_retries_used"] = json!(1);
                    if key != "c5_03" { case.state["active_task_id"] = json!("respawn"); }
                    "RETRY_EXHAUSTED"
                }
                _ => return Err("unknown policy replay".into()),
            };
            let next = pack.classify(&case.state, &case.input);
            Ok(receipt(first == Ok(if escalation { "REPLACE_WITH_PRIMARY" } else { "TRANSIENT_RETRY" })
                && next == Err(expected), format!("{first:?} {next:?}")))
        }
    }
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
        "c1_07" => {
            v["call"]["params"]["req"]["brief"]["permission_profile_ref"] = json!("broader");
            let result = call(v)?;
            vec![receipt(result["code"] == "SCOPE_MISMATCH" && result["result"].is_null(), result.to_string())]
        }
        "c2_02" | "c2_03" => {
            let children = &mut v["call"]["params"]["req"]["children"];
            let mut other = children[0].clone();
            other["child_key"] = json!("other");
            let code = if key == "c2_02" {
                children[0]["write_scope"] = json!({"isolation":"shared_workspace","paths":["src"]});
                other["write_scope"] = json!({"isolation":"shared_workspace","paths":["src/file"]});
                "WRITE_SCOPE_CONFLICT"
            } else {
                "CAPABILITY_UNSUPPORTED"
            };
            children.as_array_mut().ok_or("children")?.push(other);
            let result = call(v)?;
            vec![receipt(result["code"] == code && result["result"].is_null(), result.to_string())]
        }
        "c6_01" => {
            let target = v["call"]["params"]["req"]["children"][0]["target"].take();
            v["call"]["params"]["req"]["children"][0]["target"] = json!({"kind":"auto"});
            let request = serde_json::from_value(v["call"].take())?;
            let mut hook = policy::Declarative { rules: vec![], facts: Value::Null };
            let mut actions = Vec::new();
            for effect in [RuleEffect::Allow, RuleEffect::Rewrite {
                patch: vec![RulePatch::Replace { path: "/target".into(), value: target }], reason: "route".into(),
            }, RuleEffect::Deny { code: "BLOCKED".into(), reason: "policy".into() }] {
                hook.rules.push(DeclarativeRule { id: actions.len().to_string(), hook: HookMethod::BeforeDelegateTask,
                    when: Predicate::Eq { path: "/input/role".into(), value: json!("leaf") }, effect });
                let result = runtime.block_on(policy::dispatch(&hook, &request)).map_err(|e| e.code)?;
                if result["decision_id"] != "call" { return Err("uncorrelated hook reply".into()); }
                actions.push(result["action"].clone());
            }
            vec![receipt(actions == ["allow","rewrite","deny"], format!("{actions:?}"))]
        }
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
