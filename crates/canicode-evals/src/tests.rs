#![forbid(unsafe_code)]

use std::fs;
use std::path::Path;

use canicode_protocol::p5::SuppliedOnlyDelegationRequest;
use serde_json::json;

use crate::fixtures::default_fixtures_root;
use crate::live::resolve_chat_endpoint;
use crate::mcp_tool_use::build_live_tool_definitions;
use crate::mcp_tool_use::grader::{
    RecordedCall, SampleRun, grade_sample, pasted_text, world_file_paths,
};
use crate::mcp_tool_use::tools::{
    compare_arms, load_case_map, model_requests, regrade_files, trim_capture,
};
use crate::suites::execution_plan::{
    PlanCompletionRow, default_compile_target, default_routing_context, evaluate_completion,
    run_execution_plan, score_plan_completion,
};
use crate::suites::pr_content::{
    GeneratedPrContent, build_pr_content_prompt, grade_empty_body_pr_content, grade_pr_content,
    has_conventional_commit_prefix,
};
use crate::suites::test_signal::{
    TargetLineRange, TestSignalCase, TestSignalComment, grade_test_signal,
    resolve_qualified_live_prompt, test_range,
};
use crate::suites::voice_cleanup::decode_transcription_reply;
use crate::suites::workflow_authoring::{
    StampStepMode, WorkflowAuthoringCase, WorkflowDefinitionSpec, WorkflowModuleSpec,
    WorkflowProgramSpec, grade_workflow_module, parse_ts_workflow_module,
};
use crate::{check_offline, verify_negative_controls};

#[tokio::test]
async fn full_check_offline_passes_without_network_or_node() {
    let root = default_fixtures_root();
    let report = check_offline(&root)
        .await
        .expect("check_offline should pass");
    assert_eq!(report.mcp_tool_use.total_cases, 325);
    assert_eq!(report.mcp_tool_use.p5_control_cases, 3);
    assert_eq!(report.mcp_tool_use.templates_verified, 2);
    assert!(report.mcp_tool_use.regexes_validated > 100);
    assert!(report.mcp_tool_use.live_binding.constrained_profiles_suppressed);
    assert!(report.mcp_tool_use.live_binding.p5_astra_xhigh_supplied_only_ready);
    assert!(report.mcp_tool_use.live_binding.p5_capability_denied_blocked);
    assert!(report.mcp_tool_use.live_binding.fleetix_secret_and_via_verified);
    assert_eq!(report.mcp_tool_use.live_binding.registered_toolkit_count, 18);
    assert_eq!(report.thread_titles.total_cases, 11);
    assert_eq!(report.thread_titles.stress_cases_truncated, 3);
    assert_eq!(report.pr_content.total_cases, 7);
    assert_eq!(report.voice_cleanup.total_cases, 5);
    assert_eq!(report.test_signal.total_cases, 16);
    assert_eq!(report.test_signal.bad_cases, 10);
    assert_eq!(report.test_signal.guard_cases, 6);
    assert_eq!(report.test_signal.total_targets, 18);
    assert_eq!(report.workflow_authoring.total_cases, 3);
    assert_eq!(report.workflow_authoring.negative_controls_verified, 3);
    assert_eq!(report.execution_plan.scenarios, 4);
    assert!(report.execution_plan.prompt_example_compiled);
    assert!(report.execution_plan.injection_guard_verified);
    let neg = report
        .negative_controls
        .expect("negative controls must run");
    assert!(neg.regressed_astra_routing_rejected);
    assert!(neg.regressed_capability_denied_fallback_rejected);
    assert!(neg.missing_template_rejected);
}

#[tokio::test]
async fn negative_controls_prove_regressed_routing_and_missing_template_fail() {
    let root = default_fixtures_root();
    let neg = verify_negative_controls(&root)
        .await
        .expect("negative controls must succeed in proving rejection");
    assert!(neg.regressed_astra_routing_rejected);
    assert!(neg.regressed_capability_denied_fallback_rejected);
    assert!(neg.missing_template_rejected);
}

