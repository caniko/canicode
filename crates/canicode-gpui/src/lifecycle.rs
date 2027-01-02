//! Native shell services. Only a standalone host ever owns a server controller.
use anyhow::{Context, Result, bail, ensure};
use canicode_protocol::rpc::{
    ServerConfigStreamEvent, SubscribeServerConfigInput, WS_METHOD_SERVER_GET_CONFIG,
    WS_METHOD_SUBSCRIBE_SERVER_CONFIG,
};
use canicode_ui::platform::{
    DesktopNotification, HostBridge, HostBridgeError, ReloadConnectionsEvent,
    ReloadConnectionsSender, ReloadConnectionsStream, validate_external_url,
};
use serde_json::{Value, json};
use std::{
    env,
    ffi::{OsStr, OsString},
    io::{BufRead, BufReader, Read, Write},
    net::Ipv4Addr,
    os::unix::{
        fs::{DirBuilderExt, FileTypeExt, MetadataExt},
        net::UnixStream as BlockingStream,
    },
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use t3_client::{CacheStore, PlatformFuture, boxed_platform_future};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    sync::{mpsc, oneshot},
    time::timeout,
};
use url::Url;

use crate::{catalog, client_cache::ClientCache};

pub fn home_with_override(home: Option<PathBuf>) -> Result<PathBuf> {
    server::home_with_override(home)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum QuitMode {
    Direct,
    Hold,
    DoubleClick,
}

impl QuitMode {
    pub fn from_settings(settings: &Value) -> Self {
        match &settings["confirmQuit"] {
            Value::Bool(false) => Self::Direct,
            Value::String(mode) if mode == "direct" => Self::Direct,
            Value::String(mode) if mode == "double-click" => Self::DoubleClick,
            _ => Self::Hold,
        }
    }
}

#[derive(Default)]
pub struct QuitShortcut {
    down: Option<Instant>,
    released: Option<Instant>,
}
impl QuitShortcut {
    /// Call on shortcut down, hold timer, and release. Auto-repeat is not a second click.
    pub fn update(&mut self, mode: QuitMode, pressed: bool, now: Instant) -> bool {
        if !pressed {
            if self.down.take().is_some() {
                self.released = Some(now);
            }
            return false;
        }
        let first = self.down.is_none();
        let start = *self.down.get_or_insert(now);
        let ready = match mode {
            QuitMode::Direct => true,
            QuitMode::Hold => now.duration_since(start) >= Duration::from_secs(1),
            QuitMode::DoubleClick => {
                first
                    && self
                        .released
                        .take()
                        .is_some_and(|last| now.duration_since(last) <= Duration::from_millis(1200))
            }
        };
        if ready {
            *self = Self::default();
        }
        ready
    }
}

pub struct Connections {
    pub catalog: Option<Value>,
    pub banner: Option<&'static str>,
    pub enrollment: bool,
    pub managed_origin: Option<Url>,
}

pub struct Loopback {
    pub origin: String,
    pub environment_id: String,
    pub bearer: String,
}

pub struct DesktopHost {
    home: PathBuf,
    control: Option<control::Control>,
    reload: Mutex<Vec<ReloadConnectionsSender>>,
    quit: Mutex<QuitMode>,
    links: Mutex<std::collections::VecDeque<(String, Instant)>>,
    requests: Mutex<std::collections::HashSet<String>>,
    oauth: oauth::Flows,
    access: Option<cf_access::Access>,
}

impl DesktopHost {
    /// Construct on the Tokio runtime, outside the UI thread.
    pub fn new(home: PathBuf) -> Self {
        Self::with_mode(home, env::var_os("CANICODE_DESKTOP_MANAGED").as_deref())
    }
    fn with_mode(home: PathBuf, flag: Option<&OsStr>) -> Self {
        let control = (flag != Some(OsStr::new("1")))
            .then(|| control::Controller::start(Arc::new(server::Lifecycle::new(home.clone()))));
        let settings = catalog::private_file(&home.join("desktop-client-settings.json"), false)
            .ok()
            .flatten()
            .and_then(|f| serde_json::from_reader::<_, Value>(BufReader::new(f)).ok())
            .unwrap_or_default();
        Self {
            home,
            control,
            reload: Mutex::default(),
            quit: Mutex::new(QuitMode::from_settings(&settings)),
            links: Mutex::default(),
            requests: Mutex::default(),
            oauth: oauth::Flows::default(),
            access: cf_access::Access::from_env().ok(),
        }
    }
    pub fn managed(&self) -> bool {
        self.control.is_none()
    }
    fn local(&self) -> Result<&control::Control> {
        self.control.as_ref().context("Server managed externally")
    }

    pub async fn connections(&self) -> Result<Connections> {
        let home = self.home.clone();
        let managed = self.managed();
        Ok(tokio::task::spawn_blocking(move || {
            let (catalog, banner) = match catalog::read(&home) {
                Ok(value) => (value, None),
                Err(_) => (
                    None,
                    Some("Cannot read connections. Check the catalog and its permissions."),
                ),
            };
            let enrollment = managed
                && catalog
                    .as_ref()
                    .and_then(|v| v["targets"].as_array())
                    .is_none_or(Vec::is_empty);
            let managed_origin = if managed {
                catalog::private_file(&home.join("userdata/server.json"), false)
                    .ok()
                    .flatten()
                    .and_then(|file| serde_json::from_reader::<_, Value>(BufReader::new(file)).ok())
                    .and_then(|record| {
                        let url = external_url(record["origin"].as_str()?).ok()?;
                        (url.path() == "/"
                            && url.query().is_none()
                            && url.fragment().is_none()
                            && record["port"].as_u64()
                                == url.port_or_known_default().map(u64::from))
                        .then_some(url)
                    })
            } else {
                None
            };
            Connections {
                catalog,
                banner,
                enrollment,
                managed_origin,
            }
        })
        .await?)
    }

    pub async fn attach(&self) -> Result<Option<Loopback>> {
        let Some(actor) = &self.control else {
            return Ok(None);
        };
        let (state, environment_id) = actor
            .ask(control::Attach)
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        Ok(Some(Loopback {
            origin: state.origin(),
            environment_id,
            bearer: state.bearer_token,
        }))
    }
    pub async fn stop_server(&self) -> Result<()> {
        self.local()?
            .ask(control::Stop)
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))
    }
    pub async fn quit(&self, cache: &ClientCache, stop_server: bool) -> Result<()> {
        if stop_server {
            self.local()?;
        }
        cache.flush().await?;
        if stop_server {
            self.stop_server().await?;
        }
        cache.close().await?;
        Ok(())
    }
    pub async fn pair(&self) -> Result<canicode_native::pairing::PairingInfo> {
        self.local()?
            .ask(control::Pair)
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))
    }
    pub async fn wireguard(&self) -> Result<canicode_native::wg_route::WireguardStatus> {
        self.local()?
            .ask(control::ReadWireguard)
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))
    }
    pub async fn serve_allowed_peers(&self) -> Result<()> {
        control::serve_allowed_peers(self.local()?.clone()).await
    }
    pub async fn tray_status(&self) -> Result<(String, bool)> {
        let info = self
            .local()?
            .ask(control::ReadStatus)
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        let server = match (info.pid, info.version.as_deref()) {
            (Some(pid), Some(version)) => format!("Connected: {version} (PID {pid})"),
            _ => "Server detached".into(),
        };
        let wg = match (info.wireguard_interface, info.wireguard_ip) {
            (Some(name), Some(ip)) => format!("{name}: {ip}"),
            _ => "WireGuard unavailable".into(),
        };
        Ok((
            format!("{server} · {wg}"),
            info.connected && info.wireguard_ip.is_some(),
        ))
    }
    pub fn quit_mode(&self) -> QuitMode {
        *self.quit.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn set_quit_mode(&self, mode: QuitMode) {
        *self.quit.lock().unwrap_or_else(|e| e.into_inner()) = mode;
    }

    pub fn reload_connections(&self) -> bool {
        let mut subscriptions = self.reload.lock().unwrap_or_else(|e| e.into_inner());
        subscriptions.retain(|tx| tx.send(ReloadConnectionsEvent::ReloadAll).is_ok());
        !subscriptions.is_empty()
    }
    pub async fn protected_media(&self, url: Url) -> Result<Option<Vec<u8>>> {
        let Some(request) = self.access.as_ref().and_then(|access| access.get(url)) else {
            return Ok(None);
        };
        let mut response = request
            .send()
            .await
            .map_err(|_| anyhow::anyhow!("Media request failed"))?;
        ensure!(response.status().is_success(), "Media unavailable");
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            ensure!(
                bytes.len() + chunk.len() <= 256 * 1024 * 1024,
                "Media too large"
            );
            bytes.extend_from_slice(&chunk);
        }
        Ok(Some(bytes))
    }
    pub async fn start_oauth(&self, state: String, port: Option<u16>) -> Result<SignIn> {
        let id = uuid::Uuid::new_v4().to_string();
        let flow = self
            .oauth
            .start(
                id.clone(),
                Some(state),
                Ipv4Addr::LOCALHOST.into(),
                port.unwrap_or_default(),
                "/callback",
            )
            .await?;
        Ok(SignIn {
            id,
            redirect: flow.redirect.clone(),
            flow,
        })
    }
    pub async fn provider_callback(&self, authorization: &str) -> Result<SignIn> {
        let request = oauth::ProviderRequest::parse(authorization)?;
        let id = request.id();
        let flow = self
            .oauth
            .start(
                id.clone(),
                Some(request.state),
                Ipv4Addr::LOCALHOST.into(),
                request.port,
                "/auth/callback",
            )
            .await?;
        self.open_external_url(request.authorize.as_str()).await?;
        Ok(SignIn {
            id,
            redirect: flow.redirect.clone(),
            flow,
        })
    }
    pub async fn localhost_callback(&self, authorization: &str) -> Result<SignIn> {
        let request =
            oauth::LoopbackRequest::parse(authorization).context("Invalid localhost sign-in")?;
        let id = request.id();
        let ip = request.bind_ip();
        let flow = self
            .oauth
            .start(
                id.clone(),
                request.state,
                ip,
                request.redirect.port().context("Missing redirect port")?,
                request.redirect.path(),
            )
            .await?;
        Ok(SignIn {
            id,
            redirect: request.redirect,
            flow,
        })
    }
    pub fn cancel_oauth(&self, id: &str) {
        self.oauth.cancel(id);
    }
}

