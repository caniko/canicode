use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use canicode_upstream_watch::ledger::{
    GPUI_SEED_COMMIT, GPUI_WATCH_REPO, GpuiRangeUpdate, LedgerError, ScanInput, advance_gpui_range,
    ingest_scan, open_ledger,
};
use canicode_upstream_watch::manifest::{Candidate, RefCursor, WatchManifest, read_manifest};
use rusqlite::Connection;
use serde_json::{Value, json};
use tempfile::TempDir;

const FORK: &str = "MiaAI-Lab/m3code";
const UPSTREAM: &str = "pingdotgg/t3code";
const MAIN: &str = "refs/heads/main";
const NIGHTLY: &str = "refs/tags/nightly";

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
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
        "{args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

fn change(dir: &Path, title: &str) -> String {
    fs::write(dir.join("app.txt"), title).unwrap();
    git(dir, &["add", "app.txt"]);
    git(dir, &["commit", "-m", title]);
    git(dir, &["rev-parse", "HEAD"])
}

struct Fixture {
    root: TempDir,
    fork: PathBuf,
    upstream: PathBuf,
    base: String,
}

impl Fixture {
    fn new() -> Self {
        let root = TempDir::new().unwrap();
        let fork = root.path().join("fork");
        let upstream = root.path().join("upstream");
        git(root.path(), &["init", "-b", "main", "fork"]);
        let base = change(&fork, "base");
        git(root.path(), &["clone", "fork", "upstream"]);
        let policy = json!({
            "schemaVersion": 1, "policyVersion": 2, "collectionOrder": [FORK, UPSTREAM],
            "canicodeBaseline": {
                "upstreamTag": "v1.0.0", "upstreamCommit": base, "effectVersion": "4.2.0"
            },
            "repositories": {
                FORK: {"url": fork, "defaultBranch": "main", "track": "android-omp-audit",
                    "watchAllTags": true, "watchedBranchPatterns": ["main", "fix/*"],
                    "initialCursors": {MAIN: base}},
                UPSTREAM: {"url": upstream, "defaultBranch": "main", "track": "upstream",
                    "watchStableTags": true, "watchedBranchPatterns": ["main"],
                    "initialCursors": {MAIN: base}}
            }
        });
        fs::write(root.path().join("policy.json"), policy.to_string()).unwrap();
        Self {
            root,
            fork,
            upstream,
            base,
        }
    }

    fn cli(&self) -> Command {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_canicode-upstream-watch"));
        cmd.current_dir(self.root.path())
            .env("CANICODE_UPSTREAM_HEAD", &self.base)
            .args(["scan", "--config", "policy.json", "--out", "out.json"])
            .args(["--cache-dir", "cache"]);
        cmd
    }

    fn scan(&self, prior: Option<&WatchManifest>) -> WatchManifest {
        let mut cmd = self.cli();
        if let Some(prior) = prior {
            let raw = serde_json::to_vec(prior).unwrap();
            fs::write(self.root.path().join("prior.json"), raw).unwrap();
            cmd.args(["--state", "prior.json"]);
        }
        let out = cmd.output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        read_manifest(&fs::read(self.root.path().join("out.json")).unwrap()).unwrap()
    }
}

fn refs_for<'a>(scan: &'a WatchManifest, commit: &str) -> &'a [String] {
    scan.candidates
        .iter()
        .find_map(|candidate| match candidate {
            Candidate::Commit { members, .. } => members
                .iter()
                .find(|m| m.sha == commit)
                .map(|m| m.refs.as_slice()),
            _ => None,
        })
        .expect("missing commit candidate")
}

