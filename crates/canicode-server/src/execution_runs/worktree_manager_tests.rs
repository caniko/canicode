use super::*;
use crate::execution_runs::base_ref_assembler::assemble_multi_repo_base_refs;
use crate::execution_runs::owned_diff_verifier::verify_multi_repo_owned_diffs;
use canicode_protocol::execution_plans::RepoScopedPath;

struct Fixture {
    root: tempfile::TempDir,
    manager: WorktreeManager,
    bindings: Vec<RepositoryBinding>,
    bases: BTreeMap<String, String>,
}

async fn git(path: &Path, args: &[&str]) -> String {
    ExecutionGit::new(path).run(args).await.unwrap().trim_end().to_owned()
}

async fn commit(path: &Path, file: &str, body: &str) -> String {
    fs::write(path.join(file), body).unwrap();
    git(path, &["add", "--", file]).await;
    git(path, &["commit", "-qm", file]).await;
    git(path, &["rev-parse", "HEAD"]).await
}

fn owned(repo: &str, path: &str) -> RepoScopedPath {
    RepoScopedPath { repo_id: repo.into(), path: path.into() }
}

impl Fixture {
    async fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let manager = WorktreeManager::new(root.path().join("node trees"));
        let hooks = root.path().join("fixture-hooks");
        fs::create_dir(&hooks).unwrap();
        let mut bindings = Vec::new();
        let mut bases = BTreeMap::new();
        for (id, access) in [
            ("beta", RepoAccessMode::ReadWrite),
            ("detritus", RepoAccessMode::ReadOnly),
            ("alpha", RepoAccessMode::ReadWrite),
        ] {
            let path = root.path().join(id);
            fs::create_dir(&path).unwrap();
            git(&path, &["init", "-qb", "main"]).await;
            for (key, value) in [
                ("user.name", "Canicode Fixture"),
                ("user.email", "fixture@example.invalid"),
                ("commit.gpgsign", "false"),
                ("core.hooksPath", path_str(&hooks).unwrap()),
            ] {
                git(&path, &["config", "--local", key, value]).await;
            }
            fs::write(path.join(".gitignore"), "ignored\n").unwrap();
            git(&path, &["add", ".gitignore"]).await;
            let sha = commit(&path, "shared", id).await;
            if access == RepoAccessMode::ReadWrite {
                bases.insert(id.to_owned(), sha);
            }
            bindings.push(RepositoryBinding {
                repo_id: id.into(),
                workspace_root: path_str(&path).unwrap().to_owned(),
                base_revision: None,
                access,
            });
        }
        Self { root, manager, bindings, bases }
    }

    fn repo(&self, id: &str) -> PathBuf {
        self.root.path().join(id)
    }

    async fn provision(&self, thread: &str) -> Result<ProvisionedNodeWorktrees> {
        self.manager.provision_node_worktrees("run", thread, 1, &self.bindings, &self.bases).await
    }

    async fn primary_state(&self) -> Vec<String> {
        let mut state = Vec::new();
        for repo in &self.bindings {
            let path = Path::new(&repo.workspace_root);
            for args in [
                &["rev-parse", "HEAD"][..],
                &["symbolic-ref", "HEAD"],
                &["diff", "--cached"],
                &["diff"],
                &["status", "--porcelain"],
                &["worktree", "list", "--porcelain"],
            ] {
                state.push(git(path, args).await);
            }
        }
        state
    }
}

