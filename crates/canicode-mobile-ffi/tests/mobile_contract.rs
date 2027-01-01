use std::collections::BTreeSet;
use std::sync::LazyLock;

use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::extract::{Form, Query};
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};
use canicode_mobile_ffi::{ClientSession, MobileError, ServerRoute, parse_pairing_uri};
use canicode_protocol::{
    auth::*, environment::*, orchestration::expand_record_id_table, rpc::*, wire::*,
};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

macro_rules! bridge {
    ($file:literal) => {
        include_bytes!(concat!(
            "../../canicode-protocol/tests/fixtures/bridge/",
            $file,
            ".json"
        ))
    };
}

static BASE: LazyLock<Value> = LazyLock::new(|| {
    let input = bridge!("contract-snapshot.v0.1.14");
    assert_eq!(
        format!("{:x}", Sha256::digest(input)),
        "54065ffe880c246666b596cedaa623edb7bdecae12e93dd9046b7a024b64c4a8"
    );
    serde_json::from_slice(input).unwrap()
});

fn fixture(bytes: &[u8]) -> Value {
    serde_json::from_slice(bytes).unwrap()
}

fn wire<T: DeserializeOwned + Serialize>(data: &Value) -> Value {
    let decoded: T = serde_json::from_value(data.clone())
        .unwrap_or_else(|e| panic!("{}: {e}", std::any::type_name::<T>()));
    serde_json::to_value(decoded).unwrap()
}

// A v0.1.14 caller must still be able to omit *every* optional input. Also send
// each known option: serde ignoring a renamed request field is a wire break.
fn request<T: DeserializeOwned + Serialize>(shape: &Value, full: Value) {
    let fields = shape["fields"].as_object().unwrap();
    let mut minimal = full.clone();
    for (name, spec) in fields {
        if spec["schema"] != "Schema.Undefined" {
            assert!(full.get(name).is_some(), "untested request field {name}");
        }
        if spec["presence"] != "required" {
            minimal.as_object_mut().unwrap().remove(name);
        }
    }
    for input in [minimal, full] {
        assert_eq!(wire::<T>(&input), input, "{}", std::any::type_name::<T>());
    }
}

// Responses may grow. New fields must not prevent decoding, and required fields
// (including explicit nulls) must still be present on the server's outbound wire.
fn response<T: DeserializeOwned + Serialize>(shape: &Value, mut data: Value) {
    data["futureField"] = json!(true);
    let encoded = wire::<T>(&data);
    for (name, spec) in shape["fields"].as_object().unwrap() {
        if spec["presence"] == "required" || data.get(name).is_some() {
            assert!(
                encoded.get(name).is_some(),
                "missing {}.{name}",
                std::any::type_name::<T>()
            );
            if encoded[name].is_f64() {
                assert_eq!(encoded[name].as_f64(), data[name].as_f64(), "{name}");
            } else {
                assert_eq!(
                    encoded[name],
                    data[name],
                    "{}.{name}",
                    std::any::type_name::<T>()
                );
            }
        }
    }
}