pub struct SignIn {
    pub id: String,
    pub redirect: Url,
    flow: oauth::Flow,
}
impl SignIn {
    pub async fn receive(mut self) -> Result<Url> {
        let callback = self.flow.receive().await?;
        self.redirect.set_query(callback.query());
        Ok(self.redirect)
    }
}

impl HostBridge for DesktopHost {
    fn open_external_url<'a>(
        &'a self,
        raw: &'a str,
    ) -> PlatformFuture<'a, Result<(), HostBridgeError>> {
        boxed_platform_future(async move {
            validate_external_url(raw)?;
            let url = external_url(raw).map_err(|_| HostBridgeError::InvalidUrl {
                url: "<redacted>".into(),
                reason: "Expected HTTP(S) without credentials".into(),
            })?;
            let opener = if cfg!(target_os = "macos") {
                "/usr/bin/open"
            } else {
                "xdg-open"
            };
            let status = tokio::process::Command::new(opener)
                .arg(url.as_str())
                .status()
                .await
                .map_err(|e| HostBridgeError::Unavailable(e.to_string()))?;
            if status.success() {
                Ok(())
            } else {
                Err(HostBridgeError::Unavailable("Cannot open URL".into()))
            }
        })
    }
    fn notify_desktop<'a>(
        &'a self,
        notification: DesktopNotification,
    ) -> PlatformFuture<'a, Result<(), HostBridgeError>> {
        boxed_platform_future(async move {
            tokio::task::spawn_blocking(move || {
                let mut n = notify_rust::Notification::new();
                n.appname("Canicode")
                    .summary(&notification.title)
                    .body(&notification.body);
                #[cfg(target_os = "linux")]
                if notification.urgent {
                    n.urgency(notify_rust::Urgency::Critical);
                }
                n.show()
                    .map(|_| ())
                    .map_err(|e| HostBridgeError::NotificationFailed(e.to_string()))
            })
            .await
            .map_err(|e| HostBridgeError::Unavailable(e.to_string()))?
        })
    }
    fn reload_connections_stream(&self) -> ReloadConnectionsStream {
        let (tx, rx) = ReloadConnectionsStream::channel();
        self.reload
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(tx);
        rx
    }
    fn confirm_quit_enabled(&self) -> bool {
        self.quit_mode() != QuitMode::Direct
    }
}