#[tokio::test]
async fn parallel_nodes_merge_pinned_bases_preserve_and_clean_only_their_own_trees() {
    let mut fx = Fixture::new().await;
    let alpha = fx.repo("alpha");
    let beta = fx.repo("beta");
    git(&alpha, &["switch", "-qc", "first"]).await;
    let first = commit(&alpha, "left", "one").await;
    git(&alpha, &["switch", "-q", "main"]).await;
    let second = commit(&alpha, "right", "two").await;
    let third = commit(&beta, "third", "three").await;
    commit(&beta, "later", "not part of this node").await;
    fs::write(alpha.join("shared"), "staged primary").unwrap();
    git(&alpha, &["add", "shared"]).await;
    fs::write(alpha.join("shared"), "unstaged primary").unwrap();
    fs::write(alpha.join("left"), "untracked primary").unwrap();
    let before = fx.primary_state().await;
    let preds = BTreeMap::from([
        ("alpha".into(), vec![first, second]),
        ("beta".into(), vec![third.clone()]),
    ]);
    let assembled = assemble_multi_repo_base_refs("run", "A", &fx.bindings, &fx.bases, &preds)
        .await.unwrap();
    assert_eq!(assembled.len(), 2);
    assert_eq!(assembled["beta"].commit_sha, third);
    assert_eq!(
        git(&alpha, &["rev-parse", &assembled["alpha"].base_ref]).await,
        assembled["alpha"].commit_sha
    );
    fx.bases = assembled.into_iter().map(|(id, base)| (id, base.commit_sha)).collect();
    let (a, b) = tokio::join!(fx.provision("A"), fx.provision("B"));
    let (mut a, mut b) = (a.unwrap(), b.unwrap());
    for id in ["alpha", "beta", "detritus"] {
        let path = a.path(id).unwrap();
        assert_eq!(path, fx.manager.root.join("run/A/attempt-1").join(id));
        assert_ne!(path, b.path(id).unwrap());
        assert_ne!(path, fx.repo(id));
        if id != "detritus" {
            assert_eq!(git(path, &["rev-parse", "HEAD"]).await, fx.bases[id]);
            assert_eq!(git(path, &["rev-parse", "--abbrev-ref", "HEAD"]).await, "HEAD");
        }
    }
    let path = a.path("alpha").unwrap().to_owned();
    assert_eq!(fs::read_to_string(path.join("left")).unwrap(), "one");
    assert_eq!(fs::read_to_string(path.join("right")).unwrap(), "two");
    assert!(!b.path("beta").unwrap().join("later").exists());
    fs::write(path.join("left"), "interrupted").unwrap();
    a.preserve_on_failure().await.unwrap();
    assert!(fx.provision("A").await.is_err());
    assert_eq!(fs::read_to_string(b.path("alpha").unwrap().join("left")).unwrap(), "one");
    let removed = path_str(b.path("alpha").unwrap()).unwrap();
    git(&alpha, &["worktree", "remove", "--", removed]).await;
    b.cleanup_node_worktrees().await.unwrap();
    b.cleanup_node_worktrees().await.unwrap();
    assert_eq!(fs::read_to_string(path.join("left")).unwrap(), "interrupted");
    a.cleanup_node_worktrees().await.unwrap();
    assert!(!path.parent().unwrap().exists());
    assert_eq!(fx.primary_state().await, before);
    assert_eq!(fs::read_to_string(alpha.join("left")).unwrap(), "untracked primary");
}

#[tokio::test]
async fn candidates_capture_all_layers_without_staging_worker_edits_and_replay_stably() {
    let fx = Fixture::new().await;
    let before = fx.primary_state().await;
    let mut node = fx.provision("T1").await.unwrap();
    let a = node.path("alpha").unwrap();
    let b = node.path("beta").unwrap();
    let head = commit(a, "committed", "one").await;
    fs::write(a.join("staged"), "two").unwrap();
    git(a, &["add", "staged"]).await;
    fs::write(a.join("shared"), "three").unwrap();
    fs::write(b.join("new"), "four").unwrap();
    let status = git(a, &["status", "--porcelain"]).await;
    let mut files = [
        owned("beta", "new"),
        owned("alpha", "committed"),
        owned("alpha", "staged"),
        owned("alpha", "shared"),
    ];
    let result = verify_multi_repo_owned_diffs(&node, &files).await.unwrap();
    files.reverse();
    assert_eq!(verify_multi_repo_owned_diffs(&node, &files).await.unwrap(), result);
    assert_eq!(git(a, &["rev-parse", "HEAD"]).await, head);
    assert_eq!(git(a, &["status", "--porcelain"]).await, status);
    assert_eq!(result.repo_candidate_shas.len(), 2);
    let mut digest = Sha256::new();
    for (id, sha) in &result.repo_candidate_shas {
        let repo = fx.repo(id);
        let candidate = "refs/canicode/exec-runs/run/candidate/T1";
        assert_eq!(git(&repo, &["rev-parse", candidate]).await, *sha);
        let patch = ExecutionGit::new(repo)
            .run(["diff", "--binary", &fx.bases[id], sha])
            .await
            .unwrap();
        for field in [id, &patch] {
            digest.update((field.len() as u64).to_be_bytes());
            digest.update(field);
        }
    }
    assert_eq!(result.diff_digest, hex::encode(digest.finalize()));
    for (id, file, expected) in [
        ("alpha", "committed", "one"),
        ("alpha", "staged", "two"),
        ("alpha", "shared", "three"),
        ("beta", "new", "four"),
    ] {
        let spec = format!("{}:{file}", result.repo_candidate_shas[id]);
        assert_eq!(git(&fx.repo(id), &["show", &spec]).await, expected);
    }
    node.cleanup_node_worktrees().await.unwrap();
    assert_eq!(fx.primary_state().await, before);
}

