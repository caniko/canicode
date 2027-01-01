#![forbid(unsafe_code)]

//! `BaseRefAssembler` — builds merged refs (`refs/canicode/exec-runs/<runId>/<planThreadId>`)
//! from immutable `root_sha` in isolated temporary worktrees, returning structured `conflictFiles`
//! on merge conflict without touching the primary checkout.

#[path = "worktree_manager.rs"]
pub mod worktree_manager;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use anyhow::{Context, ensure};
use canicode_protocol::execution_plans::{RepoAccessMode, RepositoryBinding};
use canicode_protocol::primitives::{GitCommitSha, is_valid_plan_thread_id};
use thiserror::Error;

use crate::execution_runs::git::{
    ExecutionGit, ExecutionGitError, GitRunOptions, IsolatedTempWorktree, is_full_commit_sha,
    is_valid_ref_component, thread_segment,
};

#[derive(Debug, Error)]
pub enum BaseRefError {
    #[error("invalid ref or commit SHA: {0}")]
    Invalid(String),
    #[error("git error: {0}")]
    Git(#[from] ExecutionGitError),
}

#[derive(Clone, Debug)]
pub struct AssemblyInput {
    pub repo_root: PathBuf,
    /// Immutable root commit SHA resolved at run start (immune to subsequent branch advance).
    pub root_sha: String,
    pub predecessor_shas: Vec<String>,
    pub run_id: String,
    pub plan_thread_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AssemblyResult {
    Ok {
        base_ref: String,
        commit_sha: String,
    },
    Failed {
        message: String,
        conflict_files: Vec<String>,
    },
}

impl AssemblyResult {
    pub fn is_ok(&self) -> bool {
        matches!(self, Self::Ok { .. })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssembledBaseRef {
    pub base_ref: String,
    pub commit_sha: String,
}

pub(super) async fn validate_bound_repositories<'a>(
    run_id: &str,
    thread_id: &str,
    bindings: &'a [RepositoryBinding],
) -> anyhow::Result<BTreeMap<&'a str, &'a RepositoryBinding>> {
    for repo in bindings {
        let id = &repo.repo_id;
        let root = Path::new(&repo.workspace_root);
        ensure!(root.canonicalize()? == root, "repository path changed: {id}");
        let metadata = root.join(".git").symlink_metadata()?;
        if metadata.is_file() {
            // Verify against the main checkout: a listed worktree can carry another's gitfile.
            let list = ExecutionGit::new(root)
                .run(["worktree", "list", "--porcelain", "-z"])
                .await?;
            let main = list
                .strip_prefix("worktree ")
                .and_then(|list| list.split_once('\0'))
                .context("missing main checkout")?
                .0;
            crate::terminal::verify_registered_worktree(Path::new(main), root)
                .with_context(|| format!("unregistered repository: {id}"))?;
        } else {
            ensure!(metadata.is_dir(), "invalid Git directory: {id}");
        }
    }
    worktree_manager::validate_bindings(run_id, thread_id, bindings).await
}

/// Roots are pinned at run start. A predecessor may have candidates in only a
/// subset of these repositories; never substitute a live branch for a missing root.
pub async fn assemble_multi_repo_base_refs(
    run_id: &str,
    thread_id: &str,
    repo_bindings: &[RepositoryBinding],
    root_shas: &BTreeMap<String, String>,
    predecessor_shas: &BTreeMap<String, Vec<String>>,
) -> anyhow::Result<BTreeMap<String, AssembledBaseRef>> {
    let repos = validate_bound_repositories(run_id, thread_id, repo_bindings).await?;
    for id in predecessor_shas.keys() {
        ensure!(
            repos.get(id.as_str()).is_some_and(|r| r.access == RepoAccessMode::ReadWrite),
            "unexpected predecessor repository: {id}"
        );
    }

    let mut bases = BTreeMap::new();
    for (id, repo) in repos {
        if repo.access == RepoAccessMode::ReadOnly {
            continue;
        }
        let root = root_shas.get(id).with_context(|| format!("missing root SHA for {id}"))?;
        let predecessors = predecessor_shas.get(id).cloned().unwrap_or_default();
        let git = ExecutionGit::new(&repo.workspace_root);
        for sha in &predecessors {
            ensure!(is_full_commit_sha(root) && is_full_commit_sha(sha), "invalid SHA for {id}");
            git.run(["merge-base", "--is-ancestor", root, sha])
                .await
                .with_context(|| format!("{id}: predecessor does not descend from the root"))?;
        }
        let result = BaseRefAssembler::assemble_base_ref(AssemblyInput {
            repo_root: repo.workspace_root.clone().into(),
            root_sha: root.clone(),
            predecessor_shas: predecessors,
            run_id: run_id.to_owned(),
            plan_thread_id: thread_id.to_owned(),
        })
        .await;
        match result {
            AssemblyResult::Ok { base_ref, commit_sha } => {
                bases.insert(id.to_owned(), AssembledBaseRef { base_ref, commit_sha });
            }
            AssemblyResult::Failed { message, conflict_files } => {
                anyhow::bail!("{id}: {message} {conflict_files:?}");
            }
        }
    }
    Ok(bases)
}

pub struct BaseRefAssembler;

impl BaseRefAssembler {
    /// Resolves a branch or ref name ONCE at run start into an immutable commit SHA.
    pub async fn resolve_root_sha(
        repo_root: &Path,
        base_branch_ref: &str,
    ) -> Result<GitCommitSha, BaseRefError> {
        if base_branch_ref.is_empty()
            || (base_branch_ref.starts_with('-') && base_branch_ref != "-")
        {
            return Err(BaseRefError::Invalid("invalid root base ref".to_owned()));
        }
        let target = if base_branch_ref == "-" {
            "@{-1}^{commit}".to_owned()
        } else {
            format!("{base_branch_ref}^{{commit}}")
        };
        let git = ExecutionGit::new(repo_root);
        let sha = git
            .run(["rev-parse", "--verify", "--end-of-options", &target])
            .await?
            .trim()
            .to_owned();
        if !is_full_commit_sha(&sha) {
            return Err(BaseRefError::Invalid(
                "resolved root ref is not a full commit SHA".to_owned(),
            ));
        }
        GitCommitSha::new(sha).map_err(|e| BaseRefError::Invalid(e.to_owned()))
    }

