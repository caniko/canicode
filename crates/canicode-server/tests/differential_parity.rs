//! Live, isolated bridge parity. Run with `cargo test --locked -p canicode-server
//! --test differential_parity -- --suite p4a` or omit the suite for all scenarios.
#![no_main]

#[path = "support/harness.rs"]
mod harness;
#[path = "support/normalizer.rs"]
mod normalizer;

use anyhow::{Context, Result, bail, ensure};
use canicode_protocol::{environment::*, rpc::*, wire::*};
use harness::{ProofKey, Rpc, Server, binary};
use normalizer::{Normalizer, compare, millis, string};
use reqwest::header::COOKIE;
use serde_json::{Value, json};
use std::os::unix::fs::MetadataExt;
use std::path::Path;

const READ: &str = "orchestration:read";
const CONTENT: &[u8] = b"canicode parity\n";

fn contract() -> Result<()> {
    let inventory: Value = serde_json::from_str(include_str!(
        "../../../docs/migration/p1-contract-inventory.json"
    ))?;
    let protocol = &inventory["protocol"];
    ensure!(
        protocol["version"] == PROTOCOL_VERSION
            && protocol["versionText"] == PROTOCOL_VERSION_TEXT
            && protocol["header"] == PROTOCOL_HEADER
            && protocol["queryParam"] == PROTOCOL_QUERY_PARAM
            && protocol["clientCapabilitiesQueryParam"] == CLIENT_CAPABILITIES_QUERY_PARAM
            && protocol["clientCapabilities"] == json!(CLIENT_CAPABILITIES),
        "protocol inventory mismatch"
    );
    ensure!(
        PROTOCOL_VERSION == 2
            && PROTOCOL_HEADER == "x-t3-orchestration-protocol"
            && PROTOCOL_QUERY_PARAM == "orchestrationProtocol"
            && ClientCapabilities::all().to_query_param()
                == "settingsSecretReferences,httpUsageLimitSources",
        "unexpected wire negotiation"
    );
    let methods = inventory["methods"]
        .as_array()
        .context("missing RPC inventory")?;
    for tag in EXECUTION_PLANS_WS_METHODS {
        let mut entries = methods.iter().filter(|v| v["id"] == tag);
        let entry = entries
            .next()
            .context("plan operation absent from inventory")?;
        let scope = match tag {
            WS_METHOD_EXECUTION_PLANS_DELETE | WS_METHOD_EXECUTION_PLANS_PREPARE => {
                "orchestration:operate"
            }
            WS_METHOD_EXECUTION_PLANS_SET_DEFAULTS => "settings:write",
            _ => READ,
        };
        ensure!(
            entries.next().is_none() && entry["scopes"] == json!([scope]),
            "scope inventory mismatch: {tag}"
        );
    }
    Ok(())
}

fn self_checks() -> Result<()> {
    let expected = json!({"error":{"requiredScope":READ},"events":[{"sequence":2},{"sequence":1}],"effects":[{"commandId":"c"}]});
    for (name, pointer, value) in [
        (
            "wrong scope",
            "/error/requiredScope",
            json!("settings:write"),
        ),
        ("dropped event", "/events", json!([{"sequence":2}])),
        (
            "reordered events",
            "/events",
            json!([{"sequence":1},{"sequence":2}]),
        ),
        (
            "duplicate effect",
            "/effects",
            json!([{"commandId":"c"},{"commandId":"c"}]),
        ),
        (
            "unknown field",
            "/error",
            json!({"requiredScope":READ,"extra":false}),
        ),
    ] {
        let mut actual = expected.clone();
        *actual.pointer_mut(pointer).unwrap() = value;
        Normalizer::new(Path::new("/test"), 1).normalize("negative", &mut actual)?;
        ensure!(compare(&expected, &actual).is_err(), "accepted {name}");
    }
    Ok(())
}

struct Session {
    id: String,
    authorization: String,
}

