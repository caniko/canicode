//! End-to-end desktop integration checks covering:
//! 1. Complete bridge-mode parity (`canicode_ext` 5 slots, composer `"Preview multi-thread plan"`,
//!    commissioning banner, `/loop`, shortcuts, Ghostty VT terminal, theme subscription).
//! 2. Migrated connection catalog CLI (`catalog::run`) + `DesktopHost::connections()`.
//! 3. `Thread 14` exported Tauri draft migration (`tauri-draft-export.v1.json`, SHA-256 verification,
//!    idempotent import, `recovery_rows()`, and `ComposerDraftSyncEngine` hydration).

use std::{ffi::OsString, fs, os::unix::fs::PermissionsExt};

use canicode_gpui::{
    client_cache::ClientCache,
    lifecycle::DesktopHost,
    runtime::{default_workspace_model, run_pre_gui_cli, targets_from_catalog},
    tauri_import::{self, Import},
};
use canicode_protocol::{
    execution_plans::PolicyCommissioningReport,
    primitives::{EnvironmentId, ThreadId},
    rpc::ServerConfig,
};
use canicode_ui::{
    ComposerSubmitOutcome, DesktopWorkspaceModel, WorkspaceRoute, WorkspaceShortcutAction,
    canicode_ext::{
        autopilot::LoopSlashCommand, composer_plan_action::ComposerPlanTriggerOutcome,
    },
};
use serde_json::json;
use sha2::{Digest, Sha256};
use t3_client::{draft_sync::ComposerDraftSyncEngine, theme::default_dark_theme};
use t3_terminal::{NativeRuntime, TerminalRuntime};

fn canonical_export_sha256(mut doc: serde_json::Value) -> String {
    fn sort_value(val: &mut serde_json::Value) {
        match val {
            serde_json::Value::Object(map) => {
                let mut entries: Vec<_> = std::mem::take(map).into_iter().collect();
                entries.sort_by(|a, b| a.0.cmp(&b.0));
                for (k, mut v) in entries {
                    sort_value(&mut v);
                    map.insert(k, v);
                }
            }
            serde_json::Value::Array(arr) => {
                for item in arr {
                    sort_value(item);
                }
            }
            _ => {}
        }
    }
    if let Some(obj) = doc.as_object_mut() {
        obj.remove("exportedAtIso");
        obj.remove("sha256");
    }
    sort_value(&mut doc);
    let mut sha = Sha256::new();
    serde_json::to_writer(&mut sha, &doc).unwrap();
    format!("{:x}", sha.finalize())
}

