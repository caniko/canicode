use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use chrono::Utc;
use globset::{Glob, GlobSetBuilder};
use regex::Regex;
use serde::Deserialize;

use crate::manifest::{
    Candidate, ForkMember, GhsaCursor, RefCursor, ScanErrorEntry, WatchManifest, WaveTarget,
    is_valid_advisory, is_valid_oid, is_valid_timestamp,
};
use crate::policy::{WatchPolicy, select_next_stable_tag};

#[derive(Debug, Clone)]
pub struct ScanOptions {
    pub config_path: PathBuf,
    pub state_path: Option<PathBuf>,
    pub out_path: PathBuf,
    pub cache_dir: PathBuf,
    pub canicode_head_override: Option<String>,
    /// Optional override for GitHub API base URL (e.g. local mock server in tests).
    pub ghsa_api_base: Option<String>,
}

fn run_git(args: &[&str]) -> Result<String> {
    let out = Command::new("git")
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .output()
        .with_context(|| format!("failed to execute git {}", args.join(" ")))?;
    if !out.status.success() {
        bail!(
            "git {} exited with {}: {}",
            args.join(" "),
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn run_git_in(repo_dir: &Path, args: &[&str]) -> Result<String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo_dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .output()
        .with_context(|| format!("failed to execute git {}", args.join(" ")))?;
    if !out.status.success() {
        bail!(
            "git {} exited with {}: {}",
            args.join(" "),
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

pub fn git_rev_parse_commit(repo_dir: &Path, rev: &str) -> Result<String> {
    let resolved = run_git_in(repo_dir, &["rev-parse", "--verify", &format!("{rev}^{{commit}}")])?;
    Ok(resolved.trim().to_string())
}

pub fn git_is_ancestor(repo_dir: &Path, base: &str, head: &str) -> Result<bool> {
    let status = Command::new("git")
        .arg("-C")
        .arg(repo_dir)
        .args(["merge-base", "--is-ancestor", base, head])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .status()
        .context("failed to run git merge-base --is-ancestor")?;
    match status.code() {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        other => bail!("git merge-base --is-ancestor failed with status {other:?}"),
    }
}

fn compute_patch_id(repo_dir: &Path, sha: &str) -> Result<String> {
    let diff = Command::new("git")
        .arg("-C")
        .arg(repo_dir)
        .args(["diff-tree", "-p", "--no-color", sha])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .output()
        .context("failed to run git diff-tree -p")?;
    if !diff.status.success() {
        return Ok(sha.to_string());
    }
    let mut child = Command::new("git")
        .args(["patch-id", "--stable"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("failed to spawn git patch-id")?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(&diff.stdout);
    }
    let out = child.wait_with_output()?;
    if out.status.success()
        && let Some(pid) = String::from_utf8_lossy(&out.stdout)
            .split_whitespace()
            .next()
        && is_valid_oid(pid)
    {
        return Ok(pid.to_string());
    }
    Ok(sha.to_string())
}

type RefCursorMap = BTreeMap<String, BTreeMap<String, RefCursor>>;
type GhsaCursorMap = BTreeMap<String, GhsaCursor>;

fn load_prior_cursors(state_path: Option<&Path>) -> Result<(RefCursorMap, GhsaCursorMap)> {
    let Some(path) = state_path else {
        return Ok((BTreeMap::new(), BTreeMap::new()));
    };
    if !path.exists() {
        return Ok((BTreeMap::new(), BTreeMap::new()));
    }
    let raw = fs::read_to_string(path)
        .with_context(|| format!("failed to read prior state {}", path.display()))?;
    let prior: WatchManifest = serde_json::from_str(&raw)
        .with_context(|| format!("failed to parse prior state {}", path.display()))?;
    if prior.schema_version != 1 || !prior.scan_complete || !prior.errors.is_empty() {
        bail!(
            "prior state {} is incomplete or invalid (scanComplete={}, errors={})",
            path.display(),
            prior.scan_complete,
            prior.errors.len()
        );
    }
    Ok((prior.ref_cursors, prior.ghsa_cursors))
}

fn match_globs(path: &str, patterns: &[String]) -> bool {
    let mut builder = GlobSetBuilder::new();
    for pat in patterns {
        if let Ok(glob) = Glob::new(pat) {
            builder.add(glob);
        }
    }
    builder
        .build()
        .map(|set| set.is_match(path))
        .unwrap_or(false)
}

fn sanitize_title(title: &str) -> String {
    let collapsed: String = title
        .chars()
        .map(|c| if c.is_control() || c.is_whitespace() { ' ' } else { c })
        .collect();
    collapsed
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(200)
        .collect()
}

#[derive(Debug, Deserialize)]
struct GithubAdvisory {
    ghsa_id: String,
    #[serde(default)]
    summary: String,
    updated_at: String,
}

fn normalize_iso_millis(ts: &str) -> Option<String> {
    if is_valid_timestamp(ts) {
        return Some(ts.to_string());
    }
    let dt = ts.parse::<chrono::DateTime<Utc>>().ok()?;
    Some(dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
}

fn fetch_ghsa_advisories(api_base: &str, repo_name: &str, token: Option<&str>) -> Result<Vec<GithubAdvisory>> {
    let url = format!(
        "{}/repos/{repo_name}/security-advisories?per_page=100",
        api_base.trim_end_matches('/')
    );
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    rt.block_on(async move {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .user_agent("canicode-upstream-watch")
            .build()?;
        let mut req = client
            .get(&url)
            .header(reqwest::header::ACCEPT, "application/vnd.github+json");
        if let Some(tok) = token.filter(|t| !t.trim().is_empty()) {
            req = req.bearer_auth(tok);
        }
        let resp = req.send().await.context("GHSA request failed")?;
        if resp.status().as_u16() == 404 {
            return Ok(Vec::new());
        }
        if !resp.status().is_success() {
            bail!("GHSA API returned HTTP {}", resp.status().as_u16());
        }
        let advisories: Vec<GithubAdvisory> = resp.json().await.context("invalid GHSA JSON")?;
        Ok(advisories)
    })
}

fn mirror_dir_for(cache_dir: &Path, repo_name: &str) -> PathBuf {
    let safe = repo_name.replace(['/', '\\', ':'], "__");
    cache_dir.join("mirrors").join(format!("{safe}.git"))
}

fn sync_bare_mirror(mirror_dir: &Path, url: &str) -> Result<()> {
    if !mirror_dir.exists() {
        if let Some(parent) = mirror_dir.parent() {
            fs::create_dir_all(parent)?;
        }
        run_git(&["init", "--bare", "--quiet", &mirror_dir.to_string_lossy()])?;
    }
    run_git_in(
        mirror_dir,
        &[
            "fetch",
            "--prune",
            "--no-tags",
            "--no-write-fetch-head",
            "--force",
            url,
            "+refs/heads/*:refs/heads/*",
            "+refs/tags/*:refs/tags/*",
        ],
    )?;
    Ok(())
}

/// Runs a public upstream scan against bare mirrors in `cache_dir` and writes
/// `upstream-watch-candidates.json` preserving `refCursors`/`ghsaCursors`, checking ancestry
/// for force-pushes, peeling annotated tags to commits, and never advancing failed repo cursors.
pub fn run_scan(opts: &ScanOptions) -> Result<WatchManifest> {
    let policy = WatchPolicy::load(&opts.config_path)?;
    fs::create_dir_all(&opts.cache_dir)?;

    let (prior_refs, prior_ghsa) = load_prior_cursors(opts.state_path.as_deref())?;
    let mut ref_cursors = prior_refs.clone();
    let mut ghsa_cursors = prior_ghsa.clone();
    let mut errors: Vec<ScanErrorEntry> = Vec::new();
    let mut wave: Option<WaveTarget> = None;
    let mut commits_behind_main: u64 = 0;

    let mut fork_candidates: Vec<Candidate> = Vec::new();
    let mut fast_lane_candidates: Vec<Candidate> = Vec::new();
    let mut seen_patch_owner: HashMap<String, usize> = HashMap::new();
    let mut seen_sha_owner: HashMap<String, usize> = HashMap::new();

    let canicode_head = match &opts.canicode_head_override {
        Some(h) if !h.trim().is_empty() => h.trim().to_string(),
        _ => std::env::var("CANICODE_UPSTREAM_HEAD")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| run_git(&["rev-parse", "HEAD"]).ok().map(|s| s.trim().to_string()))
            .unwrap_or_else(|| policy.canicode_baseline.upstream_commit.clone()),
    };

    let fast_lane_regexes: Vec<Regex> = policy
        .fast_lane_patterns()
        .iter()
        .filter_map(|p| Regex::new(&format!("(?i){p}")).ok())
        .collect();
    let sec_globs = policy
        .classification_rules
        .as_ref()
        .map(|r| r.security_mandatory_path_globs.clone())
        .unwrap_or_default();
    let plat_globs = policy
        .classification_rules
        .as_ref()
        .map(|r| r.platform_coordination_path_globs.clone())
        .unwrap_or_default();

    let repo_order: Vec<String> = if !policy.collection_order.is_empty() {
        policy.collection_order.clone()
    } else {
        policy.repositories.keys().cloned().collect()
    };

    let github_token = std::env::var("GITHUB_TOKEN").ok();
    let forks = policy.forks();

    for repo_name in &repo_order {
        let Some(repo_cfg) = policy.repositories.get(repo_name) else {
            continue;
        };
        let mirror_dir = mirror_dir_for(&opts.cache_dir, repo_name);
        if let Err(err) = sync_bare_mirror(&mirror_dir, &repo_cfg.url) {
            errors.push(ScanErrorEntry {
                repo: repo_name.clone(),
                message: err.to_string(),
            });
            // Never advance cursors for a failed repository.
            continue;
        }

        let prev_repo_refs = prior_refs.get(repo_name).cloned().unwrap_or_default();
        let mut next_repo_refs: BTreeMap<String, RefCursor> = BTreeMap::new();

        let heads_out = match run_git_in(
            &mirror_dir,
            &["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads"],
        ) {
            Ok(out) => out,
            Err(err) => {
                errors.push(ScanErrorEntry {
                    repo: repo_name.clone(),
                    message: err.to_string(),
                });
                continue;
            }
        };

        let mut live_heads: BTreeMap<String, String> = BTreeMap::new();
        for line in heads_out.lines() {
            let mut parts = line.split_whitespace();
            let (Some(sha), Some(git_ref)) = (parts.next(), parts.next()) else {
                continue;
            };
            if let Some(branch) = git_ref.strip_prefix("refs/heads/")
                && match_globs(branch, &repo_cfg.watched_branch_patterns)
            {
                live_heads.insert(git_ref.to_string(), sha.to_string());
            }
        }

        // Track refs that were previously observed and are now deleted.
        for (old_ref, old_cur) in &prev_repo_refs {
            if !live_heads.contains_key(old_ref) {
                next_repo_refs.insert(
                    old_ref.clone(),
                    RefCursor {
                        tip: old_cur.tip.clone(),
                        status: "deleted".to_string(),
                    },
                );
            }
        }

        let is_fork = forks.contains(repo_name);
        let emit_commits = is_fork && repo_cfg.emit_main_commits != Some(false);
        let mut new_commits_by_sha: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut commit_order: Vec<String> = Vec::new();
        let mut seen_in_repo = HashSet::new();

        for (git_ref, new_tip) in &live_heads {
            let prior_tip = prev_repo_refs
                .get(git_ref)
                .map(|c| c.tip.clone())
                .or_else(|| repo_cfg.initial_cursors.get(git_ref).cloned());

            match prior_tip {
                Some(old_tip) if old_tip == *new_tip => {
                    next_repo_refs.insert(
                        git_ref.clone(),
                        RefCursor {
                            tip: new_tip.clone(),
                            status: "active".to_string(),
                        },
                    );
                }
                Some(old_tip) => {
                    let old_exists = git_rev_parse_commit(&mirror_dir, &old_tip).is_ok();
                    let fast_forward = if old_exists {
                        git_is_ancestor(&mirror_dir, &old_tip, new_tip).unwrap_or(false)
                    } else {
                        false
                    };
                    if !fast_forward {
                        next_repo_refs.insert(
                            git_ref.clone(),
                            RefCursor {
                                tip: new_tip.clone(),
                                status: "rewritten".to_string(),
                            },
                        );
                        fast_lane_candidates.push(Candidate::RefRewritten {
                            candidate_id: format!(
                                "v2:{repo_name}:ref_rewritten:{git_ref}:{old_tip}:{new_tip}"
                            ),
                            repo: repo_name.clone(),
                            title: sanitize_title(&format!(
                                "Ref {git_ref} rewritten from {old_tip} to {new_tip}"
                            )),
                            policy_version: policy.policy_version,
                            git_ref: git_ref.clone(),
                            old_tip,
                            new_tip: new_tip.clone(),
                            severity: "P0".to_string(),
                        });
                    } else {
                        next_repo_refs.insert(
                            git_ref.clone(),
                            RefCursor {
                                tip: new_tip.clone(),
                                status: "active".to_string(),
                            },
                        );
                        if let Ok(rev_list) = run_git_in(
                            &mirror_dir,
                            &["rev-list", "--reverse", &format!("{old_tip}..{new_tip}")],
                        ) {
                            for sha in rev_list.lines().filter(|s| is_valid_oid(s)) {
                                if seen_in_repo.insert(sha.to_string()) {
                                    commit_order.push(sha.to_string());
                                }
                                new_commits_by_sha
                                    .entry(sha.to_string())
                                    .or_default()
                                    .push(git_ref.clone());
                            }
                        }
                    }
                }
                None => {
                    // First observation of a newly matched branch: seed its cursor at tip.
                    next_repo_refs.insert(
                        git_ref.clone(),
                        RefCursor {
                            tip: new_tip.clone(),
                            status: "active".to_string(),
                        },
                    );
                }
            }
        }

        for sha in commit_order {
            let subject = run_git_in(&mirror_dir, &["show", "-s", "--format=%s", &sha])
                .map(|s| sanitize_title(&s))
                .unwrap_or_default();
            let refs = new_commits_by_sha.remove(&sha).unwrap_or_default();

            if fast_lane_regexes.iter().any(|re| re.is_match(&subject)) {
                fast_lane_candidates.push(Candidate::Signature {
                    candidate_id: format!("v2:{repo_name}:signature:{sha}"),
                    repo: repo_name.clone(),
                    title: subject.clone(),
                    policy_version: policy.policy_version,
                    sha: sha.clone(),
                    severity: "P0".to_string(),
                });
            }

            if !emit_commits {
                continue;
            }

            let paths: Vec<String> = run_git_in(
                &mirror_dir,
                &["diff-tree", "--no-commit-id", "--name-only", "-r", &sha],
            )
            .map(|out| {
                out.lines()
                    .filter(|l| !l.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
            if paths.is_empty() {
                continue;
            }
            let patch_id = compute_patch_id(&mirror_dir, &sha)?;
            if let Some(&owner_idx) = seen_sha_owner
                .get(&sha)
                .or_else(|| seen_patch_owner.get(&patch_id))
            {
                if let Some(Candidate::Commit {
                    repo: owner_repo,
                    also_seen_in,
                    ..
                }) = fork_candidates.get_mut(owner_idx)
                    && owner_repo != repo_name
                    && !also_seen_in.contains(repo_name)
                {
                    also_seen_in.push(repo_name.clone());
                }
                continue;
            }

            let sec_req = paths.iter().any(|p| match_globs(p, &sec_globs));
            let plat_req = paths.iter().any(|p| match_globs(p, &plat_globs));
            let severity = if sec_req || fast_lane_regexes.iter().any(|re| re.is_match(&subject)) {
                "P0"
            } else {
                "P1"
            };
            let idx = fork_candidates.len();
            seen_sha_owner.insert(sha.clone(), idx);
            seen_patch_owner.insert(patch_id.clone(), idx);
            fork_candidates.push(Candidate::Commit {
                candidate_id: format!("v2:{repo_name}:commit:{sha}"),
                repo: repo_name.clone(),
                title: subject.clone(),
                policy_version: policy.policy_version,
                sha: sha.clone(),
                members: vec![ForkMember {
                    sha,
                    patch_id,
                    title: subject,
                    severity: severity.to_string(),
                    refs,
                    relevant_paths: paths,
                    excluded_paths: Vec::new(),
                    exclusion_rules: Vec::new(),
                    security_review_required: sec_req,
                    platform_review_required: plat_req,
                }],
                also_seen_in: Vec::new(),
            });
        }

        // Peel annotated tags to their underlying commit SHA for milestone wave targets.
        if repo_name == "pingdotgg/t3code" {
            if let Some(main_tip) = live_heads.get("refs/heads/main")
                && git_rev_parse_commit(&mirror_dir, &policy.canicode_baseline.upstream_commit).is_ok()
                && let Ok(count_str) = run_git_in(
                    &mirror_dir,
                    &[
                        "rev-list",
                        "--count",
                        &format!("{}..{main_tip}", policy.canicode_baseline.upstream_commit),
                    ],
                )
            {
                commits_behind_main = count_str.trim().parse().unwrap_or(0);
            }

            if repo_cfg.watch_stable_tags
                && let Ok(tags_out) = run_git_in(
                    &mirror_dir,
                    &["for-each-ref", "--format=%(refname:strip=2)", "refs/tags"],
                )
            {
                let tag_names: Vec<String> = tags_out
                    .lines()
                    .filter(|l| !l.is_empty())
                    .map(str::to_string)
                    .collect();
                if let Some(next_tag) =
                    select_next_stable_tag(&tag_names, &policy.canicode_baseline.upstream_tag)
                {
                    match git_rev_parse_commit(&mirror_dir, &format!("refs/tags/{next_tag}")) {
                        Ok(target_commit) => {
                            wave = Some(WaveTarget {
                                base_tag: policy.canicode_baseline.upstream_tag.clone(),
                                base_commit: policy.canicode_baseline.upstream_commit.clone(),
                                target_tag: next_tag,
                                target_commit,
                            });
                        }
                        Err(err) => {
                            errors.push(ScanErrorEntry {
                                repo: repo_name.clone(),
                                message: format!("failed to peel tag {next_tag} to commit: {err}"),
                            });
                            continue;
                        }
                    }
                }
            }
        }

        // Poll GHSA advisories when enabled and either an explicit API base is configured
        // or the repo points to github.com.
        let mut next_ghsa = ghsa_cursors
            .get(repo_name)
            .cloned()
            .unwrap_or(GhsaCursor {
                latest_updated_at: None,
                seen_ids: Vec::new(),
            });
        let ghsa_base = opts.ghsa_api_base.clone().or_else(|| {
            if repo_cfg.watch_ghsa && repo_cfg.url.starts_with("https://github.com/") {
                Some("https://api.github.com".to_string())
            } else {
                None
            }
        });
        if repo_cfg.watch_ghsa
            && let Some(api_base) = ghsa_base
        {
            match fetch_ghsa_advisories(&api_base, repo_name, github_token.as_deref()) {
                Ok(advisories) => {
                    let mut seen_set: HashSet<String> = next_ghsa.seen_ids.iter().cloned().collect();
                    let mut latest = next_ghsa.latest_updated_at.clone();
                    for adv in advisories {
                        if !is_valid_advisory(&adv.ghsa_id) {
                            continue;
                        }
                        let Some(updated_at) = normalize_iso_millis(&adv.updated_at) else {
                            continue;
                        };
                        let is_newer = match &latest {
                            None => true,
                            Some(prev) => {
                                updated_at > *prev
                                    || (updated_at == *prev && !seen_set.contains(&adv.ghsa_id))
                            }
                        };
                        if is_newer {
                            fast_lane_candidates.push(Candidate::SecurityAdvisory {
                                candidate_id: format!(
                                    "v2:{repo_name}:security_advisory:{}",
                                    adv.ghsa_id
                                ),
                                repo: repo_name.clone(),
                                title: sanitize_title(&adv.summary),
                                policy_version: policy.policy_version,
                                advisory_id: adv.ghsa_id.clone(),
                                updated_at: updated_at.clone(),
                                severity: "P0".to_string(),
                                security_review_required: true,
                            });
                            if latest.as_ref().is_none_or(|prev| updated_at > *prev) {
                                latest = Some(updated_at);
                                seen_set.clear();
                                seen_set.insert(adv.ghsa_id);
                            } else {
                                seen_set.insert(adv.ghsa_id);
                            }
                        }
                    }
                    let mut seen_ids: Vec<String> = seen_set.into_iter().collect();
                    seen_ids.sort();
                    next_ghsa = GhsaCursor {
                        latest_updated_at: latest,
                        seen_ids,
                    };
                }
                Err(err) => {
                    errors.push(ScanErrorEntry {
                        repo: repo_name.clone(),
                        message: format!("GHSA scan failed: {err}"),
                    });
                    // Do not advance cursors for this repo when GHSA scan failed.
                    continue;
                }
            }
        }

        // Only update repo cursors after both git & GHSA steps for this repo succeeded.
        ref_cursors.insert(repo_name.clone(), next_repo_refs);
        ghsa_cursors.insert(repo_name.clone(), next_ghsa);
    }

    let mut candidates = fork_candidates;
    candidates.extend(fast_lane_candidates);

    let manifest = WatchManifest {
        schema_version: 1,
        policy_version: policy.policy_version,
        generated_at: Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
        scan_complete: errors.is_empty(),
        errors,
        canicode_head,
        commits_behind_main,
        wave,
        references: Vec::new(),
        canicode_baseline: policy.canicode_baseline,
        ref_cursors,
        ghsa_cursors,
        candidates,
    };

    if let Some(parent) = opts.out_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }
    fs::write(&opts.out_path, serde_json::to_string_pretty(&manifest)?)?;
    Ok(manifest)
}
