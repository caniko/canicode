#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};

use anyhow::{Context, Result, ensure};
use canicode_protocol::execution_plans::{RepoAccessMode, RepositoryBinding};
use canicode_protocol::primitives::is_valid_plan_thread_id;
use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use super::BaseRefAssembler;
use crate::execution_runs::git::{
    ExecutionGit, GitRunOptions, is_full_commit_sha, is_valid_ref_component, thread_segment,
};

#[derive(Debug)]
pub struct WorktreeManager {
    root: PathBuf,
}

/// These paths outlive the worker, including when its future is cancelled. Only
/// explicit cleanup removes them; dropping a handle must not discard evidence.
#[derive(Debug)]
pub struct ProvisionedNodeWorktrees {
    pub(crate) run_id: String,
    pub(crate) thread_id: String,
    attempt_dir: PathBuf,
    repos: BTreeMap<String, Checkout>,
}

// Cancellation must not kill `git worktree add` between registration and
// checkout. A detached provisioning task owns the attempt until it is claimed.
struct Unclaimed(Option<ProvisionedNodeWorktrees>);

impl Drop for Unclaimed {
    fn drop(&mut self) {
        if let Some(mut node) = self.0.take() {
            tokio::spawn(async move {
                if node.cleanup_node_worktrees().await.is_err() {
                    tracing::error!("worktree rollback failed");
                }
            });
        }
    }
}

#[derive(Debug)]
struct Checkout {
    source: ExecutionGit,
    path: PathBuf,
    base_sha: String,
    kind: CheckoutKind,
}

#[derive(Debug)]
enum CheckoutKind {
    Detached { git_file: Vec<u8>, locked: bool },
    Snapshot { source_head: String, digest: [u8; 32] },
}

