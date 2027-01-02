use std::collections::BTreeSet;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;

use canicode_upstream_watch::manifest::{
    Candidate, MANIFEST_LIMIT, WatchManifest, WaveReference, read_manifest,
};
use canicode_upstream_watch::scanner::{ScanOptions, run_scan};
use serde_json::{Value, json};
use tempfile::TempDir;

const M3: &str = "MiaAI-Lab/m3code";
const K: &str = "zt-hky/k-code";
const S2: &str = "shuv1337/s2code";
const UP: &str = "pingdotgg/t3code";
const MAIN: &str = "refs/heads/main";

fn git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_AUTHOR_NAME", "Fixture")
        .env("GIT_AUTHOR_EMAIL", "fixture@example.invalid")
        .env("GIT_COMMITTER_NAME", "Fixture")
        .env("GIT_COMMITTER_EMAIL", "fixture@example.invalid")
        .output().unwrap();
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap().trim().into()
}

fn change(dir: &Path, title: &str, files: &[(&str, &str)]) -> String {
    for (name, text) in files {
        let path = dir.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
    git(dir, &["add", "."]);
    git(dir, &["commit", "-m", title]);
    git(dir, &["rev-parse", "HEAD"])
}

struct Fixture {
    root: TempDir,
    policy: Value,
    base: String,
}

impl Fixture {
    fn new(forks: &[&str]) -> Self {
        let root = TempDir::new().unwrap();
        git(root.path(), &["init", "-b", "main", "canicode"]);
        let canicode = root.path().join("canicode");
        let base = change(&canicode, "base", &[("base", "base\n")]);
        let mut policy: Value = serde_json::from_str(include_str!("../../../docs/internals/upstream-watch.json")).unwrap();
        let order = [forks, &[UP]].concat();
        policy["canicodeBaseline"]["upstreamCommit"] = json!(base);
        policy["canicodeUrl"] = json!(canicode);
        policy["collectionOrder"] = json!(order);
        policy["repositories"].as_object_mut().unwrap().retain(|key, _| order.contains(&key.as_str()));
        for repo in order {
            git(root.path(), &["clone", "canicode", repo]);
            let cfg = &mut policy["repositories"][repo];
            cfg["url"] = json!(root.path().join(repo));
            cfg["initialCursors"] = json!({MAIN: base});
            cfg["watchGhsa"] = json!(repo == UP);
        }
        Self { root, policy, base }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.root.path().join(name)
    }

    fn scan(&self, prior: Option<&WatchManifest>, api: Option<String>) -> WatchManifest {
        fs::write(self.path("policy.json"), self.policy.to_string()).unwrap();
        let state_path = prior.map(|m| {
            let path = self.path("prior.json");
            fs::write(&path, serde_json::to_vec(m).unwrap()).unwrap();
            path
        });
        let out_path = self.path("out.json");
        let result = run_scan(&ScanOptions {
            config_path: self.path("policy.json"),
            state_path,
            out_path: out_path.clone(),
            cache_dir: self.path("cache"),
            canicode_head_override: None,
            ghsa_api_base: api,
        })
        .unwrap();
        let raw = fs::read(out_path).unwrap();
        if result.scan_complete {
            read_manifest(&raw).unwrap()
        } else {
            assert!(read_manifest(&raw).is_err());
            serde_json::from_slice(&raw).unwrap()
        }
    }

    fn pages(&self, prior: Option<&WatchManifest>, pages: Vec<Response>) -> WatchManifest {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            for (index, page) in pages.into_iter().enumerate() {
                let (mut stream, _) = listener.accept().unwrap();
                let mut lines = BufReader::new(&stream).lines();
                let request = lines.next().expect("missing page request").unwrap();
                let query = if index == 0 {
                    "sort=updated&direction=asc&per_page=100".into()
                } else {
                    format!("page={}", index + 1)
                };
                assert_eq!(request, format!("GET /repos/{UP}/security-advisories?{query} HTTP/1.1"));
                for line in lines {
                    if line.unwrap().is_empty() { break; }
                }
                write!(stream, "HTTP/1.1 {}\r\nConnection: close\r\nContent-Length: {}\r\n{}\r\n{}",
                    page.status, page.body.len(), page.headers, page.body).unwrap();
            }
        });
        let scan = self.scan(prior, Some(format!("http://{addr}")));
        // Wake a pending accept if the scanner stopped before exhausting the supplied pages.
        drop(TcpStream::connect(addr));
        server.join().unwrap();
        scan
    }
}

