#[path = "omp_output.rs"]
mod output;
#[path = "omp_recovery.rs"]
mod recovery;

use super::{TestResult, driver_contract::*, read_json};
use canicode_native::{
    contracts::canicode_policy::{AuthorityContext, EffortAuthorizationGrant, GrantStore, Role},
    policy::wire_guard::{BatchUpload, History, Mode, Profile, terminal, validate_batch},
    provider::acp::recovery::Authority,
    provider::acp::{OmpAcpSupport, PendingEffects, Phase, Proposal},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, path::Path};

pub struct Driver;

fn profile() -> Value {
    serde_json::from_str(include_str!("../../../../config/canicode/omp/wire-profile.example.json")).unwrap()
}

fn receipt(passed: bool, observation: String) -> AssertionReceipt {
    AssertionReceipt { passed, evidence_refs: vec![observation] }
}

fn completed() -> Value {
    json!({"id":"resp-example-existing-medium-session","status":"completed","output":[
        {"type":"reasoning","id":"rs1","encrypted_content":"opaque"},
        {"type":"message","content":[{"type":"output_text","text":"ok"}]}
    ]})
}

struct Store(EffortAuthorizationGrant, Option<u128>);
impl GrantStore for Store {
    fn resolve_current(&self, key: &str) -> Option<EffortAuthorizationGrant> {
        (self.0.grant_id == key).then(|| self.0.clone())
    }
    fn observed_and_reserved_usd_micros(&self, key: &str) -> Option<u128> {
        (self.0.grant_id == key).then_some(self.1).flatten()
    }
}

fn persistent(dir: &Path) -> TestResult<AssertionReceipt> {
    let evidence: Value = read_json(&dir.join("wire-persistent.authorization.json"))?;
    let body: Value = read_json(&dir.join("wire-persistent.example.json"))?;
    let grant = read_json(&dir.join("grants/persistent.example.json"))?;
    let capability = read_json(&dir.join("capabilities/persistent.example.json"))?;
    let mut settings = profile();
    settings["cacheKey"] = body["prompt_cache_key"].clone();
    let p = serde_json::from_value(settings)?;
    let field = |key: &str| evidence[key].as_str().unwrap();
    let committed = field("observed_spend_usd_micros").parse::<u128>()? + field("other_reserved_usd_micros").parse::<u128>()? + field("candidate_reserved_usd_micros").parse::<u128>()?;
    let store = Store(grant, Some(committed));
    let mut auth = Authority { capability: &capability, store: &store, grant_ref: field("grant_ref"),
        context: AuthorityContext { role: &Role::Main, objective_id: field("objective_id"), thread_id: field("thread_id"),
            route_id: field("route_id"), persistent_run_id: Some(field("persistent_run_id")), now_unix_ms: evidence["evaluation_time_unix_ms"].as_u64().unwrap() } };
    let history = History::default();
    let compile = |value, auth: Option<&Authority<'_>>| history.compile(&p, value, auth).map(|r| r.mode);
    let active = compile(body.clone(), Some(&auth));
    let absent = compile(body.clone(), None);
    let mut mixed = body.clone();
    mixed["reasoning"]["effort"] = json!("persistent");
    let conflated = compile(mixed, Some(&auth));
    let mut fixed = body.clone();
    fixed["reasoning"] = json!({"effort":"persistent"});
    let invalid = compile(fixed, Some(&auth));
    let unknown = Store(store.0.clone(), None);
    auth.store = &unknown;
    let budget = compile(body.clone(), Some(&auth));
    auth.store = &store;
    auth.context.persistent_run_id = Some("other-run");
    let wrong = compile(body.clone(), Some(&auth));
    auth.context.persistent_run_id = Some(field("persistent_run_id"));
    auth.context.now_unix_ms = store.0.expires_at_unix_ms;
    let expired = compile(body, Some(&auth));
    Ok(receipt(active == Ok(Mode::Persistent) && absent == Err("AUTHORIZATION_REQUIRED") && conflated == Err("INVALID_PERSISTENT_MODE")
        && invalid == Err("UNAUTHORIZED_EFFORT") && budget == Err("BUDGET_UNKNOWN") && wrong == Err("PERSISTENT_RUN_ID_MISMATCH") && expired == Err("GRANT_INACTIVE"),
        format!("{active:?}/{absent:?}/{conflated:?}/{invalid:?}/{budget:?}/{wrong:?}/{expired:?}")))
}

