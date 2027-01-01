//! Immutable protocol evidence. No server, subprocess, network or snapshot-update path.
use canicode_protocol::{
    android_share::*, auth::*, composer_draft::*, environment::*, execution_plans::*,
    orchestration::*, rpc::*, wire::*,
};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

macro_rules! fixture {
    ($path:literal, $digest:literal) => {{
        let bytes = include_bytes!(concat!(
            "../../canicode-protocol/tests/fixtures/bridge/",
            $path,
            ".json"
        ));
        assert_eq!(
            hex::encode(Sha256::digest(bytes)),
            $digest,
            "bridge fixture changed: {}",
            $path
        );
        serde_json::from_slice::<Value>(bytes).unwrap()
    }};
}

fn decode<T: DeserializeOwned>(v: &Value) -> T {
    serde_json::from_value(v.clone())
        .unwrap_or_else(|_| panic!("could not replay {}", std::any::type_name::<T>()))
}

fn exact<T: DeserializeOwned + Serialize>(v: &Value) {
    let encoded = serde_json::to_value(decode::<T>(v)).unwrap();
    assert!(
        &encoded == v,
        "changed wire data: {}",
        std::any::type_name::<T>()
    );
}

fn rejected<T: DeserializeOwned>(v: &Value) {
    assert!(
        serde_json::from_value::<T>(v.clone()).is_err(),
        "accepted forbidden {}",
        std::any::type_name::<T>()
    );
}

