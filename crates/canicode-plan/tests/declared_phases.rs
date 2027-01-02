use std::collections::HashSet;
use std::fmt::Write;

use canicode_plan::compile::{CompiledExecutionPlan, compile_declared_execution_plan};
use canicode_plan::scan::{PlanHeaders, ScannedPlan, scan_plan_with_headers};
use canicode_plan::{
    CatalogModel, CompileTarget, DiagnosticSeverity, ModelRolePin, ParseDiagnostic,
    ParseDiagnosticCode, ProviderOptionChoice, ProviderOptionDescriptor, ProviderOptionRole,
    RoutingContext, compile_execution_plan, parse_plan_document, resolve_routes,
};
use canicode_protocol::execution_plans::PhaseBarrierPolicy;

fn source(phases: &[(&str, &str)]) -> String {
    let mut source = String::from(
        "# Release\n## Repositories\n- app: /work/app\n- docs: /work/docs (read-only)\n\
         ## External Gates\n- legal: Legal approval [human_legal]\n\
         - release: Qualification [release_qualification]\n",
    );
    for &(phase, members) in phases {
        writeln!(source, "## {phase}").unwrap();
        for member in members.split_whitespace() {
            let (id, dependencies) = member.split_once(':').unwrap();
            writeln!(
                source,
                "### Thread {id} — Work {id}\n- **Depends On:** {dependencies}"
            )
            .unwrap();
            if id == "Final-Gate" {
                source.push_str("- **External Gates:** legal, release\n");
            }
            writeln!(
                source,
                "- **Owned Files:** app:src/{id}.rs
- **Run Thread With:** @integrator
- **Review Subagent Model:** @reviewer_standard
- **Est. Peak Context:** 100k
```text
Files to Edit/Create: None
Read-Only Reference Files & Symbols: None
Verification Commands: cargo check
End-of-Cycle Review: Fresh-context reviewer using @reviewer_standard, max 2 fix cycles.
```"
            )
            .unwrap();
        }
    }
    source
}

fn fixture() -> (ScannedPlan, PlanHeaders) {
    let source = source(&[
        ("Wave 0 Delta", "0-Delta:None"),
        (
            "Wave 1",
            "1:0-Delta 2:0-Delta 3:0-Delta 4A:0-Delta 4B:0-Delta 5:0-Delta 6:0-Delta \
             7:0-Delta 8:0-Delta 9:0-Delta 10:0-Delta 11:0-Delta 12:0-Delta",
        ),
        ("Wave 2", "13:1–12 14:5 15:6 16:7 17:8 18:9"),
        ("Wave 3", "19:13–18"),
        ("Stage A", "S1A:19 S1B:19 S2:S1A,S1B S3:S2 S4:S3 S5:S4"),
        ("Stage B", "Final-Gate:S1A,S1B,S2–S5"),
    ]);
    let (scan, headers) = scan_plan_with_headers(&source);
    assert!(scan.diagnostics.is_empty(), "{:?}", scan.diagnostics.first());
    (scan, headers)
}

fn routing() -> RoutingContext {
    RoutingContext {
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
    }
}

fn target() -> CompileTarget {
    CompileTarget {
        environment_id: "local".into(),
        project_id: "app".into(),
        roles_revision: 1,
        policy_snapshot: None,
    }
}

fn compile(
    scan: &ScannedPlan,
    headers: PlanHeaders,
) -> Result<CompiledExecutionPlan, Vec<ParseDiagnostic>> {
    let resolved = resolve_routes(&scan.document, &routing());
    compile_declared_execution_plan(scan, headers, &resolved, &target())
}

