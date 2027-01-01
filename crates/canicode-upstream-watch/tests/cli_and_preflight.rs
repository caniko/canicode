use std::fs;
use std::process::Command;

use tempfile::TempDir;

use canicode_upstream_watch::paperclip::valid_paperclip_url;
use canicode_upstream_watch::policy::{
    PINNED_POLICY_V2_ERROR, assert_pinned_policy_v2, policies_match_ignoring_baseline,
    select_next_stable_tag,
};
use canicode_upstream_watch::review::validate_review_state;
use canicode_upstream_watch::wave_preflight::{
    WavePreflightOptions, generate_wave_preflight, render_wave_preflight_markdown,
};

#[test]
fn cli_binaries_advertise_required_v2_flags() {
    let watch_help = Command::new(env!("CARGO_BIN_EXE_canicode-upstream-watch"))
        .arg("--help")
        .output()
        .expect("run canicode-upstream-watch --help");
    assert!(watch_help.status.success());
    let watch_stdout = String::from_utf8_lossy(&watch_help.stdout);
    for flag in [
        "--integrate",
        "--manifest",
        "--preflight-json",
        "--skip-wave",
        "--recover",
        "--dry-run",
        "--migrate-v2",
    ] {
        assert!(
            watch_stdout.contains(flag),
            "canicode-upstream-watch --help missing {flag}"
        );
    }

    let review_help = Command::new(env!("CARGO_BIN_EXE_canicode-upstream-review"))
        .arg("--help")
        .output()
        .expect("run canicode-upstream-review --help");
    assert!(review_help.status.success());
    assert!(String::from_utf8_lossy(&review_help.stdout).contains("--routine"));

    let preflight_help = Command::new(env!("CARGO_BIN_EXE_canicode-wave-preflight"))
        .arg("--help")
        .output()
        .expect("run canicode-wave-preflight --help");
    assert!(preflight_help.status.success());
    assert!(String::from_utf8_lossy(&preflight_help.stdout).contains("--base-tag"));
}

#[test]
fn validates_paperclip_url_pinned_policy_and_review_state() {
    assert!(valid_paperclip_url("http://127.0.0.1:3117"));
    assert!(valid_paperclip_url("http://[::1]:3117/"));
    assert!(!valid_paperclip_url("https://127.0.0.1:3117"));
    assert!(!valid_paperclip_url("http://localhost:3117"));
    assert!(!valid_paperclip_url("http://127.0.0.1:0"));

    let v2 = serde_json::json!({
        "policyVersion": 2,
        "forkSyncCadenceDays": 4,
        "waveTargetPolicy": "latest-stable-tag",
        "canicodeBaseline": {
            "upstreamTag": "v0.1.14",
            "upstreamCommit": "c0eed7328db2609e5a535be704e90638aef1c111",
            "effectVersion": "4.2.0"
        }
    });
    assert!(assert_pinned_policy_v2(&v2).is_ok());

    let mut moved_baseline = v2.clone();
    moved_baseline["canicodeBaseline"]["upstreamTag"] = serde_json::json!("v0.1.15");
    assert!(policies_match_ignoring_baseline(&moved_baseline, &v2));

    let v1 = serde_json::json!({ "policyVersion": 1 });
    assert_eq!(
        assert_pinned_policy_v2(&v1).unwrap_err().to_string(),
        PINNED_POLICY_V2_ERROR
    );

    assert_eq!(
        select_next_stable_tag(
            &[
                "v0.1.14".to_string(),
                "v0.1.15-rc.1".to_string(),
                "v0.1.16".to_string(),
                "v0.1.15".to_string(),
            ],
            "v0.1.14"
        ),
        Some("v0.1.16".to_string())
    );

    let routine_json = r#"{
        "title": "Canicode upstream review",
        "status": "active",
        "assignee": { "name": "Engineering lead" },
        "triggers": [{ "kind": "schedule", "enabled": false }],
        "project": {
            "name": "canicode",
            "executionWorkspacePolicy": { "enabled": true, "defaultMode": "isolated_workspace" }
        }
    }"#;
    let settings_json = r#"{"enableIsolatedWorkspaces": true}"#;
    let out = validate_review_state("rt-1", routine_json, settings_json).unwrap();
    assert_eq!(out.routine, "rt-1");
    assert!(out.isolated);
    assert_eq!(out.status, "active");
}

