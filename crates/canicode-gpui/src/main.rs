//! Opt-in native GPUI `canicode-desktop` binary entry point.

use std::{env, ffi::OsString};

use anyhow::Result;
use gpui_kit::TaskExt;
use canicode_gpui::runtime::{
    BridgeTarget, DraftWriter, bootstrap_desktop, default_workspace_model, open_desktop_window,
    register_embedded_fonts, run_pre_gui_cli, targets_from_catalog,
};

fn main() -> Result<()> {
    let args: Vec<OsString> = env::args_os().collect();
    let cli = run_pre_gui_cli(args.clone())?;
    if cli.handled {
        if let Some(line) = cli.output {
            println!("{line}");
        }
        return Ok(());
    }

    let cwd = env::current_dir()?;
    let tokio_rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_name("canicode-desktop-io")
        .build()?;
    let tokio_handle = tokio_rt.handle().clone();

    let activation_args = args.get(1..).unwrap_or_default();
    let Some(boot) = tokio_rt.block_on(bootstrap_desktop(None, activation_args, &cwd))? else {
        // Activated an existing desktop instance cleanly.
        return Ok(());
    };

    let mut initial_model = default_workspace_model(
        &boot.connections,
        boot.loopback.as_ref(),
        &boot.tauri_import,
        &boot.recovery_rows,
    );
    initial_model.draft_engine = Some(boot.draft_engine);

    // Choose initial server target: explicit CANICODE_SERVER_URL -> standalone loopback -> catalog -> managed origin.
    let initial_target = env::var("CANICODE_SERVER_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(|origin| BridgeTarget {
            label: origin.clone(),
            origin,
            bearer_token: env::var("CANICODE_SERVER_TOKEN").ok(),
        })
        .or_else(|| {
            boot.loopback.as_ref().map(|lb| BridgeTarget {
                label: "local".to_string(),
                origin: lb.origin.clone(),
                bearer_token: Some(lb.bearer.clone()),
            })
        })
        .or_else(|| {
            boot.connections
                .catalog
                .as_ref()
                .and_then(|doc| targets_from_catalog(doc).into_iter().next())
        })
        .or_else(|| {
            boot.connections
                .managed_origin
                .as_ref()
                .map(|url| BridgeTarget {
                    label: "managed".to_string(),
                    origin: url.to_string(),
                    bearer_token: None,
                })
        });

    if let Some(target) = &initial_target {
        initial_model.server_label = target.label.clone();
    }

    let host = boot.host.clone();
    let (drafts, writes) = DraftWriter::start(&tokio_handle, boot.cache.clone());
    let workspace_drafts = drafts.clone();
    let activation_rx = boot.activation_rx;

    gpui_kit::application()
        .with_assets(gpui_kit::assets::Assets)
        .run(move |cx| {
            gpui_kit::init(cx);
            register_embedded_fonts(cx);
            open_desktop_window(
                initial_model,
                host.clone(),
                workspace_drafts,
                tokio_handle.clone(),
                initial_target,
                activation_rx,
                cx,
            )
            .detach_and_log_err(cx);
        });

    drafts.close();
    let saved = tokio_rt.block_on(writes);
    tokio_rt.block_on(boot.cache.close())?;
    saved??;
    boot.instance_task.abort();
    Ok(())
}
