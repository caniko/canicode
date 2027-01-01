use std::collections::BTreeSet;
use std::fmt::Write;

use canicode_plan::phase_barrier::{
    PhaseBarrierState, PhaseNodeStatus, apply_node_approval, apply_phase_fail_stop,
    select_next_dispatchable_nodes,
};
use canicode_plan::{
    CatalogModel, CompileTarget, DeclaredExecutionPlan, DeclaredThread, DiagnosticSeverity,
    ExecutionRunStatus, ModelRolePin, ParseDiagnosticCode, PlanDiagnostic, ProviderOptionChoice,
    ProviderOptionDescriptor, ProviderOptionRole, RoutingContext, compile_declared_execution_plan,
    resolve_routes, scan_plan_with_headers, validate_repo_bindings,
};
use canicode_protocol::execution_plans::{ExternalGateKind, PhaseBarrierPolicy, RepoAccessMode};
use canicode_protocol::execution_runs::{
    ApprovalReceipt, ExternalGateStatus, PhaseRuntimeStatus, ReviewVerdict, VerificationCommandRecord,
};

fn release() -> String {
    let mut source = String::from(
        "# Release\n## Repositories\n- demo-app: /work/demo-app\n- canix: /work/canix\n\
         - harbor-bevy: /work/harbor-bevy\n- detritus: /work/detritus (read-only)\n\
         ## External Gates\n- legal: Consent [human_legal]\n- ops: Publish [human_operational]\n",
    );
    for (phase, members) in [
        ("Wave 0 Delta", "0-Delta:None"),
        (
            "Wave 1",
            "1:0-Delta 2:0-Delta 3:0-Delta 4A:0-Delta 4B:0-Delta 5:0-Delta 6:0-Delta \
             7:0-Delta 8:0-Delta 9:0-Delta 10:0-Delta 11:0-Delta 12:0-Delta",
        ),
        ("Wave 2", "13:1–12 14:None 15:5,6 16:7 17:8 18:9"),
        ("Wave 3", "19:13–18"),
        ("Stage A", "S1A:19 S1B:19 S2:S1A,S1B S3:S2 S4:S3 S5:S4"),
        ("Stage B", "Final-Gate:S1A,S1B,S2–S5"),
    ] {
        writeln!(source, "## {phase}").unwrap();
        for member in members.split_whitespace() {
            let (id, deps) = member.split_once(':').unwrap();
            writeln!(source, "### Thread {id} — Work {id}\n- **Depends On:** {deps}").unwrap();
            match id {
                "9" => source.push_str("- **External Gates:** legal\n"),
                "Final-Gate" => source.push_str("- **External Gates:** legal, ops\n"),
                _ => {}
            }
            let owned = match id {
                "4A" | "14" => "canix:src/lib.rs".into(),
                "4B" => "harbor-bevy:src/lib.rs".into(),
                "S1A" | "S3" => "demo-app:src/integration.rs".into(),
                _ => format!("demo-app:src/{id}.rs"),
            };
            writeln!(
                source,
                "- **Owned Files:** {owned}
- **Run Thread With:** @integrator
- **Review Subagent Model:** @reviewer_standard
- **Est. Peak Context:** 100k
```text
Files to Edit/Create: {owned}
Read-Only Reference Files & Symbols: detritus:spec.md
Verification Commands: cargo check
End-of-Cycle Review: Fresh-context reviewer using @reviewer_standard, max 2 fix cycles.
```"
            )
            .unwrap();
        }
    }
    source
}

fn compile(source: &str) -> Result<DeclaredExecutionPlan, Vec<PlanDiagnostic>> {
    let (scan, headers) = scan_plan_with_headers(source);
    assert!(scan.diagnostics.is_empty(), "{:?}", scan.diagnostics);
    let context = RoutingContext {
        defaults: ["integrator", "reviewer_standard"]
            .into_iter()
            .map(|role| ModelRolePin {
                role: role.into(),
                pin: ["sandbox".into(), "standard".into(), "high".into()],
            })
            .collect(),
        catalog: vec![CatalogModel {
            instance_id: "sandbox".into(),
            model: "standard".into(),
            option_descriptors: vec![ProviderOptionDescriptor::Select {
                id: "thinking".into(),
                label: "Thinking".into(),
                description: None,
                options: vec![ProviderOptionChoice {
                    id: "high".into(),
                    label: "High".into(),
                    description: None,
                    is_default: None,
                }],
                current_value: None,
                prompt_injected_values: None,
                role: Some(ProviderOptionRole::Reasoning),
            }],
            default_options: None,
            option_id: None,
            efforts: None,
            review_efforts: None,
        }],
        ..Default::default()
    };
    let routes = resolve_routes(&scan.document, &context);
    let target = CompileTarget {
        environment_id: "local".into(),
        project_id: "demo-app".into(),
        roles_revision: 1,
        policy_snapshot: None,
    };
    compile_declared_execution_plan(&scan, headers, &routes, &target)
}