#[test]
fn filters_both_main_histories_and_patch_equivalents_before_claiming_forks() {
    let f = Fixture::new(&[M3, K, S2]);
    let m = f.path(M3);
    let upstream = f.path(UP);
    let ours = f.path("canicode");
    let c = change(&ours, "already ours", &[("ours", "ours")]);
    let u = change(&upstream, "upstream", &[("theirs", "theirs")]);
    let signature = change(&upstream, &format!("{} auth bypass", "x".repeat(205)), &[("fix", "fix")]);
    for repo in [&upstream, &ours] {
        git(&m, &["fetch", repo.to_str().unwrap(), "main"]);
        git(&m, &["merge", "--no-edit", "FETCH_HEAD"]);
    }
    let first = change(&m, "mobile", &[("mobile", "change")]);
    git(&m, &["branch", "fix/omp-one"]);
    git(&m, &["tag", "nightly"]);
    git(&m, &["commit", "--allow-empty", "-m", "auth bypass"]);
    for fork in [K, S2] {
        let dir = f.path(fork);
        change(&dir, "diverge", &[("apps/marketing/skip", "skip")]);
        for (src, sha) in [(&ours, &c), (&upstream, &u), (&m, &first)] {
            git(&dir, &["fetch", src.to_str().unwrap(), "main"]);
            git(&dir, &["cherry-pick", sha]);
        }
    }
    git(&f.path(K), &["commit", "--amend", "-m", "Fix CVE-2026-1234"]);
    let alert = git(&f.path(K), &["rev-parse", "HEAD"]);
    let scan = f.scan(None, None);
    assert_eq!(scan.canicode_head, c, "{:?}", scan.errors);
    assert_eq!(scan.commits_behind_main, 2);
    let [
        Candidate::Commit { sha, members, also_seen_in, .. },
        Candidate::Signature { sha: duplicate, repo, .. },
        Candidate::Signature { sha: sig, title, .. },
    ] = scan.candidates.as_slice() else {
        panic!("unexpected candidates: {:?} {:?}", scan.candidates, scan.errors);
    };
    assert_eq!(sha, &first);
    assert_eq!(also_seen_in, &[K, S2]);
    assert_eq!(members[0].refs, ["refs/heads/fix/omp-one", MAIN, "refs/tags/nightly"]);
    assert_eq!(repo, K);
    assert_eq!(duplicate, &alert);
    assert_eq!(sig, &signature);
    assert_eq!(title, "auth bypass");
    assert!(scan.references.is_empty());
}

#[test]
fn omitted_order_preserves_fork_priority_and_non_ascii_subjects_emit_p0_evidence() {
    let mut f = Fixture::new(&[K, S2]);
    f.policy.as_object_mut().unwrap().remove("collectionOrder");
    let k = change(&f.path(K), "修复CVE-2026-1234", &[("k", "change")]);
    let s = change(&f.path(S2), "second", &[("s", "change")]);
    let u = change(&f.path(UP), "auth bypass修复", &[("u", "change")]);
    let scan = f.scan(None, None);
    let [
        Candidate::Signature { sha: fork, title, .. },
        Candidate::Commit { members, .. },
        Candidate::Commit { sha: other, .. },
        Candidate::Signature { sha: upstream, .. },
    ] = scan.candidates.as_slice() else {
        panic!("unexpected candidates: {:?} {:?}", scan.candidates, scan.errors);
    };
    assert_eq!(fork, &k);
    assert_eq!(title, "CVE-2026-1234");
    assert_eq!(members[0].title, "修复CVE-2026-1234");
    assert_eq!(members[0].severity, "P0");
    assert_eq!(other, &s);
    assert_eq!(upstream, &u);
}

