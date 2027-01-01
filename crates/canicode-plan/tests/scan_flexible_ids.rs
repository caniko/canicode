use std::fmt::Write;

use canicode_plan::grammar::{PLAN_LIMITS, ParseDiagnosticCode, PlanSection, utf16_slice};
use canicode_plan::scan::{scan_plan, scan_plan_with_headers};
use canicode_protocol::execution_plans::{ExternalGateKind, RepoAccessMode};

fn thread(plan: &mut String, id: &str, deps: &str) {
    writeln!(plan, "### Thread {id} — Work {id}\n- **Depends On:** {deps}").unwrap();
    if id == "4A" {
        plan.push_str("- **Owned Files:**
  - `demo-app:src/lib.rs`
  - canix:hosts/main.nix
  - harbor-bevy:src/game.rs
External Prerequisites:
- legal
- release
");
    } else {
        writeln!(plan, "- **Owned Files:** detritus:src/{id}.rs").unwrap();
    }
    if id == "Final-Gate" {
        plan.push_str("- **External Gates:** release, operations\n");
    }
    plan.push_str("- **Run Thread With:** @integrator
- **Review Subagent Model:** @reviewer_standard
- **Est. Peak Context:** 100k
```text
Files to Edit/Create: None
Read-Only Reference Files & Symbols: None
Verification Commands: cargo check
End-of-Cycle Review: Fresh-context reviewer using @reviewer_standard, max 2 fix cycles.
```
");
}

fn fixture(range: &str) -> String {
    let mut plan = String::from("# Plan 𝄞
## Repositories
- `demo-app`: `/work/demo-app`
- canix: /work/canix
- harbor-bevy: /work/harbor-bevy
- detritus: /work/detritus
- reference: `/work/reference` (read-only)
## External Gates
- legal: Legal sign-off [human_legal]
- release: Release checks (release_qualification)
- operations: Operator approval (human_operational)
## Wave 0 Delta
");
    thread(&mut plan, "0-Delta", "None");
    plan.push_str("## Wave 1\n");
    for id in ["1", "2", "3", "4A", "4B", "5", "6", "7", "8", "9", "10", "11", "12"] {
        thread(&mut plan, id, "0-Delta");
    }
    plan.push_str("## Wave 2\n");
    thread(&mut plan, "13", range);
    for id in 14..=18 {
        thread(&mut plan, &id.to_string(), &(id - 9).to_string());
    }
    plan.push_str("## Wave 3\n");
    thread(&mut plan, "19", "13–18");
    plan.push_str("## Stage A: Subsystem integration\n");
    thread(&mut plan, "S1A", "19");
    thread(&mut plan, "S1B", "19");
    thread(&mut plan, "S2", "S1A, S1B");
    thread(&mut plan, "S3", "S2");
    thread(&mut plan, "S4", "S3");
    thread(&mut plan, "S5", "S4");
    plan.push_str("## Stage B: Final integration\n");
    thread(&mut plan, "Final-Gate", "S1A, S1B, S2–S5");
    plan.replace('\n', "\r\n")
}

#[test]
fn six_phases_keep_split_ids_and_expand_fifty_edges() {
    for range in ["1–12", "1-12"] {
        let source = fixture(range);
        let (scan, headers) = scan_plan_with_headers(&source);
        assert!(scan.diagnostics.is_empty(), "{:?}", scan.diagnostics.first());
        let nodes = &scan.document.threads;
        assert_eq!(nodes.len(), 28);
        assert_eq!(nodes.iter().map(|n| n.depends_on.len()).sum::<usize>(), 50);
        let expected = [
            ("Wave 0 Delta", "0-Delta"),
            ("Wave 1", "T1 T2 T3 4A 4B T5 T6 T7 T8 T9 T10 T11 T12"),
            ("Wave 2", "T13 T14 T15 T16 T17 T18"),
            ("Wave 3", "T19"),
            ("Stage A", "S1A S1B S2 S3 S4 S5"),
            ("Stage B", "Final-Gate"),
        ];
        assert_eq!(headers.declared_phases.len(), expected.len());
        for (ordinal, (label, members)) in expected.into_iter().enumerate() {
            let phase = &headers.declared_phases[ordinal];
            assert_eq!(phase.ordinal, ordinal);
            assert_eq!(phase.label, label);
            assert_eq!(phase.thread_ids.join(" "), members);
            let span = headers.phase_spans[&phase.phase_id];
            let heading = utf16_slice(&source, span.start, span.end).unwrap();
            assert!(heading.starts_with(&format!("## {label}")));
        }
        assert_eq!(nodes[14].depends_on, headers.declared_phases[1].thread_ids);
        assert_eq!(nodes[20].depends_on, headers.declared_phases[2].thread_ids);
        assert_eq!(nodes[20].declared_wave, Some(3));
        assert_eq!(nodes[23].depends_on, ["S1A", "S1B"]);
        assert_eq!(nodes[23].section, PlanSection::D);
        assert_eq!(nodes[27].section, PlanSection::E);
        assert_eq!(nodes[27].depends_on, headers.declared_phases[4].thread_ids);
    }
}

#[test]
fn declarations_and_lists_preserve_utf16_spans() {
    let source = fixture("1–12");
    let (scan, headers) = scan_plan_with_headers(&source);
    let slice = |span: canicode_plan::grammar::SourceSpan| {
        utf16_slice(&source, span.start, span.end).unwrap()
    };
    assert_eq!(headers.repositories.len(), 5);
    assert_eq!(headers.repositories[0].access, RepoAccessMode::ReadWrite);
    assert_eq!(headers.repositories[4].access, RepoAccessMode::ReadOnly);
    assert_eq!(headers.repositories[4].workspace_root, "/work/reference");
    assert_eq!(
        slice(headers.repository_spans["reference"]),
        "- reference: `/work/reference` (read-only)"
    );
    let paths = &headers.qualified_owned_files["4A"];
    assert_eq!(paths[0].path, "src/lib.rs");
    assert_eq!(paths[1].repo_id, "canix");
    assert_eq!(paths[2].repo_id, "harbor-bevy");
    assert_eq!(headers.qualified_owned_files["4B"][0].repo_id, "detritus");
    assert_eq!(
        scan.document.threads[4].owned_files,
        ["demo-app:src/lib.rs", "canix:hosts/main.nix", "harbor-bevy:src/game.rs"]
    );
    let fields = &scan.document.source_map.threads[4].fields;
    assert_eq!(
        slice(fields["ownedFiles"]),
        concat!(
            "- **Owned Files:**\r\n  - `demo-app:src/lib.rs`\r\n",
            "  - canix:hosts/main.nix\r\n  - harbor-bevy:src/game.rs"
        )
    );
    assert_eq!(
        slice(fields["externalGates"]),
        "External Prerequisites:\r\n- legal\r\n- release"
    );
    assert_eq!(headers.external_gates.len(), 3);
    assert_eq!(headers.external_gates[0].kind, ExternalGateKind::HumanLegal);
    let release = &headers.external_gates[1];
    assert_eq!(release.kind, ExternalGateKind::ReleaseQualification);
    assert_eq!(release.label, "Release checks");
    assert!(release.human_only);
    assert_eq!(release.required_by_threads, ["4A", "Final-Gate"]);
    assert_eq!(slice(headers.gate_spans["release"][1]), "- release");
    assert_eq!(headers.external_gates[2].kind, ExternalGateKind::HumanOperational);
}

#[test]
fn rejects_bad_ranges_duplicate_aliases_and_nested_or_unknown_phases() {
    for bad in ["12-1", "1–S2", "S2–", "4B-4A", "1-2-3", "1–99999999999999999999"] {
        let mut source = String::from("## Wave 1\n");
        thread(&mut source, "4A", bad);
        let scan = scan_plan(&source);
        assert!(scan.document.threads[0].depends_on.is_empty());
        assert!(
            scan.diagnostics.iter().any(|d| {
                d.code == ParseDiagnosticCode::Dependency
                    && d.line == 3
                    && d.thread_id.as_deref() == Some("4A")
            }),
            "{bad}"
        );
    }
    let source = "## Wave 1\n**Thread 4A: One**\n**Thread 4a: Two**\n### Wave 2\n## Stage Z\n";
    let scan = scan_plan(source);
    let reported = |code, line| scan.diagnostics.iter().any(|d| d.code == code && d.line == line);
    assert!(reported(ParseDiagnosticCode::DuplicateId, 3));
    for line in [4, 5] {
        assert!(reported(ParseDiagnosticCode::Stage, line));
    }
}

#[test]
fn quoted_dependencies_and_numeric_ranges_use_declared_ids() {
    let source = "## Wave 1
### Thread None — Root
- **Depends On:** None
### Thread `1` — One
- **Depends On:** `None`
### Thread `2` — Two
- **Wave / Depends On:** `1` / `None`
### Thread 3 — Three
- **Depends On:** None
### Thread collect — Collect both
- **Depends On:** 1–2
### Thread mixed — Collect all
- **Depends On:** 1-3
";
    let nodes = scan_plan(source).document.threads;
    assert!(nodes[0].depends_on.is_empty());
    assert_eq!(nodes[1].depends_on, ["None"]);
    assert_eq!(nodes[2].depends_on, ["None"]);
    assert_eq!(nodes[4].depends_on, ["1", "2"]);
    assert_eq!(nodes[5].depends_on, ["1", "2", "T3"]);
}

#[test]
fn forward_ranges_are_bounded_and_do_not_change_legacy_headers() {
    let source = "## Section C
**Thread 3: Consumer**
- **Wave / Depends On:** 2 / 1–2, 4A–4B
**Thread 1B: Later**
**Thread 1A: Earlier**
**Thread 2: Separate**
";
    let scan = scan_plan(source);
    assert_eq!(
        scan.document.threads[0].depends_on,
        ["1A", "1B", "T2", "4A", "4B"]
    );
    let scan = scan_plan(&source.replace("1–2, 4A–4B", "1-999999999"));
    assert!(scan.diagnostics.iter().any(|d| d.code == ParseDiagnosticCode::Limit && d.line == 3));
    assert!(scan.document.threads[0].depends_on.len() <= PLAN_LIMITS.max_edges);
}

#[test]
fn legacy_integration_labels_and_phase_aliases_refer_to_the_same_threads() {
    let source = "## Section D — Stage A
**Subsystem Integration 1: Merge**
- **Depends On:** None
## Section E: Stage B
**Final Thread: Check**
- **Depends On:** S1
";
    let (scan, headers) = scan_plan_with_headers(source);
    assert_eq!(headers.declared_phases[0].thread_ids, ["SI1"]);
    assert_eq!(headers.declared_phases[1].thread_ids, ["FINAL"]);
    assert_eq!(scan.document.threads[1].depends_on, ["SI1"]);
}

#[test]
fn nested_section_cannot_hide_a_phase_and_notes_do_not_become_gates() {
    let source = "## Wave 1
### Thread 1 — Port to C#
- **External Gates:**
  - legal
  - release
- **Notes:** informational
### Section D — Stage A
";
    let (scan, headers) = scan_plan_with_headers(source);
    assert_eq!(scan.document.threads[0].title, "Port to C#");
    assert_eq!(headers.declared_phases.len(), 1);
    assert!(scan.diagnostics.iter().any(|d| d.code == ParseDiagnosticCode::Stage && d.line == 7));
    assert_eq!(headers.external_gates.len(), 2);
    assert_eq!(headers.external_gates[1].gate_id, "release");
    let span = scan.document.source_map.threads[0].fields["externalGates"];
    assert_eq!(
        utf16_slice(source, span.start, span.end),
        Some("- **External Gates:**\n  - legal\n  - release")
    );
}