#[test]
fn desktop_bridge_mode_parity_all_five_slots_plan_preview_and_commissioning() {
    let mut ws = DesktopWorkspaceModel::default();

    // 1. Bridge mode before executionPlansV1: local preview only, Run Drawer hidden.
    let header = ws.sidebar_header_view();
    assert_eq!(header.execution_plans_route, "/execution-plans");
    assert!(header.execution_plans_local_preview_only);
    assert_eq!(ws.registered_routes().len(), 1);
    assert_eq!(ws.settings_tabs().len(), 2);
    assert!(!ws.studio.run_drawer.is_supported());

    // 2. Composer "Preview multi-thread plan" stages an opaque token (no raw plan text in URL).
    ws.composer_text = "## Thread 1\n- id: alpha\n- title: Alpha\n- prompt: Build GPUI\n".into();
    let bar = ws.composer_action_bar_view();
    assert!(bar.plan_preview_action.visible);
    assert!(!bar.plan_preview_action.disabled);
    assert_eq!(bar.plan_preview_action.label, "Preview multi-thread plan");

    let outcome = ws.trigger_preview_multi_thread_plan(10_000);
    let ComposerPlanTriggerOutcome::Navigate(nav) = outcome else {
        panic!("expected Navigate outcome, got {outcome:?}");
    };
    assert!(nav.route_path.starts_with("/execution-plans?"));
    assert!(!nav.route_path.contains("Build GPUI"));
    assert!(matches!(ws.active_route, WorkspaceRoute::ExecutionPlans(_)));

    let readiness = ws.readiness_bar();
    assert!(readiness.local_preview_only);
    assert!(readiness.local_preview_banner.is_some());
    assert!(!readiness.can_prepare);

    // 3. Native Rust server config enables executionPlansV1/executionRunsV1 + commissioning status.
    let mut custom_theme = default_dark_theme();
    custom_theme.id = "atlas-midnight".into();
    custom_theme.label = "Atlas Midnight".into();
    let cfg: ServerConfig = serde_json::from_value(json!({
        "environment": {
            "environmentId": "atlas",
            "label": "Atlas",
            "platform": { "os": "linux", "arch": "x64" },
            "serverVersion": "0.1.14",
            "capabilities": { "repositoryIdentity": true }
        },
        "auth": {
            "policy": "remote-reachable",
            "bootstrapMethods": ["one-time-token"],
            "sessionMethods": ["bearer-access-token"],
            "sessionCookieName": "t3_session"
        },
        "cwd": "/srv/fixture/canix/projects/owned/canicode",
        "keybindingsConfigPath": "/tmp/keybindings.json",
        "keybindings": [],
        "issues": [],
        "providers": [],
        "availableEditors": [],
        "observability": {},
        "settings": {},
        "executionPlansV1": true,
        "executionRunsV1": true,
        "environmentThemes": [custom_theme]
    }))
    .unwrap();
    let report: PolicyCommissioningReport = serde_json::from_value(json!({
        "policyPackId": "canix-strict",
        "enabled": true,
        "commissioned": true,
        "routingMode": "strict",
        "modelSlugMismatches": [],
        "readOnlyProfile": {
            "available": true,
            "model": "openai-codex/gpt-6.3-astra",
            "efforts": ["high", "xhigh"],
            "reason": null
        },
        "scopedProfile": {
            "available": true,
            "model": "antigravity/gemini-4-neon",
            "efforts": ["high", "xhigh"],
            "reason": null
        }
    }))
    .unwrap();
    ws.apply_server_config(&cfg, Some(report));
    assert!(ws.capabilities.execution_plans_v1);
    assert!(ws.capabilities.execution_runs_v1);
    assert!(ws.studio.run_drawer.is_supported());
    assert!(ws.select_theme_by_id("atlas-midnight"));
    let banner = ws.commissioning_banner();
    assert!(banner.visible);
    assert!(banner.commissioned);
    assert!(banner.read_only);

    // 4. Shortcuts + /loop + Ghostty VT terminal runtime.
    ws.composer_text = "/loop 3".into();
    assert_eq!(
        ws.submit_composer(),
        ComposerSubmitOutcome::LoopCommand(LoopSlashCommand::Runs { runs: 3 })
    );
    assert!(ws.loop_state.armed);
    assert_eq!(ws.loop_state.remaining, Some(2));
    assert!(ws.thread_panels_view().loop_banner.is_some());

    ws.terminal_focused = true;
    assert_eq!(
        ws.handle_shortcut(true, true, false, "n"),
        WorkspaceShortcutAction::None
    );
    ws.terminal_focused = false;
    assert_eq!(
        ws.handle_shortcut(true, true, false, "n"),
        WorkspaceShortcutAction::NewLocalThread
    );

    let mut vt = NativeRuntime.spawn_vt(80, 24).expect("spawn ghostty vt");
    // Replay suppression: reset_and_write must not emit DA1 replies.
    vt.reset_and_write(b"\x1b[c").unwrap();
    assert!(vt.take_replies().is_empty());
    // Live write: DA1 query emits live reply and text renders into snapshot.
    let replies = ws
        .feed_terminal_bytes(vt.as_mut(), b"canicode-gpui-vt\x1b[c")
        .unwrap();
    assert!(!replies.is_empty());
    assert!(
        ws.terminal_lines
            .iter()
            .any(|line| line.contains("canicode-gpui-vt"))
    );
}