fn review(run: &mut PhaseBarrierState<'_>, thread: &DeclaredThread) -> ApprovalReceipt {
    let node = run.nodes.get_mut(thread.id.as_str()).unwrap();
    let reviewer = format!("review-{}", thread.id);
    node.status = PhaseNodeStatus::Active {
        worker: None,
        reviewer: Some(reviewer.clone()),
    };
    node.diff_digest = format!("diff-{}", thread.id);
    for repo in ["demo-app", "canix", "harbor-bevy"] {
        node.repo_candidate_shas.insert(repo.into(), "abc".into());
    }
    ApprovalReceipt {
        receipt_id: format!("receipt-{}", thread.id),
        plan_revision: run.plan_revision.into(),
        thread_id: thread.id.clone(),
        worker_attempt: node.attempt,
        review_cycle: node.fix_cycles_used,
        repo_candidate_shas: node.repo_candidate_shas.clone(),
        diff_digest: node.diff_digest.clone(),
        verification_records: vec![VerificationCommandRecord {
            command: "cargo check".into(),
            exit_code: 0,
            output_digest: "digest".into(),
            stdout_tail: String::new(),
            stderr_tail: String::new(),
            duration_ms: 20,
        }],
        reviewer_identity: reviewer,
        reviewer_model: thread.review.selection.model.clone(),
        reasoning_effort: thread.review.effort.clone(),
        verdict: ReviewVerdict::Approved,
        issued_at: "2026-01-01T00:00:00Z".into(),
        valid: true,
        invalidated_reason: None,
    }
}

fn approve(run: &mut PhaseBarrierState<'_>, thread: &DeclaredThread) {
    let receipt = review(run, thread);
    apply_node_approval(run, receipt).unwrap();
}

#[test]
fn declared_phases_hold_back_later_roots_and_wait_for_human_gates() {
    let plan = compile(&release()).unwrap();
    assert_eq!(plan.threads.len(), 28);
    assert_eq!(plan.edges.len(), 50);
    assert_eq!(plan.declared_phases.len(), 6);
    assert_eq!(plan.phase_barrier_policy, PhaseBarrierPolicy::StrictPhaseBarrier);
    assert_eq!(plan.dag_layers.len(), 10);
    assert_eq!(plan.dag_layers[0], ["0-Delta", "T14"]);
    assert_eq!(plan.initial_frontier, ["0-Delta"]);
    assert_eq!(plan.repositories.len(), 4);
    assert!(validate_repo_bindings(&plan.repositories).is_empty());
    assert_eq!(plan.repositories[3].repo_id, "detritus");
    assert_eq!(plan.repositories[3].access, RepoAccessMode::ReadOnly);
    assert!(plan.threads.iter().all(|t| t.read_only_refs == ["detritus:spec.md"]));
    assert_eq!(plan.external_gates.len(), 2);
    assert!(plan.external_gates.iter().all(|g| g.human_only));
    assert_eq!(plan.external_gates[0].kind, ExternalGateKind::HumanLegal);
    assert_eq!(plan.external_gates[1].kind, ExternalGateKind::HumanOperational);

    let mut run = PhaseBarrierState::new(&plan, "release", 13);
    for (phase, batch) in [
        (0, "0-Delta"),
        (1, "T1 T2 T3 4A 4B T5 T6 T7 T8 T10 T11 T12"),
        (1, "T9"),
        (2, "T13 T14 T15 T16 T17 T18"),
        (3, "T19"),
        (4, "S1A S1B"),
        (4, "S2"),
        (4, "S3"),
        (4, "S4"),
        (4, "S5"),
        (5, "Final-Gate"),
    ] {
        assert_eq!(run.current_phase().unwrap().ordinal, phase);
        if matches!(batch, "T9" | "Final-Gate") {
            assert!(select_next_dispatchable_nodes(&run).is_empty());
            let gate = if batch == "T9" { "legal" } else { "ops" };
            run.external_gates.insert(gate.into(), ExternalGateStatus::Satisfied);
        }
        let ready = select_next_dispatchable_nodes(&run);
        assert_eq!(
            ready.iter().map(String::as_str).collect::<BTreeSet<_>>(),
            batch.split_whitespace().collect()
        );
        for id in ready {
            let thread = plan.threads.iter().find(|t| t.id == id).unwrap();
            assert_eq!(thread.declared_phase_ordinal, phase);
            approve(&mut run, thread);
        }
    }
    assert_eq!(run.status, ExecutionRunStatus::Completed);
    assert!(select_next_dispatchable_nodes(&run).is_empty());
    for (phase, count) in run.phase_states.iter().zip([1, 13, 6, 1, 6, 1]) {
        assert_eq!(phase.status, PhaseRuntimeStatus::Approved);
        assert_eq!(phase.approved_threads, count);
    }
}

