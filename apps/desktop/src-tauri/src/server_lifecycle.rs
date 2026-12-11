use anyhow::{Context, Result, bail};
use http_body_util::{BodyExt, Empty, Limited};
use hyper::{Request, body::Bytes, client::conn::http1, header};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use std::{
    env,
    ffi::OsStr,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpListener},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use sysinfo::{Pid, ProcessStatus, ProcessesToUpdate, System};
use tokio::{
    net::TcpStream,
    process::Command,
    task::JoinHandle,
    time::{Instant, sleep, timeout},
};

const LOOPBACK: &str = "127.0.0.1";
const STARTUP: Duration = Duration::from_secs(60);
const STOP: Duration = Duration::from_secs(10);
const RETRY: Duration = Duration::from_millis(200);
const HTTP_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServerState {
    pub(crate) pid: u32,
    pub(crate) version: String,
    pub(crate) port: u16,
    bind_host: String,
    pub(crate) bearer_token: String,
    started_at: String,
    #[serde(default)]
    process_started_at: Option<u64>,
}

impl ServerState {
    pub(crate) fn origin(&self) -> String {
        format!("http://{LOOPBACK}:{}", self.port)
    }

    fn matches(&self, running: &RuntimeRecord) -> bool {
        self.bind_host == LOOPBACK
            && self.pid == running.pid
            && self.version == running.server_version
            && self.port == running.port
            && self.started_at == running.started_at
            && self
                .process_started_at
                .is_none_or(|birth| process_birth(self.pid) == Some(birth))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeRecord {
    pid: u32,
    host: String,
    port: u16,
    origin: String,
    started_at: String,
    server_version: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Descriptor {
    environment_id: String,
    server_version: String,
}

#[derive(Deserialize)]
struct Session {
    authenticated: bool,
}

#[derive(Deserialize)]
struct Pairing {
    credential: String,
}

struct LoopbackHttp {
    server: SocketAddrV4,
    client: SocketAddrV4,
    requests: http1::SendRequest<Empty<Bytes>>,
    driver: JoinHandle<()>,
}

impl LoopbackHttp {
    async fn connect(server: SocketAddrV4) -> Result<Self> {
        let stream = timeout(HTTP_TIMEOUT, TcpStream::connect(server)).await??;
        let SocketAddr::V4(client) = stream.local_addr()? else {
            bail!("The local Canicode connection is not IPv4");
        };
        let (requests, connection) = http1::handshake(TokioIo::new(stream)).await?;
        let driver = tokio::spawn(async move {
            let _ = connection.await;
        });
        Ok(Self {
            server,
            client,
            requests,
            driver,
        })
    }

    async fn get<T: serde::de::DeserializeOwned>(
        &mut self,
        path: &str,
        bearer: Option<&str>,
    ) -> Result<T> {
        let mut request = Request::get(path).header(header::HOST, self.server.to_string());
        if let Some(bearer) = bearer {
            let mut value = header::HeaderValue::from_str(&format!("Bearer {bearer}"))?;
            value.set_sensitive(true);
            request = request.header(header::AUTHORIZATION, value);
        }
        let request = request.body(Empty::new())?;
        timeout(HTTP_TIMEOUT, async {
            self.requests.ready().await?;
            let response = self.requests.send_request(request).await?;
            if !response.status().is_success() {
                bail!("Canicode {path} returned {}", response.status());
            }
            let body = Limited::new(response.into_body(), 64 * 1024)
                .collect()
                .await
                .map_err(anyhow::Error::from_boxed)?;
            Ok(serde_json::from_slice(&body.to_bytes())?)
        })
        .await?
    }
}

impl Drop for LoopbackHttp {
    fn drop(&mut self) {
        self.driver.abort();
    }
}

const WINDOWS_CLI: &str = "canicode.exe";
const WINDOWS_SHIM: &str = "canicode.cmd";
const CLI: &str = if cfg!(windows) {
    WINDOWS_CLI
} else {
    "canicode"
};
const SERVER: &str = if cfg!(windows) {
    "canicode-server.exe"
} else {
    "canicode-server"
};

fn is_executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        nix::unistd::access(path, nix::unistd::AccessFlags::X_OK).is_ok()
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn resolve_windows_cmd_shim(shim_path: &Path) -> Option<PathBuf> {
    if !shim_path.is_file() {
        return None;
    }
    let contents = fs::read_to_string(shim_path).ok()?;
    let mut lines = contents.trim_end_matches([' ', '\t', '\r', '\n']).lines();
    if lines.next()?.trim_matches([' ', '\t']) != "@echo off" {
        return None;
    }
    // Read the installer's target as a literal path; never run it through cmd.exe.
    let (target, args) = lines
        .next()?
        .trim_start_matches([' ', '\t'])
        .strip_prefix('"')?
        .split_once('"')?;
    if !args.starts_with([' ', '\t'])
        || args.trim_start_matches([' ', '\t']) != "%*"
        || lines.next().is_some()
    {
        return None;
    }
    let target = Path::new(target);
    if target.is_absolute()
        && target.file_name()?.eq_ignore_ascii_case(WINDOWS_CLI)
        && is_executable(target)
    {
        Some(target.to_path_buf())
    } else {
        None
    }
}

fn find_installed_cli(search_path: Option<&OsStr>, cli: &str) -> Option<PathBuf> {
    search_path
        .into_iter()
        .flat_map(env::split_paths)
        .find_map(|dir| {
            let candidate = dir.join(cli);
            if is_executable(&candidate) {
                Some(candidate)
            } else if cli == WINDOWS_CLI {
                resolve_windows_cmd_shim(&dir.join(WINDOWS_SHIM))
            } else {
                None
            }
        })
}

fn find_launcher(
    override_bin: Option<&OsStr>,
    resources: Option<&Path>,
    desktop_exe: Option<&Path>,
    search_path: Option<&OsStr>,
) -> Result<PathBuf> {
    let resolve_override = |path: PathBuf| {
        if cfg!(windows)
            && path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd"))
        {
            resolve_windows_cmd_shim(&path)
        } else {
            is_executable(&path).then_some(path)
        }
    };
    if let Some(value) = override_bin {
        let path = Path::new(value);
        let bare = path.file_name() == Some(value);
        let path = if cfg!(windows) && path.extension().is_none() {
            std::borrow::Cow::Owned(path.with_extension("exe"))
        } else {
            std::borrow::Cow::Borrowed(path)
        };
        let launcher = if bare {
            search_path
                .into_iter()
                .flat_map(env::split_paths)
                .find_map(|dir| resolve_override(dir.join(&path)))
        } else {
            resolve_override(path.into_owned())
        };
        return std::path::absolute(launcher.with_context(|| {
            format!("CANICODE_SERVER_BIN ({value:?}) does not name an executable. Set it to the path of a matching Canicode CLI/server binary.")
        })?)
        .context("Resolve CANICODE_SERVER_BIN");
    }

    let launcher = [resources, desktop_exe.and_then(Path::parent)]
        .into_iter()
        .flatten()
        .flat_map(|dir| [SERVER, CLI].map(|name| dir.join(name)))
        .find(|path| is_executable(path))
        .or_else(|| find_installed_cli(search_path, CLI))
        .with_context(|| {
            let path_launchers = if cfg!(windows) {
                "canicode.exe or canicode.cmd"
            } else {
                CLI
            };
            format!(
                "The standalone Canicode desktop app requires the Canicode CLI/server binary. \
                 Checked CANICODE_SERVER_BIN (unset), {SERVER} and {CLI} in the bundle resources \
                 and next to the desktop executable, and {path_launchers} on PATH. \
                 Install {path_launchers} on PATH or set CANICODE_SERVER_BIN to a matching executable."
            )
        })?;
    std::path::absolute(launcher).context("Resolve the Canicode CLI/server path")
}

pub(crate) struct Lifecycle {
    pub(crate) home: PathBuf,
    expected: String,
    launcher: Result<PathBuf>,
}

impl Lifecycle {
    pub(crate) fn new(home: PathBuf, resources: Option<PathBuf>) -> Self {
        let launcher = find_launcher(
            env::var_os("CANICODE_SERVER_BIN").as_deref(),
            resources.as_deref(),
            env::current_exe().ok().as_deref(),
            env::var_os("PATH").as_deref(),
        );
        let expected =
            env::var("CANICODE_SERVER_VERSION").unwrap_or_else(|_| built_version().into());
        Self {
            home,
            expected,
            launcher,
        }
    }

    pub(crate) async fn attach_or_start(&self) -> Result<(ServerState, String)> {
        let _lock = self.lock().await?;
        let saved: Option<ServerState> = read_json(&self.state_path())?;
        let running = self.running()?;
        let mut stop = None;
        if let Some(running) = running {
            let known = saved.as_ref().filter(|saved| saved.matches(&running));
            let mut state = self.state_for(&running)?;
            if running.server_version == self.expected
                && let Ok((mut environment, mut http)) = self.descriptor(&state).await
            {
                if let Some(saved) = known {
                    state.bearer_token.clone_from(&saved.bearer_token);
                }
                if !self.authenticated(&state, &mut http).await {
                    drop(http);
                    state.bearer_token = self.issue_session().await?;
                    let (descriptor, mut http) = self.descriptor(&state).await?;
                    if !self.authenticated(&state, &mut http).await {
                        bail!("The loopback server did not accept the desktop session");
                    }
                    environment = descriptor;
                }
                write_json(&self.state_path(), &state)?;
                return Ok((state, environment.environment_id));
            }
            if known.is_none() {
                bail!(
                    "A non-managed server (PID {}, version {}) owns this home but is not a healthy version {} server; stop it before retrying",
                    running.pid,
                    running.server_version,
                    self.expected
                );
            }
            stop = Some((
                state.pid,
                state
                    .process_started_at
                    .context("Missing process identity")?,
            ));
        } else if let Some(saved) = saved
            && let Some(birth) = saved.process_started_at
        {
            stop = Some((saved.pid, birth));
        }
        let mut version = self.command()?;
        version.arg("--version");
        let version = command_output(version, "read Canicode server version").await?;
        let reported = version.split_ascii_whitespace().last();
        if reported.map(|value| value.strip_prefix('v').unwrap_or(value))
            != Some(self.expected.as_str())
        {
            bail!(
                "The installed server does not match version {}; set CANICODE_SERVER_BIN to a matching executable",
                self.expected
            );
        }
        if let Some((pid, birth)) = stop {
            terminate(pid, birth).await?;
        }
        remove_if_present(&self.state_path())?;
        self.start().await
    }

    pub(crate) async fn stop(&self) -> Result<()> {
        let _lock = self.lock().await?;
        if let Some(saved) = read_json::<ServerState>(&self.state_path())? {
            if let Some(birth) = saved.process_started_at {
                terminate(saved.pid, birth).await?;
            } else if let Some(running) = self.running()?.filter(|running| saved.matches(running)) {
                let state = self.state_for(&running)?;
                terminate(
                    state.pid,
                    state
                        .process_started_at
                        .context("Missing process identity")?,
                )
                .await?;
            }
            remove_if_present(&self.state_path())?;
        }
        Ok(())
    }

    pub(crate) async fn live(&self, state: &ServerState) -> bool {
        self.descriptor(state).await.is_ok()
    }

    pub(crate) async fn pairing_credential(&self, state: &ServerState) -> Result<String> {
        self.require_current(state)?;
        let mut command = self.command()?;
        command
            .args([
                "auth",
                "pairing",
                "create",
                "--ttl",
                "5m",
                "--label",
                "WireGuard pairing",
                "--json",
            ])
            .arg("--base-dir")
            .arg(&self.home);
        let output = command_output(command, "issue a WireGuard pairing credential").await?;
        Ok(serde_json::from_str::<Pairing>(&output)?.credential)
    }

    async fn start(&self) -> Result<(ServerState, String)> {
        let port = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0))?
            .local_addr()?
            .port();
        let log = private_options()
            .append(true)
            .create(true)
            .open(self.home.join("server.log"))?;
        let mut command = self.command()?;
        command
            .args([
                "start",
                "--mode",
                "desktop",
                "--no-browser",
                "--host",
                LOOPBACK,
                "--port",
            ])
            .arg(port.to_string())
            .arg("--base-dir")
            .arg(&self.home)
            .stdin(Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log);
        // A launcher bootstrap descriptor opts the server into parent-death shutdown.
        // This lifecycle issues its session through the host CLI instead.
        command.env_remove("T3CODE_BOOTSTRAP_FD");
        #[cfg(unix)]
        command.process_group(0);
        #[cfg(windows)]
        command.creation_flags(0x0000_0008 | 0x0000_0200);
        let mut child = command
            .spawn()
            .context("Start the Canicode server (set CANICODE_SERVER_BIN if needed)")?;
        let pid = child.id().context("The Canicode server did not start")?;
        let birth = process_birth(pid);
        let result = async {
            let deadline = Instant::now() + STARTUP;
            let (running, server_birth) = loop {
                if let Some(status) = child.try_wait()? {
                    bail!("Server exited with {status}; see server.log in CANICODE_HOME");
                }
                if let Some(record) = self.running()? {
                    if record.port != port || record.server_version != self.expected {
                        bail!("The running server does not match the process started by Canicode");
                    }
                    let server_birth = birth
                        .and_then(|birth| launched_server_birth(pid, birth, record.pid))
                        .context(
                            "The running server is not the Canicode launcher or its direct child",
                        )?;
                    break (record, server_birth);
                }
                if Instant::now() >= deadline {
                    bail!("Canicode server startup timed out; see server.log in CANICODE_HOME");
                }
                sleep(RETRY).await;
            };
            let mut state = self.state_for(&running)?;
            if state.process_started_at != Some(server_birth) {
                bail!("The Canicode server process changed during startup");
            }
            let (descriptor, mut http) = self.descriptor(&state).await?;
            state.bearer_token = self.issue_session().await?;
            if !self.authenticated(&state, &mut http).await {
                bail!("The loopback server did not accept the desktop session");
            }
            write_json(&self.state_path(), &state)?;
            Ok((state, descriptor.environment_id))
        }
        .await;
        if result.is_err()
            && let Some(birth) = birth
            && let Err(error) = terminate(pid, birth).await
        {
            tracing::warn!(%error, "Could not stop the unsuccessful server launch");
        }
        tokio::spawn(async move {
            let _ = child.wait().await;
        });
        result
    }

    fn command(&self) -> Result<Command> {
        let launcher = self
            .launcher
            .as_ref()
            .map_err(|error| anyhow::anyhow!("{error:#}"))?;
        let mut command = Command::new(launcher);
        // The packaged backend is isolated from Electron and development launcher settings.
        for (name, _) in env::vars_os() {
            if matches!(name.to_str(), Some(name) if name.starts_with("T3CODE_") || name == "VITE_DEV_SERVER_URL")
            {
                command.env_remove(name);
            }
        }
        Ok(command)
    }

    async fn issue_session(&self) -> Result<String> {
        let mut command = self.command()?;
        command
            .args([
                "auth",
                "session",
                "issue",
                "--token-only",
                "--subject",
                "desktop",
                "--label",
                "Canicode Desktop",
            ])
            .arg("--base-dir")
            .arg(&self.home);
        let output = command_output(command, "issue the Canicode desktop session").await?;
        let token = output.trim();
        if token.is_empty() || token.bytes().any(|b| !b.is_ascii_graphic()) {
            bail!("The server CLI returned an invalid session token");
        }
        Ok(token.to_owned())
    }

    async fn descriptor(&self, state: &ServerState) -> Result<(Descriptor, LoopbackHttp)> {
        self.require_current(state)?;
        verify_listener_owner(state.pid, state.port).await?;
        let mut http =
            LoopbackHttp::connect(SocketAddrV4::new(Ipv4Addr::LOCALHOST, state.port)).await?;
        let info: Descriptor = http.get("/.well-known/t3/environment", None).await?;
        let expected_id = fs::read_to_string(self.home.join("userdata/environment-id"))?;
        if info.server_version != state.version || info.environment_id != expected_id.trim() {
            bail!("The loopback server identity or version does not match this home");
        }
        Ok((info, http))
    }

    async fn authenticated(&self, state: &ServerState, http: &mut LoopbackHttp) -> bool {
        if state.bearer_token.is_empty() {
            return false;
        }
        async {
            self.require_current(state)?;
            // The listener check precedes the descriptor. Verify the accepted socket too:
            // the bearer must go down that same connection, never a new dial to the port.
            verify_socket_owner(state.pid, http.server, Some(http.client)).await?;
            let session: Session = http
                .get("/api/auth/session", Some(&state.bearer_token))
                .await?;
            Ok::<_, anyhow::Error>(session.authenticated)
        }
        .await
        .unwrap_or(false)
    }

    fn require_current(&self, state: &ServerState) -> Result<()> {
        if !self
            .running()?
            .is_some_and(|running| state.matches(&running))
        {
            bail!("The local Canicode server is no longer running");
        }
        Ok(())
    }

    fn state_for(&self, running: &RuntimeRecord) -> Result<ServerState> {
        Ok(ServerState {
            pid: running.pid,
            process_started_at: Some(process_birth(running.pid).context("Server exited")?),
            version: running.server_version.clone(),
            port: running.port,
            bind_host: LOOPBACK.into(),
            bearer_token: String::new(),
            started_at: running.started_at.clone(),
        })
    }

    fn running(&self) -> Result<Option<RuntimeRecord>> {
        let Some(record) = read_json::<RuntimeRecord>(&self.home.join("userdata/server.json"))?
        else {
            return Ok(None);
        };
        let Some(identity) = process_identity(record.pid) else {
            return Ok(None);
        };
        let expected_origin = format!("http://{LOOPBACK}:{}", record.port);
        if record.host != LOOPBACK || record.port == 0 || record.origin != expected_origin {
            bail!("This Canicode home is owned by a non-loopback server");
        }
        // A stale runtime file may name a reused PID. Its replacement cannot predate the record.
        let created = chrono::DateTime::parse_from_rfc3339(&record.started_at)?.timestamp();
        if i64::try_from(identity.started).is_ok_and(|birth| birth > created) {
            return Ok(None);
        }
        Ok(Some(record))
    }

    fn state_path(&self) -> PathBuf {
        self.home.join("server-state.json")
    }

    async fn lock(&self) -> Result<File> {
        let file = private_options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.home.join("desktop-server.lock"))?;
        let deadline = Instant::now() + STARTUP;
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(file),
                Err(std::fs::TryLockError::WouldBlock) if Instant::now() < deadline => {
                    sleep(RETRY).await
                }
                Err(error) => return Err(error).context("Lock Canicode desktop server state"),
            }
        }
    }
}

