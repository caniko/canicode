use std::collections::HashMap;
use std::path::Path;

use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use chrono::{DateTime, NaiveDateTime, Utc};
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

// Diagnostics must not dump a response, a secret, or a filename supplied by a server.
pub fn compare(left: &Value, right: &Value) -> Result<()> {
    fn walk(a: &Value, b: &Value) -> Result<()> {
        match (a, b) {
            (Value::Object(a), Value::Object(b)) => {
                ensure!(a.len() == b.len(), "object keys differ");
                for (key, v) in a {
                    walk(v, b.get(key).context("object keys differ")?).with_context(|| {
                        if key.len() <= 48
                            && key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
                        {
                            key.clone()
                        } else {
                            "dynamic key".into()
                        }
                    })?;
                }
            }
            (Value::Array(a), Value::Array(b)) => {
                ensure!(
                    a.len() == b.len(),
                    "item counts differ: {} vs {}",
                    a.len(),
                    b.len()
                );
                for (i, (x, y)) in a.iter().zip(b).enumerate() {
                    walk(x, y).with_context(|| format!("item {i}"))?;
                }
            }
            _ => ensure!(a == b, "values differ"),
        }
        Ok(())
    }
    walk(left, right)
}

pub fn string<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .context("missing string field")
}

pub fn millis(text: &str) -> Result<i64> {
    Ok(DateTime::parse_from_rfc3339(text)
        .context("invalid timestamp")?
        .timestamp_millis())
}

pub fn signed_payload(token: &str, signing_key: &[u8]) -> Result<Value> {
    let (body, signature) = token.split_once('.').context("missing signature")?;
    let bytes = B64
        .decode(signature)
        .context("invalid signature encoding")?;
    ensure!(bytes.len() == 32, "invalid signature length");
    let mut mac = Hmac::<Sha256>::new_from_slice(signing_key)?;
    mac.update(body.as_bytes());
    mac.verify_slice(&bytes)
        .context("credential signature mismatch")?;
    let claims: Value = serde_json::from_slice(&B64.decode(body)?)
        .map_err(|_| anyhow::anyhow!("invalid signed payload"))?;
    ensure!(claims.is_object(), "missing claims");
    Ok(claims)
}

pub struct Normalizer {
    root: String,
    port: u16,
    ids: HashMap<String, String>,
    times: HashMap<String, Vec<i64>>,
    secrets: HashMap<[u8; 32], usize>,
}

impl Normalizer {
    pub fn new(root: &Path, port: u16) -> Self {
        Self {
            root: root.to_str().expect("UTF-8 test root").to_owned(),
            port,
            ids: HashMap::new(),
            times: HashMap::new(),
            secrets: HashMap::new(),
        }
    }

    pub fn bind(&mut self, raw: &str, label: &str) -> Result<()> {
        ensure!(
            !raw.is_empty() && !raw.starts_with('$'),
            "invalid generated identifier"
        );
        let canonical = format!("${label}");
        if let Some(old) = self.ids.get(raw) {
            ensure!(old == &canonical, "generated identifier reused");
        } else {
            ensure!(
                !self.ids.values().any(|id| id == &canonical),
                "identifier changed: {label}"
            );
            self.ids.insert(raw.to_owned(), canonical);
        }
        Ok(())
    }

    pub fn uuid(&mut self, raw: &str, label: &str) -> Result<()> {
        ensure!(
            Uuid::try_parse(raw).is_ok_and(|v| !v.is_nil()),
            "invalid UUID: {label}"
        );
        self.bind(raw, label)
    }

    pub fn secret(&mut self, raw: &[u8]) -> Result<Value> {
        ensure!(
            raw.len() >= 12 && !raw.iter().all(|c| *c == raw[0]),
            "invalid credential"
        );
        let next = self.secrets.len();
        let index = self
            .secrets
            .entry(Sha256::digest(raw).into())
            .or_insert(next);
        Ok(json!({"credentialRef": *index}))
    }

    // Independent clocks can tick in the same millisecond. Intern by semantic clock,
    // not globally: collisions between e.g. two different providers are incidental.
    fn time(&mut self, clock: &str, t: i64) -> Result<Value> {
        ensure!(
            t.abs_diff(Utc::now().timestamp_millis()) < 366 * 86_400_000,
            "timestamp outside test epoch"
        );
        let seen = self.times.entry(clock.to_owned()).or_default();
        let index = match seen.iter().position(|v| *v == t) {
            Some(i) => i,
            None => {
                seen.push(t);
                seen.len() - 1
            }
        };
        Ok(json!({"timeRef":index}))
    }