#[test]
fn suppresses_excluded_hunks_but_keeps_replacements_and_mixed_paths() {
    let f = Fixture::new(&[M3]);
    let m = f.path(M3);
    let http = "apps/server/src/http.ts";
    let rpc = "packages/contracts/src/rpc.ts";
    change(&m, "setup", &[(http, "allow\n"), (rpc, "inferenceGateway(v1)\n")]);
    let prior = f.scan(None, None);
    change(&m, "auth bypass", &[(http, "allow ||\nINFERENCEgateway()\n")]);
    change(&m, "CVE-2026-1234", &[("apps/server/src/inference/secret.ts", "hidden")]);
    let mixed = change(&m, "mixed", &[(http, "allow ||\nINFERENCEgateway()\ncodexGateway()\n"),
        ("apps/mobile/ios/secret.ts", "hidden"), ("flake.nix", "kept")]);
    let replacement = change(&m, "replace", &[(rpc, "inferenceGateway(v2)\n")]);
    let adjacent = change(&m, "add unrelated hunk", &[(http, "codexGateway()\nallow ||\nINFERENCEgateway()\ncodexGateway()\nauthorize()\n")]);
    let scan = f.scan(Some(&prior), None);
    let [Candidate::Commit { members: a, .. }, Candidate::Commit { members: b, .. }, Candidate::Commit { members: c, .. }] = scan.candidates.as_slice() else {
        panic!("unexpected candidates: {:?} {:?}", scan.candidates, scan.errors);
    };
    assert_eq!(a[0].sha, mixed);
    assert_eq!(a[0].relevant_paths, ["flake.nix"]);
    assert_eq!(a[0].excluded_paths, ["apps/mobile/ios/secret.ts", http]);
    assert_eq!(a[0].exclusion_rules, ["deferred-ios", "m3-local-inference-gateway"]);
    assert!(!a[0].security_review_required && a[0].platform_review_required);
    assert_eq!(b[0].sha, replacement);
    assert_eq!(b[0].relevant_paths, [rpc]);
    assert!(b[0].security_review_required);
    assert_eq!(b[0].severity, "P1");
    assert_eq!(c[0].sha, adjacent);
    assert_eq!(c[0].relevant_paths, [http]);
}

#[test]
fn first_parent_pr_consumes_members_once_and_sync_is_only_a_reference() {
    let f = Fixture::new(&[M3, S2]);
    let m = f.path(M3);
    let s = f.path(S2);
    git(&s, &["switch", "-c", "sync/upstream-main"]);
    let adaptation = change(&s, "adapt", &[("adapt", "change")]);
    git(&m, &["fetch", s.to_str().unwrap(), "sync/upstream-main"]);
    git(&m, &["merge", "--ff-only", "FETCH_HEAD"]);
    let prior = f.scan(None, None);
    git(&s, &["switch", "main"]);
    git(&s, &["merge", "--no-ff", "-m", "Merge pull request #87 from x/sync/upstream-main", "sync/upstream-main"]);
    let sync = git(&s, &["rev-parse", "HEAD"]);
    git(&m, &["fetch", s.to_str().unwrap(), "main"]);
    git(&m, &["merge", "--ff-only", "FETCH_HEAD"]);
    git(&s, &["switch", "-c", "feature"]);
    let a = change(&s, "one", &[("a", "one")]);
    change(&s, "omit", &[("apps/marketing/omit", "omit")]);
    let b = change(&s, "two", &[("b", "two")]);
    git(&s, &["switch", "main"]);
    let title = "Merge pull request #88 from x/feature";
    git(&s, &["merge", "--no-ff", "-m", title, "feature"]);
    let pr = git(&s, &["rev-parse", "HEAD"]);
    let direct = change(&s, "direct", &[("direct", "kept")]);
    let scan = f.scan(Some(&prior), None);
    assert_eq!(scan.references, [WaveReference {
        repo: S2.into(),
        merge: sync,
        commits: vec![adaptation],
        paths: vec![],
    }]);
    let [
        Candidate::Commit { candidate_id, title: actual, sha, members, .. },
        Candidate::Commit { sha: second, .. },
    ] = scan.candidates.as_slice() else {
        panic!("unexpected candidates: {:?} {:?}", scan.candidates, scan.errors);
    };
    assert_eq!(candidate_id, &format!("v2:{S2}:commit:{pr}"));
    assert_eq!(actual, title);
    assert_eq!(sha, &pr);
    assert_eq!(members.iter().map(|m| &m.sha).collect::<Vec<_>>(), [&a, &b]);
    assert_eq!(second, &direct);
    let replay = f.scan(Some(&scan), None);
    assert!(replay.scan_complete && replay.candidates.is_empty() && replay.references.is_empty());
}

