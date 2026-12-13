use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn profile() -> Profile {
    serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../config/canicode/omp/wire-profile.example.json"))).unwrap()
}

fn standard() -> Value {
    serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/conformance/fixtures/03-harness-adapters/omp-openai/wire/wire-standard.example.json"))).unwrap()
}

fn assert_effort(profile: &Profile, expected: &str) {
    let config = profile.session_config().unwrap();
    assert_eq!(config["defaultThinkingLevel"], expected);
    assert_eq!(config["modelRoles"]["default"], format!("openai/{}:{expected}", profile.model));
    let mut body = standard();
    body["prompt_cache_key"] = json!(profile.cache_key);
    body["input"][0]["content"] = json!(profile.developer);
    body["reasoning"]["effort"] = json!(expected);
    assert!(History::default().compile(profile, body.clone(), None).is_ok());
    body["reasoning"]["effort"] = json!(if expected == "high" { "medium" } else { "high" });
    assert_eq!(History::default().compile(profile, body, None).err(), Some("UNAUTHORIZED_EFFORT"));
}

#[test]
fn wire_only_binds_selected_effort_without_policy_fields() {
    let mut input: Open = serde_json::from_value(json!({
        "binary": profile().binary, "runtimeMode": "approval-required", "effort": "high"
    })).unwrap();
    assert_effort(&input.bind_profile(profile(), false).unwrap(), "high");
    input.effort = None;
    assert_effort(&input.bind_profile(profile(), false).unwrap(), "medium");
    let wire_only = input.bind_profile(profile(), false).unwrap();
    for (tokens, expected) in [
        (209_999, Ok(())),
        (210_000, Err("CHECKPOINT_REQUIRED")),
        (272_000, Err("CHECKPOINT_REQUIRED")),
        (272_001, Err("HARD_CHECKPOINT_REQUIRED")),
    ] {
        assert_eq!(wire_only.admit_count(Phase::default(), tokens), expected, "{tokens}");
    }
    input.effort = Some("low".into());
    assert!(input.bind_profile(profile(), false).is_err());
    input.effort = None;
    input.model = Some(profile().model);
    assert!(input.bind_profile(profile(), false).is_err());
}

#[cfg(feature="policy-openai")]
fn commissioned_pack() -> crate::policy::openai::Pack {
    use crate::policy::{openai::Pack, pack_settings::ObservationStatus};
    let mut pack = Pack::load(std::path::Path::new(concat!(
        env!("CARGO_MANIFEST_DIR"), "/../../config/canicode/policy-packs/openai-astra-sol"
    ))).unwrap();
    pack.document.settings.enabled = true;
    pack.document.settings.objective_budget_usd_micros = serde_json::from_value(json!("50000")).unwrap();
    pack.capabilities.account_verified = true;
    pack.capabilities.production_ready = true;
    pack.capabilities.observed_at = Some("offline-test".into());
    pack.capabilities.canicode_commit = Some("offline-test".into());
    pack.capabilities.adapter_version = Some("offline-test".into());
    for route in &mut pack.capabilities.routes {
        route.account_available = ObservationStatus::Supported;
        route.exact_input_count = ObservationStatus::Supported;
    }
    pack
}

