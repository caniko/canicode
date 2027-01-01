use serde_json::{Value, json};

use canicode_tools::thread_transfer_report::{
    COMMENT_MARKER, RunInfo, render_comment, validate_result, validate_scenarios,
};

fn result_fixture(observed_override: Option<(&str, Value)>) -> Value {
    let mut observed = json!({
        "totalWireBytes": 2_200_000,
        "threadSnapshotWireBytes": 1_950_000,
        "threadSnapshotDecodedBytes": 9_100_000,
        "measuredTurnWebSocketWireBytes": 250_000,
        "measuredTurnWebSocketDecodedBytes": 1_150_000,
        "measuredTurnWebSocketMessages": 15
    });
    let claude_observed = observed.clone();
    if let Some((k, v)) = observed_override {
        observed.as_object_mut().unwrap().insert(k.to_string(), v);
    }
    let ceiling = json!({
        "totalWireBytes": 2_900_000,
        "threadSnapshotWireBytes": 2_600_000,
        "measuredTurnWebSocketWireBytes": 320_000,
        "measuredTurnWebSocketDecodedBytes": 1_550_000,
        "measuredTurnWebSocketMessages": 20
    });
    json!({
        "schemaVersion": 1,
        "scenario": {
            "id": "thread-transfer-v1",
            "historyTurns": 10,
            "historyCommandToolsPerTurn": 5,
            "historyMcpResultBytes": 900_000,
            "measuredCommandTools": 20,
            "measuredMcpResultBytes": 1_100_000
        },
        "providers": {
            "codex": { "observed": observed, "ceiling": ceiling },
            "claudeAgent": { "observed": claude_observed, "ceiling": ceiling }
        }
    })
}

fn scenarios_fixture(row0_override: Option<(&str, Value)>) -> Value {
    let mut row0 = json!({
        "phase": "long turn finished, cold open",
        "metric": "HTTP decoded",
        "unit": "bytes",
        "observed": 390_000,
        "ceiling": 420_000
    });
    let row1 = json!({
        "phase": "idle thread resume",
        "metric": "WebSocket messages",
        "unit": "count",
        "observed": 1,
        "ceiling": 1
    });
    let claude_rows = json!([row0.clone(), row1.clone()]);
    if let Some((k, v)) = row0_override {
        row0.as_object_mut().unwrap().insert(k.to_string(), v);
    }
    json!({
        "schemaVersion": 1,
        "providers": {
            "codex": [row0, row1],
            "claudeAgent": claude_rows
        }
    })
}

#[test]
fn validates_the_fixed_artifact_schema() {
    assert_eq!(validate_result(&result_fixture(None)).unwrap().schema_version, 1);

    let mut with_extra = result_fixture(None);
    with_extra
        .as_object_mut()
        .unwrap()
        .insert("injectedMarkdown".to_string(), json!("@everyone"));
    let err = validate_result(&with_extra).unwrap_err().to_string();
    assert!(err.contains("unexpected fields"), "unexpected err: {err}");

    let err = validate_result(&result_fixture(Some(("totalWireBytes", json!("lots")))))
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("non-negative safe integer"),
        "unexpected err: {err}"
    );

    assert_eq!(
        validate_scenarios(&scenarios_fixture(None))
            .unwrap()
            .schema_version,
        1
    );

    for phase in ["@everyone", "[link](https://example.com)", "a | b", "<img>", ""] {
        let err = validate_scenarios(&scenarios_fixture(Some(("phase", json!(phase)))))
            .unwrap_err()
            .to_string();
        assert!(err.contains("short plain label"), "phase={phase} err={err}");
    }

    let err = validate_scenarios(&scenarios_fixture(Some(("note", json!("extra")))))
        .unwrap_err()
        .to_string();
    assert!(err.contains("unexpected fields"), "unexpected err: {err}");

    let err = validate_scenarios(&scenarios_fixture(Some(("ceiling", Value::Null))))
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("non-negative safe integer"),
        "unexpected err: {err}"
    );

    let mut dup = scenarios_fixture(None);
    let row0 = dup["providers"]["codex"][0].as_object_mut().unwrap();
    row0.insert("phase".to_string(), json!("idle thread resume"));
    row0.insert("metric".to_string(), json!("WebSocket messages"));
    let err = validate_scenarios(&dup).unwrap_err().to_string();
    assert!(
        err.contains("repeats an earlier row"),
        "unexpected err: {err}"
    );
}

#[test]
fn renders_thread_transfer_markdown_comment() {
    let cur = validate_result(&result_fixture(None)).unwrap();
    let cur_sc = validate_scenarios(&scenarios_fixture(None)).unwrap();
    let run = RunInfo {
        sha: "abcdef1234567890".to_string(),
        conclusion: "success".to_string(),
        url: "https://github.com/caniko/canicode/actions/runs/1".to_string(),
        matches_base: true,
    };
    let md = render_comment(&cur, Some(&cur), Some(&cur_sc), Some(&cur_sc), &run, Some(&run));
    assert!(md.starts_with(COMMENT_MARKER));
    assert!(md.contains("<!-- t3-thread-transfer-result-sha:abcdef1234567890 -->"));
    assert!(md.contains("✅ Thread transfer remains within every enforced ceiling."));
    assert!(md.contains("All 4 scenario measurements match `main`."));
}
