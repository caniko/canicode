//! Single SQLite owner. Enqueue means staged in memory; only flush/close report durability.
use std::{
    collections::BTreeMap,
    env, fs,
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, MetadataExt},
    },
    path::{Path, PathBuf},
    sync::mpsc,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OpenFlags, Transaction, params};
use serde_json::Value;
use sha2::{Digest, Sha256};
use t3_client::{
    CacheEntry, CacheError, CacheScope, CacheStore, CacheWriteOp, PlatformFuture,
    boxed_platform_future,
};
use tokio::sync::{oneshot, watch};

use crate::catalog;

const WINDOW: Duration = Duration::from_millis(250);
const FILE: &str = "client-cache.sqlite";

pub(crate) fn state_dir() -> Result<PathBuf> {
    Ok(env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| env::home_dir().map(|home| home.join(".local/state")))
        .context("No state directory")?
        .join("canicode"))
}

fn open(dir: &Path) -> Result<Connection> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    let path = dir.join(FILE);
    let meta = catalog::parent(&path)?.metadata()?;
    ensure!(
        meta.is_dir() && meta.uid() == nix::unistd::geteuid().as_raw() && meta.mode() & 0o077 == 0,
        "Unsafe client cache directory"
    );
    // Closing even a read-only fd releases this process's SQLite record locks.
    // Publish a closed, private inode and only stat existing databases and sidecars.
    match path.symlink_metadata() {
        Ok(meta) => catalog::check_private(&meta)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let pending = tempfile::NamedTempFile::new_in(dir)?.into_temp_path();
            match pending.persist_noclobber(&path) {
                Ok(()) => {}
                Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
                    catalog::check_private(&path.symlink_metadata()?)?;
                }
                Err(error) => return Err(error.into()),
            }
        }
        Err(error) => return Err(error.into()),
    }
    for suffix in ["-wal", "-shm", "-journal"] {
        match dir.join(format!("{FILE}{suffix}")).symlink_metadata() {
            Ok(meta) => catalog::check_private(&meta)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    #[cfg(target_os = "macos")]
    let path = dir.canonicalize()?.join(FILE);
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    let mode: String = db.query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))?;
    ensure!(mode == "wal", "WAL unavailable");
    db.execute_batch(
        "PRAGMA synchronous=FULL;
        PRAGMA fullfsync=ON;
        CREATE TABLE IF NOT EXISTS cache (
            home BLOB NOT NULL, scope TEXT NOT NULL, key TEXT NOT NULL,
            revision BLOB NOT NULL, value BLOB NOT NULL,
            PRIMARY KEY(home, scope, key)
        ) WITHOUT ROWID;",
    )?;
    Ok(db)
}

// The shared engine serializes JSON. Do not copy connection documents or auth headers to WAL.
fn credential_field(name: &str) -> bool {
    let name: String = name
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .collect();
    [
        "token",
        "credential",
        "bearer",
        "dpop",
        "privatekey",
        "secret",
        "password",
        "authorization",
        "apikey",
        "cookie",
        "jwk",
        "passphrase",
        "signingkey",
        "keypair",
        "authheader",
        "privatepem",
        "sshkey",
        "keymaterial",
        "jwt",
    ]
    .iter()
    .any(|part| name.contains(part))
        || matches!(
            name.as_str(),
            "auth" | "pem" | "kty" | "sessionkey" | "ticket"
        )
}

