#![forbid(unsafe_code)]

//! Checkpoint capture, nested-scope exclusion, rollback safety, and stale ref cleanup.
//!
//! Uses a pluggable `CheckpointBackend` (with a native `GitCheckpointBackend` backed by
//! `git` plumbing under `refs/t3/orchestration-v2/checkpoints/...`) so tests and runtime
//! share identical safety invariants.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use canicode_protocol::primitives::{CheckpointId, CheckpointScopeId, IsoDateTime, NodeId, RunId, ThreadId};
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const CHECKPOINT_REFS_PREFIX: &str = "refs/t3/orchestration-v2/checkpoints";

#[derive(Debug, Error)]
pub enum CheckpointError {
    #[error("checkpoint not found: {0}")]
    NotFound(String),
    #[error("checkpoint rollback unsafe: {0}")]
    RollbackUnsafe(String),
    #[error("checkpoint capture failed: {0}")]
    CaptureFailed(String),
    #[error("checkpoint restore failed: {0}")]
    RestoreFailed(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointScopeDescriptor {
    pub id: CheckpointScopeId,
    pub thread_id: ThreadId,
    pub cwd: PathBuf,
    pub parent_scope_id: Option<CheckpointScopeId>,
    pub kind: String,
    pub ordinal_within_parent: u64,
    pub advances_app_run_count: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedCheckpoint {
    pub id: CheckpointId,
    pub thread_id: ThreadId,
    pub scope_id: CheckpointScopeId,
    pub run_id: Option<RunId>,
    pub node_id: NodeId,
    pub parent_checkpoint_id: Option<CheckpointId>,
    pub ordinal_within_scope: u64,
    pub app_run_ordinal: Option<u64>,
    pub git_ref: String,
    pub tree_oid: String,
    pub captured_at: IsoDateTime,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RollbackSafetyCheck {
    pub restore_files: bool,
    pub has_unsettled_capture: bool,
    pub has_dirty_workspace: bool,
    pub force: bool,
}

/// Computes, for each checkpoint scope, the relative `/`-separated paths of nested child scopes
/// inside its directory so outer scopes do not double-record inner clones as gitlinks.
pub fn nested_scope_paths(
    scopes: &[CheckpointScopeDescriptor],
) -> BTreeMap<CheckpointScopeId, Vec<String>> {
    let resolved: Vec<(CheckpointScopeId, PathBuf)> = scopes
        .iter()
        .map(|s| {
            let real = fs::canonicalize(&s.cwd).unwrap_or_else(|_| s.cwd.clone());
            (s.id.clone(), real)
        })
        .collect();

    let mut result: BTreeMap<CheckpointScopeId, Vec<String>> = BTreeMap::new();
    for (outer_id, outer_path) in &resolved {
        let mut nested = Vec::new();
        for (inner_id, inner_path) in &resolved {
            if inner_id == outer_id {
                continue;
            }
            if let Ok(rel) = inner_path.strip_prefix(outer_path)
                && !rel.as_os_str().is_empty()
            {
                let posix = rel
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                nested.push(posix);
            }
        }
        nested.sort();
        nested.dedup();
        result.insert(outer_id.clone(), nested);
    }
    result
}

/// Deterministic checkpoint ref name under `refs/t3/orchestration-v2/checkpoints/<thread>/<scope>/<cp>`.
pub fn checkpoint_ref_name(
    thread_id: &ThreadId,
    scope_id: &CheckpointScopeId,
    checkpoint_id: &CheckpointId,
) -> String {
    let sanitize = |s: &str| -> String {
        s.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                    c
                } else {
                    '_'
                }
            })
            .collect()
    };
    format!(
        "{CHECKPOINT_REFS_PREFIX}/{}/{}/{}",
        sanitize(thread_id.as_str()),
        sanitize(scope_id.as_str()),
        sanitize(checkpoint_id.as_str()),
    )
}

/// Pure rollback safety verification mirroring `CheckpointRestoreSafety.ts`.
pub fn validate_rollback_safety(check: &RollbackSafetyCheck) -> Result<(), CheckpointError> {
    if check.restore_files && check.has_unsettled_capture {
        return Err(CheckpointError::RollbackUnsafe(
            "cannot restore files while a checkpoint capture is still unsettled".to_owned(),
        ));
    }
    if check.restore_files && check.has_dirty_workspace && !check.force {
        return Err(CheckpointError::RollbackUnsafe(
            "workspace has uncommitted changes; pass force=true or use conversation-only rollback"
                .to_owned(),
        ));
    }
    Ok(())
}

#[async_trait]
pub trait CheckpointBackend: Send + Sync {
    async fn capture_ref(
        &self,
        cwd: &Path,
        ref_name: &str,
        excluded_nested_paths: &[String],
    ) -> Result<String, CheckpointError>;

