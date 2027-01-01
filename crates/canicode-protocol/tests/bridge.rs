use std::fs;
use std::path::PathBuf;

use canicode_protocol::android_share::{
    ANDROID_SHARE_DEFAULT_SESSION_DURATION_SECONDS, AndroidShareAdvertisedState,
    AndroidSharePolicy, AndroidShareSanitizedReason, DeviceToolCancelWaitInput,
    DeviceToolCancelWaitResult, DeviceToolWaitInput, DeviceToolWaitResult,
};
use canicode_protocol::auth::{
    AuthBrowserSessionRequest, AuthCreatePairingCredentialInput, AuthEnvironmentScope,
    AuthMcpApprovalDecisionRequest, AuthSessionState, AuthTokenExchangeRequest,
    EnvironmentAuthorizationError, ManagedPolicyDocument, RelayDpopAccessTokenRequest,
};
use canicode_protocol::composer_draft::{
    ComposerDraftSyncError, SyncedComposerDraftRecord, compare_composer_draft_records,
};
use canicode_protocol::environment::{
    EnvironmentConnectReachability, EnvironmentHttpCommonError, ExecutionEnvironmentDescriptor,
    ROUTE_AUTH_PAIRING_TOKEN, ROUTE_AUTH_WEBSOCKET_TICKET_FOR, ROUTE_ENVIRONMENT_DESCRIPTOR,
    ROUTE_OAUTH_TOKEN, ROUTE_PAIR, ROUTE_PAIRING_FRAGMENT, ROUTE_RELAY_DPOP_TOKEN, ROUTE_WEBSOCKET,
    ServerInstallation, WEBSOCKET_FRAMING,
};
use canicode_protocol::execution_plans::{
    BudgetConfig, ExecutionPlanStaleResolutionError, ExecutionPlansCheckInput,
    ExecutionPlansCheckResult, ExecutionPlansCommissioningInput, ExecutionPlansCommissioningResult,
    ExecutionPlansContextInput, ExecutionPlansContextResult, ExecutionPlansDeleteInput,
    ExecutionPlansDeleteResult, ExecutionPlansGetInput, ExecutionPlansGetResult,
    ExecutionPlansListInput, ExecutionPlansListResult, ExecutionPlansPrepareInput,
    ExecutionPlansPrepareResult, ExecutionPlansSetDefaultsInput, ExecutionPlansSetDefaultsResult,
};
use canicode_protocol::orchestration::{
    OrchestrationV2ClientCommand, OrchestrationV2PaperclipPolicy, OrchestrationV2ShellStreamItem,
    OrchestrationV2ThreadHistoryPage, OrchestrationV2ThreadStreamItem,
    PaperclipAdmissionReceiptInput, PaperclipRunDrainStateInput,
};
use canicode_protocol::primitives::{OptionalNullable, PortNumber};
use canicode_protocol::rpc::{
    AssetCreateUrlResult, AttachmentCreateUploadUrlResult, BASELINE_V0_1_14_WS_METHODS,
    EXECUTION_PLANS_WS_METHODS, RpcFromClient, RpcFromServer, ServerLifecycleStreamEvent,
    TERMINAL_BRACKETED_PASTE_END, TERMINAL_BRACKETED_PASTE_START, TERMINAL_WRITE_MAX_LENGTH,
    TerminalAttachStreamEvent, TerminalOpenInput, TerminalResizeInput, TerminalWriteInput,
};
use canicode_protocol::wire::{
    PROTOCOL_HEADER, PROTOCOL_QUERY_PARAM, PROTOCOL_VERSION, PROTOCOL_VERSION_TEXT,
};
use serde_json::Value;

fn load_bridge_fixture(rel: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/bridge")
        .join(rel);
    let raw = fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("failed to read fixture {}: {e}", path.display()));
    serde_json::from_str(&raw)
        .unwrap_or_else(|e| panic!("invalid JSON in {}: {e}", path.display()))
}

#[test]
fn contract_snapshot_v0_1_14_baseline_matches_wire_and_rpc_constants() {
    let snap = load_bridge_fixture("contract-snapshot.v0.1.14.json");
    assert_eq!(snap["tag"], "v0.1.14");
    assert_eq!(
        snap["protocol"]["ORCHESTRATION_PROTOCOL_VERSION"].as_u64(),
        Some(PROTOCOL_VERSION)
    );
    assert_eq!(
        snap["protocol"]["ORCHESTRATION_PROTOCOL_VERSION_TEXT"].as_str(),
        Some(format!("\"{PROTOCOL_VERSION_TEXT}\"").as_str())
    );
    assert_eq!(
        snap["protocol"]["ORCHESTRATION_PROTOCOL_QUERY_PARAM"].as_str(),
        Some(format!("\"{PROTOCOL_QUERY_PARAM}\"").as_str())
    );
    assert_eq!(
        snap["protocol"]["ORCHESTRATION_PROTOCOL_HEADER"].as_str(),
        Some(format!("\"{PROTOCOL_HEADER}\"").as_str())
    );

    assert_eq!(
        snap["constants"]["TERMINAL_WRITE_MAX_LENGTH"].as_u64(),
        Some(TERMINAL_WRITE_MAX_LENGTH as u64)
    );
    assert_eq!(
        serde_json::from_str::<String>(
            snap["constants"]["TERMINAL_BRACKETED_PASTE_START"]
                .as_str()
                .unwrap()
        )
        .unwrap(),
        TERMINAL_BRACKETED_PASTE_START
    );
    assert_eq!(
        serde_json::from_str::<String>(
            snap["constants"]["TERMINAL_BRACKETED_PASTE_END"]
                .as_str()
                .unwrap()
        )
        .unwrap(),
        TERMINAL_BRACKETED_PASTE_END
    );

    // Every baseline method in contract-snapshot.v0.1.14.json is preserved in BASELINE_V0_1_14_WS_METHODS.
    let methods = snap["methods"].as_object().unwrap();
    assert_eq!(methods.len(), BASELINE_V0_1_14_WS_METHODS.len());
    for entry in methods.values() {
        let method = entry["method"].as_str().unwrap();
        assert!(
            BASELINE_V0_1_14_WS_METHODS.contains(&method),
            "missing baseline method {method}"
        );
    }

    // Frozen baseline endpoints match route constants verbatim.
    let endpoints = snap["endpoints"].as_object().unwrap();
    assert_eq!(endpoints["pair"], ROUTE_PAIR);
    assert_eq!(endpoints["pairingFragment"], ROUTE_PAIRING_FRAGMENT);
    assert_eq!(endpoints["websocket"], ROUTE_WEBSOCKET);
    assert_eq!(endpoints["websocketFraming"], WEBSOCKET_FRAMING);
    assert_eq!(endpoints["descriptor"]["path"], ROUTE_ENVIRONMENT_DESCRIPTOR);
    assert_eq!(
        endpoints["websocketTicketFor"]["path"],
        ROUTE_AUTH_WEBSOCKET_TICKET_FOR
    );
    assert_eq!(
        endpoints["pairingCredential"]["path"],
        ROUTE_AUTH_PAIRING_TOKEN
    );
    assert_eq!(endpoints["token"]["path"], ROUTE_OAUTH_TOKEN);
    assert_eq!(
        endpoints["relayDpopToken"]["path"],
        ROUTE_RELAY_DPOP_TOKEN
    );

    // All 8 executionPlans.* methods including commissioning are exported.
    assert_eq!(EXECUTION_PLANS_WS_METHODS.len(), 8);
    assert!(EXECUTION_PLANS_WS_METHODS.contains(&"executionPlans.commissioning"));
}