#[test]
fn wave_preflight_generates_report_and_markdown_on_git_fixture() {
    let tmp = TempDir::new().unwrap();
    let repo = tmp.path();
    let git = |args: &[&str]| {
        let out = Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_AUTHOR_NAME", "Fixture")
            .env("GIT_AUTHOR_EMAIL", "fixture@example.invalid")
            .env("GIT_COMMITTER_NAME", "Fixture")
            .env("GIT_COMMITTER_EMAIL", "fixture@example.invalid")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };

    git(&["init", "-b", "main"]);
    fs::create_dir_all(repo.join("apps/server/src/auth")).unwrap();
    fs::write(repo.join("apps/server/src/auth/token.ts"), "export const v = 1;\n").unwrap();
    git(&["add", "."]);
    git(&["-c", "commit.gpgsign=false", "commit", "-m", "base"]);
    git(&["tag", "v0.1.14"]);

    fs::write(repo.join("apps/server/src/auth/token.ts"), "export const v = 2;\n").unwrap();
    fs::create_dir_all(repo.join("apps/watch")).unwrap();
    fs::write(repo.join("apps/watch/ignored.swift"), "struct Ignored {}\n").unwrap();
    git(&["add", "."]);
    git(&["-c", "commit.gpgsign=false", "commit", "-m", "update"]);
    git(&["tag", "v0.1.15"]);

    let report = generate_wave_preflight(&WavePreflightOptions {
        base_tag: "v0.1.14".to_string(),
        target_tag: "v0.1.15".to_string(),
        repo_dir: repo.to_path_buf(),
        canicode_ref: "main".to_string(),
        s2code_ref: "refs/canicode-watch/s2code/main".to_string(),
        m3code_ref: "refs/canicode-watch/m3code/main".to_string(),
        policy_path: None,
        generated_at: Some("2026-12-28T00:00:00.000Z".to_string()),
    })
    .unwrap();

    assert_eq!(report.schema_version, 1);
    assert_eq!(report.totals.changed_files, 2);
    assert_eq!(report.totals.excluded_files, 1);
    assert_eq!(report.totals.active_files, 1);
    assert!(report.guardrails.security_review_required);
    assert_eq!(
        report.guardrails.cross_company_gates.security_ticket_team.as_deref(),
        Some("SEC")
    );
    let md = render_wave_preflight_markdown(&report);
    assert!(md.contains("# Wave preflight: v0.1.14 -> v0.1.15"));
}

#[test]
fn gpui_cli_requires_repo_dir_and_preflight_json_rejects_null() {
    let tmp = TempDir::new().unwrap();
    let db = tmp.path().join("state.sqlite");

    // GPUI advance without --repo-dir must fail (cannot bypass git ancestry verification).
    let gpui_out = Command::new(env!("CARGO_BIN_EXE_canicode-upstream-watch"))
        .args([
            "gpui",
            "--db",
            &db.to_string_lossy(),
            "--base",
            "00b70cc7",
            "--head",
            "nonexistent",
            "--scan-complete",
            "--delivery-receipt",
            "receipt-1",
        ])
        .output()
        .unwrap();
    assert!(!gpui_out.status.success());
    assert!(
        String::from_utf8_lossy(&gpui_out.stderr).contains("--repo-dir is required"),
        "stderr={}",
        String::from_utf8_lossy(&gpui_out.stderr)
    );

    // --preflight-json null must be rejected.
    let bad_pf = tmp.path().join("null.json");
    fs::write(&bad_pf, "null").unwrap();
    let pf_out = Command::new(env!("CARGO_BIN_EXE_canicode-upstream-watch"))
        .args([
            "--db",
            &db.to_string_lossy(),
            "--preflight-json",
            &bad_pf.to_string_lossy(),
        ])
        .output()
        .unwrap();
    assert!(!pf_out.status.success());
    assert!(
        String::from_utf8_lossy(&pf_out.stderr).contains("invalid wave preflight"),
        "stderr={}",
        String::from_utf8_lossy(&pf_out.stderr)
    );
}