#[tokio::test]
async fn read_only_rejects_dirty_source_before_and_after_and_disguised_snapshot_changes() {
    let fx = Fixture::new().await;
    let primary = fx.repo("detritus");
    fs::write(primary.join("ignored"), "dirty").unwrap();
    let before = fx.primary_state().await;
    assert!(fx.provision("T").await.is_err());
    assert_eq!(fx.primary_state().await, before);
    fs::remove_file(primary.join("ignored")).unwrap();
    let mut node = fx.provision("T").await.unwrap();
    let snapshot = node.path("detritus").unwrap();
    assert!(!snapshot.join(".git").exists());
    let file = snapshot.join("shared");
    assert!(file.metadata().unwrap().permissions().readonly());
    assert!(verify_multi_repo_owned_diffs(&node, &[owned("detritus", "shared")]).await.is_err());
    fs::write(primary.join("extra"), "untracked").unwrap();
    assert!(verify_multi_repo_owned_diffs(&node, &[]).await.is_err());
    fs::remove_file(primary.join("extra")).unwrap();
    fs::write(primary.join("shared"), "modified").unwrap();
    assert!(node.verify_read_only().await.is_err());
    fs::write(primary.join("shared"), "detritus").unwrap();
    node.verify_read_only().await.unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path, bits| {
            fs::set_permissions(path, fs::Permissions::from_mode(bits)).unwrap()
        };
        let directory_mode = snapshot.metadata().unwrap().permissions().mode();
        let file_mode = file.metadata().unwrap().permissions().mode();
        mode(snapshot, 0o700);
        let extra = snapshot.join("ignored");
        fs::write(&extra, "untracked").unwrap();
        mode(&extra, 0o444);
        mode(snapshot, directory_mode);
        assert!(node.verify_read_only().await.is_err());
        mode(snapshot, 0o700);
        fs::remove_file(extra).unwrap();
        mode(snapshot, directory_mode);
        node.verify_read_only().await.unwrap();
        mode(&file, 0o644);
        fs::write(&file, "tampered").unwrap();
        mode(&file, file_mode);
        assert!(verify_multi_repo_owned_diffs(&node, &[]).await.is_err());
    }
    node.cleanup_node_worktrees().await.unwrap();
    assert_eq!(fs::read_to_string(primary.join("shared")).unwrap(), "detritus");
}