#[test]
fn negotiation_routes_and_rpc_wiring() {
    assert_eq!(BASE["tag"], "v0.1.14");
    assert_eq!(
        BASE["protocol"]["ORCHESTRATION_PROTOCOL_VERSION"],
        PROTOCOL_VERSION
    );
    for (key, value) in [
        ("ORCHESTRATION_PROTOCOL_VERSION_TEXT", PROTOCOL_VERSION_TEXT),
        ("ORCHESTRATION_PROTOCOL_QUERY_PARAM", PROTOCOL_QUERY_PARAM),
        ("ORCHESTRATION_PROTOCOL_HEADER", PROTOCOL_HEADER),
    ] {
        assert_eq!(BASE["protocol"][key], json!(value).to_string());
    }
    let constants = &BASE["constants"];
    assert_eq!(
        constants["TERMINAL_WRITE_MAX_LENGTH"],
        TERMINAL_WRITE_MAX_LENGTH
    );
    assert_eq!(
        constants["TERMINAL_BRACKETED_PASTE_START"],
        json!(TERMINAL_BRACKETED_PASTE_START).to_string()
    );
    assert_eq!(
        constants["TERMINAL_BRACKETED_PASTE_END"],
        json!(TERMINAL_BRACKETED_PASTE_END).to_string()
    );
    let endpoints = &BASE["endpoints"];
    assert_eq!(endpoints["pair"], ROUTE_PAIR);
    assert_eq!(endpoints["pairingFragment"], ROUTE_PAIRING_FRAGMENT);
    assert_eq!(endpoints["websocket"], ROUTE_WEBSOCKET);
    assert_eq!(endpoints["websocketFraming"], WEBSOCKET_FRAMING);
    for (key, verb, path, success) in [
        (
            "descriptor",
            "GET",
            ROUTE_ENVIRONMENT_DESCRIPTOR,
            "ExecutionEnvironmentDescriptor",
        ),
        (
            "websocketTicketFor",
            "POST",
            ROUTE_AUTH_WEBSOCKET_TICKET_FOR,
            "AuthWebSocketTicketResult",
        ),
        (
            "pairingCredential",
            "POST",
            ROUTE_AUTH_PAIRING_TOKEN,
            "AuthPairingCredentialResult",
        ),
        ("token", "POST", ROUTE_OAUTH_TOKEN, "AuthAccessTokenResult"),
        (
            "relayDpopToken",
            "POST",
            ROUTE_RELAY_DPOP_TOKEN,
            "RelayDpopAccessTokenResponse",
        ),
    ] {
        assert_eq!(endpoints[key]["method"], verb);
        assert_eq!(endpoints[key]["path"], path);
        assert_eq!(
            endpoints[key]["wiring"]["fields"]["success"]["schema"],
            success
        );
    }
    let methods = &BASE["methods"];
    let mut checked = BTreeSet::new();
    for (name, tag, stream, payload, success) in [
        (
            "ServerGetConfig",
            WS_METHOD_SERVER_GET_CONFIG,
            false,
            None,
            Some("ServerConfig"),
        ),
        (
            "SubscribeServerConfig",
            WS_METHOD_SUBSCRIBE_SERVER_CONFIG,
            true,
            None,
            Some("ServerConfigStreamEvent"),
        ),
        (
            "SubscribeTerminalMetadata",
            WS_METHOD_SUBSCRIBE_TERMINAL_METADATA,
            true,
            None,
            Some("TerminalMetadataStreamEvent"),
        ),
        (
            "TerminalOpen",
            WS_METHOD_TERMINAL_OPEN,
            false,
            Some("TerminalOpenInput"),
            Some("TerminalSessionSnapshot"),
        ),
        (
            "TerminalAttach",
            WS_METHOD_TERMINAL_ATTACH,
            true,
            Some("TerminalAttachInput"),
            Some("TerminalAttachStreamEvent"),
        ),
        (
            "TerminalObserve",
            WS_METHOD_TERMINAL_OBSERVE,
            true,
            Some("TerminalObserveInput"),
            Some("TerminalAttachStreamEvent"),
        ),
        (
            "TerminalWrite",
            WS_METHOD_TERMINAL_WRITE,
            false,
            Some("TerminalWriteInput"),
            None,
        ),
        (
            "TerminalResize",
            WS_METHOD_TERMINAL_RESIZE,
            false,
            Some("TerminalResizeInput"),
            None,
        ),
        (
            "TerminalClear",
            WS_METHOD_TERMINAL_CLEAR,
            false,
            Some("TerminalClearInput"),
            None,
        ),
        (
            "TerminalClose",
            WS_METHOD_TERMINAL_CLOSE,
            false,
            Some("TerminalCloseInput"),
            None,
        ),
    ] {
        let rpc = &methods[format!("Ws{name}Rpc")];
        let fields = &rpc["wiring"]["fields"];
        assert_eq!(rpc["method"], tag);
        assert_eq!(rpc["stream"], stream);
        assert_eq!(fields["payload"]["schema"].as_str(), payload);
        assert_eq!(fields["success"]["schema"].as_str(), success);
        checked.insert(tag);
    }
    assert_eq!(checked, BTreeSet::from(BASELINE_V0_1_14_WS_METHODS));
    assert_eq!(checked.len(), methods.as_object().unwrap().len());
    let rpc = fixture(bridge!("positive/rpc"));
    assert_eq!(
        wire::<Vec<RpcFromClient>>(&rpc["clientFrames"]),
        rpc["clientFrames"]
    );
    assert_eq!(
        wire::<Vec<RpcFromServer>>(&rpc["serverFrames"]),
        rpc["serverFrames"]
    );
}