async fn descriptor(s: &mut Server) -> Result<()> {
    let (desc, _) = s
        .request(
            "descriptor",
            s.http.get(s.url(ROUTE_ENVIRONMENT_DESCRIPTOR)),
            200,
        )
        .await?;
    ensure!(
        desc["orchestrationProtocolVersion"] == 2 && desc["databaseMigration"] == 142,
        "invalid descriptor"
    );
    s.norm
        .uuid(string(&desc, "environmentId")?, "environment")?;
    serde_json::from_value::<ExecutionEnvironmentDescriptor>(desc.clone())
        .map_err(|_| anyhow::anyhow!("descriptor decode failed"))?;
    s.record("descriptor", desc)?;
    Ok(())
}

async fn browser(s: &mut Server, token: &str) -> Result<String> {
    let req = s.http.get(s.url(ROUTE_AUTH_SESSION));
    let (state, _) = s.request("anonymous", req, 200).await?;
    ensure!(
        state["authenticated"] == false,
        "unexpected ambient authentication"
    );
    let name = string(&state["auth"], "sessionCookieName")?;
    s.cookie_name(name)?;
    s.record("anonymous", state)?;
    let request = || json!({"credential":token});
    let post = s
        .http
        .post(s.url(ROUTE_AUTH_BROWSER_SESSION))
        .json(&request());
    let (body, set_cookie) = s.request("browser", post, 200).await?;
    let cookie = set_cookie.context("missing session cookie")?;
    let mut fields = cookie.split(';').map(str::trim);
    let pair = fields.next().context("empty cookie")?;
    let (name, value) = pair.split_once('=').context("malformed cookie")?;
    s.cookie_name(name)?;
    let claims = s.credential(value, "session")?;
    s.norm.uuid(string(&claims, "sid")?, "browser-session")?;
    ensure!(
        body["authenticated"] == true
            && body["sessionMethod"] == "browser-session-cookie"
            && claims["method"] == body["sessionMethod"]
            && claims["exp"] == millis(string(&body, "expiresAt")?)?,
        "browser credential mismatch"
    );
    let mut attrs = vec![];
    for attr in fields {
        if let Some(t) = attr.strip_prefix("Expires=") {
            ensure!(
                chrono::DateTime::parse_from_rfc2822(t)?.timestamp()
                    == claims["exp"].as_i64().unwrap() / 1000,
                "wrong cookie expiry"
            );
            attrs.push("Expires=$expiry");
        } else {
            attrs.push(attr);
        }
    }
    ensure!(
        attrs.contains(&"HttpOnly") && attrs.contains(&"Path=/") && attrs.contains(&"SameSite=Lax"),
        "invalid cookie restrictions"
    );
    s.record(
        "browser",
        json!({"body":body,"cookie":claims,"attributes":attrs}),
    )?;
    let state = s
        .simple(
            "cookie-session",
            s.http.get(s.url(ROUTE_AUTH_SESSION)).header(COOKIE, pair),
            200,
        )
        .await?;
    ensure!(
        state["sessionId"] == claims["sid"] && state["permissions"] == claims["scopes"],
        "cookie scope mismatch"
    );
    let post = s
        .http
        .post(s.url(ROUTE_AUTH_BROWSER_SESSION))
        .json(&request());
    s.simple("consumed-pairing", post, 401).await?;
    Ok(pair.to_owned())
}