#[test]
fn merge_resolution_paths_exclude_clean_disjoint_edits_and_repeated_merges_across_forks() {
    let f = Fixture::new(&[M3, K]);
    let m = f.path(M3);
    let common = "first\n2\n3\n4\n5\n6\n7\n8\n9\nlast\n";
    change(&m, "common", &[("shared", common)]);
    git(&m, &["switch", "-c", "side"]);
    change(&m, "side", &[("shared", &common.replace("first", "side")), ("resolved", "side")]);
    git(&m, &["switch", "main"]);
    change(&m, "main", &[("shared", &common.replace("last", "main")), ("resolved", "main")]);
    git(&m, &["merge", "--no-commit", "-Xours", "side"]);
    let merge = change(&m, "manual resolution", &[("resolved", "both")]);
    git(&m, &["tag", "nightly"]);
    git(&f.path(K), &["fetch", m.to_str().unwrap(), "main"]);
    git(&f.path(K), &["merge", "--ff-only", "FETCH_HEAD"]);
    let scan = f.scan(None, None);
    assert_eq!(scan.references, [WaveReference {
        repo: M3.into(),
        merge,
        commits: vec![],
        paths: vec!["resolved".into()],
    }]);
}

struct Response {
    status: &'static str,
    headers: String,
    body: String,
}

fn page(body: Value, next: Option<&str>) -> Response {
    Response {
        status: "200 OK",
        headers: next.map(|url| format!(
            "Link: <?page=1>; rel=\"first\", <{url}>; rel=\"next\"; title=\"Page 2, continued; part B\"\r\n"
        )).unwrap_or_default(),
        body: body.to_string(),
    }
}

fn id(i: usize) -> String {
    format!("GHSA-1234-abcd-{i:04}")
}

fn public(i: usize) -> Value {
    json!({"state": "published", "ghsa_id": id(i), "summary": "Public\nsummary", "description": "private",
        "published_at": format!("2026-01-01T00:{:02}:{:02}Z", i / 60, i % 60)})
}