pub(super) async fn validate_bindings<'a>(
    run: &str,
    thread: &str,
    bindings: &'a [RepositoryBinding],
) -> Result<BTreeMap<&'a str, &'a RepositoryBinding>> {
    ensure!(is_valid_ref_component(run) && is_valid_plan_thread_id(thread), "invalid node ID");
    let mut repos = BTreeMap::new();
    let mut common_dirs = BTreeSet::new();
    for repo in bindings {
        let id = repo.repo_id.as_str();
        ensure!(
            is_valid_ref_component(id) && repos.insert(id, repo).is_none(),
            "invalid or duplicate repository: {id}"
        );
        let git = ExecutionGit::new(&repo.workspace_root);
        let paths = git
            .run(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"])
            .await?;
        let (top, common) = paths.trim_end_matches('\n')
            .split_once('\n')
            .context("missing Git root")?;
        ensure!(fs::canonicalize(git.cwd())? == Path::new(top), "not a repository root: {id}");
        ensure!(common_dirs.insert(fs::canonicalize(common)?), "duplicate Git repository: {id}");
    }
    Ok(repos)
}

fn path_str(path: &Path) -> Result<&str> {
    path.to_str().context("non-UTF-8 worktree path")
}

fn check_directory(path: &Path) -> Result<()> {
    ensure!(
        fs::canonicalize(path)? == path && path.is_dir(),
        "unexpected worktree directory: {}", path.display()
    );
    Ok(())
}

fn no_hooks() -> GitRunOptions {
    GitRunOptions { disable_hooks: true, ..Default::default() }
}

async fn registered_worktrees(git: &ExecutionGit) -> Result<Vec<PathBuf>> {
    let list = git.run(["worktree", "list", "--porcelain", "-z"]).await?;
    Ok(list.split('\0')
        .filter_map(|field| field.strip_prefix("worktree ").map(PathBuf::from))
        .collect())
}

impl WorktreeManager {
    pub fn new(worktree_root: impl Into<PathBuf>) -> Self {
        Self { root: worktree_root.into() }
    }

    async fn reserve_attempt(
        &self,
        run: &str,
        thread: &str,
        attempt: u32,
        repos: &[RepositoryBinding],
    ) -> Result<PathBuf> {
        ensure!(!self.root.components().any(|c| c == Component::ParentDir), "invalid worktree root");
        let root = std::path::absolute(&self.root)?;
        let parent = root.ancestors().find(|p| p.exists()).context("missing worktree parent")?;
        let root = fs::canonicalize(parent)?.join(root.strip_prefix(parent)?);
        let run_dir = root.join(run);
        let node_dir = run_dir.join(thread_segment(thread).as_ref());
        let dir = node_dir.join(format!("attempt-{attempt}"));
        for repo in repos {
            // A binding may itself be a linked worktree, not the primary.
            let git = ExecutionGit::new(&repo.workspace_root);
            for checkout in registered_worktrees(&git).await? {
                if checkout.try_exists()? {
                    ensure!(
                        !dir.starts_with(fs::canonicalize(checkout)?),
                        "worktrees must be outside existing checkouts"
                    );
                }
            }
        }
        fs::create_dir_all(&root)?;
        for p in [run_dir, node_dir] {
            match fs::create_dir(&p) {
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => check_directory(&p)?,
                result => result?,
            }
        }
        fs::create_dir(&dir)?;
        Ok(dir)
    }

    pub async fn provision_node_worktrees(
        &self,
        run_id: &str,
        thread_id: &str,
        attempt: u32,
        repo_bindings: &[RepositoryBinding],
        assembled_base_shas: &BTreeMap<String, String>,
    ) -> Result<ProvisionedNodeWorktrees> {
        let bindings = validate_bindings(run_id, thread_id, repo_bindings).await?;
        let node = ProvisionedNodeWorktrees {
            run_id: run_id.to_owned(),
            thread_id: thread_id.to_owned(),
            attempt_dir: self.reserve_attempt(run_id, thread_id, attempt, repo_bindings).await?,
            repos: BTreeMap::new(),
        };
        let targets: Vec<_> = bindings.into_iter()
            .map(|(id, repo)| (repo.clone(), assembled_base_shas.get(id).cloned()))
            .collect();
        let mut ready = tokio::spawn(node.provision(targets)).await??;
        ready.0.take().context("missing provisioned worktrees")
    }
}

impl ProvisionedNodeWorktrees {
    async fn provision(
        mut self,
        targets: Vec<(RepositoryBinding, Option<String>)>,
    ) -> Result<Unclaimed> {
        for (repo, base) in targets {
            let path = self.attempt_dir.join(&repo.repo_id);
            if let Err(error) = self.add(&repo, path, base.as_deref()).await {
                self.cleanup_node_worktrees()
                    .await
                    .with_context(|| format!("rollback after provisioning {}: {error:#}", repo.repo_id))?;
                return Err(error.context(format!("provisioning {}", repo.repo_id)));
            }
        }
        Ok(Unclaimed(Some(self)))
    }

    pub fn path(&self, repo_id: &str) -> Option<&Path> {
        self.repos.get(repo_id).map(|r| r.path.as_path())
    }

    pub(crate) fn writable(&self) -> impl Iterator<Item = (&str, &Path, &str)> {
        self.repos.iter().filter_map(|(id, r)| {
            matches!(r.kind, CheckoutKind::Detached { .. })
                .then_some((id.as_str(), r.path.as_path(), r.base_sha.as_str()))
        })
    }

    async fn add(&mut self, repo: &RepositoryBinding, path: PathBuf, base: Option<&str>) -> Result<()> {
        let source = ExecutionGit::new(fs::canonicalize(&repo.workspace_root)?);
        let base_sha = match (base, repo.access) {
            (Some(sha), _) => {
                ensure!(is_full_commit_sha(sha), "expected a full base SHA");
                let resolved = BaseRefAssembler::resolve_root_sha(source.cwd(), sha).await?;
                ensure!(resolved.as_ref() == sha, "not an exact commit SHA");
                sha.to_owned()
            }
            (None, RepoAccessMode::ReadWrite) => anyhow::bail!("missing assembled base SHA"),
            (None, RepoAccessMode::ReadOnly) => BaseRefAssembler::resolve_root_sha(
                source.cwd(), repo.base_revision.as_deref().unwrap_or("HEAD"),
            ).await?.to_string(),
        };
        let kind = match repo.access {
            RepoAccessMode::ReadWrite => {
                let target = path_str(&path)?;
                source.run_utf8(
                    ["worktree", "add", "--detach", "--", target, &base_sha],
                    &no_hooks(),
                ).await?;
                let identity = async {
                    check_directory(&path)?;
                    let head = ExecutionGit::new(&path).run(["rev-parse", "--verify", "HEAD"]).await?;
                    ensure!(head.trim() == base_sha, "checkout does not match assembled base");
                    Ok::<_, anyhow::Error>(fs::read(path.join(".git"))?)
                }.await;
                let git_file = match identity {
                    Ok(file) => file,
                    Err(error) => {
                        remove_worktree(&source, target).await?;
                        return Err(error);
                    }
                };
                CheckoutKind::Detached { git_file, locked: false }
            }
            RepoAccessMode::ReadOnly => {
                let source_head = clean_head(&source).await?;
                let digest = export_snapshot(&source, &base_sha, &path).await?;
                CheckoutKind::Snapshot { source_head, digest }
            }
        };
        self.repos.insert(repo.repo_id.clone(), Checkout { source, path, base_sha, kind });
        Ok(())
    }

    /// Check the source as well as the exported files. The latter have no Git
    /// metadata or shared object database for a worker to write through.
    pub async fn verify_read_only(&self) -> Result<()> {
        check_directory(&self.attempt_dir)?;
        for (id, repo) in &self.repos {
            check_directory(&repo.path)?;
            match &repo.kind {
                CheckoutKind::Detached { git_file, .. } => {
                    let file = repo.path.join(".git");
                    let meta = fs::symlink_metadata(&file)?;
                    ensure!(
                        meta.is_file() && meta.len() == git_file.len() as u64
                            && fs::read(file)? == *git_file,
                        "worktree identity changed: {id}"
                    );
                }
                CheckoutKind::Snapshot { source_head, digest } => {
                    let head = clean_head(&repo.source)
                        .await
                        .with_context(|| format!("read-only repository: {id}"))?;
                    ensure!(
                        head == *source_head && snapshot_digest(&repo.path, false).await? == *digest,
                        "read-only repository changed: {id}"
                    );
                }
            }
        }
        Ok(())
    }

    pub async fn preserve_on_failure(&mut self) -> Result<()> {
        for repo in self.repos.values_mut() {
            if let CheckoutKind::Detached { locked, .. } = &mut repo.kind && !*locked {
                check_directory(&repo.path)?;
                repo.source.run([
                    "worktree", "lock", "--reason", "interrupted execution", "--",
                    path_str(&repo.path)?,
                ]).await?;
                *locked = true;
            }
        }
        Ok(())
    }

    pub async fn cleanup_node_worktrees(&mut self) -> Result<()> {
        let mut failure = None;
        for repo in self.repos.values_mut() {
            if let Err(error) = repo.remove().await {
                failure.get_or_insert(error);
            }
        }
        if let Some(error) = failure {
            return Err(error);
        }
        self.repos.clear();
        if self.attempt_dir.try_exists()? {
            check_directory(&self.attempt_dir)?;
            fs::remove_dir(&self.attempt_dir)?;
        }
        Ok(())
    }
}

impl Checkout {
    async fn remove(&mut self) -> Result<()> {
        let present = self.path.try_exists()?;
        if present {
            check_directory(&self.path)?;
        }
        match &mut self.kind {
            CheckoutKind::Detached { locked, .. } => {
                if !present && !registered_worktrees(&self.source).await?.contains(&self.path) {
                    return Ok(());
                }
                let path = path_str(&self.path)?;
                if *locked {
                    self.source.run(["worktree", "unlock", "--", path]).await?;
                    *locked = false;
                }
                remove_worktree(&self.source, path).await?;
            }
            CheckoutKind::Snapshot { .. } if present => remove_snapshot(&self.path)?,
            CheckoutKind::Snapshot { .. } => {}
        }
        Ok(())
    }
}

async fn remove_worktree(source: &ExecutionGit, path: &str) -> Result<()> {
    source.run_utf8(["worktree", "remove", "--force", "--", path], &no_hooks()).await?;
    Ok(())
}

async fn clean_head(git: &ExecutionGit) -> Result<String> {
    let status = git.run([
        "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored",
        "--ignore-submodules=none",
    ]).await?;
    let entries = git.run(["ls-files", "-v", "-z"]).await?;
    ensure!(status.is_empty() && entries.split_terminator('\0').all(|e| e.starts_with("H ")),
        "dirty or hidden paths in read-only checkout");
    Ok(git.run(["rev-parse", "--verify", "HEAD"]).await?)
}

async fn export_snapshot(git: &ExecutionGit, sha: &str, path: &Path) -> Result<[u8; 32]> {
    let tmp = tempfile::tempdir()?;
    let mut opts = no_hooks();
    opts.env_overrides.insert("GIT_INDEX_FILE".into(), path_str(&tmp.path().join("index"))?.to_owned());
    git.run_utf8(["read-tree", "--no-sparse-checkout", sha], &opts).await?;
    let entries = git.run_utf8(["ls-files", "--stage", "-z"], &opts).await?;
    ensure!(entries.split_terminator('\0').all(|e| e.starts_with("100")), "non-file in read-only tree");
    let staging = tempfile::tempdir_in(path.parent().context("missing attempt directory")?)?;
    let prefix = format!("--prefix={}/", path_str(staging.path())?);
    git.run_utf8(["checkout-index", "--all", &prefix], &opts).await?;
    let result = async {
        let digest = snapshot_digest(staging.path(), true).await?;
        fs::rename(staging.path(), path)?;
        Ok(digest)
    }.await;
    if result.is_err() {
        remove_snapshot(staging.path())?;
    }
    result
}

// Permissions deter accidental writes. Rehash actual bytes (including ignored
// files) because the same OS user can restore permissions or replace a file.
async fn snapshot_digest(root: &Path, seal: bool) -> Result<[u8; 32]> {
    let root = root.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut hash = Sha256::new();
        for entry in WalkDir::new(&root).follow_root_links(false).sort_by_file_name() {
            let entry = entry?;
            let path = entry.path();
            let metadata = entry.metadata()?;
            ensure!(metadata.is_dir() || metadata.is_file(), "unexpected snapshot entry");
            let mut permissions = metadata.permissions();
            if seal {
                permissions.set_readonly(true);
                fs::set_permissions(path, permissions.clone())?;
            } else {
                ensure!(permissions.readonly(), "snapshot made writable");
            }
            hash.update(path_str(path.strip_prefix(&root)?)?);
            hash.update([0, u8::from(metadata.is_file())]);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                hash.update(permissions.mode().to_be_bytes());
            }
            if metadata.is_file() {
                hash.update(metadata.len().to_be_bytes());
                std::io::copy(&mut fs::File::open(path)?, &mut hash)?;
            }
        }
        Ok(hash.finalize().into())
    }).await?
}

fn remove_snapshot(root: &Path) -> Result<()> {
    for entry in WalkDir::new(root).follow_root_links(false) {
        let entry = entry?;
        #[cfg(unix)]
        if entry.file_type().is_dir() {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(entry.path(), fs::Permissions::from_mode(0o700))?;
        }
        #[cfg(windows)]
        if !entry.file_type().is_symlink() {
            let mut permissions = entry.metadata()?.permissions();
            permissions.set_readonly(false);
            fs::set_permissions(entry.path(), permissions)?;
        }
    }
    fs::remove_dir_all(root)?;
    Ok(())
}

#[cfg(test)]
#[path = "worktree_manager_tests.rs"]
mod tests;