    /// Assembles the base ref for a DAG node from immutable `root_sha` and reviewed
    /// `predecessor_shas` inside an isolated temporary worktree without touching the primary
    /// checkout.
    pub async fn assemble_base_ref(input: AssemblyInput) -> AssemblyResult {
        match Self::assemble_inner(input).await {
            Ok(res) => res,
            Err(err) => AssemblyResult::Failed {
                message: err.to_string(),
                conflict_files: Vec::new(),
            },
        }
    }

    async fn assemble_inner(input: AssemblyInput) -> Result<AssemblyResult, BaseRefError> {
        let git = ExecutionGit::new(&input.repo_root);
        let verify_sha = |sha: &str| {
            let git = git.clone();
            let sha_owned = sha.to_owned();
            async move {
                if !is_full_commit_sha(&sha_owned) {
                    return Ok(false);
                }
                let out = git
                    .run([
                        "rev-parse",
                        "--verify",
                        "--end-of-options",
                        &format!("{sha_owned}^{{commit}}"),
                    ])
                    .await;
                Ok::<bool, BaseRefError>(out.is_ok_and(|s| s.trim() == sha_owned))
            }
        };

        if !verify_sha(&input.root_sha).await? {
            return Ok(AssemblyResult::Failed {
                message: "Expected an immutable full root commit SHA.".to_owned(),
                conflict_files: Vec::new(),
            });
        }
        for sha in &input.predecessor_shas {
            if !verify_sha(sha).await? {
                return Ok(AssemblyResult::Failed {
                    message: "Expected a reviewed commit SHA.".to_owned(),
                    conflict_files: Vec::new(),
                });
            }
        }

        if input.predecessor_shas.is_empty() {
            return Ok(AssemblyResult::Ok {
                base_ref: input.root_sha.clone(),
                commit_sha: input.root_sha,
            });
        }
        if input.predecessor_shas.len() == 1 {
            let sole = input.predecessor_shas[0].clone();
            return Ok(AssemblyResult::Ok {
                base_ref: sole.clone(),
                commit_sha: sole,
            });
        }

        if !is_valid_ref_component(&input.run_id) || !is_valid_plan_thread_id(&input.plan_thread_id)
        {
            return Ok(AssemblyResult::Failed {
                message: "Invalid execution run ref.".to_owned(),
                conflict_files: Vec::new(),
            });
        }

        let base_ref = format!(
            "refs/canicode/exec-runs/{}/{}",
            input.run_id, thread_segment(&input.plan_thread_id)
        );

        // Build the merged tree inside a detached isolated temporary worktree at immutable root_sha.
        let tmp_wt = IsolatedTempWorktree::create(
            &input.repo_root,
            &input.root_sha,
            "canicode-base-ref-",
            true,
        )
        .await?;
        let wt_git = ExecutionGit::new(tmp_wt.path());
        let no_hooks = GitRunOptions {
            disable_hooks: true,
            ..GitRunOptions::default()
        };

        let mut current_sha = input.root_sha.clone();
        for sha in &input.predecessor_shas {
            let ancestor = wt_git
                .run_utf8(["merge-base", &current_sha, sha], &no_hooks)
                .await?
                .trim()
                .to_owned();
            if ancestor == *sha {
                continue;
            }
            if ancestor == current_sha {
                wt_git
                    .run_utf8(["reset", "--hard", sha], &no_hooks)
                    .await?;
                current_sha = sha.clone();
                continue;
            }

            let merge_out = wt_git
                .run_raw(["merge", "--no-commit", "--no-ff", sha], &no_hooks)
                .await?;
            if merge_out.exit_code != Some(0) {
                let conflict_files = collect_conflict_files(&wt_git, &no_hooks).await;
                let _ = tmp_wt.cleanup().await;
                return Ok(AssemblyResult::Failed {
                    message: "Reviewed predecessors conflict.".to_owned(),
                    conflict_files,
                });
            }

            let tree_sha = wt_git.run_utf8(["write-tree"], &no_hooks).await?.trim().to_owned();
            let merged_sha = wt_git
                .run_utf8(
                    [
                        "commit-tree",
                        &tree_sha,
                        "-p",
                        &current_sha,
                        "-p",
                        sha,
                        "-m",
                        &format!("Assemble {base_ref}"),
                    ],
                    &no_hooks,
                )
                .await?
                .trim()
                .to_owned();
            wt_git
                .run_utf8(["reset", "--hard", &merged_sha], &no_hooks)
                .await?;
            current_sha = merged_sha;
        }

        tmp_wt.cleanup().await?;

        // Publish only the complete merged commit, never dereferencing an existing symref.
        git.run(["update-ref", "--no-deref", &base_ref, &current_sha])
            .await?;

        Ok(AssemblyResult::Ok {
            base_ref,
            commit_sha: current_sha,
        })
    }
}

async fn collect_conflict_files(wt_git: &ExecutionGit, opts: &GitRunOptions) -> Vec<String> {
    let mut conflicts = BTreeSet::new();
    if let Ok(out) = wt_git
        .run_utf8(["diff", "--name-only", "--diff-filter=U", "-z"], opts)
        .await
    {
        for path in out.split('\0').filter(|p| !p.is_empty()) {
            conflicts.insert(path.to_owned());
        }
    }
    if conflicts.is_empty()
        && let Ok(out) = wt_git.run_utf8(["ls-files", "-u", "-z"], opts).await
    {
        for entry in out.split('\0').filter(|e| !e.is_empty()) {
            if let Some((_, path)) = entry.split_once('\t')
                && !path.is_empty()
            {
                conflicts.insert(path.to_owned());
            }
        }
    }
    conflicts.into_iter().collect()
}