fn check_text(text: &str) -> Result<()> {
    if text.len() < 5 {
        return Ok(());
    }
    if text.contains("eyJ") {
        for token in
            text.split(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '-' | '_' | '.'))
        {
            ensure!(
                !token.starts_with("eyJ") || token.matches('.').count() < 2,
                "JWT in draft"
            );
        }
    }
    let lower = text.to_ascii_lowercase();
    ensure!(
        !lower.contains("private key-----")
            && !lower.contains("private key block-----")
            && !lower.contains("bearer ")
            && !lower.contains("bearer\t")
            && !lower.contains("dpop ")
            && !lower.contains("dpop\t")
            && !lower.contains("\"kty\"")
            && !lower.contains("/api/assets/"),
        "Credential-like draft content"
    );
    for word in lower.split_whitespace() {
        if let Some((_, rest)) = word.split_once("://") {
            ensure!(
                !rest
                    .split(['/', '?', '#'])
                    .next()
                    .is_some_and(|host| host.contains('@')),
                "URL contains credentials"
            );
        }
        for part in word.split(['?', '&', '#', ';']) {
            if let Some((key, _)) = part.split_once(['=', ':']) {
                // Bearer route IDs are `bearer:<environmentId>`, not authorization headers.
                ensure!(
                    !part.contains('=') && part.starts_with("bearer:")
                        || key.len() > 128
                        || !credential_field(key),
                    "Credential parameter"
                );
            }
        }
    }
    Ok(())
}

fn reject_credentials(value: &Value) -> Result<()> {
    match value {
        Value::Array(items) => items.iter().try_for_each(reject_credentials),
        Value::Object(fields) => {
            for (key, item) in fields {
                ensure!(!credential_field(key), "Credential field in draft");
                if matches!(key.as_str(), "id" | "key" | "name")
                    && item.as_str().is_some_and(credential_field)
                    && fields.contains_key("value")
                {
                    bail!("Credential option in draft");
                }
                reject_credentials(item)?;
            }
            Ok(())
        }
        Value::String(text) => check_text(text),
        _ => Ok(()),
    }
}

fn validate(scope: &CacheScope, key: &str, value: &[u8]) -> Result<()> {
    ensure!(!credential_field(key), "Credential key cannot be cached");
    check_text(key)?;
    check_text(&scope.storage_namespace())?;
    if let CacheScope::Custom(kind) = scope {
        ensure!(!credential_field(kind), "Credential scope cannot be cached");
    }
    let text = std::str::from_utf8(value).context("Expected text or JSON cache data")?;
    match serde_json::from_str::<catalog::UniqueJson>(text) {
        Ok(data) => reject_credentials(&data.0),
        Err(_) if text.trim_start().starts_with(['{', '[', '"']) => bail!("Invalid cache JSON"),
        Err(_) => check_text(text),
    }
}

#[derive(Default)]
struct Changes {
    clear: bool,
    keys: BTreeMap<String, Change>,
}

#[derive(Default)]
struct Change {
    delete: bool,
    put: Option<(u64, Vec<u8>)>,
}

#[derive(Default)]
struct Batch(BTreeMap<CacheScope, Changes>);

impl Batch {
    fn stage(&mut self, op: CacheWriteOp) -> Result<()> {
        match op {
            CacheWriteOp::Put {
                scope,
                key,
                value,
                updated_at_ms,
            } => {
                validate(&scope, &key, &value)?;
                let change = self
                    .0
                    .entry(scope)
                    .or_default()
                    .keys
                    .entry(key)
                    .or_default();
                if change
                    .put
                    .as_ref()
                    .is_none_or(|(rev, _)| *rev <= updated_at_ms)
                {
                    change.put = Some((updated_at_ms, value));
                }
            }
            CacheWriteOp::Delete { scope, key } => {
                self.0.entry(scope).or_default().keys.insert(
                    key,
                    Change {
                        delete: true,
                        put: None,
                    },
                );
            }
            CacheWriteOp::ClearScope { scope } => {
                self.0.insert(
                    scope,
                    Changes {
                        clear: true,
                        ..Changes::default()
                    },
                );
            }
        }
        Ok(())
    }

    fn commit(&mut self, db: &mut Connection, home: &[u8]) -> Result<()> {
        if self.0.is_empty() {
            return Ok(());
        }
        let tx = db.transaction()?;
        for (scope, changes) in &self.0 {
            let ns = scope.storage_namespace();
            if changes.clear {
                tx.execute(
                    "DELETE FROM cache WHERE home=? AND scope=?",
                    params![home, ns],
                )?;
            }
            for (key, change) in &changes.keys {
                if change.delete && !changes.clear {
                    tx.prepare_cached("DELETE FROM cache WHERE home=? AND scope=? AND key=?")?
                        .execute(params![home, ns, key])?;
                }
                if let Some((rev, data)) = &change.put {
                    put(&tx, home, &ns, key, *rev, data)?;
                }
            }
        }
        tx.commit()?;
        self.0.clear();
        Ok(())
    }
}

