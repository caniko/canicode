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

#[cfg(target_os = "linux")]
fn emit_window_state(
    window: &tauri::WebviewWindow,
    state: gtk::gdk::WindowState,
) -> tauri::Result<()> {
    use gtk::gdk::WindowState;
    window.emit(
        "canicode:window-state",
        serde_json::json!({
            "maximized": state.contains(WindowState::MAXIMIZED),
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
    let window = builder
        .initialization_script(script)
        .disable_drag_drop_handler()
        .on_navigation(move |url| same_origin(url, &origin))
        .on_new_window(move |url, _| {
            if let Ok(url) = bridge::external_url(url.as_str()) {
                bridge::open_url(&opener, &url);
            }
            NewWindowResponse::Deny
        })
        .on_page_load(|window, payload| {
            if payload.event() == PageLoadEvent::Started {
                window
                    .state::<bridge::State>()
                    .reset_renderer(window.app_handle());
            }
        })
        .build()?;
    #[cfg(target_os = "linux")]
    {
        use gtk::{gdk::WindowState, prelude::WidgetExt};
        let frame = window.clone();
        window
            .gtk_window()?
            .connect_window_state_event(move |_, event| {
                if event
                    .changed_mask()
                    .intersects(WindowState::MAXIMIZED | WindowState::FULLSCREEN)
                {
                    let _ = emit_window_state(&frame, event.new_window_state());
                }
                gtk::glib::Propagation::Proceed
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
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| setup(app).map_err(Into::into))
        .invoke_handler(tauri::generate_handler![
            bridge::open_external,
            bridge::reveal_window,
            bridge::window_action,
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
