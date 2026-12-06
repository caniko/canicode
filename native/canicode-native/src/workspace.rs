use anyhow::{Context as _, Result, bail};
use ignore::WalkBuilder;
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use piying::{
    Actor,
    message::{Context, Message},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{sync::mpsc, task::JoinHandle};

#[derive(Actor, Default)]
pub struct WorkspaceActor;

fn default_limit() -> usize {
    1000
}

#[derive(Debug, Deserialize)]
pub struct List {
    pub root: PathBuf,
    #[serde(default = "default_limit")]
    pub limit: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub path: PathBuf,
    pub is_dir: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Search {
    pub root: PathBuf,
    pub query: String,
    #[serde(default = "default_limit")]
    pub limit: usize,
}

#[derive(Debug, Serialize)]
pub struct Match {
    pub path: PathBuf,
    pub line: usize,
    pub text: String,
}

#[derive(Debug, Deserialize)]
pub struct GitStatus {
    pub root: PathBuf,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub branch: Option<String>,
    pub head_oid: Option<String>,
    pub is_bare: bool,
    pub dirty_count: usize,
    pub worktrees: Vec<PathBuf>,
    pub diff_summary: DiffSummary,
}

#[derive(Debug, Default, Serialize)]
pub struct DiffSummary {
    pub added: usize,
    pub modified: usize,
    pub deleted: usize,
    pub renamed: usize,
    pub untracked: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Watch {
    pub roots: Vec<PathBuf>,
    pub debounce_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct Changes {
    pub paths: BTreeSet<PathBuf>,
    pub rescan: bool,
}

#[derive(Debug)]
pub struct WorkspaceWatch {
    _watcher: RecommendedWatcher,
    worker: JoinHandle<()>,
    pub events: mpsc::Receiver<Changes>,
}

impl Drop for WorkspaceWatch {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

fn walk(root: &Path) -> Result<ignore::Walk> {
    if !root.is_dir() {
        bail!("workspace root is not a directory");
    }
    Ok(WalkBuilder::new(root)
        .hidden(false)
        .follow_links(false)
        .require_git(false)
        .filter_entry(|entry| entry.depth() == 0 || entry.file_name() != ".git")
        .build())
}

impl Message<List> for WorkspaceActor {
    type Reply = Result<Vec<Entry>>;
    async fn handle(&mut self, msg: List, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
        tokio::task::spawn_blocking(move || list(msg)).await?
    }
}

fn list(msg: List) -> Result<Vec<Entry>> {
    let mut files = walk(&msg.root)?
        .filter_map(|entry| match entry {
            Ok(entry)
                if entry.depth() != 0
                    && entry
                        .file_type()
                        .is_some_and(|ty| ty.is_file() || ty.is_dir()) =>
            {
                Some(Ok(Entry {
                    path: entry
                        .path()
                        .strip_prefix(&msg.root)
                        .unwrap_or(entry.path())
                        .to_path_buf(),
                    is_dir: entry.file_type().is_some_and(|ty| ty.is_dir()),
                }))
            }
            Ok(_) => None,
            Err(err) => Some(Err(err)),
        })
        .take(msg.limit.min(10_000))
        .collect::<Result<Vec<_>, _>>()?;
    files.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

impl Message<Search> for WorkspaceActor {
    type Reply = Result<Vec<Match>>;
    async fn handle(&mut self, msg: Search, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
        tokio::task::spawn_blocking(move || search(msg)).await?
    }
}

fn search(msg: Search) -> Result<Vec<Match>> {
    const MAX_FILE: u64 = 2 * 1024 * 1024;
    if msg.query.is_empty() {
        bail!("search query cannot be empty");
    }
    let limit = msg.limit.min(10_000);
    let mut matches = Vec::new();
    if limit == 0 {
        return Ok(matches);
    }
    let mut bytes = Vec::new();
    for entry in walk(&msg.root)? {
        let entry = entry?;
        if !entry.file_type().is_some_and(|ty| ty.is_file()) || entry.metadata()?.len() > MAX_FILE {
            continue;
        }
        bytes.clear();
        fs::File::open(entry.path())?
            .take(MAX_FILE + 1)
            .read_to_end(&mut bytes)?;
        if bytes.contains(&0) || bytes.len() as u64 > MAX_FILE {
            continue;
        }
        let Ok(text) = std::str::from_utf8(&bytes) else {
            continue;
        };
        for (i, line) in text.lines().enumerate() {
            if line.contains(&msg.query) {
                matches.push(Match {
                    path: entry.path().strip_prefix(&msg.root)?.into(),
                    line: i + 1,
                    text: line.chars().take(2048).collect(),
                });
                if matches.len() == limit {
                    return Ok(matches);
                }
            }
        }
    }
    Ok(matches)
}

impl Message<GitStatus> for WorkspaceActor {
    type Reply = Result<Status>;
    async fn handle(&mut self, msg: GitStatus, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
        tokio::task::spawn_blocking(move || git_status(&msg.root)).await?
    }
}

fn git_status(root: &Path) -> Result<Status> {
    use gix::status::Item;
    use gix::{
        diff::index::Change,
        status::{UntrackedFiles, index_worktree::iter::Summary},
    };
    let repo = gix::discover(root)?;
    let branch = repo.head_name()?.map(|name| name.shorten().to_string());
    let head_oid = if repo.head()?.is_unborn() {
        None
    } else {
        Some(repo.head_id()?.to_string())
    };
    let mut worktrees = BTreeSet::new();
    if let Some(main) = repo.main_repo()?.workdir() {
        worktrees.insert(main.to_path_buf());
    }
    for proxy in repo.worktrees()? {
        if let Ok(path) = proxy.base() {
            worktrees.insert(path);
        }
    }
    let mut paths = BTreeMap::new();
    let is_bare = repo.is_bare();
    let items = if is_bare {
        None
    } else {
        Some(
            repo.status(gix::progress::Discard)?
                .untracked_files(UntrackedFiles::Files)
                .into_iter([])?,
        )
    };
    for item in items.into_iter().flatten() {
        let item = item?;
        let (kind, staged) = match &item {
            Item::IndexWorktree(entry) => (
                match entry.summary() {
                    Some(Summary::Added | Summary::IntentToAdd) => 0,
                    Some(Summary::Removed) => 3,
                    Some(Summary::Renamed | Summary::Copied) => 4,
                    Some(_) => 2,
                    None => continue,
                },
                false,
            ),
            Item::TreeIndex(entry) => (
                match entry {
                    Change::Addition { .. } => 1,
                    Change::Modification { .. } => 2,
                    Change::Deletion { .. } => 3,
                    Change::Rewrite { .. } => 4,
                },
                true,
            ),
        };
        let entry = paths
            .entry(item.location().to_owned())
            .or_insert((kind, staged));
        if staged {
            *entry = (kind, true);
        }
    }
    let mut diff_summary = DiffSummary::default();
    for (kind, _) in paths.values() {
        match kind {
            0 => diff_summary.untracked += 1,
            1 => diff_summary.added += 1,
            2 => diff_summary.modified += 1,
            3 => diff_summary.deleted += 1,
            _ => diff_summary.renamed += 1,
        }
    }
    Ok(Status {
        branch,
        head_oid,
        is_bare,
        dirty_count: paths.len(),
        worktrees: worktrees.into_iter().collect(),
        diff_summary,
    })
}

impl Message<Watch> for WorkspaceActor {
    type Reply = Result<WorkspaceWatch>;
    async fn handle(&mut self, msg: Watch, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
        watch(msg.roots, msg.debounce_ms)
    }
}

fn watch(roots: Vec<PathBuf>, debounce_ms: Option<u64>) -> Result<WorkspaceWatch> {
    let debounce = Duration::from_millis(debounce_ms.unwrap_or(100).clamp(10, 1000));
    if roots.is_empty() || roots.len() > 32 {
        bail!("watch requires 1–32 worktrees");
    }
    let (raw_tx, mut raw) = mpsc::channel::<notify::Result<Event>>(256);
    let overflow = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let overflow_cb = overflow.clone();
    let mut watcher = notify::recommended_watcher(move |event| {
        if let Err(mpsc::error::TrySendError::Full(_)) = raw_tx.try_send(event) {
            overflow_cb.store(true, std::sync::atomic::Ordering::Release);
        }
    })?;
    let mut seen = BTreeSet::new();
    for root in roots {
        let root = root
            .canonicalize()
            .with_context(|| format!("opening watch root {}", root.display()))?;
        if !root.is_dir() {
            bail!("watch root is not a directory");
        }
        if seen.insert(root.clone()) {
            watcher.watch(&root, RecursiveMode::Recursive)?;
        }
    }
    let (tx, events) = mpsc::channel(16);
    let worker = tokio::spawn(async move {
        while let Some(first) = raw.recv().await {
            let mut changes = Changes {
                paths: BTreeSet::new(),
                rescan: false,
            };
            let mut add = |item: notify::Result<Event>| match item {
                Ok(event) if !event.need_rescan() => {
                    if !event.kind.is_access() {
                        changes.paths.extend(event.paths.into_iter().filter(|path| {
                            !path.components().any(|part| part.as_os_str() == ".git")
                        }));
                    }
                }
                _ => changes.rescan = true,
            };
            add(first);
            let until = tokio::time::Instant::now() + debounce;
            while let Ok(Some(event)) = tokio::time::timeout_at(until, raw.recv()).await {
                add(event);
            }
            changes.rescan |= overflow.swap(false, std::sync::atomic::Ordering::AcqRel);
            if (changes.rescan || !changes.paths.is_empty()) && tx.send(changes).await.is_err() {
                break;
            }
        }
    });
    Ok(WorkspaceWatch {
        _watcher: watcher,
        worker,
        events,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::Write,
        process::{Command, Stdio},
    };

    #[tokio::test]
    async fn workspace_filters_ignored_content_and_watches_both_worktrees() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let base = dir.path().canonicalize()?;
        let root = base.join("main");
        let other = base.join("other");
        fs::create_dir(&root)?;
        let git = |args: &[&str], input: Option<&[u8]>| -> Result<String> {
            let mut command = Command::new("git");
            command.current_dir(&root).args(args);
            command.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() });
            command.stdout(Stdio::piped()).stderr(Stdio::piped());
            #[cfg(target_os = "linux")]
            let (mut child, _owner) = crate::pty_tree::ChildOwner::spawn(
                || command.spawn(),
                |child| Some(child.id()),
            )?;
            #[cfg(not(target_os = "linux"))]
            let mut child = command.spawn()?;
            if let Some(input) = input {
                child
                    .stdin
                    .take()
                    .context("missing Git stdin")?
                    .write_all(input)?;
            }
            let output = child.wait_with_output()?;
            if !output.status.success() {
                bail!("git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
            }
            Ok(String::from_utf8(output.stdout)?.trim().to_owned())
        };
        git(&["init", "-b", "main"], None)?;
        fs::write(root.join(".gitignore"), "ignored.txt\n")?;
        fs::write(root.join("tracked"), "old\n")?;
        git(&["add", "."], None)?;
        let tree = git(&["write-tree"], None)?;
        let fixture = format!(
            "tree {tree}\nauthor Fixture <fixture@example.invalid> 1700000000 +0000\ncommitter Fixture <fixture@example.invalid> 1700000000 +0000\n\nFixture\n"
        );
        let commit = git(
            &["hash-object", "-t", "commit", "-w", "--stdin"],
            Some(fixture.as_bytes()),
        )?;
        git(&["update-ref", "refs/heads/main", &commit], None)?;
        git(
            &[
                "worktree",
                "add",
                "-b",
                "other",
                other.to_str().context("non-UTF8 fixture")?,
            ],
            None,
        )?;
        let mut watcher = watch(vec![root.clone(), other.clone()], None)?;
        fs::write(root.join("tracked"), "needle\n")?;
        fs::write(root.join("ignored.txt"), "needle\n")?;
        fs::write(other.join("second"), "needle\n")?;
        let files = list(List {
            root: root.clone(),
            limit: 10,
        })?;
        assert_eq!(
            files
                .iter()
                .map(|entry| (entry.path.as_path(), entry.is_dir))
                .collect::<Vec<_>>(),
            [
                (Path::new(".gitignore"), false),
                (Path::new("tracked"), false)
            ]
        );
        let matches = search(Search {
            root: root.clone(),
            query: "needle".into(),
            limit: 10,
        })?;
        assert_eq!(
            (matches[0].path.as_path(), matches[0].line, matches.len()),
            (Path::new("tracked"), 1, 1)
        );
        let status = git_status(&root)?;
        assert_eq!(status.branch.as_deref(), Some("main"));
        assert!(status.head_oid.is_some());
        assert_eq!((status.dirty_count, status.diff_summary.modified), (1, 1));
        assert!(status.worktrees.contains(&other));
        tokio::time::timeout(Duration::from_secs(5), async {
            let mut paths = BTreeSet::new();
            while let Some(batch) = watcher.events.recv().await {
                paths.extend(batch.paths);
                if paths.contains(&root.join("tracked")) && paths.contains(&other.join("second")) {
                    return Ok(());
                }
            }
            bail!("watch closed before both worktrees notified");
        })
        .await??;
        Ok(())
    }
}
