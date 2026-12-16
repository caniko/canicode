#![cfg_attr(all(not(debug_assertions), windows), windows_subsystem = "windows")]

mod activation;
mod bridge;
mod cf_access;
mod connection_import;
mod oauth;
mod piying_control;
mod server_lifecycle;
mod tray;

use anyhow::{Context, Result};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use std::{path::Path, sync::Arc};
use tauri::{
    AppHandle, Emitter, Manager, WebviewWindowBuilder, WindowEvent,
    webview::{NewWindowResponse, PageLoadEvent},
};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_dialog::DialogExt;
use url::Url;

fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

fn random_id() -> Result<String> {
    let mut bytes = [0; 24];
    getrandom::fill(&mut bytes)
        .map_err(|error| anyhow::anyhow!("Cannot generate secure randomness: {error}"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn reveal(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("main") {
        window.show()?;
        if window.is_minimized()? {
            window.unminimize()?;
        }
        window.set_focus()?;
    }
    Ok(())
}

fn same_origin(url: &Url, trusted: &Url) -> bool {
    url.scheme() == trusted.scheme()
        && url.host_str() == trusted.host_str()
        && url.port_or_known_default() == trusted.port_or_known_default()
        && url.username().is_empty()
        && url.password().is_none()
}

// Wry calls on_navigation for subframes too on WebKitGTK, without a frame ID.
// Only defer environment asset URLs to the frame-aware response check below.
fn allow_navigation(url: &Url, origin: &Url) -> bool {
    same_origin(url, origin)
        || (cfg!(target_os = "linux")
            && matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none()
            && url
                .path()
                .strip_prefix("/api/assets/")
                .and_then(|path| path.split_once('/'))
                .is_some_and(|(ticket, file)| !ticket.is_empty() && !file.is_empty()))
}

#[cfg(target_os = "linux")]
fn guard_main_frame(webview: &webkit2gtk::WebView, origin: Url) {
    use gtk::prelude::Cast;
    use webkit2gtk::{
        PolicyDecisionExt, ResponsePolicyDecision, ResponsePolicyDecisionExt, URIResponseExt,
        WebViewExt,
    };

    webview.connect_decide_policy(move |_, decision, _| {
        let Some(response) = decision.downcast_ref::<ResponsePolicyDecision>() else {
            return false;
        };
        if !response.is_main_frame_main_resource() {
            return false;
        }
        let url = response
            .response()
            .and_then(|response| response.uri())
            .and_then(|uri| Url::parse(&uri).ok());
        if url.is_some_and(|url| same_origin(&url, &origin)) {
            return false;
        }
        decision.ignore();
        true
    });
}

#[cfg(target_os = "linux")]
fn emit_window_state(
    window: &tauri::WebviewWindow,
    state: gtk::gdk::WindowState,
    scale_factor: i32,
) -> tauri::Result<()> {
    use gtk::gdk::WindowState;
    // Wry intercepts presses within 5 × the GTK scale factor of an undecorated
    // window's edge before WebKit sees them. Leave two more units for aiming.
    let maximized = state.contains(WindowState::MAXIMIZED);
    let right_resize_inset = if maximized { 0 } else { 5 * scale_factor + 2 };
    window.emit(
        "canicode:window-state",
        serde_json::json!({
            "maximized": maximized,
            "rightResizeInset": right_resize_inset,
            "fullscreen": state.contains(WindowState::FULLSCREEN),
        }),
    )
}

fn create_window(app: &AppHandle) -> Result<()> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == "main")
        .context("Missing main window configuration")?;
    let use_local = !cfg!(feature = "custom-protocol") && app.config().build.dev_url.is_some();
    let origin = if use_local {
        app.config()
            .build
            .dev_url
            .clone()
            .context("Missing development origin")?
    } else {
        Url::parse(if cfg!(windows) {
            "http://tauri.localhost/"
        } else {
            "tauri://localhost/"
        })?
    };
    let state = app.state::<bridge::State>();
    let bootstrap = state.bootstrap().map_err(anyhow::Error::msg)?;
    let script = format!(
        "globalThis.__CANICODE_BOOTSTRAP__ = {bootstrap};\n{}",
        include_str!("../js/desktop-bridge.js")
    );
    let opener = app.clone();
    let builder = WebviewWindowBuilder::from_config(app, config)?;
    #[cfg(target_os = "linux")]
    let builder = builder.decorations(false);
    #[cfg(target_os = "linux")]
    let main_origin = origin.clone();
    let player_url = origin.join("preview-player.html")?;
    let blank = Url::parse("about:blank")?;
    let window = builder
        .initialization_script(script)
        .disable_drag_drop_handler()
        .on_navigation(move |url| allow_navigation(url, &origin))
        .on_new_window(move |url, features| {
            if url == player_url {
                let player = player_url.clone();
                let builder = WebviewWindowBuilder::new(
                    &opener,
                    "preview-player",
                    tauri::WebviewUrl::External(blank.clone()),
                )
                .window_features(features)
                .title("Canicode")
                .inner_size(480.0, 320.0)
                .always_on_top(true)
                .disable_drag_drop_handler()
                .on_navigation(move |next| next == &player || next.as_str() == "about:blank")
                .on_new_window(|_, _| NewWindowResponse::Deny);
                return match builder.build() {
                    Ok(window) => NewWindowResponse::Create { window },
                    Err(error) => {
                        tracing::warn!(%error, "Cannot open the preview player");
                        NewWindowResponse::Deny
                    }
                };
            }
            if let Ok(url) = bridge::external_url(url.as_str())
                && !bridge::open_url(&opener, &url)
            {
                opener.dialog().message("Unable to open link.").show(|_| {});
            }
            NewWindowResponse::Deny
        })
        .on_page_load(|window, payload| {
            if payload.event() == PageLoadEvent::Started {
                if let Some(player) = window.get_webview_window("preview-player") {
                    let _ = player.destroy();
                }
                window
                    .state::<bridge::State>()
                    .reset_renderer(window.app_handle());
            }
        })
        .build()?;
    #[cfg(target_os = "linux")]
    {
        use gtk::{gdk::WindowState, prelude::WidgetExt};
        window.with_webview(move |webview| guard_main_frame(&webview.inner(), main_origin))?;
        let gtk_window = window.gtk_window()?;
        let frame = window.clone();
        gtk_window.connect_window_state_event(move |widget, event| {
            if event
                .changed_mask()
                .intersects(WindowState::MAXIMIZED | WindowState::FULLSCREEN)
            {
                let _ = emit_window_state(&frame, event.new_window_state(), widget.scale_factor());
            }
            gtk::glib::Propagation::Proceed
        });
        let frame = window.clone();
        gtk_window.connect_scale_factor_notify(move |widget| {
            if let Some(surface) = widget.window() {
                let _ = emit_window_state(&frame, surface.state(), surface.scale_factor());
            }
        });
    }
    let badge_clear = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = badge_clear.hide();
        }
        WindowEvent::Focused(true) => {
            let _ = badge_clear.emit("canicode:badge-clear", ());
        }
        #[cfg(not(target_os = "linux"))]
        WindowEvent::Resized(_) => {
            if let Ok(fullscreen) = badge_clear.is_fullscreen() {
                let _ = badge_clear.emit("canicode:fullscreen", fullscreen);
            }
        }
        _ => {}
    });
    Ok(())
}