#[tokio::test]
async fn migrated_catalog_and_thread14_tauri_draft_export_round_trip() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("canicode-home");
    fs::create_dir_all(&home).unwrap();
    fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();

    // 1. Pre-GUI --version works cleanly.
    let ver = run_pre_gui_cli([OsString::from("canicode-desktop"), OsString::from("--version")])
        .expect("version cli");
    assert!(ver.handled);

    // 2. Import a migrated v1 bearer connection catalog via run_pre_gui_cli (before GUI init).
    let import_json = tmp.path().join("catalog-import.json");
    let catalog_doc = json!({
        "schemaVersion": 1,
        "targets": [
            {
                "_tag": "BearerConnectionTarget",
                "connectionId": "conn-atlas",
                "environmentId": "atlas",
                "label": "Atlas Bridge"
            }
        ],
        "profiles": [
            {
                "_tag": "BearerConnectionProfile",
                "connectionId": "conn-atlas",
                "environmentId": "atlas",
                "label": "Atlas Bridge",
                "httpBaseUrl": "https://server.vpn.example.org",
                "wsBaseUrl": "wss://server.vpn.example.org"
            }
        ],
        "credentials": [
            {
                "connectionId": "conn-atlas",
                "credential": {
                    "_tag": "BearerConnectionCredential",
                    "token": "test-migrated-token"
                }
            }
        ],
        "remoteDpopTokens": [],
        "disabledEnvironmentIds": []
    });
    fs::write(&import_json, serde_json::to_vec(&catalog_doc).unwrap()).unwrap();
    fs::set_permissions(&import_json, fs::Permissions::from_mode(0o600)).unwrap();
    let outcome = run_pre_gui_cli([
        OsString::from("canicode-desktop"),
        OsString::from("--import-connections"),
        import_json.as_os_str().to_os_string(),
        OsString::from("--base-dir"),
        home.as_os_str().to_os_string(),
    ])
    .expect("catalog import");
    assert!(outcome.handled);

    let host = DesktopHost::new(home.clone());
    let connections = host.connections().await.expect("read connections");
    assert!(connections.banner.is_none());
    let targets = targets_from_catalog(connections.catalog.as_ref().expect("catalog present"));
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0].origin, "https://server.vpn.example.org");

    // 3. Import exact Thread 14 exported Tauri draft artifact (legacy recovery row)
    //    plus a second export containing a scoped projectable thread draft.
    let state_dir = tmp.path().join("state-canicode");
    fs::create_dir_all(&state_dir).unwrap();
    fs::set_permissions(&state_dir, fs::Permissions::from_mode(0o700)).unwrap();
    let cache = ClientCache::open_in(home.clone(), state_dir)
        .await
        .expect("open WAL cache");

    let thread14_export_path = tmp.path().join("thread14-tauri-draft-export.v1.json");
    let thread14_raw = r#"{"connectionRuntime":null,"draftCount":1,"drafts":[{"draft":{"attachments":[],"prompt":"recover"},"draftThread":null,"threadKey":"old"}],"exportedAtIso":"2026-12-27T12:17:22.875Z","schemaVersion":1,"sha256":"a96e7ccb1fd55ce581b2dfbb506b5bbca8d9d60641d8f1564f8b1150cc2c6d5e","sourceProfileId":"84e6b8dac9bd9493e4ad7e43a09ad61a6602b3e2864a482a7b1b17d608ad5e88"}"#;
    fs::write(&thread14_export_path, thread14_raw).unwrap();
    fs::set_permissions(&thread14_export_path, fs::Permissions::from_mode(0o600)).unwrap();

    let first = tauri_import::import_file(&cache, thread14_export_path.clone())
        .await
        .expect("import Thread 14 export");
    assert!(matches!(
        first,
        Import::Imported {
            drafts: 1,
            recovery_only: 1
        }
    ));
    // Re-importing the exact same export is idempotent.
    let repeat = tauri_import::import_file(&cache, thread14_export_path)
        .await
        .expect("idempotent re-import");
    assert!(matches!(repeat, Import::AlreadyImported));

    // Scoped thread draft export -> hydrates directly into ComposerDraftSyncEngine.
    let scoped_export_path = tmp.path().join("scoped-tauri-draft-export.v1.json");
    let mut scoped_doc = json!({
        "schemaVersion": 1,
        "exportedAtIso": "2026-12-28T12:00:00.000Z",
        "sourceProfileId": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "draftCount": 1,
        "drafts": [
            {
                "threadKey": "atlas:thread-42",
                "draftThread": null,
                "draft": {
                    "prompt": "Migrated from Tauri desktop",
                    "attachments": [],
                    "syncOriginClientId": "tauri-legacy",
                    "syncUpdatedAtMs": 1735387200000u64
                }
            }
        ],
        "connectionRuntime": null
    });
    let scoped_sha = canonical_export_sha256(scoped_doc.clone());
    scoped_doc["sha256"] = json!(scoped_sha);
    fs::write(&scoped_export_path, serde_json::to_vec(&scoped_doc).unwrap()).unwrap();
    fs::set_permissions(&scoped_export_path, fs::Permissions::from_mode(0o600)).unwrap();

    let second = tauri_import::import_file(&cache, scoped_export_path)
        .await
        .expect("import scoped export");
    assert!(matches!(
        second,
        Import::Imported {
            drafts: 1,
            recovery_only: 0
        }
    ));

    // Hydrate into ComposerDraftSyncEngine and verify both migrated draft and recovery rows!
    let mut engine = ComposerDraftSyncEngine::new("gpui-desktop-test").unwrap();
    let atlas_env = EnvironmentId::new("atlas").unwrap();
    engine
        .hydrate_from_cache(&atlas_env, &cache, 1_735_387_201_000)
        .await
        .expect("hydrate migrated draft");
    let key = canicode_protocol::composer_draft::SyncedComposerDraftKey::existing_thread(
        &atlas_env,
        &ThreadId::new("thread-42").unwrap(),
    )
    .unwrap();
    let migrated = engine.get_record(&atlas_env, &key).expect("migrated scoped draft present");
    assert_eq!(migrated.payload.as_ref().unwrap().prompt, "Migrated from Tauri desktop");

    let recovery = tauri_import::recovery_rows(&cache)
        .await
        .expect("read recovery rows");
    assert!(recovery.iter().any(|row| {
        row["threadKey"] == "old" && row["draft"]["prompt"] == "recover"
    }));

    let model = default_workspace_model(&connections, None, &first, &recovery);
    assert_eq!(model.migrated_draft_count, 1);
    assert!(model.recovery_draft_count >= 1);

    cache.close().await.expect("flush & close WAL cache");
}