#[test]
fn environment_positive_defaults_forward_compat_and_extensibility() {
    let fixture = load_bridge_fixture("positive/environment.json");

    // Legacy descriptor defaults repositoryIdentity=false, drops unknown machine/serverInstallation,
    // and preserves extensible persisted fields across round-trips.
    let legacy: ExecutionEnvironmentDescriptor =
        serde_json::from_value(fixture["legacyMinimal"].clone()).unwrap();
    assert!(!legacy.capabilities.repository_identity);
    assert_eq!(legacy.platform.machine, None);
    assert_eq!(legacy.capabilities.server_installation, None);
    assert_eq!(
        legacy.capabilities.extra.get("futureExperimentalFlag"),
        Some(&Value::Bool(true))
    );
    assert!(legacy.extra.contains_key("futureTopLevelExt"));
    let reencoded = serde_json::to_value(&legacy).unwrap();
    assert!(reencoded["platform"].get("machine").is_none());
    assert!(reencoded["capabilities"].get("serverInstallation").is_none());
    assert_eq!(reencoded["capabilities"]["futureExperimentalFlag"], true);
    assert_eq!(reencoded["futureTopLevelExt"]["note"], "preserved");

    // t3-launcher paths keep leading/trailing spaces verbatim.
    let launcher: ExecutionEnvironmentDescriptor =
        serde_json::from_value(fixture["t3LauncherUntrimmed"].clone()).unwrap();
    match &launcher.capabilities.server_installation {
        Some(ServerInstallation::T3Launcher { launcher, base_dir }) => {
            assert_eq!(launcher.as_str(), "/opt/bin/t3 ");
            assert_eq!(base_dir.as_str(), " /data/t3 ");
        }
        other => panic!("expected T3Launcher, got {other:?}"),
    }
    assert_eq!(
        serde_json::to_value(&launcher).unwrap(),
        fixture["t3LauncherUntrimmed"]
    );

    // Tagged HTTP errors & reachability round-trip with exact _tag/status discriminants.
    for raw_err in fixture["httpErrors"].as_array().unwrap() {
        let decoded: EnvironmentHttpCommonError = serde_json::from_value(raw_err.clone()).unwrap();
        assert_eq!(&serde_json::to_value(&decoded).unwrap(), raw_err);
    }
    for raw_reach in fixture["reachability"].as_array().unwrap() {
        let decoded: EnvironmentConnectReachability =
            serde_json::from_value(raw_reach.clone()).unwrap();
        assert_eq!(&serde_json::to_value(&decoded).unwrap(), raw_reach);
    }
}