    async fn restore_ref(&self, cwd: &Path, ref_name: &str) -> Result<(), CheckpointError>;

    async fn delete_refs(&self, cwd: &Path, ref_names: &[String]) -> Result<usize, CheckpointError>;

    async fn is_workspace_dirty(&self, cwd: &Path) -> Result<bool, CheckpointError>;
}

/// Git-based checkpoint backend using isolated temporary index files (never mutates the user's index).
#[derive(Clone, Default)]
pub struct GitCheckpointBackend;

#[async_trait]
impl CheckpointBackend for GitCheckpointBackend {
    async fn capture_ref(
        &self,
        cwd: &Path,
        ref_name: &str,
        excluded_nested_paths: &[String],
    ) -> Result<String, CheckpointError> {
        let cwd = cwd.to_path_buf();
        let ref_name = ref_name.to_owned();
        let excluded = excluded_nested_paths.to_vec();
        tokio::task::spawn_blocking(move || -> Result<String, CheckpointError> {
            let tmp_dir = tempfile::tempdir()?;
            let temp_index = tmp_dir.path().join("checkpoint.index");
            let mut add = std::process::Command::new("git");
            add.current_dir(&cwd)
                .env("GIT_INDEX_FILE", &temp_index)
                .args(["add", "-A", "--", "."]);
            for nested in &excluded {
                add.arg(format!(":(exclude){nested}"));
            }
            let status = add.status()?;
            if !status.success() {
                return Err(CheckpointError::CaptureFailed(format!(
                    "git add failed with status {status}"
                )));
            }
            let write_tree = std::process::Command::new("git")
                .current_dir(&cwd)
                .env("GIT_INDEX_FILE", &temp_index)
                .arg("write-tree")
                .output()?;
            if !write_tree.status.success() {
                return Err(CheckpointError::CaptureFailed(
                    String::from_utf8_lossy(&write_tree.stderr).into_owned(),
                ));
            }
            let tree_oid = String::from_utf8_lossy(&write_tree.stdout).trim().to_owned();
            let commit_tree = std::process::Command::new("git")
                .current_dir(&cwd)
                .env("GIT_AUTHOR_NAME", "Canicode Checkpoint")
                .env("GIT_AUTHOR_EMAIL", "checkpoint@canicode.local")
                .env("GIT_COMMITTER_NAME", "Canicode Checkpoint")
                .env("GIT_COMMITTER_EMAIL", "checkpoint@canicode.local")
                .args(["commit-tree", &tree_oid, "-m", "canicode checkpoint"])
                .output()?;
            if !commit_tree.status.success() {
                return Err(CheckpointError::CaptureFailed(
                    String::from_utf8_lossy(&commit_tree.stderr).into_owned(),
                ));
            }
            let commit_oid = String::from_utf8_lossy(&commit_tree.stdout).trim().to_owned();
            let update_ref = std::process::Command::new("git")
                .current_dir(&cwd)
                .args(["update-ref", &ref_name, &commit_oid])
                .status()?;
            if !update_ref.success() {
                return Err(CheckpointError::CaptureFailed(format!(
                    "git update-ref failed with status {update_ref}"
                )));
            }
            Ok(tree_oid)
        })
        .await
        .map_err(|e| CheckpointError::CaptureFailed(e.to_string()))?
    }