async fn exchange(s: &mut Server, cookie: &str, key: Option<&ProofKey>) -> Result<Session> {
    let kind = if key.is_some() { "DPoP" } else { "Bearer" };
    let req = s
        .http
        .post(s.url(ROUTE_AUTH_PAIRING_TOKEN))
        .header(COOKIE, cookie)
        .json(&json!({"label":kind,"scopes":[READ]}));
    let (mut pair, _) = s.request("pair", req, 200).await?;
    s.norm.uuid(string(&pair, "id")?, &format!("pair-{kind}"))?;
    let credential = string(&pair, "credential")?.to_owned();
    pair["credential"] = s.norm.secret(credential.as_bytes())?;
    s.record("pair", pair)?;
    let url = s.url(ROUTE_OAUTH_TOKEN);
    let mut req = s.http.post(&url).form(&[
        (
            "grant_type",
            "urn:ietf:params:oauth:grant-type:token-exchange",
        ),
        ("subject_token", &credential),
        (
            "subject_token_type",
            "urn:t3:params:oauth:token-type:environment-bootstrap",
        ),
        (
            "requested_token_type",
            "urn:ietf:params:oauth:token-type:access_token",
        ),
        ("scope", READ),
    ]);
    if let Some(k) = key {
        req = req.header("DPoP", s.proof(k, "POST", &url, None)?);
    }
    let (mut response, _) = s.request(kind, req, 200).await?;
    let token = string(&response, "access_token")?.to_owned();
    let claims = s.credential(&token, "session")?;
    let id = string(&claims, "sid")?.to_owned();
    s.norm.uuid(&id, &format!("session-{kind}"))?;
    ensure!(
        claims["scopes"] == json!([READ])
            && response["scope"] == READ
            && response["token_type"] == kind,
        "wrong issued scopes or token type"
    );
    // The bridge floors the remaining seconds after persisting the signed session.
    let ttl = claims["ttlMs"].as_i64().unwrap() / 1000;
    ensure!(
        response["expires_in"]
            .as_i64()
            .is_some_and(|t| t > 0 && (ttl - 1..=ttl).contains(&t)),
        "wrong token expiry"
    );
    response["expires_in"] = json!(ttl);
    if let Some(k) = key {
        ensure!(claims["jkt"] == k.thumbprint(), "wrong DPoP binding");
    } else {
        ensure!(claims.get("jkt").is_none(), "unexpected bearer binding");
    }
    response["access_token"] = claims;
    s.record(kind, response)?;
    let authorization = format!("{kind} {token}");
    let url = s.url(ROUTE_AUTH_SESSION);
    let mut req = s.http.get(&url).header("Authorization", &authorization);
    if let Some(k) = key {
        req = req.header("DPoP", s.proof(k, "GET", &url, Some(&token))?);
    }
    let state = s.simple("scoped-session", req, 200).await?;
    ensure!(
        state["authenticated"] == true
            && state["sessionId"] == id
            && state["permissions"] == json!([READ]),
        "wrong session scope"
    );
    Ok(Session { id, authorization })
}

async fn ticket(s: &mut Server, use_: &str, auth: &str, key: Option<&ProofKey>) -> Result<String> {
    let url = s.url(&format!("{ROUTE_AUTH_WEBSOCKET_TICKET}{use_}"));
    let mut req = s.http.post(&url);
    if auth.starts_with("t3_session_") {
        req = req.header(COOKIE, auth);
    } else {
        req = req.header("Authorization", auth);
    }
    if let Some(key) = key {
        req = req.header(
            "DPoP",
            s.proof(
                key,
                "POST",
                &url,
                Some(
                    auth.strip_prefix("DPoP ")
                        .context("wrong authorization method")?,
                ),
            )?,
        );
    }
    let (mut body, _) = s.request("ticket", req, 200).await?;
    let token = string(&body, "ticket")?.to_owned();
    let claims = s.credential(&token, "websocket")?;
    ensure!(
        claims.get("aud").and_then(Value::as_str) == use_.strip_prefix('/')
            && claims["exp"] == millis(string(&body, "expiresAt")?)?,
        "wrong ticket audience or expiry"
    );
    if let Some(k) = key {
        ensure!(
            claims["jkt"] == k.thumbprint(),
            "missing ticket proof-key binding"
        );
    }
    body["ticket"] = claims;
    s.record("ticket", body)?;
    Ok(token)
}

