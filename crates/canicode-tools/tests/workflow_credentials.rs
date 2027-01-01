use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

use canicode_tools::release_version::{RELEASE_PACKAGE_FILES, set_release_version};
use canicode_tools::workflow_credentials::{audit_workflow_source, audit_workflows_dir};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

#[test]
fn audits_all_repository_github_workflows() {
    let workflows_dir = repo_root().join(".github/workflows");
    let audited = audit_workflows_dir(&workflows_dir).expect("workflow credentials audit");
    assert!(audited.iter().any(|w| w == "canicode-windows.yml"));
}

#[test]
fn rejects_forbidden_workflow_patterns_and_untrusted_pr_secrets() {
    let all = BTreeSet::from(["sample.yml".to_string()]);

    let upstream_leak = r#"
name: Leak
on: push
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - run: echo pingdotgg/t3code
"#;
    assert!(
        audit_workflow_source("sample.yml", upstream_leak, &all)
            .unwrap_err()
            .to_string()
            .contains("upstream-only reference")
    );

    let write_all = r#"
name: BadPerms
on: push
permissions: write-all
jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - run: echo hi
"#;
    assert!(
        audit_workflow_source("sample.yml", write_all, &all)
            .unwrap_err()
            .to_string()
            .contains("write-all is forbidden")
    );

    let inherit_secrets = r#"
name: Reusable
on: workflow_dispatch
permissions:
  contents: read
jobs:
  call:
    uses: ./.github/workflows/sample.yml
    secrets: inherit
"#;
    assert!(
        audit_workflow_source("sample.yml", inherit_secrets, &all)
            .unwrap_err()
            .to_string()
            .contains("secrets: inherit")
    );

    let retired_ci = r#"
name: RefCi
on: push
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - run: echo web-preview.yml
"#;
    assert!(
        audit_workflow_source("sample.yml", retired_ci, &all)
            .unwrap_err()
            .to_string()
            .contains("retired workflow reference")
    );

    // Branch protection requires Windows sidecar builds, not Windows releases.
    let root = repo_root();
    for rel in [
        "simit.toml",
        ".simit/workflows/canicode-guardrails.yml.in",
        ".simit/workflows/upstream-watch.yml.in",
        ".github/workflows/canicode-guardrails.yml",
        ".github/workflows/upstream-watch.yml",
        ".github/workflows/nix-builds.yaml",
        ".github/workflows/release-cli.yml",
        ".github/workflows/release-desktop.yml",
        ".github/workflows/sign-archives.yml",
    ] {
        let text = fs::read_to_string(root.join(rel)).expect(rel);
        let lower = text.to_lowercase();
        assert!(!lower.contains("winget"), "{rel} must not mention winget");
        if rel != "simit.toml" {
            assert!(
                !lower.contains("canicode-windows"),
                "{rel} must not invoke Windows qualification"
            );
        }
        assert!(
            !lower.contains("windows-2025") && !lower.contains("windows-11-arm"),
            "{rel} must not reference Windows runners"
        );
    }
}

#[test]
fn release_version_bump_rewrites_only_the_version_of_each_release_manifest() {
    let root = repo_root();
    for file in RELEASE_PACKAGE_FILES {
        let manifest = fs::read_to_string(root.join(file)).expect("read release manifest");
        let next = set_release_version(&manifest, "98.7.6").expect("set release version");
        let orig_json: serde_json::Value = serde_json::from_str(&manifest).unwrap();
        let next_json: serde_json::Value = serde_json::from_str(&next).unwrap();
        let mut expected = orig_json.clone();
        expected["version"] = serde_json::Value::String("98.7.6".to_string());
        assert_eq!(next_json, expected);
        assert_eq!(set_release_version(&next, "98.7.6").unwrap(), next);

        let orig_lines: Vec<&str> = manifest.lines().collect();
        let next_lines: Vec<&str> = next.lines().collect();
        let diff_count = orig_lines
            .iter()
            .zip(next_lines.iter())
            .filter(|(a, b)| a != b)
            .count();
        assert_eq!(diff_count, 1);
    }

    for invalid in ["", "1", "1.2", "v1.2.3", r#"1.2.3", "x": "y"#] {
        let err = set_release_version("{\n  \"version\": \"1.0.0\"\n}\n", invalid)
            .unwrap_err()
            .to_string();
        assert!(err.contains("Invalid"), "version={invalid} err={err}");
    }

    assert_eq!(
        set_release_version("{\n  \"version\": \"1.0.0\"\n}\n", "1.2.3-rc.1").unwrap(),
        "{\n  \"version\": \"1.2.3-rc.1\"\n}\n"
    );
    assert!(
        set_release_version("{\n  \"name\": \"x\"\n}\n", "1.2.3")
            .unwrap_err()
            .to_string()
            .contains("exactly one")
    );
}