impl ProductionConformanceDriver for Driver {
    fn execute_fixture(&mut self, _: &Path, _: &FixtureInputDescriptor, value: Value) -> TestResult<FixtureObservation> {
        let mut state: PendingEffects = serde_json::from_value(value["state"].clone())?;
        let earlier = state.earlier_completed_effect_refs.clone();
        let proposal: Proposal = serde_json::from_value(value["input"].clone())?;
        let result = OmpAcpSupport::admit_response(&mut state, &proposal);
        Ok(FixtureObservation {
            accepted: result.is_ok(), code: result.err().unwrap_or("RESPONSE_ALLOWED").into(),
            assertions: BTreeMap::from([("effect-boundary".into(), receipt(!state.pending_local_mutation
                && earlier == state.earlier_completed_effect_refs && result.ok().flatten().is_some() == (proposal.status == "completed"),
                format!("released={:?}, preserved={:?}", result.ok().flatten(), state.earlier_completed_effect_refs)))])
        })
    }

    fn registered_scenarios(&self) -> Vec<String> {
        ["h1_01","h1_02","h1_03","h1_04","h1_05","h1_06","h1_07","h1_08",
         "h2_01","h2_02","h2_03","h2_04","h2_05","h2_06","h3_01","h3_02","h3_03","h3_04","h3_05","h3_06","h3_07","h3_08",
         "h4_01","h4_02","h4_03","h4_04","h4_05","h4_06","h5_01","h5_02","h5_03","h5_04","h5_05","h5_06",
         "h6_01","h6_02","h6_03","h6_04","h6_05","h6_06"]
            .into_iter().map(str::to_owned).collect()
    }

