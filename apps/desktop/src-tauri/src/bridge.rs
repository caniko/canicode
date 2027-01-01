use crate::{
    activation::Activation,
    cf_access, connection_import, oauth, piying_control as control,
    server_lifecycle::{self, ServerState},
};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, FilePath};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use url::Url;

pub(crate) const WEB_LINK: &str = "canicode:web-link";
pub(crate) const PAIRING: &str = "canicode:pairing";
const DEDUPE_WINDOW: Duration = Duration::from_secs(3);
const MAX_THEME_BYTES: u64 = 256 * 1024;
const MAX_MEDIA_BYTES: usize = 256 * 1024 * 1024;
type Ipc<T> = Result<T, String>;

pub(crate) struct State {
    pub(crate) control: control::Control,
    pub(crate) activation: Activation,
    home: PathBuf,
    managed: bool,
    local: Mutex<Local>,
    links: Mutex<Links>,
    access: Option<cf_access::Access>,
    zoom: Mutex<f64>,
}

struct Local {
    enabled: bool,
    server: Option<(ServerState, String)>,
}

#[derive(Default)]
struct Links {
    ready: bool,
    pending: VecDeque<String>,
    delivered: VecDeque<(String, Instant)>,
}

impl Links {
    fn enqueue(&mut self, url: String, now: Instant) {
        self.delivered
            .retain(|(_, at)| now.duration_since(*at) < DEDUPE_WINDOW);
        if self.pending.contains(&url) || self.delivered.iter().any(|(link, _)| link == &url) {
            return;
        }
        if self.pending.len() >= 64 {
            self.pending.pop_front();
        }
        self.pending.push_back(url);
    }

    fn flush(&mut self, app: &AppHandle) -> tauri::Result<()> {
        if !self.ready {
            return Ok(());
        }
        while let Some(url) = self.pending.front() {
            app.emit_to("main", WEB_LINK, url)?;
            if let Some(url) = self.pending.pop_front() {
                if self.delivered.len() >= 64 {
                    self.delivered.pop_front();
                }
                self.delivered.push_back((url, Instant::now()));
            }
        }
        Ok(())
    }
}

impl State {
    pub(crate) fn new(home: PathBuf, control: control::Control, managed: bool) -> Result<Self> {
        let enabled = !managed
            && server_lifecycle::read_json::<bool>(&home.join("desktop-local-enabled.json"))?
                .unwrap_or(true);
        let access = match cf_access::Access::from_env() {
            Ok(access) => Some(access),
            Err(error) => {
                tracing::warn!(%error, "Cloudflare Access is not configured");
                None
            }
        };
        Ok(Self {
            home,
            managed,
            control,
            activation: Activation::default(),
            local: Mutex::new(Local {
                enabled,
                server: None,
            }),
            links: Mutex::default(),
            access,
            zoom: Mutex::new(1.0),
        })
    }

    pub(crate) fn attach(&self, server: (ServerState, String)) {
        if let Ok(mut local) = self.local.lock() {
            local.server = Some(server);
        }
    }

    pub(crate) fn reset_renderer(&self, app: &AppHandle) {
        if let Ok(mut links) = self.links.lock() {
            links.ready = false;
        }
        let _ = self.activation.set_ready(app, false);
    }

    pub(crate) fn bootstrap(&self) -> Ipc<Value> {
        let local = self.local.lock().map_err(|_| "Desktop state unavailable")?;
        let arch = match std::env::consts::ARCH {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            _ => "other",
        };
        let zoom = *self.zoom.lock().map_err(|_| "Could not get window zoom")?;
        Ok(json!({
            "branding": {"baseName": "Canicode", "displayName": "Canicode", "stageLabel": "Beta"},
            "platform": crate::platform(), "arch": arch, "version": env!("CARGO_PKG_VERSION"),
            "windowControls": window_controls(),
            "locale": sys_locale::get_locale(), "preferredLanguages": sys_locale::get_locales().collect::<Vec<_>>(),
            "localEnabled": local.enabled, "localBootstraps": target(&local), "managed": self.managed,
            "fullscreen": false, "zoom": zoom, "relayTelemetry": false, "primaryPaste": primary_paste(),
        }))
    }