fn built_version() -> &'static str {
    option_env!("APP_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))
}

fn home_directory_name(version: &str) -> &'static str {
    let channel = version
        .split_once('-')
        .and_then(|(_, suffix)| suffix.split('.').next());
    match channel {
        Some("preview" | "pr") => ".canicode-v2-preview",
        Some("nightly") => ".canicode-v2-nightly",
        _ => ".canicode-v2",
    }
}

pub(crate) fn home() -> Result<PathBuf> {
    home_with_override(None)
}

pub(crate) fn home_with_override(override_home: Option<PathBuf>) -> Result<PathBuf> {
    let user_home = env::home_dir()
        .context("No user home directory")?
        .canonicalize()?;
    let requested = override_home
        .or_else(|| {
            env::var_os("CANICODE_HOME")
                .filter(|home| !home.is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| user_home.join(home_directory_name(built_version())));
    claim_home(&requested, &user_home)
}

fn canonical_home_path(path: &Path) -> io::Result<PathBuf> {
    match fs::canonicalize(path) {
        Err(error)
            if error.kind() == io::ErrorKind::NotFound
                && matches!(fs::symlink_metadata(path), Err(err) if err.kind() == io::ErrorKind::NotFound) =>
        {
            match (path.parent(), path.file_name()) {
                (Some(parent), Some(name)) => Ok(canonical_home_path(parent)?.join(name)),
                _ => Err(error),
            }
        }
        result => result,
    }
}

fn claim_home(requested: &Path, user_home: &Path) -> Result<PathBuf> {
    let requested = std::path::absolute(requested)?;
    let upstream = user_home.join(".t3");
    let upstream = match canonical_home_path(&upstream) {
        Ok(path) => path,
        Err(error) if error.kind() == io::ErrorKind::NotFound => upstream,
        Err(error) => return Err(error.into()),
    };
    let check = |home: &Path| -> Result<()> {
        let overlaps = |other: &Path| home.starts_with(other) || other.starts_with(home);
        if home
            .components()
            .chain(requested.components())
            .any(|part| part.as_os_str().eq_ignore_ascii_case(".t3"))
            || overlaps(&upstream)
        {
            bail!("Refusing upstream .t3 state. Choose a separate CANICODE_HOME");
        }
        if user_home.starts_with(home) {
            bail!("Choose a dedicated CANICODE_HOME directory");
        }
        for name in ["userdata", "dev", "runtime", "caches"] {
            match canonical_home_path(&upstream.join(name)) {
                Ok(state) if overlaps(&state) => {
                    bail!("Refusing upstream .t3 state. Choose a separate CANICODE_HOME");
                }
                Ok(_) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(())
    };
    let home = canonical_home_path(&requested)?;
    check(&home)?;
    if !home.is_dir() {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&home)?;
    }
    let home = fs::canonicalize(home)?;
    check(&home)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let meta = fs::metadata(&home)?;
        if meta.uid() != nix::unistd::geteuid().as_raw() || meta.permissions().mode() & 0o022 != 0 {
            bail!("CANICODE_HOME must be owned by this user and not writable by others");
        }
    }
    let marker = home.join(".product-identity");
    if !verify_home_marker(&marker)? {
        if fs::read_dir(&home)?.next().transpose()?.is_some() {
            if !verify_home_marker(&marker)? {
                bail!("Cannot establish ownership of nonempty CANICODE_HOME");
            }
        } else {
            let mut pending = tempfile::NamedTempFile::new_in(&home)?;
            pending.write_all(b"canicode\n")?;
            pending.as_file().sync_all()?;
            match pending.persist_noclobber(&marker) {
                Ok(_) => {}
                Err(error)
                    if error.error.kind() == io::ErrorKind::AlreadyExists
                        && verify_home_marker(&marker)? => {}
                Err(error) => return Err(error.into()),
            }
        }
    }
    Ok(home)
}

fn verify_home_marker(marker: &Path) -> Result<bool> {
    let metadata = match fs::symlink_metadata(marker) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 {
            bail!("CANICODE_HOME requires a Canicode ownership marker");
        }
    }
    if !metadata.is_file() || fs::read(marker)? != b"canicode\n" {
        bail!("CANICODE_HOME requires a Canicode ownership marker");
    }
    Ok(true)
}

fn private_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

pub(crate) fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(
            serde_json::from_slice(&bytes).with_context(|| format!("Read {}", path.display()))?,
        )),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