#[test]
fn baseline_requests_still_work_without_new_fields_or_stronger_constraints() {
    let schemas = &BASE["schemas"];
    let rpc = fixture(bridge!("positive/rpc"));
    request::<TerminalOpenInput>(&schemas["TerminalOpenInput"], rpc["terminalOpen"].clone());
    let mut attach = rpc["terminalOpen"].clone();
    for name in [
        "supportsSnapshotSequenceState",
        "restartIfNotRunning",
        "resume",
    ] {
        attach[name] = json!(true);
    }
    attach["maxHistoryBytes"] = json!(0);
    request::<TerminalAttachInput>(&schemas["TerminalAttachInput"], attach);
    let session = json!({"threadId":"t", "terminalId":"term"});
    let mut observe = session.clone();
    observe["supportsSnapshotSequenceState"] = json!(true);
    request::<TerminalObserveInput>(&schemas["TerminalObserveInput"], observe);
    request::<TerminalClearInput>(
        &schemas[schemas["TerminalClearInput"].as_str().unwrap()],
        session,
    );
    request::<TerminalCloseInput>(
        &schemas["TerminalCloseInput"],
        json!({"threadId":"t", "terminalId":"term", "deleteHistory":false}),
    );
    request::<TerminalResizeInput>(
        &schemas["TerminalResizeInput"],
        rpc["terminalResize"].clone(),
    );
    let mut write = rpc["terminalWriteNormal"].clone();
    write["bracketedPaste"] = json!("start");
    write["reply"] = json!(false);
    write["binary"] = json!(false);
    request::<TerminalWriteInput>(&schemas["TerminalWriteInput"], write);
    assert_eq!(
        wire::<TerminalWriteInput>(&rpc["terminalWriteAbort"]),
        rpc["terminalWriteAbort"]
    );
    let mut boundary = rpc["terminalWriteNormal"].clone();
    boundary["data"] = json!("\u{10000}".repeat(TERMINAL_WRITE_MAX_LENGTH / 2));
    assert_eq!(wire::<TerminalWriteInput>(&boundary), boundary);
    boundary["data"] = json!(format!("{}x", boundary["data"].as_str().unwrap()));
    assert!(serde_json::from_value::<TerminalWriteInput>(boundary).is_err());
    let subscription =
        &BASE["methods"]["WsSubscribeServerConfigRpc"]["wiring"]["fields"]["payload"]["schema"];
    let mut flags = json!({});
    for key in subscription["fields"].as_object().unwrap().keys() {
        flags[key] = json!(true);
    }
    request::<SubscribeServerConfigInput>(subscription, flags);
    let auth = fixture(bridge!("positive/auth"));
    request::<AuthTokenExchangeRequest>(
        &schemas["AuthTokenExchangeRequest"],
        auth["tokenExchangeRequest"].clone(),
    );
    request::<RelayDpopAccessTokenRequest>(
        &schemas["RelayDpopAccessTokenRequest"],
        auth["relayDpopRequest"].clone(),
    );
    for ticket_use in ["rpc", "media"] {
        request::<AuthWebSocketTicketParams>(
            &schemas["AuthWebSocketTicketParams"],
            json!({"use":ticket_use}),
        );
    }
    let pairing = &schemas["AuthCreatePairingCredentialInput"]["Union"];
    let mut peer = auth["pairingCredentialPeerLink"].clone();
    request::<AuthCreatePairingCredentialInput>(&pairing[1], peer.clone());
    peer.as_object_mut().unwrap().remove("purpose");
    request::<AuthCreatePairingCredentialInput>(&pairing[0], peer);
}