#[test]
fn newest_first_250_advisories_are_all_persisted_before_the_watermark_moves() {
    let f = Fixture::new(&[]);
    let pages = || vec![
        page(json!((151..=250).rev().map(public).collect::<Vec<_>>()), Some("?page=2")),
        page(json!((51..=150).rev().map(public).collect::<Vec<_>>()), Some("?page=3")),
        page(json!((1..=50).rev().map(public).collect::<Vec<_>>()), None),
    ];
    let prior = f.pages(None, vec![page(json!([public(0)]), None)]);
    let scan = f.pages(Some(&prior), pages());
    let ids = scan.candidates.iter().map(|c| match c {
        Candidate::SecurityAdvisory { advisory_id, severity, security_review_required: true, .. } if severity == "P0" => advisory_id.clone(),
        _ => panic!("unexpected candidate {c:?}"),
    }).collect::<BTreeSet<_>>();
    assert_eq!(scan.candidates.len(), 250, "{:?}", scan.errors);
    assert_eq!(ids, (1..=250).map(id).collect());
    assert_eq!(scan.ghsa_cursors[UP].latest_updated_at.as_deref(), Some("2026-01-01T00:04:10.000Z"));
    assert_eq!(scan.ghsa_cursors[UP].seen_ids, [id(250)]);
    let replay = f.pages(Some(&scan), pages());
    assert!(replay.scan_complete && replay.candidates.is_empty());
    assert_eq!(replay.ghsa_cursors, scan.ghsa_cursors);
}

#[test]
fn legacy_single_page_checkpoint_backfills_older_advisories_once() {
    let f = Fixture::new(&[]);
    let mut prior = f.pages(None, vec![page(json!([public(101)]), None)]);
    prior.ghsa_cursors.get_mut(UP).unwrap().history_complete = false;
    let pages = || vec![
        page(json!((2..=101).rev().map(public).collect::<Vec<_>>()), Some("?page=2")),
        page(json!([public(1)]), None),
    ];
    let scan = f.pages(Some(&prior), pages());
    let ids = scan.candidates.iter().map(|candidate| match candidate {
        Candidate::SecurityAdvisory { advisory_id, .. } => advisory_id.clone(),
        _ => panic!("unexpected candidate {candidate:?}"),
    }).collect::<BTreeSet<_>>();
    assert_eq!(ids, (1..=100).map(id).collect(), "{:?}", scan.errors);
    assert_eq!(scan.ghsa_cursors[UP].seen_ids, [id(101)]);
    let replay = f.pages(Some(&scan), pages());
    assert!(replay.scan_complete && replay.candidates.is_empty());
}

#[test]
fn oversize_output_cannot_advance_a_checkpoint_that_the_ledger_would_reject() {
    let mut f = Fixture::new(&[]);
    let prior = f.pages(None, vec![page(json!([public(1)]), None)]);
    // Leave room for the error manifest but not the new advisories, without a 30k-row feed.
    f.policy["canicodeBaseline"]["effectVersion"] = Value::String("x".repeat(MANIFEST_LIMIT - 4096));
    let updates: Vec<_> = (2..12).map(|i| {
        let mut row = public(i);
        row["summary"] = Value::String("修".repeat(200));
        row
    }).collect();
    let failed = f.pages(Some(&prior), vec![page(Value::Array(updates), None)]);
    assert!(!failed.scan_complete && failed.candidates.is_empty());
    assert!(failed.errors[0].message.contains("output exceeds"));
    assert_eq!(failed.ghsa_cursors, prior.ghsa_cursors);
    assert_eq!(failed.ref_cursors, prior.ref_cursors);
    assert!(fs::metadata(f.path("out.json")).unwrap().len() <= MANIFEST_LIMIT as u64);
}

