#![forbid(unsafe_code)]

//! `OwnedDiffVerifier` — verifies committed `base..head`, staged, unstaged
//! (`git diff --raw -z --no-renames`), untracked files, canonical roots, path aliases,
//! stored/live symlinks, `.git` components, unmerged entries, submodule mode `160000`,
//! and enforces the 1 MiB patch limit BEFORE returning/applying.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};

use anyhow::{Context, ensure};
use canicode_plan::normalize_repo_path;
use canicode_protocol::execution_plans::RepoScopedPath;
use sha2::{Digest, Sha256};

use crate::execution_runs::base_ref_assembler::worktree_manager::ProvisionedNodeWorktrees;
use crate::execution_runs::git::{
    ExecutionGit, ExecutionGitError, GitRunOptions, MAX_DIFF_BYTES, PrivateRefCommitInput,
    commit_verified_changes_to_candidate_ref, is_full_commit_sha, thread_segment,
};

const RAW_DIFF_ARGS: [&str; 9] = [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=none",
    "--no-renames",
    "--raw",
    "--no-abbrev",
    "-z",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedNodeDiff {
    pub repo_candidate_shas: BTreeMap<String, String>,
    pub diff_digest: String,
}

/// Validate every repository before publishing any candidate. The digest frames
/// each repository's net binary patch in repo-id order, independent of input order.
pub async fn verify_multi_repo_owned_diffs(
    node: &ProvisionedNodeWorktrees,
    owned_files: &[RepoScopedPath],
) -> anyhow::Result<VerifiedNodeDiff> {
    node.verify_read_only().await?;
    let mut owned: BTreeMap<_, Vec<_>> =
        node.writable().map(|(id, ..)| (id, Vec::new())).collect();
    for file in owned_files {
        owned.get_mut(file.repo_id.as_str())
            .with_context(|| format!("unknown or read-only repository: {}", file.repo_id))?
            .push(file.path.clone());
    }

    let mut pending = Vec::with_capacity(owned.len());
    for (id, path, base) in node.writable() {
        let git = ExecutionGit::new(path);
        let head = git.run(["rev-parse", "--verify", "HEAD"]).await?;
        let input = OwnedDiffInput {
            worktree_path: path.to_owned(),
            base_sha: base.to_owned(),
            head_sha: head.trim().to_owned(),
            owned_files: owned.remove(id).context("missing ownership set")?,
        };
        git.run(["merge-base", "--is-ancestor", base, &input.head_sha])
            .await
            .with_context(|| format!("{id}: worker HEAD does not descend from its base"))?;
        match OwnedDiffVerifier::verify_inner(&input, true).await? {
            OwnedDiffOutput::Rejected { violations } => {
                anyhow::bail!("{id}: rejected paths: {violations:?}");
            }
            OwnedDiffOutput::Verified { diff_text, has_dirty_changes, .. } => {
                pending.push((id, input, diff_text, has_dirty_changes));
            }
        }
    }

    let mut repo_candidate_shas = BTreeMap::new();
    let mut digest = Sha256::new();
    for (id, input, patch, dirty) in pending {
        let commit = PrivateRefCommitInput {
            worktree_path: &input.worktree_path,
            base_sha: &input.base_sha,
            head_sha: &input.head_sha,
            owned_files: &input.owned_files,
            verified_patch: &patch,
            has_dirty_changes: dirty,
            run_id: &node.run_id,
            plan_thread_id: &node.thread_id,
            commit_message: "Verified execution node candidate",
        };
        let sha = match matching_candidate(&commit).await? {
            Some(sha) => sha,
            None => {
                let result = commit_verified_changes_to_candidate_ref(commit)
                    .await
                    .with_context(|| format!("candidate for {id}"))?;
                ensure!(result.diff_text == patch, "{id}: commit changed the verified patch");
                result.commit_sha
            }
        };
        for field in [id, patch.as_str()] {
            digest.update((field.len() as u64).to_be_bytes());
            digest.update(field);
        }
        repo_candidate_shas.insert(id.to_owned(), sha);
    }
    node.verify_read_only().await?;
    Ok(VerifiedNodeDiff {
        repo_candidate_shas,
        diff_digest: hex::encode(digest.finalize()),
    })
}

// Re-verification of a dirty worker must not mint a different timestamp or
// signature. Reuse only a direct child with exactly the verified patch.
async fn matching_candidate(input: &PrivateRefCommitInput<'_>) -> anyhow::Result<Option<String>> {
    if !input.has_dirty_changes {
        return Ok(None);
    }
    let git = ExecutionGit::new(input.worktree_path);
    let name = format!(
        "refs/canicode/exec-runs/{}/candidate/{}",
        input.run_id, thread_segment(input.plan_thread_id)
    );
    let record = git
        .run(["for-each-ref", "--format=%(objectname) %(parent) %(refname) %(symref)", &name])
        .await?;
    let Some((sha, rest)) = record.trim_end().split_once(' ') else {
        return Ok(None);
    };
    if rest != format!("{} {name}", input.head_sha) || !is_full_commit_sha(sha) {
        return Ok(None);
    }
    let patch = git.run_utf8(
        [
            "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none",
            "--no-renames", "--binary", input.base_sha, sha, "--",
        ],
        &GitRunOptions { max_bytes: MAX_DIFF_BYTES, ..Default::default() },
    ).await?;
    if patch != input.verified_patch {
        return Ok(None);
    }
    let signing = git
        .run(["config", "--bool", "--default=false", "--get", "commit.gpgsign"])
        .await?;
    if signing.trim() == "true" {
        git.run(["verify-commit", sha]).await?;
    }
    Ok(Some(sha.to_owned()))
}

#[derive(Clone, Debug)]
pub struct OwnedDiffInput {
    pub worktree_path: PathBuf,
    pub base_sha: String,
    pub head_sha: String,
    pub owned_files: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OwnedDiffOutput {
    Verified {
        diff_text: String,
        changed_files: Vec<String>,
        has_dirty_changes: bool,
    },
    Rejected {
        violations: Vec<String>,
    },
}

impl OwnedDiffOutput {
    pub fn is_ok(&self) -> bool {
        matches!(self, Self::Verified { .. })
    }
}

struct RawChange<'a> {
    old_mode: &'a str,
    new_mode: &'a str,
    old_oid: &'a str,
    new_oid: &'a str,
    status: &'a str,
    file: &'a str,
}

fn parse_raw_changes(output: &str) -> Result<Vec<RawChange<'_>>, &'static str> {
    if output.is_empty() {
        return Ok(Vec::new());
    }
    let fields: Vec<&str> = output.split('\0').collect();
    // Each raw -z entry is `<meta>\0<path>\0`, leaving a trailing empty string after the final NUL.
    let mut out = Vec::new();
    let mut i = 0usize;
    while i + 1 < fields.len() {
        let meta = fields[i];
        let file = fields[i + 1];
        if meta.is_empty() {
            break;
        }
        let parts: Vec<&str> = meta.split(' ').collect();
        if parts.len() < 5 {
            return Err("malformed git diff --raw record");
        }
        let old_mode = parts[0].strip_prefix(':').unwrap_or(parts[0]);
        let new_mode = parts[1];
        let old_oid = parts[2];
        let new_oid = parts[3];
        let status = parts[4];
        out.push(RawChange {
            old_mode,
            new_mode,
            old_oid,
            new_oid,
            status,
            file,
        });
        i += 2;
    }
    Ok(out)
}

fn is_all_zero_oid(oid: &str) -> bool {
    !oid.is_empty() && oid.bytes().all(|b| b == b'0')
}

fn has_git_segment(path: &str) -> bool {
    path.split('/')
        .any(|seg| seg.eq_ignore_ascii_case(".git"))
}

fn lexical_normalize_abs(path: &Path) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    return None;
                }
            }
            Component::Normal(seg) => out.push(seg),
        }
    }
    Some(out)
}