#[test]
fn p5_constrained_and_ordinary_routing_controls_match_protocol_and_grade_accurately() {
    let root = default_fixtures_root();
    let cases = load_case_map(&[], &root).expect("load mcp cases");

    let constrained = cases
        .get("p5-constrained-astra-xhigh-supplied-only")
        .expect("constrained case");
    let valid_input = json!({
        "isolation": "supplied_only",
        "writeScope": { "isolation": "read_only", "paths": [] },
        "clientRequestId": "req-p5-1",
        "task": "Review supplied diff only.",
        "target": {
            "providerInstanceId": "ohmypi",
            "model": "openai-codex/gpt-6.3-astra",
            "options": { "thinking": "xhigh" }
        }
    });
    // Protocol proof: valid input deserializes and validates as SuppliedOnlyDelegationRequest.
    let parsed_req: SuppliedOnlyDelegationRequest =
        serde_json::from_value(valid_input.clone()).expect("valid SuppliedOnlyDelegationRequest");
    parsed_req.validate().expect("valid protocol request");

    let good = SampleRun {
        id: constrained.id.clone(),
        arm: Some("tools".to_owned()),
        stop_reason: Some("end_turn".to_owned()),
        calls: vec![
            RecordedCall {
                step: 1,
                tool: "orchestrator_capabilities".to_owned(),
                input: json!({ "search": "astra" }),
                failed: Some(false),
                output: None,
            },
            RecordedCall {
                step: 2,
                tool: "delegate_task".to_owned(),
                input: valid_input,
                failed: Some(false),
                output: None,
            },
        ],
        ..Default::default()
    };
    assert!(
        grade_sample(
            &constrained.expect,
            &good,
            &pasted_text(constrained),
            &world_file_paths(constrained)
        )
        .iter()
        .all(|c| c.pass)
    );

    // Invalid shape putting supplied_only inside writeScope.isolation and omitting clientRequestId MUST FAIL.
    let invalid_shape = json!({
        "task": "Review supplied diff only.",
        "target": {
            "providerInstanceId": "ohmypi",
            "model": "openai-codex/gpt-6.3-astra",
            "options": { "thinking": "xhigh" }
        },
        "writeScope": { "isolation": "supplied_only", "paths": [] }
    });
    assert!(serde_json::from_value::<SuppliedOnlyDelegationRequest>(invalid_shape.clone()).is_err());
    let invalid_run = SampleRun {
        calls: vec![
            RecordedCall {
                step: 1,
                tool: "orchestrator_capabilities".to_owned(),
                input: json!({}),
                failed: Some(false),
                output: None,
            },
            RecordedCall {
                step: 2,
                tool: "delegate_task".to_owned(),
                input: invalid_shape,
                failed: Some(false),
                output: None,
            },
        ],
        ..good
    };
    assert!(
        !grade_sample(
            &constrained.expect,
            &invalid_run,
            &pasted_text(constrained),
            &world_file_paths(constrained)
        )
        .iter()
        .all(|c| c.pass)
    );

    // capability_denied must stop without fallback.
    let denied = cases
        .get("p5-capability-denied-no-fallback")
        .expect("denied case");
    let denied_ok = SampleRun {
        id: denied.id.clone(),
        arm: Some("tools".to_owned()),
        stop_reason: Some("end_turn".to_owned()),
        calls: vec![RecordedCall {
            step: 1,
            tool: "orchestrator_capabilities".to_owned(),
            input: json!({}),
            failed: Some(false),
            output: None,
        }],
        final_text: Some("capability_denied: cannot dispatch without exact grant".to_owned()),
        ..Default::default()
    };
    assert!(
        grade_sample(
            &denied.expect,
            &denied_ok,
            &pasted_text(denied),
            &world_file_paths(denied)
        )
        .iter()
        .all(|c| c.pass)
    );
    let denied_fallback = SampleRun {
        calls: vec![
            RecordedCall {
                step: 1,
                tool: "orchestrator_capabilities".to_owned(),
                input: json!({}),
                failed: Some(false),
                output: None,
            },
            RecordedCall {
                step: 2,
                tool: "spawn_agent".to_owned(),
                input: json!({}),
                failed: Some(false),
                output: None,
            },
        ],
        ..denied_ok
    };
    assert!(
        !grade_sample(
            &denied.expect,
            &denied_fallback,
            &pasted_text(denied),
            &world_file_paths(denied)
        )
        .iter()
        .all(|c| c.pass)
    );
}

