use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use canicode_tools::ci_changes::{
    RunStepsOptions, Step, StepOutcome, StepOutput, decide, read_workspace, run_steps, split_tests,
};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

#[test]
fn runs_desktop_preload_and_ci_tests_under_node_test_not_vitest() {
    let bridge = "apps/desktop/src-tauri/js/desktop-bridge.test.cjs";
    let ci = ".github/scripts/test-delta.test.cjs";
    let web = "apps/web/src/composerDraftSync.test.ts";
    let split = split_tests([
        bridge.replace('/', "\\"),
        web.to_string(),
        ci.to_string(),
        bridge.to_string(),
    ]);
    assert_eq!(split.node_tests, vec![bridge.to_string(), ci.to_string()]);
    assert_eq!(split.vitest_tests, vec![web.to_string()]);
}

#[test]
fn keeps_weighted_steps_within_budget_in_order_and_serial_steps_one_at_a_time() {
    let state = Arc::new(Mutex::new((
        0usize, // active slots
        0usize, // max active slots
        0usize, // serial active
        0usize, // max serial active
        Vec::<String>::new(),
        HashMap::<String, u128>::new(),
    )));
    let origin = Instant::now();
    let unit = Duration::from_millis(60);

    let make_step = |name: &str, weight: usize, serial: bool| {
        let state = Arc::clone(&state);
        let name_owned = name.to_string();
        let slots = weight.min(3);
        Step {
            name: name_owned.clone(),
            weight,
            serial,
            run: Box::new(move || {
                {
                    let mut guard = state.lock().unwrap();
                    guard.0 += slots;
                    if guard.0 > guard.1 {
                        guard.1 = guard.0;
                    }
                    if serial {
                        guard.2 += 1;
                        if guard.2 > guard.3 {
                            guard.3 = guard.2;
                        }
                    }
                    guard.4.push(name_owned.clone());
                    guard.5.insert(name_owned.clone(), origin.elapsed().as_millis());
                }
                thread::sleep(unit);
                {
                    let mut guard = state.lock().unwrap();
                    guard.0 -= slots;
                    if serial {
                        guard.2 -= 1;
                    }
                }
                StepOutput {
                    ok: true,
                    output: String::new(),
                }
            }),
        }
    };

    let results = run_steps(
        vec![
            make_step("light 1", 1, false),
            // Above the budget, so it holds every slot rather than never starting.
            make_step("heavy", 5, false),
            make_step("pair", 2, false),
            make_step("light 2", 1, false),
            make_step("test 1", 1, true),
            make_step("test 2", 1, true),
        ],
        RunStepsOptions {
            concurrency: 3,
            timeout: Duration::from_secs(5),
        },
    );

    assert_eq!(
        results.iter().map(|r| r.outcome).collect::<Vec<_>>(),
        vec![StepOutcome::Pass; 6]
    );
    let guard = state.lock().unwrap();
    assert_eq!(guard.1, 3, "max active slots must reach 3 and never exceed 3");
    assert_eq!(guard.3, 1, "serial steps must never overlap");
    // Lighter steps queued behind heavy never start ahead of it.
    let order = &guard.4;
    let pos = |n: &str| order.iter().position(|x| x == n).unwrap();
    assert!(pos("light 1") < pos("heavy"));
    assert!(pos("heavy") < pos("pair"));
    assert!(pos("heavy") < pos("light 2"));
    assert!(pos("test 1") < pos("test 2"));
}

#[test]
fn includes_desktop_build_and_rust_for_native_source_changes() {
    let packages = read_workspace(&repo_root()).expect("read workspace");
    let files = vec!["apps/desktop/src-tauri/src/main.rs".to_string()];
    let result = decide(Some(&files), &packages, false);
    assert!(result.outputs.build);
    assert!(result.outputs.rust);
    assert!(result.affected.contains(&"@canicode/desktop".to_string()));
}

#[test]
fn inert_docs_skip_ci_while_unknown_and_rust_crates_trigger_appropriately() {
    let packages = read_workspace(&repo_root()).expect("read workspace");

    let docs = vec!["README.md".to_string(), "docs/user/guide.md".to_string()];
    let doc_decision = decide(Some(&docs), &packages, false);
    assert!(doc_decision.affected.is_empty());
    assert!(!doc_decision.outputs.typecheck);
    assert!(!doc_decision.outputs.build);
    assert!(!doc_decision.outputs.rust);

    let rust_crate = vec!["crates/canicode-tools/src/lib.rs".to_string()];
    let rust_decision = decide(Some(&rust_crate), &packages, false);
    assert!(rust_decision.outputs.rust);

    let troubleshooting = vec!["docs/user/t3-connect-troubleshooting.md".to_string()];
    let doc_extra = decide(Some(&troubleshooting), &packages, false);
    assert!(doc_extra.affected.contains(&"t3".to_string()));
    assert!(doc_extra.outputs.test_server);
}

#[test]
fn step_failure_and_timeout_are_reported_cleanly() {
    let results = run_steps(
        vec![
            Step {
                name: "lint".to_string(),
                weight: 1,
                serial: false,
                run: Box::new(|| StepOutput {
                    ok: false,
                    output: "fixture stdout: lint\nfixture stderr: lint".to_string(),
                }),
            },
            Step {
                name: "slow".to_string(),
                weight: 1,
                serial: false,
                run: Box::new(|| {
                    thread::sleep(Duration::from_millis(250));
                    StepOutput {
                        ok: true,
                        output: String::new(),
                    }
                }),
            },
        ],
        RunStepsOptions {
            concurrency: 2,
            timeout: Duration::from_millis(50),
        },
    );

    assert_eq!(results[0].outcome, StepOutcome::Fail);
    assert!(results[0].output.contains("fixture stdout: lint"));
    assert!(results[0].output.contains("fixture stderr: lint"));
    assert_eq!(results[1].outcome, StepOutcome::Timeout);
}