    pub(crate) fn queue_link(&self, app: &AppHandle, url: &Url) {
        if let Some(url) = accepted_link(url)
            && let Ok(mut links) = self.links.lock()
        {
            links.enqueue(url, Instant::now());
            let _ = links.flush(app);
            let _ = crate::reveal(app);
        }
    }
}

fn primary_paste() -> bool {
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::ObjectExt;
        gtk::Settings::default().is_none_or(|settings| {
            settings
                .find_property("gtk-enable-primary-paste")
                .is_none_or(|_| settings.property::<bool>("gtk-enable-primary-paste"))
        })
    }
    #[cfg(not(target_os = "linux"))]
    true
}

fn target(local: &Local) -> Vec<Value> {
    local.server.as_ref().map(|(server, _)| {
        vec![json!({"id":"primary", "label":"This computer", "httpBaseUrl": server.origin(), "wsBaseUrl": format!("ws://127.0.0.1:{}", server.port)})]
    }).unwrap_or_default()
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

fn err(error: impl std::fmt::Display) -> String {
    error.to_string()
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

pub(crate) fn open_url(app: &AppHandle, url: &Url) -> bool {
    app.opener().open_url(url.as_str(), None::<&str>).is_ok()
}

#[tauri::command]
pub(crate) fn open_external(app: AppHandle, url: String) -> bool {
    external_url(&url).is_ok_and(|url| open_url(&app, &url))
}

#[tauri::command]
pub(crate) fn reveal_window(app: AppHandle) -> Ipc<()> {
    crate::reveal(&app).map_err(err)
}

fn window_controls() -> Value {
    #[cfg(target_os = "linux")]
    {
        let label = |text| gtk::glib::dgettext(Some("gtk30"), text).to_string();
        json!({
            "minimize": label("Minimize"),
            "maximize": label("Maximize"),
            "restore": label("Restore"),
            "close": label("Close"),
        })
    }
    #[cfg(not(target_os = "linux"))]
    Value::Null
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum WindowAction {
    #[cfg(target_os = "linux")]
    StartDragging,
    #[cfg(target_os = "linux")]
    SyncState,
    Minimize,
    ToggleMaximize,
    Hide,
    Quit,
    Fullscreen,
    Zoom,
}

#[tauri::command]
pub(crate) fn window_action(
    window: WebviewWindow,
    state: tauri::State<'_, State>,
    action: WindowAction,
    value: Option<Value>,
) -> Ipc<()> {
    match action {
        #[cfg(target_os = "linux")]
        WindowAction::StartDragging => window.start_dragging().map_err(err),
        #[cfg(target_os = "linux")]
        WindowAction::SyncState => {
            use gtk::prelude::WidgetExt;
            let surface = window
                .gtk_window()
                .map_err(err)?
                .window()
                .ok_or("Window not realized")?;
            crate::emit_window_state(&window, surface.state(), surface.scale_factor()).map_err(err)
        }
        WindowAction::Minimize => window.minimize().map_err(err),
        WindowAction::ToggleMaximize => {
            if window.is_maximized().map_err(err)? {
                window.unmaximize().map_err(err)
            } else {
                window.maximize().map_err(err)
            }
        }
        WindowAction::Hide => window.hide().map_err(err),
        WindowAction::Quit => {
            if window.label() != "main" {
                return Err("Only the main window can quit".into());
            }
            window.app_handle().exit(0);
            Ok(())
        }
        WindowAction::Fullscreen => {
            let enabled = value
                .as_ref()
                .and_then(Value::as_bool)
                .ok_or("Missing fullscreen state")?;
            window.set_fullscreen(enabled).map_err(err)?;
            #[cfg(not(target_os = "linux"))]
            window.emit("canicode:fullscreen", enabled).map_err(err)?;
            Ok(())
        }
        WindowAction::Zoom => {
            let zoom = value
                .as_ref()
                .and_then(Value::as_f64)
                .filter(|zoom| (0.25..=5.0).contains(zoom))
                .ok_or("Invalid zoom factor")?;
            window.set_zoom(zoom).map_err(err)?;
            *state.zoom.lock().map_err(|_| "Window zoom unavailable")? = zoom;
            Ok(())
        }
    }
}

#[tauri::command]
pub(crate) fn clipboard_text(app: AppHandle) -> Ipc<String> {
    app.clipboard().read_text().map_err(err)
}

#[tauri::command]
pub(crate) fn set_clipboard_text(app: AppHandle, text: String) -> Ipc<()> {
    app.clipboard().write_text(text).map_err(err)
}

#[tauri::command]
pub(crate) fn show_notification(app: AppHandle, title: String, body: String) -> Ipc<()> {
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(err)
}

#[derive(Deserialize)]
pub(crate) struct Badge {
    count: u32,
    #[cfg(target_os = "windows")]
    image: Option<String>,
}

#[tauri::command]
pub(crate) fn set_notification_badge(window: WebviewWindow, badge: Badge) -> Ipc<()> {
    let count =
        (badge.count != 0 && !window.is_focused().map_err(err)?).then_some(i64::from(badge.count));
    #[cfg(not(target_os = "windows"))]
    window.set_badge_count(count).map_err(err)?;
    #[cfg(target_os = "windows")]
    {
        use base64::{Engine as _, engine::general_purpose::STANDARD};
        let image = count
            .and(badge.image.as_deref())
            .filter(|data| data.len() <= 16_384)
            .and_then(|data| data.strip_prefix("data:image/png;base64,"))
            .and_then(|data| STANDARD.decode(data).ok())
            .and_then(|bytes| tauri::image::Image::from_bytes(&bytes).ok());
        window.set_overlay_icon(image).map_err(err)?;
    }
    Ok(())
}

fn set_local_bootstraps(
    home: &Path,
    managed: bool,
    local: &mut Local,
    enabled: bool,
) -> Ipc<Vec<Value>> {
    if managed {
        return Err("Local server is managed externally".into());
    }
    server_lifecycle::write_json(&home.join("desktop-local-enabled.json"), &enabled)
        .map_err(err)?;
    local.enabled = enabled;
    Ok(target(local))
}

#[tauri::command]
pub(crate) fn local_bootstraps(state: tauri::State<'_, State>, enabled: bool) -> Ipc<Vec<Value>> {
    let mut local = state
        .local
        .lock()
        .map_err(|_| "Desktop state unavailable")?;
    set_local_bootstraps(&state.home, state.managed, &mut local, enabled)
}

#[tauri::command]
pub(crate) fn get_local_bearer(state: tauri::State<'_, State>) -> Ipc<String> {
    let local = state
        .local
        .lock()
        .map_err(|_| "Desktop state unavailable")?;
    local
        .server
        .as_ref()
        .filter(|_| local.enabled)
        .map(|(server, _)| server.bearer_token.clone())
        .ok_or_else(|| "No local Canicode server is attached".into())
}

fn managed_environment_id(home: &Path) -> Ipc<Option<String>> {
    match std::fs::read_to_string(home.join("userdata/environment-id")) {
        Ok(raw) => Ok(Some(raw.trim().to_owned()).filter(|id| !id.is_empty())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(err(error)),
    }
}

#[tauri::command]
pub(crate) fn get_host_environment_id(state: tauri::State<'_, State>) -> Ipc<Option<String>> {
    // Managed desktops connect through the catalog and never attach a child server.
    if state.managed {
        return managed_environment_id(&state.home);
    }
    Ok(state
        .local
        .lock()
        .map_err(|_| "Desktop state unavailable")?
        .server
        .as_ref()
        .map(|(_, id)| id.clone()))
}

#[tauri::command]
pub(crate) fn get_server_exposure(state: tauri::State<'_, State>) -> Ipc<Value> {
    let local = state
        .local
        .lock()
        .map_err(|_| "Desktop state unavailable")?;
    let endpoint = local.server.as_ref().map(|(s, _)| s.origin());
    Ok(
        json!({"mode":"local-only", "endpointUrl":endpoint, "advertisedHost":null, "tailscaleServeEnabled":false, "tailscaleServePort":443}),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Setting {
    Client,
    Connections,
}

impl Setting {
    fn path(&self, home: &Path) -> PathBuf {
        home.join(match self {
            Self::Client => "desktop-client-settings.json",
            Self::Connections => connection_import::CATALOG_FILE,
        })
    }
}

#[tauri::command]
pub(crate) fn read_setting(state: tauri::State<'_, State>, setting: Setting) -> Ipc<Option<Value>> {
    match setting {
        Setting::Connections => connection_import::read_renderer_catalog(&state.home)
            .map(|raw| raw.map(Value::String))
            .map_err(err),
        Setting::Client => server_lifecycle::read_json(&setting.path(&state.home)).map_err(err),
    }
}

#[tauri::command]
pub(crate) fn write_setting(
    state: tauri::State<'_, State>,
    setting: Setting,
    value: Value,
    expected: Option<connection_import::ExpectedCatalog>,
) -> Result<(), tauri::ipc::InvokeError> {
    match setting {
        Setting::Connections => {
            let expected = expected.ok_or("Missing connection catalog revision")?;
            connection_import::write_renderer_catalog(&state.home, value, expected).map_err(
                |cause| {
                    if cause.is::<connection_import::StaleCatalogRevision>() {
                        tauri::ipc::InvokeError::from(json!({
                            "code": "stale-catalog-revision",
                            "message": cause.to_string(),
                        }))
                    } else {
                        err(cause).into()
                    }
                },
            )
        }
        Setting::Client => {
            server_lifecycle::write_json(&setting.path(&state.home), &value)
                .map_err(|cause| err(cause).into())
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Theme {
    Dark,
    Light,
    System,
}

#[tauri::command]
pub(crate) fn set_theme(window: WebviewWindow, theme: Theme) -> Ipc<()> {
    window
        .set_theme(match theme {
            Theme::Light => Some(tauri::Theme::Light),
            Theme::Dark => Some(tauri::Theme::Dark),
            Theme::System => None,
        })
        .map_err(err)
}

#[tauri::command]
pub(crate) fn web_links_ready(
    app: AppHandle,
    state: tauri::State<'_, State>,
    ready: bool,
) -> Ipc<()> {
    let mut links = state
        .links
        .lock()
        .map_err(|_| "Desktop links unavailable")?;
    links.ready = ready;
    links.flush(&app).map_err(err)
}

#[tauri::command]
pub(crate) fn app_activation_ready(
    app: AppHandle,
    state: tauri::State<'_, State>,
    ready: bool,
) -> Ipc<()> {
    state.activation.set_ready(&app, ready)
}

#[tauri::command]
pub(crate) fn app_activation_complete(state: tauri::State<'_, State>, response: Value) -> Ipc<()> {
    state.activation.complete(response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FolderOptions {
    initial_path: Option<PathBuf>,
    target_environment_id: Option<String>,
}

fn path(file: FilePath) -> Option<PathBuf> {
    file.into_path().ok()
}

#[tauri::command]
pub(crate) async fn save_preview_capture(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Ipc<()> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected binary preview data".into());
    };
    if window.label() != "main" || bytes.len() > MAX_MEDIA_BYTES {
        return Err("Invalid preview capture".into());
    }
    let extension = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "png"
    } else if bytes.starts_with(b"\x1a\x45\xdf\xa3") {
        "webm"
    } else if bytes.get(4..8) == Some(b"ftyp") {
        "mp4"
    } else {
        return Err("Unsupported preview capture format".into());
    };
    let (send, receive) = tokio::sync::oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(&window)
        .set_file_name(format!(
            "preview-{}.{extension}",
            chrono::Utc::now().timestamp_millis()
        ))
        .add_filter(extension, &[extension])
        .save_file(move |file| {
            let _ = send.send(file);
        });
    if let Some(file) = receive.await.map_err(err)? {
        tokio::fs::write(file.into_path().map_err(err)?, bytes)
            .await
            .map_err(err)?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn pick_folder(
    window: WebviewWindow,
    options: Option<FolderOptions>,
) -> Ipc<Option<String>> {
    let mut dialog = window.dialog().file().set_parent(&window);
    if let Some(options) = options {
        if options
            .target_environment_id
            .is_some_and(|id| id != "primary")
        {
            return Ok(None);
        }
        if let Some(initial) = options.initial_path {
            dialog = dialog.set_directory(initial);
        }
    }
    let (send, receive) = tokio::sync::oneshot::channel();
    dialog.pick_folder(move |value| {
        let _ = send.send(value);
    });
    Ok(receive
        .await
        .map_err(err)?
        .and_then(path)
        .map(|p| p.to_string_lossy().into_owned()))
}

#[tauri::command]
pub(crate) async fn pick_favicon(
    window: WebviewWindow,
    initial_path: Option<PathBuf>,
) -> Ipc<Option<String>> {
    let mut dialog = window.dialog().file().set_parent(&window).add_filter(
        "Images",
        &["png", "ico", "jpg", "jpeg", "svg", "webp", "gif"],
    );
    if let Some(initial) = initial_path {
        let directory = if initial.is_dir() {
            Some(initial.as_path())
        } else {
            initial.parent()
        };
        if let Some(directory) = directory {
            dialog = dialog.set_directory(directory);
        }
    }
    let (send, receive) = tokio::sync::oneshot::channel();
    dialog.pick_file(move |value| {
        let _ = send.send(value);
    });
    Ok(receive
        .await
        .map_err(err)?
        .and_then(path)
        .map(|p| p.to_string_lossy().into_owned()))
}

#[tauri::command]
pub(crate) async fn pick_themes(window: WebviewWindow) -> Ipc<Option<Vec<Value>>> {
    let (send, receive) = tokio::sync::oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(&window)
        .add_filter("JSON", &["json"])
        .pick_files(move |value| {
            let _ = send.send(value);
        });
    let Some(files) = receive.await.map_err(err)? else {
        return Ok(None);
    };
    tokio::task::spawn_blocking(move || {
        files.into_iter().filter_map(path).map(|path| {
            let file = File::open(&path).map_err(err)?;
            let metadata = file.metadata().map_err(err)?;
            if !metadata.is_file() { return Err("Theme selection is not a regular file".into()); }
            let size = metadata.len();
            let mut bytes = Vec::new();
            if size <= MAX_THEME_BYTES { file.take(MAX_THEME_BYTES + 1).read_to_end(&mut bytes).map_err(err)?; }
            let text = if bytes.len() as u64 <= MAX_THEME_BYTES { String::from_utf8_lossy(&bytes) } else { "".into() };
            Ok(json!({"name":path.file_name().unwrap_or_default().to_string_lossy(), "size":size.max(bytes.len() as u64), "text":text}))
        }).collect::<Ipc<Vec<_>>>().map(Some)
    }).await.map_err(err)?
}

#[tauri::command]
pub(crate) async fn read_protected_media(
    state: tauri::State<'_, State>,
    url: String,
) -> Ipc<Option<Value>> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let url = external_url(&url).map_err(err)?;
    let Some(request) = state.access.as_ref().and_then(|access| access.get(url)) else {
        return Ok(None);
    };
    let Ok(mut response) = request.send().await else {
        return Ok(None);
    };
    let status = response.status().as_u16();
    let mime = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let too_large = || Some(json!({"status":413, "mimeType":mime, "data":""}));
    if response
        .content_length()
        .is_some_and(|n| n > MAX_MEDIA_BYTES as u64)
    {
        return Ok(too_large());
    }
    let mut bytes = Vec::new();
    if response.status().is_success() {
        while let Some(chunk) = response.chunk().await.map_err(err)? {
            if bytes.len() + chunk.len() > MAX_MEDIA_BYTES {
                return Ok(too_large());
            }
            bytes.extend_from_slice(&chunk);
        }
    }
    Ok(Some(
        json!({"status":status, "mimeType":mime, "data":STANDARD.encode(bytes)}),
    ))
}

#[tauri::command]
pub(crate) async fn read_wireguard(
    state: tauri::State<'_, State>,
) -> Ipc<canicode_native::wg_route::WireguardStatus> {
    state.control.ask(control::ReadWireguard).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn wireguard_pairing(
    state: tauri::State<'_, State>,
) -> Ipc<canicode_native::pairing::PairingInfo> {
    state.control.ask(control::Pair).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn receive_provider_callback(
    app: AppHandle,
    state: tauri::State<'_, State>,
    authorization_url: String,
) -> Ipc<String> {
    let request = oauth::ProviderRequest::parse(&authorization_url).map_err(err)?;
    let id = request.id();
    let flow = state
        .control
        .ask(control::StartOAuth {
            id: id.clone(),
            state: Some(request.state),
            ip: std::net::Ipv4Addr::LOCALHOST.into(),
            port: request.port,
            path: "/auth/callback".into(),
        })
        .await
        .map_err(err)?;
    if !open_url(&app, &request.authorize) {
        let _ = state.control.ask(control::CancelOAuth(id)).await;
        return Err("Could not open the sign-in page".into());
    }
    let callback = flow.receive().await.map_err(err)?;
    let _ = crate::reveal(&app);
    Ok(callback.into())
}

#[tauri::command]
pub(crate) async fn cancel_provider_callback(
    state: tauri::State<'_, State>,
    authorization_url: String,
) -> Ipc<()> {
    let request = oauth::ProviderRequest::parse(&authorization_url).map_err(err)?;
    state
        .control
        .ask(control::CancelOAuth(request.id()))
        .await
        .map_err(err)
}

#[tauri::command]
pub(crate) async fn receive_localhost_auth_callback(
    state: tauri::State<'_, State>,
    authorization_url: String,
) -> Ipc<Value> {
    let unavailable = |reason| Ok(json!({"status": "unavailable", "reason": reason}));
    let Some(request) = oauth::LoopbackRequest::parse(&authorization_url) else {
        return unavailable("invalid_request");
    };
    let Some(port) = request.redirect.port() else {
        return unavailable("invalid_request");
    };
    let flow = state
        .control
        .ask(control::StartOAuth {
            id: request.id(),
            ip: request.bind_ip(),
            state: request.state,
            port,
            path: request.redirect.path().into(),
        })
        .await;
    let Ok(flow) = flow else {
        return unavailable("port_busy");
    };
    match flow.receive().await {
        Ok(callback) => {
            let mut redirect = request.redirect;
            redirect.set_query(callback.query());
            Ok(json!({"status": "received", "callbackUrl": redirect.as_str()}))
        }
        Err(error) => unavailable(
            match error.downcast_ref::<std::io::Error>().map(|e| e.kind()) {
                Some(std::io::ErrorKind::Interrupted) => "cancelled",
                _ => "expired",
            },
        ),
    }
}

#[tauri::command]
pub(crate) async fn cancel_localhost_auth_callback(
    state: tauri::State<'_, State>,
    authorization_url: String,
) -> Ipc<()> {
    if let Some(request) = oauth::LoopbackRequest::parse(&authorization_url) {
        state
            .control
            .ask(control::CancelOAuth(request.id()))
            .await
            .map_err(err)?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn start_oauth(
    app: AppHandle,
    state: tauri::State<'_, State>,
    expected_state: String,
    port: Option<u16>,
) -> Ipc<Value> {
    let id = crate::random_id().map_err(err)?;
    let flow = state
        .control
        .ask(control::StartOAuth {
            id: id.clone(),
            state: Some(expected_state),
            ip: std::net::Ipv4Addr::LOCALHOST.into(),
            port: port.unwrap_or(0),
            path: "/callback".into(),
        })
        .await
        .map_err(err)?;
    let redirect = flow.redirect.to_string();
    let flow_id = id.clone();
    tauri::async_runtime::spawn(async move {
        let response = match flow.receive().await {
            Ok(callback) => json!({"id":flow_id, "callbackUrl":callback.as_str()}),
            Err(error) => json!({"id":flow_id, "error":error.to_string()}),
        };
        let _ = app.emit_to("main", "canicode:oauth-callback", response);
    });
    Ok(json!({"id":id, "redirectUri":redirect}))
}

#[tauri::command]
pub(crate) async fn cancel_oauth(state: tauri::State<'_, State>, id: String) -> Ipc<()> {
    if id.contains(':') {
        return Err("Not an omp sign-in flow".into());
    }
    state
        .control
        .ask(control::CancelOAuth(id))
        .await
        .map_err(err)
}

pub(crate) fn pairing_image(info: &canicode_native::pairing::PairingInfo) -> Result<String> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use qrcode::{Color, QrCode};
    let code = QrCode::new(info.url.as_bytes()).context("Generate WireGuard QR code")?;
    let width = code.width() + 8;
    let mut svg = format!(
        "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 {width} {width}' shape-rendering='crispEdges'><rect width='100%' height='100%' fill='white'/><path d='"
    );
    use std::fmt::Write as _;
    for y in 0..code.width() {
        for x in 0..code.width() {
            if code[(x, y)] == Color::Dark {
                write!(svg, "M{} {}h1v1h-1z", x + 4, y + 4)?;
            }
        }
    }
    svg.push_str("'/></svg>");
    Ok(format!(
        "data:image/svg+xml;base64,{}",
        STANDARD.encode(svg)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_desktop_rejects_enabling_local_server() -> Result<()> {
        let home = tempfile::tempdir()?;
        let mut local = Local {
            enabled: false,
            server: None,
        };
        let error = set_local_bootstraps(home.path(), true, &mut local, true)
            .expect_err("managed desktop must reject toggling the local server");
        assert!(error.contains("managed externally"));
        assert!(!local.enabled);
        assert!(!home.path().join("desktop-local-enabled.json").exists());
        Ok(())
    }

    #[test]
    fn managed_host_identity_comes_from_the_shared_service_home() -> Result<()> {
        let home = tempfile::tempdir()?;
        let id = || managed_environment_id(home.path()).map_err(anyhow::Error::msg);
        assert_eq!(id()?, None);
        let path = home.path().join("userdata/environment-id");
        std::fs::create_dir(home.path().join("userdata"))?;
        std::fs::write(&path, " \n")?;
        assert_eq!(id()?, None);
        std::fs::write(&path, "service\n")?;
        assert_eq!(id()?.as_deref(), Some("service"));
        std::fs::write(&path, [0xff])?;
        assert!(id().is_err());
        Ok(())
    }

    #[test]
    fn javascript_bridge_matches_the_typescript_contract() -> Result<()> {
        let output = std::process::Command::new("node")
            .arg("--test")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/js/desktop-bridge.test.cjs"
            ))
            .output()
            .context("Run JavaScript bridge tests")?;
        ensure!(
            output.status.success(),
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(())
    }

    #[test]
    fn native_pairing_links_translate_to_renderer_format_and_reject_other_schemes() -> Result<()> {
        let mut url = Url::parse("canicode://pair")?;
        url.query_pairs_mut()
            .append_pair("url", "http://10.2.0.4:3773/pair")
            .append_pair("token", "code+single");
        let translated = Url::parse(&accepted_link(&url).context("pairing link")?)?;
        assert_eq!(translated.scheme(), "t3code");
        let (_, pairing) = translated.query_pairs().next().context("pairing URL")?;
        assert_eq!(pairing, "http://10.2.0.4:3773/pair#token=code%2Bsingle");
        assert!(accepted_link(&Url::parse("file:///tmp/pair")?).is_none());
        assert!(external_url("https://user@example.com").is_err());
        assert!(external_url("javascript:alert(1)").is_err());
        Ok(())
    }

    #[test]
    fn duplicate_urls_queue_once_before_and_after_renderer_readiness() {
        let mut queue = Links::default();
        let now = Instant::now();
        let url = "t3code://thread/1".to_owned();
        queue.enqueue(url.clone(), now);
        queue.enqueue(url.clone(), now);
        assert_eq!(queue.pending.len(), 1);
        queue.pending.clear();
        queue.delivered.push_back((url.clone(), now));
        queue.enqueue(url.clone(), now);
        assert!(queue.pending.is_empty());
        queue.enqueue(url, now + DEDUPE_WINDOW);
        assert_eq!(queue.pending.len(), 1);
    }
}