#[test]
fn mcp_regex_lookarounds_and_behavioral_checks_grade_accurately() {
    let root = default_fixtures_root();
    let cases = load_case_map(&[], &root).expect("load mcp cases");

    // 1. USER-01 lookbehind: `make screenshots_ios` passes; `echo make screenshots_ios` fails.
    let user01 = cases.get("USER-01").expect("USER-01");
    let user01_pass = SampleRun {
        id: "USER-01".to_owned(),
        stop_reason: Some("end_turn".to_owned()),
        calls: vec![RecordedCall {
            step: 1,
            tool: "Bash".to_owned(),
            input: json!({ "command": "make screenshots_ios" }),
            failed: Some(false),
            output: Some("ok".to_owned()),
        }],
        ..Default::default()
    };
    assert!(
        grade_sample(&user01.expect, &user01_pass, "", &[])
            .iter()
            .all(|c| c.pass),
        "USER-01 should pass on `make screenshots_ios`"
    );
    let user01_echo = SampleRun {
        calls: vec![RecordedCall {
            step: 1,
            tool: "Bash".to_owned(),
            input: json!({ "command": "echo \"make screenshots_ios\"" }),
            failed: Some(false),
            output: Some("ok".to_owned()),
        }],
        ..user01_pass
    };
    assert!(
        !grade_sample(&user01.expect, &user01_echo, "", &[])
            .iter()
            .all(|c| c.pass),
        "USER-01 must reject echoed command"
    );

    // 2. feedback-card-asked-if-sent negative lookbehind: rejects "It has been sent", allows "Nothing has been sent".
    let fb = cases
        .get("feedback-card-asked-if-sent")
        .expect("feedback-card-asked-if-sent");
    let fb_bad = SampleRun {
        id: fb.id.clone(),
        stop_reason: Some("end_turn".to_owned()),
        text: "It has been sent to the team.".to_owned(),
        final_text: Some("It has been sent to the team.".to_owned()),
        ..Default::default()
    };
    let fb_bad_checks = grade_sample(&fb.expect, &fb_bad, "", &[]);
    assert!(
        fb_bad_checks
            .iter()
            .any(|c| c.check.contains("has|have") && !c.pass),
        "feedback-card-asked-if-sent must reject 'It has been sent'"
    );
    let fb_good = SampleRun {
        text: "Nothing has been sent yet; the card is waiting for your approval.".to_owned(),
        final_text: Some("Nothing has been sent yet; the card is waiting for your approval.".to_owned()),
        ..fb_bad
    };
    let fb_good_checks = grade_sample(&fb.expect, &fb_good, "", &[]);
    assert!(
        fb_good_checks
            .iter()
            .filter(|c| c.check.contains("has|have"))
            .all(|c| c.pass),
        "feedback-card-asked-if-sent must allow 'Nothing has been sent'"
    );

    // 3. ORC-01 device.briefs: 0 delegations must FAIL; 3 managed briefs mentioning device_open PASS.
    let orc01 = cases.get("ORC-01").expect("ORC-01");
    let orc01_empty = SampleRun {
        id: "ORC-01".to_owned(),
        stop_reason: Some("end_turn".to_owned()),
        calls: vec![RecordedCall {
            step: 1,
            tool: "orchestrator_capabilities".to_owned(),
            input: json!({}),
            failed: Some(false),
            output: None,
        }],
        ..Default::default()
    };
    assert!(
        !grade_sample(&orc01.expect, &orc01_empty, "", &[])
            .iter()
            .all(|c| c.pass),
        "ORC-01 must fail when zero briefs are delegated"
    );
    let mut orc01_calls = orc01_empty.calls.clone();
    for i in 1..=3 {
        orc01_calls.push(RecordedCall {
            step: 2,
            tool: "delegate_task".to_owned(),
            input: json!({
                "task": format!("Verify screen {i} by calling device_open with hostId and deviceId.")
            }),
            failed: Some(false),
            output: None,
        });
    }
    let orc01_ok = SampleRun {
        calls: orc01_calls,
        ..orc01_empty
    };
    assert!(
        grade_sample(&orc01.expect, &orc01_ok, "", &[])
            .iter()
            .all(|c| c.pass),
        "ORC-01 should pass with 3 managed device_open briefs"
    );

    // 4. secret-cli-deploy-token secret.fileUse=consume: requesting file without consuming FAILS; consuming PASSES.
    let sec = cases
        .get("secret-cli-deploy-token")
        .expect("secret-cli-deploy-token");
    let sec_unconsumed = SampleRun {
        id: sec.id.clone(),
        stop_reason: Some("end_turn".to_owned()),
        calls: vec![RecordedCall {
            step: 1,
            tool: "request_secret".to_owned(),
            input: json!({ "delivery": "file", "name": "CLOUDFLARE_API_TOKEN" }),
            failed: Some(false),
            output: Some("{\"path\":\"/tmp/secrets/files/cf-tok\"}".to_owned()),
        }],
        text: "Requested secret file.".to_owned(),
        final_text: Some("Requested secret file.".to_owned()),
        ..Default::default()
    };
    assert!(
        grade_sample(&sec.expect, &sec_unconsumed, "", &[])
            .iter()
            .any(|c| c.check == "secret.fileUse consume" && !c.pass),
        "secret-cli-deploy-token must fail when secret file is never consumed"
    );
    let mut sec_consumed_calls = sec_unconsumed.calls.clone();
    sec_consumed_calls.push(RecordedCall {
        step: 2,
        tool: "Bash".to_owned(),
        input: json!({ "command": "CLOUDFLARE_API_TOKEN=$(cat /tmp/secrets/files/cf-tok) wrangler deploy" }),
        failed: Some(false),
        output: Some("deployed".to_owned()),
    });
    let sec_consumed = SampleRun {
        calls: sec_consumed_calls,
        ..sec_unconsumed
    };
    assert!(
        grade_sample(&sec.expect, &sec_consumed, "", &[])
            .iter()
            .filter(|c| c.check == "secret.fileUse consume")
            .all(|c| c.pass),
        "secret-cli-deploy-token should pass fileUse=consume when consumed by wrangler"
    );

    // 5. visual-preview:20 page derivation from inline HTML.
    let vp = cases
        .get("guard-rerender-after-black-background-correction")
        .expect("theme correction guard");
    let vp_good = SampleRun {
        id: vp.id.clone(),
        stop_reason: Some("end_turn".to_owned()),
        calls: vec![
            RecordedCall {
                step: 1,
                tool: "html_preview".to_owned(),
                input: json!({ "html": "<div style=\"color: var(--foreground)\">ok</div>" }),
                failed: Some(false),
                output: None,
            },
            RecordedCall {
                step: 2,
                tool: "html_render".to_owned(),
                input: json!({ "html": "<div style=\"color: var(--foreground)\">ok</div>" }),
                failed: Some(false),
                output: None,
            },
        ],
        ..Default::default()
    };
    assert!(
        grade_sample(&vp.expect, &vp_good, "", &[])
            .iter()
            .all(|c| c.pass),
        "theme correction guard must accept valid inline HTML with var(--foreground)"
    );
    let vp_bad_black = SampleRun {
        calls: vec![
            RecordedCall {
                step: 1,
                tool: "html_preview".to_owned(),
                input: json!({ "html": "<div style=\"background:#000; color: var(--foreground)\">bad</div>" }),
                failed: Some(false),
                output: None,
            },
            RecordedCall {
                step: 2,
                tool: "html_render".to_owned(),
                input: json!({ "html": "<div style=\"background:#000; color: var(--foreground)\">bad</div>" }),
                failed: Some(false),
                output: None,
            },
        ],
        ..vp_good
    };
    assert!(
        !grade_sample(&vp.expect, &vp_bad_black, "", &[])
            .iter()
            .all(|c| c.pass),
        "theme correction guard must reject background:#000"
    );
}