    pub fn attachment_path(&self, name: &str) -> String {
        if let Some((id, extension)) = name.rsplit_once('.')
            && let Some(alias) = self.ids.get(id)
            && alias == "$attachment"
        {
            return format!("{alias}.{extension}");
        }
        name.to_owned()
    }

    fn event_id(&mut self, text: &str) -> Result<String> {
        let (prefix, uuid) = text.rsplit_once(':').context("invalid event ID")?;
        ensure!(prefix.starts_with("event:"), "invalid event prefix");
        if !self.ids.contains_key(uuid) {
            self.uuid(uuid, &format!("event-{}", self.ids.len()))?;
        }
        Ok(format!("{}:{}", self.project_ref(prefix), self.ids[uuid]))
    }

    fn project_ref(&self, text: &str) -> String {
        if let Some((id, alias)) = self.ids.iter().find(|(_, v)| *v == "$project") {
            return text.replace(id, alias);
        }
        text.to_owned()
    }

    fn is_clock(scope: &str, key: &str) -> bool {
        let (source, path) = scope.split_once('/').unwrap_or((scope, ""));
        let tail = path.split_once('/').map_or("", |(_, tail)| tail);
        match (source, key) {
            ("server.json", "startedAt") | ("maintenance", "compactedAt") => path.is_empty(),
            (
                "browser" | "cookie-session" | "scoped-session" | "restart-session" | "pair"
                | "ticket",
                "expiresAt",
            ) => matches!(path, "" | "body"),
            ("browser", "iat" | "exp") => path == "cookie",
            ("Bearer" | "DPoP", "iat" | "exp") => path == "access_token",
            ("ticket", "iat" | "exp") => path == "ticket",
            ("assets.createUrl" | "attachments.createUploadUrl", "expiresAt") => matches!(
                path,
                "exit/value" | "exit/value/relativeUrl" | "exit/value/relativeUrl/claims"
            ),
            ("server.getConfig", "serverTime") => path == "exit/value",
            ("server.getConfig", "checkedAt") => path
                .strip_prefix("exit/value/providers/")
                .is_some_and(|provider| {
                    let (_, rest) = provider.split_once('/').unwrap_or((provider, ""));
                    matches!(rest, "" | "versionAdvisory" | "usageLimits")
                }),
            ("base", "checkedAt") => {
                path.starts_with("caches/")
                    && matches!(
                        tail.split_once('/').map(|(_, v)| v),
                        None | Some("versionAdvisory" | "usageLimits")
                    )
            }
            ("base", "consumed_at") => path.starts_with("userdata/secrets/dpop-proof-"),
            ("auth_pairing_links", "created_at" | "consumed_at" | "expires_at" | "revoked_at")
            | ("auth_sessions", "issued_at" | "expires_at" | "last_connected_at" | "revoked_at")
            | ("orchestration_command_receipts", "accepted_at")
            | ("orchestration_events", "occurred_at")
            | (
                "projection_projects" | "orchestration_v2_projection_threads",
                "created_at" | "updated_at",
            )
            | (
                "orchestration_v2_projection_metadata" | "execution_plan_role_defaults",
                "updated_at",
            ) => tail.is_empty(),
            (
                "orchestration_events" | "orchestration_v2_projection_threads",
                "createdAt" | "updatedAt" | "pinnedAt",
            ) => tail == "payload_json/json",
            ("orchestration.subscribeThread", "occurredAt") => tail == "event",
            ("orchestration.subscribeThread", "createdAt" | "updatedAt" | "pinnedAt") => {
                tail == "event/payload"
            }
            _ => false,
        }
    }