// Fixed-width big-endian blobs compare in unsigned revision order, including u64::MAX.
fn put(
    tx: &Transaction<'_>,
    home: &[u8],
    ns: &str,
    key: &str,
    rev: u64,
    data: &[u8],
) -> Result<()> {
    tx.prepare_cached(
        "INSERT INTO cache(home,scope,key,revision,value) VALUES(?,?,?,?,?)
        ON CONFLICT(home,scope,key) DO UPDATE SET revision=excluded.revision,value=excluded.value
        WHERE excluded.revision >= cache.revision",
    )?
    .execute(params![home, ns, key, rev.to_be_bytes(), data])?;
    Ok(())
}

pub(crate) fn store_entry(
    tx: &Transaction<'_>,
    home: &[u8],
    scope: &CacheScope,
    entry: &CacheEntry,
) -> Result<()> {
    validate(scope, &entry.key, &entry.value)?;
    put(
        tx,
        home,
        &scope.storage_namespace(),
        &entry.key,
        entry.updated_at_ms,
        &entry.value,
    )
}

pub(crate) fn entries(db: &Connection, home: &[u8], scope: &CacheScope) -> Result<Vec<CacheEntry>> {
    let mut statement = db.prepare_cached(
        "SELECT key,value,revision FROM cache WHERE home=? AND scope=? ORDER BY key",
    )?;
    let rows = statement.query_map(params![home, scope.storage_namespace()], |row| {
        Ok(CacheEntry {
            key: row.get(0)?,
            value: row.get(1)?,
            updated_at_ms: u64::from_be_bytes(row.get(2)?),
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

type Reply<T> = oneshot::Sender<Result<T, CacheError>>;
type Work = Box<dyn FnOnce(&mut Connection, &[u8], Result<(), CacheError>) + Send>;

enum Message {
    Stage(CacheWriteOp, Reply<()>),
    Barrier(Work),
    Close(Reply<()>),
}

fn backend(error: impl std::fmt::Display) -> CacheError {
    CacheError::Backend(error.to_string())
}

fn run(
    mut db: Connection,
    home: &[u8],
    rx: mpsc::Receiver<Message>,
    fault: watch::Sender<Option<String>>,
) {
    let mut batch = Batch::default();
    let mut deadline = None::<Instant>;
    loop {
        let message = match deadline {
            Some(end) if Instant::now() >= end => Err(mpsc::RecvTimeoutError::Timeout),
            Some(end) => rx.recv_timeout(end.saturating_duration_since(Instant::now())),
            None => rx.recv().map_err(|_| mpsc::RecvTimeoutError::Disconnected),
        };
        if let Ok(Message::Stage(op, reply)) = message {
            let result = batch
                .stage(op)
                .map_err(|e| CacheError::Serialization(e.to_string()));
            if result.is_ok() && deadline.is_none() {
                deadline = Some(Instant::now() + WINDOW);
            }
            let _ = reply.send(result);
            continue;
        }
        let result = batch.commit(&mut db, home).map_err(backend);
        deadline = None;
        let error = result.as_ref().err().map(ToString::to_string);
        fault.send_if_modified(|previous| {
            if *previous == error {
                return false;
            }
            *previous = error;
            true
        });
        match message {
            Ok(Message::Barrier(work)) => work(&mut db, home, result),
            Ok(Message::Close(reply)) => {
                if result.is_ok() {
                    drop(db);
                    let _ = reply.send(result);
                    return;
                }
                let _ = reply.send(result);
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if let Err(error) = result {
                    tracing::error!(%error, "Client cache final flush failed");
                }
                break;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Ok(Message::Stage(..)) => unreachable!(),
        }
    }
}

#[derive(Clone)]
pub struct ClientCache {
    tx: mpsc::Sender<Message>,
    pub fault: watch::Receiver<Option<String>>,
}

impl ClientCache {
    pub async fn open(home: PathBuf) -> Result<Self> {
        Self::open_in(home, state_dir()?).await
    }

    pub async fn open_in(home: PathBuf, dir: PathBuf) -> Result<Self> {
        let (tx, rx) = mpsc::channel();
        let (fault_tx, fault) = watch::channel(None);
        let (ready, opened) = oneshot::channel();
        std::thread::Builder::new()
            .name("canicode-cache".into())
            .spawn(move || {
                let init = || -> Result<_> {
                    let home = Sha256::digest(home.canonicalize()?.as_os_str().as_bytes());
                    Ok((open(&dir)?, home))
                };
                match init() {
                    Ok((db, home)) => {
                        if ready.send(Ok(())).is_ok() {
                            run(db, &home, rx, fault_tx);
                        }
                    }
                    Err(error) => {
                        let _ = ready.send(Err(error));
                    }
                }
            })?;
        opened.await??;
        Ok(Self { tx, fault })
    }

    fn request<T: Send + 'static>(
        &self,
        build: impl FnOnce(Reply<T>) -> Message,
    ) -> PlatformFuture<'static, Result<T, CacheError>> {
        let (reply, receive) = oneshot::channel();
        let _ = self.tx.send(build(reply));
        boxed_platform_future(
            async move { receive.await.map_err(|_| backend("Client cache closed"))? },
        )
    }

    pub(crate) fn barrier<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Connection, &[u8]) -> Result<T> + Send + 'static,
    ) -> PlatformFuture<'static, Result<T, CacheError>> {
        self.request(|reply| {
            Message::Barrier(Box::new(move |db, home, flushed| {
                let _ = reply.send(flushed.and_then(|()| work(db, home).map_err(backend)));
            }))
        })
    }

    /// Stop accepting work after a successful commit. On failure the same handle can retry.
    pub async fn close(&self) -> Result<(), CacheError> {
        self.request(Message::Close).await
    }

    /// Register before accepting edits. Exit the application only after this resolves successfully.
    pub fn on_sigterm(&self) -> std::io::Result<PlatformFuture<'static, Result<(), CacheError>>> {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate())?;
        let cache = self.clone();
        Ok(boxed_platform_future(async move {
            term.recv()
                .await
                .context("SIGTERM listener closed")
                .map_err(backend)?;
            cache.close().await
        }))
    }
}