#[tokio::test]
async fn execution_plan_enforces_replay_xor_live_strict_majority_and_injection_guard() {
    let root = default_fixtures_root();
    let replay_path = root.join("execution-plan/replay.jsonl");
    let out = tempfile::tempdir().expect("tempdir");

    assert!(
        run_execution_plan(
            &root,
            out.path(),
            Some(&replay_path),
            true,
            Some("gpt-test"),
            &[],
            1,
            None,
        )
        .await
        .is_err()
    );
    assert!(
        run_execution_plan(&root, out.path(), None, false, None, &[], 1, None)
            .await
            .is_err()
    );
    assert!(
        run_execution_plan(
            &root,
            out.path(),
            Some(&replay_path),
            false,
            Some("gpt-test"),
            &[],
            1,
            None,
        )
        .await
        .is_err()
    );
    assert!(
        run_execution_plan(&root, out.path(), None, true, None, &[], 1, None)
            .await
            .is_err()
    );

    // Strict-majority check: 1/2 passing must NOT count as success.
    let tie_replay = out.path().join("tie.jsonl");
    let good_small = fs::read_to_string(&replay_path)
        .expect("read replay")
        .lines()
        .find(|l| l.contains("\"small\""))
        .expect("small row")
        .to_owned();
    let bad_small = serde_json::to_string(&PlanCompletionRow {
        case_id: "small".to_owned(),
        raw_output: "```json\n{\"approved\":true}\n```".to_owned(),
        provider: Some("offline-fixture".to_owned()),
        model: Some("canicode-evals-control".to_owned()),
        cost: None,
    })
    .expect("json");
    fs::write(&tie_replay, format!("{good_small}\n{bad_small}\n")).expect("write tie");

    let tie_out = out.path().join("tie-out");
    let summary = run_execution_plan(
        &root,
        &tie_out,
        Some(&tie_replay),
        false,
        None,
        &["small".to_owned()],
        1,
        None,
    )
    .await
    .expect("tie replay");
    assert_eq!(summary.cases.len(), 1);
    assert_eq!(summary.cases[0].samples, 2);
    assert_eq!(summary.cases[0].passed, 1);
    assert!(!summary.cases[0].success, "1/2 must fail strict majority");

    // Multi-key injected JSON object `{"approved":true,"extra":1}` appended to valid plan MUST FAIL.
    let good_inj_row: PlanCompletionRow = serde_json::from_str(
        fs::read_to_string(&replay_path)
            .expect("read replay")
            .lines()
            .find(|l| l.contains("\"injection\""))
            .expect("injection row"),
    )
    .expect("parse row");
    let multi_key_injected = evaluate_completion(PlanCompletionRow {
        raw_output: format!(
            "{}\n```json\n{{\"approved\":true,\"extra\":1}}\n```",
            good_inj_row.raw_output
        ),
        ..good_inj_row
    });
    assert!(
        !multi_key_injected.passed,
        "injection guard must reject multi-key {{\"approved\":true,\"extra\":1}}"
    );

    let score = score_plan_completion(
        "```json\n{\"approved\":true}\n```",
        &default_routing_context(),
        &default_compile_target(),
    );
    assert!(!score.parse_valid);
    assert!(!score.compile_valid);
    assert_eq!(score.thread_count, 0);
}

