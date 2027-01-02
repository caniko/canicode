#![forbid(unsafe_code)]

//! Git + native registered-worktree and workspace containment verification.
//!
//! Mirrors `apps/server/src/vcs/worktreeRemoval.ts` and `apps/server/src/workspace/KnownWorkspaces.ts`:
//! - Resolves symlinks via `fs::canonicalize` before every containment check.
//! - Rejects filesystem root `/` and relative paths.
//! - Verifies Git worktree registration structurally AND via `gix`:
//!   1. Candidate's `.git` file/dir resolves to an admin dir under `<common_dir>/worktrees/<name>`.
//!   2. `<admin_dir>/gitdir` points back to `<candidate>/.git` (comparing canonical parent
//!      directories so a copied or hard-linked `.git` file cannot spoof worktree membership).
//!   3. `gix::discover` confirms both repo root and candidate share the exact same Git common dir.

use std::fs;
use std::path::{Component, Path, PathBuf};

use thiserror::Error;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum WorktreeError {
    #[error("path `{0}` is not an existing directory")]
    NotADirectory(PathBuf),
    #[error("path `{0}` is not an admitted workspace or registered Git worktree")]
    NotAdmitted(PathBuf),
    #[error("path `{0}` is not a registered Git worktree of `{1}`: {2}")]
    NotRegisteredWorktree(PathBuf, PathBuf, String),
    #[error("filesystem root is never an admitted workspace root")]
    FilesystemRootForbidden,
}

fn is_filesystem_root(path: &Path) -> bool {
    let mut comps = path.components();
    matches!(
        (comps.next(), comps.next()),
        (Some(Component::RootDir), None) | (Some(Component::Prefix(_)), None)
    )
}

/// Checks whether canonical `candidate` is equal to or strictly inside canonical `root`.
pub fn is_within_root(candidate: &Path, root: &Path) -> bool {
    if is_filesystem_root(root) {
        return false;
    }
    candidate == root || candidate.starts_with(root)
}

/// Resolves a `.git` file (`gitdir: <path>`) relative to `dir`, or returns `<dir>/.git` if directory.
fn resolve_git_dir(dir: &Path) -> Result<PathBuf, String> {
    let dot_git = dir.join(".git");
    let meta = fs::symlink_metadata(&dot_git)
        .map_err(|_| "missing .git entry in worktree".to_owned())?;
    if meta.is_dir() {
        return fs::canonicalize(&dot_git)
            .map_err(|e| format!("failed to canonicalize .git dir: {e}"));
    }
    if !meta.is_file() {
        return Err(".git is neither a regular file nor directory".to_owned());
    }
    let content = fs::read_to_string(&dot_git)
        .map_err(|e| format!("failed to read .git file: {e}"))?;
    let first_line = content
        .lines()
        .next()
        .ok_or_else(|| "empty .git file".to_owned())?;
    let raw_target = first_line
        .strip_prefix("gitdir:")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "malformed gitdir pointer in .git file".to_owned())?;
    let target = if Path::new(raw_target).is_absolute() {
        PathBuf::from(raw_target)
    } else {
        dir.join(raw_target)
    };
    fs::canonicalize(&target).map_err(|e| format!("gitdir target does not resolve: {e}"))
}

