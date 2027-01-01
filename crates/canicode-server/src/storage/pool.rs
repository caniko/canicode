//! Bundled `rusqlite` 0.39 connection management:
//! - Single-owner lock (`server-owner.sqlite`, exclusive transaction, never unlinked, exit 78 on contention)
//! - Serialized writer running on a dedicated OS thread completely outside Tokio executors
//! - `T3CODE_SQLITE_READERS` (`0..=16`) pool of dedicated read-only OS threads
//! - Read-your-own-writes consistency across writer & reader pool
//! - Online backup enforcing `PRAGMA journal_mode = DELETE` and zero `-wal`/`-shm` sidecars

use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use rusqlite::backup::Backup;
use rusqlite::{Connection, OpenFlags};
use thiserror::Error;
use tokio::sync::oneshot;

use crate::storage::migrations::{MigrationError, check_database_history_readonly};

/// Environment variable controlling the WAL read-only worker count (`0..=16`).
pub const SQLITE_READERS_ENV: &str = "T3CODE_SQLITE_READERS";

/// Maximum allowed reader pool size (clamped identically to `apps/server/src/persistence/Sqlite.ts`).
pub const MAX_SQLITE_READERS: usize = 16;

/// Default reader pool size when `T3CODE_SQLITE_READERS` is unset.
pub const DEFAULT_SQLITE_READERS: usize = 4;

/// WAL checkpoint size cap (128 MiB, matching `Sqlite.ts`).
pub const WAL_SIZE_LIMIT_BYTES: i64 = 128 * 1024 * 1024;

/// Exit code matching `SERVER_EXIT_CODE_STATE_DIR_OWNED` and `MigrationHistoryError`.
pub const EXIT_CODE_STATE_DIR_OWNED: i32 = 78;

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("A Canicode server already owns {state_dir} (exit code {EXIT_CODE_STATE_DIR_OWNED}).")]
    StateDirOwned { state_dir: PathBuf },
    #[error(transparent)]
    Migration(#[from] MigrationError),
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("storage worker stopped unexpectedly")]
    WorkerStopped,
    #[error("backup invariant failed: {0}")]
    BackupInvariant(String),
}

impl StorageError {
    pub fn exit_code(&self) -> Option<i32> {
        match self {
            Self::StateDirOwned { .. } => Some(EXIT_CODE_STATE_DIR_OWNED),
            Self::Migration(err) => err.exit_code(),
            _ => None,
        }
    }
}

/// Parses `T3CODE_SQLITE_READERS`, clamping valid integers to `0..=16`.
pub fn parse_reader_count(raw: Option<&str>) -> usize {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return DEFAULT_SQLITE_READERS;
    };
    match trimmed.parse::<usize>() {
        Ok(n) => n.min(MAX_SQLITE_READERS),
        Err(_) => DEFAULT_SQLITE_READERS,
    }
}

/// Reads `T3CODE_SQLITE_READERS` from the current process environment.
pub fn reader_count_from_env() -> usize {
    parse_reader_count(std::env::var(SQLITE_READERS_ENV).ok().as_deref())
}

/// Single-owner state-directory lock backed by an exclusive transaction on `server-owner.sqlite`.
///
/// Mirrors `apps/server/src/serverOwnership.ts`: the file never stores user data and must NEVER
/// be unlinked while held; the OS releases the lock automatically even on SIGKILL.
pub struct ServerOwnershipLock {
    _conn: Mutex<Connection>,
    lock_path: PathBuf,
    state_dir: PathBuf,
}

impl ServerOwnershipLock {
    pub fn acquire(state_dir: impl AsRef<Path>) -> Result<Self, StorageError> {
        let state_dir = state_dir.as_ref().to_path_buf();
        fs::create_dir_all(&state_dir)?;
        let lock_path = state_dir.join("server-owner.sqlite");

        // Ensure the anchor file exists before inspecting its inode.
        if fs::metadata(&lock_path).is_err() {
            let _ = OpenOptions::new().create(true).append(true).open(&lock_path)?;
        }
        let before_id = file_identity(&lock_path)?;

        let conn = Connection::open(&lock_path)?;
        if let Err(err) = conn.execute_batch("PRAGMA busy_timeout = 250; BEGIN EXCLUSIVE;") {
            if is_sqlite_busy(&err) {
                return Err(StorageError::StateDirOwned { state_dir });
            }
            return Err(StorageError::Sqlite(err));
        }

        // Verify the lock file wasn't unlinked/replaced during acquire.
        let after_id = file_identity(&lock_path)?;
        if before_id != after_id {
            let _ = conn.execute_batch("ROLLBACK;");
            return Err(StorageError::StateDirOwned { state_dir });
        }

        Ok(Self {
            _conn: Mutex::new(conn),
            lock_path,
            state_dir,
        })
    }