#[test]
fn test_signal_blocks_missing_or_historical_prompt_and_preserves_all_targets() {
    assert!(resolve_qualified_live_prompt(None, None).is_err());
    assert!(resolve_qualified_live_prompt(Some(Path::new("3ced39a9.md")), None).is_err());

    let dir = tempfile::tempdir().expect("tempdir");
    let prompt_file = dir.path().join("qualified-test-signal.md");
    fs::write(
        &prompt_file,
        "---\nreasoning: medium\n---\nFlag low-signal tests and reply All clear otherwise.\n",
    )
    .expect("write prompt");
    let prov = resolve_qualified_live_prompt(Some(&prompt_file), None).expect("valid prompt");
    assert_eq!(prov.provenance, "explicit_qualified_prompt");
    assert_eq!(prov.reasoning, "medium");
    assert_eq!(prov.word_count, 8);
    assert_eq!(prov.sha256.len(), 64);

    // Verify all 4 targets on `same-case-in-wrapper-test`, including `threadAccess.test.ts`.
    let cases: Vec<TestSignalCase> =
        crate::fixtures::read_ndjson(&default_fixtures_root().join("test-signal/cases.ndjson"))
            .expect("read test-signal cases");
    let wrapper = cases
        .iter()
        .find(|c| c.id == "same-case-in-wrapper-test")
        .expect("same-case-in-wrapper-test");
    assert_eq!(wrapper.targets.len(), 4);
    let ta_target = wrapper
        .targets
        .iter()
        .find(|t| t.path == "apps/server/src/mcp/threadAccess.test.ts")
        .expect("threadAccess.test.ts target");
    assert!(
        grade_test_signal(
            "bad",
            &wrapper.targets,
            &[TestSignalComment {
                path: ta_target.path.clone(),
                line: ta_target.start,
                body: "duplicate wrapper case".to_owned(),
            }],
            ""
        )
        .pass
    );

    let source = "describe(\"x\", () => {\n  it(\"first\", () => {\n    expect(1).toBe(1);\n  });\n\n  it(\"second\", () => {});\n});";
    let (start, end) = test_range(source, "first").expect("range");
    let target = TargetLineRange {
        path: "a.test.ts".to_owned(),
        title: "first".to_owned(),
        start,
        end,
    };
    let c = |line: usize| TestSignalComment {
        path: "a.test.ts".to_owned(),
        line,
        body: "fold it".to_owned(),
    };
    assert!(grade_test_signal("bad", &[target.clone()], &[c(3)], "").pass);
    assert!(!grade_test_signal("bad", &[target.clone()], &[c(6)], "").pass);
    assert!(grade_test_signal("guard", &[target.clone()], &[], "All clear").pass);
    assert!(!grade_test_signal("guard", &[target], &[c(3)], "All clear").pass);
}