#[test]
fn preserves_six_phases_and_every_explicit_edge() {
    let (scan, headers) = fixture();
    let phases = headers.declared_phases.clone();
    let gates = headers.external_gates.clone();
    let repositories = headers.repositories.clone();
    let plan = compile(&scan, headers).unwrap();
    assert_eq!(
        plan.phase_barrier_policy,
        PhaseBarrierPolicy::StrictPhaseBarrier
    );
    assert_eq!(plan.declared_phases, phases);
    assert_eq!(plan.external_gates, gates);
    assert_eq!(plan.repositories, repositories);
    assert_eq!(plan.repositories.len(), 2);
    assert_eq!(plan.threads.len(), 28);
    assert_eq!(plan.edges.len(), 50);
    let edges: HashSet<_> = plan.edges.iter().map(|e| (&e.from, &e.to)).collect();
    assert_eq!(edges.len(), 50);
    let expected = [
        "0-Delta",
        "T1 T2 T3 4A 4B T5 T6 T7 T8 T9 T10 T11 T12",
        "T13 T14 T15 T16 T17 T18",
        "T19",
        "S1A S1B S2 S3 S4 S5",
        "Final-Gate",
    ];
    assert_eq!(phases.len(), expected.len());
    for (phase, ids) in phases.iter().zip(expected) {
        assert_eq!(phase.thread_ids.join(" "), ids);
    }
    for (thread, input) in plan.threads.iter().zip(&scan.document.threads) {
        assert_eq!(thread.id, input.id);
        assert_eq!(thread.depends_on, input.depends_on);
        for dependency in &input.depends_on {
            assert!(edges.contains(&(dependency, &input.id)));
        }
        let phase = &phases[thread.declared_phase_ordinal];
        assert_eq!(thread.declared_phase_id, phase.phase_id);
        assert!(phase.thread_ids.contains(&thread.id));
        assert!(plan.dag_layers[thread.dag_layer].contains(&thread.id));
        if thread.id == "Final-Gate" {
            assert_eq!(thread.required_external_gates, ["legal", "release"]);
        } else {
            assert!(thread.required_external_gates.is_empty());
        }
    }
    assert_eq!(plan.dag_layers.len(), 10);
    assert_eq!(plan.dag_layers[4], ["S1A", "S1B"]);
    assert_eq!(plan.dag_layers[8], ["S5"]);
    assert_eq!(plan.critical_path.len(), 10);
}

#[test]
fn later_phase_root_is_asap_but_not_initially_runnable() {
    let (mut scan, headers) = fixture();
    let root = scan
        .document
        .threads
        .iter_mut()
        .find(|t| t.id == "T14")
        .unwrap();
    root.depends_on.clear();
    let plan = compile(&scan, headers).unwrap();
    assert_eq!(plan.dag_layers[0], ["0-Delta", "T14"]);
    assert_eq!(plan.initial_frontier, ["0-Delta"]);
    assert!(plan.declared_phases[2].thread_ids.iter().any(|id| id == "T14"));
}

#[test]
fn rejects_acyclic_dependency_on_a_later_phase() {
    let (mut scan, headers) = fixture();
    scan.document.threads[1].depends_on.push("T14".into());
    let errors = compile(&scan, headers).unwrap_err();
    assert!(errors.iter().all(|d| d.code != ParseDiagnosticCode::Cycle));
    assert!(errors.iter().any(|d| {
        d.code == ParseDiagnosticCode::Dependency
            && d.severity == DiagnosticSeverity::Error
            && d.thread_id.as_deref() == Some("T1")
            && d.message.contains("T14")
            && d.message.contains("wave-1")
            && d.message.contains("wave-2")
            && !d.fix.is_empty()
    }));
}

#[test]
fn rejects_orphan_even_when_it_has_a_dag_layer() {
    let (scan, mut headers) = fixture();
    headers.declared_phases[1].thread_ids.retain(|id| id != "4B");
    let errors = compile(&scan, headers).unwrap_err();
    assert!(errors.iter().any(|d| {
        d.code == ParseDiagnosticCode::Stage
            && d.thread_id.as_deref() == Some("4B")
            && d.message.contains("phase")
    }));
}

#[test]
fn reports_a_cycle_within_a_phase() {
    let (mut scan, headers) = fixture();
    let node = scan
        .document
        .threads
        .iter_mut()
        .find(|t| t.id == "S1A")
        .unwrap();
    node.depends_on.push("S2".into());
    let errors = compile(&scan, headers).unwrap_err();
    assert!(errors.iter().any(|d| {
        d.code == ParseDiagnosticCode::Cycle
            && d.message.contains("S1A")
            && d.message.contains("S2")
            && !d.fix.is_empty()
    }));
}