    /// Probes whether another process currently holds the ownership lock without modifying it.
    pub fn is_held(state_dir: impl AsRef<Path>) -> bool {
        let lock_path = state_dir.as_ref().join("server-owner.sqlite");
        if !lock_path.exists() {
            return false;
        }
        let Ok(conn) = Connection::open(&lock_path) else {
            return false;
        };
        match conn.execute_batch("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;") {
            Ok(()) => {
                let _ = conn.execute_batch("ROLLBACK;");
                false
            }
            Err(err) => is_sqlite_busy(&err),
        }
    }

    pub fn lock_path(&self) -> &Path {
        &self.lock_path
    }

    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }
}

impl Drop for ServerOwnershipLock {
    fn drop(&mut self) {
        if let Ok(conn) = self._conn.lock() {
            let _ = conn.execute_batch("ROLLBACK;");
        }
        // Never unlink `server-owner.sqlite`.
    }
}

fn is_sqlite_busy(err: &rusqlite::Error) -> bool {
    matches!(
        err,
        rusqlite::Error::SqliteFailure(code, _)
            if code.code == rusqlite::ErrorCode::DatabaseBusy
                || code.code == rusqlite::ErrorCode::DatabaseLocked
    )
}

#[cfg(unix)]
fn file_identity(path: &Path) -> std::io::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::metadata(path)?;
    Ok((meta.dev(), meta.ino()))
}

#[cfg(not(unix))]
fn file_identity(path: &Path) -> std::io::Result<(u64, u64)> {
    let meta = fs::metadata(path)?;
    Ok((0, meta.len()))
}

#[derive(Clone, Debug)]
pub struct StorageConfig {
    pub db_path: Option<PathBuf>,
    pub state_dir: Option<PathBuf>,
    pub reader_count: usize,
    pub acquire_owner_lock: bool,
}

impl StorageConfig {
    pub fn file(db_path: impl Into<PathBuf>) -> Self {
        let db_path = db_path.into();
        let state_dir = db_path.parent().map(Path::to_path_buf);
        Self {
            db_path: Some(db_path),
            state_dir,
            reader_count: reader_count_from_env(),
            acquire_owner_lock: true,
        }
    }

    pub fn in_memory() -> Self {
        Self {
            db_path: None,
            state_dir: None,
            reader_count: 0,
            acquire_owner_lock: false,
        }
    }

    pub fn with_reader_count(mut self, count: usize) -> Self {
        self.reader_count = count.min(MAX_SQLITE_READERS);
        self
    }

    pub fn with_owner_lock(mut self, acquire: bool) -> Self {
        self.acquire_owner_lock = acquire;
        self
    }
}

type ConnJob = Box<dyn FnOnce(&mut Connection) + Send + 'static>;

enum WorkerMsg {
    Run(ConnJob),
    Shutdown,
}

struct DedicatedWorker {
    tx: mpsc::Sender<WorkerMsg>,
    thread_id: thread::ThreadId,
    handle: Mutex<Option<JoinHandle<()>>>,
}

impl DedicatedWorker {
    fn spawn(name: String, conn: Connection) -> Result<Self, StorageError> {
        let (tx, rx) = mpsc::channel::<WorkerMsg>();
        let (tid_tx, tid_rx) = mpsc::sync_channel::<thread::ThreadId>(1);
        let handle = thread::Builder::new()
            .name(name)
            .spawn(move || {
                let _ = tid_tx.send(thread::current().id());
                let mut conn = conn;
                while let Ok(msg) = rx.recv() {
                    match msg {
                        WorkerMsg::Run(job) => {
                            job(&mut conn);
                            // Ensure no dangling transaction leaks across jobs (preserves RYW freshness).
                            if !conn.is_autocommit() {
                                let _ = conn.execute_batch("ROLLBACK;");
                            }
                        }
                        WorkerMsg::Shutdown => break,
                    }
                }
            })?;
        let thread_id = tid_rx.recv().map_err(|_| StorageError::WorkerStopped)?;
        Ok(Self {
            tx,
            thread_id,
            handle: Mutex::new(Some(handle)),
        })
    }