#[test]
fn public_updates_withdrawals_boundary_ties_and_private_states() {
    let f = Fixture::new(&[]);
    let prior = f.pages(None, vec![page(json!([public(2), public(3)]), None)]);
    let draft = json!({"state": "draft", "summary": "private", "updated_at": "2099-01-01T00:00:00Z"});
    let mut withdrawn = public(2);
    withdrawn["state"] = json!("withdrawn");
    withdrawn["updated_at"] = json!("2026-01-01T01:00:03+01:00");
    withdrawn["summary"] = json!("Withdrawn\u{200b}\nnow");
    let mut tied = public(3);
    tied["ghsa_id"] = json!(id(1));
    tied["updated_at"] = Value::Null;
    let scan = f.pages(Some(&prior), vec![
        page(json!([public(2), withdrawn, draft, public(3)]), Some("?page=2")),
        page(json!([tied, public(0), public(2)]), None),
    ]);
    assert_eq!(scan.ghsa_cursors[UP].seen_ids, [id(1), id(2), id(3)]);
    let [
        Candidate::SecurityAdvisory { advisory_id, title, updated_at, .. },
        Candidate::SecurityAdvisory { advisory_id: second, .. },
    ] = scan.candidates.as_slice() else {
        panic!("unexpected candidates: {:?} {:?}", scan.candidates, scan.errors);
    };
    assert_eq!(advisory_id, &id(2));
    assert_eq!(second, &id(1));
    assert_eq!(title, "Withdrawn now");
    assert_eq!(updated_at, "2026-01-01T00:00:03.000Z");
    assert!(!serde_json::to_string(&scan).unwrap().contains("private"));
    let no_updates = f.pages(Some(&scan), vec![page(json!([draft]), None)]);
    assert!(no_updates.scan_complete && no_updates.candidates.is_empty());
    assert_eq!(no_updates.ghsa_cursors, scan.ghsa_cursors);
}

#[test]
fn failed_page_two_rolls_back_both_maps_and_retry_collects_every_change() {
    let f = Fixture::new(&[M3]);
    let mut prior = f.pages(None, vec![page(json!([public(1)]), None)]);
    prior.ghsa_cursors.get_mut(UP).unwrap().history_complete = false;
    let tip = change(&f.path(M3), "fork", &[("fork", "change")]);
    change(&f.path(UP), "upstream", &[("upstream", "change")]);
    let failed = f.pages(Some(&prior), vec![
        page(json!([public(3)]), Some("?page=2")),
        Response { status: "503 Unavailable", headers: String::new(), body: "private".into() },
    ]);
    assert!(!failed.scan_complete && failed.candidates.is_empty());
    assert!(failed.errors[0].message.contains("503"));
    assert!(!failed.errors[0].message.contains("private"));
    assert_eq!(failed.ref_cursors, prior.ref_cursors);
    assert_eq!(failed.ghsa_cursors, prior.ghsa_cursors);
    let resumed = f.pages(Some(&prior), vec![
        page(json!([public(3)]), Some("?page=2")),
        page(json!([public(2)]), None),
    ]);
    assert_eq!(resumed.ref_cursors[M3][MAIN].tip, tip);
    assert_eq!(resumed.ghsa_cursors[UP].seen_ids, [id(3)]);
    assert_eq!(resumed.candidates.len(), 3);
}

#[test]
fn invalid_pages_and_unsafe_links_fail_closed_without_replacing_inventory() {
    let f = Fixture::new(&[]);
    change(&f.path(UP), "new upstream", &[("upstream", "change")]);
    for response in [
        page(json!([public(3), {}]), None),
        page(json!([{"state": null}]), None),
        page(json!([{"state": "published", "ghsa_id": "invalid"}]), None),
        page(json!({}), None),
        Response { body: "[{".into(), ..page(json!([]), None) },
        Response { status: "206 Partial Content", ..page(json!([public(3)]), None) },
        Response { status: "404 Not Found", ..page(json!([]), None) },
        Response { status: "302 Found", headers: "Location: ?page=2\r\n".into(), body: String::new() },
    ] {
        let failed = f.pages(None, vec![response]);
        assert!(!failed.scan_complete && failed.candidates.is_empty());
        assert_eq!(failed.errors[0].repo, UP);
        assert_eq!(failed.ref_cursors[UP][MAIN].tip, f.base);
        assert!(failed.ghsa_cursors.is_empty());
    }
    for link in ["#again", "https://example.invalid/page2"] {
        let failed = f.pages(None, vec![page(json!([public(3)]), Some(link))]);
        assert_eq!(failed.errors[0].message, "invalid GHSA pagination link");
        assert!(!failed.scan_complete && failed.ghsa_cursors.is_empty());
    }
}