fn setup(app: &mut tauri::App) -> Result<()> {
    let home = server_lifecycle::home()?;
    let managed = std::env::var_os("CANICODE_DESKTOP_MANAGED").is_some_and(|v| v == "1");
    let resources = app.path().resource_dir().ok();
    let lifecycle = Arc::new(server_lifecycle::Lifecycle::new(home.clone(), resources));
    let control =
        tauri::async_runtime::block_on(async { piying_control::Controller::start(lifecycle) });
    app.manage(bridge::State::new(home.clone(), control.clone(), managed)?);
    let handle = app.handle().clone();
    let links = handle.clone();
    app.deep_link().on_open_url(move |event| {
        let state = links.state::<bridge::State>();
        for url in event.urls() {
            state.queue_link(&links, &url);
        }
    });
    for url in app.deep_link().get_current()?.into_iter().flatten() {
        handle.state::<bridge::State>().queue_link(&handle, &url);
    }
    if let Ok(cwd) = std::env::current_dir() {
        activation::handle_arguments(&handle, &std::env::args().collect::<Vec<_>>(), &cwd);
    }
    #[cfg(unix)]
    {
        let handle = handle.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = activation::listen(handle, &home).await {
                tracing::warn!(%error, "Desktop activation listener unavailable");
            }
        });
    }
    tray::install(&handle, control.clone(), managed)?;
    // The service owns this home. The desktop uses its enrolled connection catalog,
    // even while the service is offline; never launch a replacement server.
    if managed {
        return create_window(&handle);
    }
    let mesh = control.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = piying_control::serve_allowed_peers(mesh).await {
            tracing::warn!(%error, "WireGuard peer control unavailable");
        }
    });
    tauri::async_runtime::spawn(async move {
        let result = control.ask(piying_control::Attach).await;
        let main = handle.clone();
        if let Err(error) = handle.run_on_main_thread(move || {
            let startup_failure = match result {
                Ok(server) => {
                    main.state::<bridge::State>().attach(server);
                    None
                }
                Err(error) => Some(error.to_string()),
            };
            if let Err(error) = create_window(&main) {
                tracing::error!(%error, "Could not open Canicode");
                main.dialog()
                    .message(error.to_string())
                    .title("Could not open Canicode")
                    .show(|_| {});
            } else if let Some(error) = startup_failure {
                main.dialog()
                    .message(error)
                    .title("Local Canicode server unavailable")
                    .show(|_| {});
            }
        }) {
            tracing::error!(%error, "Could not schedule Canicode window creation");
        }
    });
    Ok(())
}