fn repo_rel_posix(root: &Path, abs: &Path) -> Option<String> {
    let rel = abs.strip_prefix(root).ok()?;
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(s) => parts.push(s.to_str()?.to_owned()),
            _ => return None,
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

fn valid_link(
    root: &Path,
    owned: &BTreeSet<String>,
    file: &str,
    stored_target: Option<&str>,
) -> bool {
    let link_abs = root.join(file);
    let Some(parent) = link_abs.parent() else {
        return false;
    };
    let Ok(real_parent) = std::fs::canonicalize(parent) else {
        return false;
    };
    if real_parent != parent {
        return false;
    }
    let target_buf: PathBuf = match stored_target {
        Some(t) => PathBuf::from(t),
        None => match std::fs::read_link(&link_abs) {
            Ok(t) => t,
            Err(_) => return false,
        },
    };
    let joined = if target_buf.is_absolute() {
        target_buf
    } else {
        parent.join(target_buf)
    };
    let Some(lexical_abs) = lexical_normalize_abs(&joined) else {
        return false;
    };
    let Some(lexical_rel) = repo_rel_posix(root, &lexical_abs) else {
        return false;
    };
    if has_git_segment(&lexical_rel) || !owned.contains(&lexical_rel) {
        return false;
    }
    let resolve_target = if stored_target.is_none() {
        &link_abs
    } else {
        &joined
    };
    let Ok(resolved) = std::fs::canonicalize(resolve_target) else {
        return false;
    };
    let Some(resolved_rel) = repo_rel_posix(root, &resolved) else {
        return false;
    };
    if has_git_segment(&resolved_rel) || !owned.contains(&resolved_rel) {
        return false;
    }
    std::fs::metadata(&resolved).is_ok_and(|m| m.is_file())
}

fn quote_alternate_object_dir(path: &str) -> String {
    serde_json::to_string(path).expect("string JSON serialization succeeds")
}

pub struct OwnedDiffVerifier;

impl OwnedDiffVerifier {
    pub async fn verify_owned_diff(input: OwnedDiffInput) -> OwnedDiffOutput {
        match Self::verify_inner(&input, false).await {
            Ok(out) => out,
            Err(ExecutionGitError::OutputTooLarge { .. }) => OwnedDiffOutput::Rejected {
                violations: vec!["Git output exceeds the review limit.".to_owned()],
            },
            Err(_) => OwnedDiffOutput::Rejected {
                violations: vec!["Could not verify the Git diff.".to_owned()],
            },
        }
    }

    async fn verify_inner(
        input: &OwnedDiffInput,
        include_ignored: bool,
    ) -> Result<OwnedDiffOutput, ExecutionGitError> {
        let mut owned = BTreeSet::new();
        for file in &input.owned_files {
            let Ok(normalized) = normalize_repo_path(file) else {
                return Ok(OwnedDiffOutput::Rejected {
                    violations: vec![file.clone()],
                });
            };
            if normalized.is_glob || has_git_segment(&normalized.display) {
                return Ok(OwnedDiffOutput::Rejected {
                    violations: vec![file.clone()],
                });
            }
            // Case folding is only for overlap detection at plan compile time, never granting aliases.
            owned.insert(normalized.display);
        }

        if !is_full_commit_sha(&input.base_sha) || !is_full_commit_sha(&input.head_sha) {
            return Ok(OwnedDiffOutput::Rejected {
                violations: vec!["Expected full base and head commit SHAs.".to_owned()],
            });
        }

        let Ok(root) = std::fs::canonicalize(&input.worktree_path) else {
            return Ok(OwnedDiffOutput::Rejected {
                violations: vec!["Could not resolve canonical worktree root.".to_owned()],
            });
        };
        let git = ExecutionGit::new(&root);

        let rev_head = git.run(["rev-parse", "--show-prefix", "--verify", "HEAD"]).await?;
        let expected_head = format!("\n{}\n", input.head_sha);
        let rev_base = git
            .run([
                "rev-parse",
                "--verify",
                "--end-of-options",
                &format!("{}^{{commit}}", input.base_sha),
            ])
            .await?;
        if rev_head != expected_head || rev_base.trim() != input.base_sha {
            return Ok(OwnedDiffOutput::Rejected {
                violations: vec![
                    "Expected the worker worktree root and reviewed commits.".to_owned(),
                ],
            });
        }

        let mut violations = BTreeSet::new();
        let mut present = BTreeSet::new();
        let mut dirty = BTreeSet::new();
        let mut stored_links: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

        // Check committed (base..head), staged (--cached head), and unstaged independently
        // so a later restore cannot mask an earlier out-of-scope commit or index edit.
        let layers: [Vec<&str>; 3] = [
            vec![input.base_sha.as_str(), input.head_sha.as_str()],
            vec!["--cached", input.head_sha.as_str()],
            vec![],
        ];
        for (layer_idx, rev_args) in layers.iter().enumerate() {
            let mut args: Vec<&str> = Vec::with_capacity(RAW_DIFF_ARGS.len() + rev_args.len() + 1);
            args.extend_from_slice(&RAW_DIFF_ARGS);
            args.extend_from_slice(rev_args);
            args.push("--");
            let raw_out = git.run(&args).await?;
            let Ok(changes) = parse_raw_changes(&raw_out) else {
                return Ok(OwnedDiffOutput::Rejected {
                    violations: vec!["Invalid Git raw diff output.".to_owned()],
                });
            };
            for ch in changes {
                if !owned.contains(ch.file)
                    || has_git_segment(ch.file)
                    || ch.status == "U"
                    || ch.old_mode == "160000"
                    || ch.new_mode == "160000"
                {
                    violations.insert(ch.file.to_owned());
                    continue;
                }
                if layer_idx > 0 {
                    dirty.insert(ch.file.to_owned());
                }
                if ch.status == "D" {
                    present.remove(ch.file);
                } else {
                    present.insert(ch.file.to_owned());
                }
                if ch.new_mode == "120000" && !is_all_zero_oid(ch.new_oid) {
                    stored_links
                        .entry(ch.file.to_owned())
                        .or_default()
                        .insert(ch.new_oid.to_owned());
                }
                if ch.old_mode == "120000" && !is_all_zero_oid(ch.old_oid) {
                    stored_links
                        .entry(ch.file.to_owned())
                        .or_default()
                        .insert(ch.old_oid.to_owned());
                }
            }
        }

        // Unmerged index entries are always rejected.
        let unmerged_out = git.run(["ls-files", "-u", "-z"]).await?;
        for entry in unmerged_out.split('\0').filter(|e| !e.is_empty()) {
            let file = entry.split_once('\t').map_or(entry, |(_, p)| p);
            violations.insert(file.to_owned());
        }

        // Check untracked files and index flags (skip-worktree / assume-unchanged hide edits).
        let mut args = vec!["ls-files", "-v", "-z", "--cached", "--others"];
        if !include_ignored {
            args.push("--exclude-standard");
        }
        let ls_out = git.run(args).await?;
        for entry in ls_out.split('\0').filter(|e| !e.is_empty()) {
            if entry.starts_with("H ") {
                continue;
            }
            if entry.len() < 2 {
                violations.insert(entry.to_owned());
                continue;
            }
            let file = &entry[2..];
            if !entry.starts_with("? ") || !owned.contains(file) || has_git_segment(file) {
                violations.insert(file.to_owned());
            } else {
                present.insert(file.to_owned());
                dirty.insert(file.to_owned());
            }
        }

        // Inspect EVERY owned path on disk (catches writes through pre-existing symlinks,
        // parent directory symlinks, case aliases, dangling links, and non-regular files).
        for file in &owned {
            let abs = root.join(file);
            // Walk ancestor directories up to canonical root; reject symlinked or non-dir ancestors.
            let mut dir_violation = false;
            let mut cursor = abs.parent();
            while let Some(dir) = cursor {
                if dir == root {
                    break;
                }
                match std::fs::symlink_metadata(dir) {
                    Ok(meta) => {
                        if meta.file_type().is_symlink() || !meta.is_dir() {
                            dir_violation = true;
                            break;
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(_) => {
                        dir_violation = true;
                        break;
                    }
                }
                cursor = dir.parent();
            }
            if dir_violation {
                violations.insert(file.clone());
            } else {
                match std::fs::symlink_metadata(&abs) {
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        if present.contains(file) {
                            violations.insert(file.clone());
                        }
                    }
                    Err(_) => {
                        violations.insert(file.clone());
                    }
                    Ok(meta) if meta.file_type().is_symlink() => {
                        if !valid_link(&root, &owned, file, None) {
                            violations.insert(file.clone());
                        }
                    }
                    Ok(meta) => {
                        if !meta.is_file() {
                            violations.insert(file.clone());
                        } else {
                            match std::fs::canonicalize(&abs) {
                                Ok(real) if real == abs => {}
                                _ => {
                                    violations.insert(file.clone());
                                }
                            }
                        }
                    }
                }
            }

            // Verify every stored symlink target blob even if a later edit replaced it on disk.
            if let Some(oids) = stored_links.get(file) {
                for oid in oids {
                    let target = git.run(["cat-file", "blob", oid]).await?;
                    if !valid_link(&root, &owned, file, Some(&target)) {
                        violations.insert(file.clone());
                    }
                }
            }
        }

        if !violations.is_empty() {
            return Ok(OwnedDiffOutput::Rejected {
                violations: violations.into_iter().collect(),
            });
        }

        // Snapshot verified dirty paths into a private temp index + object directory so neither
        // the worker index nor object store is mutated, and reviewer sees a single net patch.
        let has_dirty_changes = !dirty.is_empty();
        let _temp_guard;
        let mut patch_opts = GitRunOptions {
            max_bytes: MAX_DIFF_BYTES,
            ..GitRunOptions::default()
        };
        let mut using_temp_index = false;
        if has_dirty_changes {
            let tmp = tempfile::Builder::new()
                .prefix("canicode-diff-")
                .tempdir()?;
            let objects_path = git
                .run(["rev-parse", "--path-format=absolute", "--git-path", "objects"])
                .await?;
            let objects_trimmed = objects_path.trim_end_matches('\n');
            let mut env = BTreeMap::new();
            env.insert(
                "GIT_INDEX_FILE".to_owned(),
                tmp.path().join("index").to_string_lossy().into_owned(),
            );
            env.insert(
                "GIT_OBJECT_DIRECTORY".to_owned(),
                tmp.path().to_string_lossy().into_owned(),
            );
            env.insert(
                "GIT_ALTERNATE_OBJECT_DIRECTORIES".to_owned(),
                quote_alternate_object_dir(objects_trimmed),
            );
            let idx_opts = GitRunOptions {
                env_overrides: env.clone(),
                ..GitRunOptions::default()
            };
            git.run_utf8(["read-tree", "--no-sparse-checkout", &input.head_sha], &idx_opts)
                .await?;
            let mut update_args: Vec<&str> = vec!["update-index", "--add", "--remove", "--"];
            for f in &dirty {
                update_args.push(f.as_str());
            }
            git.run_utf8(&update_args, &idx_opts).await?;
            patch_opts.env_overrides = env;
            using_temp_index = true;
            _temp_guard = Some(tmp);
        } else {
            _temp_guard = None;
        }

        let mut patch_args: Vec<&str> = Vec::with_capacity(RAW_DIFF_ARGS.len() + 5);
        patch_args.extend_from_slice(&RAW_DIFF_ARGS);
        patch_args.push("--patch");
        patch_args.push("--binary");
        if using_temp_index {
            patch_args.push("--cached");
            patch_args.push(input.base_sha.as_str());
        } else {
            patch_args.push(input.base_sha.as_str());
            patch_args.push(input.head_sha.as_str());
        }
        patch_args.push("--");

        let patch = git.run_utf8(&patch_args, &patch_opts).await?;
        if patch.is_empty() {
            return Ok(OwnedDiffOutput::Verified {
                diff_text: String::new(),
                changed_files: Vec::new(),
                has_dirty_changes,
            });
        }

        let Some(end) = patch.find("\0\0") else {
            return Ok(OwnedDiffOutput::Rejected {
                violations: vec!["Invalid Git patch.".to_owned()],
            });
        };
        let header_slice = &patch[..=end];
        let Ok(header_changes) = parse_raw_changes(header_slice) else {
            return Ok(OwnedDiffOutput::Rejected {
                violations: vec!["Invalid Git patch header.".to_owned()],
            });
        };

        let mut changed_files = Vec::with_capacity(header_changes.len());
        for ch in header_changes {
            if !owned.contains(ch.file)
                || has_git_segment(ch.file)
                || ch.old_mode == "160000"
                || ch.new_mode == "160000"
            {
                return Ok(OwnedDiffOutput::Rejected {
                    violations: vec![ch.file.to_owned()],
                });
            }
            if using_temp_index
                && ch.new_mode == "120000"
                && !is_all_zero_oid(ch.new_oid)
                && !stored_links
                    .get(ch.file)
                    .is_some_and(|oids| oids.contains(ch.new_oid))
            {
                let target = git
                    .run_utf8(["cat-file", "blob", ch.new_oid], &patch_opts)
                    .await?;
                if !valid_link(&root, &owned, ch.file, Some(&target)) {
                    return Ok(OwnedDiffOutput::Rejected {
                        violations: vec![ch.file.to_owned()],
                    });
                }
            }
            changed_files.push(ch.file.to_owned());
        }

        Ok(OwnedDiffOutput::Verified {
            diff_text: patch[end + 2..].to_owned(),
            changed_files,
            has_dirty_changes,
        })
    }
}
