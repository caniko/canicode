#![forbid(unsafe_code)]

//! P5.3 Execution Runs subsystem: `ExecutionRunsService` (the run scheduler),
//! `BaseRefAssembler`, `OwnedDiffVerifier`, `ContextWatchdog`, `ReviewCoordinator`,
//! Option B `execution_run_inputs` + `execution_run_revisions` repository, Git private-ref
//! signing/hook commits with post-commit revalidation, and OSC 7501 status updates.
//!
//! Advertises `executionRunsV1` ONLY when `CANICODE_EXECUTION_RUNS=1`.

pub mod base_ref_assembler;
pub mod context_watchdog;
pub mod external_gates;
pub mod git;
pub mod owned_diff_verifier;
pub mod repository;
pub mod review_coordinator;
pub mod runtime_adapter;
pub mod scheduler;
pub mod schema;
pub mod service;
pub mod verification_runner;

pub use crate::capabilities::{
    CANICODE_EXECUTION_RUNS_ENV, execution_runs_v1_enabled, execution_runs_v1_enabled_from_env,
};
pub use base_ref_assembler::worktree_manager::{ProvisionedNodeWorktrees, WorktreeManager};
pub use base_ref_assembler::{AssemblyInput, AssemblyResult, BaseRefAssembler, BaseRefError};
pub use context_watchdog::{
    ContextWatchdog, ContextWatchdogAction, ContextWatchdogDecision, HandoffParseResult,
    MAX_CONTINUATIONS,
};
pub use external_gates::GateActor;
pub use git::{
    DEFAULT_GIT_MAX_BYTES, DEFAULT_GIT_TIMEOUT, ExecutionGit, ExecutionGitError, GitCommandOutput,
    GitRunOptions, IsolatedTempWorktree, MAX_DIFF_BYTES, PrivateRefCommitError,
    PrivateRefCommitInput, PrivateRefCommitResult, commit_verified_changes_to_candidate_ref,
    commit_verified_changes_to_private_ref, is_full_commit_sha, is_valid_ref_component,
};
pub use owned_diff_verifier::{OwnedDiffInput, OwnedDiffOutput, OwnedDiffVerifier};
pub use repository::{
    CreateRunAtomicInput, CreateRunAtomicOutput, EventsReplayResult, ExecutionRunConflictReason,
    ExecutionRunsRepoError, ExecutionRunsRepository, RevisionTransitionInput,
    RevisionTransitionOutput, pending_node_state, run_summary,
};
pub use review_coordinator::approval_receipt;
pub use review_coordinator::{
    BoundReviewWorker, CoreReserveReviewRequest, FixCycleDecision, FixCycleDecisionKind,
    IsolatedReviewOutcome, MAX_FIX_CYCLES, PolicyRecordReviewRequest, PolicyReviewRequest,
    PolicySettleReviewRequest, ReviewCompletion, ReviewCoordinator, ReviewCoordinatorError,
    ReviewFinding, ReviewFindingProof, ReviewLifecycleSink, ReviewReport, ReviewRequest,
    ReviewRunStatus, ReviewRuntime, ReviewSessionLaunch, ReviewTargetSpec, ReviewerEvidence,
    TraitBackedReviewLifecycle, build_reviewer_evidence_prompt,
    derive_reviewer_identity_for_attempt, evaluate_fix_cycle_decision,
};
pub use scheduler::{
    ExecutionRunScheduler, ExecutionWorkerRuntime, RunEventsReplay, SchedulerError,
    WorkerLaunchRequest, WorkerTurnOutcome, WorkerTurnStatus,
    emit_osc_run_status, osc_scope_id,
};
pub use service::ExecutionRunsService;