#[test]
fn first_seen_refs_start_at_inventory_and_tag_survives_head_updates_deletion_and_restore() {
    let f = Fixture::new();
    let main = change(&f.fork, "on main");
    let first = f.scan(None);
    git(&f.fork, &["switch", "-c", "unwatched"]);
    let tagged = change(&f.fork, "nightly only");
    git(&f.fork, &["tag", "-a", "nightly", "-m", "build"]);
    let raw = git(&f.fork, &["rev-parse", NIGHTLY]);
    git(&f.fork, &["branch", "fix/new", &main]);
    let next = f.scan(Some(&first));
    assert_eq!(refs_for(&next, &tagged), [NIGHTLY]);
    assert_eq!(refs_for(&next, &main), ["refs/heads/fix/new", NIGHTLY]);
    assert_eq!(next.ref_cursors[FORK][NIGHTLY].tip, raw);
    assert_ne!(raw, tagged);
    assert!(!next.ref_cursors[FORK].contains_key("refs/heads/unwatched"));

    git(&f.fork, &["switch", "main"]);
    let head = change(&f.fork, "main only");
    let advanced = f.scan(Some(&next));
    assert_eq!(
        advanced.ref_cursors[FORK][NIGHTLY],
        next.ref_cursors[FORK][NIGHTLY]
    );
    assert_eq!(refs_for(&advanced, &head), [MAIN]);
    assert_eq!(advanced.candidates.len(), 1);

    git(&f.fork, &["tag", "-d", "nightly"]);
    let deleted = f.scan(Some(&advanced));
    assert_eq!(deleted.ref_cursors[FORK][NIGHTLY].status, "deleted");
    assert_eq!(deleted.ref_cursors[FORK][NIGHTLY].tip, raw);
    git(&f.fork, &["update-ref", NIGHTLY, &raw]);
    let restored = f.scan(Some(&deleted));
    assert_eq!(restored.ref_cursors[FORK][NIGHTLY].status, "active");
    assert!(restored.candidates.is_empty());
}

#[test]
fn moved_tag_scans_its_delta_and_reannotation_reports_raw_tips_once() {
    let f = Fixture::new();
    git(&f.fork, &["switch", "--detach"]);
    change(&f.fork, "first");
    git(&f.fork, &["tag", "nightly"]);
    let first = f.scan(None);
    let second = change(&f.fork, "second");
    git(&f.fork, &["tag", "-f", "nightly"]);
    let moved = f.scan(Some(&first));
    assert_eq!(refs_for(&moved, &second), [NIGHTLY]);
    assert_eq!(moved.candidates.len(), 2);
    assert_eq!(moved.ref_cursors[FORK][NIGHTLY].status, "rewritten");

    git(&f.fork, &["tag", "-fa", "nightly", "-m", "same commit"]);
    let raw = git(&f.fork, &["rev-parse", NIGHTLY]);
    let annotated = f.scan(Some(&moved));
    assert!(matches!(
        annotated.candidates.as_slice(),
        [Candidate::RefRewritten { old_tip, new_tip, git_ref, .. }]
        if old_tip == &second && new_tip == &raw && git_ref == NIGHTLY
    ));
    let unchanged = f.scan(Some(&annotated));
    assert_eq!(unchanged.ref_cursors[FORK][NIGHTLY].status, "rewritten");
    assert!(unchanged.candidates.is_empty());
}

#[test]
fn upstream_tracks_only_stable_raw_tags_and_peels_the_highest_wave_without_a_commit_range() {
    let f = Fixture::new();
    git(&f.upstream, &["tag", "v1.0.0"]);
    git(&f.upstream, &["switch", "--detach"]);
    let commit = change(&f.upstream, "CVE-2026-1234 tag only");
    for tag in ["v1.2.0", "v1.11.0-rc.1", "v2.00.0", "nightly"] {
        git(&f.upstream, &["tag", tag]);
    }
    git(&f.upstream, &["tag", "-a", "v1.10.0", "-m", "stable"]);
    let raw = git(&f.upstream, &["rev-parse", "refs/tags/v1.10.0"]);
    let scan = f.scan(None);
    assert_eq!(scan.ref_cursors[UPSTREAM].len(), 4);
    assert_eq!(scan.ref_cursors[UPSTREAM]["refs/tags/v1.10.0"].tip, raw);
    let wave = scan.wave.as_ref().unwrap();
    assert_eq!(wave.target_tag, "v1.10.0");
    assert_eq!(wave.target_commit, commit);
    assert!(scan.candidates.is_empty());
    git(&f.upstream, &["tag", "-d", "v1.10.0", "v1.2.0"]);
    assert!(f.scan(Some(&scan)).wave.is_none());
}