#[test]
fn legacy_preparation_cannot_schedule_a_backward_wave_dependency() {
    let source = source(&[("Wave 1", "1:2"), ("Wave 2", "2:None"), ("Stage B", "Final-Gate:1")]);
    let graph = parse_plan_document(&source, &routing());
    let errors = compile_execution_plan(&graph, &target()).unwrap_err();
    assert!(errors.iter().any(|d| {
        d.code == ParseDiagnosticCode::Dependency
            && d.thread_id.as_deref() == Some("T1")
            && d.message.contains("T2")
            && d.message.contains("inversion")
    }), "{errors:?}");
}

#[test]
fn legacy_preparation_rejects_lost_barriers_and_external_gates() {
    let source = source(&[("Wave 1", "1:None"), ("Stage B", "Final-Gate:1")]);
    let graph = parse_plan_document(&source, &routing());
    let errors = compile_execution_plan(&graph, &target()).unwrap_err();
    assert!(errors.iter().any(|d| {
        d.code == ParseDiagnosticCode::Stage && d.fix.contains("compile_declared_execution_plan")
    }), "{errors:?}");
}

#[test]
fn explicit_wave_metadata_cannot_erase_phase_headings_in_legacy_compilation() {
    let text = source(&[("Wave 1", "1:None"), ("Wave 2", "2:None"), ("Stage B", "Final-Gate:1,2")])
        .replace("Work 1\n", "Work 1\n- **Wave:** 1\n")
        .replace("Work 2\n", "Work 2\n- **Wave:** 2\n")
        .replace("- **External Gates:** legal, release\n", "");
    let graph = parse_plan_document(&text, &routing());
    let errors = compile_execution_plan(&graph, &target()).unwrap_err();
    assert!(errors.iter().any(|d| {
        d.code == ParseDiagnosticCode::Stage
            && d.thread_id.as_deref() == Some("T1")
            && d.fix.contains("compile_declared_execution_plan")
    }), "{errors:?}");
}

#[test]
fn single_workspace_validates_paths_and_only_orders_writers_within_a_phase() {
    let text = source(&[("Wave 1", "1:None 2:None"), ("Wave 2", "3:None")]);
    let (_, body) = text.split_once("## Wave 1").unwrap();
    let text = format!("# Release\n## Wave 1{}", body.replace("app:", ""))
        .replace("src/3.rs", "src/1.rs");
    let (scan, headers) = scan_plan_with_headers(&text);
    assert_eq!(compile(&scan, headers).unwrap().threads.len(), 3);
    for (path, code) in [
        ("src/1.rs", ParseDiagnosticCode::Conflict),
        ("../outside.rs", ParseDiagnosticCode::Ownership),
    ] {
        let (scan, headers) = scan_plan_with_headers(&text.replace("src/2.rs", path));
        let errors = compile(&scan, headers).unwrap_err();
        assert!(errors.iter().any(|d| {
            d.code == code && d.thread_id.as_deref() == Some("T2")
        }), "{errors:?}");
    }
}

#[test]
fn declared_compilation_enforces_the_inclusive_budget_stop() {
    let source = source(&[("Wave 1", "1:None")]).replace("100k", "200k");
    let (scan, headers) = scan_plan_with_headers(&source);
    let errors = compile(&scan, headers).unwrap_err();
    assert!(errors.iter().any(|d| {
        d.code == ParseDiagnosticCode::Budget
            && d.severity == DiagnosticSeverity::Error
            && d.thread_id.as_deref() == Some("T1")
            && d.line == scan.document.source_map.threads[0].fields["estPeakContext"].line
    }), "{errors:?}");
    let (scan, headers) = scan_plan_with_headers(&source.replace("200k", "199999"));
    assert_eq!(compile(&scan, headers).unwrap().threads[0].est_peak_context, 199_999);
}