    async fn run<T, E, F>(&self, f: F) -> Result<Result<T, E>, StorageError>
    where
        T: Send + 'static,
        E: Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T, E> + Send + 'static,
    {
        let (reply_tx, reply_rx) = oneshot::channel();
        let job: ConnJob = Box::new(move |conn| {
            let res = f(conn);
            let _ = reply_tx.send(res);
        });
        self.tx
            .send(WorkerMsg::Run(job))
            .map_err(|_| StorageError::WorkerStopped)?;
        reply_rx.await.map_err(|_| StorageError::WorkerStopped)
    }

    fn run_blocking<T, E, F>(&self, f: F) -> Result<Result<T, E>, StorageError>
    where
        T: Send + 'static,
        E: Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T, E> + Send + 'static,
    {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        let job: ConnJob = Box::new(move |conn| {
            let res = f(conn);
            let _ = reply_tx.send(res);
        });
        self.tx
            .send(WorkerMsg::Run(job))
            .map_err(|_| StorageError::WorkerStopped)?;
        reply_rx.recv().map_err(|_| StorageError::WorkerStopped)
    }

    fn shutdown(&self) {
        let _ = self.tx.send(WorkerMsg::Shutdown);
        if let Ok(mut guard) = self.handle.lock()
            && let Some(handle) = guard.take()
        {
            let _ = handle.join();
        }
    }
}

impl Drop for DedicatedWorker {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Applies the frozen P4A SQLite pragmas on the primary writer connection.
fn configure_writer_pragmas(conn: &Connection, in_memory: bool) -> Result<(), StorageError> {
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;
         PRAGMA foreign_keys = ON;",
    )?;

    // Fresh-only incremental auto-vacuum (existing DBs require offline VACUUM).
    let table_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table'",
        [],
        |row| row.get(0),
    )?;
    if table_count == 0 {
        conn.execute_batch("PRAGMA auto_vacuum = INCREMENTAL;")?;
    }

    if !in_memory {
        conn.execute_batch("PRAGMA journal_mode = WAL;")?;
    }
    conn.execute_batch(&format!(
        "PRAGMA synchronous = NORMAL;
         PRAGMA checkpoint_fullfsync = ON;
         PRAGMA journal_size_limit = {WAL_SIZE_LIMIT_BYTES};
         PRAGMA cache_size = -8000;
         PRAGMA temp_store = {};",
        if in_memory { "MEMORY" } else { "FILE" }
    ))?;
    Ok(())
}

fn clear_stale_sqlite_stat1(conn: &Connection) -> Result<(), StorageError> {
    let has_stat1: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1')",
            [],
            |row| row.get(0),
        )?;
    if has_stat1 {
        conn.execute_batch("DELETE FROM sqlite_stat1; ANALYZE sqlite_schema;")?;
    }
    Ok(())
}

fn open_reader_connection(path: &Path) -> Result<Connection, StorageError> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;
         PRAGMA query_only = ON;
         PRAGMA cache_size = -8000;
         PRAGMA temp_store = FILE;",
    )?;
    Ok(conn)
}

/// Primary storage handle for `canicode-server`.
///
/// Holds the optional single-owner lock, a serialized OS writer thread outside Tokio,
/// and `0..=16` dedicated read-only WAL reader threads.
pub struct Storage {
    inner: Arc<StorageInner>,
}

struct StorageInner {
    db_path: Option<PathBuf>,
    // Drop readers before writer so SQLite closes the writer last (unlinking -wal/-shm),
    // and drop _owner_lock last so no concurrent owner can open the state dir mid-close.
    readers: Vec<DedicatedWorker>,
    writer: DedicatedWorker,
    _owner_lock: Option<ServerOwnershipLock>,
    next_reader: AtomicUsize,
    write_epoch: AtomicU64,
    applied_migrations: Vec<(i64, String)>,
}

impl Clone for Storage {
    fn clone(&self) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
        }
    }
}

