use std::collections::{BTreeMap, BTreeSet};

use canicode_plan::ownership::{
    PlanDiagnostic, ThreadOwnership, validate_multi_repo_ownership, validate_repo_bindings,
};
use canicode_plan::{DiagnosticSeverity, ParseDiagnosticCode};
use canicode_protocol::execution_plans::{RepoAccessMode, RepoScopedPath, RepositoryBinding};

fn repos() -> [RepositoryBinding; 4] {
    ["demo-app", "canix", "harbor-bevy", "detritus"].map(|id| RepositoryBinding {
        repo_id: id.into(),
        workspace_root: format!("/work/{id}"),
        base_revision: None,
        access: if id == "detritus" {
            RepoAccessMode::ReadOnly
        } else {
            RepoAccessMode::ReadWrite
        },
    })
}

fn path(repo: &str, path: &str) -> RepoScopedPath {
    RepoScopedPath {
        repo_id: repo.into(),
        path: path.into(),
    }
}

fn writer<'a>(id: &'a str, owned_files: &'a [RepoScopedPath]) -> ThreadOwnership<'a> {
    ThreadOwnership {
        id,
        phase_id: "build",
        owned_files,
        read_only_refs: &[],
    }
}

fn validate(threads: &[ThreadOwnership<'_>]) -> Vec<PlanDiagnostic> {
    validate_multi_repo_ownership(&repos(), threads, &BTreeMap::new())
}

#[test]
fn independent_repositories_can_share_relative_paths_and_read_detritus() {
    let diagnostics = validate(&[
        ThreadOwnership {
            read_only_refs: &[path("detritus", "Cargo.toml")],
            ..writer(
                "A",
                &[path("demo-app", "Cargo.toml"), path("harbor-bevy", "src/**")],
            )
        },
        writer(
            "B",
            &[path("canix", "Cargo.toml"), path("demo-app", "src/lib.rs")],
        ),
    ]);
    assert!(diagnostics.is_empty(), "{diagnostics:?}");
}

#[test]
fn every_write_to_detritus_is_blocking_including_globs() {
    let diagnostics = validate(&[writer(
        "A",
        &[
            path("canix", "src/lib.rs"),
            path("detritus", "src/lib.rs"),
            path("detritus", "**/*.rs"),
        ],
    )]);
    assert_eq!(diagnostics.len(), 2);
    for issue in diagnostics {
        assert_eq!(issue.severity, DiagnosticSeverity::Error);
        assert_eq!(issue.code, ParseDiagnosticCode::Ownership);
        assert_eq!(issue.thread_id.as_deref(), Some("A"));
        assert!(issue.message.contains("detritus") && issue.message.contains("read-only"));
    }
}

#[test]
fn rejects_escapes_and_undeclared_repositories_for_writes_and_references() {
    for invalid in [
        path("canix", "../detritus/Cargo.toml"),
        path("canix", r"src\..\lib.rs"),
        path("canix", "/etc/passwd"),
        path("canix", r"C:\work\file"),
        path("canix", r"\\server\share\file"),
        path("canix", "src/lib.rs\0.txt"),
        path("unknown", "Cargo.toml"),
    ] {
        let paths = std::slice::from_ref(&invalid);
        let diagnostics = validate(&[ThreadOwnership {
            read_only_refs: paths,
            ..writer("A", paths)
        }]);
        for field in ["ownedFiles", "readOnlyRefs"] {
            assert!(
                diagnostics.iter().any(|issue| {
                    issue.field.as_deref() == Some(field)
                        && issue.severity == DiagnosticSeverity::Error
                }),
                "{invalid:?} {field}: {diagnostics:?}"
            );
        }
    }
}

#[test]
fn incomparable_writers_conflict_on_normalized_files_and_intersecting_globs() {
    for (left, right) in [
        ("./src//main.rs", r"SRC\main.rs"),
        ("src/**/mod.rs", "src/mod.rs"),
        ("src/**/*.rs", "src/lib/ma?n.*"),
        ("src/?.rs", "src/??.rs"),
        ("src/j*.rs", "src/?\u{030c}.rs"),
        ("src/lib", "src/lib/mod.rs"),
    ] {
        let diagnostics = validate(&[
            writer("A", &[path("demo-app", left)]),
            writer("B", &[path("demo-app", right)]),
        ]);
        assert_eq!(diagnostics.len(), 1, "{left} vs {right}: {diagnostics:?}");
        let issue = &diagnostics[0];
        assert_eq!(issue.severity, DiagnosticSeverity::Error);
        assert_eq!(issue.code, ParseDiagnosticCode::Conflict);
        assert_eq!(issue.thread_id.as_deref(), Some("B"));
        assert_eq!(issue.related_ids, Some(vec!["A".into()]));
        assert!(issue.message.contains("demo-app"));
    }
}

#[test]
fn disjoint_globs_and_distinct_phases_do_not_conflict() {
    let diagnostics = validate(&[
        writer("A", &[path("demo-app", "src/*.rs")]),
        writer("B", &[path("demo-app", "src/*.toml")]),
        ThreadOwnership {
            phase_id: "release",
            ..writer("C", &[path("demo-app", "src/lib.rs")])
        },
    ]);
    assert!(diagnostics.is_empty(), "{diagnostics:?}");
}

#[test]
fn dependency_order_allows_reuse_in_either_declaration_order() {
    let files = [path("harbor-bevy", "Cargo.toml")];
    let ancestors = BTreeMap::from([("B".into(), BTreeSet::from(["A".into()]))]);
    for (first, second) in [("A", "B"), ("B", "A")] {
        let threads = [writer(first, &files), writer(second, &files)];
        let diagnostics = validate_multi_repo_ownership(&repos(), &threads, &ancestors);
        assert!(diagnostics.is_empty(), "{diagnostics:?}");
    }
}

#[test]
fn bindings_reject_duplicate_ids_and_invalid_or_overlapping_roots() {
    let mut bindings = repos();
    bindings[1].repo_id = "demo-app".into();
    assert!(validate_repo_bindings(&bindings).iter().any(|issue| {
        issue.code == ParseDiagnosticCode::DuplicateId && issue.severity == DiagnosticSeverity::Error
    }));

    let mut bindings = repos();
    for root in [
        "",
        "   ",
        "/work/./demo-app/",
        "/work/demo-app/sub",
        "/work",
        "/bad\0root",
    ] {
        bindings[1].workspace_root = root.into();
        assert!(
            validate_repo_bindings(&bindings)
                .iter()
                .any(|issue| issue.severity == DiagnosticSeverity::Error),
            "accepted {root:?}"
        );
    }
    bindings[1].workspace_root = "/work/demo-app-tools".into();
    assert!(validate_repo_bindings(&bindings).is_empty());
}