#[test]
fn auth_and_managed_policy_positive_and_closed_rejections() {
    let pos = load_bridge_fixture("positive/auth.json");
    let neg = load_bridge_fixture("negative/rejections.json");

    let req: AuthBrowserSessionRequest =
        serde_json::from_value(pos["browserSessionRequest"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&req).unwrap(), pos["browserSessionRequest"]);

    let tok: AuthTokenExchangeRequest =
        serde_json::from_value(pos["tokenExchangeRequest"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&tok).unwrap(), pos["tokenExchangeRequest"]);

    let pair: AuthCreatePairingCredentialInput =
        serde_json::from_value(pos["pairingCredentialPeerLink"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&pair).unwrap(), pos["pairingCredentialPeerLink"]);

    let decision: AuthMcpApprovalDecisionRequest =
        serde_json::from_value(pos["mcpApprovalDecision"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&decision).unwrap(), pos["mcpApprovalDecision"]);

    let dpop: RelayDpopAccessTokenRequest =
        serde_json::from_value(pos["relayDpopRequest"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&dpop).unwrap(), pos["relayDpopRequest"]);

    // ForwardCompatibleArray skips unknown future permissions without failing decode.
    let session: AuthSessionState =
        serde_json::from_value(pos["sessionStateWithFuturePermission"].clone()).unwrap();
    assert_eq!(
        session.permissions,
        Some(vec![
            AuthEnvironmentScope::OrchestrationRead,
            AuthEnvironmentScope::SettingsWrite,
        ])
    );

    let auth_err: EnvironmentAuthorizationError =
        serde_json::from_value(pos["authorizationError"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&auth_err).unwrap(), pos["authorizationError"]);

    let policy: ManagedPolicyDocument =
        serde_json::from_value(pos["managedPolicyDocument"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&policy).unwrap(), pos["managedPolicyDocument"]);

    // Closed auth & policy inputs reject unknown fields and invariant violations.
    for case in neg["closedAuthInputsUnknownFields"].as_array().unwrap() {
        let kind = case["kind"].as_str().unwrap();
        let payload = case["payload"].clone();
        let failed = match kind {
            "browserSession" => serde_json::from_value::<AuthBrowserSessionRequest>(payload).is_err(),
            "tokenExchange" => serde_json::from_value::<AuthTokenExchangeRequest>(payload).is_err(),
            "pairingPeerLinkMissingAccess" | "pairingUnknownKey" => {
                serde_json::from_value::<AuthCreatePairingCredentialInput>(payload).is_err()
            }
            "relayDpopUnknownKey" => {
                serde_json::from_value::<RelayDpopAccessTokenRequest>(payload).is_err()
            }
            other => panic!("unexpected auth negative kind {other}"),
        };
        assert!(failed, "expected auth negative case `{kind}` to fail");
    }

    for (idx, bad_policy) in neg["closedManagedPolicyRejections"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
    {
        assert!(
            serde_json::from_value::<ManagedPolicyDocument>(bad_policy.clone()).is_err(),
            "expected managed policy rejection #{idx} to fail"
        );
    }
}

#[test]
fn rpc_terminal_and_asset_url_codecs_enforce_tags_and_ranges() {
    let pos = load_bridge_fixture("positive/rpc.json");
    let neg = load_bridge_fixture("negative/rejections.json");

    for raw in pos["clientFrames"].as_array().unwrap() {
        let frame: RpcFromClient = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(&serde_json::to_value(&frame).unwrap(), raw);
    }
    for raw in pos["serverFrames"].as_array().unwrap() {
        let frame: RpcFromServer = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(&serde_json::to_value(&frame).unwrap(), raw);
    }

    let open: TerminalOpenInput = serde_json::from_value(pos["terminalOpen"].clone()).unwrap();
    assert_eq!(open.worktree_path, OptionalNullable::Null);
    assert_eq!(serde_json::to_value(&open).unwrap(), pos["terminalOpen"]);

    let write_normal: TerminalWriteInput =
        serde_json::from_value(pos["terminalWriteNormal"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&write_normal).unwrap(),
        pos["terminalWriteNormal"]
    );
    let write_abort: TerminalWriteInput =
        serde_json::from_value(pos["terminalWriteAbort"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&write_abort).unwrap(),
        pos["terminalWriteAbort"]
    );

    let resize: TerminalResizeInput = serde_json::from_value(pos["terminalResize"].clone()).unwrap();
    assert_eq!(resize.cols.get(), 1000);
    assert_eq!(resize.rows.get(), 500);

    for raw_ev in pos["terminalAttachEvents"].as_array().unwrap() {
        let ev: TerminalAttachStreamEvent = serde_json::from_value(raw_ev.clone()).unwrap();
        assert_eq!(&serde_json::to_value(&ev).unwrap(), raw_ev);
    }

    let asset: AssetCreateUrlResult = serde_json::from_value(pos["assetUrl"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&asset).unwrap(), pos["assetUrl"]);
    let upload: AttachmentCreateUploadUrlResult =
        serde_json::from_value(pos["uploadUrl"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&upload).unwrap(), pos["uploadUrl"]);

    let lifecycle: ServerLifecycleStreamEvent =
        serde_json::from_value(pos["lifecycleEvent"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&lifecycle).unwrap(),
        pos["lifecycleEvent"]
    );

    // Port range checks.
    assert!(serde_json::from_str::<PortNumber>("0").is_err());
    assert!(serde_json::from_str::<PortNumber>("65536").is_err());
    assert_eq!(serde_json::from_str::<PortNumber>("443").unwrap().get(), 443);

    // Unsafe asset URLs rejected.
    for bad in neg["unsafeAssetUrls"].as_array().unwrap() {
        assert!(serde_json::from_value::<AssetCreateUrlResult>(bad.clone()).is_err());
        let mut bad_upload = bad.clone();
        bad_upload["attachmentId"] = Value::String("att-1".to_owned());
        assert!(serde_json::from_value::<AttachmentCreateUploadUrlResult>(bad_upload).is_err());
    }

    // Terminal range and write-abort invariants rejected.
    let tr = &neg["terminalRangeRejections"];
    assert!(serde_json::from_value::<TerminalResizeInput>(tr["resizeColsZero"].clone()).is_err());
    assert!(
        serde_json::from_value::<TerminalResizeInput>(tr["resizeColsTooLarge"].clone()).is_err()
    );
    assert!(
        serde_json::from_value::<TerminalResizeInput>(tr["resizeRowsTooLarge"].clone()).is_err()
    );
    assert!(
        serde_json::from_value::<TerminalWriteInput>(tr["writeEmptyWithoutAbort"].clone()).is_err()
    );
    assert!(
        serde_json::from_value::<TerminalWriteInput>(tr["writeAbortWithNonEmptyData"].clone())
            .is_err()
    );
}

#[test]
fn orchestration_unknown_events_skipped_items_id_table_and_closed_admission() {
    let pos = load_bridge_fixture("positive/orchestration.json");
    let neg = load_bridge_fixture("negative/rejections.json");

    let items: Vec<OrchestrationV2ThreadStreamItem> =
        serde_json::from_value(pos["threadStreamWithUnknownAndIdTable"].clone()).unwrap();
    assert_eq!(items.len(), 5);
    assert_eq!(items[0], OrchestrationV2ThreadStreamItem::Synchronized);

    // Snapshot expanded ID table BEFORE skipping future turn item `hologram`, applied legacy defaults,
    // coerced legacy ModelSelection `provider`+object `options`, preserved explicit `pinnedAt: null`,
    // and retained extensible `futurePersistedField`.
    match &items[1] {
        OrchestrationV2ThreadStreamItem::Snapshot { projection, .. } => {
            assert_eq!(projection.thread.id.as_str(), "thread-1");
            assert_eq!(projection.thread.settled_override, None);
            assert_eq!(projection.thread.settled_at, None);
            assert_eq!(projection.thread.last_visited_at, None);
            assert_eq!(projection.thread.pinned_at, OptionalNullable::Null);
            assert_eq!(projection.thread.snoozed_until, OptionalNullable::Absent);
            assert_eq!(projection.thread.model_selection.instance_id.as_str(), "codex");
            assert_eq!(
                projection.thread.extra.get("futurePersistedField"),
                Some(&Value::String("keep-me".to_owned()))
            );
            assert_eq!(projection.turn_items.len(), 1);
            assert_eq!(projection.turn_items[0].base.id.as_str(), "item-known");
            assert_eq!(projection.visible_turn_items.len(), 1);
            assert_eq!(
                projection.visible_turn_items[0].item.base.id.as_str(),
                "item-known"
            );
        }
        other => panic!("expected Snapshot, got {other:?}"),
    }

    // Future domain event and future turn-item event decode as decode-only UnknownEvent.
    assert_eq!(
        items[2],
        OrchestrationV2ThreadStreamItem::UnknownEvent {
            sequence: 2,
            event_type: "run.from-a-future-server".to_owned(),
        }
    );
    assert_eq!(
        items[3],
        OrchestrationV2ThreadStreamItem::UnknownEvent {
            sequence: 3,
            event_type: "turn-item.updated".to_owned(),
        }
    );
    assert!(serde_json::to_string(&items[2]).is_err());

    // Known event decodes intact.
    assert!(matches!(
        &items[4],
        OrchestrationV2ThreadStreamItem::Event { sequence: 4, event }
            if event.event_type == "provider-session.detached"
    ));

    // History page expands ID table and skips future turn items.
    let page: OrchestrationV2ThreadHistoryPage =
        serde_json::from_value(pos["historyPageWithIdTable"].clone()).unwrap();
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].item.base.id.as_str(), "item-known");
    assert_eq!(page.items[0].source_thread_id.as_str(), "thread-1");

    // Shell stream snapshot applies legacy empty-vec defaults on thread shell.
    let shell: OrchestrationV2ShellStreamItem =
        serde_json::from_value(pos["shellStreamSnapshot"].clone()).unwrap();
    match shell {
        OrchestrationV2ShellStreamItem::Snapshot { snapshot, .. } => {
            assert!(snapshot.threads[0].pending_background_tasks.is_empty());
            assert!(snapshot.threads[0].provider_instance_history.is_empty());
        }
        other => panic!("expected shell snapshot, got {other:?}"),
    }

    // Broken known domain event and broken known turn-item event MUST fail.
    for broken in neg["orchestrationBrokenKnownEvents"].as_array().unwrap() {
        assert!(
            serde_json::from_value::<OrchestrationV2ThreadStreamItem>(broken.clone()).is_err(),
            "expected broken known event to fail"
        );
    }

    // Client command accepted; server-internal command rejected.
    let cmd: OrchestrationV2ClientCommand =
        serde_json::from_value(pos["clientRollbackCommand"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&cmd).unwrap(), pos["clientRollbackCommand"]);
    assert!(
        serde_json::from_value::<OrchestrationV2ClientCommand>(
            neg["serverInternalCommandRejected"].clone()
        )
        .is_err()
    );

    // Closed Paperclip admission inputs accept valid and reject excess fields/missing fields.
    let _: PaperclipAdmissionReceiptInput =
        serde_json::from_value(pos["paperclipAdmissionStart"].clone()).unwrap();
    let _: PaperclipAdmissionReceiptInput =
        serde_json::from_value(pos["paperclipAdmissionSend"].clone()).unwrap();
    for bad in neg["closedAdmissionRejections"].as_array().unwrap() {
        let kind = bad["kind"].as_str().unwrap();
        let payload = bad["payload"].clone();
        let err = match kind {
            "paperclipReceiptUnknownField" | "paperclipReceiptSendMissingThread" => {
                serde_json::from_value::<PaperclipAdmissionReceiptInput>(payload).is_err()
            }
            "paperclipDrainUnknownField" => {
                serde_json::from_value::<PaperclipRunDrainStateInput>(payload).is_err()
            }
            "paperclipPolicyUnknownField" => {
                serde_json::from_value::<OrchestrationV2PaperclipPolicy>(payload).is_err()
            }
            other => panic!("unexpected admission case {other}"),
        };
        assert!(err, "expected admission case `{kind}` to fail");
    }
}