async fn tickets(
    s: &mut Server,
    cookie: &str,
    key: &ProofKey,
    bearer: &Session,
    dpop: &Session,
) -> Result<Rpc> {
    s.simple(
        "missing-auth",
        s.http.post(s.url(ROUTE_AUTH_WEBSOCKET_TICKET)),
        401,
    )
    .await?;
    let legacy = ticket(s, "", cookie, None).await?;
    let rpc = s
        .socket(&legacy, None, false)
        .await?
        .context("no legacy socket")?;
    let media = ticket(s, "/media", cookie, None).await?;
    s.socket(&media, None, true).await?;
    let bound = ticket(s, "/rpc", &dpop.authorization, Some(key)).await?;
    let proof = s.proof(key, "GET", &s.url(ROUTE_WEBSOCKET), Some(&bound))?;
    let bound_socket = s.socket(&bound, Some(&proof), false).await?;
    drop(bound_socket);
    s.socket(&bound, Some(&proof), true).await?;
    let scoped = ticket(s, "/rpc", &bearer.authorization, None).await?;
    let mut reader = s
        .socket(&scoped, None, false)
        .await?
        .context("missing read socket")?;
    let frame = reader
        .call(WS_METHOD_ATTACHMENTS_CREATE_UPLOAD_URL, upload_input())
        .await?;
    let error = &frame["exit"]["cause"][0]["error"];
    ensure!(
        error["_tag"] == "EnvironmentAuthorizationError"
            && error["requiredScope"] == "orchestration:operate",
        "wrong authorization rejection"
    );
    s.record("scope-denied", frame)?;
    let revoke = s
        .http
        .post(s.url("/api/auth/clients/revoke"))
        .header(COOKIE, cookie)
        .json(&json!({"sessionId":bearer.id}));
    s.simple("revoke", revoke, 200).await?;
    s.socket(&scoped, None, true).await?;
    Ok(rpc)
}

fn upload_input() -> Value {
    json!({"type":"file","name":"test.txt","mimeType":"text/plain","sizeBytes":CONTENT.len()})
}

fn success<'a>(frame: &'a Value, method: &str) -> Result<&'a Value> {
    ensure!(
        frame["exit"]["_tag"] == "Success",
        "{method}: expected successful RPC exit"
    );
    frame["exit"].get("value").context("missing RPC value")
}

async fn assets(s: &mut Server, rpc: &mut Rpc) -> Result<()> {
    let mut frame = rpc
        .call(WS_METHOD_ATTACHMENTS_CREATE_UPLOAD_URL, upload_input())
        .await?;
    let result = success(&frame, WS_METHOD_ATTACHMENTS_CREATE_UPLOAD_URL)?;
    serde_json::from_value::<AttachmentCreateUploadUrlResult>(result.clone())
        .map_err(|_| anyhow::anyhow!("invalid upload URL result"))?;
    let id = string(result, "attachmentId")?.to_owned();
    ensure!(
        id.strip_prefix("pending-")
            .and_then(|v| v.strip_suffix("-txt"))
            .is_some_and(|v| uuid::Uuid::try_parse(v).is_ok()),
        "invalid attachment ID"
    );
    s.norm.bind(&id, "attachment")?;
    let url = string(result, "relativeUrl")?.to_owned();
    let claims = s.asset_claims(
        url.strip_prefix("/api/attachments/upload/")
            .context("invalid upload path")?,
    )?;
    ensure!(
        claims["attachmentId"] == id
            && claims["expiresAt"] == result["expiresAt"]
            && claims["kind"] == "attachment-upload",
        "upload claims mismatch"
    );
    frame["exit"]["value"]["relativeUrl"] = claims;
    s.record(WS_METHOD_ATTACHMENTS_CREATE_UPLOAD_URL, frame)?;
    let post = s
        .http
        .post(s.url(&url))
        .header("content-type", "text/plain")
        .body(CONTENT);
    ensure!(
        s.simple("upload", post, 204).await?.is_null(),
        "unexpected upload response"
    );
    let mut frame=rpc.call(WS_METHOD_ASSETS_CREATE_URL,json!({"resource":{"_tag":"attachment","attachmentId":id,"fileName":"test.txt","mimeType":"text/plain"}})).await?;
    let result = success(&frame, WS_METHOD_ASSETS_CREATE_URL)?;
    serde_json::from_value::<AssetCreateUrlResult>(result.clone())
        .map_err(|_| anyhow::anyhow!("invalid asset URL result"))?;
    let url = string(result, "relativeUrl")?.to_owned();
    let (token, name) = url
        .strip_prefix("/api/assets/")
        .and_then(|v| v.split_once('/'))
        .context("invalid asset path")?;
    let claims = s.asset_claims(token)?;
    ensure!(
        claims["attachmentId"] == id && claims["expiresAt"] == result["expiresAt"],
        "asset claims mismatch"
    );
    frame["exit"]["value"]["relativeUrl"] = json!({"claims":claims,"name":name});
    s.record(WS_METHOD_ASSETS_CREATE_URL, frame)?;
    let body = s.simple("asset", s.http.get(s.url(&url)), 200).await?;
    ensure!(
        body["bytes"] == hex::encode(CONTENT),
        "asset content mismatch"
    );
    Ok(())
}