    async fn restore_ref(&self, cwd: &Path, ref_name: &str) -> Result<(), CheckpointError> {
        let cwd = cwd.to_path_buf();
        let ref_name = ref_name.to_owned();
        tokio::task::spawn_blocking(move || -> Result<(), CheckpointError> {
            let status = std::process::Command::new("git")
                .current_dir(&cwd)
                .args(["checkout", &ref_name, "--", "."])
                .status()?;
            if !status.success() {
                return Err(CheckpointError::RestoreFailed(format!(
                    "git checkout failed with status {status}"
                )));
            }
            Ok(())
        })
        .await
        .map_err(|e| CheckpointError::RestoreFailed(e.to_string()))?
    }

    async fn delete_refs(&self, cwd: &Path, ref_names: &[String]) -> Result<usize, CheckpointError> {
        let cwd = cwd.to_path_buf();
        let refs = ref_names.to_vec();
        tokio::task::spawn_blocking(move || -> Result<usize, CheckpointError> {
            let mut deleted = 0usize;
            for r in refs {
                let status = std::process::Command::new("git")
                    .current_dir(&cwd)
                    .args(["update-ref", "-d", &r])
                    .status()?;
                if status.success() {
                    deleted += 1;
                }
            }
            Ok(deleted)
        })
        .await
        .map_err(|e| CheckpointError::RestoreFailed(e.to_string()))?
    }

    async fn is_workspace_dirty(&self, cwd: &Path) -> Result<bool, CheckpointError> {
        let cwd = cwd.to_path_buf();
        tokio::task::spawn_blocking(move || -> Result<bool, CheckpointError> {
            let output = std::process::Command::new("git")
                .current_dir(&cwd)
                .args(["status", "--porcelain"])
                .output()?;
            Ok(!output.stdout.is_empty())
        })
        .await
        .map_err(|e| CheckpointError::RestoreFailed(e.to_string()))?
    }
}

#[derive(Clone)]
pub struct CheckpointService {
    backend: Arc<dyn CheckpointBackend>,
}

impl CheckpointService {
    pub fn new(backend: Arc<dyn CheckpointBackend>) -> Self {
        Self { backend }
    }

    pub fn git() -> Self {
        Self::new(Arc::new(GitCheckpointBackend))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn capture(
        &self,
        scope: &CheckpointScopeDescriptor,
        all_scopes: &[CheckpointScopeDescriptor],
        checkpoint_id: CheckpointId,
        run_id: Option<RunId>,
        node_id: NodeId,
        parent_checkpoint_id: Option<CheckpointId>,
        ordinal_within_scope: u64,
        app_run_ordinal: Option<u64>,
        captured_at: IsoDateTime,
    ) -> Result<CapturedCheckpoint, CheckpointError> {
        let nested_map = nested_scope_paths(all_scopes);
        let excluded = nested_map.get(&scope.id).cloned().unwrap_or_default();
        let git_ref = checkpoint_ref_name(&scope.thread_id, &scope.id, &checkpoint_id);
        let tree_oid = self
            .backend
            .capture_ref(&scope.cwd, &git_ref, &excluded)
            .await?;
        Ok(CapturedCheckpoint {
            id: checkpoint_id,
            thread_id: scope.thread_id.clone(),
            scope_id: scope.id.clone(),
            run_id,
            node_id,
            parent_checkpoint_id,
            ordinal_within_scope,
            app_run_ordinal,
            git_ref,
            tree_oid,
            captured_at,
        })
    }

    pub async fn rollback(
        &self,
        scope: &CheckpointScopeDescriptor,
        checkpoint: &CapturedCheckpoint,
        restore_files: bool,
        has_unsettled_capture: bool,
        force: bool,
    ) -> Result<(), CheckpointError> {
        let dirty = if restore_files {
            self.backend.is_workspace_dirty(&scope.cwd).await?
        } else {
            false
        };
        validate_rollback_safety(&RollbackSafetyCheck {
            restore_files,
            has_unsettled_capture,
            has_dirty_workspace: dirty,
            force,
        })?;
        if restore_files {
            self.backend
                .restore_ref(&scope.cwd, &checkpoint.git_ref)
                .await?;
        }
        Ok(())
    }

    pub async fn delete_stale_refs(
        &self,
        cwd: &Path,
        ref_names: &[String],
    ) -> Result<usize, CheckpointError> {
        self.backend.delete_refs(cwd, ref_names).await
    }
}
