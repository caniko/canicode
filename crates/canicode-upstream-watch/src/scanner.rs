use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::LazyLock;

use anyhow::{Context, Result, bail};
use chrono::Utc;
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use regex::{Regex, RegexSet, RegexSetBuilder};
use serde::{Deserialize, Deserializer};

use crate::manifest::{
    Candidate, ForkMember, GhsaCursor, MANIFEST_LIMIT, RefCursor, ScanErrorEntry, WatchManifest,
    WaveReference, WaveTarget, is_tag, is_valid_advisory, is_valid_oid, is_valid_ref, is_valid_repo,
    is_valid_timestamp, validate_manifest,
};
use crate::policy::{
    CanicodeBaseline, DEFAULT_COLLECTION_ORDER, DEFAULT_FAST_LANE_SUBJECT_PATTERNS,
    RepositoryPolicy, WatchPolicy, semver_after,
};

#[path = "ghsa.rs"]
mod ghsa;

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

fn git() -> Command {
    let mut cmd = Command::new("git");
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1");
    cmd
}

fn git_output(mut cmd: Command, args: &[&str]) -> Result<String> {
    let out = cmd.args(args).output().context("failed to execute git")?;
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
    let mut cmd = git();
    cmd.arg("-C").arg(repo_dir);
    git_output(cmd, args)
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

// Stream the diff directly to Git, including when indexing both complete main histories.
fn patch_ids(mirror: &Path, revisions: &[&str]) -> Result<HashMap<String, String>> {
    let mut log = git()
        .arg("-C")
        .arg(mirror)
        .args([
            "log", "--root", "--no-merges", "--no-renames", "--no-ext-diff", "--no-textconv",
            "--full-index", "--no-color", "--format=commit %H", "-p",
        ])
        .args(revisions)
        .stdout(Stdio::piped())
        .spawn()?;
    let output = git()
        .arg("-C")
        .arg(mirror)
        .args(["patch-id", "--stable"])
        .stdin(log.stdout.take().context("missing git log pipe")?)
        .output();
    if !log.wait()?.success() {
        bail!("git log failed while computing patch IDs");
    }
    let output = output?;
    if !output.status.success() {
        bail!("git patch-id failed");
    }
    let mut ids = HashMap::new();
    for line in std::str::from_utf8(&output.stdout)?.lines() {
        let (patch, sha) = line.split_once(' ').context("invalid patch ID")?;
        if !is_valid_oid(sha) || !is_valid_oid(patch) {
            bail!("invalid patch ID");
        }
        ids.insert(sha.into(), patch.into());
    }
    Ok(ids)
}

type RefCursorMap = BTreeMap<String, BTreeMap<String, RefCursor>>;
type GhsaCursorMap = BTreeMap<String, GhsaCursor>;

fn load_prior_cursors(state_path: Option<&Path>) -> Result<(RefCursorMap, GhsaCursorMap)> {
    let Some(path) = state_path else {
        return Ok((BTreeMap::new(), BTreeMap::new()));
    };
    // Legacy checkpoints need not contain v2 candidates. Decode saved refs only after
    // deciding whether their policy still applies.
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Checkpoint {
        // JSON numeric equality matches jq and the legacy scanner, including 1.0 and 2e0.
        schema_version: f64,
        policy_version: f64,
        scan_complete: bool,
        #[serde(default)]
        errors: Vec<serde::de::IgnoredAny>,
        ref_cursors: BTreeMap<String, serde_json::Value>,
        ghsa_cursors: BTreeMap<String, serde_json::Value>,
    }

    let raw = fs::read_to_string(path)
        .with_context(|| format!("failed to read prior state {}", path.display()))?;
    let prior: Checkpoint = serde_json::from_str(&raw)
        .with_context(|| format!("failed to parse prior state {}", path.display()))?;
    if !raw.trim_start().starts_with('{')
        || prior.schema_version != 1.0
        || !prior.scan_complete
        || !prior.errors.is_empty()
    {
        bail!("incomplete or invalid prior state {}", path.display());
    }
    let mut refs = RefCursorMap::new();
    match prior.policy_version {
        1.0 => {}
        2.0 => {
            for (repo, saved) in prior.ref_cursors {
                if !is_valid_repo(&repo)
                    || saved.as_object().is_none_or(|m| m.values().any(|v| !v.is_object()))
                {
                    bail!("invalid saved Git cursors for {repo}");
                }
                let cursors: BTreeMap<String, RefCursor> = serde_json::from_value(saved)?;
                for (name, cursor) in &cursors {
                    if !is_valid_ref(name)
                        || !is_valid_oid(&cursor.tip)
                        || !matches!(cursor.status.as_str(), "active" | "deleted" | "rewritten")
                    {
                        bail!("invalid saved Git cursor for {repo}: {name}");
                    }
                }
                refs.insert(repo, cursors);
            }
        }
        other => bail!("unsupported checkpoint policyVersion {other}"),
    }
    let mut ghsa = GhsaCursorMap::new();
    for (repo, saved) in prior.ghsa_cursors {
        if !is_valid_repo(&repo) || saved.get("latestUpdatedAt").is_none() {
            bail!("invalid saved GHSA cursor for {repo}");
        }
        let cursor: GhsaCursor = serde_json::from_value(saved)?;
        if cursor
            .latest_updated_at
            .as_deref()
            .is_some_and(|ts| !is_valid_timestamp(ts))
            || (cursor.latest_updated_at.is_none() && !cursor.seen_ids.is_empty())
            || !cursor.seen_ids.iter().all(|id| is_valid_advisory(id))
        {
            bail!("invalid saved GHSA cursor for {repo}");
        }
        ghsa.insert(repo, cursor);
    }
    Ok((refs, ghsa))
}

fn globs(patterns: &[String]) -> Result<GlobSet> {
    let mut builder = GlobSetBuilder::new();
    for pattern in patterns {
        builder.add(GlobBuilder::new(pattern).literal_separator(true).build()?);
    }
    Ok(builder.build()?)
}

fn parse_globs<'de, D: Deserializer<'de>>(input: D) -> Result<GlobSet, D::Error> {
    globs(&Vec::<String>::deserialize(input)?).map_err(serde::de::Error::custom)
}

fn parse_patterns<'de, D: Deserializer<'de>>(input: D) -> Result<RegexSet, D::Error> {
    RegexSetBuilder::new(Vec::<String>::deserialize(input)?)
        .case_insensitive(true)
        .build()
        .map_err(serde::de::Error::custom)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScanRules {
    canicode_url: Option<String>,
    repositories: BTreeMap<String, Grouping>,
    #[serde(default)]
    hunk_exclusions: Vec<Exclusion>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Grouping {
    grouping: Option<String>,
    #[serde(default = "GlobSet::empty", deserialize_with = "parse_globs")]
    exclude_merge_branches: GlobSet,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Exclusion {
    id: String,
    #[serde(default = "GlobSet::empty", deserialize_with = "parse_globs")]
    path_globs: GlobSet,
    #[serde(default = "GlobSet::empty", deserialize_with = "parse_globs")]
    shared_file_globs: GlobSet,
    #[serde(default = "RegexSet::empty", deserialize_with = "parse_patterns")]
    hunk_patterns: RegexSet,
}

fn sanitize_title(title: &str) -> String {
    static SPACE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}\s]+").unwrap());
    let mut units = 0;
    SPACE.replace_all(title, " ").trim().chars().take_while(|c| {
        units += c.len_utf16();
        units <= 200
    }).collect()
}

fn joiner_only(a: &str, b: &str) -> bool {
    a.strip_prefix(b).or_else(|| b.strip_prefix(a)).is_some_and(|suffix| {
        matches!(suffix, "," | ";") || matches!(suffix.trim_start(), "||" | "&&")
    })
}

fn matches_hunk(hunk: &str, patterns: &RegexSet) -> bool {
    let mut removed = Vec::new();
    let mut added = Vec::new();
    for line in hunk.lines().skip(1) {
        if let Some(text) = line.strip_prefix('-') {
            if !text.trim().is_empty() {
                removed.push(text.trim());
            }
        } else if let Some(text) = line.strip_prefix('+') {
            if !text.trim().is_empty() {
                added.push(text.trim());
            }
        } else if !line.starts_with('\\') && !line.trim().is_empty() {
            return false;
        }
    }
    removed.retain(|line| {
        if let Some(i) = added.iter().position(|other| joiner_only(line, other)) {
            added.remove(i);
            return false;
        }
        true
    });
    // A gateway token on both sides must not hide an unrelated in-place replacement.
    removed.is_empty() != added.is_empty()
        && removed.iter().chain(&added).all(|line| patterns.is_match(line))
}

fn file_patch(mirror: &Path, sha: &str, path: &str, merge: bool) -> Result<String> {
    let mut args = vec![
        "diff-tree", "--root", "--no-renames", "--no-commit-id", "--no-color",
        "--no-ext-diff", "--no-textconv", "-p", "--unified=0", "--inter-hunk-context=0",
    ];
    if merge {
        args.push("--cc");
    }
    let literal = format!(":(literal){path}");
    args.extend([sha, "--", &literal]);
    run_git_in(mirror, &args)
}

fn changed_paths(mirror: &Path, sha: &str, merge: bool) -> Result<Vec<String>> {
    let mut args = vec![
        "diff-tree", "--root", "--no-renames", "--no-commit-id", "--name-only", "-r", "-z",
    ];
    if merge {
        args.push("--cc");
    }
    args.push(sha);
    let output = run_git_in(mirror, &args)?;
    let mut paths = Vec::new();
    for path in output.split_terminator('\0') {
        // A combined name-only diff also lists clean, disjoint edits to the same file.
        if merge && !file_patch(mirror, sha, path, true)?.lines().any(|line| {
            line.starts_with("@@@") || line.starts_with("Binary files ") || line == "GIT binary patch"
        }) {
            continue;
        }
        paths.push(path.to_owned());
    }
    paths.sort_unstable();
    Ok(paths)
}

struct Classifier {
    exclusions: Vec<Exclusion>,
    security: GlobSet,
    platform: GlobSet,
    fast_lane: Vec<Regex>,
}

impl Classifier {
    fn classify(&self, mirror: &Path, member: &mut ForkMember, paths: Vec<String>) -> Result<()> {
        for path in paths {
            let mut excluded = false;
            let mut patch = None;
            for rule in &self.exclusions {
                if !rule.path_globs.is_match(&path) {
                    if !rule.shared_file_globs.is_match(&path) {
                        continue;
                    }
                    let diff = match &mut patch {
                        Some(diff) => diff,
                        None => patch.insert(file_patch(mirror, &member.sha, &path, false)?),
                    };
                    let mut hunks = diff.split("\n@@ ").skip(1).peekable();
                    if hunks.peek().is_none() || !hunks.all(|h| matches_hunk(h, &rule.hunk_patterns)) {
                        continue;
                    }
                }
                excluded = true;
                if !member.exclusion_rules.contains(&rule.id) {
                    member.exclusion_rules.push(rule.id.clone());
                }
            }
            if excluded {
                member.excluded_paths.push(path);
            } else {
                member.security_review_required |= self.security.is_match(&path);
                member.platform_review_required |= self.platform.is_match(&path);
                member.relevant_paths.push(path);
            }
        }
        Ok(())
    }

    fn signature(&self, repo: &str, sha: &str, subject: &str) -> Option<Candidate> {
        let evidence = self.fast_lane.iter().find_map(|re| re.find(subject))?.as_str();
        let title = sanitize_title(subject);
        // JS treats a non-ASCII letter beside a CVE as a word boundary. The manifest
        // validator uses Unicode boundaries, so retain the match alone in that case.
        static PUBLIC_SIGNATURE: LazyLock<RegexSet> = LazyLock::new(|| {
            RegexSetBuilder::new(DEFAULT_FAST_LANE_SUBJECT_PATTERNS)
                .case_insensitive(true)
                .build()
                .unwrap()
        });
        Some(Candidate::Signature {
            candidate_id: format!("v2:{repo}:signature:{sha}"),
            repo: repo.into(),
            title: if title.contains(evidence) && (title.is_ascii() || PUBLIC_SIGNATURE.is_match(&title)) {
                title
            } else {
                sanitize_title(evidence)
            },
            policy_version: 2,
            sha: sha.into(),
            severity: "P0".into(),
        })
    }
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
        git_output(git(), &["init", "--bare", "--quiet", &mirror_dir.to_string_lossy()])?;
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

#[derive(Default)]
struct RefChanges {
    ranges: Vec<(String, String, String)>,
    rewrites: Vec<Candidate>,
    wave: Option<WaveTarget>,
}

fn reconcile_refs(
    mirror: &Path,
    repo: &str,
    policy: &RepositoryPolicy,
    baseline: &CanicodeBaseline,
    cursors: &mut BTreeMap<String, RefCursor>,
) -> Result<RefChanges> {
    let snapshot = run_git_in(
        mirror,
        &[
            "for-each-ref",
            "--format=%(objectname) %(refname)",
            "refs/heads",
            "refs/tags",
        ],
    )?;
    let mut live = BTreeMap::new();
    for line in snapshot.lines() {
        let (oid, name) = line.split_once(' ').context("invalid Git ref snapshot")?;
        live.insert(name, oid);
    }
    for (name, cursor) in cursors.iter_mut() {
        if !live.contains_key(name.as_str()) {
            cursor.status = "deleted".into();
        }
    }

    let pin = policy
        .initial_cursors
        .get(&format!("refs/heads/{}", policy.default_branch))
        .map(String::as_str);
    let mut changes = RefChanges::default();
    let mut target: Option<(&str, &str)> = None;
    let watched = globs(&policy.watched_branch_patterns)?;
    for (name, tip) in live {
        let tag = name.strip_prefix("refs/tags/");
        let upstream_tag = tag.is_some() && policy.track == "upstream";
        if let Some(tag) = tag {
            if !(policy.watch_all_tags || (policy.watch_stable_tags && is_tag(tag))) {
                continue;
            }
            if upstream_tag
                && semver_after(tag, target.map_or(&baseline.upstream_tag, |(best, _)| best))
            {
                target = Some((tag, tip));
            }
        } else if !name
            .strip_prefix("refs/heads/")
            .is_some_and(|branch| watched.is_match(branch))
        {
            continue;
        }

        let old = match cursors.get_mut(name) {
            Some(cursor) if cursor.tip == tip => {
                if cursor.status == "deleted" {
                    cursor.status = "active".into();
                }
                continue;
            }
            previous => previous.map(|cursor| cursor.tip.as_str()),
        };
        if !upstream_tag {
            let base = old.or(pin).context("missing default-branch inventory pin")?;
            if git_rev_parse_commit(mirror, base).is_err() {
                run_git_in(
                    mirror,
                    &["fetch", "--no-tags", "--no-write-fetch-head", &policy.url, base],
                )?;
            }
            changes.ranges.push((name.into(), base.into(), tip.into()));
        }

        // The raw object identifies a tag: even re-annotating the same commit is a rewrite.
        let mut status = "active";
        if let Some(old) = old
            && (tag.is_some() || !git_is_ancestor(mirror, old, tip)?)
        {
            status = "rewritten";
            changes.rewrites.push(Candidate::RefRewritten {
                candidate_id: format!("v2:{repo}:ref_rewritten:{name}:{old}:{tip}"),
                repo: repo.into(),
                title: sanitize_title(&format!("Ref {name} rewritten from {old} to {tip}")),
                policy_version: 2,
                git_ref: name.into(),
                old_tip: old.into(),
                new_tip: tip.into(),
                severity: "P0".into(),
            });
        }
        cursors.insert(
            name.into(),
            RefCursor {
                tip: tip.into(),
                status: status.into(),
            },
        );
    }
    if let Some((target, oid)) = target {
        changes.wave = Some(WaveTarget {
            base_tag: baseline.upstream_tag.clone(),
            base_commit: baseline.upstream_commit.clone(),
            target_tag: target.into(),
            target_commit: git_rev_parse_commit(mirror, oid)?,
        });
    }
    Ok(changes)
}

struct MainHistory {
    mirror: PathBuf,
    upstream: String,
    canicode: String,
    patches: HashMap<(bool, bool), HashSet<String>>,
}

impl MainHistory {
    fn capture(mirror: PathBuf, branch: &str, url: Option<&str>, opts: &ScanOptions) -> Result<Self> {
        let upstream = git_rev_parse_commit(&mirror, &format!("refs/heads/{branch}"))?;
        let head = std::env::var("CANICODE_UPSTREAM_HEAD").ok();
        let pin = opts.canicode_head_override.as_deref()
            .into_iter().chain(head.as_deref())
            .map(str::trim).find(|s| !s.is_empty());
        if pin.is_some_and(|s| !is_valid_oid(s)) {
            bail!("invalid CANICODE_UPSTREAM_HEAD");
        }
        let canicode = if let Some(pin) = pin
            && let Ok(oid) = git_rev_parse_commit(&mirror, pin)
        {
            oid
        } else {
            let remote = std::env::var("CANICODE_UPSTREAM_REMOTE_URL").ok();
            let url = url.into_iter().chain(remote.as_deref())
                .map(str::trim).find(|s| !s.is_empty())
                .unwrap_or("https://github.com/caniko/canicode.git");
            let source = pin.unwrap_or("refs/heads/main");
            run_git_in(&mirror, &[
                "fetch", "--no-tags", "--no-write-fetch-head", url,
                &format!("+{source}:refs/remotes/origin/main"),
            ])?;
            git_rev_parse_commit(&mirror, "refs/remotes/origin/main")?
        };
        Ok(Self {
            mirror: mirror.canonicalize()?,
            upstream,
            canicode,
            patches: HashMap::new(),
        })
    }

    fn exclusions(&self, policy: &RepositoryPolicy) -> Vec<&str> {
        let mut tips = Vec::new();
        if policy.exclude_upstream_main {
            tips.push(self.upstream.as_str());
        }
        if policy.exclude_canicode_main {
            tips.push(self.canicode.as_str());
        }
        tips
    }

    fn index_patches(&mut self, policy: &RepositoryPolicy) -> Result<&HashSet<String>> {
        let key = (policy.exclude_upstream_main, policy.exclude_canicode_main);
        if !self.patches.contains_key(&key) {
            let tips = self.exclusions(policy);
            let patches = if tips.is_empty() {
                HashSet::new()
            } else {
                patch_ids(&self.mirror, &tips)?.into_values().collect()
            };
            self.patches.insert(key, patches);
        }
        Ok(&self.patches[&key])
    }

    fn walk<'a>(&'a self, mirror: &Path, policy: &RepositoryPolicy, mut args: Vec<&'a str>) -> Result<String> {
        let mut cmd = git();
        cmd.arg("-C").arg(mirror);
        if policy.track != "upstream" {
            // Share only the captured histories; never modify a fork's refs or alternates file.
            cmd.env("GIT_ALTERNATE_OBJECT_DIRECTORIES", self.mirror.join("objects"));
            args.push("--not");
            args.extend(self.exclusions(policy));
        }
        git_output(cmd, &args)
    }
}

struct Commit {
    sha: String,
    subject: String,
    parents: Vec<String>,
    refs: Vec<String>,
}

struct Source<'a> {
    repo: &'a str,
    mirror: &'a Path,
    policy: &'a RepositoryPolicy,
    grouping: &'a Grouping,
}

impl Source<'_> {
    fn history(&self, mains: &MainHistory, range: &str, flags: &[&str]) -> Result<Vec<Commit>> {
        let mut args = vec!["log", "--reverse", "--topo-order", "--format=%H%x00%P%x00%s", range];
        args.extend_from_slice(flags);
        let log = mains.walk(self.mirror, self.policy, args)?;
        log.lines().map(|line| {
            let mut fields = line.splitn(3, '\0');
            let sha = fields.next().context("missing commit")?;
            let parents = fields.next().context("missing parents")?;
            let subject = fields.next().context("missing subject")?;
            Ok(Commit {
                sha: sha.into(),
                parents: parents.split_whitespace().map(str::to_owned).collect(),
                subject: subject.into(),
                refs: Vec::new(),
            })
        }).collect()
    }

    fn reference(&self, scan: &mut Batch, sha: &str, members: Vec<ForkMember>) -> Result<()> {
        let paths = if scan.merges.insert(sha.to_owned()) {
            changed_paths(self.mirror, sha, true)?
        } else {
            // A later first-parent walk can supply sync members even if the earlier
            // fork saw only the merge, with no combined diff.
            if members.is_empty() {
                return Ok(());
            }
            if let Some(reference) = scan.references.iter_mut().find(|r| r.merge == sha) {
                reference.commits.extend(members.into_iter().map(|m| m.sha));
                return Ok(());
            }
            Vec::new()
        };
        if !paths.is_empty() || !members.is_empty() {
            scan.references.push(WaveReference {
                repo: self.repo.into(),
                merge: sha.into(),
                commits: members.into_iter().map(|m| m.sha).collect(),
                paths,
            });
        }
        Ok(())
    }

    fn group(
        &self,
        mains: &MainHistory,
        range: &str,
        scan: &mut Batch,
        unique: &mut HashMap<String, ForkMember>,
    ) -> Result<()> {
        static SYNC: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"(?:^|[\s/'":])(sync/upstream-[^\s'"]+)"#).unwrap()
        });
        for commit in self.history(mains, range, &["--first-parent"])? {
            if commit.parents.len() < 2 {
                if let Some(member) = unique.remove(&commit.sha) {
                    scan.direct(self.repo, member);
                }
                continue;
            }
            let mut args = vec!["rev-list", "--reverse", "--topo-order", "--no-merges"];
            args.extend(commit.parents[1..].iter().map(String::as_str));
            let exclude = format!("^{}", commit.parents[0]);
            args.push(&exclude);
            let introduced = mains.walk(self.mirror, self.policy, args)?;
            let members: Vec<_> = introduced.lines().filter_map(|sha| unique.remove(sha)).collect();
            let sync = SYNC.captures(&commit.subject)
                .is_some_and(|m| self.grouping.exclude_merge_branches.is_match(&m[1]));
            if sync || members.is_empty() {
                self.reference(scan, &commit.sha, members)?;
            } else {
                scan.unit(self.repo, commit.sha, sanitize_title(&commit.subject), members);
            }
        }
        Ok(())
    }

    fn collect(
        &self,
        mains: &mut MainHistory,
        classifier: &Classifier,
        changes: RefChanges,
        scan: &mut Batch,
    ) -> Result<()> {
        let upstream = self.policy.track == "upstream";
        let grouped = self.grouping.grouping.as_deref() == Some("first-parent-pr");
        let mut main_range = None;
        let mut commits = Vec::<Commit>::new();
        let mut positions = HashMap::<String, usize>::new();
        scan.candidates.extend(changes.rewrites);
        for (git_ref, old, new) in changes.ranges {
            let range = format!("{old}^{{commit}}..{new}^{{commit}}");
            let flags: &[&str] = if grouped { &["--no-merges"] } else { &[] };
            for commit in self.history(mains, &range, flags)? {
                if !upstream && commit.parents.len() > 1 {
                    self.reference(scan, &commit.sha, Vec::new())?;
                } else {
                    // Reconciliation visits each changed ref exactly once, in sorted order.
                    let pos = positions.entry(commit.sha.clone()).or_insert_with(|| {
                        commits.push(commit);
                        commits.len() - 1
                    });
                    commits[*pos].refs.push(git_ref.clone());
                }
            }
            if grouped && git_ref.strip_prefix("refs/heads/") == Some(&self.policy.default_branch) {
                main_range = Some(range);
            }
        }
        if upstream || self.policy.emit_main_commits == Some(false) {
            scan.candidates.extend(commits.iter().filter_map(|c| {
                classifier.signature(self.repo, &c.sha, &c.subject)
            }));
            return Ok(());
        }

        drop(positions);
        let mut unique = HashMap::new();
        let mut seen = HashSet::new();
        for chunk in commits.chunks_mut(512) {
            let mut revisions = vec!["--no-walk=unsorted"];
            revisions.extend(chunk.iter().map(|c| c.sha.as_str()));
            let mut ids = patch_ids(self.mirror, &revisions)?;
            let main_patches = mains.index_patches(self.policy)?;
            for commit in chunk {
                let Some(patch_id) = ids.remove(&commit.sha) else {
                    if !changed_paths(self.mirror, &commit.sha, false)?.is_empty() {
                        bail!("missing patch ID for nonempty change {}", commit.sha);
                    }
                    continue;
                };
                if main_patches.contains(&patch_id) {
                    continue;
                }
                let owner = scan.claims.get(&patch_id).copied();
                if let Some(idx) = owner
                    && let Candidate::Commit { also_seen_in, .. } = &mut scan.candidates[idx]
                    && !also_seen_in.iter().any(|r| r == self.repo)
                {
                    also_seen_in.push(self.repo.into());
                }
                // Patch identity omits the subject. A cherry-pick can carry its own P0 evidence.
                let duplicate = owner.is_some() || seen.contains(&patch_id);
                let signature = classifier.signature(self.repo, &commit.sha, &commit.subject);
                if duplicate && signature.is_none() {
                    continue;
                }
                let paths = changed_paths(self.mirror, &commit.sha, false)?;
                let mut member = ForkMember {
                    sha: commit.sha.clone(),
                    patch_id,
                    title: sanitize_title(&commit.subject),
                    severity: "P1".into(),
                    refs: std::mem::take(&mut commit.refs),
                    relevant_paths: Vec::new(),
                    excluded_paths: Vec::new(),
                    exclusion_rules: Vec::new(),
                    security_review_required: false,
                    platform_review_required: false,
                };
                classifier.classify(self.mirror, &mut member, paths)?;
                if member.relevant_paths.is_empty() {
                    continue;
                }
                if let Some(signature) = signature {
                    member.severity = "P0".into();
                    scan.candidates.push(signature);
                }
                if duplicate {
                    continue;
                }
                seen.insert(member.patch_id.clone());
                unique.insert(commit.sha.clone(), member);
            }
        }
        if let Some(range) = main_range {
            self.group(mains, &range, scan, &mut unique)?;
            let remaining: Vec<_> = commits.iter().filter_map(|c| unique.remove(&c.sha)).collect();
            if let Some(first) = remaining.first() {
                scan.unit(
                    self.repo,
                    first.sha.clone(),
                    "Unattributed first-parent changes".into(),
                    remaining,
                );
            }
        } else {
            for commit in commits {
                if let Some(member) = unique.remove(&commit.sha) {
                    scan.direct(self.repo, member);
                }
            }
        }
        Ok(())
    }
}