    pub fn normalize(&mut self, scope: &str, value: &mut Value) -> Result<()> {
        if scope.starts_with("auth_pairing_links/")
            && value["subject"] == "administrative-bootstrap"
            && value.get("credential").is_some()
        {
            let credential = string(value, "credential")?;
            let index = self
                .secrets
                .get(&<[u8; 32]>::from(Sha256::digest(credential.as_bytes())))
                .context("unknown bootstrap credential")?;
            self.uuid(string(value, "id")?, &format!("bootstrap-{index}"))?;
        }
        match value {
            Value::Array(items) => {
                for (i, item) in items.iter_mut().enumerate() {
                    self.normalize(&format!("{scope}/{i}"), item)?;
                }
            }
            Value::Object(map) => {
                for (field, v) in map {
                    if v.is_null() {
                        continue;
                    }
                    let key = field.as_str();
                    let text = v.as_str().unwrap_or_default();
                    match key {
                        "fiberId"
                            if (scope.starts_with("orchestration.subscribeThread/")
                                || scope.starts_with("orchestration.subscribeShell/"))
                                && scope.ends_with("/exit/cause/0") =>
                        {
                            let id = v.as_u64().context("invalid interrupt fiber ID")?;
                            ensure!(id > 0, "invalid interrupt fiber ID");
                            let name = format!("fiber:{id}");
                            if !self.ids.contains_key(&name) {
                                self.bind(&name, &format!("fiber-{}", self.ids.len()))?;
                            }
                            *v = json!(self.ids[&name]);
                        }
                        "id" if scope.starts_with("orchestration.subscribeThread/")
                            && scope.ends_with("/event") =>
                        {
                            *v = json!(self.event_id(text)?);
                        }
                        "id"
                        | "session_id"
                        | "sessionId"
                        | "sid"
                        | "environmentId"
                        | "ownerId"
                        | "project_id"
                        | "projectId"
                        | "aggregate_id"
                        | "stream_id"
                        | "attachmentId"
                        | "proof_key_thumbprint"
                        | "jkt"
                        | "sessionCookieName" => {
                            if let Some(alias) = self.ids.get(text) {
                                *v = json!(alias);
                            }
                        }
                        "command_id" | "correlation_id" | "commandId" | "correlationId"
                            if v.is_string() =>
                        {
                            *v = json!(self.project_ref(text));
                        }
                        "event_id" | "causation_event_id"
                            if scope.starts_with("orchestration_events/")
                                && text.starts_with("event:") =>
                        {
                            *v = json!(self.event_id(text)?);
                        }
                        "workspaceRoot"
                        | "workspace_root"
                        | "cwd"
                        | "keybindingsConfigPath"
                        | "logsDirectoryPath"
                        | "scratchWorkspaceRoot"
                        | "newProjectsRoot"
                        | "groupKey"
                        | "databasePath"
                        | "db"
                            if text.contains(&self.root) =>
                        {
                            *v = json!(text.replace(&self.root, "$ROOT"));
                        }
                        "resolvedRepositoryIdentityRoots" => {
                            for path in v.as_array_mut().context("invalid identity roots")? {
                                *path = json!(
                                    path.as_str()
                                        .context("invalid identity root")?
                                        .replace(&self.root, "$ROOT")
                                );
                            }
                        }
                        "workspaceBasisEpoch"
                            if scope.starts_with("server.getConfig/exit/value/providers/")
                                && text.split('-').count() == 3
                                && text.split('-').all(|n| n.parse::<u64>().is_ok()) =>
                        {
                            if !self.ids.contains_key(text) {
                                self.bind(text, &format!("epoch-{}", self.ids.len()))?;
                            }
                            *v = json!(self.ids[text]);
                        }
                        "created_at" if scope.starts_with("effect_sql_migrations/") => {
                            let time = NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M:%S")?;
                            *v = self.time(scope, time.and_utc().timestamp_millis())?;
                        }
                        _ if Self::is_clock(scope, key) => {
                            let t = if let Some(t) = v.as_i64() {
                                t
                            } else {
                                millis(text)?
                            };
                            if !matches!(key, "expiresAt" | "expires_at" | "exp") {
                                ensure!(
                                    t.abs_diff(Utc::now().timestamp_millis()) < 120_000,
                                    "stale clock"
                                );
                            }
                            let time = self.time(&format!("{scope}/{key}"), t)?;
                            *v = if v.is_string() {
                                json!({"iso":time})
                            } else {
                                time
                            };
                        }
                        "port" if scope == "server.json" => {
                            ensure!(*v == self.port, "wrong runtime port");
                            *v = json!("$PORT");
                        }
                        "origin" if scope == "server.json" => {
                            ensure!(
                                text == format!("http://127.0.0.1:{}", self.port),
                                "wrong runtime origin"
                            );
                            *v = json!("$ORIGIN");
                        }
                        "credential" if scope.starts_with("auth_pairing_links/") => {
                            *v = self.secret(text.as_bytes())?;
                        }
                        "access_token" | "ticket" | "credential" if v.is_string() => {
                            bail!("unvalidated credential in observation")
                        }
                        _ if v.is_array() || v.is_object() => {
                            self.normalize(&format!("{scope}/{key}"), v)?
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }
}