#[test]
fn baseline_and_negotiation() {
    let snap = fixture!(
        "contract-snapshot.v0.1.14",
        "54065ffe880c246666b596cedaa623edb7bdecae12e93dd9046b7a024b64c4a8"
    );
    let inventory: Value = serde_json::from_str(include_str!(
        "../../../docs/migration/p1-contract-inventory.json"
    ))
    .unwrap();
    let baseline = &inventory["protocol"]["mobileContractBaseline"];
    assert_eq!(snap["tag"], baseline["tag"]);
    assert_eq!(snap["baselineCommit"], baseline["commit"]);
    assert_eq!(
        snap["protocol"]["ORCHESTRATION_PROTOCOL_VERSION"],
        PROTOCOL_VERSION
    );
    for (field, expected) in [
        ("ORCHESTRATION_PROTOCOL_HEADER", PROTOCOL_HEADER),
        ("ORCHESTRATION_PROTOCOL_QUERY_PARAM", PROTOCOL_QUERY_PARAM),
        ("ORCHESTRATION_PROTOCOL_VERSION_TEXT", PROTOCOL_VERSION_TEXT),
    ] {
        assert_eq!(snap["protocol"][field], json!(expected).to_string());
    }
    let caps =
        ClientCapabilities::from_query_param("settingsSecretReferences,httpUsageLimitSources");
    assert_eq!(caps, ClientCapabilities::all());
    assert_eq!(
        caps.to_query_param(),
        inventory["protocol"]["clientCapabilities"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect::<Vec<_>>()
            .join(",")
    );
    let methods = snap["methods"].as_object().unwrap();
    assert_eq!(methods.len(), BASELINE_V0_1_14_WS_METHODS.len());
    for tag in BASELINE_V0_1_14_WS_METHODS {
        assert!(
            methods.values().any(|entry| entry["method"] == tag),
            "missing {tag}"
        );
    }
}

#[test]
fn rpc_envelopes_and_ordered_terminal_stream() {
    let f = fixture!(
        "positive/rpc",
        "80163ded281b32befcc786cc9d556483378bab89253923b4e9b000ffc62e0bda"
    );
    exact::<Vec<RpcFromClient>>(&f["clientFrames"]);
    exact::<Vec<RpcFromServer>>(&f["serverFrames"]);
    exact::<TerminalOpenInput>(&f["terminalOpen"]);
    exact::<TerminalWriteInput>(&f["terminalWriteNormal"]);
    exact::<TerminalWriteInput>(&f["terminalWriteAbort"]);
    exact::<TerminalResizeInput>(&f["terminalResize"]);
    exact::<Vec<TerminalAttachStreamEvent>>(&f["terminalAttachEvents"]);
    exact::<AssetCreateUrlResult>(&f["assetUrl"]);
    exact::<AttachmentCreateUploadUrlResult>(&f["uploadUrl"]);
    exact::<ServerLifecycleStreamEvent>(&f["lifecycleEvent"]);
}

#[test]
fn descriptor_auth_and_http_errors() {
    let f = fixture!(
        "positive/environment",
        "b24f5cde3f64bc5dd8db01dc155dd0330c82a38fe39c51a3f3eb92376112f112"
    );
    let legacy: ExecutionEnvironmentDescriptor = decode(&f["legacyMinimal"]);
    assert!(legacy.platform.machine.is_none() && legacy.capabilities.server_installation.is_none());
    assert!(!legacy.capabilities.repository_identity);
    let encoded = serde_json::to_value(legacy).unwrap();
    assert_eq!(
        encoded["futureTopLevelExt"],
        f["legacyMinimal"]["futureTopLevelExt"]
    );
    assert_eq!(encoded["capabilities"]["futureExperimentalFlag"], true);
    exact::<ExecutionEnvironmentDescriptor>(&f["t3LauncherUntrimmed"]);
    exact::<Vec<EnvironmentHttpCommonError>>(&f["httpErrors"]);
    exact::<Vec<EnvironmentConnectReachability>>(&f["reachability"]);
    let a = fixture!(
        "positive/auth",
        "bca16177d84188f1775ba4f2e472d9291e92792b20e8897c78c85a0adf62ed97"
    );
    exact::<AuthBrowserSessionRequest>(&a["browserSessionRequest"]);
    exact::<AuthTokenExchangeRequest>(&a["tokenExchangeRequest"]);
    exact::<AuthCreatePairingCredentialInput>(&a["pairingCredentialPeerLink"]);
    exact::<AuthMcpApprovalDecisionRequest>(&a["mcpApprovalDecision"]);
    exact::<RelayDpopAccessTokenRequest>(&a["relayDpopRequest"]);
    exact::<EnvironmentAuthorizationError>(&a["authorizationError"]);
    exact::<ManagedPolicyDocument>(&a["managedPolicyDocument"]);
    let state: AuthSessionState = decode(&a["sessionStateWithFuturePermission"]);
    assert_eq!(
        serde_json::to_value(state).unwrap()["permissions"],
        json!(["orchestration:read", "settings:write"])
    );
}

#[test]
fn event_replay_preserves_cursor_and_unknown_event_positions() {
    let f = fixture!(
        "positive/orchestration",
        "3aa6dc18bf5c44ea09e22403c12d17fcff30415563645ccb942e59d2992dc727"
    );
    use OrchestrationV2ThreadStreamItem as Item;
    let events: Vec<Item> = decode(&f["threadStreamWithUnknownAndIdTable"]);
    let [
        Item::Synchronized,
        Item::Snapshot { projection, .. },
        Item::UnknownEvent {
            sequence: 2,
            event_type: first,
        },
        Item::UnknownEvent {
            sequence: 3,
            event_type: second,
        },
        Item::Event { sequence: 4, event },
    ] = events.as_slice()
    else {
        panic!("changed stream order or cursor")
    };
    assert_eq!(first, "run.from-a-future-server");
    assert_eq!(second, "turn-item.updated");
    assert_eq!(event.event_type, "provider-session.detached");
    assert_eq!(projection.turn_items.len(), 1);
    let history: OrchestrationV2ThreadHistoryPage = decode(&f["historyPageWithIdTable"]);
    assert_eq!(history.items.len(), 1);
    assert_eq!(history.items[0].item.base.id.as_str(), "item-known");
    assert_eq!(
        projection.turn_items[0].base.id,
        history.items[0].item.base.id
    );
    assert_eq!(projection.thread.id, history.items[0].source_thread_id);
    let OrchestrationV2ShellStreamItem::Snapshot { snapshot, .. } =
        decode(&f["shellStreamSnapshot"])
    else {
        panic!("missing snapshot")
    };
    assert!(snapshot.threads[0].pending_background_tasks.is_empty());
    exact::<OrchestrationV2ClientCommand>(&f["clientRollbackCommand"]);
    exact::<PaperclipAdmissionReceiptInput>(&f["paperclipAdmissionStart"]);
    exact::<PaperclipAdmissionReceiptInput>(&f["paperclipAdmissionSend"]);
}

#[test]
fn drafts_and_android_share() {
    let f = fixture!(
        "positive/composer_draft",
        "245e26f065edba6b6f99add532fbf34fc0fe4ea277ca4c2bfc114f3d41505c63"
    );
    let draft: SyncedComposerDraftRecord = decode(&f["activeNewDraftWithExplicitNulls"]);
    let tombstone = decode(&f["tombstoneExecuted"]);
    assert!(compare_composer_draft_records(&tombstone, &draft).is_gt());
    let mut expected = f["activeNewDraftWithExplicitNulls"].clone();
    expected["payload"]["context"]["records"]
        .as_array_mut()
        .unwrap()
        .remove(2);
    assert_eq!(serde_json::to_value(draft).unwrap(), expected);
    exact::<SyncedComposerDraftRecord>(&f["activeThreadDraftOmittedOptionalNullables"]);
    exact::<SyncedComposerDraftRecord>(&f["tombstoneExecuted"]);
    exact::<ComposerDraftSyncError>(&f["syncError"]);
    let android = fixture!(
        "positive/android_share",
        "d206f81cd4809680d14e26b4ebeff6863dc2c7751bbcede78b15dc265e722a3e"
    );
    let policy: AndroidSharePolicy = decode(&android["policyDefaultDuration"]);
    assert_eq!(
        policy.session_duration_seconds.get(),
        ANDROID_SHARE_DEFAULT_SESSION_DURATION_SECONDS
    );
    exact::<AndroidSharePolicy>(&android["policyIpv6Ula"]);
    exact::<AndroidShareAdvertisedState>(&android["advertisedStateReserved"]);
    exact::<DeviceToolWaitInput>(&android["waitInput"]);
    exact::<DeviceToolWaitResult>(&android["waitResultReadyToClaim"]);
    exact::<DeviceToolCancelWaitInput>(&android["cancelWaitInput"]);
    exact::<DeviceToolCancelWaitResult>(&android["cancelWaitResult"]);
}

#[test]
fn execution_plan_requests_results_and_errors() {
    let f = fixture!(
        "positive/execution_plans",
        "c290a9740d5d85621bc0842d837eb32b077a94572f5680c4bffed873589489bc"
    );
    macro_rules! replay {
        ($name:literal,$input:ty,$output:ty) => {{
            exact::<$input>(&f[concat!($name, "Input")]);
            exact::<$output>(&f[concat!($name, "Result")]);
        }};
    }
    replay!(
        "context",
        ExecutionPlansContextInput,
        ExecutionPlansContextResult
    );
    replay!("list", ExecutionPlansListInput, ExecutionPlansListResult);
    replay!("get", ExecutionPlansGetInput, ExecutionPlansGetResult);
    replay!("check", ExecutionPlansCheckInput, ExecutionPlansCheckResult);
    replay!(
        "prepare",
        ExecutionPlansPrepareInput,
        ExecutionPlansPrepareResult
    );
    replay!(
        "delete",
        ExecutionPlansDeleteInput,
        ExecutionPlansDeleteResult
    );
    replay!(
        "setDefaults",
        ExecutionPlansSetDefaultsInput,
        ExecutionPlansSetDefaultsResult
    );
    exact::<ExecutionPlanStaleResolutionError>(&f["staleError"]);
    let c = fixture!(
        "positive/execution_plans_commissioning",
        "ef76fa161365373aad7b20c9d719fdb637fe7664c2ac515cd9cebe8db6fec811"
    );
    exact::<ExecutionPlansCommissioningInput>(&c["input"]);
    exact::<ExecutionPlansCommissioningResult>(&c["commissioned"]);
    exact::<ExecutionPlansCommissioningResult>(&c["uncommissionedDiagnostic"]);
}

#[test]
fn malformed_and_closed_inputs_fail_decoding() {
    let f = fixture!(
        "negative/rejections",
        "91064b293cf65c1ca3d26ec2eba010759749ab62073f61e0bb10272cd6f18d98"
    );
    let rows = |key: &str| f[key].as_array().unwrap();
    for item in rows("closedAuthInputsUnknownFields")
        .iter()
        .chain(rows("closedAdmissionRejections"))
    {
        let body = &item["payload"];
        match item["kind"].as_str().unwrap() {
            "browserSession" => rejected::<AuthBrowserSessionRequest>(body),
            "tokenExchange" => rejected::<AuthTokenExchangeRequest>(body),
            "pairingPeerLinkMissingAccess" | "pairingUnknownKey" => {
                rejected::<AuthCreatePairingCredentialInput>(body)
            }
            "relayDpopUnknownKey" => rejected::<RelayDpopAccessTokenRequest>(body),
            "paperclipReceiptUnknownField" | "paperclipReceiptSendMissingThread" => {
                rejected::<PaperclipAdmissionReceiptInput>(body)
            }
            "paperclipDrainUnknownField" => rejected::<PaperclipRunDrainStateInput>(body),
            "paperclipPolicyUnknownField" => rejected::<OrchestrationV2PaperclipPolicy>(body),
            _ => panic!("unhandled rejection"),
        }
    }
    rows("closedManagedPolicyRejections")
        .iter()
        .for_each(rejected::<ManagedPolicyDocument>);
    rows("closedAndroidSharePolicyRejections")
        .iter()
        .for_each(rejected::<AndroidSharePolicy>);
    rows("androidShareUnsanitizedReasons")
        .iter()
        .for_each(rejected::<AndroidShareSanitizedReason>);
    rows("orchestrationBrokenKnownEvents")
        .iter()
        .for_each(rejected::<OrchestrationV2ThreadStreamItem>);
    rows("composerDraftInvalidRecords")
        .iter()
        .for_each(rejected::<SyncedComposerDraftRecord>);
    rejected::<OrchestrationV2ClientCommand>(&f["serverInternalCommandRejected"]);
    for url in rows("unsafeAssetUrls") {
        rejected::<AssetCreateUrlResult>(url);
        let mut upload = url.clone();
        upload["attachmentId"] = json!("att-1");
        rejected::<AttachmentCreateUploadUrlResult>(&upload);
    }
    for (name, bad) in f["terminalRangeRejections"].as_object().unwrap() {
        if name.starts_with("resize") {
            rejected::<TerminalResizeInput>(bad);
        } else {
            rejected::<TerminalWriteInput>(bad);
        }
    }
    for (name, bad) in f["executionPlansRejections"].as_object().unwrap() {
        if name.starts_with("list") {
            rejected::<ExecutionPlansListInput>(bad);
        } else if name.starts_with("budget") {
            rejected::<BudgetConfig>(bad);
        } else if name.starts_with("prepare") {
            rejected::<ExecutionPlansPrepareInput>(bad);
        } else if name.starts_with("setDefaults") {
            rejected::<ExecutionPlansSetDefaultsInput>(bad);
        } else if name == "commissioningMissingExplicitNull" {
            rejected::<ExecutionPlansCommissioningResult>(bad);
        } else {
            panic!("unhandled plan rejection");
        }
    }
}