#[cfg(feature="policy-openai")]
#[tokio::test]
async fn commissioned_wire_enforces_pack_context_before_inference() {
    let mut pack = commissioned_pack();
    let limits = &mut pack.document.settings.context;
    limits.input_hard_tokens = 100_000;
    limits.input_soft_tokens = 50_000;
    limits.output_reserve_tokens = 20_000;
    limits.checkpoint_reserve_tokens = 12_000;
    pack.validate().unwrap();
    let model = pack.binding("primary").unwrap().display_model_id.as_str();
    let governed = bind(&pack, profile(), model, None, None).unwrap();
    let phase = Phase::default();
    let soft = Err("CHECKPOINT_REQUIRED");
    let hard = Err("HARD_CHECKPOINT_REQUIRED");
    for (tokens, expected) in [(49_999, Ok(())), (50_000, soft), (100_000, soft), (100_001, hard)] {
        assert_eq!(governed.admit_count(phase, tokens), expected, "{tokens}");
    }

    // The total window, rather than the more generous input caps, limits this route.
    let mut tight_window = profile();
    tight_window.context_window = 80_000;
    let constrained = bind(&pack, tight_window, model, None, None).unwrap();
    for (tokens, expected) in [(47_999, Ok(())), (48_000, soft), (60_000, soft), (60_001, hard)] {
        assert_eq!(constrained.admit_count(phase, tokens), expected, "{tokens}");
    }

    let mut tight_profile = profile();
    tight_profile.context_window = 100_000;
    tight_profile.reserved_output = 30_000;
    tight_profile.route_max_input = 65_000;
    let constrained = bind(&pack, tight_profile, model, None, None).unwrap();
    assert_eq!(constrained.admit_count(phase, 65_000), soft);
    assert_eq!(constrained.admit_count(phase, 65_001), hard);
    let mut tight_reserve = profile();
    tight_reserve.context_window = 80_000;
    tight_reserve.reserved_output = 30_000;
    let constrained = bind(&pack, tight_reserve, model, None, None).unwrap();
    assert_eq!(constrained.admit_count(phase, 37_999), Ok(()));
    assert_eq!(constrained.admit_count(phase, 38_000), soft);
    assert_eq!(constrained.admit_count(phase, 50_001), hard);

    struct OversizedCount;
    impl Upstream for OversizedCount {
        async fn request(&self, path: &str, _: Option<&Value>) -> Check<Bytes> {
            assert_eq!(path, "/v1/responses/input_tokens");
            Ok(Bytes::from_static(br#"{"input_tokens":150000}"#))
        }
    }

    let mut body = standard();
    body["model"] = json!(governed.model);
    body["input"][0]["content"] = json!(governed.developer);
    body["prompt_cache_key"] = json!(governed.cache_key);
    let mut excessive_output = body.clone();
    excessive_output["max_output_tokens"] = json!(16_385);
    assert_eq!(
        History::default().compile(&governed, excessive_output, None).err(),
        Some("UNSAFE_LIMIT")
    );
    let mut sessions = Sessions::default();
    let endpoint = sessions.listen(governed, OversizedCount).await.unwrap();
    transition(&mut sessions, &endpoint, "begin");
    let response = send(&endpoint, endpoint["token"].as_str().unwrap(), body).await;
    assert!(response.starts_with("HTTP/1.1 400"), "{response}");
    let receipt = transition(&mut sessions, &endpoint, "finish");
    assert_eq!(receipt["failure"], "HARD_CHECKPOINT_REQUIRED");
    assert_eq!(receipt["requests"], json!([]));
}

#[cfg(feature="policy-openai")]
#[tokio::test]
async fn commissioned_wire_binds_phase_limits_and_preserves_delegated_effort() {
    use crate::policy::openai::RouteRequest;
    let mut pack = commissioned_pack();
    let phase = &mut pack.document.settings.phase;
    phase.soft_turns = 5;
    phase.hard_turns = 10;
    phase.soft_active_seconds = 60;
    phase.hard_active_seconds = 120;
    pack.validate().unwrap();
    let model = pack.binding("primary").unwrap().display_model_id.as_str();
    assert_effort(&bind(&pack, profile(), model, Some("high"), None).unwrap(), "high");
    assert_effort(&bind(&pack, profile(), model, None, None).unwrap(), "medium");

    let mut restrictive = profile();
    restrictive.allowed_efforts.retain(|effort| effort != "high");
    assert!(bind(&pack, restrictive, model, Some("high"), None).is_err());
    let mut permissive = profile();
    permissive.allowed_efforts.extend(["low".into(), "max".into()]);
    assert!(bind(&pack, permissive, model, Some("low"), None).is_err());
    let mut permissive = profile();
    permissive.allowed_efforts.push("max".into());
    assert!(bind(&pack, permissive, model, Some("max"), None).is_err());

    let input = json!({"model":model, "role":"leaf", "effort":"high", "mode":"standard",
        "grant":false, "isolated_read_only":false});
    let req: RouteRequest = serde_json::from_value(input.clone()).unwrap();
    let mut receipt = json!({"snapshot":pack.snapshot, "input":input, "plan":pack.route(&req).unwrap()});
    assert_effort(&bind(&pack, profile(), model, None, Some(&receipt.to_string())).unwrap(), "high");
    assert!(bind(&pack, profile(), model, Some("medium"), Some(&receipt.to_string())).is_err());
    receipt["snapshot"] = json!("stale");
    assert!(bind(&pack, profile(), model, None, Some(&receipt.to_string())).is_err());

    let governed = bind(&pack, profile(), model, None, None).unwrap();
    for (turns, active_ms, expected) in [
        (4, 59_999, Ok(())),
        (5, 0, Err("CHECKPOINT_REQUIRED")),
        (0, 60_000, Err("CHECKPOINT_REQUIRED")),
        (10, 0, Err("HARD_CHECKPOINT_REQUIRED")),
        (0, 120_000, Err("HARD_CHECKPOINT_REQUIRED")),
    ] {
        assert_eq!(governed.admit_count(Phase { turns, active_ms }, 100), expected);
    }
    let mut phase = Phase { turns: 1, active_ms: 1000 };
    let mut job = Job::new(Mode::Background2h, "job", None).unwrap()
        .with_phase_budget(governed.phase_budget, 1000);
    job.observe(&mut phase, "job", "queued", 201_000).unwrap();
    job.observe(&mut phase, "job", "in_progress", 319_999).unwrap();
    assert_eq!(job.observe(&mut phase, "job", "in_progress", 320_000), Err("HARD_CHECKPOINT_REQUIRED"));

    struct SuccessiveResponses(std::sync::atomic::AtomicU32);
    impl Upstream for SuccessiveResponses {
        async fn request(&self, path: &str, _: Option<&Value>) -> Check<Bytes> {
            match path {
                "/v1/responses/input_tokens" => Ok(Bytes::from_static(br#"{"input_tokens":100}"#)),
                "/v1/responses" => {
                    let id = self.0.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    Ok(Bytes::from(json!({
                        "id": format!("resp_{id}"), "status": "completed", "usage": {"input_tokens": 100},
                        "output": [{"type": "message", "content": [{"type": "output_text", "text": "ok"}]}],
                    }).to_string()))
                }
                _ => panic!("unexpected upstream {path}"),
            }
        }
    }

    let mut body = standard();
    body["model"] = json!(governed.model);
    body["input"][0]["content"] = json!(governed.developer);
    body["store"] = json!(true);
    let mut sessions = Sessions::default();
    let endpoint = sessions.listen(governed, SuccessiveResponses(Default::default())).await.unwrap();
    let token = endpoint["token"].as_str().unwrap();
    for index in 0..=5 {
        transition(&mut sessions, &endpoint, "begin");
        let response = send(&endpoint, token, body.clone()).await;
        let receipt = transition(&mut sessions, &endpoint, "finish");
        if index == 5 {
            assert!(response.starts_with("HTTP/1.1 400"), "{response}");
            assert_eq!(receipt["failure"], "CHECKPOINT_REQUIRED");
            assert_eq!(receipt["requests"], json!([]));
        } else {
            assert!(response.starts_with("HTTP/1.1 200"), "{response}");
            assert!(receipt["failure"].is_null());
            body["previous_response_id"] = receipt["requests"][0]["requestId"].clone();
            body["input"] = json!([{"role": "user", "content": "continue"}]);
        }
    }
}

#[derive(Clone)]
struct Transport {
    count: Option<u64>,
    reply: &'static str,
    calls: Arc<Mutex<Vec<(String, Value)>>>,
}

impl Upstream for Transport {
    async fn request(&self, path: &str, body: Option<&Value>) -> Check<Bytes> {
        self.calls.lock().unwrap().push((path.to_owned(), body.cloned().unwrap_or_default()));
        match path {
            "/v1/responses/input_tokens" => Ok(Bytes::from(json!({"input_tokens":self.count}).to_string())),
            "/v1/responses" => Ok(Bytes::from_static(self.reply.as_bytes())),
            _ => panic!("unexpected upstream {path}"),
        }
    }
}

fn transition(sessions: &mut Sessions, endpoint: &Value, action: &str) -> Value {
    sessions.turn(Turn { session_id: endpoint["sessionId"].as_str().unwrap().to_owned(), action: action.to_owned() }).unwrap()
}

async fn send(endpoint: &Value, token: &str, body: Value) -> String {
    let address = endpoint["baseUrl"].as_str().unwrap().strip_prefix("http://127.0.0.1:").unwrap().strip_suffix("/v1").unwrap();
    let mut socket = TcpStream::connect(format!("127.0.0.1:{address}")).await.unwrap();
    let payload = body.to_string();
    let request = format!("POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{address}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}", payload.len());
    socket.write_all(request.as_bytes()).await.unwrap();
    let mut result = String::new();
    socket.read_to_string(&mut result).await.unwrap();
    result
}

#[tokio::test]
async fn only_the_owning_turn_can_deliver_validated_output() {
    let mut sessions = Sessions::default();
    let transport = Transport { count: Some(180), calls: Default::default(), reply: r#"{"id":"resp1","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}],"usage":{"input_tokens":200,"output_tokens":8,"input_tokens_details":{"cached_tokens":0}}}"# };
    let first = sessions.listen(profile(), transport.clone()).await.unwrap();
    let second = sessions.listen(profile(), transport.clone()).await.unwrap();
    assert_ne!(first["baseUrl"], second["baseUrl"]);
    assert_ne!(first["token"], second["token"]);
    let token = first["token"].as_str().unwrap();
    assert!(send(&first, token, standard()).await.contains("409"));
    transition(&mut sessions, &first, "begin");
    assert!(send(&first, second["token"].as_str().unwrap(), standard()).await.contains("401"));
    let mut body = standard();
    body["prompt_cache_key"] = json!("transient-session-id");
    body["max_output_tokens"] = json!(128000);
    body["tools"] = json!([{"type":"function","name":"task"},{"type":"function","name":"bash"},{"type":"function","name":"read"}]);
    body["input"].as_array_mut().unwrap().remove(0);
    assert!(send(&first, token, body).await.starts_with("HTTP/1.1 200"));
    let receipt = transition(&mut sessions, &first, "finish");
    assert!(receipt["failure"].is_null());
    assert_eq!(receipt["usage"]["cachedReadTokens"], 0);
    assert!(receipt["usage"]["cachedWriteTokens"].is_null());
    assert_eq!(receipt["requests"], json!([{"requestId":"resp1", "usage":receipt["usage"]}]));
    assert_eq!(receipt["effectiveEffort"], "medium");
    let calls = transport.calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].0, "/v1/responses/input_tokens");
    assert_eq!(calls[0].1["input"][0]["role"], "developer");
    assert_eq!(calls[1].1["max_output_tokens"], 16384);
    assert_eq!(calls[1].1["prompt_cache_key"], profile().cache_key);
    for key in ["input", "tools", "model", "reasoning"] { assert_eq!(calls[0].1[key], calls[1].1[key]); }
    assert_eq!(calls[1].1["tools"], json!([{"type":"function","name":"read"}]));
    transition(&mut sessions, &second, "begin");
    assert_eq!(transition(&mut sessions, &second, "finish")["failure"], "UNVERIFIED_ROUTE");
    assert_eq!(transition(&mut sessions, &first, "close")["requests"], json!([]));
    assert_eq!(sessions.0.len(), 1);
}

#[tokio::test]
async fn incomplete_streams_and_missing_counts_poison_even_a_masked_end_turn() {
    for (count, reply, code) in [
        (None, "", "COUNT_UNAVAILABLE"), (Some(272001), "", "HARD_CHECKPOINT_REQUIRED"),
        (Some(210000), "", "CHECKPOINT_REQUIRED"),
        (Some(5), "data: {\"type\":\"response.incomplete\"}\n\n", "INCOMPLETE_OUTPUT"),
        (Some(5), "data: {\"type\":\"response.output_text.delta\",\"delta\":\"unsafe\"}\n\n", "TRUNCATED_TRANSPORT"),
        (Some(5), "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"incomplete\"}}\n\n", "INCOMPLETE_OUTPUT"),
    ] {
        let mut sessions = Sessions::default();
        let transport = Transport { count, reply, calls: Default::default() };
        let endpoint = sessions.listen(profile(), transport.clone()).await.unwrap();
        transition(&mut sessions, &endpoint, "begin");
        let mut body = standard();
        body["stream"] = json!(true);
        let response = send(&endpoint, endpoint["token"].as_str().unwrap(), body).await;
        assert!(response.contains(code));
        assert!(!response.contains("unsafe"));
        assert!(response.starts_with("HTTP/1.1 400"), "{response}");
        assert_eq!(transition(&mut sessions, &endpoint, "finish")["failure"], code);
        assert_eq!(transport.calls.lock().unwrap().len(), if reply.is_empty() { 1 } else { 2 });
    }
}

#[test]
fn only_the_exact_governed_delegate_is_eligible_for_coordinators_and_main() {
    for role in [Some(Role::Main), Some(Role::Coordinator), Some(Role::Leaf), Some(Role::Reviewer), None] {
        let mut p = profile();
        let privileged = matches!(role, Some(Role::Main | Role::Coordinator));
        p.role = role;
        p.tools.push(T3_DELEGATE.into());
        p.approvals.insert(T3_DELEGATE.into(), "ask".into());
        let mut body = standard();
        body["tools"] = json!([{"type":"function","name":T3_DELEGATE}]);
        let mut history = History::default();
        let compiled = history.compile(&p, body, None);
        assert_eq!(compiled.is_ok(), privileged);
        assert_eq!(p.verify(&p.binary, &p.runtime_mode).is_ok(), privileged);
        if let Ok(request) = compiled {
            history.commit(&request, &json!({"id":"r","status":"completed","output":[
                {"type":"function_call","name":T3_DELEGATE,"arguments":"{}"}
            ]})).unwrap();
        }
        p.approvals.insert(T3_DELEGATE.into(), "deny".into());
        assert!(!p.permits_tool(T3_DELEGATE));
        for name in ["task", "delegate_task", "mcp__t3_code__delegate_task", "mcp__other_delegate_task", "mcp__t3_code_delegate_task_extra"] {
            p.tools.push(name.into());
            p.approvals.insert(name.into(), "ask".into());
            assert!(!p.permits_tool(name), "{name}");
        }
    }
}

#[tokio::test]
async fn refused_and_invalid_output_keep_the_wire_receipt_without_delivering_output() {
    for (stream, reply, code) in [
        (false, r#"{"id":"r","status":"completed","output":[{"type":"message","content":[{"type":"refusal","refusal":"hidden"}]}],"usage":{"input_tokens":8,"input_tokens_details":{"cached_tokens":0}}}"#, "PROVIDER_REFUSAL"),
        (false, r#"{"id":"r","status":"completed","output":[],"usage":{"input_tokens":8,"input_tokens_details":{"cached_tokens":0}}}"#, "INCOMPLETE_OUTPUT"),
        (false, r#"{"id":"r","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"hidden"}]}],"usage":{"input_tokens":8,"input_tokens_details":{"cached_tokens":0}}}"#, "INVALID_WORKER_RESULT"),
        (true, "data: {\"type\":\"response.incomplete\",\"response\":{\"id\":\"r\",\"status\":\"incomplete\",\"usage\":{\"input_tokens\":8,\"input_tokens_details\":{\"cached_tokens\":0}}}}\n\n", "INCOMPLETE_OUTPUT"),
        (true, concat!("data: {\"type\":\"response.refusal.delta\",\"delta\":\"hidden\"}\n\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"r\",\"status\":\"completed\",\"usage\":{\"input_tokens\":8,\"input_tokens_details\":{\"cached_tokens\":0}}}}\n\n"), "PROVIDER_REFUSAL"),
    ] {
        let mut sessions = Sessions::default();
        let mut p = profile();
        if code == "INVALID_WORKER_RESULT" {
            p.worker = Some(Worker { role: Role::Leaf, task_id: "a".into(), work_item_id: "w".into(), revision: "v1".into() });
        }
        let endpoint = sessions.listen(p, Transport { count: Some(5), reply, calls: Default::default() }).await.unwrap();
        transition(&mut sessions, &endpoint, "begin");
        let mut body = standard();
        body["stream"] = json!(stream);
        let response = send(&endpoint, endpoint["token"].as_str().unwrap(), body.clone()).await;
        assert!(response.starts_with("HTTP/1.1 400") && response.contains(code) && !response.contains("hidden"), "{response}");
        assert!(send(&endpoint, endpoint["token"].as_str().unwrap(), body).await.starts_with("HTTP/1.1 409"));
        let receipt = transition(&mut sessions, &endpoint, "finish");
        assert_eq!(receipt["failure"], code);
        let usage = json!({"inputTokens":8,"outputTokens":null,"cachedReadTokens":0,"cachedWriteTokens":null,"thoughtTokens":null});
        assert_eq!(receipt["usage"], usage);
        assert_eq!(receipt["requests"], json!([{"requestId":"r","usage":usage}]));
        assert_eq!(transition(&mut sessions, &endpoint, "close")["requests"], json!([]));
    }
}

#[test]
fn streamed_tool_deltas_must_match_the_terminal_proposal() {
    let mut stream = String::new();
    let call = json!({"type":"function_call","call_id":"c","name":"read","arguments":"{}"});
    let mut added = call.clone();
    added["arguments"] = json!("");
    for event in [
        json!({"type":"response.output_item.added","output_index":0,"item":added}),
        json!({"type":"response.function_call_arguments.delta","output_index":0,"delta":"{}"}),
        json!({"type":"response.function_call_arguments.done","output_index":0,"arguments":"{}"}),
        json!({"type":"response.output_item.done","output_index":0,"item":call}),
        json!({"type":"response.completed","response":{"status":"completed","output":[call]}}),
    ] {
        stream.push_str(&format!("data: {event}\n\n"));
    }
    assert_eq!(terminal(stream.as_bytes()).unwrap()["output"][0], call);
    let changed = stream.replacen("\"read\"", "\"task\"", 1);
    assert_eq!(terminal(changed.as_bytes()).unwrap_err(), "INCOMPLETE_OUTPUT");
}

#[tokio::test]
async fn confirmed_stop_drains_the_exchange_then_allows_a_new_prompt() {
    struct Paused {
        started: Arc<tokio::sync::Notify>,
        first: std::sync::atomic::AtomicBool,
        transport: Transport,
    }
    impl Upstream for Paused {
        async fn request(&self, path: &str, body: Option<&Value>) -> Check<Bytes> {
            if path == "/v1/responses" && self.first.swap(false, std::sync::atomic::Ordering::Relaxed) {
                self.started.notify_one();
                return std::future::pending().await;
            }
            self.transport.request(path, body).await
        }
    }
    let mut sessions = Sessions::default();
    let started = Arc::new(tokio::sync::Notify::new());
    let endpoint = sessions.listen(profile(), Paused {
        started: started.clone(),
        first: true.into(),
        transport: Transport { count: Some(5), calls: Default::default(),
            reply: r#"{"id":"next","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}],"usage":{"input_tokens":8}}"# },
    }).await.unwrap();
    let token = endpoint["token"].as_str().unwrap();
    transition(&mut sessions, &endpoint, "begin");
    let mut request = std::pin::pin!(send(&endpoint, token, standard()));
    tokio::select! {
        response = &mut request => panic!("unexpected early response: {response}"),
        _ = started.notified() => {}
    }
    transition(&mut sessions, &endpoint, "cancel");
    assert_eq!(transition(&mut sessions, &endpoint, "finish_cancelled")["failure"], "CANCELLED");
    let id = endpoint["sessionId"].as_str().unwrap();
    assert!(sessions.turn(Turn { session_id: id.into(), action: "begin".into() }).is_err());
    assert!(timeout(Duration::from_secs(5), request).await.unwrap().contains("CANCELLED"));
    transition(&mut sessions, &endpoint, "begin");
    assert!(send(&endpoint, token, standard()).await.starts_with("HTTP/1.1 200"));
    let receipt = transition(&mut sessions, &endpoint, "finish");
    assert!(receipt["failure"].is_null());
    assert_eq!(receipt["requests"][0]["requestId"], "next");
    assert_eq!(receipt["usage"]["inputTokens"], 8);
}

#[test]
fn turns_duration_and_cancellation_are_independent_of_usage() {
    for (turns, active_ms, expected) in [(24,2699999,Ok(())),(25,1,Err("CHECKPOINT_REQUIRED")),(1,2700000,Err("CHECKPOINT_REQUIRED")),(35,1,Err("HARD_CHECKPOINT_REQUIRED")),(1,3600000,Err("HARD_CHECKPOINT_REQUIRED"))] {
        assert_eq!(profile().admit_count(Phase { turns, active_ms }, 100), expected);
    }
    let mut state = State::default();
    state.transition("begin").unwrap();
    state.transition("cancel").unwrap();
    assert!(state.cancel.is_cancelled());
    assert_eq!(state.transition("finish").unwrap()["failure"], "CANCELLED");
    assert!(state.transition("begin").is_err());
    let mut failed = State { failure: Some("INCOMPLETE_OUTPUT"), active: true, ..Default::default() };
    failed.transition("cancel").unwrap();
    assert_eq!(failed.transition("finish_cancelled").unwrap()["failure"], "INCOMPLETE_OUTPUT");
    assert!(failed.transition("begin").is_err());
    assert!(profile().verify("/run/current-system/sw/bin/omp", "full-access").is_err());
}

#[test]
fn no_update_can_skip_the_prefix_or_mix_with_compaction_or_truncation() {
    let mut p = profile();
    p.configuration_update = true;
    let mut history = History::default();
    let mut body = standard();
    body["store"] = json!(true);
    let request = history.compile(&p, body, None).unwrap();
    history.commit(&request, &json!({"id":"r1","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}]})).unwrap();
    let mut next = standard();
    next["store"] = json!(true);
    next["previous_response_id"] = json!("r1");
    next["truncation"] = json!("disabled");
    next["input"][0] = json!({"type":"configuration_update","reasoning":{"effort":"high"}});
    assert!(history.compile(&p, next.clone(), None).is_ok());
    for (key, value) in [("truncation", json!("auto")), ("context_management", json!([{"type":"compaction"}])), ("previous_response_id", json!("other")), ("reasoning", json!({"effort":"high"}))] {
        let mut invalid = next.clone();
        invalid[key] = value;
        assert!(history.compile(&p, invalid, None).is_err());
    }
    next["input"][1] = next["input"][0].clone();
    assert!(history.compile(&p, next, None).is_err());
}