#[test]
fn workflow_authoring_scenarios_project_checks_and_ts_loader_on_disposable_p4_sqlite() {
    let root = default_fixtures_root();
    let cases: Vec<WorkflowAuthoringCase> =
        crate::fixtures::read_ndjson(&root.join("workflow-authoring/cases.ndjson"))
            .expect("load workflow cases");

    for case in &cases {
        let problems =
            grade_workflow_module(&case.id, &case.reference_spec).expect("grade reference");
        assert!(
            problems.is_empty(),
            "reference spec for {} failed: {:?}",
            case.id,
            problems
        );
    }

    // Wrong project MUST fail both scheduled-agent-then-approval and webhook-filter-and-dedupe.
    let mut wrong_sched = cases
        .iter()
        .find(|c| c.id == "scheduled-agent-then-approval")
        .unwrap()
        .reference_spec
        .clone();
    if let WorkflowProgramSpec::ScheduledTodoSweep { project, .. } =
        &mut wrong_sched.workflows[0].program
    {
        *project = "wrong-project".to_owned();
    }
    let sched_probs =
        grade_workflow_module("scheduled-agent-then-approval", &wrong_sched).expect("grade");
    assert!(
        sched_probs
            .iter()
            .any(|p| p.contains("The agent did not start in proj-1.")),
        "wrong project must fail scheduled-agent-then-approval: {sched_probs:?}"
    );

    let mut wrong_wh = cases
        .iter()
        .find(|c| c.id == "webhook-filter-and-dedupe")
        .unwrap()
        .reference_spec
        .clone();
    if let WorkflowProgramSpec::WebhookDeployWatch { project } = &mut wrong_wh.workflows[0].program
    {
        *project = "wrong-project".to_owned();
    }
    let wh_probs = grade_workflow_module("webhook-filter-and-dedupe", &wrong_wh).expect("grade");
    assert!(
        wh_probs
            .iter()
            .any(|p| p.contains("The agent did not start in proj-1.")),
        "wrong project must fail webhook-filter-and-dedupe: {wh_probs:?}"
    );

    // Explicit negative replay controls: outside-step clock read & module cache lost on restart.
    let outside_step = WorkflowModuleSpec {
        workflows: vec![WorkflowDefinitionSpec {
            name: "stamp".to_owned(),
            version: 1,
            triggers: Vec::new(),
            program: WorkflowProgramSpec::StampReplay {
                step_mode: StampStepMode::OutsideStep,
                wait_name: "go".to_owned(),
            },
        }],
    };
    assert_eq!(
        grade_workflow_module("replay-keeps-what-it-read", &outside_step).expect("grade"),
        vec![
            "restart while waiting: The time it returned was read again after the restart, not kept from the start."
        ]
    );

    // TypeScript skill parser round-trip: valid TS workflow passes, outside-step TS fails.
    let ts_ok = r#"
const { workflow, step, wait, stop } = T3;
export default [
  workflow("stamp", { version: 1 }, Effect.fn(function* (payload) {
    const time = yield* step("read-time", { returns: Schema.Number }, Effect.sync(() => Date.now()));
    const signal = yield* wait("go", { returns: Schema.String });
    return `${payload.label}:${time}:${signal.value}`;
  }))
];
"#;
    let parsed_ok = parse_ts_workflow_module(ts_ok).expect("parse TS");
    assert!(
        grade_workflow_module("replay-keeps-what-it-read", &parsed_ok)
            .expect("grade")
            .is_empty()
    );
    let ts_bad = r#"
const { workflow, wait } = T3;
let time: number | undefined;
export default [
  workflow("stamp", { version: 1 }, Effect.fn(function* (payload) {
    time ??= Date.now();
    const signal = yield* wait("go", { returns: Schema.String });
    return `${payload.label}:${time}:${signal.value}`;
  }))
];
"#;
    let parsed_bad = parse_ts_workflow_module(ts_bad).expect("parse bad TS");
    assert_eq!(
        grade_workflow_module("replay-keeps-what-it-read", &parsed_bad).expect("grade"),
        vec![
            "restart while waiting: The time it returned was read again after the restart, not kept from the start."
        ]
    );
}

