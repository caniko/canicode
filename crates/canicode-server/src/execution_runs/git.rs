#![forbid(unsafe_code)]

//! Isolated Git subprocess execution, RAII temporary worktrees, and signed/hooked private-ref
//! commits with post-commit revalidation for `execution_runs`.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use canicode_protocol::primitives::is_valid_plan_thread_id;
use tempfile::TempDir;
use thiserror::Error;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::execution_runs::owned_diff_verifier::{
    OwnedDiffInput, OwnedDiffOutput, OwnedDiffVerifier,
};

/// Default stdout limit (8 MiB) for general Git operations.
pub const DEFAULT_GIT_MAX_BYTES: usize = 8 * 1024 * 1024;

/// Strict 1 MiB ceiling on verified review diffs and applied patches.
pub const MAX_DIFF_BYTES: usize = 1024 * 1024;

/// Default per-command Git timeout.
pub const DEFAULT_GIT_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Error)]
pub enum ExecutionGitError {
    #[error("git output exceeded {max_bytes} byte limit")]
    OutputTooLarge { max_bytes: usize },
    #[error("git output is not valid UTF-8")]
    InvalidUtf8,
    #[error("git command timed out")]
    Timeout,
    #[error("git command failed with exit code {code:?}")]
    Failed { code: Option<i32>, stderr: String },
    #[error("io error spawning git: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Error)]
pub enum PrivateRefCommitError {
    #[error("invalid argument: {0}")]
    Invalid(String),
    #[error("patch exceeds 1 MiB review/apply limit ({bytes} bytes > {MAX_DIFF_BYTES})")]
    PatchTooLarge { bytes: usize },
    #[error("git error: {0}")]
    Git(#[from] ExecutionGitError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("post-commit revalidation failed: {0}")]
    RevalidationFailed(String),
    #[error("commit signature verification failed: {0}")]
    SignatureVerificationFailed(String),
}

/// Validates a full lowercase 40-hex (SHA-1) or 64-hex (SHA-256) Git commit SHA.
pub fn is_full_commit_sha(value: &str) -> bool {
    (value.len() == 40 || value.len() == 64)
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Validates a single ref component (`runId` or repository ID) matching `^[\w-]+(?:\.[\w-]+)*$`
/// and forbidding `.lock` suffixes.
pub fn is_valid_ref_component(value: &str) -> bool {
    if value.is_empty() || value.ends_with(".lock") {
        return false;
    }
    let mut prev_dot = true;
    for b in value.bytes() {
        if b == b'.' {
            if prev_dot {
                return false;
            }
            prev_dot = true;
        } else if b.is_ascii_alphanumeric() || b == b'_' || b == b'-' {
            prev_dot = false;
        } else {
            return false;
        }
    }
    !prev_dot
}

/// Validated IDs cannot start with `_`. Wrap Git lock names, ref subdirectories
/// and Windows device names without changing the wire ID or aliasing another ID.
pub(super) fn thread_segment(id: &str) -> Cow<'_, str> {
    let stem = id.split('.').next().unwrap_or_default();
    let device = ["con", "prn", "aux", "nul"].iter().any(|s| stem.eq_ignore_ascii_case(s))
        || (stem.len() == 4
            && matches!(stem.as_bytes()[3], b'1'..=b'9')
            && (stem[..3].eq_ignore_ascii_case("com") || stem[..3].eq_ignore_ascii_case("lpt")));
    if device
        || id.ends_with('.')
        || id.rsplit_once('.').is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("lock"))
        || ["base", "candidate", "passed"].iter().any(|s| id.eq_ignore_ascii_case(s))
    {
        Cow::Owned(format!("_{id}_"))
    } else {
        Cow::Borrowed(id)
    }
}

#[derive(Clone, Debug)]
pub struct GitRunOptions {
    pub env_overrides: BTreeMap<String, String>,
    pub max_bytes: usize,
    pub timeout: Duration,
    pub disable_hooks: bool,
}

impl Default for GitRunOptions {
    fn default() -> Self {
        Self {
            env_overrides: BTreeMap::new(),
            max_bytes: DEFAULT_GIT_MAX_BYTES,
            timeout: DEFAULT_GIT_TIMEOUT,
            disable_hooks: false,
        }
    }
}

#[derive(Clone, Debug)]
pub struct GitCommandOutput {
    pub exit_code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: String,
}

/// Safe Git runner stripping inherited `GIT_*` env vars except `GIT_AUTHOR_*` and `GIT_COMMITTER_*`.
#[derive(Clone, Debug)]
pub struct ExecutionGit {
    cwd: PathBuf,
}

impl ExecutionGit {
    pub fn new(cwd: impl Into<PathBuf>) -> Self {
        Self { cwd: cwd.into() }
    }