impl CacheStore for ClientCache {
    fn load_scope<'a>(
        &'a self,
        scope: &'a CacheScope,
    ) -> PlatformFuture<'a, Result<Vec<CacheEntry>, CacheError>> {
        let scope = scope.clone();
        self.barrier(move |db, home| entries(db, home, &scope))
    }
    fn enqueue_write<'a>(&'a self, op: CacheWriteOp) -> PlatformFuture<'a, Result<(), CacheError>> {
        self.request(|reply| Message::Stage(op, reply))
    }
    fn flush<'a>(&'a self) -> PlatformFuture<'a, Result<(), CacheError>> {
        self.barrier(|_, _| Ok(()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::FutureExt;
    use t3_client::CacheWriteOp::*;

    fn scope() -> CacheScope {
        CacheScope::Custom("sidebar".into())
    }
    fn edit(revision: u64, value: &str) -> CacheWriteOp {
        Put {
            scope: scope(),
            key: "view".into(),
            value: value.as_bytes().to_vec(),
            updated_at_ms: revision,
        }
    }
    async fn cache(dir: &Path) -> Result<ClientCache> {
        ClientCache::open_in(dir.into(), dir.join("state")).await
    }

    #[tokio::test]
    async fn second_home_preserves_sqlite_locks_against_other_processes() -> Result<()> {
        const CHILD: &str = "CANICODE_TEST_CACHE_LOCK_PATH";
        if let Some(path) = env::var_os(CHILD) {
            let db = Connection::open(path)?;
            db.busy_timeout(Duration::ZERO)?;
            let error = db
                .execute_batch("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE")
                .unwrap_err();
            assert_eq!(
                error.sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseBusy)
            );
            return Ok(());
        }
        let dir = tempfile::tempdir()?;
        let first = cache(dir.path()).await?;
        let state = dir.path().join("state");
        let second = ClientCache::open_in(state.clone(), state.clone()).await?;
        let child = std::process::Command::new(env::current_exe()?)
            .env(CHILD, state.join(FILE))
            .arg("client_cache::tests::second_home_preserves_sqlite_locks_against_other_processes")
            .output()?;
        assert!(
            child.status.success(),
            "{}",
            String::from_utf8_lossy(&child.stdout)
        );
        second.close().await?;
        first.close().await?;
        Ok(())
    }

    #[tokio::test]
    async fn refuses_insecure_databases_and_sidecars_without_mutating_them() -> Result<()> {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = tempfile::tempdir()?;
        let state = dir.path().join("state");
        fs::DirBuilder::new().mode(0o700).create(&state)?;
        let original = dir.path().join("original");
        fs::write(&original, b"unchanged")?;
        fs::set_permissions(&original, fs::Permissions::from_mode(0o600))?;
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let path = state.join(format!("{FILE}{suffix}"));
            symlink(&original, &path)?;
            assert!(cache(dir.path()).await.is_err());
            assert!(path.is_symlink());
            fs::remove_file(&path)?;
            fs::write(&path, b"insecure")?;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o604))?;
            assert!(cache(dir.path()).await.is_err());
            assert_eq!(fs::read(&path)?, b"insecure");
            fs::remove_file(path)?;
        }
        assert_eq!(fs::read(original)?, b"unchanged");
        Ok(())
    }

    #[tokio::test]
    async fn foreground_never_waits_for_sqlite_and_flush_is_a_commit_barrier() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let cache = cache(dir.path()).await?;
        let (entered, wait) = oneshot::channel();
        let (release, proceed) = mpsc::channel();
        let blocked = cache.barrier(move |_, _| {
            let _ = entered.send(std::thread::current().id());
            proceed.recv()?;
            Ok(())
        });
        assert_ne!(wait.await?, std::thread::current().id());
        let staged = cache.enqueue_write(edit(22, "new"));
        let mut flushed = cache.flush();
        assert!(flushed.as_mut().now_or_never().is_none());
        assert!(cache.load_scope(&scope()).now_or_never().is_none());
        let reader = Connection::open(dir.path().join("state").join(FILE))?;
        assert_eq!(
            reader.query_row("SELECT count(*) FROM cache", [], |row| row.get::<_, i64>(0))?,
            0
        );
        release.send(())?;
        blocked.await?;
        staged.await?;
        flushed.await?;
        assert_eq!(
            reader.query_row("SELECT value FROM cache", [], |row| row
                .get::<_, Vec<u8>>(0))?,
            b"new"
        );
        cache.close().await?;
        Ok(())
    }

    #[tokio::test]
    async fn disk_failure_rolls_back_whole_batch_and_close_can_retry() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let cache = cache(dir.path()).await?;
        let reader = Connection::open(dir.path().join("state").join(FILE))?;
        reader.execute_batch("CREATE TRIGGER full BEFORE INSERT ON cache WHEN new.key='view' BEGIN SELECT RAISE(ABORT,'disk full'); END;")?;
        cache
            .enqueue_write(Put {
                scope: scope(),
                key: "first".into(),
                value: b"a".to_vec(),
                updated_at_ms: 1,
            })
            .await?;
        cache.enqueue_write(edit(2, "unsaved")).await?;
        assert!(cache.flush().await.is_err());
        assert!(cache.close().await.is_err());
        assert!(
            cache
                .fault
                .borrow()
                .as_ref()
                .is_some_and(|s| s.contains("disk full"))
        );
        assert_eq!(
            reader.query_row("SELECT count(*) FROM cache", [], |r| r.get::<_, i64>(0))?,
            0
        );
        reader.execute_batch("DROP TRIGGER full")?;
        cache.close().await?;
        assert_eq!(
            reader.query_row("SELECT count(*) FROM cache", [], |r| r.get::<_, i64>(0))?,
            2
        );
        assert!(cache.fault.borrow().is_none());
        Ok(())
    }

    #[tokio::test]
    async fn revisions_home_isolation_delete_boundaries_and_secrets() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = cache(dir.path()).await?;
        let other =
            ClientCache::open_in(dir.path().join("state"), dir.path().join("state")).await?;
        for secret in [
            r#"{"nested":[{"refreshToken":"sensitive"}]}"#,
            "Bearer sensitive",
            "https://x/?token=hidden",
            r#"{"data":{"token":"sensitive"},"data":null}"#,
        ] {
            assert!(store.enqueue_write(edit(1, secret)).await.is_err());
        }
        for op in [edit(u64::MAX, "latest"), edit(3, "older")] {
            store.enqueue_write(op).await?;
        }
        store.flush().await?;
        store.enqueue_write(edit(4, "late")).await?;
        assert_eq!(store.load_scope(&scope()).await?[0].value, b"latest");
        assert!(other.load_scope(&scope()).await?.is_empty());
        store
            .enqueue_write(Delete {
                scope: scope(),
                key: "view".into(),
            })
            .await?;
        store.enqueue_write(edit(1, "restart")).await?;
        assert_eq!(store.load_scope(&scope()).await?[0].value, b"restart");
        store.enqueue_write(ClearScope { scope: scope() }).await?;
        assert!(store.load_scope(&scope()).await?.is_empty());
        store.close().await?;
        other.close().await?;
        Ok(())
    }

    #[tokio::test]
    async fn timer_flush_reports_sqlite_full_and_keeps_staged_edits() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut cache = cache(dir.path()).await?;
        let path = dir.path().join("state").join(FILE);
        for suffix in ["", "-wal", "-shm"] {
            let file = path.with_file_name(format!("{FILE}{suffix}"));
            assert_eq!(file.metadata()?.mode() & 0o077, 0);
        }
        cache
            .barrier(|db, _| {
                db.execute_batch("PRAGMA max_page_count=3")?;
                Ok(())
            })
            .await?;
        cache.enqueue_write(edit(7, &"a".repeat(65536))).await?;
        cache.fault.changed().await?;
        assert!(
            cache
                .fault
                .borrow()
                .as_ref()
                .is_some_and(|s| s.contains("full"))
        );
        assert!(cache.flush().await.is_err());
        cache.enqueue_write(edit(8, "fits")).await?;
        cache.close().await?;
        let reader = Connection::open(path)?;
        assert_eq!(
            reader.query_row("SELECT value FROM cache", [], |row| row
                .get::<_, Vec<u8>>(0))?,
            b"fits"
        );
        Ok(())
    }

    #[tokio::test]
    async fn sigterm_commits_pending_work_before_exit() -> Result<()> {
        const CHILD: &str = "CANICODE_TEST_CACHE_SIGTERM_DIR";
        if let Some(path) = env::var_os(CHILD) {
            let cache = cache(Path::new(&path)).await?;
            let exit = cache.on_sigterm()?;
            cache.enqueue_write(edit(7, "recovered")).await?;
            nix::sys::signal::raise(nix::sys::signal::Signal::SIGTERM)?;
            exit.await?;
            std::process::exit(0);
        }
        let dir = tempfile::tempdir()?;
        let output = std::process::Command::new(env::current_exe()?)
            .env(CHILD, dir.path())
            .arg("client_cache::tests::sigterm_commits_pending_work_before_exit")
            .output()?;
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let reopened = cache(dir.path()).await?;
        assert_eq!(reopened.load_scope(&scope()).await?[0].value, b"recovered");
        reopened.close().await?;
        Ok(())
    }
}