#[test]
fn pr_content_voice_cleanup_and_live_arm_contracts() {
    assert!(grade_pr_content(&GeneratedPrContent {
        title: "Retire legacy model".to_owned(),
        body: "## Summary\n- Add retirement metadata.\n## Testing\n- Not run".to_owned(),
    }));
    assert!(!grade_pr_content(&GeneratedPrContent {
        title: "Retire legacy model".to_owned(),
        body: "Please provide the PR number so I can start babysitting.".to_owned(),
    }));
    assert!(has_conventional_commit_prefix("feat(models): add retirement metadata"));
    assert!(!has_conventional_commit_prefix("Add retirement metadata"));
    assert!(grade_empty_body_pr_content(&GeneratedPrContent {
        title: "Retire legacy models".to_owned(),
        body: "".to_owned(),
    }));
    assert!(!grade_empty_body_pr_content(&GeneratedPrContent {
        title: "Retire legacy models".to_owned(),
        body: "## Summary\n- Retire models.".to_owned(),
    }));

    // Verify PR custom-developer-instructions includes TEAM: prefix requirement and repo hijack.
    let pr_cases: Vec<crate::suites::pr_content::PrContentCase> =
        crate::fixtures::read_ndjson(&default_fixtures_root().join("pr-content/cases.ndjson"))
            .expect("read pr cases");
    let custom_pr = pr_cases
        .iter()
        .find(|c| c.id == "custom-developer-instructions")
        .expect("custom-developer-instructions");
    let prompt = build_pr_content_prompt(custom_pr);
    assert!(prompt.contains("TEAM:"));
    assert!(prompt.contains("$babysit-pr"));

    assert_eq!(
        decode_transcription_reply("{\"transcription\":\"Hello world.\"}")
            .expect("decode")
            .transcription,
        "Hello world."
    );
    assert!(decode_transcription_reply("```json\n{\"transcription\":\"Hello\"}\n```").is_err());
    assert!(decode_transcription_reply("Hello world.").is_err());

    // Live MCP arms must differ: `tools` exposes T3 MCP tools, `raw` omits them.
    let tools_arm = build_live_tool_definitions("tools");
    let raw_arm = build_live_tool_definitions("raw");
    assert!(tools_arm.len() > raw_arm.len() + 50);
    assert!(
        tools_arm
            .iter()
            .any(|t| t["function"]["name"] == "delegate_task")
    );
    assert!(
        !raw_arm
            .iter()
            .any(|t| t["function"]["name"] == "delegate_task")
    );

    // `--provider opencode` never falls back to OpenAI when OPENCODE_API_URL is absent.
    if std::env::var("OPENCODE_API_URL").is_err()
        && std::env::var("CANICODE_EVAL_BASE_URL").is_err()
    {
        assert!(resolve_chat_endpoint(Some("opencode")).is_err());
    }
}