#[tokio::test]
async fn rejects_cross_repo_ownership_hidden_layers_gitlinks_and_symlink_escapes_before_publication() {
    let fx = Fixture::new().await;
    let mut node = fx.provision("T").await.unwrap();
    let a = node.path("alpha").unwrap();
    let b = node.path("beta").unwrap();
    fs::write(a.join("shared"), "owned").unwrap();
    let files = [owned("alpha", "shared"), owned("beta", "link")];
    fs::write(b.join("ignored"), "not owned").unwrap();
    assert!(verify_multi_repo_owned_diffs(&node, &files).await.is_err());
    fs::remove_file(b.join("ignored")).unwrap();
    fs::write(b.join("shared"), "not owned").unwrap();
    assert!(verify_multi_repo_owned_diffs(&node, &files).await.is_err());
    git(b, &["add", "shared"]).await;
    fs::write(b.join("shared"), "beta").unwrap();
    assert!(verify_multi_repo_owned_diffs(&node, &files).await.is_err());
    git(b, &["commit", "-qm", "hidden by restore"]).await;
    assert!(verify_multi_repo_owned_diffs(&node, &files).await.is_err());
    git(b, &["reset", "--hard", &fx.bases["beta"]]).await;
    let link = format!("160000,{},link", fx.bases["beta"]);
    git(b, &["update-index", "--add", "--cacheinfo", &link]).await;
    assert!(verify_multi_repo_owned_diffs(&node, &files).await.is_err());
    git(b, &["reset", "--hard", "HEAD"]).await;
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(a.join("shared"), b.join("link")).unwrap();
        assert!(verify_multi_repo_owned_diffs(&node, &files).await.is_err());
        git(b, &["add", "link"]).await;
        fs::remove_file(b.join("link")).unwrap();
        fs::write(b.join("link"), "ordinary").unwrap();
        assert!(verify_multi_repo_owned_diffs(&node, &files).await.is_err());
    }
    assert!(git(a, &["for-each-ref", "refs/canicode"]).await.is_empty());
    node.cleanup_node_worktrees().await.unwrap();
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn cancelled_provisioning_rolls_back_before_retrying_the_same_attempt() {
    use notify::{Event, RecursiveMode, Watcher};
    use std::task::Poll;
    use std::time::Duration;

    let fx = Fixture::new().await;
    let before = fx.primary_state().await;
    let thread = fx.manager.root.join("run/T");
    let attempt = thread.join("attempt-1");
    let mut provision = Box::pin(fx.provision("T"));
    // Stop polling the caller once the attempt is reserved. The Git task
    // can still progress, but the caller cannot have accepted its result.
    std::future::poll_fn(|cx| {
        assert!(provision.as_mut().poll(cx).is_pending());
        if attempt.exists() { Poll::Ready(()) } else { Poll::Pending }
    }).await;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<Event>| {
        let _ = tx.send(event.unwrap());
    }).unwrap();
    watcher.watch(&thread, RecursiveMode::Recursive).unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        while !attempt.join("beta").exists() {
            rx.recv().await.unwrap();
        }
        assert!(attempt.join("alpha/.git").is_file());
        drop(provision);
        while attempt.exists() {
            rx.recv().await.unwrap();
        }
    }).await.unwrap();
    assert_eq!(fx.primary_state().await, before);
    fx.provision("T").await.unwrap().cleanup_node_worktrees().await.unwrap();
}

#[tokio::test]
async fn rejects_unsafe_roots_aliases_and_missing_or_non_commit_bases() {
    let mut fx = Fixture::new().await;
    let before = fx.primary_state().await;
    assert!(fx.provision("../escape").await.is_err());
    let nested = WorktreeManager::new(fx.repo("alpha").join("nodes"));
    assert!(nested.provision_node_worktrees("run", "T", 1, &fx.bindings, &fx.bases).await.is_err());
    let linked = fx.repo("linked");
    let target = path_str(&linked).unwrap();
    git(&fx.repo("alpha"), &["worktree", "add", "--detach", target, "HEAD"]).await;
    let mut binding = fx.bindings[2].clone();
    binding.workspace_root = target.to_owned();
    assert!(nested.provision_node_worktrees("run", "T", 1, &[binding], &fx.bases).await.is_err());
    assert!(!nested.root.exists());
    git(&fx.repo("alpha"), &["worktree", "remove", "--", target]).await;
    #[cfg(unix)]
    {
        fs::create_dir(&fx.manager.root).unwrap();
        let link = fx.manager.root.join("run");
        std::os::unix::fs::symlink(fx.repo("alpha"), &link).unwrap();
        assert!(fx.provision("T").await.is_err());
        fs::remove_file(link).unwrap();
    }
    fx.bases.remove("beta");
    assert!(fx.provision("T").await.is_err());
    fx.bases.insert("beta".into(), git(&fx.repo("beta"), &["rev-parse", "HEAD^{tree}"]).await);
    assert!(fx.provision("T").await.is_err());
    let mut alias = fx.bindings[1].clone();
    alias.repo_id = "other".into();
    alias.access = RepoAccessMode::ReadWrite;
    fx.bindings.push(alias);
    assert!(validate_bindings("run", "T", &fx.bindings).await.is_err());
    fx.bindings.pop();
    assert_eq!(fx.primary_state().await, before);
}