#[test]
fn tag_only_orphan_has_paths_and_a_patch_id() {
    let f = Fixture::new();
    git(&f.fork, &["switch", "--orphan", "isolated"]);
    let root = change(&f.fork, "standalone nightly");
    git(&f.fork, &["tag", "nightly"]);
    git(&f.fork, &["switch", "main"]);
    git(&f.fork, &["branch", "-D", "isolated"]);
    let scan = f.scan(None);
    assert_eq!(refs_for(&scan, &root), [NIGHTLY]);
    let [Candidate::Commit { members, .. }] = scan.candidates.as_slice() else {
        panic!("expected one root commit");
    };
    assert_eq!(members[0].relevant_paths, ["app.txt"]);
    assert_ne!(members[0].patch_id, root);
    assert!(f.scan(Some(&scan)).candidates.is_empty());
}

#[test]
fn policy_one_discards_only_refs_before_decoding_and_preserves_ghsa_boundary_ids() {
    let f = Fixture::new();
    let head = change(&f.fork, "from inventory");
    let prior = json!({
        "schemaVersion": 1.0, "policyVersion": 1.0, "scanComplete": true,
        "candidates": [{"kind": "legacy"}],
        "refCursors": {FORK: {MAIN: {"tip": head, "status": "active"}, NIGHTLY: "legacy"}},
        "ghsaCursors": {FORK: {"latestUpdatedAt": "2026-12-01T00:00:00.000Z",
            "seenIds": ["GHSA-1234-abcd-5678", "GHSA-1234-abcd-8765"]}}
    });
    let path = f.root.path().join("prior.json");
    fs::write(&path, prior.to_string()).unwrap();
    let out = f.cli().args(["--state", "prior.json"]).output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let scan = read_manifest(&fs::read(f.root.path().join("out.json")).unwrap()).unwrap();
    assert_eq!(refs_for(&scan, &head), [MAIN]);
    assert!(!scan.ref_cursors[FORK].contains_key(NIGHTLY));
    assert_eq!(json!(scan.ghsa_cursors[FORK]), prior["ghsaCursors"][FORK]);
    assert_eq!(fs::read_to_string(&path).unwrap(), prior.to_string());
    let alias = f.cli().args(["--state", "./out.json"]).output().unwrap();
    assert!(!alias.status.success());
    let raw = fs::read(f.root.path().join("out.json")).unwrap();
    assert_eq!(read_manifest(&raw).unwrap(), scan);
    let mut numeric = json!(scan);
    numeric["policyVersion"] = json!(2.0);
    fs::write(&path, numeric.to_string()).unwrap();
    let out = f.cli().args(["--state", "prior.json"]).output().unwrap();
    assert!(out.status.success());
    let resumed = read_manifest(&fs::read(f.root.path().join("out.json")).unwrap()).unwrap();
    assert_eq!(resumed.ghsa_cursors, scan.ghsa_cursors);
    assert!(resumed.candidates.is_empty());
}

#[test]
fn invalid_checkpoint_never_falls_back_to_inventory_or_writes_a_manifest() {
    let f = Fixture::new();
    let path = f.root.path().join("prior.json");
    let reject = || {
        let out = f.cli().args(["--state", "prior.json"]).output().unwrap();
        assert!(!out.status.success());
        assert!(!f.root.path().join("out.json").exists());
        assert!(!f.root.path().join("cache").exists());
    };
    reject();
    let mut prior = json!({
        "schemaVersion": 1, "scanComplete": true, "refCursors": {}, "ghsaCursors": {}
    });
    fs::write(&path, prior.to_string()).unwrap();
    reject();
    prior["policyVersion"] = json!(2);
    for (field, invalid) in [
        ("policyVersion", json!(3)),
        ("policyVersion", json!(0)),
        ("policyVersion", json!(1.5)),
        ("policyVersion", json!("2")),
        ("policyVersion", Value::Null),
        ("schemaVersion", json!(2)),
        ("schemaVersion", json!(1.5)),
        ("schemaVersion", json!("1")),
        ("scanComplete", json!(false)),
        ("errors", json!([{}])),
        ("refCursors", json!([])),
        ("ghsaCursors", Value::Null),
        ("refCursors", json!({FORK: {MAIN: {"tip": "A".repeat(40), "status": "active"}}})),
        ("refCursors", json!({FORK: {MAIN: {"tip": f.base, "status": "other"}}})),
    ] {
        let mut bad = prior.clone();
        bad[field] = invalid;
        fs::write(&path, bad.to_string()).unwrap();
        reject();
    }
    for version in [1, 2] {
        prior["policyVersion"] = json!(version);
        for cursor in [
            json!({"seenIds": []}),
            json!({"latestUpdatedAt": null, "seenIds": ["GHSA-1234-abcd-5678"]}),
            json!({"latestUpdatedAt": "2026-12-01T00:00:00Z", "seenIds": []}),
            json!({"latestUpdatedAt": "2026-12-01T00:00:00.000Z", "seenIds": ["bad"]}),
        ] {
            prior["ghsaCursors"][FORK] = cursor;
            fs::write(&path, prior.to_string()).unwrap();
            reject();
        }
    }
}

