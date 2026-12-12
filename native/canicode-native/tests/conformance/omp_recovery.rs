use super::{Authority, ScenarioObservation, Store, TestResult, profile, read_json, receipt};
use canicode_native::{
    contracts::canicode_policy::{AuthorityContext, Role},
    policy::wire_guard::{History, Job, Mode, Profile},
    provider::acp::{Phase, recovery::Continuation},
};
use serde_json::{Value, json};
use std::path::Path;

pub fn observe(dir: &Path, scenario: &str) -> TestResult<ScenarioObservation> {
    let evidence: Value = read_json(&dir.join("wire-persistent.authorization.json"))?;
    let grant = read_json(&dir.join("grants/persistent.example.json"))?;
    let capability = read_json(&dir.join("capabilities/persistent.example.json"))?;
    let committed = evidence["observed_and_reserved_usd_micros"].as_str().unwrap().parse::<u128>()?;
    let store = Store(grant, Some(committed));
    let now = evidence["evaluation_time_unix_ms"].as_u64().unwrap();
    let mut auth = Authority { capability: &capability, store: &store, grant_ref: &store.0.grant_id,
        context: AuthorityContext { role: &Role::Main, objective_id: &store.0.objective_id,
            thread_id: store.0.thread_id.as_deref().unwrap(), route_id: &store.0.route_id,
            persistent_run_id: store.0.persistent_run_id.as_deref(), now_unix_ms: now } };
    let ordinary: Continuation = serde_json::from_value(json!({
        "role":"leaf", "owner":"coordinator", "permission_scope":"read-only", "inference_memory":false,
        "effective_effort":"medium", "objective_deadline_ms":now+100_000_000, "spent_micros":1_000_000,
        "retry_refs":["attempt-1"], "effects":{"op1":"completed","op2":"reconcile"},
        "checkpoint":{
            "schema_version":"1.1", "checkpoint_id":"cp1", "objective_id":store.0.objective_id,
            "work_item_id":"work1", "task_id":"task1", "session_id":"old", "session_generation":8,
            "created_at_unix_ms":now, "workspace_manifest_ref":"files", "revision_id":"candidate",
            "operation_refs":["op1","op2"], "gate_refs":["gate"], "grant_refs":[],
            "remaining_budget_usd_micros":"7000000", "policy_version":"1.1", "capability_snapshot_ref":"snapshot",
            "semantic":{"decisions":["keep receipts"],"constraints":["no mutation"],"artifact_refs":["log"],
                "completed_check_refs":["targeted"],"next_action":"reconcile","open_questions":[]}
        }
    }))?;
    let mut persistent: Continuation = serde_json::from_slice(&serde_json::to_vec(&ordinary)?)?;
    persistent.role = Role::Main;
    persistent.effective_effort = store.0.permitted_effort.clone();
    persistent.checkpoint.persistent_run_id.clone_from(&store.0.persistent_run_id);
    persistent.checkpoint.absolute_authorization_expiry_unix_ms = Some(store.0.expires_at_unix_ms);
    persistent.checkpoint.grant_refs.push(store.0.grant_id.clone());
    let original_remaining = persistent.remaining_ms(now)?;
    let worker = ordinary.replace(8, "replacement".into(), now, None)?;
    let resumed = persistent.replace(8, "fresh".into(), now, Some(&auth))?;
    let id = scenario.to_ascii_uppercase().replace('_', "-");
    let mut result = ScenarioObservation { executed: true, assertions: Default::default() };
    let mut record = |index: usize, passed, details| {
        result.assertions.insert(format!("{id}:{index}"), receipt(passed, details));
    };
    match scenario {
        "h4_04" => {
            record(1, worker.role == Role::Leaf && worker.owner == "coordinator" && worker.permission_scope == "read-only"
                && !worker.inference_memory && worker.checkpoint.objective_id == store.0.objective_id
                && worker.checkpoint.session_generation == 9 && worker.checkpoint.session_id == "replacement",
                format!("{:?}:{}:{}:{}", worker.role, worker.owner, worker.permission_scope, worker.checkpoint.session_generation));
        }
        "h3_05" => {
            let profile: Profile = serde_json::from_value(profile())?;
            let turns = profile.admit_count(Phase { turns: 35, active_ms: 0 }, 1);
            let mut active = Phase::default();
            let mut job = Job::new(Mode::Background8h, "job", None)?;
            job.observe(&mut active, "job", "queued", 4_000_000)?;
            let waiting = profile.admit_count(active, 1);
            let duration = job.observe(&mut active, "job", "in_progress", 7_600_000);
            record(1, turns == Err("HARD_CHECKPOINT_REQUIRED") && duration == turns, format!("{turns:?}/{duration:?}"));
            record(2, waiting.is_ok() && job.queued_ms == 4_000_000 && active.active_ms == 3_600_000,
                format!("queue={} active={}", job.queued_ms, active.active_ms));
            let mut expiring = Job::new(Mode::Persistent, "persistent", Some(original_remaining))?;
            let expired = expiring.observe(&mut Phase::default(), "persistent", "queued", original_remaining);
            record(3, expired == Err("ABSOLUTE_DEADLINE"), format!("{expired:?}"));
            let remaining = resumed.remaining_ms(now + 4_000_000)?;
            record(4, remaining == original_remaining - 4_000_000 && resumed.spent_micros == 1_000_000,
                format!("remaining_ms={remaining} spent={}", resumed.spent_micros));
        }
        "h3_07" => {
            let first = worker.admit_operation("op1");
            let unknown = worker.admit_operation("op2");
            record(1, first == Err("ALREADY_COMPLETED") && unknown == Err("RECONCILIATION_REQUIRED")
                && worker.checkpoint.gate_refs == ["gate"] && worker.retry_refs == ["attempt-1"]
                && worker.checkpoint.semantic.constraints == ["no mutation"], format!("{first:?}/{unknown:?}"));
            auth.context.now_unix_ms += 1;
            let next: Continuation = serde_json::from_slice(&serde_json::to_vec(&resumed)?)?;
            let steered = next.replace(9, "steered".into(), now + 1, Some(&auth))?;
            record(2, steered.checkpoint.persistent_run_id == store.0.persistent_run_id && steered.remaining_ms(now+1)? == original_remaining-1
                && steered.spent_micros == resumed.spent_micros && steered.checkpoint.remaining_budget_usd_micros.as_ref().unwrap().value() == 7_000_000,
                format!("generation={} remaining_ms={}", steered.checkpoint.session_generation, steered.remaining_ms(now+1)?));
            let mut body: Value = read_json(&dir.join("wire-persistent.example.json"))?;
            let mut config = profile();
            config["cacheKey"] = body["prompt_cache_key"].clone();
            let profile = serde_json::from_value(config)?;
            let history = History::default();
            let admitted = history.compile(&profile, body.clone(), Some(&auth))?.mode;
            body["maxDurationSeconds"] = json!(3600);
            let injected = history.compile(&profile, body, Some(&auth)).err();
            record(3, admitted == Mode::Persistent && injected == Some("UNAPPROVED_FIELD"), format!("{admitted:?}/{injected:?}"));
            let exhausted = Store(store.0.clone(), Some(u128::from(store.0.spend_ceiling_usd_micros.value())+1));
            auth.store = &exhausted;
            let spend = resumed.replace(9, "over".into(), now+1, Some(&auth)).err();
            let expired = steered.replace(10, "expired".into(), store.0.expires_at_unix_ms, Some(&auth)).err();
            record(4, spend == Some("BUDGET_EXHAUSTED") && expired == Some("ABSOLUTE_DEADLINE"), format!("{spend:?}/{expired:?}"));
        }
        _ => return Err("unregistered checkpoint scenario".into()),
    }
    Ok(result)
}