async fn dispatch(s: &mut Server, rpc: &mut Rpc, command: &Value) -> Result<u64> {
    let frame = rpc
        .call(WS_METHOD_ORCHESTRATION_DISPATCH_COMMAND, command.clone())
        .await?;
    let sequence = success(&frame, WS_METHOD_ORCHESTRATION_DISPATCH_COMMAND)?["sequence"]
        .as_u64()
        .context("missing result sequence")?;
    s.record(WS_METHOD_ORCHESTRATION_DISPATCH_COMMAND, frame)?;
    Ok(sequence)
}

async fn replay(s: &mut Server, rpc: &mut Rpc, cursor: u64) -> Result<()> {
    let items=rpc.stream(WS_METHOD_ORCHESTRATION_SUBSCRIBE_THREAD,json!({"threadId":"parity-thread","afterSequence":cursor,"requestCompletionMarker":true})).await?;
    ensure!(
        items.len() == 4
            && items[0]["event"]["type"] == "thread.pinned"
            && items[1]["event"]["type"] == "thread.unpinned"
            && items[0]["sequence"] == cursor + 1
            && items[1]["sequence"] == cursor + 2
            && items[2]["kind"] == "synchronized",
        "incomplete or reordered replay"
    );
    s.record(
        WS_METHOD_ORCHESTRATION_SUBSCRIBE_THREAD,
        Value::Array(items),
    )
}

async fn orchestration(s: &mut Server, rpc: &mut Rpc) -> Result<(Value, u64)> {
    let events = rpc
        .stream(
            WS_METHOD_ORCHESTRATION_SUBSCRIBE_SHELL,
            json!({"requestCompletionMarker":true}),
        )
        .await?;
    ensure!(
        events[0]["kind"] == "snapshot" && events[1]["kind"] == "synchronized",
        "missing initial shell stream"
    );
    s.record(
        WS_METHOD_ORCHESTRATION_SUBSCRIBE_SHELL,
        Value::Array(events),
    )?;
    let frame = rpc.call("projects.ensureScratch", json!({})).await?;
    let project = string(success(&frame, "projects.ensureScratch")?, "projectId")?.to_owned();
    s.norm.uuid(&project, "project")?;
    s.record("projects.ensureScratch", frame)?;
    let command = json!({"type":"thread.create","createdBy":"user","creationSource":"web","commandId":"parity-create","threadId":"parity-thread","projectId":project,"title":"Parity","modelSelection":{"instanceId":"codex","model":"test"},"runtimeMode":"full-access","interactionMode":"default","branch":null,"worktreePath":null});
    let sequence = dispatch(s, rpc, &command).await?;
    ensure!(
        dispatch(s, rpc, &command).await? == sequence,
        "duplicate command created another effect"
    );
    for op in ["pin", "unpin"] {
        let cmd = json!({"type":format!("thread.{op}"),"commandId":format!("parity-{op}"),"threadId":"parity-thread"});
        dispatch(s, rpc, &cmd).await?;
    }
    replay(s, rpc, sequence).await?;
    Ok((command, sequence))
}