/// Returns `Some(true)` ONLY when `CANICODE_EXECUTION_RUNS=1`; returns `None` otherwise so
/// `ServerConfig.execution_runs_v1` is advertised strictly when explicitly enabled in Rust.
pub fn advertised_execution_runs_v1() -> Option<bool> {
    execution_runs_v1_enabled().then_some(true)
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use async_trait::async_trait;
    use canicode_plan::scheduler_state::WatchdogAction;
    use canicode_protocol::execution_plans::{
        BudgetConfig, CommissioningProfileReport, ExecutionPlansCheckInput,
        ExecutionPlansPrepareInput, PolicyCommissioningReport,
    };
    use canicode_protocol::execution_runs::{
        ExecutionRun, PhaseRuntimeStatus as Phase, VerificationCommandRecord,
    };
    use canicode_protocol::p5::{
        BodylessPreflightRequest, CAPABILITY_DECISION_VERSION_V1, CapabilityDecision,
        CapabilityDecisionScope, CapabilityEligibility, CapabilityExposure, CapabilityFreshness,
        CapabilityReadiness, ExecutionMaxConcurrency, ExecutionNodeStatus, ExecutionRunStatus,
        ExecutionRunsCancelInput, ExecutionRunsEventsInput, ExecutionRunsGetInput,
        ExecutionRunsListInput, ExecutionRunsPauseInput, ExecutionRunsResumeInput,
        ExecutionRunsRetryNodeInput, ExecutionRunsStartInput, FixCyclesUsed, ObservedTargetV1,
        TARGET_VERSION_V1, WireEffortLevel,
    };
    use canicode_protocol::primitives::{
        EnvironmentId, ExecutionRunId, GitRefName, ModelSelection, PlanThreadId,
        ProjectId as ProtocolProjectId, ProviderDriverKind, ProviderInstanceId,
        ProviderOptionChoice, ProviderOptionDescriptor, SelectProviderOptionRole,
        StrictSingleLineId, ThreadId, TrimmedNonEmptyString,
    };
    use tempfile::TempDir;
    use tokio::sync::Mutex;

    use super::*;
    use crate::capabilities::InvocationRepository;
    use crate::execution_plans::{
        ExecutionPlanRouting, ExecutionPlansRepository, ExecutionPlansService,
        IsolationProfileDescriptor, PolicyRouteDecision, PolicyRouteEvaluator, PolicyRouteRequest,
        ProjectLookup, ProjectRecord, RoutingCatalogSnapshot, RoutingCatalogSource,
        RoutingModelEntry, RoutingProviderEntry,
    };
    use crate::storage::{Storage, StorageConfig};
    use crate::traits::{
        OscStatusKind, OscStatusSink, OscStatusUpdate, PolicyCommissioningTrait,
        ProjectId, TraitError, WorkspaceHandle,
    };

    fn scheduler_storage() -> Storage {
        Storage::open(StorageConfig::in_memory()).unwrap()
    }

    struct GitFixture {
        _tmp: TempDir,
        root: PathBuf,
        base_sha: String,
    }

    impl GitFixture {
        async fn new() -> Self {
            let tmp = tempfile::Builder::new()
                .prefix("canicode-git-fixture-")
                .tempdir()
                .unwrap();
            let root = tmp.path().join("repo");
            let base_sha = Self::init_repo(&root, &tmp).await;
            Self { _tmp: tmp, root, base_sha }
        }

        async fn init_repo(root: &std::path::Path, tmp: &TempDir) -> String {
            std::fs::create_dir_all(root).unwrap();
            let git = ExecutionGit::new(root);
            git.run(["init", "-q", "-b", "main"]).await.unwrap();
            git.run(["config", "--local", "user.name", "Canicode Fixture"])
                .await
                .unwrap();
            git.run([
                "config",
                "--local",
                "user.email",
                "fixture@example.invalid",
            ])
            .await
            .unwrap();
            let empty_hooks = tmp.path().join("empty-hooks");
            std::fs::create_dir_all(&empty_hooks).unwrap();
            git.run([
                "config",
                "--local",
                "core.hooksPath",
                empty_hooks.to_str().unwrap(),
            ])
            .await
            .unwrap();
            git.run(["config", "--local", "commit.gpgsign", "false"])
                .await
                .unwrap();
            std::fs::create_dir_all(root.join("src")).unwrap();
            std::fs::write(root.join("protected"), "base\n").unwrap();
            std::fs::write(root.join("src/shared file"), "base\n").unwrap();
            git.run(["add", "-A"]).await.unwrap();
            git.run(["commit", "-q", "-m", "Initial commit"])
                .await
                .unwrap();
            git.run(["rev-parse", "HEAD"]).await.unwrap().trim().to_owned()
        }

        fn git(&self) -> ExecutionGit {
            ExecutionGit::new(&self.root)
        }

        fn path(&self, rel: &str) -> PathBuf {
            self.root.join(rel)
        }

        fn write_file(&self, rel: &str, content: &str) {
            let p = self.path(rel);
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(p, content).unwrap();
        }

        async fn branch_commit(&self, branch: &str, rel: &str, content: &str) -> String {
            let git = self.git();
            git.run(["switch", "-q", "-c", branch, "main"])
                .await
                .unwrap();
            self.write_file(rel, content);
            git.run(["add", "-A"]).await.unwrap();
            git.run(["commit", "-q", "-m", branch]).await.unwrap();
            git.run(["rev-parse", "HEAD"]).await.unwrap().trim().to_owned()
        }

        async fn checkout_snapshot(&self) -> (String, String, String, String) {
            let git = self.git();
            let head = git.run(["rev-parse", "HEAD"]).await.unwrap();
            let branch = git.run(["symbolic-ref", "HEAD"]).await.unwrap();
            let worktrees = git.run(["worktree", "list", "--porcelain"]).await.unwrap();
            let status = git.run(["status", "--porcelain=v1", "-z"]).await.unwrap();
            (head, branch, worktrees, status)
        }
    }

    #[tokio::test]
    async fn base_ref_assembler_merges_in_temp_worktree_reports_conflicts_and_protects_primary_checkout() {
        let fx = GitFixture::new().await;
        let one = fx.branch_commit("one", "one", "one\n").await;
        let two = fx.branch_commit("two", "two", "two\n").await;
        let three = fx.branch_commit("three", "three", "three\n").await;

        // Dirty primary checkout on main (staged + unstaged + untracked collision).
        fx.git().run(["switch", "-q", "main"]).await.unwrap();
        fx.write_file("protected", "staged\n");
        fx.git().run(["add", "protected"]).await.unwrap();
        fx.write_file("protected", "unstaged\n");
        fx.write_file("one", "untracked collision\n");
        let before = fx.checkout_snapshot().await;

        let merged = BaseRefAssembler::assemble_base_ref(AssemblyInput {
            repo_root: fx.root.clone(),
            root_sha: fx.base_sha.clone(),
            predecessor_shas: vec![one.clone(), two.clone(), three.clone()],
            run_id: "run-1".to_owned(),
            plan_thread_id: "T4".to_owned(),
        })
        .await;

        assert_eq!(fx.checkout_snapshot().await, before);
        let AssemblyResult::Ok {
            base_ref,
            commit_sha,
        } = merged
        else {
            panic!("expected successful merge, got {merged:?}");
        };
        assert_eq!(base_ref, "refs/canicode/exec-runs/run-1/T4");
        assert_eq!(
            fx.git()
                .run(["rev-parse", "--verify", &base_ref])
                .await
                .unwrap()
                .trim(),
            commit_sha
        );
        for pred in [&one, &two, &three] {
            assert_eq!(
                fx.git()
                    .run(["merge-base", pred, &commit_sha])
                    .await
                    .unwrap()
                    .trim(),
                pred.as_str()
            );
        }

        // Conflict case returns structured conflictFiles without touching primary checkout or publishing ref.
        let fx_c = GitFixture::new().await;
        let c1 = fx_c.branch_commit("c1", "src/shared file", "one\n").await;
        let c2 = fx_c.branch_commit("c2", "other", "two\n").await;
        let c3 = fx_c.branch_commit("c3", "src/shared file", "three\n").await;
        fx_c.git().run(["switch", "-q", "main"]).await.unwrap();
        let before_c = fx_c.checkout_snapshot().await;

        let conflict = BaseRefAssembler::assemble_base_ref(AssemblyInput {
            repo_root: fx_c.root.clone(),
            root_sha: fx_c.base_sha.clone(),
            predecessor_shas: vec![c1, c2, c3],
            run_id: "run-c".to_owned(),
            plan_thread_id: "T9".to_owned(),
        })
        .await;
        assert_eq!(fx_c.checkout_snapshot().await, before_c);
        match conflict {
            AssemblyResult::Failed { conflict_files, .. } => {
                assert_eq!(conflict_files, vec!["src/shared file".to_owned()]);
            }
            other => panic!("expected merge conflict, got {other:?}"),
        }
        assert_eq!(
            fx_c.git()
                .run(["for-each-ref", "refs/canicode/exec-runs/run-c/T9"])
                .await
                .unwrap(),
            ""
        );

        // Symref safety: update-ref --no-deref never advances refs/heads/main!
        let fx_s = GitFixture::new().await;
        let s1 = fx_s.branch_commit("s1", "f1", "1\n").await;
        let s2 = fx_s.branch_commit("s2", "f2", "2\n").await;
        fx_s.git().run(["switch", "-q", "main"]).await.unwrap();
        fx_s.git()
            .run([
                "symbolic-ref",
                "refs/canicode/exec-runs/run-sym/T1",
                "refs/heads/main",
            ])
            .await
            .unwrap();
        let main_before = fx_s.git().run(["rev-parse", "refs/heads/main"]).await.unwrap();
        let res = BaseRefAssembler::assemble_base_ref(AssemblyInput {
            repo_root: fx_s.root.clone(),
            root_sha: fx_s.base_sha.clone(),
            predecessor_shas: vec![s1, s2],
            run_id: "run-sym".to_owned(),
            plan_thread_id: "T1".to_owned(),
        })
        .await;
        assert!(res.is_ok());
        assert_eq!(
            fx_s.git().run(["rev-parse", "refs/heads/main"]).await.unwrap(),
            main_before
        );
    }

    #[tokio::test]
    async fn owned_diff_verifier_enforces_layers_symlinks_submodules_unmerged_aliases_and_1mib_limit() {
        // 1. Committed + staged + unstaged + deleted + untracked net diff.
        let fx = GitFixture::new().await;
        let head = fx.branch_commit("worker", "committed", "c\n").await;
        fx.write_file("src/shared file", "staged\n");
        fx.write_file("staged", "index\n");
        fx.git().run(["add", "-A"]).await.unwrap();
        fx.write_file("src/shared file", "unstaged\n");
        std::fs::remove_file(fx.path("protected")).unwrap();
        fx.write_file("--new file", "untracked\n");

        let ok = OwnedDiffVerifier::verify_owned_diff(OwnedDiffInput {
            worktree_path: fx.root.clone(),
            base_sha: fx.base_sha.clone(),
            head_sha: head.clone(),
            owned_files: vec![
                "committed".to_owned(),
                "./src\\shared file".to_owned(),
                "staged".to_owned(),
                "protected".to_owned(),
                "--new file".to_owned(),
            ],
        })
        .await;
        match ok {
            OwnedDiffOutput::Verified {
                changed_files,
                has_dirty_changes,
                diff_text,
            } => {
                assert!(has_dirty_changes);
                assert_eq!(
                    changed_files,
                    vec!["--new file", "committed", "protected", "src/shared file", "staged"]
                );
                assert!(diff_text.contains("+untracked"));
            }
            other => panic!("expected verified diff, got {other:?}"),
        }

        // 2. Rejects hidden restore across layers, case aliases, .git, and globs.
        let fx2 = GitFixture::new().await;
        let head2 = fx2.branch_commit("w2", "protected", "mutated\n").await;
        fx2.write_file("protected", "base\n");
        let rejected = OwnedDiffVerifier::verify_owned_diff(OwnedDiffInput {
            worktree_path: fx2.root.clone(),
            base_sha: fx2.base_sha.clone(),
            head_sha: head2.clone(),
            owned_files: vec!["Protected".to_owned()],
        })
        .await;
        assert!(!rejected.is_ok());

        let dot_git = OwnedDiffVerifier::verify_owned_diff(OwnedDiffInput {
            worktree_path: fx2.root.clone(),
            base_sha: fx2.base_sha.clone(),
            head_sha: head2,
            owned_files: vec![".git/config".to_owned()],
        })
        .await;
        assert!(!dot_git.is_ok());

        // 3. Rejects stored symlink blobs (even after replacement on disk), external/dangling/unowned symlinks,
        //    and allows valid symlink pointing to another owned file.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let fx3 = GitFixture::new().await;
            std::fs::write(fx3.root.parent().unwrap().join("outside"), "secret\n").unwrap();
            symlink("../outside", fx3.path("escape")).unwrap();
            fx3.git().run(["add", "escape"]).await.unwrap();
            fx3.git().run(["commit", "-q", "-m", "stored link"]).await.unwrap();
            let head3 = fx3.git().run(["rev-parse", "HEAD"]).await.unwrap().trim().to_owned();
            // Replace stored symlink with regular file on disk: stored blob MUST still be caught!
            std::fs::remove_file(fx3.path("escape")).unwrap();
            fx3.write_file("escape", "benign\n");
            symlink("../missing", fx3.path("dangling")).unwrap();
            symlink("protected", fx3.path("unowned_target")).unwrap();

            let link_res = OwnedDiffVerifier::verify_owned_diff(OwnedDiffInput {
                worktree_path: fx3.root.clone(),
                base_sha: fx3.base_sha.clone(),
                head_sha: head3,
                owned_files: vec![
                    "escape".to_owned(),
                    "dangling".to_owned(),
                    "unowned_target".to_owned(),
                ],
            })
            .await;
            match link_res {
                OwnedDiffOutput::Rejected { violations } => {
                    assert!(violations.contains(&"escape".to_owned()));
                    assert!(violations.contains(&"dangling".to_owned()));
                    assert!(violations.contains(&"unowned_target".to_owned()));
                }
                other => panic!("expected symlink violations, got {other:?}"),
            }

            // Valid symlink targeting another owned file succeeds.
            let fx4 = GitFixture::new().await;
            symlink("../protected", fx4.path("src/link")).unwrap();
            let ok_link = OwnedDiffVerifier::verify_owned_diff(OwnedDiffInput {
                worktree_path: fx4.root.clone(),
                base_sha: fx4.base_sha.clone(),
                head_sha: fx4.base_sha.clone(),
                owned_files: vec!["src/link".to_owned(), "protected".to_owned()],
            })
            .await;
            assert!(ok_link.is_ok());
        }

        // 4. Rejects submodule gitlink mode 160000 even if path is in owned_files!
        let fx_sub = GitFixture::new().await;
        let sub_sha = fx_sub.base_sha.clone();
        fx_sub
            .git()
            .run([
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("160000,{sub_sha},submod"),
            ])
            .await
            .unwrap();
        let sub_res = OwnedDiffVerifier::verify_owned_diff(OwnedDiffInput {
            worktree_path: fx_sub.root.clone(),
            base_sha: fx_sub.base_sha.clone(),
            head_sha: fx_sub.base_sha.clone(),
            owned_files: vec!["submod".to_owned()],
        })
        .await;
        assert!(!sub_res.is_ok());

        // 5. Rejects unmerged index entries (stage != 0).
        let fx_unmerged = GitFixture::new().await;
        let b1 = fx_unmerged.branch_commit("b1", "protected", "left\n").await;
        let b2 = fx_unmerged.branch_commit("b2", "protected", "right\n").await;
        fx_unmerged.git().run(["switch", "-q", "b1"]).await.unwrap();
        let _ = fx_unmerged
            .git()
            .run_raw(["merge", "--no-commit", &b2], &GitRunOptions::default())
            .await
            .unwrap();
        let unmerged_res = OwnedDiffVerifier::verify_owned_diff(OwnedDiffInput {
            worktree_path: fx_unmerged.root.clone(),
            base_sha: fx_unmerged.base_sha.clone(),
            head_sha: b1,
            owned_files: vec!["protected".to_owned()],
        })
        .await;
        assert!(!unmerged_res.is_ok());

        // 6. Rejects patches > 1 MiB BEFORE returning/applying.
        let fx_big = GitFixture::new().await;
        fx_big.write_file("large.txt", &"x".repeat(MAX_DIFF_BYTES + 16));
        let big_res = OwnedDiffVerifier::verify_owned_diff(OwnedDiffInput {
            worktree_path: fx_big.root.clone(),
            base_sha: fx_big.base_sha.clone(),
            head_sha: fx_big.base_sha.clone(),
            owned_files: vec!["large.txt".to_owned()],
        })
        .await;
        match big_res {
            OwnedDiffOutput::Rejected { violations } => {
                assert!(violations[0].contains("exceeds the review limit"));
            }
            other => panic!("expected >1MiB rejection, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn private_ref_commit_uses_configured_identity_ssh_signing_hooks_and_revalidates() {
        let fx = GitFixture::new().await;
        let key_dir = fx._tmp.path().join("keys");
        std::fs::create_dir_all(&key_dir).unwrap();
        let key_path = key_dir.join("id_ed25519");
        let keygen = std::process::Command::new("ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-f"])
            .arg(&key_path)
            .status()
            .expect("ssh-keygen runs");
        assert!(keygen.success());
        let pub_key = std::fs::read_to_string(key_dir.join("id_ed25519.pub")).unwrap();
        let allowed_signers = key_dir.join("allowed_signers");
        std::fs::write(
            &allowed_signers,
            format!("fixture@example.invalid {}", pub_key.trim()),
        )
        .unwrap();

        // Configure SSH signing + real pre-commit hook that stamps an external marker file.
        let git = fx.git();
        git.run(["config", "--local", "gpg.format", "ssh"])
            .await
            .unwrap();
        git.run([
            "config",
            "--local",
            "user.signingkey",
            key_path.to_str().unwrap(),
        ])
        .await
        .unwrap();
        git.run([
            "config",
            "--local",
            "gpg.ssh.allowedSignersFile",
            allowed_signers.to_str().unwrap(),
        ])
        .await
        .unwrap();
        git.run(["config", "--local", "commit.gpgsign", "true"])
            .await
            .unwrap();

        let hook_marker = fx._tmp.path().join("hook-ran");
        let hooks_dir = fx._tmp.path().join("hooks");
        std::fs::create_dir_all(&hooks_dir).unwrap();
        let pre_commit = hooks_dir.join("pre-commit");
        std::fs::write(
            &pre_commit,
            format!("#!/bin/sh\necho ran > '{}'\nexit 0\n", hook_marker.display()),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&pre_commit, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        git.run([
            "config",
            "--local",
            "core.hooksPath",
            hooks_dir.to_str().unwrap(),
        ])
        .await
        .unwrap();

        fx.write_file("protected", "signed update\n");
        let verified = OwnedDiffVerifier::verify_owned_diff(OwnedDiffInput {
            worktree_path: fx.root.clone(),
            base_sha: fx.base_sha.clone(),
            head_sha: fx.base_sha.clone(),
            owned_files: vec!["protected".to_owned()],
        })
        .await;
        let OwnedDiffOutput::Verified {
            diff_text,
            has_dirty_changes,
            ..
        } = verified
        else {
            panic!("expected verified diff");
        };

        // Oversized patch rejected BEFORE applying.
        let too_big = commit_verified_changes_to_private_ref(PrivateRefCommitInput {
            worktree_path: &fx.root,
            base_sha: &fx.base_sha,
            head_sha: &fx.base_sha,
            owned_files: &["protected".to_owned()],
            verified_patch: &"a".repeat(MAX_DIFF_BYTES + 1),
            has_dirty_changes: true,
            run_id: "run-sig",
            plan_thread_id: "T1",
            commit_message: "oversized",
        })
        .await;
        assert!(matches!(
            too_big,
            Err(PrivateRefCommitError::PatchTooLarge { .. })
        ));

        let committed = commit_verified_changes_to_private_ref(PrivateRefCommitInput {
            worktree_path: &fx.root,
            base_sha: &fx.base_sha,
            head_sha: &fx.base_sha,
            owned_files: &["protected".to_owned()],
            verified_patch: &diff_text,
            has_dirty_changes,
            run_id: "run-sig",
            plan_thread_id: "T1",
            commit_message: "Signed execution node commit",
        })
        .await
        .unwrap();
        assert_eq!(
            committed.private_ref,
            "refs/canicode/exec-runs/run-sig/passed/T1"
        );
        // Hook executed (never bypassed with --no-verify).
        assert!(hook_marker.exists());
        // Configured identity preserved and signature verified.
        let fuller = git
            .run(["show", "--format=fuller", "--no-patch", &committed.commit_sha])
            .await
            .unwrap();
        assert!(fuller.contains("Canicode Fixture <fixture@example.invalid>"));
        git.run(["verify-commit", &committed.commit_sha])
            .await
            .unwrap();

        // Failing pre-commit hook blocks commit (proving hooks are strictly enforced).
        std::fs::write(&pre_commit, "#!/bin/sh\nexit 1\n").unwrap();
        let blocked = commit_verified_changes_to_private_ref(PrivateRefCommitInput {
            worktree_path: &fx.root,
            base_sha: &fx.base_sha,
            head_sha: &fx.base_sha,
            owned_files: &["protected".to_owned()],
            verified_patch: &diff_text,
            has_dirty_changes: true,
            run_id: "run-sig",
            plan_thread_id: "T2",
            commit_message: "Should fail hook",
        })
        .await;
        assert!(blocked.is_err());
    }

    #[test]
    fn context_watchdog_enforces_max_3_continuations_and_handoff_validation() {
        let budget = BudgetConfig::DEFAULT;
        assert_eq!(
            ContextWatchdog::evaluate_pressure(100_000, false, budget, 0).action,
            WatchdogAction::Continue
        );
        assert_eq!(
            ContextWatchdog::evaluate_pressure(budget.handoff.get(), false, budget, 0).action,
            WatchdogAction::WarnWrapUp
        );
        assert_eq!(
            ContextWatchdog::evaluate_pressure(budget.stop.get(), false, budget, 0).action,
            WatchdogAction::BailoutHandoff
        );
        assert_eq!(
            ContextWatchdog::evaluate_pressure(10_000, true, budget, 2).action,
            WatchdogAction::BailoutHandoff
        );
        // 3rd continuation may still finish below stop without compaction, but cannot hand off again!
        assert_eq!(
            ContextWatchdog::evaluate_pressure(100_000, false, budget, 3).action,
            WatchdogAction::Continue
        );
        assert_eq!(
            ContextWatchdog::evaluate_pressure(budget.stop.get(), false, budget, 3).action,
            WatchdogAction::FailBudgetExhausted
        );
        assert_eq!(
            ContextWatchdog::evaluate_pressure(10_000, true, budget, 3).action,
            WatchdogAction::FailBudgetExhausted
        );
        assert_eq!(
            ContextWatchdog::evaluate_pressure(10_000, false, budget, 4).action,
            WatchdogAction::FailBudgetExhausted
        );

        let tid = PlanThreadId::new("T1").unwrap();
        let valid_json = serde_json::json!({
            "threadId": "T1",
            "continuationIndex": 1,
            "wordCount": 6,
            "summary": "Implemented half.",
            "changedFiles": ["src/a.rs"],
            "verificationResults": "Partial pass.",
            "remainingWork": "Finish tests.",
            "createdAt": "2026-12-27T12:00:00Z"
        })
        .to_string();
        assert!(ContextWatchdog::parse_and_validate_handoff(Some(&valid_json), &tid, 1).is_valid());
        assert!(!ContextWatchdog::parse_and_validate_handoff(Some("not json"), &tid, 1).is_valid());
    }

    fn review_lifecycle(storage: &Storage) -> Arc<TraitBackedReviewLifecycle> {
        use crate::mcp::{McpFamilyReadinessEvaluator, McpReadinessSnapshot, McpToolkitRegistry};
        use crate::orchestration::CoreLedgerSink;
        use crate::policy::PolicySink;

        let readiness = McpFamilyReadinessEvaluator::new(
            Arc::new(McpToolkitRegistry::new_full()),
            McpReadinessSnapshot::all_ready(),
        );
        Arc::new(TraitBackedReviewLifecycle::new(
            storage.clone(),
            Arc::new(CoreLedgerSink::new(storage.clone())),
            Arc::new(PolicySink::from_storage(storage.clone()).with_family_readiness(Arc::new(readiness))),
        ))
    }

    struct ScriptedReviewRuntime {
        supports_supplied_only_v1: bool,
        outputs: Mutex<Vec<String>>,
        launched: AtomicUsize,
    }

    #[async_trait]
    impl ReviewRuntime for ScriptedReviewRuntime {
        async fn bind(&self, target: &ReviewTargetSpec) -> Result<BoundReviewWorker, TraitError> {
            Ok(BoundReviewWorker {
                reviewer_thread_id: target.reviewer_thread_id.clone(),
                project_id: target.project_id.clone(),
                instance_id: target.model_selection.instance_id.as_str().to_owned(),
                driver: "ohmypi".to_owned(),
                model: target.model_selection.model.as_str().to_owned(),
                effort: target.effort.clone(),
                cwd: target.worktree_path.clone(),
                worktree_project_root: Some("/workspace/repo".to_owned()),
                read_only_enforced: true,
                supports_supplied_only_v1: self.supports_supplied_only_v1,
                writable_mounts: Vec::new(),
            })
        }
        async fn start_fresh_session(
            &self,
            _session: ReviewSessionLaunch,
        ) -> Result<(), TraitError> {
            self.launched.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
        async fn await_result(
            &self,
            _reviewer_thread_id: &ThreadId,
        ) -> Result<ReviewCompletion, TraitError> {
            let mut q = self.outputs.lock().await;
            let output = if q.is_empty() {
                r#"{"verdict":"APPROVED","findings":[]}"#.to_owned()
            } else {
                q.remove(0)
            };
            Ok(ReviewCompletion {
                status: ReviewRunStatus::Completed,
                evidence_ref: "ev-review-1".to_owned(),
                output: Some(output),
            })
        }
    }

    struct SpyOscSink {
        updates: std::sync::Mutex<Vec<OscStatusUpdate>>,
        cleared: std::sync::Mutex<Vec<String>>,
    }

    impl SpyOscSink {
        fn new() -> Self {
            Self {
                updates: std::sync::Mutex::new(Vec::new()),
                cleared: std::sync::Mutex::new(Vec::new()),
            }
        }
    }

    impl OscStatusSink for SpyOscSink {
        fn emit_status(&self, update: OscStatusUpdate) {
            self.updates.lock().unwrap().push(update);
        }
        fn clear_status(&self, scope_id: &str) {
            self.cleared.lock().unwrap().push(scope_id.to_owned());
        }
    }

    struct StaticProjects(BTreeMap<String, ProjectRecord>);
    #[async_trait]
    impl ProjectLookup for StaticProjects {
        async fn get_project(
            &self,
            project_id: &ProtocolProjectId,
        ) -> Result<Option<ProjectRecord>, TraitError> {
            Ok(self.0.get(project_id.as_str()).cloned())
        }
    }

    struct StaticRoutingCatalog(RoutingCatalogSnapshot);
    #[async_trait]
    impl RoutingCatalogSource for StaticRoutingCatalog {
        async fn load_routing_catalog(
            &self,
            _project_id: &ProjectId,
        ) -> Result<Option<RoutingCatalogSnapshot>, TraitError> {
            Ok(Some(self.0.clone()))
        }
        async fn project_default_selection(
            &self,
            _project_id: &ProjectId,
        ) -> Result<Option<ModelSelection>, TraitError> {
            Ok(self.0.project_default.clone())
        }
    }

    struct StaticRoutePolicy;
    #[async_trait]
    impl PolicyRouteEvaluator for StaticRoutePolicy {
        async fn evaluate_route(
            &self,
            _project_id: &ProjectId,
            request: PolicyRouteRequest,
        ) -> Result<PolicyRouteDecision, TraitError> {
            Ok(PolicyRouteDecision {
                snapshot: "snap-p5".to_owned(),
                allowed: true,
                plan_model: request.model,
                plan_driver: "ohmypi".to_owned(),
                plan_route: "primary".to_owned(),
            })
        }
    }

    struct StaticCommissioning;
    #[async_trait]
    impl PolicyCommissioningTrait for StaticCommissioning {
        async fn commissioning_report(
            &self,
            _project_id: &ProjectId,
            _workspace: &WorkspaceHandle,
        ) -> Result<PolicyCommissioningReport, TraitError> {
            Ok(PolicyCommissioningReport {
                policy_pack_id: Some("openai-astra-sol".to_owned()),
                enabled: true,
                commissioned: true,
                routing_mode: Some("enabled".to_owned()),
                model_slug_mismatches: Vec::new(),
                read_only_profile: CommissioningProfileReport {
                    available: true,
                    model: Some("openai-codex/gpt-6.3-astra".to_owned()),
                    efforts: vec!["high".to_owned(), "xhigh".to_owned()],
                    reason: None,
                },
                scoped_profile: CommissioningProfileReport {
                    available: true,
                    model: Some("openai-codex/gpt-6.3-astra".to_owned()),
                    efforts: vec!["high".to_owned(), "xhigh".to_owned()],
                    reason: None,
                },
            })
        }
        async fn evaluate_preflight(
            &self,
            _request: BodylessPreflightRequest,
        ) -> Result<CapabilityDecision, TraitError> {
            Ok(CapabilityDecision {
                version: Some(CAPABILITY_DECISION_VERSION_V1),
                operation: StrictSingleLineId::new("delegate_task").unwrap(),
                exposure: CapabilityExposure::Exposed,
                eligibility: CapabilityEligibility::Eligible,
                readiness: CapabilityReadiness::Ready,
                reason: None,
                next_action: None,
                freshness: CapabilityFreshness::Fresh,
                scope: CapabilityDecisionScope::Live,
            })
        }
    }

    struct ScriptedWorkerRuntime {
        repo_root: PathBuf,
        t1_turns: AtomicUsize,
        handoff_canary: String,
        observed_bases: Mutex<Vec<(String, String)>>,
    }

    #[async_trait]
    impl ExecutionWorkerRuntime for ScriptedWorkerRuntime {
        async fn run_worker_turn(
            &self,
            request: WorkerLaunchRequest,
        ) -> Result<WorkerTurnOutcome, TraitError> {
            self.observed_bases
                .lock()
                .await
                .push((request.plan_thread_id.as_str().to_owned(), request.base_sha.clone()));

            let wt_path = request
                .existing_worktree_path
                .expect("scheduler must provision checkout");
            assert_ne!(wt_path, self.repo_root);
            assert_eq!(request.workspace_root, wt_path);
            assert!(
                request
                    .repo_worktrees
                    .values()
                    .any(|p| PathBuf::from(p) == wt_path)
            );
            assert!(
                matches!(&request.binding, canicode_protocol::p5::ExecutionBinding::ScopedWrite { checkout, .. }
                if PathBuf::from(checkout.as_str()) == wt_path)
            );
            assert_eq!(
                ExecutionGit::new(&wt_path)
                    .run(["rev-parse", "HEAD"])
                    .await
                    .unwrap()
                    .trim(),
                request.base_sha
            );

            let target_file = &request.thread.owned_files[0];
            let full_path = wt_path.join(target_file);
            if let Some(p) = full_path.parent() {
                let _ = std::fs::create_dir_all(p);
            }

            if request.plan_thread_id.as_str() == "T1" {
                let turn = self.t1_turns.fetch_add(1, Ordering::SeqCst);
                if turn == 0 {
                    // First turn hits context stop -> BailoutHandoff with canary handoff text!
                    let _ = std::fs::write(&full_path, "partial T1 work\n");
                    let handoff = serde_json::json!({
                        "threadId": "T1",
                        "continuationIndex": 1,
                        "wordCount": 5,
                        "summary": self.handoff_canary,
                        "changedFiles": [target_file],
                        "verificationResults": "Pending checks.",
                        "remainingWork": "Complete implementation.",
                        "createdAt": "2026-12-27T12:00:00Z"
                    })
                    .to_string();
                    return Ok(WorkerTurnOutcome {
                        status: WorkerTurnStatus::Interrupted,
                        worktree_path: wt_path,
                        tokens_used: 205_000,
                        compaction_warning: false,
                        assistant_output: Some(handoff),
                        test_output: String::new(),
                        observed_target: Some(ObservedTargetV1 {
                            version: TARGET_VERSION_V1,
                            provider_instance_id: Some(ProviderInstanceId::new("ohmypi").unwrap()),
                            driver_kind: None,
                            model: Some(
                                StrictSingleLineId::new("openai-codex/gpt-6.3-astra").unwrap(),
                            ),
                            effort: Some(WireEffortLevel::High),
                        }),
                    });
                }
                let _ = std::fs::write(&full_path, format!("T1 turn {turn} complete\n"));
            } else {
                let _ = std::fs::write(&full_path, "FINAL complete\n");
            }

            Ok(WorkerTurnOutcome {
                status: WorkerTurnStatus::Completed,
                worktree_path: wt_path,
                tokens_used: 45_000,
                compaction_warning: false,
                assistant_output: Some("Done.".to_owned()),
                test_output: "cargo test: ok".to_owned(),
                observed_target: Some(ObservedTargetV1 {
                    version: TARGET_VERSION_V1,
                    provider_instance_id: Some(ProviderInstanceId::new("ohmypi").unwrap()),
                    driver_kind: None,
                    model: Some(StrictSingleLineId::new("openai-codex/gpt-6.3-astra").unwrap()),
                    effort: Some(WireEffortLevel::High),
                }),
            })
        }

        async fn verification_records(
            &self,
            _: &ThreadId,
        ) -> Result<Vec<VerificationCommandRecord>, TraitError> {
            Ok(vec![VerificationCommandRecord {
                command: "cargo test".into(),
                exit_code: 0,
                output_digest: "test-output-digest".into(),
                stdout_tail: "cargo test: ok".into(),
                stderr_tail: String::new(),
                duration_ms: 10,
            }])
        }

        async fn stop_worker(&self, _thread_id: &ThreadId) -> Result<(), TraitError> {
            Ok(())
        }
    }

    fn build_routing_catalog(with_supplied_only_v1: bool) -> RoutingCatalogSnapshot {
        RoutingCatalogSnapshot {
            policy_required: true,
            managed_reviews: true,
            project_default: None,
            providers: vec![RoutingProviderEntry {
                instance_id: ProviderInstanceId::new("ohmypi").unwrap(),
                driver: ProviderDriverKind::new("ohmypi").unwrap(),
                enabled: true,
                installed: true,
                available: true,
                authenticated: true,
                models: vec![RoutingModelEntry {
                    slug: "openai-codex/gpt-6.3-astra".to_owned(),
                    option_descriptors: vec![ProviderOptionDescriptor::Select {
                        id: TrimmedNonEmptyString::new("thinking").unwrap(),
                        label: TrimmedNonEmptyString::new("thinking").unwrap(),
                        description: None,
                        options: ["medium", "high", "xhigh"]
                            .into_iter()
                            .map(|v| ProviderOptionChoice {
                                id: TrimmedNonEmptyString::new(v).unwrap(),
                                label: TrimmedNonEmptyString::new(v).unwrap(),
                                description: None,
                                is_default: None,
                            })
                            .collect(),
                        current_value: Some(TrimmedNonEmptyString::new("high").unwrap()),
                        prompt_injected_values: None,
                        role: Some(SelectProviderOptionRole::Reasoning),
                    }],
                }],
                hidden_models: BTreeSet::new(),
                scoped_profile: Some(IsolationProfileDescriptor {
                    model: "openai-codex/gpt-6.3-astra".to_owned(),
                    efforts: vec!["high".to_owned(), "xhigh".to_owned()],
                    reviewer_efforts: Some(vec!["high".to_owned(), "xhigh".to_owned()]),
                    read_only_disabled: false,
                    existing_worktree: true,
                    supplied_only_v1: with_supplied_only_v1,
                }),
                read_only_profile: None,
                supplied_only_v1_grants: if with_supplied_only_v1 {
                    BTreeMap::from([(
                        "openai-codex/gpt-6.3-astra".to_owned(),
                        vec!["high".to_owned(), "xhigh".to_owned()],
                    )])
                } else {
                    BTreeMap::new()
                },
            }],
        }
    }

    fn two_node_plan_markdown(t1_owned: &str, final_owned: &str, secret_body: &str) -> String {
        let dash = canicode_plan::PLAN_DASH;
        let header = canicode_plan::WAVE_MAP_HEADER;
        format!(
            "# Execution Run Test Plan\n\
## Section A {dash} Wave Map\n\
{header}\n\
| T1 | 0 / None | 1 | 20000 | [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"high\"] | [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"xhigh\"] |\n\
| FINAL | 1 / T1 | 1 | 20000 | [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"high\"] | [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"xhigh\"] |\n\
\n\
## Section C {dash} Micro threads\n\
**Thread 1: Implement core**\n\
- **Wave/Depends On:** 0 / None\n\
- **Run Thread With:** [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"high\"] {dash} Core work\n\
- **Review Subagent Model:** [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"xhigh\"] {dash} Review core\n\
- **Owned Files:** {t1_owned}\n\
- **Est. Peak Context:** 20000\n\
```text\n\
Objective: {secret_body}.\n\
Files to Edit/Create: {t1_owned}\n\
Read-Only Reference Files & Symbols: None\n\
Acceptance Criteria: Unit tests pass.\n\
Verification Commands: cargo test\n\
Context & Compaction Guardrails: Target 150000 tokens; hand off at 180000; stop at 200000.\n\
Deliverables: Handoff Manifest (at most 250 words).\n\
End-of-Cycle Review: One fresh-context reviewer configured to run openai-codex/gpt-6.3-astra xhigh, no inherited history. Pass only acceptance criteria, owned diff and test output. Max 2 fix cycles; rerun verification.\n\
```\n\
\n\
## Section E {dash} Final gate\n\
**Final Thread: Verify integration**\n\
- **Wave/Depends On:** 1 / T1\n\
- **Run Thread With:** [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"high\"] {dash} Final check\n\
- **Review Subagent Model:** [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"xhigh\"] {dash} Review final\n\
- **Owned Files:** {final_owned}\n\
- **Est. Peak Context:** 20000\n\
```text\n\
Objective: Verify full DAG.\n\
Files to Edit/Create: {final_owned}\n\
Read-Only Reference Files & Symbols: {t1_owned}\n\
Acceptance Criteria: All tests pass.\n\
Verification Commands: cargo test\n\
Context & Compaction Guardrails: Target 150000 tokens; hand off at 180000; stop at 200000.\n\
Deliverables: Handoff Manifest (at most 250 words).\n\
End-of-Cycle Review: One fresh-context reviewer configured to run openai-codex/gpt-6.3-astra xhigh, no inherited history. Pass only acceptance criteria, owned diff and test output. Max 2 fix cycles; rerun verification.\n\
```\n"
        )
    }

    #[test]
    fn concurrency_bounds_accept_1_and_16_reject_0_and_17() {
        assert_eq!(ExecutionMaxConcurrency::new(1).unwrap().get(), 1);
        assert_eq!(ExecutionMaxConcurrency::new(16).unwrap().get(), 16);
        assert!(ExecutionMaxConcurrency::new(0).is_err());
        assert!(ExecutionMaxConcurrency::new(17).is_err());
    }

    #[tokio::test]
    async fn review_coordinator_wires_full_lifecycle_enforces_2_fix_cycles_and_supplied_only_v1() {
        let storage = Storage::open(StorageConfig::in_memory()).unwrap();
        let lifecycle = review_lifecycle(&storage);

        let finding_json = serde_json::json!({
            "verdict": "CHANGES_REQUESTED",
            "findings": [{
                "location": "src/a.rs:10",
                "requirement": "must check bounds",
                "consequence": "out-of-bounds panic",
                "proof": "executed",
                "evidence": "test panicked on len=0"
            }]
        })
        .to_string();

        // 1. Incompatible linked-worktree reviewer lacking supplied_only.v1 is rejected BEFORE launch!
        let bad_rt = Arc::new(ScriptedReviewRuntime {
            supports_supplied_only_v1: false,
            outputs: Mutex::new(Vec::new()),
            launched: AtomicUsize::new(0),
        });
        let bad_coord = ReviewCoordinator::new(lifecycle.clone(), bad_rt.clone());
        let pid = ProtocolProjectId::new("proj-1").unwrap();
        let run_id = ExecutionRunId::new("run-rev").unwrap();
        let plans_repo = ExecutionPlansRepository::new(storage.clone());
        let fx = GitFixture::new().await;
        let projects = Arc::new(StaticProjects(BTreeMap::from([(
            "proj-1".to_owned(),
            ProjectRecord {
                project_id: pid.clone(),
                workspace_root: fx.root.clone(),
                deleted_at: None,
            },
        )])));
        let routing = Arc::new(ExecutionPlanRouting::new(
            Arc::new(StaticRoutingCatalog(build_routing_catalog(true))),
            plans_repo.clone(),
            Some(Arc::new(StaticRoutePolicy)),
        ));
        let plans_svc = ExecutionPlansService::new(
            EnvironmentId::new("env-1").unwrap(),
            projects,
            plans_repo,
            routing,
            Arc::new(StaticCommissioning),
        );
        let md = two_node_plan_markdown("src/a.rs", "src/b.rs", "body");
        let checked = plans_svc
            .check(ExecutionPlansCheckInput {
                project_id: pid.clone(),
                source: md.clone(),
                source_thread_id: None,
            })
            .await
            .unwrap();
        let prepared = plans_svc
            .prepare(ExecutionPlansPrepareInput {
                project_id: pid.clone(),
                source: md,
                source_thread_id: None,
                request_id: TrimmedNonEmptyString::new("prep-rev").unwrap(),
                expected_roles_revision: checked.roles_revision,
                expected_policy_snapshot: checked.policy_snapshot,
                expected_bindings: checked.bindings,
            })
            .await
            .unwrap()
            .plan
            .unwrap();
        let thread = prepared.compiled.threads[0].clone();

        let make_node = |fix_cycles: u8| {
            let mut n = pending_node_state(thread.id.clone());
            n.status = ExecutionNodeStatus::Reviewing;
            n.fix_cycles_used = FixCyclesUsed::new(fix_cycles).unwrap();
            n.worktree_path = Some(fx.root.to_string_lossy().into_owned());
            n.head_commit_sha = Some(fx.base_sha.clone());
            n
        };

        let rejected = bad_coord
            .dispatch_isolated_review(ReviewRequest {
                run_id: run_id.clone(),
                parent_thread_id: ThreadId::new("worker-1").unwrap(),
                project_id: pid.clone(),
                thread: thread.clone(),
                node: make_node(0),
                evidence: ReviewerEvidence {
                    acceptance: "acc".to_owned(),
                    owned_diff: "diff".to_owned(),
                    test_output: "ok".to_owned(),
                },
                require_supplied_only_v1: true,
                policy_governed: true,
            })
            .await;
        assert!(matches!(
            rejected,
            Err(ReviewCoordinatorError::Denied {
                code: "SUPPLIED_ONLY_V1_REQUIRED",
                ..
            })
        ));
        assert_eq!(bad_rt.launched.load(Ordering::SeqCst), 0);

        // 2. Full lifecycle across fix cycles 0 -> Fix, 1 -> Fix, 2 -> BlockedHandoff (ceiling!).
        let good_rt = Arc::new(ScriptedReviewRuntime {
            supports_supplied_only_v1: true,
            outputs: Mutex::new(vec![
                finding_json.clone(),
                finding_json.clone(),
                finding_json.clone(),
            ]),
            launched: AtomicUsize::new(0),
        });
        let good_coord = ReviewCoordinator::new(lifecycle, good_rt);

        for (cycle, expected) in [
            (0u8, FixCycleDecisionKind::Fix),
            (1u8, FixCycleDecisionKind::Fix),
            (2u8, FixCycleDecisionKind::BlockedHandoff),
        ] {
            let out = good_coord
                .dispatch_isolated_review(ReviewRequest {
                    run_id: run_id.clone(),
                    parent_thread_id: ThreadId::new("worker-1").unwrap(),
                    project_id: pid.clone(),
                    thread: thread.clone(),
                    node: make_node(cycle),
                    evidence: ReviewerEvidence {
                        acceptance: "acc".to_owned(),
                        owned_diff: "diff".to_owned(),
                        test_output: "ok".to_owned(),
                    },
                    require_supplied_only_v1: true,
                    policy_governed: true,
                })
                .await
                .unwrap();
            assert_eq!(out.decision, expected);
        }

        let objective = format!("{}:{}", run_id.as_str(), thread.id.as_str());
        storage
            .read(move |conn| -> Result<_, crate::storage::StorageError> {
                let mut stmt = conn.prepare(
                    "SELECT aggregate_sequence, event_type, payload_json, decision_kind, decision_ref
                     FROM core_event LEFT JOIN core_hook_audit USING(event_id)
                     WHERE aggregate_id = ?1 ORDER BY aggregate_sequence",
                )?;
                let mut rows = stmt.query([objective])?;
                let mut previous = None;
                let stages = ["core.reserve", "policy.record", "policy.review", "policy.settle_review"];
                for (seq, stage) in stages.into_iter().cycle().take(12).enumerate() {
                    let row = rows.next()?.expect("missing review stage");
                    assert_eq!(row.get::<_, i64>(0)?, seq as i64);
                    assert_eq!(row.get::<_, String>(1)?, stage);
                    let body: String = row.get(2)?;
                    let payload: serde_json::Value = serde_json::from_str(&body).unwrap();
                    assert_eq!(payload.get("previousDigest"), previous.as_ref());
                    assert_eq!(body, crate::policy::canonical_json(&payload));
                    previous = Some(serde_json::Value::String(crate::policy::canonical_digest(&payload)));
                    if matches!(stage, "core.reserve" | "policy.record") {
                        let decision: serde_json::Value =
                            serde_json::from_str(&row.get::<_, String>(4)?).unwrap();
                        assert_eq!(decision["code"], "CORE_ONLY");
                        assert_eq!(decision["implementation"], "builtin");
                        assert_eq!(decision["decision"], row.get::<_, String>(3)?);
                        let (kind, result) = if stage == "core.reserve" {
                            ("allow", serde_json::Value::Null)
                        } else {
                            ("follow_up", serde_json::json!([]))
                        };
                        assert_eq!(decision["decision"], kind);
                        assert_eq!(decision.get("result"), Some(&result));
                    }
                }
                assert!(rows.next()?.is_none());
                let escalations: i64 =
                    conn.query_row("SELECT COUNT(*) FROM policy_escalation", [], |r| r.get(0))?;
                assert_eq!(escalations, 1);
                Ok(())
            })
            .await
            .unwrap();
    }

    async fn repository_case(
        fx: &GitFixture,
        workspace: &std::path::Path,
        declarations: &str,
    ) -> (ExecutionRunScheduler, ExecutionRunsStartInput) {
        let md = three_node_plan_markdown().replacen(
            "## Section A",
            &format!("## Repositories\n{declarations}\n## Section A"),
            1,
        );
        let (scheduler, start) = prepared_case(
            workspace.to_owned(),
            md,
            scheduler_storage(),
            Arc::new(SiblingWorker::new(fx, None)),
            reviewer(false),
            1,
        )
        .await;
        let scheduler = scheduler
            .with_worktree_root(fx._tmp.path().join("nodes"))
            .with_auto_drive(false);
        (scheduler, start)
    }

    async fn first_checkouts(
        scheduler: ExecutionRunScheduler,
        run: ExecutionRun,
    ) -> BTreeMap<String, String> {
        tokio::spawn(async move {
            let thread = PlanThreadId::new("T1").unwrap();
            let mut after = scheduler
                .execute_node(&run.project_id, &run.id, &thread, 1)
                .await
                .unwrap();
            let node = after.nodes.remove(&thread).unwrap();
            assert_eq!(node.node.status, ExecutionNodeStatus::Passed);
            node.repo_worktrees
        })
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn scheduler_e2e_immutable_root_sha_plain_folder() {
        let fx = GitFixture::new().await;
        let parent = fx._tmp.path();
        let other = parent.join("alpha");
        GitFixture::init_repo(&other, &fx._tmp).await;
        let alpha = ExecutionGit::new(&other);
        alpha
            .run(["commit", "--allow-empty", "-qm", "alpha"])
            .await
            .unwrap();
        let alpha_sha = alpha.run(["rev-parse", "HEAD"]).await.unwrap();
        assert_ne!(alpha_sha.trim(), fx.base_sha);

        let declarations = format!("- beta: {}\n- alpha: {}", fx.root.display(), other.display());
        let (scheduler, mut start) = repository_case(&fx, parent, &declarations).await;
        start.base_branch_ref = GitRefName::new("not-a-child-branch").unwrap();
        let run = scheduler.start(start).await.unwrap().run;
        let beta = fx.git();
        for git in [&beta, &alpha] {
            git.run(["commit", "--allow-empty", "-qm", "advance"])
                .await
                .unwrap();
        }
        let saved = scheduler.repository().get_stored_inputs(&run.id).await.unwrap().unwrap();
        assert_eq!(saved.record.root_sha.as_str(), fx.base_sha);
        assert_eq!(saved.root_shas["beta"].as_str(), fx.base_sha);
        assert_eq!(saved.root_shas["alpha"].as_str(), alpha_sha.trim());

        let trees = first_checkouts(scheduler, run).await;
        for (id, git) in [("beta", beta), ("alpha", alpha)] {
            let pinned = saved.root_shas[id].as_str();
            let checkout = ExecutionGit::new(&trees[id]);
            assert_ne!(git.run(["rev-parse", "HEAD"]).await.unwrap().trim(), pinned);
            assert_eq!(checkout.run(["rev-parse", "HEAD"]).await.unwrap().trim(), pinned);
        }
    }

    #[tokio::test]
    async fn scheduler_e2e_immutable_root_sha_explicit_workspace() {
        let fx = GitFixture::new().await;
        let tip = fx.branch_commit("other", "other", "not main").await;
        let declarations = format!("- workspace: {}", fx.root.display());
        let (scheduler, start) = repository_case(&fx, &fx.root, &declarations).await;
        let repo = scheduler.repository();
        let epoch = repo.storage().write_epoch();
        let mut missing = start.clone();
        missing.base_branch_ref = GitRefName::new("missing").unwrap();
        assert!(matches!(scheduler.start(missing).await, Err(SchedulerError::BaseRef(_))));
        assert_eq!(repo.storage().write_epoch(), epoch);

        let run = scheduler.start(start).await.unwrap().run;
        fx.git().run(["branch", "-f", "main", &tip]).await.unwrap();
        let saved = repo.get_stored_inputs(&run.id).await.unwrap().unwrap();
        assert!(saved.record.compiled.repositories.is_empty() && saved.root_shas.is_empty());
        assert_eq!(saved.record.root_sha.as_str(), fx.base_sha);
        let trees = first_checkouts(scheduler, run).await;
        let checkout = ExecutionGit::new(&trees["workspace"]);
        assert_eq!(checkout.run(["rev-parse", "HEAD"]).await.unwrap().trim(), fx.base_sha);
    }

    #[tokio::test]
    async fn scheduler_e2e_immutable_root_sha_read_only_project() {
        let fx = GitFixture::new().await;
        let project = fx._tmp.path().join("docs");
        let main = GitFixture::init_repo(&project, &fx._tmp).await;
        let app = fx.branch_commit("work", "change", "app").await;
        let declarations = format!(
            "- app: {}\n- docs: {} (read-only)",
            fx.root.display(),
            project.display()
        );
        #[cfg(unix)]
        let registered = {
            let link = fx._tmp.path().join("docs-link");
            std::os::unix::fs::symlink(&project, &link).unwrap();
            link
        };
        #[cfg(not(unix))]
        let registered = project.clone();
        let (scheduler, start) = repository_case(&fx, &registered, &declarations).await;
        let storage = scheduler.repository().storage();
        let epoch = storage.write_epoch();
        assert!(scheduler.start(start.clone()).await.is_err());
        assert_eq!(storage.write_epoch(), epoch);

        let tracked = serde_json::json!([{ "name": "app", "path": fx.root }]).to_string();
        let workspace = registered.into_os_string().into_string().unwrap();
        let id = start.project_id.clone();
        storage
            .write(move |conn| -> Result<_, crate::storage::StorageError> {
                conn.execute(
                    "INSERT INTO projection_projects
                        (project_id, title, workspace_root, scripts_json, created_at, updated_at, tracked_folders_json)
                     VALUES (?1, 'Docs', ?2, '[]', '2026-01-01', '2026-01-01', ?3)",
                    [id.as_str(), &workspace, &tracked],
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let run = scheduler.start(start).await.unwrap().run;
        let saved = scheduler.repository().get_stored_inputs(&run.id).await.unwrap().unwrap();
        assert_eq!(saved.record.root_sha.as_str(), main);
        assert_eq!(saved.root_shas["docs"].as_str(), main);
        assert_eq!(saved.root_shas["app"].as_str(), app);

        std::fs::write(project.join("protected"), "advanced").unwrap();
        ExecutionGit::new(&project)
            .run(["commit", "-qam", "advance docs"])
            .await
            .unwrap();
        let trees = first_checkouts(scheduler, run).await;
        let snapshot = PathBuf::from(&trees["docs"]).join("protected");
        assert_eq!(std::fs::read_to_string(snapshot).unwrap(), "base\n");
    }

    #[tokio::test]
    async fn scheduler_rejects_another_registered_worktrees_gitfile() {
        let fx = GitFixture::new().await;
        let parent = fx._tmp.path();
        let a = parent.join("a");
        let b = parent.join("b");
        let other = fx.branch_commit("other", "other", "different HEAD").await;
        for (root, sha) in [(&a, &other), (&b, &fx.base_sha)] {
            fx.git()
                .run(["worktree", "add", "--detach", root.to_str().unwrap(), sha])
                .await
                .unwrap();
        }
        let (scheduler, start) = repository_case(&fx, parent, &format!("- b: {}", b.display())).await;
        let gitfile = b.join(".git");
        let original = std::fs::read(&gitfile).unwrap();
        std::fs::copy(a.join(".git"), &gitfile).unwrap();
        let repo = scheduler.repository();
        let epoch = repo.storage().write_epoch();
        assert!(scheduler.start(start.clone()).await.is_err());
        assert_eq!(repo.storage().write_epoch(), epoch);

        std::fs::write(gitfile, original).unwrap();
        let run = scheduler.start(start).await.unwrap().run;
        let saved = repo.get_stored_inputs(&run.id).await.unwrap().unwrap();
        assert_eq!(saved.root_shas["b"].as_str(), fx.base_sha);
    }

    #[tokio::test]
    async fn scheduler_rejects_invalid_repository_bindings_before_creating_a_run() {
        let fx = GitFixture::new().await;
        let parent = fx._tmp.path();
        let external = GitFixture::new().await;
        let copy = parent.join("copy");
        std::fs::create_dir(&copy).unwrap();
        std::fs::write(copy.join(".git"), format!("gitdir: {}/.git\n", fx.root.display())).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&external.root, parent.join("escape")).unwrap();
        let root = fx.root.display();
        for declarations in [
            String::new(),
            format!("- app: {root} (read-only)"),
            format!("- app: {root}\n- alias: {root}"),
            format!("- app: {root}\n- missing: {}/missing (read-only)", parent.display()),
            format!("- subdir: {root}/src"),
            format!("- copy: {}", copy.display()),
            format!("- external: {}", external.root.display()),
            #[cfg(unix)]
            format!("- escape: {}/escape", parent.display()),
        ] {
            let (scheduler, start) = repository_case(&fx, parent, &declarations).await;
            let storage = scheduler.repository().storage();
            let epoch = storage.write_epoch();
            assert!(scheduler.start(start).await.is_err(), "{declarations}");
            assert_eq!(storage.write_epoch(), epoch, "{declarations}");
        }
    }

    #[tokio::test]
    async fn scheduler_e2e_immutable_root_sha_option_b_revisions_osc_7501_redaction_and_recovery() {
        let fx = GitFixture::new().await;
        let storage = scheduler_storage();
        let plans_repo = ExecutionPlansRepository::new(storage.clone());
        let runs_repo = ExecutionRunsRepository::new(storage.clone());
        let inv_repo = InvocationRepository::new(storage.clone());
        let pid = ProtocolProjectId::new("proj-1").unwrap();

        let projects = Arc::new(StaticProjects(BTreeMap::from([(
            "proj-1".to_owned(),
            ProjectRecord {
                project_id: pid.clone(),
                workspace_root: fx.root.clone(),
                deleted_at: None,
            },
        )])));
        let routing = Arc::new(ExecutionPlanRouting::new(
            Arc::new(StaticRoutingCatalog(build_routing_catalog(true))),
            plans_repo.clone(),
            Some(Arc::new(StaticRoutePolicy)),
        ));
        let plans_svc = ExecutionPlansService::new(
            EnvironmentId::new("env-1").unwrap(),
            projects.clone(),
            plans_repo.clone(),
            routing.clone(),
            Arc::new(StaticCommissioning),
        );

        let canary_owned = "src/canary_secret_owned_file.rs";
        let canary_plan_body = "CANARY_PLAN_MARKDOWN_SECRET_XYZ";
        let canary_handoff = "CANARY_HANDOFF_TEXT_SECRET_ABC";
        let md = two_node_plan_markdown(canary_owned, "src/final_gate.rs", canary_plan_body);
        let checked = plans_svc
            .check(ExecutionPlansCheckInput {
                project_id: pid.clone(),
                source: md.clone(),
                source_thread_id: None,
            })
            .await
            .unwrap();
        let prepared = plans_svc
            .prepare(ExecutionPlansPrepareInput {
                project_id: pid.clone(),
                source: md,
                source_thread_id: None,
                request_id: TrimmedNonEmptyString::new("prep-sched-1").unwrap(),
                expected_roles_revision: checked.roles_revision,
                expected_policy_snapshot: checked.policy_snapshot.clone(),
                expected_bindings: checked.bindings,
            })
            .await
            .unwrap()
            .plan
            .unwrap();

        let (_guard, trace_log) = crate::execution_plans::trace_capture::start();

        let lifecycle = review_lifecycle(&storage);
        let review_rt = Arc::new(ScriptedReviewRuntime {
            supports_supplied_only_v1: true,
            outputs: Mutex::new(vec![
                // T1 review 1 returns a blocking finding -> Fix cycle 1!
                serde_json::json!({
                    "verdict": "CHANGES_REQUESTED",
                    "findings": [{
                        "location": "src/canary_secret_owned_file.rs:1",
                        "requirement": "must finalize",
                        "consequence": "incomplete",
                        "proof": "executed",
                        "evidence": "checked"
                    }]
                })
                .to_string(),
            ]),
            launched: AtomicUsize::new(0),
        });
        let coordinator = Arc::new(ReviewCoordinator::new(lifecycle, review_rt));
        let worker_rt = Arc::new(ScriptedWorkerRuntime {
            repo_root: fx.root.clone(),
            t1_turns: AtomicUsize::new(0),
            handoff_canary: canary_handoff.to_owned(),
            observed_bases: Mutex::new(Vec::new()),
        });
        let osc = Arc::new(SpyOscSink::new());

        let make_scheduler = |routing| {
            ExecutionRunScheduler::new(
                runs_repo.clone(),
                plans_repo.clone(),
                projects.clone(),
                routing,
                inv_repo.clone(),
                coordinator.clone(),
                worker_rt.clone(),
                osc.clone(),
            )
        };
        let start = ExecutionRunsStartInput {
            project_id: pid.clone(),
            request_id: TrimmedNonEmptyString::new("run-req-1").unwrap(),
            prepared_plan_id: TrimmedNonEmptyString::new(prepared.plan_id.as_str()).unwrap(),
            base_branch_ref: GitRefName::new("main").unwrap(),
            max_concurrency: ExecutionMaxConcurrency::new(2).unwrap(),
            expected_roles_revision: prepared.compiled.roles_revision,
            expected_policy_snapshot: prepared.compiled.policy_snapshot.clone(),
        };
        let disabled = make_scheduler(routing.clone()).with_enabled_override(false);
        assert!(matches!(
            disabled.start(start.clone()).await,
            Err(SchedulerError::FeatureDisabled)
        ));

        // The reviewer grant can disappear between prepare and start.
        let incompatible = make_scheduler(Arc::new(ExecutionPlanRouting::new(
            Arc::new(StaticRoutingCatalog(build_routing_catalog(false))),
            plans_repo.clone(),
            Some(Arc::new(StaticRoutePolicy)),
        )))
        .with_enabled_override(true);
        let epoch = storage.write_epoch();
        assert!(matches!(
            incompatible.start(start.clone()).await,
            Err(SchedulerError::Failed(reason)) if reason.contains("supplied_only.v1")
        ));
        assert_eq!(storage.write_epoch(), epoch);
        assert!(worker_rt.observed_bases.lock().await.is_empty());

        let scheduler = make_scheduler(routing)
            .with_enabled_override(true)
            .with_auto_drive(false);
        let started = scheduler.start(start).await.unwrap().run;
        let run_id = started.id.clone();
        let saved_inputs = runs_repo.get_stored_inputs(&run_id).await.unwrap().unwrap();
        assert_eq!(saved_inputs.record.root_sha.as_str(), fx.base_sha);
        assert!(saved_inputs.record.compiled.repositories.is_empty() && saved_inputs.root_shas.is_empty());

        // Advance `main` AFTER start to prove immutable root_sha immunity!
        fx.git().run(["switch", "-q", "main"]).await.unwrap();
        fx.write_file("unrelated_branch_advance", "moved main\n");
        fx.git().run(["add", "-A"]).await.unwrap();
        fx.git().run(["commit", "-q", "-m", "Advance main"]).await.unwrap();
        let moved_main = fx.git().run(["rev-parse", "main"]).await.unwrap().trim().to_owned();
        assert_ne!(moved_main, fx.base_sha);

        // Pause -> Resume -> verify CAS mismatch rejected.
        let paused = scheduler
            .pause(ExecutionRunsPauseInput {
                project_id: pid.clone(),
                run_id: run_id.clone(),
                expected_revision: started.revision,
            })
            .await
            .unwrap()
            .run;
        assert_eq!(paused.status, ExecutionRunStatus::Paused);
        let stale_resume = scheduler
            .resume(ExecutionRunsResumeInput {
                project_id: pid.clone(),
                run_id: run_id.clone(),
                expected_revision: 0,
            })
            .await;
        assert!(matches!(
            stale_resume,
            Err(SchedulerError::Conflict(ExecutionRunConflictReason::Revision))
        ));
        let resumed = scheduler
            .resume(ExecutionRunsResumeInput {
                project_id: pid.clone(),
                run_id: run_id.clone(),
                expected_revision: paused.revision,
            })
            .await
            .unwrap()
            .run;
        assert_eq!(resumed.status, ExecutionRunStatus::Running);

        // Give each attempt its own task, as in production, without driving the next wave.
        let drive = |thread: &'static str| {
            let scheduler = scheduler.clone();
            let project = pid.clone();
            let run = run_id.clone();
            tokio::spawn(async move {
                scheduler
                    .execute_node(&project, &run, &PlanThreadId::new(thread).unwrap(), 1)
                    .await
                    .unwrap()
            })
        };
        let after_t1 = drive("T1").await.unwrap();
        assert_eq!(
            after_t1.nodes[&PlanThreadId::new("T1").unwrap()]
                .node
                .status,
            ExecutionNodeStatus::Passed
        );
        assert_eq!(
            after_t1.nodes[&PlanThreadId::new("T1").unwrap()]
                .node
                .handoffs
                .len(),
            1
        );
        assert_eq!(
            after_t1.nodes[&PlanThreadId::new("T1").unwrap()]
                .node
                .fix_cycles_used
                .get(),
            1
        );
        assert_eq!(
            after_t1.nodes[&PlanThreadId::new("FINAL").unwrap()]
                .node
                .status,
            ExecutionNodeStatus::Assembling
        );

        // Prove T1 used immutable root_sha (NOT moved_main!).
        let bases = worker_rt.observed_bases.lock().await.clone();
        assert!(bases.iter().any(|(tid, sha)| tid == "T1" && sha == &fx.base_sha));
        assert!(bases.iter().all(|(_, sha)| sha != &moved_main));

        let completed = drive("FINAL").await.unwrap();
        assert_eq!(completed.status, ExecutionRunStatus::Completed);
        assert!(completed.completed_at.is_some());

        // Verify Option B `execution_run_revisions` replay:
        // 1) afterRevision = None returns full snapshot
        let full_snap = scheduler
            .events(ExecutionRunsEventsInput {
                project_id: pid.clone(),
                run_id: run_id.clone(),
                after_revision: None,
            })
            .await
            .unwrap();
        assert_eq!(full_snap.events.len(), 1);
        assert_eq!(full_snap.events[0].changed_nodes.len(), 2);

        // 2) afterRevision = Some(0) returns strictly contiguous deltas 1..=current, passing protocol validator!
        let deltas = scheduler
            .events(ExecutionRunsEventsInput {
                project_id: pid.clone(),
                run_id: run_id.clone(),
                after_revision: Some(0),
            })
            .await
            .unwrap();
        assert_eq!(deltas.events.len() as u64, completed.revision);
        for (index, delta) in deltas.events.iter().enumerate() {
            assert_eq!(delta.run.revision, index as u64 + 1);
            assert_eq!(delta.run.id, run_id);
        }
        assert_eq!(
            full_snap.events[0].approval_receipts,
            completed.approval_receipts
        );
        assert_eq!(completed.approval_receipts.len(), 2);
        assert!(
            completed
                .phase_states
                .iter()
                .all(|p| p.status == Phase::Approved)
        );

        // 3) afterRevision = Some(current) -> empty
        let caught_up = scheduler
            .events(ExecutionRunsEventsInput {
                project_id: pid.clone(),
                run_id: run_id.clone(),
                after_revision: Some(completed.revision),
            })
            .await
            .unwrap();
        assert!(caught_up.events.is_empty());

        // 4) afterRevision = Some(current + 1) -> FutureRevision error!
        let future_err = scheduler
            .events(ExecutionRunsEventsInput {
                project_id: pid.clone(),
                run_id: run_id.clone(),
                after_revision: Some(completed.revision + 1),
            })
            .await;
        assert!(matches!(future_err, Err(SchedulerError::FutureRevision { .. })));

        // A replay gap must return a complete, explicitly marked resync snapshot.
        let rid_del = run_id.as_str().to_owned();
        storage
            .write_tx(move |tx| -> Result<(), crate::storage::StorageError> {
                tx.execute(
                    "DELETE FROM execution_run_revisions WHERE run_id = ?1 AND revision = 2",
                    rusqlite::params![rid_del],
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let gap = scheduler
            .events(ExecutionRunsEventsInput {
                project_id: pid.clone(),
                run_id: run_id.clone(),
                after_revision: Some(0),
            })
            .await
            .unwrap();
        assert!(gap.events[0].resync_required);
        assert_eq!(gap.events[0].approval_receipts, completed.approval_receipts);

        // get & list
        assert!(
            scheduler
                .get(ExecutionRunsGetInput {
                    project_id: pid.clone(),
                    run_id: run_id.clone(),
                })
                .await
                .unwrap()
                .run
                .is_some()
        );
        assert_eq!(
            scheduler
                .list(ExecutionRunsListInput {
                    project_id: pid.clone(),
                    cursor: None,
                    limit: None,
                })
                .await
                .unwrap()
                .runs
                .len(),
            1
        );

        // OSC 7501 status transitions verified (Running, Attention, Progress, Idle + clear_status)
        let osc_kinds: Vec<OscStatusKind> = osc
            .updates
            .lock()
            .unwrap()
            .iter()
            .map(|u| u.kind)
            .collect();
        assert!(osc_kinds.contains(&OscStatusKind::Running));
        assert!(osc_kinds.contains(&OscStatusKind::Attention));
        assert!(osc_kinds.contains(&OscStatusKind::Progress));
        assert!(osc_kinds.contains(&OscStatusKind::Idle));
        assert!(!osc.cleared.lock().unwrap().is_empty());

        // Start a second run, simulate reboot while T1 is Assembling -> recovery fails active node
        // WITHOUT relaunching, emits Error OSC, and operator can retryNode or cancel!
        let run2 = scheduler
            .start(ExecutionRunsStartInput {
                project_id: pid.clone(),
                request_id: TrimmedNonEmptyString::new("run-req-2").unwrap(),
                prepared_plan_id: TrimmedNonEmptyString::new(prepared.plan_id.as_str()).unwrap(),
                base_branch_ref: GitRefName::new("main").unwrap(),
                max_concurrency: ExecutionMaxConcurrency::new(1).unwrap(),
                expected_roles_revision: prepared.compiled.roles_revision,
                expected_policy_snapshot: prepared.compiled.policy_snapshot.clone(),
            })
            .await
            .unwrap()
            .run;
        let recovered_count = scheduler.recover_active_runs_on_startup().await.unwrap();
        assert_eq!(recovered_count, 1);
        let after_recover = scheduler
            .get(ExecutionRunsGetInput {
                project_id: pid.clone(),
                run_id: run2.id.clone(),
            })
            .await
            .unwrap()
            .run
            .unwrap();
        assert_eq!(after_recover.status, ExecutionRunStatus::Failed);
        assert_eq!(
            after_recover.nodes[&PlanThreadId::new("T1").unwrap()]
                .node
                .status,
            ExecutionNodeStatus::Failed
        );
        assert_eq!(
            after_recover.nodes[&PlanThreadId::new("FINAL").unwrap()]
                .node
                .status,
            ExecutionNodeStatus::Blocked
        );
        let retried = scheduler
            .retry_node(ExecutionRunsRetryNodeInput {
                project_id: pid.clone(),
                run_id: run2.id.clone(),
                expected_revision: after_recover.revision,
                plan_thread_id: PlanThreadId::new("T1").unwrap(),
            })
            .await
            .unwrap()
            .run;
        assert_eq!(retried.status, ExecutionRunStatus::Running);
        let cancelled = scheduler
            .cancel(ExecutionRunsCancelInput {
                project_id: pid.clone(),
                run_id: run2.id.clone(),
                expected_revision: retried.revision,
            })
            .await
            .unwrap()
            .run;
        assert_eq!(cancelled.status, ExecutionRunStatus::Cancelled);

        // Verify ALL 8 executionRuns.* spans were recorded and ZERO sensitive canaries leaked!
        let joined = trace_log.lock().unwrap().join("\n");
        for span_name in [
            "executionRuns.start",
            "executionRuns.get",
            "executionRuns.list",
            "executionRuns.pause",
            "executionRuns.resume",
            "executionRuns.cancel",
            "executionRuns.retryNode",
            "executionRuns.events",
        ] {
            assert!(joined.contains(span_name), "missing span {span_name}");
        }
        assert!(!joined.contains(canary_plan_body), "plan Markdown leaked: {joined}");
        assert!(!joined.contains(canary_owned), "owned file path leaked: {joined}");
        assert!(!joined.contains(canary_handoff), "handoff text leaked: {joined}");

        // OSC messages also never leak sensitive canaries.
        let osc_msgs: String = osc
            .updates
            .lock()
            .unwrap()
            .iter()
            .filter_map(|u| u.message.as_deref())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(!osc_msgs.contains(canary_plan_body));
        assert!(!osc_msgs.contains(canary_owned));
        assert!(!osc_msgs.contains(canary_handoff));
    }

    fn three_node_plan_markdown() -> String {
        let dash = canicode_plan::PLAN_DASH;
        let header = canicode_plan::WAVE_MAP_HEADER;
        format!(
            "# Parallel Root Test Plan\n\
## Section A {dash} Wave Map\n\
{header}\n\
| T1 | 0 / None | 1 | 20000 | [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"high\"] | [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"xhigh\"] |\n\
| T2 | 0 / None | 1 | 20000 | [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"high\"] | [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"xhigh\"] |\n\
| FINAL | 1 / T1, T2 | 1 | 20000 | [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"high\"] | [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"xhigh\"] |\n\
\n\
## Section C {dash} Micro threads\n\
**Thread 1: First root**\n\
- **Wave/Depends On:** 0 / None\n\
- **Run Thread With:** [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"high\"] {dash} First root\n\
- **Review Subagent Model:** [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"xhigh\"] {dash} Review T1\n\
- **Owned Files:** src/t1.rs\n\
- **Est. Peak Context:** 20000\n\
```text\n\
Objective: First root.\n\
Files to Edit/Create: src/t1.rs\n\
Read-Only Reference Files & Symbols: None\n\
Acceptance Criteria: Unit tests pass.\n\
Verification Commands: cargo test\n\
Context & Compaction Guardrails: Target 150000 tokens; hand off at 180000; stop at 200000.\n\
Deliverables: Handoff Manifest (at most 250 words).\n\
End-of-Cycle Review: One fresh-context reviewer configured to run openai-codex/gpt-6.3-astra xhigh, no inherited history. Pass only acceptance criteria, owned diff and test output. Max 2 fix cycles; rerun verification.\n\
```\n\
\n\
**Thread 2: Second root**\n\
- **Wave/Depends On:** 0 / None\n\
- **Run Thread With:** [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"high\"] {dash} Second root\n\
- **Review Subagent Model:** [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"xhigh\"] {dash} Review T2\n\
- **Owned Files:** src/t2.rs\n\
- **Est. Peak Context:** 20000\n\
```text\n\
Objective: Second root.\n\
Files to Edit/Create: src/t2.rs\n\
Read-Only Reference Files & Symbols: None\n\
Acceptance Criteria: Unit tests pass.\n\
Verification Commands: cargo test\n\
Context & Compaction Guardrails: Target 150000 tokens; hand off at 180000; stop at 200000.\n\
Deliverables: Handoff Manifest (at most 250 words).\n\
End-of-Cycle Review: One fresh-context reviewer configured to run openai-codex/gpt-6.3-astra xhigh, no inherited history. Pass only acceptance criteria, owned diff and test output. Max 2 fix cycles; rerun verification.\n\
```\n\
\n\
## Section E {dash} Final gate\n\
**Final Thread: Verify all**\n\
- **Wave/Depends On:** 1 / T1, T2\n\
- **Run Thread With:** [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"high\"] {dash} Final gate\n\
- **Review Subagent Model:** [\"ohmypi\",\"openai-codex/gpt-6.3-astra\",\"xhigh\"] {dash} Review final\n\
- **Owned Files:** src/final.rs\n\
- **Est. Peak Context:** 20000\n\
```text\n\
Objective: Final gate.\n\
Files to Edit/Create: src/final.rs\n\
Read-Only Reference Files & Symbols: src/t1.rs, src/t2.rs\n\
Acceptance Criteria: All tests pass.\n\
Verification Commands: cargo test\n\
Context & Compaction Guardrails: Target 150000 tokens; hand off at 180000; stop at 200000.\n\
Deliverables: Handoff Manifest (at most 250 words).\n\
End-of-Cycle Review: One fresh-context reviewer configured to run openai-codex/gpt-6.3-astra xhigh, no inherited history. Pass only acceptance criteria, owned diff and test output. Max 2 fix cycles; rerun verification.\n\
```\n"
        )
    }

    #[tokio::test]
    async fn scheduler_auto_drive_launches_workers_and_completes_dag_automatically() {
        let fx = GitFixture::new().await;
        let storage = scheduler_storage();
        let pid = ProtocolProjectId::new("proj-auto").unwrap();
        let projects = Arc::new(StaticProjects(BTreeMap::from([(
            pid.as_str().to_owned(),
            ProjectRecord {
                project_id: pid.clone(),
                workspace_root: fx.root.clone(),
                deleted_at: None,
            },
        )])));
        let plans_repo = ExecutionPlansRepository::new(storage.clone());
        let runs_repo = ExecutionRunsRepository::new(storage.clone());
        let inv_repo = InvocationRepository::new(storage.clone());
        let routing = Arc::new(ExecutionPlanRouting::new(
            Arc::new(StaticRoutingCatalog(build_routing_catalog(true))),
            plans_repo.clone(),
            Some(Arc::new(StaticRoutePolicy)),
        ));
        let plans_svc = ExecutionPlansService::new(
            EnvironmentId::new("env-1").unwrap(),
            projects.clone(),
            plans_repo.clone(),
            routing.clone(),
            Arc::new(StaticCommissioning),
        );
        let md = two_node_plan_markdown("src/t1.rs", "src/final.rs", "auto drive test");
        let checked = plans_svc
            .check(ExecutionPlansCheckInput {
                project_id: pid.clone(),
                source: md.clone(),
                source_thread_id: None,
            })
            .await
            .unwrap();
        let prepared = plans_svc
            .prepare(ExecutionPlansPrepareInput {
                project_id: pid.clone(),
                source: md,
                source_thread_id: None,
                request_id: TrimmedNonEmptyString::new("prep-auto").unwrap(),
                expected_roles_revision: checked.roles_revision,
                expected_policy_snapshot: checked.policy_snapshot,
                expected_bindings: checked.bindings,
            })
            .await
            .unwrap()
            .plan
            .unwrap();

        let lifecycle = review_lifecycle(&storage);
        let review_rt = Arc::new(ScriptedReviewRuntime {
            supports_supplied_only_v1: true,
            outputs: Mutex::new(Vec::new()),
            launched: AtomicUsize::new(0),
        });
        let worker_rt = Arc::new(ScriptedWorkerRuntime {
            repo_root: fx.root.clone(),
            t1_turns: AtomicUsize::new(1), // skip handoff turn; complete directly
            handoff_canary: "none".to_owned(),
            observed_bases: Mutex::new(Vec::new()),
        });
        let osc = Arc::new(SpyOscSink::new());

        // Default auto_drive = true! No manual execute_node calls!
        let scheduler = ExecutionRunScheduler::new(
            runs_repo,
            plans_repo,
            projects,
            routing,
            inv_repo,
            Arc::new(ReviewCoordinator::new(lifecycle, review_rt)),
            worker_rt,
            osc,
        )
        .with_enabled_override(true);

        let started = scheduler
            .start(ExecutionRunsStartInput {
                project_id: pid.clone(),
                request_id: TrimmedNonEmptyString::new("auto-run-1").unwrap(),
                prepared_plan_id: TrimmedNonEmptyString::new(prepared.plan_id.as_str()).unwrap(),
                base_branch_ref: GitRefName::new("main").unwrap(),
                max_concurrency: ExecutionMaxConcurrency::new(2).unwrap(),
                expected_roles_revision: prepared.compiled.roles_revision,
                expected_policy_snapshot: prepared.compiled.policy_snapshot,
            })
            .await
            .unwrap()
            .run;

        scheduler.wait_for_run_quiescent(&started.id).await;

        let final_run = scheduler
            .get(ExecutionRunsGetInput {
                project_id: pid,
                run_id: started.id,
            })
            .await
            .unwrap()
            .run.unwrap();
        assert_eq!(final_run.status, ExecutionRunStatus::Completed);
        assert!(final_run.completed_at.is_some());
        assert_eq!(
            final_run.nodes[&PlanThreadId::new("T1").unwrap()]
                .node
                .status,
            ExecutionNodeStatus::Passed
        );
        assert_eq!(
            final_run.nodes[&PlanThreadId::new("FINAL").unwrap()]
                .node
                .status,
            ExecutionNodeStatus::Passed
        );
    }

    struct GatedReviewRuntime {
        inner: ScriptedReviewRuntime,
        started: tokio::sync::Notify,
        release: tokio::sync::Notify,
        gate_first: AtomicBool,
        gate_bind: AtomicBool,
        disconnect: AtomicBool,
    }
    #[async_trait]
    impl ReviewRuntime for GatedReviewRuntime {
        async fn bind(&self, target: &ReviewTargetSpec) -> Result<BoundReviewWorker, TraitError> {
            if self.gate_bind.swap(false, Ordering::SeqCst) {
                self.started.notify_one();
                self.release.notified().await;
            }
            self.inner.bind(target).await
        }
        async fn start_fresh_session(
            &self,
            session: ReviewSessionLaunch,
        ) -> Result<(), TraitError> {
            self.inner.start_fresh_session(session).await
        }
        async fn await_result(
            &self,
            reviewer_thread_id: &ThreadId,
        ) -> Result<ReviewCompletion, TraitError> {
            if self.disconnect.load(Ordering::SeqCst) {
                return Err(TraitError::Unavailable("review disconnected".into()));
            }
            if self.gate_first.swap(false, Ordering::SeqCst) {
                self.started.notify_one();
                self.release.notified().await;
            }
            self.inner.await_result(reviewer_thread_id).await
        }
    }

    #[tokio::test]
    async fn scheduler_paused_restart_resume_launches_remaining_node_once_with_attempt_one() {
        let fx = GitFixture::new().await;
        let storage = scheduler_storage();
        let pid = ProtocolProjectId::new("proj-resume").unwrap();
        let projects = Arc::new(StaticProjects(BTreeMap::from([(
            pid.as_str().to_owned(),
            ProjectRecord {
                project_id: pid.clone(),
                workspace_root: fx.root.clone(),
                deleted_at: None,
            },
        )])));
        let plans_repo = ExecutionPlansRepository::new(storage.clone());
        let runs_repo = ExecutionRunsRepository::new(storage.clone());
        let inv_repo = InvocationRepository::new(storage.clone());
        let routing = Arc::new(ExecutionPlanRouting::new(
            Arc::new(StaticRoutingCatalog(build_routing_catalog(true))),
            plans_repo.clone(),
            Some(Arc::new(StaticRoutePolicy)),
        ));
        let plans_svc = ExecutionPlansService::new(
            EnvironmentId::new("env-1").unwrap(),
            projects.clone(),
            plans_repo.clone(),
            routing.clone(),
            Arc::new(StaticCommissioning),
        );
        let md = two_node_plan_markdown("src/t1.rs", "src/final.rs", "paused resume test");
        let checked = plans_svc
            .check(ExecutionPlansCheckInput {
                project_id: pid.clone(),
                source: md.clone(),
                source_thread_id: None,
            })
            .await
            .unwrap();
        let prepared = plans_svc
            .prepare(ExecutionPlansPrepareInput {
                project_id: pid.clone(),
                source: md,
                source_thread_id: None,
                request_id: TrimmedNonEmptyString::new("prep-resume").unwrap(),
                expected_roles_revision: checked.roles_revision,
                expected_policy_snapshot: checked.policy_snapshot,
                expected_bindings: checked.bindings,
            })
            .await
            .unwrap()
            .plan
            .unwrap();

        let review_rt = reviewer(true);
        let worker_rt = Arc::new(ScriptedWorkerRuntime {
            repo_root: fx.root.clone(),
            t1_turns: AtomicUsize::new(1),
            handoff_canary: "none".to_owned(),
            observed_bases: Mutex::new(Vec::new()),
        });
        let make_scheduler = || {
            ExecutionRunScheduler::new(
                runs_repo.clone(),
                plans_repo.clone(),
                projects.clone(),
                routing.clone(),
                inv_repo.clone(),
                Arc::new(ReviewCoordinator::new(
                    review_lifecycle(&storage),
                    review_rt.clone(),
                )),
                worker_rt.clone(),
                Arc::new(SpyOscSink::new()),
            )
            .with_enabled_override(true)
        };

        let scheduler = make_scheduler();
        let started = scheduler
            .start(ExecutionRunsStartInput {
                project_id: pid.clone(),
                request_id: TrimmedNonEmptyString::new("resume-run-1").unwrap(),
                prepared_plan_id: TrimmedNonEmptyString::new(prepared.plan_id.as_str()).unwrap(),
                base_branch_ref: GitRefName::new("main").unwrap(),
                max_concurrency: ExecutionMaxConcurrency::new(1).unwrap(),
                expected_roles_revision: prepared.compiled.roles_revision,
                expected_policy_snapshot: prepared.compiled.policy_snapshot,
            })
            .await
            .unwrap()
            .run;

        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            review_rt.started.notified(),
        )
        .await
        .unwrap();
        let reviewing = scheduler
            .get(ExecutionRunsGetInput {
                project_id: pid.clone(),
                run_id: started.id.clone(),
            })
            .await
            .unwrap()
            .run
            .unwrap();
        let paused = scheduler
            .pause(ExecutionRunsPauseInput {
                project_id: pid.clone(),
                run_id: started.id.clone(),
                expected_revision: reviewing.revision,
            })
            .await
            .unwrap()
            .run;
        assert_eq!(paused.status, ExecutionRunStatus::Paused);
        review_rt.release.notify_one();
        scheduler.wait_for_run_quiescent(&started.id).await;
        let after_pause = scheduler
            .get(ExecutionRunsGetInput {
                project_id: pid.clone(),
                run_id: started.id.clone(),
            })
            .await
            .unwrap()
            .run
            .unwrap();
        assert_eq!(after_pause.status, ExecutionRunStatus::Paused);
        assert_eq!(
            after_pause.nodes[&PlanThreadId::new("T1").unwrap()]
                .node
                .status,
            ExecutionNodeStatus::Passed
        );
        assert_eq!(
            after_pause.nodes[&PlanThreadId::new("FINAL").unwrap()]
                .node
                .status,
            ExecutionNodeStatus::Pending
        );
        drop(scheduler);

        // Fresh scheduler after restart: paused runs stay paused until explicit resume.
        let scheduler = make_scheduler();
        assert_eq!(scheduler.recover_active_runs_on_startup().await.unwrap(), 0);
        assert_eq!(worker_rt.observed_bases.lock().await.len(), 1);
        let resumed = scheduler
            .resume(ExecutionRunsResumeInput {
                project_id: pid.clone(),
                run_id: started.id.clone(),
                expected_revision: after_pause.revision,
            })
            .await
            .unwrap()
            .run;
        assert_eq!(resumed.status, ExecutionRunStatus::Running);
        scheduler.wait_for_run_quiescent(&started.id).await;
        let final_run = scheduler
            .get(ExecutionRunsGetInput {
                project_id: pid.clone(),
                run_id: started.id.clone(),
            })
            .await
            .unwrap()
            .run
            .unwrap();
        assert_eq!(final_run.status, ExecutionRunStatus::Completed);
        for id in ["T1", "FINAL"] {
            let node = &final_run.nodes[&PlanThreadId::new(id).unwrap()].node;
            assert_eq!(node.status, ExecutionNodeStatus::Passed);
            assert_eq!(node.attempt, 1, "{id} first attempt must be attempt 1");
        }
        {
            let bases = worker_rt.observed_bases.lock().await;
            let launched: Vec<&str> = bases.iter().map(|(id, _)| id.as_str()).collect();
            assert_eq!(launched, vec!["T1", "FINAL"]);
            assert_eq!(bases[0].1, fx.base_sha);
        }
        assert_eq!(review_rt.inner.launched.load(Ordering::SeqCst), 2);
        let replay = scheduler
            .events(ExecutionRunsEventsInput {
                project_id: pid,
                run_id: started.id,
                after_revision: Some(0),
            })
            .await
            .unwrap();
        for id in ["T1", "FINAL"] {
            let passed = replay
                .events
                .iter()
                .flat_map(|event| event.changed_nodes.iter())
                .filter(|node| {
                    node.node.plan_thread_id.as_str() == id
                        && node.node.status == ExecutionNodeStatus::Passed
                })
                .count();
            assert_eq!(passed, 1, "{id} must complete exactly once");
        }
    }

    struct SiblingWorker {
        inner: ScriptedWorkerRuntime,
        fail_once: Mutex<Option<String>>,
        wait_for_review: Option<Arc<GatedReviewRuntime>>,
        wait_for_worker: Option<tokio::sync::Notify>,
        worker_release: tokio::sync::Notify,
        stop_requested: tokio::sync::Notify,
        stops: Mutex<Vec<ThreadId>>,
        confirmed: AtomicBool,
    }

    impl SiblingWorker {
        fn new(fx: &GitFixture, fail: Option<&str>) -> Self {
            Self {
                inner: ScriptedWorkerRuntime {
                    repo_root: fx.root.clone(),
                    t1_turns: AtomicUsize::new(1),
                    handoff_canary: String::new(),
                    observed_bases: Mutex::new(Vec::new()),
                },
                fail_once: Mutex::new(fail.map(str::to_owned)),
                wait_for_review: None,
                worker_release: tokio::sync::Notify::new(),
                wait_for_worker: None,
                stop_requested: tokio::sync::Notify::new(),
                stops: Mutex::new(Vec::new()),
                confirmed: AtomicBool::new(true),
            }
        }
    }

    #[async_trait]
    impl ExecutionWorkerRuntime for SiblingWorker {
        async fn run_worker_turn(
            &self,
            request: WorkerLaunchRequest,
        ) -> Result<WorkerTurnOutcome, TraitError> {
            let fail = self
                .fail_once
                .lock()
                .await
                .take_if(|id| id == request.plan_thread_id.as_str())
                .is_some();
            if fail {
                if let Some(review) = &self.wait_for_review {
                    tokio::time::timeout(
                        std::time::Duration::from_secs(10),
                        review.started.notified(),
                    )
                    .await
                    .map_err(|_| TraitError::Unavailable("review not launched".into()))?;
                }
                if let Some(started) = &self.wait_for_worker {
                    started.notified().await;
                }
                return Ok(WorkerTurnOutcome {
                    status: WorkerTurnStatus::Failed,
                    worktree_path: request.existing_worktree_path.unwrap(),
                    tokens_used: 0,
                    compaction_warning: false,
                    assistant_output: None,
                    test_output: String::new(),
                    observed_target: None,
                });
            }
            if let Some(started) = &self.wait_for_worker
                && request.plan_thread_id.as_str() == "T1"
            {
                started.notify_one();
                self.worker_release.notified().await;
            }
            self.inner.run_worker_turn(request).await
        }
        async fn stop_worker(&self, id: &ThreadId) -> Result<(), TraitError> {
            self.stops.lock().await.push(id.clone());
            Ok(())
        }
        async fn interrupt_and_confirm(&self, id: &ThreadId) -> Result<(), TraitError> {
            self.stop_worker(id).await?;
            if !self.confirmed.load(Ordering::SeqCst) {
                if self.wait_for_worker.is_some() {
                    self.stop_requested.notify_one();
                    return std::future::pending().await;
                }
                return Err(TraitError::Unavailable("not stopped".into()));
            }
            Ok(())
        }
        async fn verification_records(
            &self,
            id: &ThreadId,
        ) -> Result<Vec<VerificationCommandRecord>, TraitError> {
            self.inner.verification_records(id).await
        }
    }

    fn reviewer(gated: bool) -> Arc<GatedReviewRuntime> {
        Arc::new(GatedReviewRuntime {
            inner: ScriptedReviewRuntime {
                supports_supplied_only_v1: true,
                outputs: Mutex::new(Vec::new()),
                launched: AtomicUsize::new(0),
            },
            started: tokio::sync::Notify::new(),
            release: tokio::sync::Notify::new(),
            gate_first: AtomicBool::new(gated),
            gate_bind: AtomicBool::new(false),
            disconnect: AtomicBool::new(false),
        })
    }

    async fn sibling_case(
        fx: &GitFixture,
        storage: Storage,
        worker: Arc<SiblingWorker>,
        review: Arc<GatedReviewRuntime>,
        slots: u8,
    ) -> (ExecutionRunScheduler, ExecutionRunsStartInput) {
        prepared_case(
            fx.root.clone(),
            three_node_plan_markdown(),
            storage,
            worker,
            review,
            slots,
        )
        .await
    }

    async fn prepared_case(
        workspace_root: PathBuf,
        md: String,
        storage: Storage,
        worker: Arc<SiblingWorker>,
        review: Arc<GatedReviewRuntime>,
        slots: u8,
    ) -> (ExecutionRunScheduler, ExecutionRunsStartInput) {
        let pid = ProtocolProjectId::new("proj-sib").unwrap();
        let projects = Arc::new(StaticProjects(BTreeMap::from([(
            pid.as_str().to_owned(),
            ProjectRecord {
                project_id: pid.clone(),
                workspace_root,
                deleted_at: None,
            },
        )])));
        let plans_repo = ExecutionPlansRepository::new(storage.clone());
        let runs_repo = ExecutionRunsRepository::new(storage.clone());
        let inv_repo = InvocationRepository::new(storage.clone());
        let routing = Arc::new(ExecutionPlanRouting::new(
            Arc::new(StaticRoutingCatalog(build_routing_catalog(true))),
            plans_repo.clone(),
            Some(Arc::new(StaticRoutePolicy)),
        ));
        let plans_svc = ExecutionPlansService::new(
            EnvironmentId::new("env-1").unwrap(),
            projects.clone(),
            plans_repo.clone(),
            routing.clone(),
            Arc::new(StaticCommissioning),
        );
        let checked = plans_svc
            .check(ExecutionPlansCheckInput {
                project_id: pid.clone(),
                source: md.clone(),
                source_thread_id: None,
            })
            .await
            .unwrap();
        let prepared = plans_svc
            .prepare(ExecutionPlansPrepareInput {
                project_id: pid.clone(),
                source: md,
                source_thread_id: None,
                request_id: TrimmedNonEmptyString::new("prep-sib").unwrap(),
                expected_roles_revision: checked.roles_revision,
                expected_policy_snapshot: checked.policy_snapshot,
                expected_bindings: checked.bindings,
            })
            .await
            .unwrap()
            .plan
            .unwrap();

        let lifecycle = review_lifecycle(&storage);
        let scheduler = ExecutionRunScheduler::new(
            runs_repo,
            plans_repo,
            projects,
            routing,
            inv_repo,
            Arc::new(ReviewCoordinator::new(lifecycle, review)),
            worker,
            Arc::new(SpyOscSink::new()),
        )
        .with_enabled_override(true);

        let start = ExecutionRunsStartInput {
            project_id: pid.clone(),
            request_id: TrimmedNonEmptyString::new("sib-run-1").unwrap(),
            prepared_plan_id: TrimmedNonEmptyString::new(prepared.plan_id.as_str()).unwrap(),
            base_branch_ref: GitRefName::new("main").unwrap(),
            max_concurrency: ExecutionMaxConcurrency::new(slots).unwrap(),
            expected_roles_revision: prepared.compiled.roles_revision,
            expected_policy_snapshot: prepared.compiled.policy_snapshot,
        };
        (scheduler, start)
    }

    async fn settled(scheduler: &ExecutionRunScheduler, run: &ExecutionRun) -> ExecutionRun {
        tokio::time::timeout(
            std::time::Duration::from_secs(20),
            scheduler.wait_for_run_quiescent(&run.id),
        )
        .await
        .expect("run did not quiesce");
        scheduler
            .repository()
            .get_run_snapshot(&run.project_id, &run.id)
            .await
            .unwrap()
            .unwrap()
    }

    fn retry(run: &ExecutionRun, id: &str) -> ExecutionRunsRetryNodeInput {
        ExecutionRunsRetryNodeInput {
            project_id: run.project_id.clone(),
            run_id: run.id.clone(),
            expected_revision: run.revision,
            plan_thread_id: PlanThreadId::new(id).unwrap(),
        }
    }

    #[tokio::test]
    async fn scheduler_fail_stop_never_launches_pending_sibling() {
        let fx = GitFixture::new().await;
        let worker = Arc::new(SiblingWorker::new(&fx, Some("T1")));
        let review = reviewer(false);
        let (scheduler, start) = sibling_case(
            &fx,
            scheduler_storage(),
            worker.clone(),
            review.clone(),
            1,
        )
        .await;
        let run = scheduler.start(start).await.unwrap().run;
        let run = settled(&scheduler, &run).await;
        assert_eq!(run.status, ExecutionRunStatus::Failed);
        assert_eq!(run.phase_states[0].status, Phase::Halted);
        assert_eq!(
            run.nodes[&PlanThreadId::new("T1").unwrap()].node.status,
            ExecutionNodeStatus::Failed
        );
        for id in ["T2", "FINAL"] {
            assert_eq!(
                run.nodes[&PlanThreadId::new(id).unwrap()].node.status,
                ExecutionNodeStatus::Blocked
            );
        }
        assert!(worker.inner.observed_bases.lock().await.is_empty());
        assert_eq!(review.inner.launched.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn scheduler_disconnect_requires_confirmation_from_the_failing_reviewer() {
        let fx = GitFixture::new().await;
        let review = reviewer(false);
        review.disconnect.store(true, Ordering::SeqCst);
        let worker = Arc::new(SiblingWorker::new(&fx, None));
        worker.confirmed.store(false, Ordering::SeqCst);
        let (scheduler, start) =
            sibling_case(&fx, scheduler_storage(), worker.clone(), review, 1).await;
        let run = scheduler.start(start).await.unwrap().run;
        let failed = settled(&scheduler, &run).await;
        let t1 = &failed.nodes[&PlanThreadId::new("T1").unwrap()].node;
        assert_eq!(failed.phase_states[0].status, Phase::HaltedUnconfirmedStop);
        assert_eq!(
            worker.stops.lock().await.as_slice(),
            [t1.reviewer_thread_id.clone().unwrap()]
        );
        assert!(scheduler.retry_node(retry(&failed, "T1")).await.is_err());
    }

    #[tokio::test]
    async fn scheduler_durable_halt_while_binding_fences_review_launch() {
        let fx = GitFixture::new().await;
        let storage = scheduler_storage();
        let review = reviewer(false);
        review.gate_bind.store(true, Ordering::SeqCst);
        let worker = Arc::new(SiblingWorker::new(&fx, None));
        let (scheduler, start) =
            sibling_case(&fx, storage.clone(), worker.clone(), review.clone(), 1).await;
        let (other, _) = sibling_case(&fx, storage, worker, review.clone(), 1).await;
        let run = scheduler.start(start).await.unwrap().run;
        tokio::time::timeout(std::time::Duration::from_secs(10), review.started.notified())
            .await
            .unwrap();
        let mut current = other
            .repository()
            .get_run_snapshot(&run.project_id, &run.id)
            .await
            .unwrap()
            .unwrap();
        let mut phase = current.phase_states.remove(0);
        phase.status = Phase::HaltedUnconfirmedStop;
        phase.halted_by_thread = Some("T1".into());
        phase.halt_reason = Some("external stop".into());
        phase.unconfirmed_stop_threads.push("T1".into());
        let mut node = current
            .nodes
            .remove(&PlanThreadId::new("T1").unwrap())
            .unwrap();
        node.node.status = ExecutionNodeStatus::Failed;
        node.node.completed_at = Some(current.updated_at.clone());
        let halt = repository::TransitionMutations {
            run_id: current.id,
            project_id: current.project_id,
            next_status: ExecutionRunStatus::Failed,
            changed_nodes: vec![node],
            phase_states: vec![phase],
            approval_receipts: vec![],
            receipt_invalidations: vec![],
            external_gates: vec![],
            completed_at: Some(current.updated_at.clone()),
            updated_at: current.updated_at,
            audit_events: vec![],
        };
        other
            .repository()
            .commit_transition(current.revision, halt)
            .await
            .unwrap();
        review.release.notify_one();
        let stopped = settled(&scheduler, &run).await;
        assert_eq!(stopped.phase_states[0].status, Phase::HaltedUnconfirmedStop);
        assert_eq!(review.inner.launched.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn scheduler_confirmed_worker_stop_settles_sibling_evidence_before_retry() {
        let fx = GitFixture::new().await;
        let storage = scheduler_storage();
        let mut worker = SiblingWorker::new(&fx, Some("T2"));
        worker.wait_for_worker = Some(tokio::sync::Notify::new());
        let (scheduler, start) =
            sibling_case(&fx, storage.clone(), Arc::new(worker), reviewer(false), 2).await;
        let run = scheduler.start(start).await.unwrap().run;
        let halted = settled(&scheduler, &run).await;
        assert_eq!(halted.phase_states[0].status, Phase::Halted);
        let evidence: (String, String) = storage
            .read(move |conn| -> Result<_, crate::storage::StorageError> {
                Ok(conn.query_row(
                    "SELECT state, outcome FROM canicode_execution_evidence
                     WHERE run_id = ?1 AND plan_thread_id = 'T1'",
                    [run.id.as_str()],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?)
            })
            .await
            .unwrap();
        assert_eq!(evidence, ("terminal".into(), "cancelled".into()));
    }

    #[tokio::test]
    async fn scheduler_recovery_quarantines_legacy_active_run_without_launching() {
        use canicode_protocol::primitives::{CanonicalAbsPath, GitCommitSha, IsoDateTime, PlanId};
        let fx = GitFixture::new().await;
        let storage = scheduler_storage();
        let worker = Arc::new(SiblingWorker::new(&fx, None));
        let (scheduler, start) =
            sibling_case(&fx, storage.clone(), worker.clone(), reviewer(false), 1).await;
        let repo = scheduler.repository();
        let compiled = ExecutionPlansRepository::new(storage)
            .get_prepared(
                &start.project_id,
                &PlanId::new(start.prepared_plan_id.as_str()).unwrap(),
            )
            .await
            .unwrap()
            .unwrap()
            .compiled;
        let at = IsoDateTime::new("2026-01-01T00:00:00Z").unwrap();
        let id = ExecutionRunId::new("legacy-active").unwrap();
        repo.create_run_idempotent(CreateRunAtomicInput {
            project_id: start.project_id.clone(),
            run_id: id.clone(),
            request_id: start.request_id,
            request_hash: "legacy".into(),
            environment_id: compiled.environment_id.clone(),
            prepared_plan_id: start.prepared_plan_id,
            base_branch_ref: start.base_branch_ref,
            max_concurrency: start.max_concurrency,
            compiled,
            root_sha: GitCommitSha::new(&fx.base_sha).unwrap(),
            workspace_root: CanonicalAbsPath::new(fx.root.display().to_string()).unwrap(),
            created_at: at.clone(),
        })
        .await
        .unwrap();
        let mut active = repository::pending_node_state(PlanThreadId::new("T1").unwrap());
        active.status = ExecutionNodeStatus::Running;
        active.attempt = 1;
        active.started_at = Some(at.clone());
        active.runtime_thread_id = Some(ThreadId::new("old-worker").unwrap());
        repo.apply_revision_transition(RevisionTransitionInput {
            project_id: start.project_id.clone(),
            run_id: id.clone(),
            expected_revision: 0,
            next_status: ExecutionRunStatus::Running,
            changed_nodes: vec![active],
            updated_at: at,
            completed_at: None,
            audit_events: vec![],
        })
        .await
        .unwrap();
        assert_eq!(scheduler.recover_active_runs_on_startup().await.unwrap(), 1);
        let stopped = repo
            .get_run_snapshot(&start.project_id, &id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stopped.status, ExecutionRunStatus::Failed);
        assert!(stopped.phase_states.is_empty());
        assert!(worker.inner.observed_bases.lock().await.is_empty());
        assert_eq!(worker.stops.lock().await[0].as_str(), "old-worker");
        assert!(scheduler.retry_node(retry(&stopped, "T1")).await.is_err());
    }

    #[tokio::test]
    async fn scheduler_worker_stop_timeout_blocks_retry_before_review() {
        let fx = GitFixture::new().await;
        let review = reviewer(false);
        let mut worker = SiblingWorker::new(&fx, Some("T2"));
        worker.wait_for_worker = Some(tokio::sync::Notify::new());
        worker.confirmed.store(false, Ordering::SeqCst);
        let worker = Arc::new(worker);
        let (scheduler, start) = sibling_case(
            &fx,
            scheduler_storage(),
            worker.clone(),
            review.clone(),
            2,
        )
        .await;
        let run = scheduler.start(start).await.unwrap().run;
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            worker.stop_requested.notified(),
        )
        .await
        .unwrap();
        let stopping = scheduler
            .repository()
            .get_run_snapshot(&run.project_id, &run.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stopping.phase_states[0].status, Phase::HaltedUnconfirmedStop);
        assert!(scheduler.retry_node(retry(&stopping, "T2")).await.is_err());
        tokio::time::pause();
        tokio::time::advance(std::time::Duration::from_secs(11)).await;
        tokio::time::resume();
        let run = settled(&scheduler, &run).await;
        let t1 = &run.nodes[&PlanThreadId::new("T1").unwrap()].node;
        assert_eq!(run.phase_states[0].status, Phase::HaltedUnconfirmedStop);
        assert_eq!(
            worker.stops.lock().await.as_slice(),
            [t1.runtime_thread_id.clone().unwrap()]
        );
        assert_eq!(review.inner.launched.load(Ordering::SeqCst), 0);
        assert!(scheduler.retry_node(retry(&run, "T2")).await.is_err());
    }

    #[tokio::test]
    async fn scheduler_unconfirmed_stop_survives_restart_and_requires_both_retries() {
        let fx = GitFixture::new().await;
        let storage = scheduler_storage();
        let review = reviewer(true);
        let mut worker = SiblingWorker::new(&fx, Some("T2"));
        worker.wait_for_review = Some(review.clone());
        worker.confirmed.store(false, Ordering::SeqCst);
        let worker = Arc::new(worker);
        let (scheduler, start) =
            sibling_case(&fx, storage.clone(), worker.clone(), review.clone(), 2).await;
        let run = scheduler.start(start).await.unwrap().run;
        let run = settled(&scheduler, &run).await;
        let t1 = &run.nodes[&PlanThreadId::new("T1").unwrap()].node;
        assert_eq!(run.phase_states[0].status, Phase::HaltedUnconfirmedStop);
        assert_eq!(run.phase_states[0].unconfirmed_stop_threads, ["T1"]);
        assert!(
            PathBuf::from(t1.worktree_path.as_ref().unwrap())
                .join("src/t1.rs")
                .exists()
        );
        let stops = worker.stops.lock().await.clone();
        assert_eq!(stops, [t1.reviewer_thread_id.clone().unwrap()]);
        drop(scheduler);
        let (scheduler, _) = sibling_case(&fx, storage, worker.clone(), review.clone(), 2).await;
        assert_eq!(scheduler.recover_active_runs_on_startup().await.unwrap(), 0);
        assert_eq!(settled(&scheduler, &run).await, run);
        assert!(
            scheduler
                .resume(ExecutionRunsResumeInput {
                    project_id: run.project_id.clone(),
                    run_id: run.id.clone(),
                    expected_revision: run.revision
                })
                .await
                .is_err()
        );
        assert!(scheduler.retry_node(retry(&run, "T2")).await.is_err());
        worker.confirmed.store(true, Ordering::SeqCst);
        assert_eq!(scheduler.recover_active_runs_on_startup().await.unwrap(), 1);
        let confirmed = settled(&scheduler, &run).await;
        assert_eq!(confirmed.phase_states[0].status, Phase::Halted);
        let first = scheduler
            .retry_node(retry(&confirmed, "T2"))
            .await
            .unwrap()
            .run;
        assert_eq!(first.phase_states[0].status, Phase::Halted);
        assert_eq!(review.inner.launched.load(Ordering::SeqCst), 1);
        scheduler.retry_node(retry(&first, "T1")).await.unwrap();
        let done = settled(&scheduler, &run).await;
        assert_eq!(done.status, ExecutionRunStatus::Completed);
        assert_eq!(done.approval_receipts.len(), 3);
        assert!(
            done.approval_receipts
                .iter()
                .filter(|r| r.thread_id != "FINAL")
                .all(|r| r.worker_attempt == 2)
        );
    }

    #[tokio::test]
    async fn scheduler_retry_preserves_unchanged_approval_and_invalidates_changed_sha() {
        for drift in [false, true] {
            let fx = GitFixture::new().await;
            let worker = Arc::new(SiblingWorker::new(&fx, Some("T2")));
            let review = reviewer(false);
            let (scheduler, start) =
                sibling_case(&fx, scheduler_storage(), worker, review.clone(), 1).await;
            let started = scheduler.start(start).await.unwrap().run;
            let halted = settled(&scheduler, &started).await;
            assert_eq!(halted.phase_states[0].approved_threads, 1);
            let t1 = PlanThreadId::new("T1").unwrap();
            let original = &halted.approval_receipts[0];
            assert_eq!(original.thread_id, "T1");
            if drift {
                let candidate = format!("refs/canicode/exec-runs/{}/candidate/T1", halted.id);
                fx.git()
                    .run(["update-ref", &candidate, &fx.base_sha])
                    .await
                    .unwrap();
            }
            let retried = scheduler
                .retry_node(retry(&halted, "T2"))
                .await
                .unwrap()
                .run;
            if drift {
                assert_eq!(retried.status, ExecutionRunStatus::Failed);
                assert!(!retried.approval_receipts[0].valid);
                scheduler.retry_node(retry(&retried, "T1")).await.unwrap();
            } else {
                assert_eq!(retried.nodes[&t1], halted.nodes[&t1]);
                assert_eq!(&retried.approval_receipts[0], original);
            }
            let done = settled(&scheduler, &started).await;
            assert_eq!(done.status, ExecutionRunStatus::Completed);
            assert_eq!(done.approval_receipts.iter().filter(|r| r.valid).count(), 3);
            assert_eq!(
                review.inner.launched.load(Ordering::SeqCst),
                if drift { 4 } else { 3 }
            );
        }
    }

    #[tokio::test]
    async fn scheduler_human_gate_blocks_reviewed_node_and_independent_later_wave_across_restart() {
        use canicode_protocol::execution_plans::{
            DeclaredPhase, ExternalGateKind, ExternalGateSpec, RepoAccessMode, RepositoryBinding,
        };
        use canicode_protocol::execution_runs::{ExternalGateResolution, ExternalGateStatus};
        use canicode_protocol::primitives::{CanonicalAbsPath, GitCommitSha, IsoDateTime, PlanId};
        let fx = GitFixture::new().await;
        let other = GitFixture::new().await;
        let storage = scheduler_storage();
        let review = reviewer(true);
        let mut worker = SiblingWorker::new(&fx, None);
        worker.wait_for_worker = Some(tokio::sync::Notify::new());
        let worker = Arc::new(worker);
        let (scheduler, start) =
            sibling_case(&fx, storage.clone(), worker.clone(), review.clone(), 2).await;
        let repo = scheduler.repository();
        let compiled = ExecutionPlansRepository::new(storage.clone())
            .get_prepared(
                &start.project_id,
                &PlanId::new(start.prepared_plan_id.as_str()).unwrap(),
            )
            .await
            .unwrap()
            .unwrap()
            .compiled;
        let id = ExecutionRunId::new("gate-run").unwrap();
        let pid = start.project_id;
        let at = IsoDateTime::new("2026-01-01T00:00:00Z").unwrap();
        let roots = [("primary", &fx), ("other", &other)];
        let bindings = repository::RunBindings {
            repositories: roots
                .iter()
                .map(|(name, f)| RepositoryBinding {
                    repo_id: name.to_string(),
                    workspace_root: f.root.display().to_string(),
                    access: RepoAccessMode::ReadWrite,
                    base_revision: None,
                })
                .collect(),
            root_shas: roots
                .iter()
                .map(|(name, f)| (name.to_string(), GitCommitSha::new(&f.base_sha).unwrap()))
                .collect(),
            declared_phases: ["T1", "T2", "FINAL"]
                .into_iter()
                .enumerate()
                .map(|(ordinal, t)| DeclaredPhase {
                    phase_id: t.into(),
                    ordinal,
                    label: t.into(),
                    thread_ids: vec![t.into()],
                })
                .collect(),
            external_gates: vec![ExternalGateSpec {
                gate_id: "legal".into(),
                label: "Legal".into(),
                kind: ExternalGateKind::HumanLegal,
                human_only: true,
                required_by_threads: vec!["T1".into()],
            }],
        };
        repo.create_run_with_inputs(
            CreateRunAtomicInput {
                project_id: pid.clone(),
                run_id: id.clone(),
                request_id: start.request_id,
                request_hash: "req".into(),
                environment_id: compiled.environment_id.clone(),
                prepared_plan_id: start.prepared_plan_id,
                base_branch_ref: start.base_branch_ref,
                max_concurrency: start.max_concurrency,
                compiled,
                root_sha: GitCommitSha::new(&fx.base_sha).unwrap(),
                workspace_root: CanonicalAbsPath::new(fx.root.display().to_string()).unwrap(),
                created_at: at.clone(),
            },
            bindings,
        )
        .await
        .unwrap();
        let actor = |kind: &str| GateActor {
            id: "operator".into(),
            actor_kind: kind.into(),
        };
        for kind in ["ai_reviewer", "worker", "human", "human_operator "] {
            assert!(
                scheduler
                    .resolve_external_gate(&id, "legal", actor(kind), None, None)
                    .await
                    .is_err()
            );
        }
        assert_eq!(
            repo.get_run_snapshot(&pid, &id)
                .await
                .unwrap()
                .unwrap()
                .revision,
            0
        );
        scheduler
            .resolve_external_gate(
                &id,
                "legal",
                actor("human_operator"),
                Some("initial".into()),
                None,
            )
            .await
            .unwrap();
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            worker.wait_for_worker.as_ref().unwrap().notified(),
        )
        .await
        .unwrap();
        let revoke = |running: &ExecutionRun| repo.commit_transition(
            running.revision,
            repository::TransitionMutations {
                project_id: pid.clone(),
                run_id: id.clone(),
                next_status: ExecutionRunStatus::Running,
                changed_nodes: vec![],
                phase_states: vec![],
                approval_receipts: vec![],
                receipt_invalidations: vec![],
                external_gates: vec![ExternalGateResolution {
                    status: ExternalGateStatus::Revoked,
                    ..running.external_gates[0].clone()
                }],
                updated_at: at.clone(),
                completed_at: None,
                audit_events: vec![],
            },
        );
        let working = repo.get_run_snapshot(&pid, &id).await.unwrap().unwrap();
        revoke(&working).await.unwrap();
        let mut events = scheduler.subscribe_live_events();
        worker.worker_release.notify_one();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let event = events.recv().await.unwrap();
                if event.changed_nodes.iter().any(|n| n.node.blocking_reason.is_some()) {
                    break;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(review.inner.launched.load(Ordering::SeqCst), 0);
        scheduler
            .resolve_external_gate(
                &id,
                "legal",
                actor("human_operator"),
                Some("restored".into()),
                None,
            )
            .await
            .unwrap();
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            review.started.notified(),
        )
        .await
        .unwrap();
        let running = repo.get_run_snapshot(&pid, &id).await.unwrap().unwrap();
        assert_eq!(
            running.nodes[&PlanThreadId::new("T2").unwrap()].node.status,
            ExecutionNodeStatus::Pending
        );
        // Withdraw the external evidence while a real review is in flight.
        revoke(&running).await.unwrap();
        review.release.notify_one();
        let blocked = settled(&scheduler, &running).await;
        let t1 = &blocked.nodes[&PlanThreadId::new("T1").unwrap()];
        assert_eq!(t1.node.status, ExecutionNodeStatus::Blocked);
        assert_eq!(blocked.phase_states[0].approved_threads, 0);
        assert_eq!(blocked.phase_states[1].status, Phase::Pending);
        assert_eq!(blocked.approval_receipts.len(), 1);
        assert_eq!(t1.repo_candidate_shas["other"], other.base_sha);
        assert_ne!(t1.repo_worktrees["other"], other.root.display().to_string());
        assert_eq!(worker.inner.observed_bases.lock().await.len(), 1);
        drop(scheduler);
        let (scheduler, _) = sibling_case(&fx, storage, worker.clone(), review, 2).await;
        scheduler.recover_active_runs_on_startup().await.unwrap();
        let paused = settled(&scheduler, &blocked).await;
        assert_eq!(paused.approval_receipts, blocked.approval_receipts);
        assert_eq!(paused.external_gates, blocked.external_gates);
        assert_eq!(paused.phase_states, blocked.phase_states);
        assert!(
            scheduler
                .resolve_external_gate(&id, "legal", actor("ai"), None, None)
                .await
                .is_err()
        );
        let result = scheduler
            .resolve_external_gate(
                &id,
                "legal",
                actor("human_operator"),
                Some("signed".into()),
                None,
            )
            .await
            .unwrap();
        scheduler
            .resume(ExecutionRunsResumeInput {
                project_id: pid,
                run_id: id,
                expected_revision: result.revision,
            })
            .await
            .unwrap();
        let done = settled(&scheduler, &blocked).await;
        assert_eq!(done.status, ExecutionRunStatus::Completed);
        assert_eq!(done.approval_receipts.len(), 3);
        assert_eq!(
            done.external_gates[0].evidence_ref.as_deref(),
            Some("signed")
        );
        assert_eq!(worker.inner.observed_bases.lock().await.len(), 3);
    }

    #[tokio::test]
    async fn scheduler_interrupted_worker_never_receives_verified_complete() {
        struct InterruptedWorker;
        #[async_trait]
        impl ExecutionWorkerRuntime for InterruptedWorker {
            async fn run_worker_turn(
                &self,
                request: WorkerLaunchRequest,
            ) -> Result<WorkerTurnOutcome, TraitError> {
                let wt = request.existing_worktree_path.unwrap();
                Ok(WorkerTurnOutcome {
                    status: WorkerTurnStatus::Interrupted,
                    worktree_path: wt,
                    tokens_used: 5_000, // well below handoff threshold
                    compaction_warning: false,
                    assistant_output: None,
                    test_output: String::new(),
                    observed_target: Some(ObservedTargetV1 {
                        version: TARGET_VERSION_V1,
                        provider_instance_id: Some(ProviderInstanceId::new("ohmypi").unwrap()),
                        driver_kind: None,
                        model: Some(StrictSingleLineId::new("openai-codex/gpt-6.3-astra").unwrap()),
                        effort: Some(WireEffortLevel::High),
                    }),
                })
            }
            async fn stop_worker(&self, _thread_id: &ThreadId) -> Result<(), TraitError> {
                Ok(())
            }
        }

        let fx = GitFixture::new().await;
        let storage = scheduler_storage();
        let pid = ProtocolProjectId::new("proj-int").unwrap();
        let projects = Arc::new(StaticProjects(BTreeMap::from([(
            pid.as_str().to_owned(),
            ProjectRecord {
                project_id: pid.clone(),
                workspace_root: fx.root.clone(),
                deleted_at: None,
            },
        )])));
        let plans_repo = ExecutionPlansRepository::new(storage.clone());
        let runs_repo = ExecutionRunsRepository::new(storage.clone());
        let inv_repo = InvocationRepository::new(storage.clone());
        let routing = Arc::new(ExecutionPlanRouting::new(
            Arc::new(StaticRoutingCatalog(build_routing_catalog(true))),
            plans_repo.clone(),
            Some(Arc::new(StaticRoutePolicy)),
        ));
        let plans_svc = ExecutionPlansService::new(
            EnvironmentId::new("env-1").unwrap(),
            projects.clone(),
            plans_repo.clone(),
            routing.clone(),
            Arc::new(StaticCommissioning),
        );
        let md = two_node_plan_markdown("src/t1.rs", "src/final.rs", "interrupted test");
        let checked = plans_svc
            .check(ExecutionPlansCheckInput {
                project_id: pid.clone(),
                source: md.clone(),
                source_thread_id: None,
            })
            .await
            .unwrap();
        let prepared = plans_svc
            .prepare(ExecutionPlansPrepareInput {
                project_id: pid.clone(),
                source: md,
                source_thread_id: None,
                request_id: TrimmedNonEmptyString::new("prep-int").unwrap(),
                expected_roles_revision: checked.roles_revision,
                expected_policy_snapshot: checked.policy_snapshot,
                expected_bindings: checked.bindings,
            })
            .await
            .unwrap()
            .plan
            .unwrap();

        let lifecycle = review_lifecycle(&storage);
        let review_rt = Arc::new(ScriptedReviewRuntime {
            supports_supplied_only_v1: true,
            outputs: Mutex::new(Vec::new()),
            launched: AtomicUsize::new(0),
        });
        let scheduler = ExecutionRunScheduler::new(
            runs_repo,
            plans_repo,
            projects,
            routing,
            inv_repo,
            Arc::new(ReviewCoordinator::new(lifecycle, review_rt)),
            Arc::new(InterruptedWorker),
            Arc::new(SpyOscSink::new()),
        )
        .with_enabled_override(true);

        let started = scheduler
            .start(ExecutionRunsStartInput {
                project_id: pid.clone(),
                request_id: TrimmedNonEmptyString::new("int-run-1").unwrap(),
                prepared_plan_id: TrimmedNonEmptyString::new(prepared.plan_id.as_str()).unwrap(),
                base_branch_ref: GitRefName::new("main").unwrap(),
                max_concurrency: ExecutionMaxConcurrency::new(1).unwrap(),
                expected_roles_revision: prepared.compiled.roles_revision,
                expected_policy_snapshot: prepared.compiled.policy_snapshot,
            })
            .await
            .unwrap()
            .run;
        scheduler.wait_for_run_quiescent(&started.id).await;

        let final_run = scheduler
            .get(ExecutionRunsGetInput {
                project_id: pid,
                run_id: started.id,
            })
            .await
            .unwrap()
            .run.unwrap();
        assert_eq!(final_run.status, ExecutionRunStatus::Failed);

        let outcomes: Vec<String> = storage
            .read(|conn| -> Result<_, crate::storage::StorageError> {
                let mut stmt = conn.prepare("SELECT outcome FROM canicode_execution_evidence")?;
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
            .unwrap();
        assert_eq!(outcomes, vec!["execution_failed".to_owned()]);
    }

    #[tokio::test]
    async fn scheduler_cancel_stop_worker_failure_records_stop_pending_for_recovery() {
        struct FlakyStopWorker {
            started: tokio::sync::Notify,
            stop_calls: AtomicUsize,
        }
        #[async_trait]
        impl ExecutionWorkerRuntime for FlakyStopWorker {
            async fn run_worker_turn(
                &self,
                _request: WorkerLaunchRequest,
            ) -> Result<WorkerTurnOutcome, TraitError> {
                self.started.notify_one();
                std::future::pending().await
            }
            async fn stop_worker(&self, _thread_id: &ThreadId) -> Result<(), TraitError> {
                let n = self.stop_calls.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    Err(TraitError::Unavailable("transient stop failure".to_owned()))
                } else {
                    Ok(())
                }
            }
            async fn interrupt_and_confirm(&self, id: &ThreadId) -> Result<(), TraitError> {
                self.stop_worker(id).await
            }
        }

        let fx = GitFixture::new().await;
        let storage = scheduler_storage();
        let pid = ProtocolProjectId::new("proj-stop").unwrap();
        let projects = Arc::new(StaticProjects(BTreeMap::from([(
            pid.as_str().to_owned(),
            ProjectRecord {
                project_id: pid.clone(),
                workspace_root: fx.root.clone(),
                deleted_at: None,
            },
        )])));
        let plans_repo = ExecutionPlansRepository::new(storage.clone());
        let runs_repo = ExecutionRunsRepository::new(storage.clone());
        let inv_repo = InvocationRepository::new(storage.clone());
        let routing = Arc::new(ExecutionPlanRouting::new(
            Arc::new(StaticRoutingCatalog(build_routing_catalog(true))),
            plans_repo.clone(),
            Some(Arc::new(StaticRoutePolicy)),
        ));
        let plans_svc = ExecutionPlansService::new(
            EnvironmentId::new("env-1").unwrap(),
            projects.clone(),
            plans_repo.clone(),
            routing.clone(),
            Arc::new(StaticCommissioning),
        );
        let md = two_node_plan_markdown("src/t1.rs", "src/final.rs", "cancel stop test");
        let checked = plans_svc
            .check(ExecutionPlansCheckInput {
                project_id: pid.clone(),
                source: md.clone(),
                source_thread_id: None,
            })
            .await
            .unwrap();
        let prepared = plans_svc
            .prepare(ExecutionPlansPrepareInput {
                project_id: pid.clone(),
                source: md,
                source_thread_id: None,
                request_id: TrimmedNonEmptyString::new("prep-stop").unwrap(),
                expected_roles_revision: checked.roles_revision,
                expected_policy_snapshot: checked.policy_snapshot,
                expected_bindings: checked.bindings,
            })
            .await
            .unwrap()
            .plan
            .unwrap();

        let lifecycle = review_lifecycle(&storage);
        let review_rt = Arc::new(ScriptedReviewRuntime {
            supports_supplied_only_v1: true,
            outputs: Mutex::new(Vec::new()),
            launched: AtomicUsize::new(0),
        });
        let worker_rt = Arc::new(FlakyStopWorker {
            started: tokio::sync::Notify::new(),
            stop_calls: AtomicUsize::new(0),
        });
        let scheduler = ExecutionRunScheduler::new(
            runs_repo.clone(),
            plans_repo,
            projects,
            routing,
            inv_repo,
            Arc::new(ReviewCoordinator::new(lifecycle, review_rt)),
            worker_rt.clone(),
            Arc::new(SpyOscSink::new()),
        )
        .with_enabled_override(true);

        let mut start = ExecutionRunsStartInput {
            project_id: pid.clone(),
            request_id: TrimmedNonEmptyString::new("stop-run-1").unwrap(),
            prepared_plan_id: TrimmedNonEmptyString::new(prepared.plan_id.as_str()).unwrap(),
            base_branch_ref: GitRefName::new("main").unwrap(),
            max_concurrency: ExecutionMaxConcurrency::new(1).unwrap(),
            expected_roles_revision: prepared.compiled.roles_revision,
            expected_policy_snapshot: prepared.compiled.policy_snapshot,
        };
        let started = scheduler.start(start.clone()).await.unwrap().run;

        tokio::time::timeout(std::time::Duration::from_secs(5), worker_rt.started.notified())
            .await
            .expect("worker did not launch");
        let with_worker = runs_repo.get_run(&pid, &started.id).await.unwrap().unwrap();

        // First stop_worker fails -> must record run.stop_pending (NOT run.stopped) and stay in recovery queue!
        let _cancelled = scheduler
            .cancel(ExecutionRunsCancelInput {
                project_id: pid.clone(),
                run_id: started.id.clone(),
                expected_revision: with_worker.revision,
            })
            .await
            .unwrap();
        assert_eq!(worker_rt.stop_calls.load(Ordering::SeqCst), 1);
        let outcome: String = storage
            .read(|conn| -> Result<_, crate::storage::StorageError> {
                Ok(conn.query_row(
                    "SELECT outcome FROM canicode_execution_evidence WHERE state = 'terminal' AND completed_at IS NOT NULL",
                    [], |row| row.get(0),
                )?)
            })
            .await
            .unwrap();
        assert_eq!(outcome, "cancelled");

        let audit_types: Vec<String> = storage
            .read({
                let rid = started.id.as_str().to_owned();
                move |conn| -> Result<_, crate::storage::StorageError> {
                    let mut stmt = conn.prepare(
                        "SELECT type FROM execution_run_events WHERE run_id = ?1 ORDER BY seq ASC",
                    )?;
                    let rows = stmt
                        .query_map([rid], |r| r.get::<_, String>(0))?
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(rows)
                }
            })
            .await
            .unwrap();
        assert!(audit_types.iter().any(|t| t == "run.stop_pending"));
        assert!(!audit_types.iter().any(|t| t == "run.stopped"));

        let needing_recovery = runs_repo.list_runs_needing_recovery().await.unwrap();
        assert!(needing_recovery.iter().any(|(_, r)| r == &started.id));

        // Reboot recovery retries stop_worker -> succeeds -> appends run.stopped -> leaves recovery queue!
        let recovered = scheduler.recover_active_runs_on_startup().await.unwrap();
        assert_eq!(recovered, 1);
        assert_eq!(worker_rt.stop_calls.load(Ordering::SeqCst), 2);
        let after_recovery = runs_repo.list_runs_needing_recovery().await.unwrap();
        assert!(after_recovery.is_empty());

        // A crash mid-turn must not allow retry while the old worker is still unaccounted for.
        let scheduler = scheduler.with_auto_drive(false);
        worker_rt.stop_calls.store(0, Ordering::SeqCst);
        start.request_id = TrimmedNonEmptyString::new("stop-run-2").unwrap();
        let interrupted = scheduler.start(start).await.unwrap().run;
        let tid = PlanThreadId::new("T1").unwrap();
        let mut node = interrupted.nodes[&tid].node.clone();
        node.status = ExecutionNodeStatus::Running;
        node.runtime_thread_id = Some(ThreadId::new("interrupted-worker").unwrap());
        runs_repo.apply_revision_transition(RevisionTransitionInput {
            project_id: pid.clone(),
            run_id: interrupted.id.clone(),
            expected_revision: interrupted.revision,
            next_status: ExecutionRunStatus::Running,
            changed_nodes: vec![node],
            updated_at: interrupted.updated_at,
            completed_at: None,
            audit_events: Vec::new(),
        }).await.unwrap();
        scheduler.recover_active_runs_on_startup().await.unwrap();
        let failed = runs_repo.get_run(&pid, &interrupted.id).await.unwrap().unwrap();
        assert_eq!(failed.status, ExecutionRunStatus::Failed);
        let retry = ExecutionRunsRetryNodeInput {
            project_id: pid,
            run_id: interrupted.id,
            expected_revision: failed.revision,
            plan_thread_id: tid.clone(),
        };
        assert!(matches!(scheduler.retry_node(retry.clone()).await,
            Err(SchedulerError::Failed(reason)) if reason.contains("worker stops")));
        assert_eq!(scheduler.recover_active_runs_on_startup().await.unwrap(), 1);
        let confirmed = runs_repo
            .get_run(&retry.project_id, &retry.run_id)
            .await
            .unwrap()
            .unwrap();
        let retried = scheduler
            .retry_node(ExecutionRunsRetryNodeInput {
                expected_revision: confirmed.revision,
                ..retry
            })
            .await
            .unwrap()
            .run;
        assert_eq!(retried.nodes[&tid].node.attempt, 2);
        assert_eq!(
            retried.nodes[&tid].node.status,
            ExecutionNodeStatus::Assembling
        );
    }

    #[tokio::test]
    async fn review_lifecycle_concrete_core_and_policy_sinks_across_fix_cycles_and_transport_errors() {
        struct TransportErrorReviewRuntime {
            fail_launch: AtomicBool,
            outputs: Mutex<Vec<String>>,
        }
        #[async_trait]
        impl ReviewRuntime for TransportErrorReviewRuntime {
            async fn bind(&self, target: &ReviewTargetSpec) -> Result<BoundReviewWorker, TraitError> {
                Ok(BoundReviewWorker {
                    reviewer_thread_id: target.reviewer_thread_id.clone(),
                    project_id: target.project_id.clone(),
                    instance_id: target.model_selection.instance_id.as_str().to_owned(),
                    driver: "ohmypi".to_owned(),
                    model: target.model_selection.model.as_str().to_owned(),
                    effort: target.effort.clone(),
                    cwd: target.worktree_path.clone(),
                    worktree_project_root: Some(target.worktree_path.clone()),
                    read_only_enforced: true,
                    writable_mounts: Vec::new(),
                    supports_supplied_only_v1: true,
                })
            }
            async fn start_fresh_session(
                &self,
                _launch: ReviewSessionLaunch,
            ) -> Result<(), TraitError> {
                if self.fail_launch.load(Ordering::SeqCst) {
                    return Err(TraitError::Unavailable("review session launch failed".to_owned()));
                }
                Ok(())
            }
            async fn await_result(
                &self,
                _reviewer_thread_id: &ThreadId,
            ) -> Result<ReviewCompletion, TraitError> {
                let mut g = self.outputs.lock().await;
                let out = g.pop().ok_or_else(|| TraitError::Unavailable("review disconnected".into()))?;
                Ok(ReviewCompletion {
                    status: ReviewRunStatus::Completed,
                    evidence_ref: "ev-concrete-review".to_owned(),
                    output: Some(out),
                })
            }
        }

        let storage = Storage::open(StorageConfig::in_memory()).unwrap();
        let lifecycle = review_lifecycle(&storage);

        let fx = GitFixture::new().await;
        let pid = ProtocolProjectId::new("proj-concrete-rev").unwrap();
        let plans_repo = ExecutionPlansRepository::new(storage.clone());
        let projects = Arc::new(StaticProjects(BTreeMap::from([(
            pid.as_str().to_owned(),
            ProjectRecord {
                project_id: pid.clone(),
                workspace_root: fx.root.clone(),
                deleted_at: None,
            },
        )])));
        let routing = Arc::new(ExecutionPlanRouting::new(
            Arc::new(StaticRoutingCatalog(build_routing_catalog(true))),
            plans_repo.clone(),
            Some(Arc::new(StaticRoutePolicy)),
        ));
        let plans_svc = ExecutionPlansService::new(
            EnvironmentId::new("env-1").unwrap(),
            projects,
            plans_repo,
            routing,
            Arc::new(StaticCommissioning),
        );
        let md = two_node_plan_markdown("src/a.rs", "src/b.rs", "concrete ledger review");
        let checked = plans_svc
            .check(ExecutionPlansCheckInput {
                project_id: pid.clone(),
                source: md.clone(),
                source_thread_id: None,
            })
            .await
            .unwrap();
        let prepared = plans_svc
            .prepare(ExecutionPlansPrepareInput {
                project_id: pid.clone(),
                source: md,
                source_thread_id: None,
                request_id: TrimmedNonEmptyString::new("prep-concrete-rev").unwrap(),
                expected_roles_revision: checked.roles_revision,
                expected_policy_snapshot: checked.policy_snapshot,
                expected_bindings: checked.bindings,
            })
            .await
            .unwrap()
            .plan
            .unwrap();
        let thread = prepared.compiled.threads[0].clone();
        let run_id = ExecutionRunId::new("run-concrete-rev").unwrap();

        let finding_json = serde_json::json!({
            "verdict": "CHANGES_REQUESTED",
            "findings": [{
                "location": "src/a.rs:1",
                "requirement": "must pass",
                "consequence": "broken",
                "proof": "executed",
                "evidence": "failed check"
            }]
        })
        .to_string();

        let rt = Arc::new(TransportErrorReviewRuntime {
            fail_launch: AtomicBool::new(false),
            outputs: Mutex::new(vec![
                finding_json.clone(),
                finding_json.clone(),
                finding_json.clone(),
            ]),
        });
        let coordinator = ReviewCoordinator::new(lifecycle, rt.clone());

        let make_node = |attempt: u64, fix_cycles: u8| {
            let mut n = pending_node_state(thread.id.clone());
            n.attempt = attempt;
            n.status = ExecutionNodeStatus::Reviewing;
            n.fix_cycles_used = FixCyclesUsed::new(fix_cycles).unwrap();
            n.worktree_path = Some(fx.root.to_string_lossy().into_owned());
            n.head_commit_sha = Some(fx.base_sha.clone());
            n
        };

        // Cycles 0, 1, 2 against REAL SQLite CoreSink + PolicySink (zero InvalidArgument, zero IDEMPOTENCY_CONFLICT!).
        for (cycle, expected) in [
            (0u8, FixCycleDecisionKind::Fix),
            (1u8, FixCycleDecisionKind::Fix),
            (2u8, FixCycleDecisionKind::BlockedHandoff),
        ] {
            let out = coordinator
                .dispatch_isolated_review(ReviewRequest {
                    run_id: run_id.clone(),
                    parent_thread_id: ThreadId::new("worker-concrete").unwrap(),
                    project_id: pid.clone(),
                    thread: thread.clone(),
                    node: make_node(0, cycle),
                    evidence: ReviewerEvidence {
                        acceptance: "acc".to_owned(),
                        owned_diff: "diff".to_owned(),
                        test_output: "ok".to_owned(),
                    },
                    require_supplied_only_v1: true,
                    policy_governed: true,
                })
                .await
                .unwrap();
            assert_eq!(out.decision, expected);
        }

        // Both failure paths must settle their own retry attempt.
        for (attempt, fail_launch) in [(1, true), (2, false)] {
            rt.fail_launch.store(fail_launch, Ordering::SeqCst);
            let err_settled = coordinator
                .dispatch_isolated_review(ReviewRequest {
                    run_id: run_id.clone(),
                    parent_thread_id: ThreadId::new("worker-concrete-2").unwrap(),
                    project_id: pid.clone(),
                    thread: thread.clone(),
                    node: make_node(attempt, 0),
                    evidence: ReviewerEvidence {
                        acceptance: "acc".to_owned(),
                        owned_diff: "diff".to_owned(),
                        test_output: "ok".to_owned(),
                    },
                    require_supplied_only_v1: true,
                    policy_governed: true,
                })
                .await
                .unwrap();
            assert_eq!(err_settled.decision, FixCycleDecisionKind::BlockedHandoff);
        }

        let counts: (i64, i64, i64, i64, i64) = storage
            .read(|conn| -> Result<_, crate::storage::StorageError> {
                let events: i64 =
                    conn.query_row("SELECT COUNT(*) FROM core_event", [], |r| r.get(0))?;
                let checkpoints: i64 =
                    conn.query_row("SELECT COUNT(*) FROM core_checkpoint", [], |r| r.get(0))?;
                let outbox: i64 =
                    conn.query_row("SELECT COUNT(*) FROM core_outbox", [], |r| r.get(0))?;
                let outcomes: i64 =
                    conn.query_row("SELECT COUNT(*) FROM policy_outcome", [], |r| r.get(0))?;
                let escalations: i64 =
                    conn.query_row("SELECT COUNT(*) FROM policy_escalation", [], |r| r.get(0))?;
                Ok((events, checkpoints, outbox, outcomes, escalations))
            })
            .await
            .unwrap();
        // Five distinct cycles; only the ceiling and the two transport errors escalate.
        assert_eq!(counts, (20, 5, 5, 5, 3));
    }

    #[tokio::test]
    async fn git_verbose_stderr_drains_without_blocking() {
        let fx = GitFixture::new().await;
        let hooks_dir = fx._tmp.path().join("verbose-hooks");
        std::fs::create_dir_all(&hooks_dir).unwrap();
        let pre_commit = hooks_dir.join("pre-commit");
        // Write > 128 KiB to stderr (exceeds both the 64 KiB cap and typical 64 KiB pipe buffer).
        std::fs::write(
            &pre_commit,
            "#!/bin/sh\nhead -c 262144 /dev/zero >&2\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&pre_commit, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        fx.git()
            .run(["config", "--local", "core.hooksPath", hooks_dir.to_str().unwrap()])
            .await
            .unwrap();

        fx.write_file("verbose_file.txt", "content\n");
        fx.git().run(["add", "verbose_file.txt"]).await.unwrap();

        let started = std::time::Instant::now();
        fx.git()
            .run(["commit", "-m", "Commit with verbose hook"])
            .await
            .unwrap();
        assert!(
            started.elapsed() < std::time::Duration::from_secs(10),
            "git commit stalled instead of draining verbose stderr"
        );
    }
}
