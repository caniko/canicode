use crate::{bridge, piying_control as control};
use anyhow::Result;
use std::time::Duration;
use tauri::{
    AppHandle, Emitter, Manager,
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;

pub(crate) const ID: &str = "canicode";

pub(crate) fn install(app: &AppHandle, control: control::Control, managed: bool) -> Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Canicode", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "Hide Window", true, None::<&str>)?;
    let pair = MenuItem::with_id(
        app,
        "pair",
        "Show WireGuard QR / Copy Pairing Link",
        false,
        None::<&str>,
    )?;
    let status = MenuItem::with_id(
        app,
        "status",
        "Server detached · WireGuard unavailable",
        false,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(
        app,
        "quit",
        if managed {
            "Quit Canicode"
        } else {
            "Quit UI (Keep Server Running)"
        },
        true,
        None::<&str>,
    )?;
    let stop = MenuItem::with_id(app, "stop", "Stop Server & Quit", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let menu = if managed {
        Menu::with_items(app, &[&open, &hide, &separator, &quit])?
    } else {
        Menu::with_items(
            app,
            &[&open, &hide, &pair, &status, &separator, &quit, &stop],
        )?
    };
    let icon = Image::from_bytes(include_bytes!("../icons/tray-c2.png"))?;
    let actions = control.clone();
    TrayIconBuilder::with_id(ID)
        .icon(icon)
        .icon_as_template(true)
        .tooltip("Canicode")
        .menu(&menu)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "open" => {
                let _ = crate::reveal(app);
            }
            "hide" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
            }
            "quit" => app.exit(0),
            "stop" if !managed => {
                let app = app.clone();
                let actor = actions.clone();
                tauri::async_runtime::spawn(async move {
                    match actor.ask(control::Stop).await {
                        Ok(()) => app.exit(0),
                        Err(error) => {
                            app.dialog()
                                .message(error.to_string())
                                .title("Could not stop the server")
                                .show(|_| {});
                        }
                    }
                });
            }
            "pair" if !managed => {
                let app = app.clone();
                let actor = actions.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = show_pairing(&app, actor).await {
                        app.dialog()
                            .message(error.to_string())
                            .title("WireGuard pairing unavailable")
                            .show(|_| {});
                    }
                });
            }
            _ => {}
        })
        .build(app)?;
    if managed {
        return Ok(());
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(5));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut previous = String::new();
        loop {
            tick.tick().await;
            let Ok(info) = control.ask(control::ReadStatus).await else {
                break;
            };
            let server = match (info.pid, info.version.as_deref()) {
                (Some(pid), Some(version)) => format!("Connected: {version} (PID {pid})"),
                _ => "Server detached".into(),
            };
            let wg = match (info.wireguard_interface.as_deref(), info.wireguard_ip) {
                (Some(interface), Some(ip)) => format!("{interface}: {ip}"),
                _ => "WireGuard unavailable".into(),
            };
            let text = format!("{server} · {wg}");
            if text == previous {
                continue;
            }
            previous.clone_from(&text);
            let _ = status.set_text(&text);
            let _ = pair.set_enabled(info.connected && info.wireguard_ip.is_some());
            if let Some(tray) = app.tray_by_id(ID) {
                let _ = tray.set_tooltip(Some(text));
            }
            let _ = app.emit_to("main", "canicode:status", info);
        }
    });
    Ok(())
}

async fn show_pairing(app: &AppHandle, actor: control::Control) -> Result<()> {
    let info = actor
        .ask(control::Pair)
        .await
        .map_err(|error| anyhow::anyhow!("{error}"))?;
    let image = bridge::pairing_image(&info)?;
    let copied = app.clipboard().write_text(info.deep_link).is_ok();
    crate::reveal(app)?;
    app.emit_to("main", bridge::PAIRING, (image, copied))?;
    Ok(())
}