async fn plans(
    s: &mut Server,
    rpc: &mut Rpc,
    project: &Value,
    checks: &mut Vec<Value>,
) -> Result<()> {
    let config = rpc.call(WS_METHOD_SERVER_GET_CONFIG, json!({})).await?;
    ensure!(
        success(&config, WS_METHOD_SERVER_GET_CONFIG)?["executionPlansV1"] == true,
        "missing executionPlansV1"
    );
    s.record(WS_METHOD_SERVER_GET_CONFIG, config)?;
    let fixture: Value = serde_json::from_str(include_str!(
        "../../canicode-protocol/tests/fixtures/bridge/positive/execution_plans.json"
    ))?;
    let commissioning: Value = serde_json::from_str(include_str!(
        "../../canicode-protocol/tests/fixtures/bridge/positive/execution_plans_commissioning.json"
    ))?;
    for tag in EXECUTION_PLANS_WS_METHODS {
        let mut payload = if tag == WS_METHOD_EXECUTION_PLANS_COMMISSIONING {
            commissioning["input"].clone()
        } else {
            fixture[format!("{}Input", tag.strip_prefix("executionPlans.").unwrap())].clone()
        };
        ensure!(payload.is_object(), "missing fixture for {tag}");
        payload["projectId"] = project.clone();
        if tag == WS_METHOD_EXECUTION_PLANS_SET_DEFAULTS {
            payload["expectedRevision"] = json!(0);
            payload["defaults"] = json!([]);
        }
        let frame = rpc.call(tag, payload).await?;
        if tag == WS_METHOD_EXECUTION_PLANS_PREPARE {
            ensure!(
                frame["exit"]["cause"][0]["error"]["_tag"] == "ExecutionPlanStaleResolutionError",
                "expected stale resolution error"
            );
        } else {
            let value = success(&frame, tag)?;
            if tag == WS_METHOD_EXECUTION_PLANS_COMMISSIONING {
                serde_json::from_value::<
                    canicode_protocol::execution_plans::ExecutionPlansCommissioningResult,
                >(value.clone())
                .map_err(|_| anyhow::anyhow!("invalid commissioning result"))?;
            }
        }
        s.record(tag, frame)?;
        checks.push(s.checkpoint(tag)?);
    }
    Ok(())
}

async fn run(mut s: Server, p4a: bool, key: &ProofKey, checks: &mut Vec<Value>) -> Result<()> {
    let initial = s.start().await?;
    descriptor(&mut s).await.context("descriptor")?;
    let cookie = browser(&mut s, &initial).await.context("browser")?;
    checks.push(s.checkpoint("storage-descriptor-cookie")?);
    let bearer = exchange(&mut s, &cookie, None).await.context("bearer")?;
    checks.push(s.checkpoint("bearer")?);
    let dpop = exchange(&mut s, &cookie, Some(key)).await.context("DPoP")?;
    checks.push(s.checkpoint("DPoP")?);
    let mut rpc = tickets(&mut s, &cookie, key, &bearer, &dpop)
        .await
        .context("tickets")?;
    checks.push(s.checkpoint("tickets")?);
    assets(&mut s, &mut rpc)
        .await
        .context("assets and upload")?;
    checks.push(s.checkpoint("assets-upload")?);
    let created = if p4a {
        None
    } else {
        let created = orchestration(&mut s, &mut rpc)
            .await
            .context("orchestration")?;
        checks.push(s.checkpoint("ordered-events-receipts")?);
        Some(created)
    };
    drop(rpc);
    s.stop().await?;
    checks.push(s.checkpoint("shutdown")?);
    s.start().await?;
    descriptor(&mut s).await?;
    let req = s
        .http
        .get(s.url(ROUTE_AUTH_SESSION))
        .header(COOKIE, &cookie);
    let state = s.simple("restart-session", req, 200).await?;
    ensure!(
        state["authenticated"] == true,
        "session lost across restart"
    );
    checks.push(s.checkpoint("restart")?);
    let plan_result = if let Some((command, seq)) = created {
        let ticket = ticket(&mut s, "/rpc", &cookie, None).await?;
        let mut rpc = s
            .socket(&ticket, None, false)
            .await?
            .context("missing restarted socket")?;
        ensure!(
            dispatch(&mut s, &mut rpc, &command).await? == seq,
            "lost receipt after restart"
        );
        replay(&mut s, &mut rpc, seq).await?;
        checks.push(s.checkpoint("restart-receipt-replay")?);
        plans(&mut s, &mut rpc, &command["projectId"], checks).await
    } else {
        Ok(())
    };
    s.stop().await?;
    checks.push(s.checkpoint("final-shutdown")?);
    let audit = s.audit().await;
    match (plan_result, audit) {
        (Err(plan), Err(audit)) => bail!("{plan:#}; {audit:#}"),
        (plan, report) => {
            checks.push(report?);
            plan
        }
    }
}