    pub fn cwd(&self) -> &Path {
        &self.cwd
    }

    fn sanitized_env(overrides: &BTreeMap<String, String>) -> BTreeMap<String, String> {
        let mut env: BTreeMap<String, String> = std::env::vars()
            .filter(|(k, _)| {
                let upper = k.to_ascii_uppercase();
                !upper.starts_with("GIT_")
                    || upper.starts_with("GIT_AUTHOR_")
                    || upper.starts_with("GIT_COMMITTER_")
            })
            .collect();
        for (k, v) in overrides {
            env.insert(k.clone(), v.clone());
        }
        env
    }

    /// Executes `git` and returns raw output + exit code without treating non-zero exit as error.
    pub async fn run_raw<I, S>(
        &self,
        args: I,
        options: &GitRunOptions,
    ) -> Result<GitCommandOutput, ExecutionGitError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<std::ffi::OsStr>,
    {
        let mut cmd = Command::new("git");
        cmd.current_dir(&self.cwd)
            .kill_on_drop(true)
            .env_clear()
            .envs(Self::sanitized_env(&options.env_overrides))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .arg("--no-optional-locks")
            .arg("--no-replace-objects")
            .arg("--literal-pathspecs")
            .args(["-c", "core.fsmonitor=false"])
            .args(["-c", "core.untrackedCache=false"])
            .args(["-c", "core.splitIndex=false"]);
        if options.disable_hooks {
            cmd.args(["-c", "core.hooksPath=/dev/null"]);
        }
        cmd.args(args);

        let mut child = cmd.spawn()?;
        let mut stdout_pipe = child.stdout.take().expect("stdout piped");
        let mut stderr_pipe = child.stderr.take().expect("stderr piped");
        let max_bytes = options.max_bytes;

        let read_fut = async {
            let stdout_task = async {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 8192];
                loop {
                    let n = stdout_pipe.read(&mut chunk).await?;
                    if n == 0 {
                        break;
                    }
                    if buf.len().saturating_add(n) > max_bytes {
                        return Err(ExecutionGitError::OutputTooLarge { max_bytes });
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                Ok::<Vec<u8>, ExecutionGitError>(buf)
            };
            let stderr_task = async {
                const STDERR_CAPTURE_LIMIT: usize = 64 * 1024;
                let mut err_buf = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let n = stderr_pipe.read(&mut chunk).await?;
                    if n == 0 {
                        break;
                    }
                    if err_buf.len() < STDERR_CAPTURE_LIMIT {
                        let take = n.min(STDERR_CAPTURE_LIMIT - err_buf.len());
                        err_buf.extend_from_slice(&chunk[..take]);
                    }
                }
                Ok::<String, ExecutionGitError>(String::from_utf8_lossy(&err_buf).into_owned())
            };
            let (stdout, stderr) = match tokio::try_join!(stdout_task, stderr_task) {
                Ok(output) => output,
                Err(err) => {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    return Err(err);
                }
            };
            let status = child.wait().await?;
            Ok(GitCommandOutput {
                exit_code: status.code(),
                stdout,
                stderr,
            })
        };

        match tokio::time::timeout(options.timeout, read_fut).await {
            Ok(res) => res,
            Err(_) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                Err(ExecutionGitError::Timeout)
            }
        }
    }