    fn execute_scenario(&mut self, layer: &Path, scenario: &str) -> TestResult<ScenarioObservation> {
        if scenario == "h3_03" {
            return super::control::server_observation(scenario);
        }
        let dir = layer.join("wire");
        if matches!(scenario, "h3_05" | "h3_07" | "h4_04") {
            return recovery::observe(&dir, scenario);
        }
        let mut standard: Value = read_json(&dir.join("wire-standard.example.json"))?;
        let mut settings = profile();
        let mut history = History::default();
        let profile: Profile = serde_json::from_value(settings.clone())?;
        let mut response = completed();
        let observation = match scenario {
            "h2_01" => {
                let config = profile.session_config()?;
                let model = format!("openai/{}:medium", standard["model"].as_str().unwrap());
                receipt(config["modelRoles"] == json!({"default":model}) && config["tier"]["openai"] == "default"
                    && config["retry"]["enabled"] == false && config["compaction"]["enabled"] == false,
                    config.to_string())
            }
            "h2_02" | "h4_03" => {
                let mut observations = Vec::new();
                for index in 0..=5 {
                    if index != 0 {
                        settings["worker"] = json!({"role":"leaf","taskId":format!("worker-{index}"),"workItemId":"step","revision":"rev"});
                    }
                    let p: Profile = serde_json::from_value(settings.clone())?;
                    let config = p.session_config()?;
                    observations.push((config["advisor"]["enabled"] == false,
                        p.admit_call(false, false, false), p.admit_call(true, true, false), p.admit_call(true, false, false)));
                }
                receipt(observations.iter().all(|(off, before, extra, ordinary)|
                    *off && before.is_err() && extra.is_err() && ordinary.is_ok()), format!("{observations:?}"))
            }
            "h3_08" => {
                let request = history.compile(&profile, standard, None)?;
                history.commit(&request, &response)?;
                tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(output::evidence(scenario))?
            }
            name if name.starts_with("h4_") => output::worker(name, standard)?,
            name if name.starts_with("h5_") => tokio::runtime::Builder::new_current_thread()
                .enable_all().build()?.block_on(output::evidence(name))?,
            name if name.starts_with("h6_") => output::visual(name)?,
            "h1_01" => {
                let outcomes = ["default", "priority", "auto", "other", "batch", "flex", "fast", "ultrafast"].map(|tier| {
                    standard["service_tier"] = json!(tier);
                    history.compile(&profile, standard.clone(), None).map(|r| r.mode)
                });
                receipt(outcomes[0] == Ok(Mode::Standard) && outcomes[1..].iter().all(|v| *v == Err("UNVERIFIED_ROUTE")), format!("{outcomes:?}"))
            }
            "h1_02" => {
                let mut background: Value = read_json(&dir.join("wire-background.example.json"))?;
                settings["model"] = background["model"].clone();
                settings["effort"] = json!("low");
                settings["allowedEfforts"] = json!(["low"]);
                settings["windows"] = json!(["2h","8h"]);
                settings["cacheKey"] = background["prompt_cache_key"].clone();
                settings["batch"] = json!(true);
                let p = serde_json::from_value(settings)?;
                let modes = ["8h","2h","1h"].map(|window| {
                    background["background_options"]["completion_window"] = json!(window);
                    history.compile(&p, background.clone(), None).map(|r| r.mode)
                });
                background["background_options"]["completion_window"] = json!("2h");
                background["service_tier"] = json!("priority");
                let blocked = history.compile(&p, background, None).is_err();
                let submission: Value = read_json(&dir.join("wire-batch.example.json"))?;
                let rows = fs::read_to_string(dir.join("wire-batch.requests.example.jsonl"))?;
                let counts = BTreeMap::from([("example-objective-003:work-item-01".into(), 100)]);
                let batch = |s: &str| validate_batch(&p, &submission, s, BatchUpload { file_id: "file-example-uploaded-batch-input", digest: Sha256::digest(rows.as_bytes()).into(), input_tokens: &counts });
                let status = batch(&rows);
                receipt(modes == [Ok(Mode::Background8h),Ok(Mode::Background2h),Err("UNVERIFIED_WINDOW")] && blocked && status == Ok(Mode::Batch) && batch(&rows.repeat(2)).is_err(), format!("{modes:?}/{blocked}/{status:?}"))
            }
            "h1_03" | "h1_08" => {
                settings["configurationUpdate"] = json!(scenario == "h1_08");
                let p = serde_json::from_value(settings)?;
                standard["store"] = json!(true);
                let request = history.compile(&p, standard, None)?;
                history.commit(&request, &response)?;
                let update: Value = read_json(&dir.join("wire-effort-update.example.json"))?;
                let state: Value = read_json(&dir.join("wire-effort-update.state.json"))?;
                let result = history.compile(&p, update.clone(), None);
                if scenario == "h1_03" {
                    let code = result.err();
                    receipt(code == Some("INVALID_UPDATE"), format!("{code:?}"))
                } else {
                    let request = result?;
                    response["reasoning"] = json!({"effort":"medium"});
                    let usage = history.commit(&request, &response)?;
                    let effort = history.effective_effort.as_deref();
                    receipt(effort == state["effective_effort_after"].as_str() && response["reasoning"]["effort"] == state["request_level_effort"] && usage.input_tokens.is_none(), format!("effective={effort:?}, usage={usage:?}"))
                }
            }
            "h1_04" | "h1_05" => {
                let first = history.compile(&profile, standard.clone(), None)?;
                response["usage"] = json!({"input_tokens_details":{"cached_tokens":0}});
                let miss = history.commit(&first, &response)?;
                let input = standard["input"].as_array_mut().unwrap();
                input.extend(response["output"].as_array().unwrap().iter().cloned());
                input.push(json!({"role":"user","content":"Next"}));
                let next = history.compile(&profile, standard.clone(), None)?;
                standard["input"][2]["encrypted_content"] = json!("tampered");
                let rejected = history.compile(&profile, standard, None).err();
                response["usage"]["input_tokens_details"]["cached_tokens"] = json!(1024);
                let hit = history.commit(&next, &response)?;
                receipt(rejected == Some("HISTORY_CHANGED") && miss.cached_read_tokens == Some(0) && hit.cached_read_tokens == Some(1024) && hit.cached_write_tokens.is_none(), format!("{rejected:?} {miss:?} {hit:?}"))
            }
            "h1_06" | "h1_07" => {
                standard["tools"] = json!([{"type":"function","name":"read"}]);
                let request = history.compile(&profile, standard, None)?;
                response["output"] = json!([{"type":"function_call","name":"read","arguments":"{\"path\":"}]);
                let stream = b"data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":0,\"delta\":\"{\"}\n\ndata: {\"type\":\"response.incomplete\"}\n\n";
                let truncated = terminal(stream).err();
                let incomplete = history.commit(&request, &response).err();
                response["output"] = json!([{"type":"message","content":[{"type":"refusal","refusal":"access denied"}]}]);
                let refusal = history.commit(&request, &response).err();
                receipt(truncated == Some("INCOMPLETE_OUTPUT") && incomplete == truncated && refusal == Some("PROVIDER_REFUSAL") && history.effective_effort.is_none(), format!("{truncated:?}/{incomplete:?}/{refusal:?}"))
            }
            "h2_03" => {
                standard["model"] = json!("other-provider/model");
                let denied = history.compile(&profile, standard, None).err();
                receipt(denied == Some("UNVERIFIED_ROUTE"), format!("{denied:?}"))
            }
            "h2_04" => {
                let optional: Value = read_json(&dir.join("wire-background.example.json"))?;
                let missing = history.compile(&profile, optional, None).err();
                let primary = history.compile(&profile, standard, None).map(|r| r.mode);
                receipt(missing == Some("UNVERIFIED_ROUTE") && primary == Ok(Mode::Standard), format!("{missing:?}/{primary:?}"))
            }
            "h2_05" => persistent(&dir)?,
            "h2_06" => {
                settings["allowedEfforts"] = json!([]);
                let p: Profile = serde_json::from_value(settings)?;
                let status = p.verify("/run/current-system/sw/bin/omp", "approval-required");
                receipt(status == Err("UNVERIFIED_ROUTE"), format!("{status:?}"))
            }
            "h3_01" => {
                standard["instructions"] = json!("bounded current task");
                standard["tools"] = json!([{"type":"function","name":"read","parameters":{"type":"object","required":["path"]}}]);
                let request = history.compile(&profile, standard.clone(), None)?;
                let payload = request.count_input();
                let complete = ["input","tools","model","instructions","reasoning"].iter().all(|key| payload[*key] == standard[*key]);
                let decision = profile.admit_count(Phase::default(), 271999 + 100);
                receipt(complete && decision == Err("HARD_CHECKPOINT_REQUIRED"), format!("counted fields={}, {decision:?}", payload.as_object().unwrap().len()))
            }
            "h3_06" => {
                let first = history.compile(&profile, standard.clone(), None)?;
                history.commit(&first, &response)?;
                let input = standard["input"].as_array_mut().unwrap();
                input.extend(response["output"].as_array().unwrap().iter().cloned());
                input.push(json!({"role":"user","content":"Worker A and B evidence"}));
                let count = history.compile(&profile, standard.clone(), None)?.count_input();
                standard["input"].as_array_mut().unwrap().remove(1);
                let changed = history.compile(&profile, standard, None).err();
                receipt(count["input"].as_array().unwrap().len() == 5 && changed == Some("HISTORY_CHANGED"), format!("caller history: {changed:?}"))
            }
            "h3_02" | "h3_04" => {
                if scenario == "h3_02" { settings["contextWindow"] = json!(116384); }
                let p: Profile = serde_json::from_value(settings)?;
                let input = if scenario == "h3_02" { 100001 } else { 272001 };
                let status = p.admit_count(Phase::default(), input);
                receipt(status == Err("HARD_CHECKPOINT_REQUIRED"), format!("{input}: {status:?}"))
            }
            _ => return Err("unregistered scenario".into()),
        };
        let id = scenario.to_ascii_uppercase().replace('_', "-");
        Ok(ScenarioObservation { executed: true, assertions: BTreeMap::from([(format!("{id}:1"), observation)]) })
    }
}

#[test]
fn wire_examples_and_harness_fixtures() -> TestResult {
    let layer = super::load_corpus()?.pop().unwrap();
    for fixture in layer.fixtures {
        let observed = Driver.execute_fixture(&layer.path, &fixture.descriptor, fixture.input)?;
        assert_eq!(observed.accepted, fixture.expected_valid);
        assert_eq!(observed.code, fixture.expected.unwrap().code);
        observed.assertions.values().try_for_each(super::check_receipt)?;
    }
    for scenario in Driver.registered_scenarios() {
        for assertion in Driver.execute_scenario(&layer.path, &scenario)?.assertions.values() {
            assert!(assertion.passed, "{scenario}: {:?}", assertion.evidence_refs);
        }
    }
    Ok(())
}