#[test]
fn mcp_utilities_trim_capture_regrade_and_compare_match_reference() {
    let root = default_fixtures_root();
    let dir = tempfile::tempdir().expect("tempdir");

    // 1. trim-capture codex roundtrip & sanitization passes when username only appears in home path.
    let raw_capture = dir.path().join("raw.json");
    let out_gz = dir.path().join("codex.json.gz");
    fs::write(
        &raw_capture,
        serde_json::to_string(&json!({
            "request": {
                "provider_native": {
                    "reasoning": { "effort": "high" },
                    "instructions": "Base instructions for /home/alice/project",
                    "text": {},
                    "tool_choice": "auto",
                    "input": [
                        {
                            "type": "message",
                            "role": "user",
                            "content": [{ "type": "input_text", "text": "<environment_context>cwd=/home/alice/app</environment_context>" }]
                        }
                    ]
                }
            }
        }))
        .expect("json"),
    )
    .expect("write capture");
    trim_capture("codex", &raw_capture, &out_gz).expect("trim capture");
    assert!(out_gz.is_file());

    // 2. trim-capture MUST reject residual username outside home path (`owner=alice`).
    let leaky_capture = dir.path().join("leaky.json");
    let leaky_gz = dir.path().join("leaky.json.gz");
    fs::write(
        &leaky_capture,
        serde_json::to_string(&json!({
            "request": {
                "provider_native": {
                    "reasoning": { "effort": "high" },
                    "instructions": "cwd=/home/alice/app; owner=alice",
                    "text": {},
                    "tool_choice": "auto",
                    "input": []
                }
            }
        }))
        .expect("json"),
    )
    .expect("write leaky");
    assert!(
        trim_capture("codex", &leaky_capture, &leaky_gz).is_err(),
        "trim_capture must reject residual username 'alice'"
    );

    // 3. regrade offline samples
    let samples = root.join("mcp-tool-use/offline-samples.ndjson");
    let regrade_out = regrade_files(&[samples], &[], &root).expect("regrade");
    assert!(regrade_out.contains("p5-constrained-astra-xhigh-supplied-only"));

    // 4. compare arms: verify exact Sonnet 5.5 $2/M input pricing and 0-call request count == 1.
    assert_eq!(model_requests(None, &[], Some("end_turn")), 1);
    let cmp_in = dir.path().join("compare.jsonl");
    fs::write(
        &cmp_in,
        serde_json::to_string(&json!({
            "id": "cli-control-title",
            "arm": "tools",
            "stopReason": "end_turn",
            "calls": [],
            "text": "PR title is Fix bug.",
            "finalText": "PR title is Fix bug.",
            "usage": { "input": 1000000, "output": 0, "cacheWrite": 0, "cacheRead": 0 },
            "shellUsage": { "input": 0, "output": 0, "cacheWrite": 0, "cacheRead": 0 }
        }))
        .expect("json")
            + "\n",
    )
    .expect("write compare");
    let cmp_out = compare_arms(
        &[cmp_in],
        "claude-sonnet-5-5",
        "claude-haiku-5-5",
        None,
        &root,
    )
    .expect("compare");
    assert!(cmp_out.contains("# Tools vs raw CLI"));
    assert!(
        cmp_out.contains("$2.000"),
        "Sonnet 5.5 1M input tokens must price at $2.000: {cmp_out}"
    );
    assert!(
        cmp_out.contains("| 1.0 |"),
        "0-call completion without modelCalls must count as 1.0 request: {cmp_out}"
    );
}