/// Feed the host's config RPC and subscription dispatchers; each subscription is environment-scoped.
pub async fn sync_themes<Get, Sub, S, E>(
    get: impl FnOnce(&'static str, Value) -> Get,
    subscribe: impl FnOnce(&'static str, SubscribeServerConfigInput) -> Sub,
    mut update: impl FnMut(&[Value]),
) -> Result<()>
where
    Get: Future<Output = Result<Value>>,
    Sub: Future<Output = Result<S>>,
    S: futures::Stream<Item = Result<ServerConfigStreamEvent, E>> + Unpin,
    E: Into<anyhow::Error>,
{
    use futures::StreamExt;
    let config = get(WS_METHOD_SERVER_GET_CONFIG, json!({})).await?;
    if let Some(themes) = config["environmentThemes"].as_array() {
        update(themes);
    }
    let mut stream = subscribe(
        WS_METHOD_SUBSCRIBE_SERVER_CONFIG,
        SubscribeServerConfigInput {
            environment_themes: Some(true),
            ..Default::default()
        },
    )
    .await?;
    while let Some(event) = stream.next().await {
        match event.map_err(Into::into)? {
            ServerConfigStreamEvent::Snapshot { config, .. }
            | ServerConfigStreamEvent::CompactSnapshot { config, .. } => {
                if let Some(themes) = config
                    .extra
                    .get("environmentThemes")
                    .and_then(Value::as_array)
                {
                    update(themes);
                }
            }
            ServerConfigStreamEvent::EnvironmentThemesUpdated { payload, .. } => update(
                payload["themes"]
                    .as_array()
                    .context("Invalid environment themes")?,
            ),
            _ => {}
        }
    }
    Ok(())
}

fn accepted_link(url: &Url) -> Option<String> {
    if !matches!(url.scheme(), "canicode" | "t3code")
        || url.host_str().is_none()
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().len() > 16_384
    {
        return None;
    }
    let mut link = url.clone();
    if link.scheme() == "canicode" {
        link.set_scheme("t3code").ok()?;
    }
    if link.host_str() == Some("pair") && !link.query_pairs().any(|(key, _)| key == "pairingUrl") {
        let get = |name| {
            let mut fields = link
                .query_pairs()
                .filter_map(|(key, val)| (key == name).then_some(val));
            fields
                .next()
                .filter(|val| !val.is_empty() && fields.next().is_none())
        };
        let mut endpoint = external_url(&get("url")?).ok()?;
        let token = get("token")?;
        if endpoint.path() != "/pair" || endpoint.fragment().is_some() {
            return None;
        }
        let fragment = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("token", &token)
            .finish();
        endpoint.set_fragment(Some(&fragment));
        link.set_query(None);
        link.query_pairs_mut()
            .append_pair("pairingUrl", endpoint.as_str());
    }
    Some(link.into())
}
pub(crate) fn external_url(raw: &str) -> Result<Url> {
    let url = Url::parse(raw).map_err(|_| anyhow::anyhow!("Invalid URL"))?;
    ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none(),
        "Only HTTP and HTTPS URLs are allowed"
    );
    Ok(url)
}
fn socket_path(home: &std::path::Path) -> std::path::PathBuf {
    use sha2::{Digest, Sha256};
    use std::os::unix::ffi::OsStrExt;

    let state_dir = home.join("userdata");
    let uid = nix::unistd::geteuid().as_raw();
    let digest = Sha256::digest(state_dir.as_os_str().as_bytes());
    let prefix = digest[..12]
        .iter()
        .fold(0_u128, |value, byte| value * 256 + u128::from(*byte));
    let name = format!("{prefix:024x}.sock");
    let directory = format!("t3code-{uid}");
    let mut dir = std::env::temp_dir().join(&directory);
    if dir.join(&name).as_os_str().as_bytes().len()
        > if cfg!(target_os = "linux") { 107 } else { 103 }
    {
        dir = std::path::Path::new("/tmp").join(directory);
    }
    dir.join(name)
}

const RELOAD_CONNECTIONS_COMMAND: &[u8] = b"reload-connections\n";
fn socket_dir(home: &Path) -> Result<PathBuf> {
    let path = socket_path(home);
    let dir = path.parent().context("No activation directory")?;
    if let Err(e) = std::fs::DirBuilder::new().mode(0o700).create(dir)
        && e.kind() != std::io::ErrorKind::AlreadyExists
    {
        return Err(e.into());
    }
    let meta = dir.symlink_metadata()?;
    ensure!(
        meta.is_dir() && meta.uid() == nix::unistd::geteuid().as_raw() && meta.mode() & 0o077 == 0,
        "Unsafe activation directory"
    );
    if let Ok(meta) = path.symlink_metadata() {
        ensure!(
            meta.file_type().is_socket() && meta.uid() == nix::unistd::geteuid().as_raw(),
            "Unsafe activation socket"
        );
    }
    Ok(path)
}

pub(crate) fn notify_connection_reload(home: &Path) -> bool {
    let notify = || -> Result<bool> {
        let mut stream = BlockingStream::connect(socket_dir(home)?)?;
        let wait = Some(Duration::from_secs(2));
        stream.set_write_timeout(wait)?;
        stream.set_read_timeout(wait)?;
        stream.write_all(RELOAD_CONNECTIONS_COMMAND)?;
        let mut line = Vec::new();
        BufReader::new(stream.take(128)).read_until(b'\n', &mut line)?;
        let reply: Value = serde_json::from_slice(&line)?;
        Ok(reply["ok"] == true && reply["version"] == 1)
    };
    notify().unwrap_or(false)
}

pub enum Activation {
    Reveal,
    Link(Url),
    Workspace {
        root: PathBuf,
        reply: oneshot::Sender<bool>,
    },
}

fn platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

/// Build the same request for the first invocation and for second-instance forwarding.
pub fn activation(args: &[OsString], cwd: &Path) -> Result<Value> {
    let id = uuid::Uuid::new_v4().to_string();
    match args {
        [] => Ok(json!({"version":1,"requestId":id,"type":"reveal"})),
        [flag, root] if flag == "--open-workspace" && !root.is_empty() => {
            let path = cwd.join(root);
            let root = path.to_str().context("Workspace path is not UTF-8")?;
            Ok(
                json!({"version":1,"requestId":id,"type":"open-workspace","workspaceRoot":root,"platform":platform()}),
            )
        }
        [link] => {
            let url = Url::parse(link.to_str().context("Invalid deep link")?)?;
            ensure!(accepted_link(&url).is_some(), "Invalid deep link");
            Ok(json!({"version":1,"requestId":id,"type":"link","url":url.as_str()}))
        }
        _ => bail!("Invalid desktop activation"),
    }
}

pub struct Instance {
    listener: UnixListener,
}

impl Instance {
    /// None means an existing primary acknowledged the request.
    pub async fn claim(home: &Path, request: &Value) -> Result<Option<Self>> {
        let path = socket_dir(home)?;
        // Serialize the connect-or-bind decision, not the lifetime of the app.
        let lock_path = path.with_extension("lock");
        let lock = tokio::task::spawn_blocking(move || catalog::lock(&lock_path)).await??;
        match UnixStream::connect(&path).await {
            Ok(mut stream) => {
                drop(lock);
                let mut bytes = serde_json::to_vec(request)?;
                ensure!(bytes.len() < 65536, "Activation too large");
                bytes.push(b'\n');
                let mut line = Vec::new();
                timeout(Duration::from_secs(20), async {
                    stream.write_all(&bytes).await?;
                    tokio::io::BufReader::new(stream.take(65537))
                        .read_until(b'\n', &mut line)
                        .await
                })
                .await??;
                let response: Value = serde_json::from_slice(&line)?;
                ensure!(
                    response["version"] == 1
                        && response["requestId"] == request["requestId"]
                        && response["ok"] == true,
                    "Desktop did not accept activation"
                );
                return Ok(None);
            }
            Err(error) if error.kind() == std::io::ErrorKind::ConnectionRefused => {
                std::fs::remove_file(&path)?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        Ok(Some(Self {
            listener: UnixListener::bind(path)?,
        }))
    }
    pub async fn serve(
        self,
        host: Arc<DesktopHost>,
        events: mpsc::Sender<Activation>,
    ) -> Result<()> {
        let permits = Arc::new(tokio::sync::Semaphore::new(32));
        loop {
            let (mut stream, _) = self.listener.accept().await?;
            let Ok(permit) = permits.clone().try_acquire_owned() else {
                continue;
            };
            let host = host.clone();
            let events = events.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let mut line = Vec::new();
                let mut input = tokio::io::BufReader::new((&mut stream).take(65537));
                let complete = matches!(
                    timeout(Duration::from_secs(5), input.read_until(b'\n', &mut line)).await,
                    Ok(Ok(1..=65536))
                ) && line.last() == Some(&b'\n');
                let reply = if line == RELOAD_CONNECTIONS_COMMAND {
                    json!({"version":1,"ok":host.reload_connections()})
                } else if complete && let Ok(request) = serde_json::from_slice(&line) {
                    host.dispatch(request, &events).await
                } else {
                    json!({"version":1,"ok":false,"code":"invalid-request"})
                };
                let _ = timeout(
                    Duration::from_secs(2),
                    stream.write_all(format!("{reply}\n").as_bytes()),
                )
                .await;
            });
        }
    }
}

impl DesktopHost {
    pub async fn dispatch(&self, request: Value, events: &mpsc::Sender<Activation>) -> Value {
        let id = request["requestId"].as_str().unwrap_or_default();
        let failure = |code: &str| json!({"version":1,"requestId":id,"ok":false,"code":code,"message":"Desktop activation failed"});
        if request["version"] != 1 || id.trim().is_empty() || id.len() > 256 {
            return failure("invalid-request");
        }
        let success = || json!({"version":1,"requestId":id,"ok":true});
        let event = match request["type"].as_str() {
            Some("reveal") => Activation::Reveal,
            Some("link") => {
                let Some(url) = request["url"]
                    .as_str()
                    .and_then(|s| Url::parse(s).ok())
                    .and_then(|url| accepted_link(&url))
                else {
                    return failure("invalid-request");
                };
                let mut links = self.links.lock().unwrap_or_else(|e| e.into_inner());
                links.retain(|(_, at)| at.elapsed() < Duration::from_secs(3));
                if links.iter().any(|(link, _)| link == &url) {
                    return success();
                }
                let Ok(parsed) = Url::parse(&url) else {
                    return failure("invalid-request");
                };
                if events.try_send(Activation::Link(parsed)).is_err() {
                    return failure("renderer-unavailable");
                }
                if links.len() >= 64 {
                    links.pop_front();
                }
                links.push_back((url, Instant::now()));
                return success();
            }
            Some("open-workspace") => {
                let root = request["workspaceRoot"].as_str().unwrap_or_default();
                if !Path::new(root).is_absolute() || root.len() > 16384 || root.contains('\0') {
                    return failure("invalid-request");
                }
                if request["platform"] != platform() {
                    return failure("platform-mismatch");
                }
                {
                    let mut requests = self.requests.lock().unwrap_or_else(|e| e.into_inner());
                    if requests.len() >= 32 || !requests.insert(id.into()) {
                        return failure("invalid-request");
                    }
                }
                let (reply, rx) = oneshot::channel();
                let _ = events.try_send(Activation::Workspace {
                    root: root.into(),
                    reply,
                });
                let result = timeout(Duration::from_secs(15), rx).await;
                self.requests
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(id);
                return match result {
                    Ok(Ok(true)) => success(),
                    Ok(_) => failure("renderer-unavailable"),
                    Err(_) => failure("request-timeout"),
                };
            }
            _ => return failure("invalid-request"),
        };
        if events.try_send(event).is_ok() {
            success()
        } else {
            failure("renderer-unavailable")
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TrayAction {
    Open,
    Hide,
    Pair,
    Quit,
    StopAndQuit,
}

pub struct Tray {
    _icon: tray_icon::TrayIcon,
    local: Option<(tray_icon::menu::MenuItem, tray_icon::menu::MenuItem)>,
}

impl Tray {
    /// Install and pump on the desktop event-loop thread.
    pub fn install(host: &DesktopHost, icon: tray_icon::Icon) -> Result<Self> {
        use tray_icon::menu::{Menu, MenuItem, PredefinedMenuItem};
        #[cfg(target_os = "linux")]
        gtk::init()?;
        let menu = Menu::new();
        let item = |id: &str, title: &str, enabled| MenuItem::with_id(id, title, enabled, None);
        menu.append(&item("open", "Open Canicode", true))?;
        menu.append(&item("hide", "Hide Window", true))?;
        let local = if host.managed() {
            None
        } else {
            let pair = item("pair", "Show WireGuard QR / Copy Pairing Link", false);
            let status = item("status", "Server detached", false);
            menu.append(&pair)?;
            menu.append(&status)?;
            Some((pair, status))
        };
        menu.append(&PredefinedMenuItem::separator())?;
        menu.append(&item(
            "quit",
            if host.managed() {
                "Quit Canicode"
            } else {
                "Quit UI (Keep Server Running)"
            },
            true,
        ))?;
        if !host.managed() {
            menu.append(&item("stop", "Stop Server and Quit", true))?;
        }
        let icon = tray_icon::TrayIconBuilder::new()
            .with_tooltip("Canicode")
            .with_icon(icon)
            .with_icon_as_template(true)
            .with_menu(Box::new(menu))
            .build()?;
        Ok(Self { _icon: icon, local })
    }
    pub fn update(&self, status: &str, enabled: bool) {
        if let Some((pair, label)) = &self.local {
            label.set_text(status);
            pair.set_enabled(enabled);
        }
    }
    pub fn drain(&self, mut dispatch: impl FnMut(TrayAction)) {
        #[cfg(target_os = "linux")]
        while gtk::events_pending() {
            gtk::main_iteration_do(false);
        }
        while let Ok(event) = tray_icon::menu::MenuEvent::receiver().try_recv() {
            dispatch(match event.id.as_ref() {
                "open" => TrayAction::Open,
                "hide" => TrayAction::Hide,
                "quit" => TrayAction::Quit,
                "pair" if self.local.is_some() => TrayAction::Pair,
                "stop" if self.local.is_some() => TrayAction::StopAndQuit,
                _ => continue,
            });
        }
    }
}

mod server {
    use crate::catalog::{self, write_json};
    use anyhow::{Context, Result, bail};
    use canicode_native::product_home::claim_home;
    use http_body_util::{BodyExt, Empty, Limited};
    use hyper::{Request, body::Bytes, client::conn::http1, header};
    use hyper_util::rt::TokioIo;
    use serde::{Deserialize, Serialize};
    use std::{
        env,
        fs::{self, File},
        io,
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

    pub(crate) struct Lifecycle {
        pub(crate) home: PathBuf,
        expected: String,
        launcher: Result<PathBuf>,
    }

    impl Lifecycle {
        pub(super) fn new(home: PathBuf) -> Self {
            let launcher = (|| -> Result<PathBuf> {
                let path = match env::var_os("CANICODE_SERVER_BIN") {
                    Some(path) => std::path::absolute(path)?,
                    None => env::current_exe()?.with_file_name("canicode-server"),
                };
                if !path.is_file()
                    || nix::unistd::access(&path, nix::unistd::AccessFlags::X_OK).is_err()
                {
                    bail!("Install a sibling canicode-server or set CANICODE_SERVER_BIN");
                }
                Ok(path)
            })();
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
                verify_listener_owner(state.pid, state.port).await?;
                stop = Some((
                    state.pid,
                    state
                        .process_started_at
                        .context("Missing process identity")?,
                ));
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
                self.require_current(&saved)?;
                let birth = saved
                    .process_started_at
                    .context("Missing server identity")?;
                verify_listener_owner(saved.pid, saved.port).await?;
                terminate(saved.pid, birth).await?;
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
            let log = catalog::private_file(&self.home.join("server.log"), true)?
                .context("Missing server log")?;
            rustix::fs::fcntl_setfl(&log, rustix::fs::OFlags::APPEND)?;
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
            command.process_group(0);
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
                            bail!(
                                "The running server does not match the process started by Canicode"
                            );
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
                if matches!(name.to_str(), Some(name) if name.starts_with("T3CODE_") || name.starts_with("CANICODE_CLOUDFLARE_ACCESS_") || name.starts_with("LISTEN_") || name == "VITE_DEV_SERVER_URL")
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
            if !self.home.join("userdata").try_exists()? {
                return Ok(None);
            }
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
            let file = catalog::private_file(&self.home.join("desktop-server.lock"), true)?
                .context("Missing server lock")?;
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

    pub(super) fn home_with_override(override_home: Option<PathBuf>) -> Result<PathBuf> {
        let user_home = env::home_dir().context("No user home directory")?;
        let requested = override_home
            .or_else(|| {
                env::var_os("CANICODE_HOME")
                    .filter(|home| !home.is_empty())
                    .map(PathBuf::from)
            })
            .unwrap_or_else(|| user_home.join(home_directory_name(built_version())));
        claim_home(&requested, &user_home)
    }

    fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>> {
        catalog::private_file(path, false)?
            .map(|file| serde_json::from_reader(std::io::BufReader::new(file)))
            .transpose()
            .context("Invalid desktop server state")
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
            if fields.next()? == local_address
                && fields.next()? == remote
                && fields.next()? == status
            {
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
    #[cfg(all(test, unix))]
    mod tests {
        use super::*;
        use chrono::Utc;
        use http_body_util::Full;
        use hyper::{Response, body::Bytes, server::conn::http1, service::service_fn};
        use hyper_util::rt::TokioIo;
        use serde_json::json;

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
            let catalog_file = home.path().join(catalog::CATALOG_FILE);
            std::os::unix::fs::symlink(manager.state_path(), &catalog_file)?;
            assert!(catalog::read(home.path()).is_err());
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
    }
}

mod control {
    use super::server::{Lifecycle, ServerState};
    use anyhow::{Context as _, Result};
    use canicode_native::{
        pairing::{self, PairingInfo, PairingRequest},
        peer_mesh::PiyingRkyvCodec,
        wg_edge::{Edge, EdgeOptions},
        wg_route::{self, WireguardStatus},
    };
    use futures::StreamExt;
    use libp2p::{
        Multiaddr, PeerId, SwarmBuilder,
        allow_block_list::{AllowedPeers, Behaviour as Admission},
        identity::Keypair,
        multiaddr::Protocol,
        swarm::{NetworkBehaviour, SwarmEvent},
    };
    use piying::{
        Actor, RemoteActor, Reply,
        actor::{ActorId, ActorRef, Spawn},
        mailbox,
        message::{Context, Message},
        remote::{self, messaging},
        remote_message,
    };
    use serde::Serialize;
    use std::{
        env,
        net::{IpAddr, Ipv4Addr, SocketAddr},
        path::PathBuf,
        sync::Arc,
        time::Duration,
    };
    use tokio_util::sync::CancellationToken;

    #[derive(Clone, Reply, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub(crate) struct Status {
        pub(crate) connected: bool,
        pub(crate) pid: Option<u32>,
        pub(crate) version: Option<String>,
        pub(crate) wireguard_interface: Option<String>,
        pub(crate) wireguard_ip: Option<IpAddr>,
    }

    #[derive(Actor, RemoteActor)]
    #[remote_actor(id = "canicode.desktop.control.v1")]
    pub(crate) struct Controller {
        lifecycle: Arc<Lifecycle>,
        server: Option<(ServerState, String)>,
        last_status: Option<Status>,
        interface: Option<String>,
        edge: Option<PairingEdge>,
    }

    struct PairingEdge {
        backend_port: u16,
        advertised: SocketAddr,
        cancel: CancellationToken,
        tls: bool,
        task: tokio::task::JoinHandle<()>,
    }

    impl Drop for PairingEdge {
        fn drop(&mut self) {
            self.cancel.cancel();
        }
    }

    pub(crate) type Control = ActorRef<Controller>;

    impl Controller {
        pub(crate) fn start(lifecycle: Arc<Lifecycle>) -> Control {
            Self::spawn_with_mailbox(
                Self {
                    lifecycle,
                    server: None,
                    last_status: None,
                    interface: env::var("CANICODE_WG_INTERFACE")
                        .ok()
                        .filter(|s| !s.is_empty()),
                    edge: None,
                },
                mailbox::bounded(32),
            )
        }

        async fn wireguard(&self) -> Result<WireguardStatus> {
            let interface = self.interface.clone();
            tokio::task::spawn_blocking(move || wg_route::wireguard_status(interface.as_deref()))
                .await?
        }

        async fn status(&mut self) -> Status {
            let connected = match &self.server {
                Some((state, _)) => self.lifecycle.live(state).await,
                None => false,
            };
            if !connected {
                self.edge = None;
            }
            let wireguard = self.wireguard().await.ok();
            let ip = wireguard.as_ref().and_then(|wg| wg.recommended_bind_ip);
            let interface = wireguard.as_ref().and_then(|wg| {
                wg.interfaces
                    .iter()
                    .find(|iface| ip.is_some_and(|ip| iface.addresses.contains(&ip)))
                    .map(|iface| iface.name.clone())
            });
            let state = self
                .server
                .as_ref()
                .filter(|_| connected)
                .map(|(state, _)| state);
            let status = Status {
                connected,
                pid: state.map(|state| state.pid),
                version: state.map(|state| state.version.clone()),
                wireguard_interface: interface,
                wireguard_ip: ip,
            };
            self.last_status = Some(status.clone());
            status
        }
    }

    pub(crate) struct Attach;
    impl Message<Attach> for Controller {
        type Reply = Result<(ServerState, String)>;
        async fn handle(&mut self, _: Attach, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
            let result = self.lifecycle.attach_or_start().await?;
            self.server = Some(result.clone());
            Ok(result)
        }
    }

    pub(crate) struct Stop;
    impl Message<Stop> for Controller {
        type Reply = Result<()>;
        async fn handle(&mut self, _: Stop, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
            self.lifecycle.stop().await?;
            self.last_status = None;
            self.server = None;
            self.edge = None;
            Ok(())
        }
    }

    pub(crate) struct ReadStatus;
    impl Message<ReadStatus> for Controller {
        type Reply = Status;
        async fn handle(
            &mut self,
            _: ReadStatus,
            _: &mut Context<Self, Self::Reply>,
        ) -> Self::Reply {
            self.status().await
        }
    }

    #[derive(rkyv::Archive, rkyv::Serialize, rkyv::Deserialize)]
    struct PeerStatus;

    // Remote callers can read status, but never start/stop a server, mint a link or receive OAuth data.
    #[remote_message("canicode.desktop.control.status.v1")]
    impl Message<PeerStatus> for Controller {
        type Reply = Option<String>;
        async fn handle(
            &mut self,
            _: PeerStatus,
            _: &mut Context<Self, Self::Reply>,
        ) -> Self::Reply {
            self.last_status
                .as_ref()
                .and_then(|status| serde_json::to_string(status).ok())
        }
    }

    pub(crate) struct ReadWireguard;
    impl Message<ReadWireguard> for Controller {
        type Reply = Result<WireguardStatus>;
        async fn handle(
            &mut self,
            _: ReadWireguard,
            _: &mut Context<Self, Self::Reply>,
        ) -> Self::Reply {
            self.wireguard().await
        }
    }

    pub(crate) struct Pair;
    impl Message<Pair> for Controller {
        type Reply = Result<PairingInfo>;
        async fn handle(&mut self, _: Pair, _: &mut Context<Self, Self::Reply>) -> Self::Reply {
            let (state, _) = self
                .server
                .as_ref()
                .context("No local Canicode server is attached")?;
            let wg = self.wireguard().await?;
            let ip = wg
                .recommended_bind_ip
                .context("No active WireGuard address for pairing")?;
            let iface = wg
                .interfaces
                .into_iter()
                .find(|iface| iface.addresses.contains(&ip))
                .context("No WireGuard interface owns the pairing address")?;
            if !self.lifecycle.live(state).await {
                anyhow::bail!("The local Canicode server is offline");
            }
            if self.edge.as_ref().is_none_or(|edge| {
                edge.backend_port != state.port
                    || edge.advertised.ip() != ip
                    || edge.task.is_finished()
            }) {
                self.edge = None;
                let cert = env::var_os("CANICODE_TLS_CERT").map(PathBuf::from);
                let key = env::var_os("CANICODE_TLS_KEY").map(PathBuf::from);
                let port = env::var("CANICODE_WG_PAIRING_PORT")
                    .ok()
                    .map_or(Ok(0), |value| value.parse())?;
                let tls = cert.is_some() && key.is_some();
                let edge = Edge::bind(EdgeOptions {
                    upstream: SocketAddr::new(Ipv4Addr::LOCALHOST.into(), state.port),
                    interface: Some(iface.name.clone()),
                    port,
                    lan: false,
                    tls_cert: cert,
                    tls_key: key,
                })
                .await?;
                let advertised = edge
                    .local_addrs()?
                    .into_iter()
                    .find(|addr| addr.ip() == ip)
                    .context("Could not bind the WireGuard pairing address")?;
                let cancel = CancellationToken::new();
                let shutdown = cancel.clone();
                let task = tokio::spawn(async move {
                    if let Err(error) = edge.run(shutdown).await {
                        tracing::warn!(%error, "WireGuard pairing listener stopped");
                    }
                });
                self.edge = Some(PairingEdge {
                    backend_port: state.port,
                    advertised,
                    cancel,
                    tls,
                    task,
                });
            }
            let edge = self
                .edge
                .as_ref()
                .context("WireGuard pairing listener is unavailable")?;
            let token = self.lifecycle.pairing_credential(state).await?;
            pairing::generate(
                PairingRequest {
                    token,
                    port: edge.advertised.port(),
                    tls: edge.tls,
                    wg_interface: None,
                    host_override: None,
                },
                ip,
                Some(iface.name),
            )
        }
    }
    #[derive(NetworkBehaviour)]
    struct Mesh {
        admission: Admission<AllowedPeers>,
        control: remote::Behaviour<PiyingRkyvCodec>,
    }

    pub(crate) async fn serve_allowed_peers(control: Control) -> Result<()> {
        let Some(key_path) = env::var_os("CANICODE_DESKTOP_MESH_KEY") else {
            return Ok(());
        };
        let peers = env::var("CANICODE_MESH_PEERS")
            .unwrap_or_default()
            .split(|c: char| c == ',' || c.is_whitespace())
            .filter(|s| !s.is_empty())
            .map(str::parse)
            .collect::<Result<Vec<PeerId>, _>>()?;
        if peers.is_empty() {
            return Ok(());
        }
        let port = env::var("CANICODE_DESKTOP_MESH_PORT")
            .ok()
            .map_or(Ok(0), |value| value.parse())?;
        let (key, address) = tokio::task::spawn_blocking(move || -> Result<_> {
            let iface = env::var("CANICODE_WG_INTERFACE").ok();
            let address = wg_route::wireguard_addresses(iface.as_deref())?
                .into_iter()
                .next()
                .context("The desktop mesh requires a WireGuard address")?;
            let mut file = crate::catalog::private_file(std::path::Path::new(&key_path), false)?
                .context("Missing desktop mesh key")?;
            let mut key = zeroize::Zeroizing::new(Vec::new());
            std::io::Read::read_to_end(&mut file, &mut key)?;
            Ok((Keypair::from_protobuf_encoding(&key)?, address))
        })
        .await??;
        let peer = key.public().to_peer_id();
        let mut admission = Admission::<AllowedPeers>::default();
        for id in peers {
            admission.allow_peer(id);
        }
        let config = messaging::Config::default()
            .with_request_size_maximum(8_192)
            .with_response_size_maximum(8_192);
        let behaviour = remote::Behaviour::with_codec(peer, config, PiyingRkyvCodec::new(&config));
        let mut swarm = SwarmBuilder::with_existing_identity(key)
            .with_tokio()
            .with_quic()
            .with_behaviour(|_| Mesh {
                admission,
                control: behaviour,
            })?
            .with_swarm_config(|config| {
                config.with_idle_connection_timeout(Duration::from_secs(30))
            })
            .build();
        let address = match address {
            IpAddr::V4(ip) => Protocol::Ip4(ip),
            IpAddr::V6(ip) => Protocol::Ip6(ip),
        };
        swarm.listen_on(
            Multiaddr::empty()
                .with(address)
                .with(Protocol::Udp(port))
                .with(Protocol::QuicV1),
        )?;
        let actor_id = ActorId::new_with_peer_id(0, peer);
        remote::register_actor_local(&control, actor_id).await;
        struct Registration(ActorId);
        impl Drop for Registration {
            fn drop(&mut self) {
                remote::unregister_actor_local(&self.0);
            }
        }
        let _registration = Registration(actor_id);
        while let Some(event) = swarm.next().await {
            match event {
                SwarmEvent::NewListenAddr { address, .. } => {
                    tracing::info!(%peer, %address, "Desktop control is listening")
                }
                SwarmEvent::ListenerClosed { reason, .. } => {
                    reason?;
                    break;
                }
                SwarmEvent::ListenerError { error, .. } => return Err(error.into()),
                _ => {}
            }
        }
        Ok(())
    }
}

mod oauth {
    use anyhow::{Context, Result, ensure};
    use http_body_util::Full;
    use hyper::{
        Method, Request, Response, StatusCode,
        body::{Bytes, Incoming},
        server::conn::http1,
        service::service_fn,
    };
    use hyper_util::rt::{TokioIo, TokioTimer};
    use std::{
        collections::HashMap,
        convert::Infallible,
        io::{self, ErrorKind},
        net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
        sync::{Arc, Mutex},
        time::Duration,
    };
    use subtle::ConstantTimeEq;
    use tokio::{
        net::TcpListener,
        sync::oneshot,
        time::{Instant, sleep_until, timeout_at},
    };
    use tokio_util::sync::CancellationToken;
    use url::Url;

    const TTL: Duration = Duration::from_secs(600);
    const MAX_STATE: usize = 512;
    const MAX_URL: usize = 16_384;

    #[derive(Clone, Default)]
    pub(crate) struct Flows(Arc<Mutex<HashMap<String, CancellationToken>>>);

    pub(crate) struct Flow {
        listener: TcpListener,
        pub(crate) redirect: Url,
        id: String,
        state: Option<String>,
        deadline: Instant,
        cancel: CancellationToken,
        flows: Flows,
    }

    impl Flows {
        pub(crate) async fn start(
            &self,
            id: String,
            state: Option<String>,
            ip: IpAddr,
            port: u16,
            path: &str,
        ) -> Result<Flow> {
            ensure!(ip.is_loopback(), "OAuth callback must bind to loopback");
            if let Some(state) = state.as_deref() {
                state_bytes(state).context("Invalid OAuth state")?;
            }
            let listener = TcpListener::bind(SocketAddr::new(ip, port))
                .await
                .context("Could not bind the OAuth callback on loopback")?;
            let redirect = Url::parse(&format!("http://{}{path}", listener.local_addr()?))?;
            ensure!(
                redirect.path() == path
                    && redirect.query().is_none()
                    && redirect.fragment().is_none(),
                "Invalid OAuth callback path"
            );
            let cancel = CancellationToken::new();
            {
                let mut active = self
                    .0
                    .lock()
                    .map_err(|_| anyhow::anyhow!("OAuth state unavailable"))?;
                ensure!(
                    !active.contains_key(&id) && active.len() < 16,
                    "Sign-in already open or too many active sign-ins"
                );
                active.insert(id.clone(), cancel.clone());
            }
            Ok(Flow {
                listener,
                redirect,
                id,
                state,
                deadline: Instant::now() + TTL,
                cancel,
                flows: self.clone(),
            })
        }

        pub(crate) fn cancel(&self, id: &str) {
            if let Ok(active) = self.0.lock()
                && let Some(cancel) = active.get(id)
            {
                cancel.cancel();
            }
        }
    }

    impl Drop for Flow {
        fn drop(&mut self) {
            // A fork can briefly hold a copy of the socket before exec closes its descriptors.
            #[cfg(target_os = "linux")]
            let _ = rustix::net::shutdown(&self.listener, rustix::net::Shutdown::Both);
            if let Ok(mut active) = self.flows.0.lock() {
                active.remove(&self.id);
            }
        }
    }

    impl Flow {
        pub(crate) async fn receive(self) -> Result<Url> {
            tokio::select! {
                biased;
                () = self.cancel.cancelled() => Err(io::Error::new(ErrorKind::Interrupted, "Sign-in cancelled").into()),
                result = self.listen() => result,
                () = sleep_until(self.deadline) => Err(io::Error::new(ErrorKind::TimedOut, "Sign-in expired").into()),
            }
        }

        async fn listen(&self) -> Result<Url> {
            loop {
                let (stream, _) = self.listener.accept().await?;
                let (send, mut received) = oneshot::channel();
                let send = Mutex::new(Some(send));
                let service = service_fn(|request: Request<Incoming>| {
                    let (status, body) = if Instant::now() >= self.deadline {
                        (StatusCode::GONE, "This sign-in has expired.")
                    } else if let Some(callback) =
                        callback_url(&self.redirect, self.state.as_deref(), &request)
                    {
                        if let Ok(mut send) = send.lock()
                            && let Some(send) = send.take()
                        {
                            let _ = send.send(callback);
                        }
                        (
                            StatusCode::OK,
                            "Sign-in response received. Return to Canicode and close this tab.",
                        )
                    } else {
                        (
                            StatusCode::BAD_REQUEST,
                            "This response does not belong to the active sign-in.",
                        )
                    };
                    let mut response =
                        Response::new(Full::new(Bytes::from_static(body.as_bytes())));
                    *response.status_mut() = status;
                    for (name, value) in [
                        ("cache-control", "no-store"),
                        ("referrer-policy", "no-referrer"),
                        (
                            "content-security-policy",
                            "default-src 'none'; frame-ancestors 'none'",
                        ),
                        ("content-type", "text/plain; charset=utf-8"),
                        ("x-content-type-options", "nosniff"),
                    ] {
                        response
                            .headers_mut()
                            .insert(name, hyper::header::HeaderValue::from_static(value));
                    }
                    std::future::ready(Ok::<_, Infallible>(response))
                });
                let connection = http1::Builder::new()
                    .keep_alive(false)
                    .max_buf_size(MAX_URL + 4096)
                    .timer(TokioTimer::new())
                    .header_read_timeout(Duration::from_secs(3))
                    .serve_connection(TokioIo::new(stream), service);
                let _ = timeout_at(
                    self.deadline.min(Instant::now() + Duration::from_secs(4)),
                    connection,
                )
                .await;
                if let Ok(url) = received.try_recv() {
                    return Ok(url);
                }
            }
        }
    }

    fn state_bytes(state: &str) -> Option<([u8; MAX_STATE], [u8; 2])> {
        if !(8..=MAX_STATE).contains(&state.len()) || !state.bytes().all(|b| b.is_ascii_graphic()) {
            return None;
        }
        let mut padded = [0; MAX_STATE];
        padded[..state.len()].copy_from_slice(state.as_bytes());
        Some((padded, (state.len() as u16).to_ne_bytes()))
    }

    fn exact_state(expected: &str, actual: &str) -> bool {
        let Some((expected_bytes, expected_len)) = state_bytes(expected) else {
            return false;
        };
        let Some((actual_bytes, actual_len)) = state_bytes(actual) else {
            return false;
        };
        bool::from(expected_bytes.ct_eq(&actual_bytes) & expected_len.ct_eq(&actual_len))
    }

    fn single<'a>(url: &'a Url, name: &str) -> Option<std::borrow::Cow<'a, str>> {
        let mut values = url
            .query_pairs()
            .filter_map(|(key, value)| (key == name).then_some(value));
        values
            .next()
            .filter(|value| !value.is_empty() && values.next().is_none())
    }

    fn is_loopback_host(request: &Request<Incoming>, redirect: &Url) -> bool {
        let Some((host, request_port)) = request
            .headers()
            .get(hyper::header::HOST)
            .and_then(|host| host.to_str().ok())
            .and_then(|host| host.rsplit_once(':'))
        else {
            return false;
        };
        let matches = match redirect.host_str() {
            Some("127.0.0.1") => host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost"),
            Some("[::1]") => host == "[::1]",
            _ => false,
        };
        matches && request_port.parse::<u16>().ok() == redirect.port()
    }

    fn callback_url(
        redirect: &Url,
        expected: Option<&str>,
        request: &Request<Incoming>,
    ) -> Option<Url> {
        let uri = request.uri();
        if request.method() != Method::GET
            || uri.scheme().is_some()
            || uri.authority().is_some()
            || uri.path() != redirect.path()
            || !is_loopback_host(request, redirect)
            || uri.query()?.len() > MAX_URL
        {
            return None;
        }
        let mut url = redirect.clone();
        url.set_query(uri.query());
        let present = |name| url.query_pairs().any(|(key, _)| key == name);
        match expected {
            Some(state) if exact_state(state, &single(&url, "state")?) => {}
            None if !present("state") => {}
            _ => return None,
        }
        if (single(&url, "code").is_some() && !present("error"))
            || (single(&url, "error").is_some() && !present("code"))
        {
            Some(url)
        } else {
            None
        }
    }

    pub(crate) struct LoopbackRequest {
        pub(crate) redirect: Url,
        pub(crate) state: Option<String>,
    }

    impl LoopbackRequest {
        pub(crate) fn parse(raw: &str) -> Option<Self> {
            if raw.len() > MAX_URL {
                return None;
            }
            let authorize = Url::parse(raw).ok()?;
            if !matches!(authorize.scheme(), "http" | "https")
                || authorize.host_str().is_none()
                || !authorize.username().is_empty()
                || authorize.password().is_some()
            {
                return None;
            }
            let redirect = Url::parse(
                &single(&authorize, "redirect_uri")
                    .or_else(|| single(&authorize, "callback_url"))?,
            )
            .ok()?;
            if redirect.scheme() != "http"
                || !matches!(
                    redirect.host_str(),
                    Some("localhost" | "127.0.0.1" | "[::1]")
                )
                || !redirect.port().is_some_and(|port| port >= 1024)
                || !redirect.username().is_empty()
                || redirect.password().is_some()
                || redirect.fragment().is_some()
                || redirect.query().is_some()
            {
                return None;
            }
            let state = match single(&authorize, "state") {
                Some(state) => {
                    state_bytes(&state)?;
                    Some(state.into_owned())
                }
                None if !authorize.query_pairs().any(|(key, _)| key == "state")
                    && single(&authorize, "code_challenge").is_some() =>
                {
                    None
                }
                None => return None,
            };
            Some(Self { redirect, state })
        }

        pub(crate) fn id(&self) -> String {
            format!(
                "localhost:{}:{}",
                self.redirect,
                self.state.as_deref().unwrap_or("")
            )
        }

        pub(crate) fn bind_ip(&self) -> IpAddr {
            if self.redirect.host_str() == Some("[::1]") {
                Ipv6Addr::LOCALHOST.into()
            } else {
                Ipv4Addr::LOCALHOST.into()
            }
        }
    }

    pub(crate) struct ProviderRequest {
        pub(crate) authorize: Url,
        pub(crate) port: u16,
        pub(crate) state: String,
    }

    impl ProviderRequest {
        pub(crate) fn parse(raw: &str) -> Result<Self> {
            fn valid_id(s: &str) -> bool {
                !s.is_empty()
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            }
            let invalid = "Invalid ChatGPT sign-in request";
            ensure!(raw.len() <= MAX_URL, "{invalid}");
            let authorize = Url::parse(raw).map_err(|_| anyhow::anyhow!("{invalid}"))?;
            ensure!(
                authorize.scheme() == "https"
                    && authorize.host_str() == Some("auth.openai.com")
                    && authorize.port().is_none()
                    && authorize.path() == "/api/accounts/authorize"
                    && authorize.username().is_empty()
                    && authorize.password().is_none()
                    && authorize.fragment().is_none(),
                "{invalid}"
            );
            let state = single(&authorize, "state")
                .filter(|s| (16..=128).contains(&s.len()) && valid_id(s))
                .context(invalid)?
                .into_owned();
            let redirect = single(&authorize, "redirect_uri").context(invalid)?;
            let port = redirect
                .strip_prefix("http://127.0.0.1:")
                .and_then(|s| s.strip_suffix("/auth/callback"))
                .filter(|s| !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit()))
                .and_then(|s| s.parse().ok())
                .context(invalid)?;
            ensure!(
                single(&authorize, "response_type").as_deref() == Some("code")
                    && single(&authorize, "code_challenge_method").as_deref() == Some("S256")
                    && single(&authorize, "code_challenge")
                        .is_some_and(|s| s.len() == 43 && valid_id(&s))
                    && single(&authorize, "client_id").is_some_and(|s| s == "dynamic_agent_client"
                        || s.strip_prefix("oaiapp_").is_some_and(valid_id)),
                "{invalid}"
            );
            Ok(Self {
                authorize,
                port,
                state,
            })
        }

        pub(crate) fn id(&self) -> String {
            format!("provider:{}", self.state)
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        const STATE: &str = "expected-callback-state";

        #[test]
        fn generic_auth_requires_a_local_redirect_and_state_or_pkce() -> Result<()> {
            let raw = |redirect: &str, state: Option<&str>, pkce: bool| -> Result<String> {
                let mut url = Url::parse("https://provider.example/oauth")?;
                url.query_pairs_mut().append_pair("redirect_uri", redirect);
                if let Some(state) = state {
                    url.query_pairs_mut().append_pair("state", state);
                }
                if pkce {
                    url.query_pairs_mut()
                        .append_pair("code_challenge", "challenge");
                }
                Ok(url.into())
            };
            let loopback = "http://localhost:8765/omp/callback";
            assert!(LoopbackRequest::parse(&raw(loopback, None, false)?).is_none());
            assert!(LoopbackRequest::parse(&raw(loopback, Some("short"), true)?).is_none());
            assert!(
                LoopbackRequest::parse(&raw("http://[::2]:8765/callback", None, true)?).is_none()
            );
            let parsed = LoopbackRequest::parse(&raw(loopback, Some(STATE), false)?)
                .context("loopback redirect")?;
            assert_eq!(parsed.redirect.as_str(), loopback);
            assert_eq!(parsed.state.as_deref(), Some(STATE));
            let ipv6 = "http://[::1]:8765/omp/callback";
            let stateless =
                LoopbackRequest::parse(&raw(ipv6, None, true)?).context("IPv6 PKCE redirect")?;
            assert_eq!(stateless.redirect.as_str(), ipv6);
            assert_eq!(stateless.bind_ip(), IpAddr::V6(Ipv6Addr::LOCALHOST));
            assert_eq!(stateless.state, None);
            Ok(())
        }

        #[tokio::test]
        async fn rejects_invalid_states_and_stops_after_the_valid_callback() -> Result<()> {
            let flows = Flows::default();
            let flow = flows
                .start(
                    "test".into(),
                    Some(STATE.into()),
                    Ipv4Addr::LOCALHOST.into(),
                    0,
                    "/callback",
                )
                .await?;
            let redirect = flow.redirect.clone();
            let task = tokio::spawn(flow.receive());
            let client = reqwest::Client::builder().no_proxy().build()?;
            for query in [
                "code=good",
                "state=incorrect-callback-state&code=good",
                "state=expected-callback-state&state=expected-callback-state&code=good",
                "state=expected-callback-state&code=good&error=",
            ] {
                let mut invalid = redirect.clone();
                invalid.set_query(Some(query));
                assert_eq!(
                    client.get(invalid).send().await?.status(),
                    StatusCode::BAD_REQUEST
                );
            }
            let callback = format!("{redirect}?state={STATE}&code=good");
            assert_eq!(client.get(&callback).send().await?.status(), StatusCode::OK);
            assert_eq!(task.await??.as_str(), callback);
            assert!(client.get(callback).send().await.is_err());
            Ok(())
        }
        #[tokio::test]
        async fn cancellation_releases_listener_and_flow_id() -> Result<()> {
            let flows = Flows::default();
            let flow = flows
                .start(
                    "test".into(),
                    Some(STATE.into()),
                    Ipv4Addr::LOCALHOST.into(),
                    0,
                    "/callback",
                )
                .await?;
            let port = flow.listener.local_addr()?.port();
            flows.cancel("test");
            assert_eq!(
                flow.receive().await.expect_err("cancelled").to_string(),
                "Sign-in cancelled"
            );
            let _replacement = flows
                .start(
                    "test".into(),
                    Some(STATE.into()),
                    Ipv4Addr::LOCALHOST.into(),
                    port,
                    "/callback",
                )
                .await?;
            Ok(())
        }
    }
}

mod cf_access {
    use anyhow::{Context, Result, ensure};
    use reqwest::{
        Client, RequestBuilder,
        header::{HeaderMap, HeaderValue},
        redirect::Policy,
    };
    use std::{env, time::Duration};
    use url::{Origin, Url};

    pub(crate) struct Access {
        origin: Option<Origin>,
        headers: HeaderMap,
        client: Client,
    }

    impl Access {
        pub(crate) fn from_env() -> Result<Self> {
            let origin = env::var("CANICODE_CLOUDFLARE_ACCESS_ORIGIN").ok();
            let id = env::var("CANICODE_CLOUDFLARE_ACCESS_CLIENT_ID").ok();
            let secret = env::var("CANICODE_CLOUDFLARE_ACCESS_CLIENT_SECRET").ok();
            let jwt = env::var("CANICODE_CLOUDFLARE_ACCESS_JWT").ok();
            Self::new(
                origin.as_deref(),
                id.as_deref(),
                secret.as_deref(),
                jwt.as_deref(),
            )
        }

        fn new(
            origin: Option<&str>,
            id: Option<&str>,
            secret: Option<&str>,
            jwt: Option<&str>,
        ) -> Result<Self> {
            let headers = access_headers(id, secret, jwt)?;
            let origin = if headers.is_empty() {
                None
            } else {
                let url = Url::parse(origin.context(
                    "Set CANICODE_CLOUDFLARE_ACCESS_ORIGIN to scope the configured credentials",
                )?)?;
                ensure!(
                    url.scheme() == "https"
                        && url.host_str().is_some()
                        && url.username().is_empty()
                        && url.password().is_none()
                        && url.path() == "/"
                        && url.query().is_none()
                        && url.fragment().is_none(),
                    "Cloudflare Access requires an exact HTTPS origin"
                );
                Some(url.origin())
            };
            let client = Client::builder()
                .no_proxy()
                .redirect(Policy::none())
                .timeout(Duration::from_secs(30))
                .build()?;
            Ok(Self {
                origin,
                headers,
                client,
            })
        }

        pub(crate) fn get(&self, url: Url) -> Option<RequestBuilder> {
            if self.origin.as_ref() != Some(&url.origin())
                || !url.username().is_empty()
                || url.password().is_some()
            {
                return None;
            }
            Some(self.client.get(url).headers(self.headers.clone()))
        }
    }

    fn access_headers(
        id: Option<&str>,
        secret: Option<&str>,
        jwt: Option<&str>,
    ) -> Result<HeaderMap> {
        fn sensitive(value: &str) -> Result<HeaderValue> {
            let mut header =
                HeaderValue::from_str(value).context("Invalid Cloudflare Access credential")?;
            header.set_sensitive(true);
            Ok(header)
        }
        let mut headers = HeaderMap::new();
        if let Some(jwt) = jwt.filter(|jwt| !jwt.is_empty()) {
            ensure!(
                jwt.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_')),
                "Invalid Cloudflare Access JWT"
            );
            headers.insert(
                reqwest::header::COOKIE,
                sensitive(&format!("CF_Authorization={jwt}"))?,
            );
        } else if let (Some(id), Some(secret)) = (
            id.filter(|s| !s.is_empty()),
            secret.filter(|s| !s.is_empty()),
        ) {
            headers.insert("cf-access-client-id", sensitive(id)?);
            headers.insert("cf-access-client-secret", sensitive(secret)?);
        }
        Ok(headers)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn default_and_incomplete_opt_in_send_no_access_headers() -> Result<()> {
            assert!(access_headers(None, None, None)?.is_empty());
            assert!(access_headers(Some("id"), None, None)?.is_empty());
            assert!(access_headers(None, Some("secret"), Some(""))?.is_empty());
            let access = Access::new(Some("https://protected.example"), None, None, None)?;
            assert!(
                access
                    .get(Url::parse("https://protected.example/api")?)
                    .is_none()
            );
            Ok(())
        }

        #[test]
        fn explicit_credentials_are_sensitive_and_bound_to_one_https_origin() -> Result<()> {
            let access = Access::new(
                Some("https://protected.example"),
                Some("id"),
                Some("secret"),
                None,
            )?;
            let request = access
                .get(Url::parse("https://protected.example/api")?)
                .context("protected request")?
                .build()?;
            assert_eq!(request.headers()["cf-access-client-id"], "id");
            assert_eq!(request.headers()["cf-access-client-secret"], "secret");
            assert!(request.headers()["cf-access-client-secret"].is_sensitive());
            for url in [
                "http://protected.example/",
                "https://protected.example:8080/",
                "https://protected.example.other/",
                "https://user@protected.example/",
            ] {
                assert!(access.get(Url::parse(url)?).is_none());
            }
            let jwt = access_headers(Some("id"), Some("secret"), Some("a.b.c"))?;
            assert_eq!(jwt.len(), 1);
            assert_eq!(jwt[reqwest::header::COOKIE], "CF_Authorization=a.b.c");
            assert!(Access::new(None, Some("id"), Some("secret"), None).is_err());
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::StreamExt;
    use std::{
        fs,
        os::unix::fs::{PermissionsExt, symlink},
    };

    #[tokio::test]
    async fn only_exact_one_selects_managed_and_no_server_operation_is_reachable() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let data = home.join("userdata");
        fs::create_dir(&data)?;
        let record = json!({"version":1,"pid":std::process::id(),"port":3123,"origin":"http://127.0.0.1:3123","serviceManaged":true});
        catalog::write_json(&data.join("server.json"), &record)?;
        for flag in [None, Some("true"), Some("0"), Some("1 ")] {
            let host = DesktopHost::with_mode(home.into(), flag.map(OsStr::new));
            assert!(!host.managed());
        }
        let host = DesktopHost::with_mode(home.into(), Some(OsStr::new("1")));
        assert!(host.attach().await?.is_none());
        assert!(host.stop_server().await.is_err());
        assert!(host.pair().await.is_err());
        assert!(host.serve_allowed_peers().await.is_err());
        let state = host.connections().await?;
        assert_eq!(
            state.managed_origin.context("missing runtime")?.port(),
            Some(3123)
        );
        assert!(state.enrollment && state.catalog.is_none() && state.banner.is_none());
        assert_eq!(fs::read_dir(home)?.count(), 1);
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(data.join("server.json"))?)?,
            record
        );
        fs::remove_file(data.join("server.json"))?;
        catalog::replace(
            home,
            None,
            &json!({"schemaVersion":1,"targets":[],"profiles":[],"credentials":[],"remoteDpopTokens":[]}),
        )?;
        assert!(host.connections().await?.enrollment);
        assert!(host.attach().await?.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn bad_catalog_is_a_banner_not_a_loopback_gate() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let host = DesktopHost::with_mode(home.into(), None);
        let path = home.join(catalog::CATALOG_FILE);
        let original = home.join("original");
        catalog::write_json(
            &original,
            &json!({"schemaVersion":1,"targets":[],"profiles":[],"credentials":[],"remoteDpopTokens":[]}),
        )?;
        symlink(&original, &path)?;
        for mode in [0, 0o641, 0o600] {
            if mode == 0o641 {
                fs::remove_file(&path)?;
                fs::rename(&original, &path)?;
            }
            if mode != 0 {
                fs::set_permissions(&path, fs::Permissions::from_mode(mode))?;
            }
            if mode == 0o600 {
                fs::write(&path, b"{")?;
            }
            let state = host.connections().await?;
            assert!(state.banner.is_some() && state.catalog.is_none() && !state.enrollment);
            assert!(host.local().is_ok());
        }
        Ok(())
    }

    #[tokio::test]
    async fn single_instance_waits_for_workspace_completion_and_reloads_all_subscribers()
    -> Result<()> {
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let host = Arc::new(DesktopHost::with_mode(home.into(), Some(OsStr::new("1"))));
        let mut a = host.reload_connections_stream();
        let mut b = host.reload_connections_stream();
        let (tx, mut rx) = mpsc::channel(8);
        let request = activation(&["--open-workspace".into(), "work".into()], home)?;
        let instance = Instance::claim(home, &request).await?.context("primary")?;
        let server = tokio::spawn(instance.serve(host.clone(), tx.clone()));
        let (forwarded, ()) = tokio::join!(Instance::claim(home, &request), async {
            let Some(Activation::Workspace { root, reply }) = rx.recv().await else {
                panic!("missing workspace")
            };
            assert_eq!(root, home.join("work"));
            reply.send(true).unwrap();
        });
        assert!(forwarded?.is_none());
        let path = home.to_owned();
        assert!(tokio::task::spawn_blocking(move || notify_connection_reload(&path)).await?);
        assert_eq!(a.next().await, Some(ReloadConnectionsEvent::ReloadAll));
        assert_eq!(b.next().await, Some(ReloadConnectionsEvent::ReloadAll));
        let link = activation(
            &["canicode://pair?url=https%3A%2F%2Fexample.org%2Fpair&token=sample".into()],
            home,
        )?;
        for _ in 0..2 {
            assert_eq!(host.dispatch(link.clone(), &tx).await["ok"], true);
        }
        let Some(Activation::Link(url)) = rx.recv().await else {
            panic!("missing link")
        };
        assert!(
            url.query_pairs().any(|(key, value)| key == "pairingUrl"
                && value == "https://example.org/pair#token=sample")
        );
        assert!(rx.try_recv().is_err());
        assert!(activation(&["canicode://user@pair".into()], home).is_err());
        server.abort();
        Ok(())
    }

    #[tokio::test]
    async fn server_config_themes_follow_snapshot_then_stream() -> Result<()> {
        let mut received = Vec::new();
        sync_themes(
            |method, _| async move {
                assert_eq!(method, "server.getConfig");
                Ok(json!({"environmentThemes":["initial"]}))
            },
            |method, input| async move {
                assert_eq!(method, "subscribeServerConfig");
                assert_eq!(input.environment_themes, Some(true));
                Ok(futures::stream::iter([Ok::<_, anyhow::Error>(
                    ServerConfigStreamEvent::EnvironmentThemesUpdated {
                        version: 1,
                        payload: json!({"themes":[]}),
                    },
                )]))
            },
            |items| received.push(items.to_vec()),
        )
        .await?;
        assert_eq!(received, vec![vec![json!("initial")], vec![]]);
        Ok(())
    }
}