#[test]
fn scanner_peels_annotated_tags_detects_force_push_and_rejects_incomplete_prior_state() {
    use canicode_upstream_watch::manifest::Candidate;
    use canicode_upstream_watch::scanner::{ScanOptions, run_scan};

    let tmp = TempDir::new().unwrap();
    let git = |dir: &std::path::Path, args: &[&str]| -> String {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_AUTHOR_NAME", "Fixture")
            .env("GIT_AUTHOR_EMAIL", "fixture@example.invalid")
            .env("GIT_COMMITTER_NAME", "Fixture")
            .env("GIT_COMMITTER_EMAIL", "fixture@example.invalid")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };

    // Create upstream t3code repo with annotated tag v0.1.15.
    let upstream_repo = tmp.path().join("t3code");
    fs::create_dir(&upstream_repo).unwrap();
    git(&upstream_repo, &["init", "-b", "main"]);
    fs::write(upstream_repo.join("README.md"), "base\n").unwrap();
    git(&upstream_repo, &["add", "."]);
    git(&upstream_repo, &["-c", "commit.gpgsign=false", "commit", "-m", "base"]);
    let base_sha = git(&upstream_repo, &["rev-parse", "HEAD"]);
    git(&upstream_repo, &["tag", "v0.1.14"]);

    fs::write(upstream_repo.join("README.md"), "v0.1.15\n").unwrap();
    git(&upstream_repo, &["add", "."]);
    git(&upstream_repo, &["-c", "commit.gpgsign=false", "commit", "-m", "release v0.1.15"]);
    let release_commit_sha = git(&upstream_repo, &["rev-parse", "HEAD"]);
    git(
        &upstream_repo,
        &["-c", "tag.gpgsign=false", "tag", "-a", "v0.1.15", "-m", "annotated v0.1.15"],
    );
    let annotated_tag_obj_sha = git(&upstream_repo, &["rev-parse", "refs/tags/v0.1.15"]);
    assert_ne!(
        annotated_tag_obj_sha, release_commit_sha,
        "annotated tag object OID must differ from peeled commit OID"
    );

    // Create fork repo m3code with fast-forward commit, then later force-push rewrite.
    let fork_repo = tmp.path().join("m3code");
    fs::create_dir(&fork_repo).unwrap();
    git(&fork_repo, &["init", "-b", "main"]);
    fs::write(fork_repo.join("app.txt"), "init\n").unwrap();
    git(&fork_repo, &["add", "."]);
    git(&fork_repo, &["-c", "commit.gpgsign=false", "commit", "-m", "init"]);
    let fork_base = git(&fork_repo, &["rev-parse", "HEAD"]);

    fs::write(fork_repo.join("app.txt"), "ff-change\n").unwrap();
    git(&fork_repo, &["add", "."]);
    git(
        &fork_repo,
        &["-c", "commit.gpgsign=false", "commit", "-m", "Fix reconnect CVE-2026-1234"],
    );
    let fork_ff = git(&fork_repo, &["rev-parse", "HEAD"]);

    let config_path = tmp.path().join("policy.json");
    let policy_json = serde_json::json!({
        "schemaVersion": 1,
        "policyVersion": 2,
        "forkSyncCadenceDays": 4,
        "waveTargetPolicy": "latest-stable-tag",
        "collectionOrder": ["MiaAI-Lab/m3code", "pingdotgg/t3code"],
        "canicodeBaseline": {
            "upstreamTag": "v0.1.14",
            "upstreamCommit": base_sha,
            "effectVersion": "4.2.0"
        },
        "repositories": {
            "MiaAI-Lab/m3code": {
                "order": 1,
                "url": fork_repo.to_string_lossy(),
                "defaultBranch": "main",
                "track": "android-omp-audit",
                "watchGhsa": false,
                "watchStableTags": false,
                "watchedBranchPatterns": ["main"],
                "initialCursors": { "refs/heads/main": fork_base }
            },
            "pingdotgg/t3code": {
                "order": 2,
                "emitMainCommits": false,
                "url": upstream_repo.to_string_lossy(),
                "defaultBranch": "main",
                "track": "upstream",
                "watchGhsa": false,
                "watchStableTags": true,
                "watchedBranchPatterns": ["main"],
                "initialCursors": { "refs/heads/main": base_sha }
            }
        }
    });
    fs::write(&config_path, serde_json::to_string_pretty(&policy_json).unwrap()).unwrap();

    // Scan 1: fast-forward commit collected + CVE signature emitted + annotated tag peeled to commit SHA.
    let scan1_out = tmp.path().join("scan1.json");
    let m1 = run_scan(&ScanOptions {
        config_path: config_path.clone(),
        state_path: None,
        out_path: scan1_out.clone(),
        cache_dir: tmp.path().join("cache"),
        canicode_head_override: Some(base_sha.clone()),
        ghsa_api_base: None,
    })
    .unwrap();
    assert!(m1.scan_complete);
    assert_eq!(m1.commits_behind_main, 1);
    let wave = m1.wave.as_ref().expect("wave must be detected");
    assert_eq!(wave.target_tag, "v0.1.15");
    assert_eq!(
        wave.target_commit, release_commit_sha,
        "wave.targetCommit must be peeled commit SHA, not annotated tag object SHA"
    );
    assert!(
        m1.candidates
            .iter()
            .any(|c| matches!(c, Candidate::Commit { sha, .. } if sha == &fork_ff))
    );
    assert!(
        m1.candidates
            .iter()
            .any(|c| matches!(c, Candidate::Signature { sha, .. } if sha == &fork_ff))
    );

    // Force-push fork main to an amended commit (non-fast-forward).
    fs::write(fork_repo.join("app.txt"), "rewritten\n").unwrap();
    git(&fork_repo, &["add", "."]);
    git(
        &fork_repo,
        &["-c", "commit.gpgsign=false", "commit", "--amend", "-m", "Rewritten history"],
    );
    let fork_rewritten = git(&fork_repo, &["rev-parse", "HEAD"]);
    assert_ne!(fork_rewritten, fork_ff);

    // Scan 2: must detect force-push as rewritten + emit P0 RefRewritten candidate!
    let scan2_out = tmp.path().join("scan2.json");
    let m2 = run_scan(&ScanOptions {
        config_path: config_path.clone(),
        state_path: Some(scan1_out.clone()),
        out_path: scan2_out,
        cache_dir: tmp.path().join("cache"),
        canicode_head_override: Some(base_sha.clone()),
        ghsa_api_base: None,
    })
    .unwrap();
    assert_eq!(
        m2.ref_cursors["MiaAI-Lab/m3code"]["refs/heads/main"].status,
        "rewritten"
    );
    assert!(m2.candidates.iter().any(|c| matches!(
        c,
        Candidate::RefRewritten { old_tip, new_tip, .. }
            if old_tip == &fork_ff && new_tip == &fork_rewritten
    )));

    // Incomplete prior state must be rejected.
    let mut bad_prior = m1;
    bad_prior.scan_complete = false;
    let bad_state_path = tmp.path().join("incomplete-state.json");
    fs::write(&bad_state_path, serde_json::to_string(&bad_prior).unwrap()).unwrap();
    assert!(
        run_scan(&ScanOptions {
            config_path,
            state_path: Some(bad_state_path),
            out_path: tmp.path().join("scan3.json"),
            cache_dir: tmp.path().join("cache"),
            canicode_head_override: Some(base_sha),
            ghsa_api_base: None,
        })
        .is_err()
    );
}