#[test]
fn invalid_scopes_never_reach_the_scheduler() {
    for (path, code) in [
        ("detritus:src/lib.rs", ParseDiagnosticCode::Ownership),
        ("src/lib.rs", ParseDiagnosticCode::Ownership),
        ("canix:src/lib.rs", ParseDiagnosticCode::Conflict),
        ("harbor-bevy:src/*.rs", ParseDiagnosticCode::Glob),
    ] {
        let source = release().replace("harbor-bevy:src/lib.rs", path);
        let issues = compile(&source).unwrap_err();
        assert!(issues.iter().any(|d| {
            d.code == code
                && d.severity == DiagnosticSeverity::Error
                && d.thread_id.as_deref() == Some("4B")
                && d.field.as_deref() == Some("ownedFiles")
                && source.lines().nth(d.line - 1).unwrap().ends_with(path)
        }), "{issues:?}");
    }
    let source = release().replacen("detritus:spec.md", "missing:spec.md", 1);
    let issues = compile(&source).unwrap_err();
    assert_eq!(issues[0].field.as_deref(), Some("readOnlyRefs"));
    assert_eq!(issues[0].thread_id.as_deref(), Some("0-Delta"));
}

#[test]
fn empty_phase_cannot_strand_an_otherwise_dispatchable_plan() {
    let source = release().replace("## Stage A", "## Wave 4\n## Stage A");
    let issues = compile(&source).unwrap_err();
    assert!(issues.iter().any(|d| {
        d.code == ParseDiagnosticCode::Stage && source.lines().nth(d.line - 1) == Some("## Wave 4")
    }));
}

#[test]
fn matching_candidate_maps_must_cover_exactly_the_writable_repositories() {
    let plan = compile(&release()).unwrap();
    for extra in [None, Some("detritus"), Some("unknown")] {
        let mut run = PhaseBarrierState::new(&plan, "release", 1);
        let mut receipt = review(&mut run, &plan.threads[0]);
        receipt.repo_candidate_shas.remove("canix");
        if let Some(repo) = extra {
            receipt.repo_candidate_shas.insert(repo.into(), "abc".into());
        }
        run.nodes.get_mut("0-Delta").unwrap().repo_candidate_shas = receipt.repo_candidate_shas.clone();
        assert!(apply_node_approval(&mut run, receipt).is_err());
        assert_eq!(run.phase_states[0].approved_threads, 0);
    }
}

#[test]
fn revoked_ancestor_blocks_descendants_and_final_completion_until_restored() {
    let source = release();
    let (prefix, _) = source.split_once("### Thread 4B").unwrap();
    let source = prefix
        .replace("Work 1\n", "Work 1\n- **External Gates:** legal\n")
        .replace("Work 2\n- **Depends On:** 0-Delta", "Work 2\n- **Depends On:** 1")
        .replace("Work 3\n- **Depends On:** 0-Delta", "Work 3\n- **Depends On:** 2");
    let plan = compile(&source).unwrap();
    let mut run = PhaseBarrierState::new(&plan, "release", 4);
    approve(&mut run, &plan.threads[0]);
    assert!(apply_phase_fail_stop(&mut run, "T3", "never started").is_err());
    run.external_gates.insert("legal".into(), ExternalGateStatus::Satisfied);
    approve(&mut run, &plan.threads[1]);
    approve(&mut run, &plan.threads[2]);
    run.external_gates.insert("legal".into(), ExternalGateStatus::Revoked);
    assert_eq!(select_next_dispatchable_nodes(&run), ["4A"]);
    run.external_gates.insert("legal".into(), ExternalGateStatus::Satisfied);
    approve(&mut run, &plan.threads[3]);

    let last = review(&mut run, &plan.threads[4]);
    // The operations gate is declared, even though no thread in this prefix references it.
    assert!(apply_node_approval(&mut run, last.clone()).is_err());
    run.external_gates.insert("ops".into(), ExternalGateStatus::Satisfied);
    run.external_gates.insert("legal".into(), ExternalGateStatus::Revoked);
    assert!(apply_node_approval(&mut run, last.clone()).is_err());
    assert_eq!(run.status, ExecutionRunStatus::Running);
    assert_eq!(run.phase_states[1].approved_threads, 3);
    run.external_gates.insert("legal".into(), ExternalGateStatus::Satisfied);
    apply_node_approval(&mut run, last).unwrap();
    assert_eq!(run.status, ExecutionRunStatus::Completed);
}