#[derive(Default)]
struct Batch {
    candidates: Vec<Candidate>,
    references: Vec<WaveReference>,
    merges: HashSet<String>,
    claims: HashMap<String, usize>,
}

impl Batch {
    fn direct(&mut self, repo: &str, member: ForkMember) {
        self.unit(repo, member.sha.clone(), member.title.clone(), vec![member]);
    }

    fn unit(&mut self, repo: &str, sha: String, title: String, members: Vec<ForkMember>) {
        for member in &members {
            self.claims.insert(member.patch_id.clone(), self.candidates.len());
        }
        self.candidates.push(Candidate::Commit {
            candidate_id: format!("v2:{repo}:commit:{sha}"),
            repo: repo.into(),
            title,
            policy_version: 2,
            sha,
            members,
            also_seen_in: Vec::new(),
        });
    }
}

fn encode_manifest(manifest: &WatchManifest) -> Result<Vec<u8>> {
    let bytes = serde_json::to_vec_pretty(manifest)?;
    if bytes.len() > MANIFEST_LIMIT {
        bail!("output exceeds {MANIFEST_LIMIT} bytes");
    }
    Ok(bytes)
}

/// Runs a public upstream scan against bare mirrors in `cache_dir` and writes
/// `upstream-watch-candidates.json` preserving `refCursors`/`ghsaCursors`, checking ancestry
/// for force-pushes, peeling annotated tags to commits, and never advancing failed repo cursors.
pub fn run_scan(opts: &ScanOptions) -> Result<WatchManifest> {
    let raw = fs::read(&opts.config_path)?;
    let policy: WatchPolicy = serde_json::from_slice(&raw)?;
    let rules: ScanRules = serde_json::from_slice(&raw)?;
    if policy.schema_version != 1 || policy.policy_version != 2 {
        bail!("scan requires schemaVersion 1 and policyVersion 2");
    }
    if opts.out_path.try_exists()? {
        let out = opts.out_path.canonicalize()?;
        for input in opts.state_path.iter().chain([&opts.config_path]) {
            if out == input.canonicalize()? {
                bail!("--out must not overwrite --config or --state");
            }
        }
    }
    let (prior_refs, prior_ghsa) = load_prior_cursors(opts.state_path.as_deref())?;
    let mut ref_cursors = prior_refs.clone();
    for (repo, cfg) in &policy.repositories {
        if !is_valid_repo(repo) {
            bail!("invalid repository identifier");
        }
        let cursors = ref_cursors.entry(repo.clone()).or_default();
        for (name, tip) in &cfg.initial_cursors {
            if !is_valid_ref(name) || !is_valid_oid(tip) {
                bail!("invalid inventory pin for {repo}: {name}");
            }
            cursors.entry(name.clone()).or_insert_with(|| RefCursor {
                tip: tip.clone(),
                status: "active".into(),
            });
        }
    }
    fs::create_dir_all(&opts.cache_dir)?;
    let prior_refs = if opts.state_path.is_some() {
        prior_refs
    } else {
        ref_cursors.clone()
    };
    let mut ghsa_cursors = prior_ghsa.clone();
    let mut wave: Option<WaveTarget> = None;
    let mut commits_behind_main: u64 = 0;

    let mut canicode_head = String::new();
    let mut batch = Batch::default();
    let classification = policy.classification_rules.as_ref();
    let classifier = Classifier {
        exclusions: rules.hunk_exclusions,
        security: globs(classification.map_or(&[], |r| &r.security_mandatory_path_globs))?,
        platform: globs(classification.map_or(&[], |r| &r.platform_coordination_path_globs))?,
        fast_lane: policy.fast_lane_patterns().iter()
            .map(|p| Regex::new(&format!("(?i-u){p}")))
            .collect::<Result<_, _>>()?,
    };
    let mut order = policy.collection_order;
    if order.is_empty() {
        order.extend(policy.repositories.keys().cloned());
        order.sort_by_key(|name| {
            DEFAULT_COLLECTION_ORDER.iter().position(|&repo| repo == name).unwrap_or(usize::MAX)
        });
    }
    let (upstream, upstream_cfg) = policy.repositories.iter()
        .find(|(_, cfg)| cfg.track == "upstream").context("missing upstream repository")?;
    let github_token = std::env::var("GITHUB_TOKEN").ok();
    let mut current = upstream;
    let result = (|| -> Result<()> {
        let mirror = mirror_dir_for(&opts.cache_dir, upstream);
        sync_bare_mirror(&mirror, &upstream_cfg.url)?;
        let mut mains = MainHistory::capture(mirror, &upstream_cfg.default_branch,
            rules.canicode_url.as_deref(), opts)?;
        canicode_head = mains.canicode.clone();
        commits_behind_main = run_git_in(&mains.mirror, &[
            "rev-list", "--count", &format!("{canicode_head}..{}", mains.upstream),
        ])?.trim().parse()?;

        for repo in &order {
            current = repo;
            let cfg = policy.repositories.get(repo).context("missing repository policy")?;
            let mirror = mirror_dir_for(&opts.cache_dir, repo);
            if repo != upstream {
                sync_bare_mirror(&mirror, &cfg.url)?;
            }
            let mut changes = reconcile_refs(
                &mirror,
                repo,
                cfg,
                &policy.canicode_baseline,
                ref_cursors.get_mut(repo).context("missing repository cursors")?,
            )?;
            if repo == upstream {
                wave = changes.wave.take();
            }
            Source {
                repo,
                mirror: &mirror,
                policy: cfg,
                grouping: &rules.repositories[repo],
            }
            .collect(&mut mains, &classifier, changes, &mut batch)?;

            if cfg.watch_ghsa && let Some(base) = opts.ghsa_api_base.as_deref().or_else(|| {
                cfg.url.starts_with("https://github.com/").then_some("https://api.github.com")
            }) {
                let (cursor, advisories) =
                    ghsa::collect(base, repo, github_token.as_deref(), prior_ghsa.get(repo))?;
                batch.candidates.extend(advisories);
                ghsa_cursors.insert(repo.clone(), cursor);
            }
        }
        Ok(())
    })();

    let mut manifest = WatchManifest {
        schema_version: 1,
        policy_version: policy.policy_version,
        generated_at: Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
        scan_complete: true,
        errors: Vec::new(),
        canicode_head,
        commits_behind_main,
        wave,
        references: batch.references,
        canicode_baseline: policy.canicode_baseline,
        ref_cursors,
        ghsa_cursors,
        candidates: batch.candidates,
    };
    let bytes = match result.and_then(|()| {
        let bytes = encode_manifest(&manifest)?;
        validate_manifest(&manifest)?;
        Ok(bytes)
    }) {
        Ok(bytes) => bytes,
        Err(err) => {
            manifest.scan_complete = false;
            manifest.errors.push(ScanErrorEntry {
                repo: current.clone(),
                message: err.to_string(),
            });
            manifest.candidates.clear();
            manifest.references.clear();
            manifest.ref_cursors = prior_refs;
            manifest.ghsa_cursors = prior_ghsa;
            encode_manifest(&manifest)?
        }
    };

    let parent = opts
        .out_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let mut out = tempfile::NamedTempFile::new_in(parent)?;
    out.write_all(&bytes)?;
    out.persist(&opts.out_path)?;
    Ok(manifest)
}