#[test]
fn unavailable_old_tag_fails_the_scan_without_advancing_other_refs() {
    let f = Fixture::new();
    let mut prior = f.scan(None);
    prior.ref_cursors.get_mut(FORK).unwrap().insert(
        NIGHTLY.into(),
        RefCursor {
            tip: "a".repeat(40),
            status: "active".into(),
        },
    );
    change(&f.fork, "new");
    git(&f.fork, &["tag", "nightly"]);
    change(&f.upstream, "elsewhere");
    let raw = serde_json::to_vec(&prior).unwrap();
    fs::write(f.root.path().join("prior.json"), raw).unwrap();
    let out = f.cli().args(["--state", "prior.json"]).output().unwrap();
    assert!(!out.status.success());
    let raw = fs::read(f.root.path().join("out.json")).unwrap();
    let failed: WatchManifest = serde_json::from_slice(&raw).unwrap();
    assert!(!failed.scan_complete);
    assert_eq!(failed.errors[0].repo, FORK);
    assert_eq!(failed.ref_cursors, prior.ref_cursors);
    assert_eq!(failed.ghsa_cursors, prior.ghsa_cursors);
}

#[test]
fn migrated_v2_ledger_ingests_tag_only_commit_without_resetting_gpui() {
    let f = Fixture::new();
    git(&f.fork, &["switch", "--detach"]);
    let tagged = change(&f.fork, "tagged");
    git(&f.fork, &["tag", "nightly"]);
    let manifest = f.scan(None);
    let db = f.root.path().join("ledger.sqlite");
    Connection::open(&db)
        .unwrap()
        .execute_batch("PRAGMA user_version = 1;")
        .unwrap();
    assert!(matches!(
        open_ledger(&db, false, false),
        Err(LedgerError::RequiresMigrationV2)
    ));
    let ledger = open_ledger(&db, false, true).unwrap();
    let gpui = "b".repeat(40);
    advance_gpui_range(
        &ledger,
        &GpuiRangeUpdate {
            repo: GPUI_WATCH_REPO.into(),
            base_commit: GPUI_SEED_COMMIT.into(),
            head_commit: gpui.clone(),
            is_ancestor: true,
            scan_complete: true,
            delivery_confirmed: true,
            delivery_receipt: Some("receipt".into()),
            commit_count: 1,
            payload_json: "{}".into(),
        },
    )
    .unwrap();
    ingest_scan(
        &ledger,
        &ScanInput {
            key: "local:tag-only".into(),
            manifest: Some(manifest),
            hosted: None,
            recover: None,
        },
    )
    .unwrap();
    drop(ledger);
    let reopened = open_ledger(&db, false, false).unwrap();
    assert_eq!(reopened.user_version().unwrap(), 2);
    assert_eq!(reopened.gpui_checkpoint().unwrap().cursor_commit, gpui);
    let sha: String = reopened
        .conn()
        .query_row("SELECT sha FROM fork_members", [], |row| row.get(0))
        .unwrap();
    assert_eq!(sha, tagged);
}