fn matrix(p4a: bool) -> Vec<&'static str> {
    let mut cases = vec![
        "storage-descriptor-cookie",
        "bearer",
        "DPoP",
        "tickets",
        "assets-upload",
    ];
    if !p4a {
        cases.push("ordered-events-receipts");
    }
    cases.extend(["shutdown", "restart"]);
    if !p4a {
        cases.push("restart-receipt-replay");
        cases.extend(EXECUTION_PLANS_WS_METHODS);
    }
    cases.extend(["final-shutdown", "audit-db"]);
    cases
}

async fn parity(p4a: bool) -> Result<()> {
    contract()?;
    self_checks()?;
    let reference = binary("CANICODE_REFERENCE_BIN")?;
    let candidate = binary("CANICODE_CANDIDATE_BIN")?;
    let a = reference.metadata()?;
    let b = candidate.metadata()?;
    ensure!(
        (a.dev(), a.ino()) != (b.dev(), b.ino()),
        "reference and candidate must be distinct executables"
    );
    let reference = Server::new(reference)?;
    let candidate = Server::new(candidate)?;
    let key = ProofKey::new();
    let (mut a, mut b) = (vec![], vec![]);
    let (reference, candidate) = tokio::join!(
        run(reference, p4a, &key, &mut a),
        run(candidate, p4a, &key, &mut b)
    );
    let expected = matrix(p4a);
    let mut passed = 0;
    if let Err(e) = &reference {
        eprintln!("reference stopped after {} checkpoints: {e:#}", a.len());
    }
    if let Err(e) = &candidate {
        eprintln!("candidate stopped after {} checkpoints: {e:#}", b.len());
    }
    for (left, right) in a.iter().zip(&b) {
        compare(left, right).with_context(|| format!("scenario {}", left["scenario"]))?;
        passed += 1;
    }
    println!(
        "{passed}/{} parity checkpoints and 5/5 negative controls passed",
        expected.len()
    );
    reference.context("reference")?;
    candidate.context("candidate")?;
    ensure!(
        a.len() == b.len()
            && a.iter()
                .map(|case| case["scenario"].as_str())
                .eq(expected.into_iter().map(Some)),
        "missing, repeated or out-of-order scenario"
    );
    Ok(())
}

// Cargo auto-discovers this integration target with libtest enabled. Own the entry
// point because stable libtest rejects --suite before dispatching any test.
#[unsafe(no_mangle)]
pub extern "C" fn main() -> i32 {
    let result = std::panic::catch_unwind(|| -> Result<()> {
        let args: Vec<_> = std::env::args()
            .skip(1)
            .filter(|s| s != "--quiet" && s != "-q")
            .collect();
        let p4a = match args.as_slice() {
            [] => false,
            [s] if s == "p4a" => true,
            [s, name] if s == "--suite" && name == "p4a" => true,
            _ => bail!("expected no arguments or --suite p4a"),
        };
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?
            .block_on(parity(p4a))
    });
    match result {
        Ok(Ok(())) => 0,
        Ok(Err(e)) => {
            eprintln!("parity failed: {e:#}");
            1
        }
        Err(_) => 1,
    }
}