pub(crate) fn write_json(path: &Path, value: &impl Serialize) -> Result<()> {
    let mut tempfile =
        tempfile::NamedTempFile::new_in(path.parent().context("Missing data directory")?)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tempfile
            .as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    serde_json::to_writer(&mut tempfile, value)?;
    tempfile.write_all(b"\n")?;
    tempfile.as_file().sync_all()?;
    tempfile.persist(path)?;
    Ok(())
}

fn remove_if_present(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

async fn verify_listener_owner(pid: u32, port: u16) -> Result<()> {
    verify_socket_owner(pid, SocketAddrV4::new(Ipv4Addr::LOCALHOST, port), None).await
}

#[cfg(target_os = "linux")]
async fn verify_socket_owner(
    pid: u32,
    local: SocketAddrV4,
    peer: Option<SocketAddrV4>,
) -> Result<()> {
    use std::os::unix::fs::MetadataExt;

    fn proc_address(address: SocketAddrV4) -> String {
        let ip = u32::from_ne_bytes(address.ip().octets());
        format!("{ip:08X}:{:04X}", address.port())
    }

    let process = PathBuf::from(format!("/proc/{pid}"));
    if fs::metadata(&process)?.uid() != nix::unistd::geteuid().as_raw() {
        bail!("The Canicode socket owner is not the current OS user");
    }

    let (remote, status) = match peer {
        Some(peer) => (proc_address(peer), "01"),
        None => ("00000000:0000".into(), "0A"),
    };
    let local_address = proc_address(local);
    let table = fs::read_to_string("/proc/net/tcp")?;
    let mut inodes = table.lines().skip(1).filter_map(|line| {
        let mut fields = line.split_ascii_whitespace().skip(1);
        if fields.next()? == local_address && fields.next()? == remote && fields.next()? == status {
            return fields.nth(5).filter(|inode| *inode != "0");
        }
        None
    });
    let inode = inodes.next().context("No matching Canicode TCP socket")?;
    if inodes.next().is_some() {
        bail!("Multiple TCP sockets match the Canicode endpoint");
    }

    let socket = PathBuf::from(format!("socket:[{inode}]"));
    for entry in fs::read_dir(process.join("fd"))? {
        match fs::read_link(entry?.path()) {
            Ok(target) if target == socket => return Ok(()),
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    bail!("Canicode PID {pid} does not own the TCP socket on {local}");
}

#[cfg(target_os = "macos")]
async fn verify_socket_owner(
    pid: u32,
    local: SocketAddrV4,
    peer: Option<SocketAddrV4>,
) -> Result<()> {
    let (state, name) = match peer {
        Some(peer) => ("-sTCP:ESTABLISHED", format!("n{local}->{peer}")),
        None => ("-sTCP:LISTEN", format!("n{local}")),
    };
    let mut command = Command::new("/usr/sbin/lsof");
    command.args([
        "-nP",
        "-a",
        "-p",
        &pid.to_string(),
        &format!("-iTCP@{local}"),
        state,
        "-Fn",
    ]);
    let output = command_output(command, "verify the Canicode TCP socket owner").await?;
    if !output.lines().any(|line| line == name) {
        bail!("Canicode PID {pid} does not own the TCP socket on {local}");
    }
    Ok(())
}

#[cfg(windows)]
async fn verify_socket_owner(
    pid: u32,
    local: SocketAddrV4,
    peer: Option<SocketAddrV4>,
) -> Result<()> {
    let system_root = env::var_os("SystemRoot").context("Missing Windows system root")?;
    let mut command = Command::new(PathBuf::from(system_root).join("System32/netstat.exe"));
    command
        .args(["-ano", "-p", "tcp"])
        .creation_flags(0x0800_0000);
    let output = command_stdout(command, "verify the Canicode TCP socket owner").await?;
    let output = String::from_utf8_lossy(&output);
    let remote_address = peer
        .unwrap_or_else(|| SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0))
        .to_string();
    let local_address = local.to_string();
    let mut owners = output.lines().filter_map(|line| {
        let mut fields = line.split_ascii_whitespace();
        // netstat -a lists active connections and listeners. Match numeric endpoints,
        // not localized status labels; listeners have a zero remote address and port.
        if fields.next()? == "TCP"
            && fields.next()? == local_address
            && fields.next()? == remote_address
        {
            return fields.last()?.parse::<u32>().ok();
        }
        None
    });
    if owners.next() != Some(pid) || owners.next().is_some() {
        bail!("Canicode PID {pid} does not uniquely own the TCP socket on {local}");
    }
    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
async fn verify_socket_owner(_: u32, _: SocketAddrV4, _: Option<SocketAddrV4>) -> Result<()> {
    bail!("Canicode cannot verify TCP socket ownership on this platform");
}

fn process_birth(pid: u32) -> Option<u64> {
    process_identity(pid).map(|identity| identity.birth)
}

fn launched_server_birth(launcher: u32, launcher_birth: u64, server: u32) -> Option<u64> {
    let candidate = process_identity(server)?;
    let owner = process_identity(launcher)?;
    (owner.birth == launcher_birth
        && (server == launcher
            || (candidate.parent == Some(launcher) && candidate.started >= owner.started)))
        .then_some(candidate.birth)
}

struct ProcessIdentity {
    birth: u64,
    started: u64,
    parent: Option<u32>,
}

fn process_identity(pid: u32) -> Option<ProcessIdentity> {
    if pid == 0 {
        return None;
    }
    let mut system = System::new();
    let process_id = Pid::from_u32(pid);
    system.refresh_processes(ProcessesToUpdate::Some(&[process_id]), true);
    let process = system.process(process_id)?;
    if matches!(
        process.status(),
        ProcessStatus::Zombie | ProcessStatus::Dead
    ) {
        return None;
    }
    let started = process.start_time();
    #[cfg(target_os = "linux")]
    let (birth, parent) = {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let (_, fields) = stat.rsplit_once(") ")?;
        let mut fields = fields.split_ascii_whitespace();
        let parent = fields.nth(1)?.parse().ok()?;
        let ticks: u64 = fields.nth(17)?.parse().ok()?;
        (System::boot_time().rotate_left(32) ^ ticks, Some(parent))
    };
    #[cfg(not(target_os = "linux"))]
    let (birth, parent) = (started, process.parent().map(Pid::as_u32));
    Some(ProcessIdentity {
        birth,
        started,
        parent,
    })
}

async fn terminate(pid: u32, birth: u64) -> Result<()> {
    if pid == std::process::id() || process_birth(pid) != Some(birth) {
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    {
        use rustix::process::{Pid, PidfdFlags, Signal, pidfd_open, pidfd_send_signal};
        let pidfd = match pidfd_open(
            Pid::from_raw(i32::try_from(pid)?).context("Invalid server PID")?,
            PidfdFlags::empty(),
        ) {
            Ok(fd) => fd,
            Err(rustix::io::Errno::SRCH) => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        if process_birth(pid) != Some(birth) {
            return Ok(());
        }
        match pidfd_send_signal(&pidfd, Signal::TERM) {
            Ok(()) => {}
            Err(rustix::io::Errno::SRCH) => return Ok(()),
            Err(error) => return Err(error.into()),
        }
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        use nix::{
            errno::Errno,
            sys::signal::{Signal, kill},
            unistd::Pid,
        };
        match kill(Pid::from_raw(i32::try_from(pid)?), Signal::SIGTERM) {
            Ok(()) => {}
            Err(Errno::ESRCH) => return Ok(()),
            Err(error) => return Err(error.into()),
        }
    }
    #[cfg(windows)]
    {
        let mut command = Command::new("taskkill.exe");
        command.args(["/PID", &pid.to_string()]);
        command_output(command, "stop the Canicode server").await?;
    }
    let deadline = Instant::now() + STOP;
    while process_birth(pid) == Some(birth) {
        if Instant::now() >= deadline {
            bail!("Server PID {pid} did not exit after the graceful shutdown request");
        }
        sleep(RETRY).await;
    }
    Ok(())
}

async fn command_output(command: Command, purpose: &str) -> Result<String> {
    Ok(String::from_utf8(command_stdout(command, purpose).await?)?)
}

async fn command_stdout(mut command: Command, purpose: &str) -> Result<Vec<u8>> {
    let output = timeout(Duration::from_secs(20), command.kill_on_drop(true).output())
        .await
        .with_context(|| format!("Timed out: {purpose}"))??;
    if !output.status.success() {
        bail!("Could not {purpose} ({})", output.status);
    }
    Ok(output.stdout)
}

#[cfg(test)]
mod launcher_tests {
    use super::*;

    fn write_executable(path: &Path) -> Result<()> {
        fs::write(path, "")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }

    fn installer_shim(target: &Path) -> String {
        format!("@echo off\r\n\"{}\" %*", target.display())
    }

    #[test]
    fn resolves_the_installer_shim_to_an_executable() -> Result<()> {
        let root = tempfile::tempdir()?;
        let target = root.path().join("version with spaces").join("Canicode.EXE");
        fs::create_dir(target.parent().unwrap())?;
        write_executable(&target)?;
        let shim = root.path().join(WINDOWS_SHIM);
        fs::write(&shim, installer_shim(&target))?;
        assert_eq!(
            resolve_windows_cmd_shim(&shim).as_deref(),
            Some(target.as_path())
        );
        #[cfg(windows)]
        assert_eq!(
            find_launcher(Some(shim.as_os_str()), None, None, None)?,
            target
        );
        Ok(())
    }

    #[test]
    fn rejects_shims_that_do_not_directly_name_an_existing_canicode_exe() -> Result<()> {
        let root = tempfile::tempdir()?;
        let shim = root.path().join(WINDOWS_SHIM);
        let target = root.path().join(WINDOWS_CLI);
        let other = root.path().join("other.exe");
        write_executable(&target)?;
        write_executable(&other)?;
        let valid = installer_shim(&target);
        for contents in [
            format!("@echo on\r\n\"{}\" %*", target.display()),
            format!("{valid} & echo unexpected"),
            format!("{valid}\r\necho unexpected"),
            installer_shim(Path::new(WINDOWS_CLI)),
            installer_shim(&other),
            installer_shim(&root.path().join("missing").join(WINDOWS_CLI)),
        ] {
            fs::write(&shim, &contents)?;
            assert_eq!(resolve_windows_cmd_shim(&shim), None, "{contents:?}");
        }
        Ok(())
    }

    #[test]
    fn prefers_an_exe_within_each_path_directory_but_keeps_path_order() -> Result<()> {
        let root = tempfile::tempdir()?;
        let first = root.path().join("first");
        let second = root.path().join("second");
        fs::create_dir(&first)?;
        fs::create_dir(&second)?;
        let first_exe = first.join(WINDOWS_CLI);
        let second_exe = second.join(WINDOWS_CLI);
        let installed_dir = root.path().join("version");
        fs::create_dir(&installed_dir)?;
        let installed = installed_dir.join(WINDOWS_CLI);
        for exe in [&first_exe, &second_exe, &installed] {
            write_executable(exe)?;
        }
        let shim = first.join(WINDOWS_SHIM);
        fs::write(&shim, installer_shim(&installed))?;
        let path = env::join_paths([first, second])?;
        let find = || {
            if cfg!(windows) {
                find_launcher(None, None, None, Some(&path)).ok()
            } else {
                find_installed_cli(Some(&path), WINDOWS_CLI)
            }
        };
        assert_eq!(find().as_deref(), Some(first_exe.as_path()));
        fs::remove_file(first_exe)?;
        assert_eq!(find(), Some(installed));
        fs::write(shim, "@echo off\r\necho wrong launcher")?;
        assert_eq!(find(), Some(second_exe));
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use chrono::Utc;
    use http_body_util::Full;
    use hyper::{Response, body::Bytes, server::conn::http1, service::service_fn};
    use hyper_util::rt::TokioIo;
    use serde_json::json;

    fn executable(path: &Path) -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        fs::write(path, "#!/bin/sh\nexit 0\n")?;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
        Ok(())
    }

    #[test]
    fn discovers_the_override_then_resources_then_sibling_then_path() -> Result<()> {
        let root = tempfile::tempdir()?;
        let resources = root.path().join("resources");
        let desktop = root.path().join("desktop");
        let bin = root.path().join("bin");
        for dir in [&resources, &desktop, &bin] {
            fs::create_dir(dir)?;
        }
        let desktop_exe = desktop.join("canicode-desktop");
        let override_bin = root.path().join("override");
        let bundled = resources.join(CLI);
        let sibling = desktop.join(SERVER);
        let on_path = bin.join(CLI);
        let custom = bin.join("custom");
        for path in [&override_bin, &bundled, &sibling, &on_path, &custom] {
            executable(path)?;
        }
        fs::write(resources.join(SERVER), "not executable")?;
        let search = |override_bin| {
            find_launcher(
                override_bin,
                Some(&resources),
                Some(&desktop_exe),
                Some(bin.as_os_str()),
            )
        };
        assert_eq!(search(Some(override_bin.as_os_str()))?, override_bin);
        assert_eq!(search(Some(OsStr::new("custom")))?, custom);
        assert_eq!(search(None)?, bundled);
        fs::remove_file(bundled)?;
        assert_eq!(search(None)?, sibling);
        fs::remove_file(sibling)?;
        assert_eq!(search(None)?, on_path);
        Ok(())
    }

    #[test]
    fn invalid_override_does_not_fall_back_to_an_installed_cli() -> Result<()> {
        let root = tempfile::tempdir()?;
        executable(&root.path().join(CLI))?;
        let missing = root.path().join("missing");
        let not_executable = root.path().join("not-executable");
        fs::write(&not_executable, "")?;
        for path in [missing, not_executable] {
            let error = find_launcher(Some(path.as_os_str()), Some(root.path()), None, None)
                .unwrap_err()
                .to_string();
            assert!(error.contains("CANICODE_SERVER_BIN") && error.contains("executable"));
        }
        Ok(())
    }

    #[test]
    fn missing_launcher_explains_the_dependency_and_how_to_install_it() -> Result<()> {
        let root = tempfile::tempdir()?;
        let error = find_launcher(None, Some(root.path()), None, Some(root.path().as_os_str()))
            .unwrap_err()
            .to_string();
        for detail in [
            "standalone Canicode desktop app requires",
            "bundle resources",
            "next to the desktop executable",
            "Install canicode on PATH or set CANICODE_SERVER_BIN",
        ] {
            assert!(error.contains(detail), "{error}");
        }
        Ok(())
    }

    #[test]
    fn selects_the_same_home_channel_as_the_server() {
        assert_eq!(home_directory_name("0.1.14"), ".canicode-v2");
        assert_eq!(
            home_directory_name("0.1.14-nightly.20261206"),
            ".canicode-v2-nightly"
        );
        assert_eq!(
            home_directory_name("0.1.14-preview.3"),
            ".canicode-v2-preview"
        );
        assert_eq!(home_directory_name("0.1.14-pr.3"), ".canicode-v2-preview");
    }

    #[test]
    fn claims_empty_home_and_reuses_marked_home_with_state() -> Result<()> {
        let user_home = tempfile::tempdir()?;
        let home = user_home.path().join(".canicode-v2");
        fs::create_dir(&home)?;
        let canonical = claim_home(&home, user_home.path())?;
        assert_eq!(
            fs::read(canonical.join(".product-identity"))?,
            b"canicode\n"
        );
        fs::write(home.join("server.log"), "existing")?;
        assert_eq!(claim_home(&home, user_home.path())?, canonical);
        assert_eq!(fs::read_to_string(home.join("server.log"))?, "existing");
        Ok(())
    }

    #[test]
    fn refuses_foreign_nonempty_home_without_writing_a_marker() -> Result<()> {
        let user_home = tempfile::tempdir()?;
        let home = user_home.path().join("foreign");
        fs::create_dir(&home)?;
        fs::write(home.join("foreign-state"), "not Canicode")?;
        assert!(claim_home(&home, user_home.path()).is_err());
        assert!(!home.join(".product-identity").exists());
        fs::write(home.join(".product-identity"), "t3code\n")?;
        assert!(claim_home(&home, user_home.path()).is_err());
        Ok(())
    }

    #[test]
    fn refuses_upstream_home_and_symlinked_descendants_before_creating_them() -> Result<()> {
        let user_home = tempfile::tempdir()?;
        let upstream = user_home.path().join(".t3");
        assert!(claim_home(&upstream, user_home.path()).is_err());
        assert!(!upstream.exists());
        fs::create_dir(&upstream)?;
        let alias = user_home.path().join("alias");
        std::os::unix::fs::symlink(&upstream, &alias)?;
        assert!(claim_home(&alias.join("new"), user_home.path()).is_err());
        assert!(!upstream.join("new").exists());
        Ok(())
    }

    #[tokio::test]
    async fn accepts_live_direct_child_but_not_unrelated_or_reused_launcher() -> Result<()> {
        let mut server = Command::new("sleep").arg("60").kill_on_drop(true).spawn()?;
        let pid = server.id().context("test child PID")?;
        let launcher = std::process::id();
        let birth = process_birth(launcher).context("launcher identity")?;
        let server_birth = process_birth(pid).context("server identity")?;
        assert_eq!(
            launched_server_birth(launcher, birth, launcher),
            Some(birth)
        );
        assert_eq!(
            launched_server_birth(launcher, birth, pid),
            Some(server_birth)
        );
        assert_eq!(launched_server_birth(pid, server_birth, launcher), None);
        assert_eq!(launched_server_birth(launcher, birth ^ 1, pid), None);
        server.kill().await?;
        Ok(())
    }

    fn lifecycle(home: PathBuf, launcher: PathBuf) -> Lifecycle {
        Lifecycle {
            home,
            launcher: Ok(launcher),
            expected: "1.2.3".into(),
        }
    }

    fn write_runtime(manager: &Lifecycle, pid: u32, port: u16) -> Result<ServerState> {
        let start = Utc::now().to_rfc3339();
        fs::create_dir(manager.home.join("userdata"))?;
        fs::write(manager.home.join("userdata/environment-id"), "fixture\n")?;
        write_json(
            &manager.home.join("userdata/server.json"),
            &json!({
                "pid":pid, "host":LOOPBACK, "port":port, "origin":format!("http://{LOOPBACK}:{port}"),
                "serverVersion":"1.2.3", "startedAt":start,
            }),
        )?;
        Ok(ServerState {
            pid,
            version: "1.2.3".into(),
            port,
            bind_host: LOOPBACK.into(),
            bearer_token: "fixture-token".into(),
            started_at: start,
            process_started_at: process_birth(pid),
        })
    }

    #[tokio::test]
    async fn attaches_to_authenticated_matching_server() -> Result<()> {
        let home = tempfile::tempdir()?;
        let pid = std::process::id();
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let manager = lifecycle(home.path().to_owned(), home.path().join("must-not-execute"));
        let state = write_runtime(&manager, pid, listener.local_addr()?.port())?;
        write_json(&manager.state_path(), &state)?;
        let http = tokio::spawn(async move {
            let (stream, _) = listener.accept().await?;
            let descriptor_sent = std::cell::Cell::new(false);
            let service = service_fn(move |request: hyper::Request<hyper::body::Incoming>| {
                let authorization = request.headers().get(header::AUTHORIZATION);
                let body = match request.uri().path() {
                    "/.well-known/t3/environment" => {
                        assert!(!descriptor_sent.replace(true));
                        assert!(authorization.is_none());
                        json!({"environmentId":"fixture", "serverVersion":"1.2.3"})
                    }
                    "/api/auth/session" => {
                        assert!(descriptor_sent.get());
                        assert_eq!(
                            authorization,
                            Some(&header::HeaderValue::from_static("Bearer fixture-token"))
                        );
                        json!({"authenticated":true})
                    }
                    path => panic!("Unexpected fixture request: {path}"),
                };
                std::future::ready(Ok::<_, std::convert::Infallible>(Response::new(Full::new(
                    Bytes::from(body.to_string()),
                ))))
            });
            http1::Builder::new()
                .serve_connection(TokioIo::new(stream), service)
                .await?;
            Ok::<_, anyhow::Error>(())
        });
        let (attached, environment) = manager.attach_or_start().await?;
        assert_eq!(attached.pid, pid);
        assert_eq!(environment, "fixture");
        http.await??;
        Ok(())
    }

    #[tokio::test]
    async fn refuses_to_contact_a_listener_not_owned_by_the_recorded_pid() -> Result<()> {
        let home = tempfile::tempdir()?;
        let mut child = Command::new("sleep").arg("60").kill_on_drop(true).spawn()?;
        let pid = child.id().context("test child PID")?;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let manager = lifecycle(home.path().to_owned(), home.path().join("must-not-execute"));
        let state = write_runtime(&manager, pid, listener.local_addr()?.port())?;
        manager.require_current(&state)?;
        assert!(manager.descriptor(&state).await.is_err());
        assert!(
            matches!(listener.accept(), Err(error) if error.kind() == io::ErrorKind::WouldBlock)
        );
        child.kill().await?;
        Ok(())
    }

    #[tokio::test]
    async fn rejects_a_descriptor_with_the_wrong_environment_or_version() -> Result<()> {
        for (environment, version) in [("wrong", "1.2.3"), ("fixture", "0.0.1")] {
            let home = tempfile::tempdir()?;
            let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let manager = lifecycle(home.path().to_owned(), home.path().join("must-not-execute"));
            let state = write_runtime(&manager, std::process::id(), listener.local_addr()?.port())?;
            let http = tokio::spawn(async move {
                let (stream, _) = listener.accept().await?;
                let service = service_fn(|request: hyper::Request<hyper::body::Incoming>| {
                    assert_eq!(request.uri().path(), "/.well-known/t3/environment");
                    assert!(!request.headers().contains_key(header::AUTHORIZATION));
                    let body = json!({"environmentId":environment, "serverVersion":version});
                    std::future::ready(Ok::<_, std::convert::Infallible>(Response::new(Full::new(
                        Bytes::from(body.to_string()),
                    ))))
                });
                http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await?;
                Ok::<_, anyhow::Error>(())
            });
            let error = manager
                .descriptor(&state)
                .await
                .err()
                .context("must reject descriptor")?;
            assert!(
                error
                    .to_string()
                    .contains("identity or version does not match")
            );
            http.await??;
        }
        Ok(())
    }

    #[tokio::test]
    async fn only_explicit_stop_terminates_the_managed_process() -> Result<()> {
        let home = tempfile::tempdir()?;
        let mut child = Command::new("sleep").arg("60").kill_on_drop(true).spawn()?;
        let pid = child.id().context("test child PID")?;
        let manager = lifecycle(home.path().to_owned(), PathBuf::new());
        let state = write_runtime(&manager, pid, 5773)?;
        write_json(&manager.state_path(), &state)?;
        drop(manager);
        assert!(child.try_wait()?.is_none());
        lifecycle(home.path().to_owned(), PathBuf::new())
            .stop()
            .await?;
        child.wait().await?;
        assert!(!home.path().join("server-state.json").exists());
        Ok(())
    }

    #[tokio::test]
    async fn stale_descriptor_never_signals_a_process_with_a_different_birth_identity() -> Result<()>
    {
        let home = tempfile::tempdir()?;
        let mut child = Command::new("sleep").arg("60").kill_on_drop(true).spawn()?;
        let pid = child.id().context("test child PID")?;
        let manager = lifecycle(home.path().to_owned(), PathBuf::new());
        write_json(
            &manager.state_path(),
            &ServerState {
                pid,
                version: "0.0.1".into(),
                port: 5773,
                bind_host: LOOPBACK.into(),
                bearer_token: "stale-token".into(),
                started_at: Utc::now().to_rfc3339(),
                process_started_at: process_birth(pid).map(|birth| birth ^ 1),
            },
        )?;
        manager.stop().await?;
        assert!(child.try_wait()?.is_none());
        assert!(!manager.state_path().exists());
        child.kill().await?;
        Ok(())
    }

    #[tokio::test]
    async fn does_not_replace_an_unknown_version_owner() -> Result<()> {
        let home = tempfile::tempdir()?;
        let mut child = Command::new("sleep").arg("60").kill_on_drop(true).spawn()?;
        let pid = child.id().context("test child PID")?;
        fs::create_dir(home.path().join("userdata"))?;
        write_json(
            &home.path().join("userdata/server.json"),
            &json!({
                "pid":pid, "host":LOOPBACK, "port":5773, "origin":"http://127.0.0.1:5773",
                "serverVersion":"1.2.2", "startedAt":Utc::now().to_rfc3339()
            }),
        )?;
        let manager = lifecycle(home.path().to_owned(), home.path().join("must-not-execute"));
        let error = manager
            .attach_or_start()
            .await
            .err()
            .context("must reject unexpected owner")?;
        assert!(error.to_string().contains("non-managed server"));
        assert!(child.try_wait()?.is_none());
        child.kill().await?;
        Ok(())
    }
}