    pub async fn run_utf8<I, S>(
        &self,
        args: I,
        options: &GitRunOptions,
    ) -> Result<String, ExecutionGitError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<std::ffi::OsStr>,
    {
        let out = self.run_raw(args, options).await?;
        if out.exit_code != Some(0) {
            return Err(ExecutionGitError::Failed {
                code: out.exit_code,
                stderr: out.stderr,
            });
        }
        String::from_utf8(out.stdout).map_err(|_| ExecutionGitError::InvalidUtf8)
    }

    pub async fn run<I, S>(&self, args: I) -> Result<String, ExecutionGitError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<std::ffi::OsStr>,
    {
        self.run_utf8(args, &GitRunOptions::default()).await
    }
}

/// Isolated detached temporary Git worktree with guaranteed cleanup (both async and `Drop`).
pub struct IsolatedTempWorktree {
    repo_root: PathBuf,
    temp_dir: TempDir,
    worktree_path: PathBuf,
    cleaned: bool,
}

impl IsolatedTempWorktree {
    pub async fn create(
        repo_root: &Path,
        commit_sha: &str,
        prefix: &str,
        disable_hooks: bool,
    ) -> Result<Self, ExecutionGitError> {
        let temp_dir = tempfile::Builder::new().prefix(prefix).tempdir()?;
        let worktree_path = temp_dir.path().join("wt");
        let git = ExecutionGit::new(repo_root);
        let opts = GitRunOptions {
            disable_hooks,
            ..GitRunOptions::default()
        };
        let wt_str = worktree_path.to_string_lossy().into_owned();
        git.run_utf8(["worktree", "add", "--detach", &wt_str, commit_sha], &opts)
            .await?;
        Ok(Self {
            repo_root: repo_root.to_path_buf(),
            temp_dir,
            worktree_path,
            cleaned: false,
        })
    }

    pub fn path(&self) -> &Path {
        &self.worktree_path
    }

    pub fn staging_dir(&self) -> &Path {
        self.temp_dir.path()
    }

    pub async fn cleanup(mut self) -> Result<(), ExecutionGitError> {
        self.cleaned = true;
        let git = ExecutionGit::new(&self.repo_root);
        let opts = GitRunOptions {
            disable_hooks: true,
            ..GitRunOptions::default()
        };
        let wt_str = self.worktree_path.to_string_lossy().into_owned();
        let _ = git.run_raw(["worktree", "remove", "--force", &wt_str], &opts).await;
        let _ = git.run_raw(["worktree", "prune"], &opts).await;
        drop(self);
        Ok(())
    }
}