impl Storage {
    /// Opens, locks (when configured), validates/converges to v142, and starts writer + reader workers.
    pub fn open(config: StorageConfig) -> Result<Self, StorageError> {
        let in_memory = config.db_path.is_none();

        // Pre-check read-only BEFORE opening any writable handle or creating parent sidecars,
        // guaranteeing zero mutation on rejected / corrupt / pre-138 databases.
        if let Some(ref db_path) = config.db_path
            && db_path.exists()
        {
            check_database_history_readonly(db_path)?;
        }

        let owner_lock = if config.acquire_owner_lock {
            let state_dir = config
                .state_dir
                .clone()
                .or_else(|| config.db_path.as_ref().and_then(|p| p.parent().map(Path::to_path_buf)))
                .ok_or_else(|| {
                    StorageError::Io(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        "acquire_owner_lock requires a state_dir or db_path",
                    ))
                })?;
            Some(ServerOwnershipLock::acquire(state_dir)?)
        } else {
            None
        };

        if let Some(ref db_path) = config.db_path
            && let Some(parent) = db_path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)?;
        }

        let mut writer_conn = match config.db_path {
            Some(ref path) => Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_WRITE
                    | OpenFlags::SQLITE_OPEN_CREATE
                    | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )?,
            None => Connection::open_in_memory()?,
        };

        configure_writer_pragmas(&writer_conn, in_memory)?;
        let applied_migrations = super::initialize_schema(&mut writer_conn)?;
        clear_stale_sqlite_stat1(&writer_conn)?;

        let writer = DedicatedWorker::spawn("canicode-sqlite-writer".to_string(), writer_conn)?;

        let mut readers = Vec::new();
        if let Some(ref path) = config.db_path {
            let count = config.reader_count.min(MAX_SQLITE_READERS);
            for idx in 0..count {
                let reader_conn = open_reader_connection(path)?;
                let worker =
                    DedicatedWorker::spawn(format!("canicode-sqlite-reader-{idx}"), reader_conn)?;
                readers.push(worker);
            }
        }

        Ok(Self {
            inner: Arc::new(StorageInner {
                db_path: config.db_path,
                readers,
                writer,
                _owner_lock: owner_lock,
                next_reader: AtomicUsize::new(0),
                write_epoch: AtomicU64::new(0),
                applied_migrations,
            }),
        })
    }

    pub fn db_path(&self) -> Option<&Path> {
        self.inner.db_path.as_deref()
    }

    pub fn reader_count(&self) -> usize {
        self.inner.readers.len()
    }

    pub fn writer_thread_id(&self) -> thread::ThreadId {
        self.inner.writer.thread_id
    }

    pub fn reader_thread_ids(&self) -> Vec<thread::ThreadId> {
        self.inner.readers.iter().map(|r| r.thread_id).collect()
    }

    pub fn write_epoch(&self) -> u64 {
        self.inner.write_epoch.load(Ordering::Acquire)
    }

    pub fn applied_migrations(&self) -> &[(i64, String)] {
        &self.inner.applied_migrations
    }

    /// Executes a serialized write closure on the dedicated writer OS thread (off Tokio executors).
    /// Increments `write_epoch` after commit so subsequent reads observe committed WAL frames.
    pub async fn write<T, E, F>(&self, f: F) -> Result<T, E>
    where
        T: Send + 'static,
        E: From<StorageError> + Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T, E> + Send + 'static,
    {
        let epoch = Arc::clone(&self.inner);
        self.inner
            .writer
            .run(move |conn| {
                let res = f(conn);
                if res.is_ok() {
                    epoch.write_epoch.fetch_add(1, Ordering::Release);
                }
                res
            })
            .await
            .map_err(E::from)?
    }

    /// Executes a transactional write closure on the dedicated writer OS thread.
    pub async fn write_tx<T, E, F>(&self, f: F) -> Result<T, E>
    where
        T: Send + 'static,
        E: From<StorageError> + From<rusqlite::Error> + Send + 'static,
        F: FnOnce(&rusqlite::Transaction<'_>) -> Result<T, E> + Send + 'static,
    {
        self.write(move |conn| {
            let tx = conn.transaction().map_err(E::from)?;
            let out = f(&tx)?;
            tx.commit().map_err(E::from)?;
            Ok(out)
        })
        .await
    }

    /// Executes a read closure on the WAL reader pool (or writer thread when `reader_count == 0`
    /// or in-memory). Guarantees read-your-own-writes visibility for any write whose `.await`
    /// completed prior to this call.
    pub async fn read<T, E, F>(&self, f: F) -> Result<T, E>
    where
        T: Send + 'static,
        E: From<StorageError> + Send + 'static,
        F: FnOnce(&Connection) -> Result<T, E> + Send + 'static,
    {
        // Acquire barrier paired with writer's Release increment.
        let _ = self.inner.write_epoch.load(Ordering::Acquire);
        let worker = if self.inner.readers.is_empty() {
            &self.inner.writer
        } else {
            let idx = self.inner.next_reader.fetch_add(1, Ordering::Relaxed)
                % self.inner.readers.len();
            &self.inner.readers[idx]
        };
        worker
            .run(move |conn| f(&*conn))
            .await
            .map_err(E::from)?
    }

    /// Blocking write helper for synchronous contexts/tests.
    pub fn write_blocking<T, E, F>(&self, f: F) -> Result<T, E>
    where
        T: Send + 'static,
        E: From<StorageError> + Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T, E> + Send + 'static,
    {
        let epoch = Arc::clone(&self.inner);
        self.inner
            .writer
            .run_blocking(move |conn| {
                let res = f(conn);
                if res.is_ok() {
                    epoch.write_epoch.fetch_add(1, Ordering::Release);
                }
                res
            })
            .map_err(E::from)?
    }

    /// Blocking read helper for synchronous contexts/tests.
    pub fn read_blocking<T, E, F>(&self, f: F) -> Result<T, E>
    where
        T: Send + 'static,
        E: From<StorageError> + Send + 'static,
        F: FnOnce(&Connection) -> Result<T, E> + Send + 'static,
    {
        let _ = self.inner.write_epoch.load(Ordering::Acquire);
        let worker = if self.inner.readers.is_empty() {
            &self.inner.writer
        } else {
            let idx = self.inner.next_reader.fetch_add(1, Ordering::Relaxed)
                % self.inner.readers.len();
            &self.inner.readers[idx]
        };
        worker
            .run_blocking(move |conn| f(&*conn))
            .map_err(E::from)?
    }

    /// Online SQLite backup honoring P0.1 Pre-Execution Fix 2:
    /// 1. Run `rusqlite::backup::Backup` to destination connection
    /// 2. Drop `Backup` handle completely
    /// 3. Execute `PRAGMA journal_mode = DELETE` on destination and verify `"delete"`
    /// 4. Assert destination `-wal` and `-shm` sidecar files do not exist
    /// 5. Close destination cleanly, fsync destination file & parent dir, enforce `0600` mode
    pub async fn online_backup(&self, destination: PathBuf) -> Result<(), StorageError> {
        self.write(move |src_conn| -> Result<(), StorageError> {
            if let Some(parent) = destination.parent()
                && !parent.as_os_str().is_empty()
            {
                fs::create_dir_all(parent)?;
            }
            if destination.exists() {
                fs::remove_file(&destination)?;
            }

            {
                let mut dst_conn = Connection::open(&destination)?;
                {
                    let backup = Backup::new(src_conn, &mut dst_conn)?;
                    backup.run_to_completion(100, Duration::from_millis(5), None)?;
                } // Backup handle dropped completely before changing journal mode.

                let mode: String =
                    dst_conn.query_row("PRAGMA journal_mode = DELETE;", [], |r| r.get(0))?;
                if !mode.eq_ignore_ascii_case("delete") {
                    return Err(StorageError::BackupInvariant(format!(
                        "expected destination journal_mode 'delete', got '{mode}'"
                    )));
                }

                let wal = PathBuf::from(format!("{}-wal", destination.display()));
                let shm = PathBuf::from(format!("{}-shm", destination.display()));
                if wal.exists() || shm.exists() {
                    return Err(StorageError::BackupInvariant(
                        "backup destination retained -wal or -shm sidecar files".to_string(),
                    ));
                }
            } // Destination connection closed cleanly before fsync/chmod.

            let file = File::open(&destination)?;
            file.sync_all()?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&destination, fs::Permissions::from_mode(0o600))?;
            }
            if let Some(parent) = destination.parent()
                && !parent.as_os_str().is_empty()
                && let Ok(dir) = File::open(parent)
            {
                let _ = dir.sync_all();
            }
            Ok(())
        })
        .await
    }
}
