use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn profile() -> Profile {
    serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../config/canicode/omp/wire-profile.example.json"))).unwrap()
}

fn standard() -> Value {
    serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/conformance/fixtures/03-harness-adapters/omp-openai/wire/wire-standard.example.json"))).unwrap()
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
    transition(&mut sessions, &first, "close");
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
    assert_eq!(history.compile(&p, next.clone(), None).err(), Some("INVALID_UPDATE"));
    for (key, value) in [("truncation", json!("auto")), ("context_management", json!([{"type":"compaction"}])), ("previous_response_id", json!("other")), ("reasoning", json!({"effort":"high"}))] {
        let mut invalid = next.clone();
        invalid[key] = value;
        assert!(history.compile(&p, invalid, None).is_err());
    }
    next["input"][1] = next["input"][0].clone();
    assert!(history.compile(&p, next, None).is_err());
}

#[test]
fn profile_and_inherited_effort_cannot_bypass_admission() {
    let mut p = profile();
    for effort in ["low", "high", "xhigh", "max", "extra", "persistent"] {
        p.effort = effort.into();
        p.allowed_efforts = vec![effort.into()];
        let mut body = standard();
        body["reasoning"]["effort"] = json!(effort);
        assert!(p.session_config().is_err());
        assert_eq!(History::default().compile(&p, body, None).err(), Some("UNAUTHORIZED_EFFORT"));
        let history = History { effective_effort: Some(effort.into()), ..Default::default() };
        assert_eq!(history.compile(&profile(), standard(), None).err(), Some("UNAUTHORIZED_EFFORT"));
    }
}