impl Drop for IsolatedTempWorktree {
    fn drop(&mut self) {
        if !self.cleaned {
            let wt_str = self.worktree_path.to_string_lossy().into_owned();
            let _ = std::process::Command::new("git")
                .current_dir(&self.repo_root)
                .args([
                    "--no-optional-locks",
                    "-c",
                    "core.hooksPath=/dev/null",
                    "worktree",
                    "remove",
                    "--force",
                    &wt_str,
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            let _ = std::process::Command::new("git")
                .current_dir(&self.repo_root)
                .args(["--no-optional-locks", "worktree", "prune"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
}

#[derive(Clone, Debug)]
pub struct PrivateRefCommitInput<'a> {
    pub worktree_path: &'a Path,
    pub base_sha: &'a str,
    pub head_sha: &'a str,
    pub owned_files: &'a [String],
    pub verified_patch: &'a str,
    pub has_dirty_changes: bool,
    pub run_id: &'a str,
    pub plan_thread_id: &'a str,
    pub commit_message: &'a str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PrivateRefCommitResult {
    pub private_ref: String,
    pub commit_sha: String,
    pub diff_text: String,
    pub changed_files: Vec<String>,
}

/// Commits verified worker changes onto `refs/canicode/exec-runs/<runId>/passed/<planThreadId>`
/// inside an isolated temporary worktree using configured Git identity, signing (`commit.gpgsign`),
/// and Git hooks (NEVER `--no-verify`, NEVER `-c user.*`, NEVER `--no-gpg-sign`), then
/// revalidates the resulting commit with [`OwnedDiffVerifier`] before publishing the ref.
pub async fn commit_verified_changes_to_private_ref(
    input: PrivateRefCommitInput<'_>,
) -> Result<PrivateRefCommitResult, PrivateRefCommitError> {
    commit_verified_changes_to_scoped_ref(input, "passed").await
}

pub async fn commit_verified_changes_to_candidate_ref(
    input: PrivateRefCommitInput<'_>,
) -> Result<PrivateRefCommitResult, PrivateRefCommitError> {
    commit_verified_changes_to_scoped_ref(input, "candidate").await
}

async fn commit_verified_changes_to_scoped_ref(
    input: PrivateRefCommitInput<'_>,
    stage: &str,
) -> Result<PrivateRefCommitResult, PrivateRefCommitError> {
    if !is_full_commit_sha(input.base_sha) || !is_full_commit_sha(input.head_sha) {
        return Err(PrivateRefCommitError::Invalid(
            "expected full base_sha and head_sha commit SHAs".to_owned(),
        ));
    }
    if !is_valid_ref_component(input.run_id) || !is_valid_plan_thread_id(input.plan_thread_id) {
        return Err(PrivateRefCommitError::Invalid(
            "invalid run_id or plan_thread_id ref component".to_owned(),
        ));
    }
    // Reject oversized patches BEFORE applying.
    if input.verified_patch.len() > MAX_DIFF_BYTES {
        return Err(PrivateRefCommitError::PatchTooLarge {
            bytes: input.verified_patch.len(),
        });
    }

    let git = ExecutionGit::new(input.worktree_path);
    git.run(["merge-base", "--is-ancestor", input.base_sha, input.head_sha])
        .await?;

    let gpgsign_required = git
        .run_raw(
            ["config", "--bool", "--get", "commit.gpgsign"],
            &GitRunOptions::default(),
        )
        .await
        .ok()
        .filter(|o| o.exit_code == Some(0))
        .is_some_and(|o| String::from_utf8_lossy(&o.stdout).trim() == "true");

    let head_diff = git
        .run_utf8(
            [
                "diff",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "--ignore-submodules=none",
                "--no-renames",
                "--binary",
                input.base_sha,
                input.head_sha,
                "--",
            ],
            &GitRunOptions {
                max_bytes: MAX_DIFF_BYTES,
                ..GitRunOptions::default()
            },
        )
        .await?;

    let needs_new_commit = input.has_dirty_changes || head_diff != input.verified_patch;
    let private_ref = format!(
        "refs/canicode/exec-runs/{}/{stage}/{}",
        input.run_id, thread_segment(input.plan_thread_id)
    );

    let (commit_sha, final_diff, final_changed_files) = if needs_new_commit {
        let tmp_wt = IsolatedTempWorktree::create(
            input.worktree_path,
            input.head_sha,
            "canicode-private-commit-",
            false,
        )
        .await?;
        let wt_git = ExecutionGit::new(tmp_wt.path());

        // Reset index + working tree to base_sha while keeping HEAD == head_sha (parent).
        wt_git.run(["read-tree", "--reset", "-u", input.base_sha]).await?;

        if !input.verified_patch.is_empty() {
            // Write patch file OUTSIDE the worktree directory so it is never untracked.
            let patch_path = tmp_wt.staging_dir().join("verified.patch");
            tokio::fs::write(&patch_path, input.verified_patch.as_bytes()).await?;
            let patch_str = patch_path.to_string_lossy().into_owned();
            wt_git
                .run(["apply", "--index", "--whitespace=nowarn", &patch_str])
                .await?;
        }

        // Real `git commit` honoring configured Git identity, signing, and hooks (never --no-verify).
        wt_git
            .run(["commit", "--allow-empty", "-m", input.commit_message])
            .await?;

        let new_sha = wt_git.run(["rev-parse", "--verify", "HEAD"]).await?.trim().to_owned();
        if !is_full_commit_sha(&new_sha) {
            let _ = tmp_wt.cleanup().await;
            return Err(PrivateRefCommitError::RevalidationFailed(
                "resulting HEAD is not a valid commit SHA".to_owned(),
            ));
        }
        let parent_sha = wt_git
            .run(["rev-parse", "--verify", "HEAD^"])
            .await?
            .trim()
            .to_owned();
        if parent_sha != input.head_sha {
            let _ = tmp_wt.cleanup().await;
            return Err(PrivateRefCommitError::RevalidationFailed(
                "resulting commit parent does not match worker HEAD".to_owned(),
            ));
        }

        // Revalidate the resulting commit: clean worktree + full OwnedDiffVerifier pass + signature.
        let status_out = wt_git.run(["status", "--porcelain=v1", "-z"]).await?;
        if !status_out.is_empty() {
            let _ = tmp_wt.cleanup().await;
            return Err(PrivateRefCommitError::RevalidationFailed(
                "temp worktree was left dirty after git commit/hooks".to_owned(),
            ));
        }

        let reverified = OwnedDiffVerifier::verify_owned_diff(OwnedDiffInput {
            worktree_path: tmp_wt.path().to_path_buf(),
            base_sha: input.base_sha.to_owned(),
            head_sha: new_sha.clone(),
            owned_files: input.owned_files.to_vec(),
        })
        .await;

        let (diff_text, changed_files) = match reverified {
            OwnedDiffOutput::Verified {
                diff_text,
                changed_files,
                has_dirty_changes,
            } => {
                if has_dirty_changes {
                    let _ = tmp_wt.cleanup().await;
                    return Err(PrivateRefCommitError::RevalidationFailed(
                        "revalidated commit reported dirty changes".to_owned(),
                    ));
                }
                (diff_text, changed_files)
            }
            OwnedDiffOutput::Rejected { violations } => {
                let _ = tmp_wt.cleanup().await;
                return Err(PrivateRefCommitError::RevalidationFailed(format!(
                    "post-commit OwnedDiffVerifier rejected resulting commit: {}",
                    violations.join(", ")
                )));
            }
        };

        if gpgsign_required {
            let sig = wt_git
                .run_raw(["verify-commit", &new_sha], &GitRunOptions::default())
                .await?;
            if sig.exit_code != Some(0) {
                let _ = tmp_wt.cleanup().await;
                return Err(PrivateRefCommitError::SignatureVerificationFailed(
                    sig.stderr.trim().to_owned(),
                ));
            }
        }

        tmp_wt.cleanup().await?;
        (new_sha, diff_text, changed_files)
    } else {
        // Already committed cleanly at head_sha; revalidate commit & signature before publishing ref.
        let reverified = OwnedDiffVerifier::verify_owned_diff(OwnedDiffInput {
            worktree_path: input.worktree_path.to_path_buf(),
            base_sha: input.base_sha.to_owned(),
            head_sha: input.head_sha.to_owned(),
            owned_files: input.owned_files.to_vec(),
        })
        .await;
        let (diff_text, changed_files) = match reverified {
            OwnedDiffOutput::Verified {
                diff_text,
                changed_files,
                has_dirty_changes,
            } => {
                if has_dirty_changes {
                    return Err(PrivateRefCommitError::RevalidationFailed(
                        "worktree became dirty during revalidation".to_owned(),
                    ));
                }
                (diff_text, changed_files)
            }
            OwnedDiffOutput::Rejected { violations } => {
                return Err(PrivateRefCommitError::RevalidationFailed(format!(
                    "OwnedDiffVerifier rejected committed HEAD: {}",
                    violations.join(", ")
                )));
            }
        };
        if gpgsign_required && input.head_sha != input.base_sha {
            let sig = git
                .run_raw(["verify-commit", input.head_sha], &GitRunOptions::default())
                .await?;
            if sig.exit_code != Some(0) {
                return Err(PrivateRefCommitError::SignatureVerificationFailed(
                    sig.stderr.trim().to_owned(),
                ));
            }
        }
        (input.head_sha.to_owned(), diff_text, changed_files)
    };

    // Publish atomically without dereferencing any symbolic ref.
    git.run(["update-ref", "--no-deref", &private_ref, &commit_sha])
        .await?;

    Ok(PrivateRefCommitResult {
        private_ref,
        commit_sha,
        diff_text: final_diff,
        changed_files: final_changed_files,
    })
}