#[test]
fn composer_drafts_preserve_absent_vs_null_extensibility_and_ordering() {
    let pos = load_bridge_fixture("positive/composer_draft.json");
    let neg = load_bridge_fixture("negative/rejections.json");

    let active_new: SyncedComposerDraftRecord =
        serde_json::from_value(pos["activeNewDraftWithExplicitNulls"].clone()).unwrap();
    let payload = active_new.payload.as_ref().unwrap();
    assert_eq!(payload.model_selection, OptionalNullable::Null);
    assert_eq!(payload.interaction_mode, OptionalNullable::Absent);
    assert_eq!(
        payload.new_target.as_ref().unwrap().load_balanced_environment_id,
        OptionalNullable::Null
    );
    // ForwardCompatibleArray kept `mention` and unknown `future-widget` while dropping broken `terminal`.
    assert_eq!(payload.context.as_ref().unwrap().records.len(), 2);
    // Extensible persisted fields survive round-trip; explicit null stays null; absent stays absent.
    let reencoded = serde_json::to_value(&active_new).unwrap();
    assert_eq!(reencoded["futureRecordField"], 123);
    assert_eq!(reencoded["payload"]["futurePayloadField"], "round-trip-me");
    assert_eq!(reencoded["payload"]["modelSelection"], Value::Null);
    assert!(reencoded["payload"].get("interactionMode").is_none());

    let active_thread: SyncedComposerDraftRecord =
        serde_json::from_value(pos["activeThreadDraftOmittedOptionalNullables"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&active_thread).unwrap(),
        pos["activeThreadDraftOmittedOptionalNullables"]
    );

    let tombstone: SyncedComposerDraftRecord =
        serde_json::from_value(pos["tombstoneExecuted"].clone()).unwrap();
    // Tombstone beats active draft at identical timestamp 1000ms.
    assert!(compare_composer_draft_records(&tombstone, &active_new).is_gt());

    // Equal-revision unknown-context float tie matches JavaScript JSON.stringify (`1.0` -> `1` beats `1.1`).
    let mut float_one_json = pos["activeThreadDraftOmittedOptionalNullables"].clone();
    float_one_json["payload"]["context"] = serde_json::json!({
        "version": 1,
        "records": [{
            "version": 1,
            "contextId": "ctx-num",
            "label": "num",
            "kind": "custom-metric",
            "payload": { "x": 1.0 }
        }]
    });
    let mut float_one_point_one_json = float_one_json.clone();
    float_one_point_one_json["payload"]["context"]["records"][0]["payload"]["x"] =
        serde_json::json!(1.1);
    let float_one: SyncedComposerDraftRecord = serde_json::from_value(float_one_json).unwrap();
    let float_one_point_one: SyncedComposerDraftRecord =
        serde_json::from_value(float_one_point_one_json).unwrap();
    assert!(compare_composer_draft_records(&float_one, &float_one_point_one).is_gt());

    let sync_err: ComposerDraftSyncError =
        serde_json::from_value(pos["syncError"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&sync_err).unwrap(), pos["syncError"]);

    for (idx, bad) in neg["composerDraftInvalidRecords"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
    {
        assert!(
            serde_json::from_value::<SyncedComposerDraftRecord>(bad.clone()).is_err(),
            "expected invalid composer draft #{idx} to fail"
        );
    }
}

#[test]
fn android_share_policy_state_and_sanitization_invariants() {
    let pos = load_bridge_fixture("positive/android_share.json");
    let neg = load_bridge_fixture("negative/rejections.json");

    let default_policy: AndroidSharePolicy =
        serde_json::from_value(pos["policyDefaultDuration"].clone()).unwrap();
    assert_eq!(
        default_policy.session_duration_seconds.get(),
        ANDROID_SHARE_DEFAULT_SESSION_DURATION_SECONDS
    );
    let ipv6_policy: AndroidSharePolicy =
        serde_json::from_value(pos["policyIpv6Ula"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&ipv6_policy).unwrap(), pos["policyIpv6Ula"]);

    let advertised: AndroidShareAdvertisedState =
        serde_json::from_value(pos["advertisedStateReserved"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&advertised).unwrap(),
        pos["advertisedStateReserved"]
    );

    let wait_in: DeviceToolWaitInput = serde_json::from_value(pos["waitInput"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&wait_in).unwrap(), pos["waitInput"]);
    let wait_out: DeviceToolWaitResult =
        serde_json::from_value(pos["waitResultReadyToClaim"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&wait_out).unwrap(),
        pos["waitResultReadyToClaim"]
    );
    let cancel_in: DeviceToolCancelWaitInput =
        serde_json::from_value(pos["cancelWaitInput"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&cancel_in).unwrap(), pos["cancelWaitInput"]);
    let cancel_out: DeviceToolCancelWaitResult =
        serde_json::from_value(pos["cancelWaitResult"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&cancel_out).unwrap(),
        pos["cancelWaitResult"]
    );

    for (idx, bad_policy) in neg["closedAndroidSharePolicyRejections"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
    {
        assert!(
            serde_json::from_value::<AndroidSharePolicy>(bad_policy.clone()).is_err(),
            "expected android share policy rejection #{idx} to fail"
        );
    }

    for raw_reason in neg["androidShareUnsanitizedReasons"].as_array().unwrap() {
        assert!(
            serde_json::from_value::<AndroidShareSanitizedReason>(raw_reason.clone()).is_err(),
            "expected unsanitized reason `{raw_reason}` to fail"
        );
    }
}

#[test]
fn all_eight_execution_plans_methods_including_commissioning() {
    let plans = load_bridge_fixture("positive/execution_plans.json");
    let comm = load_bridge_fixture("positive/execution_plans_commissioning.json");
    let neg = load_bridge_fixture("negative/rejections.json");

    // 1. executionPlans.context
    let ctx_in: ExecutionPlansContextInput =
        serde_json::from_value(plans["contextInput"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&ctx_in).unwrap(), plans["contextInput"]);
    let ctx_out: ExecutionPlansContextResult =
        serde_json::from_value(plans["contextResult"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&ctx_out).unwrap(), plans["contextResult"]);

    // 2. executionPlans.list
    let list_in: ExecutionPlansListInput =
        serde_json::from_value(plans["listInput"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&list_in).unwrap(), plans["listInput"]);
    let list_out: ExecutionPlansListResult =
        serde_json::from_value(plans["listResult"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&list_out).unwrap(), plans["listResult"]);

    // 3. executionPlans.get
    let get_in: ExecutionPlansGetInput = serde_json::from_value(plans["getInput"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&get_in).unwrap(), plans["getInput"]);
    let get_out: ExecutionPlansGetResult =
        serde_json::from_value(plans["getResult"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&get_out).unwrap(), plans["getResult"]);

    // 4. executionPlans.check
    let chk_in: ExecutionPlansCheckInput =
        serde_json::from_value(plans["checkInput"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&chk_in).unwrap(), plans["checkInput"]);
    let chk_out: ExecutionPlansCheckResult =
        serde_json::from_value(plans["checkResult"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&chk_out).unwrap(), plans["checkResult"]);

    // 5. executionPlans.prepare
    let prep_in: ExecutionPlansPrepareInput =
        serde_json::from_value(plans["prepareInput"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&prep_in).unwrap(), plans["prepareInput"]);
    let prep_out: ExecutionPlansPrepareResult =
        serde_json::from_value(plans["prepareResult"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&prep_out).unwrap(), plans["prepareResult"]);

    // 6. executionPlans.delete
    let del_in: ExecutionPlansDeleteInput =
        serde_json::from_value(plans["deleteInput"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&del_in).unwrap(), plans["deleteInput"]);
    let del_out: ExecutionPlansDeleteResult =
        serde_json::from_value(plans["deleteResult"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&del_out).unwrap(), plans["deleteResult"]);

    // 7. executionPlans.setDefaults
    let def_in: ExecutionPlansSetDefaultsInput =
        serde_json::from_value(plans["setDefaultsInput"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&def_in).unwrap(),
        plans["setDefaultsInput"]
    );
    let def_out: ExecutionPlansSetDefaultsResult =
        serde_json::from_value(plans["setDefaultsResult"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(&def_out).unwrap(),
        plans["setDefaultsResult"]
    );

    let stale_err: ExecutionPlanStaleResolutionError =
        serde_json::from_value(plans["staleError"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&stale_err).unwrap(), plans["staleError"]);

    // 8. executionPlans.commissioning
    let comm_in: ExecutionPlansCommissioningInput =
        serde_json::from_value(comm["input"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&comm_in).unwrap(), comm["input"]);
    let comm_ok: ExecutionPlansCommissioningResult =
        serde_json::from_value(comm["commissioned"].clone()).unwrap();
    assert!(comm_ok.commissioned);
    assert_eq!(serde_json::to_value(&comm_ok).unwrap(), comm["commissioned"]);
    let comm_diag: ExecutionPlansCommissioningResult =
        serde_json::from_value(comm["uncommissionedDiagnostic"].clone()).unwrap();
    assert!(!comm_diag.commissioned);
    assert_eq!(
        serde_json::to_value(&comm_diag).unwrap(),
        comm["uncommissionedDiagnostic"]
    );

    // Negative rejections for executionPlans.*
    let ep = &neg["executionPlansRejections"];
    assert!(
        serde_json::from_value::<ExecutionPlansPrepareInput>(
            ep["prepareMissingExplicitNullPolicySnapshot"].clone()
        )
        .is_err()
    );
    assert!(
        serde_json::from_value::<ExecutionPlansPrepareInput>(ep["prepareUnknownField"].clone())
            .is_err()
    );
    assert!(
        serde_json::from_value::<ExecutionPlansListInput>(ep["listLimitZero"].clone()).is_err()
    );
    assert!(
        serde_json::from_value::<ExecutionPlansListInput>(ep["listLimitTwentySix"].clone())
            .is_err()
    );
    assert!(
        serde_json::from_value::<ExecutionPlansListInput>(ep["listLimitExplicitNull"].clone())
            .is_err()
    );
    assert!(
        serde_json::from_value::<ExecutionPlansSetDefaultsInput>(
            ep["setDefaultsReservedRole"].clone()
        )
        .is_err()
    );
    assert!(
        serde_json::from_value::<ExecutionPlansSetDefaultsInput>(
            ep["setDefaultsDuplicateRole"].clone()
        )
        .is_err()
    );
    assert!(serde_json::from_value::<BudgetConfig>(ep["budgetWindowBelowCeiling"].clone()).is_err());
    assert!(serde_json::from_value::<BudgetConfig>(ep["budgetFractional"].clone()).is_err());
    assert!(
        serde_json::from_value::<ExecutionPlansCommissioningResult>(
            ep["commissioningMissingExplicitNull"].clone()
        )
        .is_err()
    );
}

#[test]
fn js_semantics_utf16_and_uuid_parity() {
    use canicode_protocol::primitives::{
        CliArgsNonBlankString, DeviceId, TrimmedNonEmptyString, cmp_js_utf16, is_js_whitespace,
        is_valid_uuid, js_trim, js_utf16_len,
    };
    use std::cmp::Ordering;

    // U+0085 (NEL) is NOT ECMAScript whitespace; U+FEFF (BOM) and U+00A0 (NBSP) ARE.
    assert!(!is_js_whitespace('\u{0085}'));
    assert!(is_js_whitespace('\u{FEFF}'));
    assert!(is_js_whitespace('\u{00A0}'));
    assert_eq!(js_trim("\u{0085}"), "\u{0085}");
    assert_eq!(js_trim("\u{FEFF} ok \u{00A0}"), "ok");
    assert_eq!(
        TrimmedNonEmptyString::new("\u{0085}").unwrap().as_str(),
        "\u{0085}"
    );

    // CLI arg trimming preserves one trailing backslash-escaped space.
    assert_eq!(
        CliArgsNonBlankString::new("  --flag\\   ").unwrap().as_str(),
        "--flag\\ "
    );
    assert!(CliArgsNonBlankString::new(" \u{00A0} ").is_err());

    // UTF-16 code unit ordering: U+10000 (\uD800\uDC00) < U+E000 (\uE000), opposite of UTF-8 Ord.
    assert_eq!(cmp_js_utf16("\u{10000}", "\u{E000}"), Ordering::Less);
    assert_eq!(js_utf16_len("🚀"), 2);
    assert!(DeviceId::new("🚀".repeat(128)).is_ok());
    assert!(DeviceId::new("🚀".repeat(129)).is_err());

    // Effect Schema.isUUID parity: nil, max, v1-v8 with RFC variant; versioned rejects others.
    let nil = "00000000-0000-0000-0000-000000000000";
    let max = "ffffffff-ffff-ffff-ffff-ffffffffffff";
    let v4 = "550e8400-e29b-41d4-a716-446655440000";
    let v7 = "01950f4b-8c7a-7abc-8def-0123456789ab";
    assert!(is_valid_uuid(nil, None));
    assert!(is_valid_uuid(max, None));
    assert!(is_valid_uuid(v4, None));
    assert!(is_valid_uuid(v4, Some(4)));
    assert!(is_valid_uuid(v7, Some(7)));
    assert!(!is_valid_uuid(nil, Some(4)));
    assert!(!is_valid_uuid(v7, Some(4)));
    assert!(!is_valid_uuid("550e8400-e29b-91d4-a716-446655440000", None));
    assert!(!is_valid_uuid("550e8400-e29b-41d4-c716-446655440000", None));
}

#[test]
fn android_share_sanitization_and_nullability_parity() {
    use canicode_protocol::android_share::{AndroidSharePolicySummary, is_sanitized_reason};
    use serde_json::json;

    // NBSP-delimited paths/credentials and multi-byte UTF-8 around slashes/backslashes.
    assert!(!is_sanitized_reason("bad\u{00A0}/etc/passwd"));
    assert!(!is_sanitized_reason("bad\u{00A0}~/secret"));
    assert!(!is_sanitized_reason("Bearer\u{00A0}tok123"));
    assert!(is_sanitized_reason("café/tea is fine"));
    assert!(!is_sanitized_reason("café /etc/passwd"));
    assert!(!is_sanitized_reason("café/a/b"));
    assert!(is_sanitized_reason("café/a\u{00A0}b/c"));

    // JS \b word boundaries for URLs and credentials (`_` is a word character).
    assert!(is_sanitized_reason("nothttp://example"));
    assert!(is_sanitized_reason("my_bearer token"));
    assert!(is_sanitized_reason("xwsticket=abc"));
    assert!(!is_sanitized_reason("visit http://example"));
    assert!(!is_sanitized_reason("header bearer token"));
    assert!(!is_sanitized_reason("query wsticket=abc"));

    // IPv6 bracketed & ::ffff: parity.
    assert!(!is_sanitized_reason("peer [::1]:8443/64 unreachable"));
    assert!(!is_sanitized_reason("peer ::ffff:001.002.003.004 blocked"));
    assert!(is_sanitized_reason("marker [::1]notaport ignored"));

    // AndroidSharePolicySummary rejects explicit null sessionDurationSeconds.
    let bad_summary = json!({
        "origin": "https://phone.example.test",
        "projectLabel": "Mobile",
        "model": "Pixel 9",
        "enabled": true,
        "disabledReason": null,
        "sessionDurationSeconds": null
    });
    assert!(serde_json::from_value::<AndroidSharePolicySummary>(bad_summary).is_err());

    // UTF-16 max length check (256 UTF-16 code units = 128 emojis).
    assert!(
        serde_json::from_value::<AndroidShareSanitizedReason>(json!("🚀".repeat(128))).is_ok()
    );
    assert!(
        serde_json::from_value::<AndroidShareSanitizedReason>(json!("🚀".repeat(129))).is_err()
    );
}

#[test]
fn orchestration_paperclip_policy_thread_kind_and_literal_true_parity() {
    use canicode_protocol::orchestration::{
        AppThreadKind, OrchestrationV2AppThread, OrchestrationV2SubscribeShellInput,
        OrchestrationV2TurnItem, PaperclipSandboxPermissions,
    };
    use serde_json::json;

    let valid_policy = json!({
        "rootThreadId": "thread-root-1",
        "projectId": "project-1",
        "projectUpdatedAt": "2026-04-20T00:00:00.000Z",
        "workspaceRoot": "/workspace/example",
        "primary": {
            "instanceId": "ohmypi",
            "model": "openai-codex/gpt-6.3-astra"
        },
        "canDelegate": false,
        "taskSnapshot": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "sandbox": {
            "permissions": "scoped_edit",
            "authId": "550e8400-e29b-41d4-a716-446655440000"
        }
    });
    let decoded: OrchestrationV2PaperclipPolicy =
        serde_json::from_value(valid_policy.clone()).unwrap();
    assert_eq!(
        decoded.sandbox.as_ref().unwrap().permissions,
        PaperclipSandboxPermissions::ScopedEdit
    );
    assert_eq!(serde_json::to_value(&decoded).unwrap(), valid_policy);

    // Reject non-v4 UUID in sandbox.authId and invalid taskSnapshot.
    let mut bad_uuid = valid_policy.clone();
    bad_uuid["sandbox"]["authId"] = json!("01950f4b-8c7a-7abc-8def-0123456789ab");
    assert!(serde_json::from_value::<OrchestrationV2PaperclipPolicy>(bad_uuid).is_err());

    let mut bad_snap = valid_policy.clone();
    bad_snap["taskSnapshot"] = json!("not-a-sha256");
    assert!(serde_json::from_value::<OrchestrationV2PaperclipPolicy>(bad_snap).is_err());

    let mut null_sandbox = valid_policy;
    null_sandbox["sandbox"] = Value::Null;
    assert!(serde_json::from_value::<OrchestrationV2PaperclipPolicy>(null_sandbox).is_err());

    // OrchestrationV2AppThread threadKind literal "autopilot" & non-null optional fields.
    let base_thread = json!({
        "createdBy": "user",
        "creationSource": "web",
        "id": "thread-1",
        "projectId": "project-1",
        "title": "Demo",
        "threadKind": "autopilot",
        "providerInstanceId": "codex",
        "modelSelection": { "instanceId": "codex", "model": "gpt-6-astra" },
        "runtimeMode": "full-access",
        "interactionMode": "default",
        "branch": "main",
        "worktreePath": null,
        "activeProviderThreadId": null,
        "lineage": {
            "parentThreadId": null,
            "relationshipToParent": null,
            "rootThreadId": "thread-1"
        },
        "forkedFrom": null,
        "createdAt": "2026-04-20T00:00:00.000Z",
        "updatedAt": "2026-04-20T00:00:00.000Z",
        "archivedAt": null,
        "deletedAt": null
    });
    let thread: OrchestrationV2AppThread = serde_json::from_value(base_thread.clone()).unwrap();
    assert_eq!(thread.thread_kind, Some(AppThreadKind::Autopilot));

    let mut bad_kind = base_thread.clone();
    bad_kind["threadKind"] = json!("manual");
    assert!(serde_json::from_value::<OrchestrationV2AppThread>(bad_kind).is_err());

    let mut null_kind = base_thread.clone();
    null_kind["threadKind"] = Value::Null;
    assert!(serde_json::from_value::<OrchestrationV2AppThread>(null_kind).is_err());

    let mut bad_adopted = base_thread;
    bad_adopted["linkOrigin"] = json!({ "sessionId": "s1", "label": "Link", "adopted": false });
    assert!(serde_json::from_value::<OrchestrationV2AppThread>(bad_adopted).is_err());

    // Literal true markers reject false and null.
    assert!(
        serde_json::from_value::<OrchestrationV2SubscribeShellInput>(json!({
            "httpSnapshotFallback": true
        }))
        .is_ok()
    );
    assert!(
        serde_json::from_value::<OrchestrationV2SubscribeShellInput>(json!({
            "httpSnapshotFallback": false
        }))
        .is_err()
    );

    // TurnItem compaction.driver and dynamic_tool.toolName validate their types.
    let bad_compaction = json!({
        "id": "item-1",
        "type": "compaction",
        "threadId": "thread-1",
        "runId": null,
        "nodeId": null,
        "providerThreadId": null,
        "providerTurnId": null,
        "nativeItemRef": null,
        "parentItemId": null,
        "ordinal": 1,
        "status": "completed",
        "title": null,
        "startedAt": null,
        "completedAt": null,
        "updatedAt": "2026-04-20T00:00:00.000Z",
        "driver": 123
    });
    assert!(serde_json::from_value::<OrchestrationV2TurnItem>(bad_compaction).is_err());
}

#[test]
fn auth_rpc_and_environment_strict_optional_parity() {
    use canicode_protocol::auth::{ManagedPolicySummary, ManagedUpdatesPolicy};
    use canicode_protocol::environment::EnvironmentCloudLinkStateResult;
    use canicode_protocol::rpc::{TerminalSessionSnapshot, TerminalSummary};
    use serde_json::json;

    // ManagedUpdatesPolicy.feedUrl matches /^https:\/\/[^\s/]+/i (allows spaces in path, rejects BOM after https://).
    assert!(
        serde_json::from_value::<ManagedUpdatesPolicy>(json!({
            "mode": "auto",
            "feedUrl": "https://updates.example.test/my feed"
        }))
        .is_ok()
    );
    assert!(
        serde_json::from_value::<ManagedUpdatesPolicy>(json!({
            "mode": "auto",
            "feedUrl": "https://\u{FEFF}updates.example.test"
        }))
        .is_err()
    );

    // ManagedPolicySummary rejects explicit null limits.
    assert!(
        serde_json::from_value::<ManagedPolicySummary>(json!({
            "organization": "Example Corp",
            "lockedSettings": [],
            "limits": null
        }))
        .is_err()
    );

    // TerminalSummary validates non-empty fields, UTF-16 label length, and non-null optional fields.
    let valid_summary = json!({
        "threadId": "t1",
        "terminalId": "term-1",
        "cwd": "/tmp",
        "worktreePath": null,
        "status": "running",
        "pid": 42,
        "exitCode": null,
        "exitSignal": null,
        "hasRunningSubprocess": false,
        "label": "bash",
        "updatedAt": "2026-04-20T00:00:00.000Z"
    });
    assert!(serde_json::from_value::<TerminalSummary>(valid_summary.clone()).is_ok());
    let mut empty_cwd = valid_summary.clone();
    empty_cwd["cwd"] = json!("");
    assert!(serde_json::from_value::<TerminalSummary>(empty_cwd).is_err());
    let mut null_env = valid_summary;
    null_env["workspaceEnvironment"] = Value::Null;
    assert!(serde_json::from_value::<TerminalSummary>(null_env).is_err());

    // TerminalSessionSnapshot rejects explicit null for optional fields.
    assert!(
        serde_json::from_value::<TerminalSessionSnapshot>(json!({
            "threadId": "t1",
            "terminalId": "term-1",
            "cwd": "/tmp",
            "worktreePath": null,
            "status": "running",
            "pid": 42,
            "history": "",
            "exitCode": null,
            "exitSignal": null,
            "label": "bash",
            "updatedAt": "2026-04-20T00:00:00.000Z",
            "error": null
        }))
        .is_err()
    );

    // EnvironmentCloudLinkStateResult rejects explicit null optional fields.
    assert!(
        serde_json::from_value::<EnvironmentCloudLinkStateResult>(json!({
            "linked": true,
            "cloudUserId": "u1",
            "relayUrl": "https://relay.example.test",
            "relayIssuer": "https://issuer.example.test",
            "publishAgentActivity": false,
            "reachability": null
        }))
        .is_err()
    );
}