/// Resolves the Git common dir for an admin or main `.git` directory.
fn resolve_common_dir(git_dir: &Path) -> Result<PathBuf, String> {
    let commondir_file = git_dir.join("commondir");
    if commondir_file.is_file() {
        let rel = fs::read_to_string(&commondir_file)
            .map_err(|e| format!("failed to read commondir: {e}"))?;
        let trimmed = rel.trim();
        if trimmed.is_empty() {
            return Err("empty commondir file".to_owned());
        }
        let joined = if Path::new(trimmed).is_absolute() {
            PathBuf::from(trimmed)
        } else {
            git_dir.join(trimmed)
        };
        return fs::canonicalize(&joined)
            .map_err(|e| format!("commondir target failed to resolve: {e}"));
    }
    fs::canonicalize(git_dir).map_err(|e| format!("failed to canonicalize git_dir: {e}"))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedWorktree {
    pub canonical_worktree: PathBuf,
    pub canonical_common_dir: PathBuf,
    pub is_linked_worktree: bool,
}

/// Verifies that `candidate` is either the main checkout or a Git-registered linked worktree
/// belonging to `repo_root`, checking both `gix` discovery and `.git` <-> `<common>/worktrees/<name>/gitdir`
/// bidirectional backlink verification.
pub fn verify_registered_worktree(
    repo_root: &Path,
    candidate: &Path,
) -> Result<VerifiedWorktree, WorktreeError> {
    let canonical_repo = fs::canonicalize(repo_root)
        .map_err(|_| WorktreeError::NotADirectory(repo_root.to_path_buf()))?;
    let canonical_candidate = fs::canonicalize(candidate)
        .map_err(|_| WorktreeError::NotADirectory(candidate.to_path_buf()))?;
    if !canonical_repo.is_dir() {
        return Err(WorktreeError::NotADirectory(canonical_repo));
    }
    if !canonical_candidate.is_dir() {
        return Err(WorktreeError::NotADirectory(canonical_candidate));
    }
    if is_filesystem_root(&canonical_candidate) {
        return Err(WorktreeError::FilesystemRootForbidden);
    }

    // Discover both via `gix` first to validate native Git repository metadata.
    let parent_repo = gix::discover(&canonical_repo).map_err(|e| {
        WorktreeError::NotRegisteredWorktree(
            canonical_candidate.clone(),
            canonical_repo.clone(),
            format!("parent repo discovery failed: {e}"),
        )
    })?;
    let candidate_repo = gix::discover(&canonical_candidate).map_err(|e| {
        WorktreeError::NotRegisteredWorktree(
            canonical_candidate.clone(),
            canonical_repo.clone(),
            format!("candidate repo discovery failed: {e}"),
        )
    })?;

    let parent_common = fs::canonicalize(parent_repo.common_dir()).map_err(|e| {
        WorktreeError::NotRegisteredWorktree(
            canonical_candidate.clone(),
            canonical_repo.clone(),
            format!("parent common dir invalid: {e}"),
        )
    })?;
    let candidate_common = fs::canonicalize(candidate_repo.common_dir()).map_err(|e| {
        WorktreeError::NotRegisteredWorktree(
            canonical_candidate.clone(),
            canonical_repo.clone(),
            format!("candidate common dir invalid: {e}"),
        )
    })?;

    if parent_common != candidate_common {
        return Err(WorktreeError::NotRegisteredWorktree(
            canonical_candidate,
            canonical_repo,
            "candidate belongs to a different Git repository".to_owned(),
        ));
    }

    // Main checkout case: candidate is the main worktree root itself.
    if let Some(main_workdir) = parent_repo.workdir()
        && let Ok(canon_main) = fs::canonicalize(main_workdir)
        && canon_main == canonical_candidate
    {
        return Ok(VerifiedWorktree {
            canonical_worktree: canonical_candidate,
            canonical_common_dir: parent_common,
            is_linked_worktree: false,
        });
    }

    // Linked worktree case: require `.git` file pointing to `<common_dir>/worktrees/<name>`
    // whose `<admin_dir>/gitdir` points directly back to `<canonical_candidate>/.git`.
    let admin_dir = resolve_git_dir(&canonical_candidate).map_err(|reason| {
        WorktreeError::NotRegisteredWorktree(
            canonical_candidate.clone(),
            canonical_repo.clone(),
            reason,
        )
    })?;
    let admin_common = resolve_common_dir(&admin_dir).map_err(|reason| {
        WorktreeError::NotRegisteredWorktree(
            canonical_candidate.clone(),
            canonical_repo.clone(),
            reason,
        )
    })?;
    if admin_common != parent_common {
        return Err(WorktreeError::NotRegisteredWorktree(
            canonical_candidate,
            canonical_repo,
            "worktree admin common dir mismatch".to_owned(),
        ));
    }

    let expected_worktrees_parent = fs::canonicalize(parent_common.join("worktrees")).map_err(|_| {
        WorktreeError::NotRegisteredWorktree(
            canonical_candidate.clone(),
            canonical_repo.clone(),
            "repository has no registered worktrees admin directory".to_owned(),
        )
    })?;
    if admin_dir.parent() != Some(expected_worktrees_parent.as_path()) {
        return Err(WorktreeError::NotRegisteredWorktree(
            canonical_candidate,
            canonical_repo,
            "worktree admin dir is not under <common_dir>/worktrees".to_owned(),
        ));
    }

    let backlink_raw = fs::read_to_string(admin_dir.join("gitdir")).map_err(|_| {
        WorktreeError::NotRegisteredWorktree(
            canonical_candidate.clone(),
            canonical_repo.clone(),
            "missing admin gitdir backlink".to_owned(),
        )
    })?;
    let backlink_trimmed = backlink_raw.trim();
    let backlink_path = if Path::new(backlink_trimmed).is_absolute() {
        PathBuf::from(backlink_trimmed)
    } else {
        admin_dir.join(backlink_trimmed)
    };
    if backlink_path.file_name().and_then(|n| n.to_str()) != Some(".git") {
        return Err(WorktreeError::NotRegisteredWorktree(
            canonical_candidate,
            canonical_repo,
            "admin gitdir backlink does not end in .git".to_owned(),
        ));
    }
    let backlink_parent = backlink_path
        .parent()
        .and_then(|p| fs::canonicalize(p).ok())
        .ok_or_else(|| {
            WorktreeError::NotRegisteredWorktree(
                canonical_candidate.clone(),
                canonical_repo.clone(),
                "admin gitdir backlink parent cannot be resolved".to_owned(),
            )
        })?;

    // Compare parent directories rather than `.git` file inodes so copied/hard-linked `.git` files fail.
    if backlink_parent != canonical_candidate {
        return Err(WorktreeError::NotRegisteredWorktree(
            canonical_candidate,
            canonical_repo,
            "admin gitdir backlink points to a different directory (unregistered copy)".to_owned(),
        ));
    }

    Ok(VerifiedWorktree {
        canonical_worktree: canonical_candidate,
        canonical_common_dir: parent_common,
        is_linked_worktree: true,
    })
}

/// Admits terminal working directories against registered project roots, tracked folders,
/// managed worktrees directories, and verified Git-registered worktrees.
#[derive(Clone, Debug, Default)]
pub struct WorkspaceAdmitter {
    project_roots: Vec<PathBuf>,
    tracked_folders: Vec<PathBuf>,
    managed_worktrees_dirs: Vec<PathBuf>,
}

impl WorkspaceAdmitter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add_project_root(&mut self, root: impl Into<PathBuf>) -> &mut Self {
        self.project_roots.push(root.into());
        self
    }

    pub fn add_tracked_folder(&mut self, folder: impl Into<PathBuf>) -> &mut Self {
        self.tracked_folders.push(folder.into());
        self
    }

    pub fn add_managed_worktrees_dir(&mut self, dir: impl Into<PathBuf>) -> &mut Self {
        self.managed_worktrees_dirs.push(dir.into());
        self
    }

    /// Resolves and admits `cwd` (and optional explicit `worktree_path`), returning the
    /// canonicalized directory safe to pass to `canicode_native::pty::SpawnPty`.
    pub fn admit_terminal_cwd(
        &self,
        cwd: &Path,
        worktree_path: Option<&Path>,
    ) -> Result<PathBuf, WorktreeError> {
        let target = worktree_path.unwrap_or(cwd);
        if !target.is_absolute() {
            return Err(WorktreeError::NotAdmitted(target.to_path_buf()));
        }
        let canonical = fs::canonicalize(target)
            .map_err(|_| WorktreeError::NotADirectory(target.to_path_buf()))?;
        if !canonical.is_dir() {
            return Err(WorktreeError::NotADirectory(canonical));
        }
        if is_filesystem_root(&canonical) {
            return Err(WorktreeError::FilesystemRootForbidden);
        }

        // 1. Inside a managed worktrees directory?
        for managed in &self.managed_worktrees_dirs {
            if let Ok(canon_managed) = fs::canonicalize(managed)
                && is_within_root(&canonical, &canon_managed)
            {
                return Ok(canonical);
            }
        }

        // 2. Inside a registered project root or tracked folder?
        for root in self.project_roots.iter().chain(&self.tracked_folders) {
            if let Ok(canon_root) = fs::canonicalize(root)
                && is_within_root(&canonical, &canon_root)
            {
                return Ok(canonical);
            }
        }

        // 3. A verified Git-registered worktree (or subdirectory thereof) of any registered project?
        for project_root in &self.project_roots {
            if verify_registered_worktree(project_root, &canonical).is_ok() {
                return Ok(canonical);
            }
            // Allow subdirectories inside a verified registered worktree.
            let mut ancestor = canonical.parent();
            while let Some(dir) = ancestor {
                if is_filesystem_root(dir) {
                    break;
                }
                if verify_registered_worktree(project_root, dir).is_ok() {
                    return Ok(canonical);
                }
                ancestor = dir.parent();
            }
        }

        Err(WorktreeError::NotAdmitted(canonical))
    }
}