// Exhaustive matches fail compilation if a Rust server adds a variant an installed
// mobile client cannot read. The fixture checks the actual serialized discriminants.
fn stream<T: DeserializeOwned + Serialize>(
    name: &str,
    events: Vec<Value>,
    variant: fn(T) -> &'static str,
) {
    let schemas = &BASE["schemas"];
    let mut expected: BTreeSet<_> = schemas[name]["Union"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    for event in events {
        let key = variant(serde_json::from_value(event.clone()).unwrap());
        assert!(expected.remove(key), "unexpected {name} variant {key}");
        let shape = &schemas[key];
        assert_eq!(
            shape["fields"]["type"]["schema"],
            format!("Schema.Literal({})", event["type"])
        );
        response::<T>(shape, event);
    }
    assert!(expected.is_empty(), "missing {name}: {expected:?}");
    assert!(serde_json::from_value::<T>(json!({"type":"unknown", "version":1})).is_err());
}

#[test]
fn terminal_snapshot_metadata_and_attach_are_closed_but_accept_additive_fields() {
    let schemas = &BASE["schemas"];
    let rpc = fixture(bridge!("positive/rpc"));
    let mut events = rpc["terminalAttachEvents"].as_array().unwrap().clone();
    let snapshot = events[0]["snapshot"].clone();
    response::<TerminalSessionSnapshot>(&schemas["TerminalSessionSnapshot"], snapshot.clone());
    for status in schemas["TerminalSessionStatus"]["Literals"]
        .as_array()
        .unwrap()
    {
        let literal = status.as_str().unwrap();
        let value = serde_json::from_str::<TerminalSessionStatus>(literal).unwrap();
        match value {
            TerminalSessionStatus::Starting
            | TerminalSessionStatus::Running
            | TerminalSessionStatus::Exited
            | TerminalSessionStatus::Error => {}
        }
        assert_eq!(serde_json::to_string(&value).unwrap(), literal);
    }
    events.extend([
        json!({"type":"exited", "threadId":"t", "terminalId":"term", "exitCode":0, "exitSignal":null}),
        json!({"type":"closed", "threadId":"t", "terminalId":"term"}),
        json!({"type":"error", "threadId":"t", "terminalId":"term", "message":"closed"}),
        json!({"type":"cleared", "threadId":"t", "terminalId":"term", "pendingControlSequence":"\u{1b}["}),
        json!({"type":"restarted", "threadId":"thread-1", "terminalId":"term-1", "snapshot":snapshot}),
    ]);
    use TerminalAttachStreamEvent as Attach;
    stream::<Attach>("TerminalAttachStreamEvent", events, |event| match event {
        Attach::Snapshot { .. } => "TerminalAttachSnapshotEvent",
        Attach::Output { .. } => "TerminalOutputEvent",
        Attach::Exited { .. } => "TerminalExitedEvent",
        Attach::Closed { .. } => "TerminalClosedEvent",
        Attach::Error { .. } => "TerminalErrorEvent",
        Attach::Cleared { .. } => "TerminalClearedEvent",
        Attach::Restarted { .. } => "TerminalRestartedEvent",
        Attach::Activity { .. } => "TerminalActivityEvent",
    });
    let mut summary = snapshot;
    summary
        .as_object_mut()
        .unwrap()
        .retain(|key, _| schemas["TerminalSummary"]["fields"].get(key).is_some());
    summary["hasRunningSubprocess"] = json!(true);
    response::<TerminalSummary>(&schemas["TerminalSummary"], summary.clone());
    use TerminalMetadataStreamEvent as Metadata;
    stream::<Metadata>(
        "TerminalMetadataStreamEvent",
        vec![
            json!({"type":"snapshot", "terminals":[summary], "managerId":"desktop"}),
            json!({"type":"upsert", "terminal":summary}),
            json!({"type":"remove", "threadId":"thread-1", "terminalId":"term-1"}),
        ],
        |event| match event {
            Metadata::Snapshot { .. } => "TerminalMetadataSnapshotEvent",
            Metadata::Upsert { .. } => "TerminalMetadataUpsertEvent",
            Metadata::Remove { .. } => "TerminalMetadataRemoveEvent",
        },
    );
}

fn descriptor() -> Value {
    fixture(bridge!("positive/environment"))["t3LauncherUntrimmed"].take()
}

fn token() -> Value {
    json!({"access_token":"test-access", "token_type":"Bearer", "expires_in":3600,
        "issued_token_type":AUTH_ACCESS_TOKEN_TYPE, "scope":"orchestration:read"})
}

fn ticket() -> Value {
    json!({"ticket":"test-ticket", "expiresAt":"2030-01-01T00:00:00Z"})
}

#[test]
fn server_config_stream_and_auth_responses() {
    let schemas = &BASE["schemas"];
    response::<ExecutionEnvironmentDescriptor>(
        &schemas["ExecutionEnvironmentDescriptor"],
        descriptor(),
    );
    response::<AuthAccessTokenResult>(&schemas["AuthAccessTokenResult"], token());
    let mut relay = token();
    relay["token_type"] = json!("DPoP");
    response::<RelayDpopAccessTokenResponse>(&schemas["RelayDpopAccessTokenResponse"], relay);
    response::<AuthWebSocketTicketResult>(&schemas["AuthWebSocketTicketResult"], ticket());
    response::<AuthPairingCredentialResult>(
        &schemas["AuthPairingCredentialResult"],
        json!({
            "id":"test-id", "credential":"test-pair", "expiresAt":"2030-01-01T00:00:00Z"
        }),
    );
    let auth = fixture(bridge!("positive/auth"));
    let config = json!({
        "environment":descriptor(), "auth":auth["sessionStateWithFuturePermission"]["auth"],
        "cwd":"/work", "keybindingsConfigPath":"/work/keybindings.json", "keybindings":[],
        "issues":[], "providers":[], "availableEditors":[],
        "observability":{"logsDirectoryPath":"/logs", "localTracingEnabled":false,
            "otlpTracesEnabled":false, "otlpMetricsEnabled":false},
        "settings":{"backgroundActivity":{}, "defaultThreadEnvMode":"local"}
    });
    response::<ServerConfig>(&schemas["ServerConfig"], config.clone());
    let mut events = vec![
        json!({"type":"snapshot", "version":1, "config":config}),
        json!({"type":"compactSnapshot", "version":1, "config":config}),
    ];
    for (tag, payload) in [
        ("keybindingsUpdated", json!({"keybindings":[], "issues":[]})),
        ("providerStatuses", json!({"providers":[]})),
        ("providerStatusDeltas", json!({"providers":[]})),
        ("settingsUpdated", json!({"settings":config["settings"]})),
        ("environmentThemesUpdated", json!({"themes":[]})),
        ("usageLimitSourcesUpdated", json!({"sources":[]})),
        (
            "hostPressureUpdated",
            json!({"memory":"normal", "cpu":"normal", "io":"normal",
            "disk":"normal", "diskFreeBytes":null, "heaviestAgents":[]}),
        ),
    ] {
        events.push(json!({"version":1,"type":tag,"payload":payload}));
    }
    use ServerConfigStreamEvent as Config;
    stream::<Config>("ServerConfigStreamEvent", events, |event| match event {
        Config::Snapshot { .. } => "ServerConfigStreamSnapshotEvent",
        Config::CompactSnapshot { .. } => "ServerConfigStreamCompactSnapshotEvent",
        Config::KeybindingsUpdated { .. } => "ServerConfigStreamKeybindingsUpdatedEvent",
        Config::ProviderStatuses { .. } => "ServerConfigStreamProviderStatusesEvent",
        Config::ProviderStatusDeltas { .. } => "ServerConfigStreamProviderStatusDeltasEvent",
        Config::SettingsUpdated { .. } => "ServerConfigStreamSettingsUpdatedEvent",
        Config::EnvironmentThemesUpdated { .. } => {
            "ServerConfigStreamEnvironmentThemesUpdatedEvent"
        }
        Config::UsageLimitSourcesUpdated { .. } => {
            "ServerConfigStreamUsageLimitSourcesUpdatedEvent"
        }
        Config::HostPressureUpdated { .. } => "ServerConfigStreamHostPressureUpdatedEvent",
    });
}

#[test]
fn draft_merge_uses_utf16_and_never_relays_between_environments() {
    let client = ClientSession::new("\u{10000}".into()).unwrap();
    let a = client.environment("env-a".into()).unwrap();
    let b = client.environment("env-b".into()).unwrap();
    let mut remote =
        fixture(bridge!("positive/composer_draft"))["activeThreadDraftOmittedOptionalNullables"]
            .take();
    let payload = remote["payload"].to_string();
    a.edit_draft(payload.clone(), 2000).unwrap();
    assert!(matches!(
        b.edit_draft(payload, 2000),
        Err(MobileError::WrongEnvironment)
    ));
    let batch = a.pending_draft_batches().unwrap().pop().unwrap();
    assert_eq!(
        a.pending_draft_batches().unwrap(),
        std::slice::from_ref(&batch)
    );
    remote["originClientId"] = json!("\u{e000}");
    remote["payload"]["prompt"] = json!("server wins");
    let event = json!({"type":"snapshot", "records":[remote]}).to_string();
    a.apply_draft_event(event.clone(), 2001).unwrap();
    b.apply_draft_event(event, 2001).unwrap();
    assert_eq!(b.draft_snapshot().unwrap(), "[]");
    assert!(b.pending_draft_batches().unwrap().is_empty());
    assert!(a.pending_draft_batches().unwrap().is_empty());
    let current: Value = serde_json::from_str(&a.draft_snapshot().unwrap()).unwrap();
    assert_eq!(current[0]["payload"]["prompt"], "server wins");
    a.delete_draft("thread:env-a:thread-a".into(), false, None, 2002)
        .unwrap();
    a.acknowledge_drafts(
        batch,
        json!({"appliedKeys":[], "records":[remote]}).to_string(),
        2003,
    )
    .unwrap();
    let deletion = a.pending_draft_batches().unwrap().pop().unwrap();
    let sent: Value = serde_json::from_str(&deletion).unwrap();
    assert_eq!(sent["records"][0]["deletedAtMs"], 2002);
    a.acknowledge_drafts(
        deletion,
        json!({"appliedKeys":["thread:env-a:thread-a"], "records":[]}).to_string(),
        2004,
    )
    .unwrap();
    assert!(a.pending_draft_batches().unwrap().is_empty());
}

#[test]
fn pairing_rejects_ambiguous_authorities_and_duplicate_credentials() {
    for uri in [
        "canicode://pair?url=https://host&token=a&token=b",
        "canicode://pair?url=https://one&url=https://two&token=a",
        "canicode://pair?url=https://user@host&token=a",
        "canicode://pair?url=https://host%3Ftoken%3Dold&token=a",
        "canicode://pair?url=file:///tmp&token=a",
        "canicode://pair?url=https://host&token=%20",
        "canicode://pair/other?url=https://host&token=a",
        "canicode://pair?url=https://host&token=a#token=b",
    ] {
        assert!(matches!(
            parse_pairing_uri(uri.into()),
            Err(MobileError::InvalidPairing)
        ));
    }
}

#[tokio::test]
async fn pairing_failover_and_projection_round_trip() {
    let app = Router::new()
        .route(
            ROUTE_ENVIRONMENT_DESCRIPTOR,
            get(|| async { Json(descriptor()) }),
        )
        .route(
            ROUTE_OAUTH_TOKEN,
            post(|Form(input): Form<AuthTokenExchangeRequest>| async move {
                assert_eq!(input.subject_token.as_str(), "a+b");
                assert_eq!(
                    input.subject_token_type,
                    AuthSubjectTokenType::EnvironmentBootstrap
                );
                assert_eq!(
                    input.client_device_type,
                    Some(AuthClientMetadataDeviceType::Mobile)
                );
                Json(token())
            }),
        )
        .route(
            "/api/auth/websocket-ticket/rpc",
            post(|headers: HeaderMap| async move {
                assert_eq!(headers["authorization"], "Bearer test-access");
                Json(ticket())
            }),
        )
        .route(
            ROUTE_WEBSOCKET,
            get(
                |ws: WebSocketUpgrade,
                 Query(query): Query<std::collections::HashMap<String, String>>| async move {
                    assert_eq!(query["wsTicket"], "test-ticket");
                    assert_eq!(query[PROTOCOL_QUERY_PARAM], PROTOCOL_VERSION_TEXT);
                    ws.on_upgrade(|mut socket| async move {
                        let Some(Ok(Message::Text(text))) = socket.recv().await else {
                            return;
                        };
                        assert_eq!(text.as_str(), r#"{"_tag":"Ping"}"#);
                        socket
                            .send(Message::Text(r#"{"_tag":"Pong"}"#.into()))
                            .await
                            .unwrap();
                        let _ = socket.recv().await;
                    })
                },
            ),
        )
        .route(
            ROUTE_ORCHESTRATION_SHELL,
            get(|headers: HeaderMap| async move {
                assert_eq!(headers[PROTOCOL_HEADER], PROTOCOL_VERSION_TEXT);
                assert_eq!(headers["authorization"], "Bearer test-access");
                Json(
                    fixture(bridge!("positive/orchestration"))["shellStreamSnapshot"]["snapshot"]
                        .take(),
                )
            }),
        )
        .route(
            "/api/orchestration/threads/thread-1",
            get(|| async {
                let mut item =
                    fixture(bridge!("positive/orchestration"))["threadStreamWithUnknownAndIdTable"]
                        [1]
                    .take();
                expand_record_id_table(&mut item, Some("projection"));
                Json(item)
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = ClientSession::new("android".into()).unwrap();
    let target =
        parse_pairing_uri(format!("canicode://pair?url={origin}/pair&token=a%2Bb")).unwrap();
    let paired = client.pair(target).await.unwrap();
    let other = client.environment("other".into()).unwrap();
    let route = ServerRoute {
        origin: origin.clone(),
        access_token: "wrong".into(),
    };
    assert!(matches!(
        other.connect(vec![route]).await,
        Err(MobileError::WrongEnvironment)
    ));
    let env = client.environment(paired.environment_id).unwrap();
    let unavailable = ServerRoute {
        origin: "http://127.0.0.1:0".into(),
        access_token: "unused".into(),
    };
    let malformed = ServerRoute {
        origin: "not-an-origin".into(),
        access_token: "unused".into(),
    };
    let connection = env
        .connect(vec![unavailable, paired.route, malformed])
        .await
        .unwrap();
    assert_eq!(connection.origin(), origin);
    let (frame, sent) = tokio::join!(
        connection.receive(),
        connection.send(r#"{"_tag":"Ping"}"#.into())
    );
    sent.unwrap();
    assert_eq!(frame.unwrap(), r#"{"_tag":"Pong"}"#);
    assert_eq!(connection.shell_snapshot().await.unwrap().sequence, 10);
    let thread = connection.thread_snapshot("thread-1".into()).await.unwrap();
    let detail: Value = serde_json::from_str(&thread.json).unwrap();
    assert_eq!(detail["projection"]["thread"]["id"], "thread-1");
    connection.disconnect();
    assert!(matches!(
        connection.shell_snapshot().await,
        Err(MobileError::Closed)
    ));
    assert!(matches!(
        connection.receive().await,
        Err(MobileError::Closed)
    ));
    server.abort();
}