fn main() -> Result<()> {
    match connection_import::run(std::env::args_os().skip(1)) {
        Ok(true) => return Ok(()),
        Ok(false) => {}
        Err(error) => {
            eprintln!("Connection import failed: {error}");
            std::process::exit(1);
        }
    }
    tracing_subscriber::fmt::init();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            activation::handle_arguments(app, &args, Path::new(&cwd));
            let _ = reveal(app);
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        // The plugin's click interceptor cancels _blank before our validated window handler.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| setup(app).map_err(Into::into))
        .invoke_handler(tauri::generate_handler![
            bridge::open_external,
            bridge::reveal_window,
            bridge::window_action,
            bridge::save_preview_capture,
            bridge::clipboard_text,
            bridge::set_clipboard_text,
            bridge::show_notification,
            bridge::set_notification_badge,
            bridge::local_bootstraps,
            bridge::get_local_bearer,
            bridge::get_host_environment_id,
            bridge::get_server_exposure,
            bridge::read_setting,
            bridge::write_setting,
            bridge::set_theme,
            bridge::web_links_ready,
            bridge::app_activation_ready,
            bridge::app_activation_complete,
            bridge::pick_folder,
            bridge::pick_favicon,
            bridge::pick_themes,
            bridge::read_protected_media,
            bridge::read_wireguard,
            bridge::wireguard_pairing,
            bridge::receive_provider_callback,
            bridge::cancel_provider_callback,
            bridge::receive_localhost_auth_callback,
            bridge::cancel_localhost_auth_callback,
            bridge::start_oauth,
            bridge::cancel_oauth,
        ])
        .build(tauri::generate_context!())?;
    app.run(|_app, event| {
        #[cfg(target_os = "macos")]
        if matches!(event, tauri::RunEvent::Reopen { .. }) {
            let _ = reveal(_app);
        }
        let _ = event;
    });
    Ok(())
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn preview_assets_can_load_without_becoming_trusted_app_pages() -> Result<()> {
        let app = Url::parse("tauri://localhost/")?;
        assert!(allow_navigation(&app.join("settings")?, &app));
        for asset in [
            "http://127.0.0.1:3773/api/assets/ticket/inline.html#theme",
            "https://remote.test/api/assets/ticket/Report%20A.html?fullscreen",
        ] {
            let url = Url::parse(asset)?;
            assert!(allow_navigation(&url, &app));
            assert!(!same_origin(&url, &app));
        }
        for other in [
            "https://remote.test/api/assets/",
            "https://remote.test/api/assets/ticket",
            "https://remote.test/api/other",
            "file:///api/assets/ticket/page.html",
            "https://user@remote.test/api/assets/ticket/page.html",
        ] {
            assert!(!allow_navigation(&Url::parse(other)?, &app));
        }
        Ok(())
    }
}
