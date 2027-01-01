use std::os::unix::fs::PermissionsExt;
use std::{
    env, fs,
    net::TcpListener,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use anyhow::{Context, Result, anyhow, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use canicode_protocol::{
    CLIENT_CAPABILITIES_QUERY_PARAM, ClientCapabilities, PROTOCOL_HEADER, PROTOCOL_QUERY_PARAM,
    PROTOCOL_VERSION_TEXT, rpc::RpcFromServer,
};
use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use nix::{
    sys::signal::{Signal, kill},
    unistd::Pid,
};
use p256::ecdsa::{Signature, SigningKey, signature::Signer};
use regex::Regex;
use reqwest::{Client, RequestBuilder, header::HeaderMap};
use rusqlite::{Connection, OpenFlags, types::ValueRef};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    net::TcpStream,
    process::{Child, Command},
    time::timeout,
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Error, Message, client::IntoClientRequest},
};
use uuid::Uuid;
use walkdir::WalkDir;

use super::normalizer::{Normalizer, compare, millis, signed_payload, string};

const LIMIT: Duration = Duration::from_secs(30);
const DATABASE: &str = "base/userdata/statev2.sqlite";
const P5: [&str; 7] = [
    "execution_runs",
    "execution_run_nodes",
    "execution_run_events",
    "execution_run_inputs",
    "execution_run_revisions",
    "canicode_invocations",
    "canicode_execution_evidence",
];
const FINGERPRINT: &str = "34e01a1e5068727d84d2c7a5a7d60401c3f9a1d625a5059684419ca77616638a";

pub fn binary(var: &str) -> Result<PathBuf> {
    let path = PathBuf::from(env::var_os(var).with_context(|| format!("missing {var}"))?);
    ensure!(
        path.is_absolute() && path.is_file() && path.metadata()?.permissions().mode() & 0o111 != 0,
        "{var} must be an absolute executable file"
    );
    Ok(path)
}

pub struct ProofKey(SigningKey);

impl ProofKey {
    pub fn new() -> Self {
        Self(SigningKey::random(
            &mut p256::elliptic_curve::rand_core::OsRng,
        ))
    }

    fn jwk(&self) -> Value {
        let point = self.0.verifying_key().to_encoded_point(false);
        json!({"kty":"EC","crv":"P-256","x":B64.encode(point.x().unwrap()),"y":B64.encode(point.y().unwrap())})
    }

    pub fn thumbprint(&self) -> String {
        B64.encode(Sha256::digest(self.jwk().to_string()))
    }

    fn proof(&self, method: &str, url: &str, token: Option<&str>, jti: Uuid, iat: i64) -> String {
        let header = json!({"typ":"dpop+jwt","alg":"ES256","jwk":self.jwk()});
        let mut claims = json!({"htm":method,"htu":url,"jti":jti,"iat":iat});
        if let Some(t) = token {
            claims["ath"] = json!(B64.encode(Sha256::digest(t)));
        }
        let data = format!(
            "{}.{}",
            B64.encode(header.to_string()),
            B64.encode(claims.to_string())
        );
        let signature: Signature = self.0.sign(data.as_bytes());
        format!(
            "{data}.{}",
            B64.encode(signature.normalize_s().unwrap_or(signature).to_bytes())
        )
    }
}

pub struct Server {
    binary: PathBuf,
    home: TempDir,
    process: Option<Child>,
    port: u16,
    pub http: Client,
    pub norm: Normalizer,
    pub observations: Vec<Value>,
    generation: usize,
    proofs: Vec<(String, String)>,
}

impl Server {
    pub fn new(binary: PathBuf) -> Result<Self> {
        let home = tempfile::tempdir()?;
        let port = TcpListener::bind("127.0.0.1:0")?.local_addr()?.port();
        let http = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(LIMIT)
            .build()?;
        let norm = Normalizer::new(home.path(), port);
        Ok(Self {
            binary,
            home,
            process: None,
            port,
            http,
            norm,
            observations: vec![],
            generation: 0,
            proofs: vec![],
        })
    }

    fn command(&self) -> Command {
        let root = self.home.path();
        let mut cmd = Command::new(&self.binary);
        let path = env::var_os("PATH").unwrap_or_default();
        let node_dir =
            env::split_paths(&path).find(|p| p.is_absolute() && p.join("node").is_file());
        cmd.env_clear()
            .env("HOME", root)
            .env("CANICODE_HOME", root.join("base"))
            .env("T3CODE_HOME", root.join("base"))
            .env("PATH", node_dir.unwrap_or_default())
            .env("NODE_DISABLE_COMPILE_CACHE", "1")
            .env("NO_COLOR", "1")
            .env("SHELL", "/bin/sh")
            .current_dir(root)
            .stdin(Stdio::null())
            .kill_on_drop(true);
        cmd
    }

    pub fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{path}", self.port)
    }

    pub fn cookie_name(&mut self, name: &str) -> Result<()> {
        let hash = hex::encode(Sha256::digest(
            self.home
                .path()
                .join("base/userdata")
                .as_os_str()
                .as_encoded_bytes(),
        ));
        ensure!(
            name == format!("t3_session_{}_{}", self.port, &hash[..12]),
            "wrong instance cookie"
        );
        self.norm.bind(name, "cookie")
    }

    pub fn proof(
        &mut self,
        key: &ProofKey,
        method: &str,
        url: &str,
        token: Option<&str>,
    ) -> Result<String> {
        let jti = Uuid::new_v4();
        let iat = Utc::now().timestamp();
        let thumb = key.thumbprint();
        let digest = B64.encode(Sha256::digest(format!("{thumb}:{jti}")));
        let marker = format!("base/userdata/secrets/dpop-proof-{digest}.bin");
        self.proofs.push((
            marker,
            format!("thumbprint={thumb}\njti={jti}\niat={iat}\nconsumedAt="),
        ));
        Ok(key.proof(method, url, token, jti, iat))
    }

    pub async fn start(&mut self) -> Result<String> {
        ensure!(self.process.is_none(), "already running");
        let mut child = self
            .command()
            .args([
                "serve",
                "--host",
                "127.0.0.1",
                "--port",
                &self.port.to_string(),
                "--base-dir",
            ])
            .arg(self.home.path().join("base"))
            .args(["--no-browser", "--log-level", "error"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .context("launch serve")?;
        let mut lines = BufReader::new(child.stdout.take().context("no startup pipe")?).lines();
        let token = timeout(LIMIT, async {
            while let Some(line) = lines.next_line().await? {
                let line = line.trim();
                if let Some(link) = line
                    .strip_prefix("Pairing URL: ")
                    .or_else(|| line.strip_prefix("pairingUrl: "))
                {
                    let url = url::Url::parse(link)?;
                    ensure!(
                        url.origin().ascii_serialization() == self.url("") && url.path() == "/pair",
                        "invalid pairing origin"
                    );
                    return url
                        .fragment()
                        .and_then(|f| f.strip_prefix("token="))
                        .map(str::to_owned)
                        .context("missing startup credential");
                }
            }
            bail!("serve exited without a pairing URL")
        })
        .await
        .context("serve readiness timeout")??;
        tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
        self.process = Some(child);
        self.generation += 1;
        let credential = self.norm.secret(token.as_bytes())?;
        self.observations
            .push(json!({"serve":"ready","credential":credential}));
        Ok(token)
    }

    pub async fn stop(&mut self) -> Result<()> {
        let mut child = self.process.take().context("server not running")?;
        kill(
            Pid::from_raw(child.id().context("server exited")? as i32),
            Signal::SIGTERM,
        )?;
        let status = timeout(LIMIT, child.wait())
            .await
            .context("shutdown timeout")??;
        // The Effect CLI reports an orderly interrupt as 130; compare the exact exit below.
        ensure!(
            matches!(status.code(), Some(0 | 130)),
            "server did not stop cleanly: {status}"
        );
        self.observations.push(json!({"serveExit":status.code()}));
        Ok(())
    }

    pub fn record(&mut self, step: &str, mut data: Value) -> Result<()> {
        self.norm
            .normalize(step, &mut data)
            .with_context(|| format!("normalize {step}"))?;
        self.observations.push(json!({"step":step,"data":data}));
        Ok(())
    }

    pub fn asset_claims(&self, token: &str) -> Result<Value> {
        let key = fs::read(
            self.home
                .path()
                .join("base/userdata/secrets/asset-access-signing-key.bin"),
        )?;
        signed_payload(token, &key)
    }

    pub fn credential(&self, token: &str, kind: &str) -> Result<Value> {
        let key = fs::read(
            self.home
                .path()
                .join("base/userdata/secrets/server-signing-key.bin"),
        )?;
        let mut claims = signed_payload(token, &key)?;
        ensure!(
            claims["v"] == 1 && claims["kind"] == kind,
            "invalid credential kind"
        );
        let iat = claims["iat"].as_i64().context("missing iat")?;
        let exp = claims["exp"].as_i64().context("missing exp")?;
        let now = Utc::now().timestamp_millis();
        ensure!(
            iat.abs_diff(now) < 60_000 && exp > now,
            "invalid credential lifetime"
        );
        ensure!(claims.get("ttlMs").is_none(), "unexpected credential field");
        claims["ttlMs"] = json!(exp - iat);
        Ok(claims)
    }

    pub async fn request(
        &mut self,
        step: &str,
        request: RequestBuilder,
        status: u16,
    ) -> Result<(Value, Option<String>)> {
        let response = request
            .header(PROTOCOL_HEADER, PROTOCOL_VERSION_TEXT)
            .send()
            .await
            .map_err(|e| e.without_url())
            .with_context(|| format!("request {step}"))?;
        ensure!(
            response.status().as_u16() == status,
            "{step}: expected {status}, got {}",
            response.status().as_u16()
        );
        let cookie = response
            .headers()
            .get("set-cookie")
            .map(|h| h.to_str().map(str::to_owned))
            .transpose()?;
        let headers = http_headers(response.headers())?;
        let bytes = response.bytes().await.map_err(|e| e.without_url())?;
        let body = if bytes.is_empty() {
            Value::Null
        } else if headers["content-type"]
            .as_str()
            .is_some_and(|s| s.starts_with("application/json"))
        {
            serde_json::from_slice(&bytes).map_err(|_| anyhow!("{step}: invalid JSON"))?
        } else {
            json!({"bytes":hex::encode(bytes)})
        };
        ensure!(
            cookie.is_none() || step == "browser",
            "unexpected Set-Cookie"
        );
        self.record(step, json!({"status":status,"headers":headers}))?;
        Ok((body, cookie))
    }

    pub async fn simple(
        &mut self,
        step: &str,
        request: RequestBuilder,
        status: u16,
    ) -> Result<Value> {
        let (body, _) = self.request(step, request, status).await?;
        self.record(step, body.clone())?;
        Ok(body)
    }

    pub async fn socket(
        &mut self,
        ticket: &str,
        proof: Option<&str>,
        reject: bool,
    ) -> Result<Option<Rpc>> {
        let mut url = format!(
            "ws://127.0.0.1:{}/ws?{PROTOCOL_QUERY_PARAM}={PROTOCOL_VERSION_TEXT}&{CLIENT_CAPABILITIES_QUERY_PARAM}={}&wsTicket={ticket}",
            self.port,
            ClientCapabilities::all().to_query_param()
        );
        if let Some(proof) = proof {
            url.push_str("&dpop=");
            url.push_str(proof);
        }
        let mut request = url
            .into_client_request()
            .map_err(|_| anyhow!("invalid upgrade"))?;
        request
            .headers_mut()
            .insert(PROTOCOL_HEADER, PROTOCOL_VERSION_TEXT.parse()?);
        match timeout(LIMIT, connect_async(request)).await? {
            Ok((socket, response)) if !reject => {
                ensure!(response.status() == 101, "upgrade failed");
                // tungstenite verifies the challenge response before returning the socket.
                let mut headers = http_headers(response.headers())?;
                ensure!(
                    headers["sec-websocket-accept"].is_string(),
                    "missing upgrade challenge response"
                );
                headers["sec-websocket-accept"] = json!("$verified");
                self.record("ws", json!({"status":101,"headers":headers}))?;
                Ok(Some(Rpc {
                    socket,
                    sequence: 0,
                    id: String::new(),
                }))
            }
            Err(Error::Http(response)) if reject => {
                ensure!(
                    response.status() == 401,
                    "expected ticket rejection, got {}",
                    response.status()
                );
                let body: Value = serde_json::from_slice(
                    response
                        .body()
                        .as_deref()
                        .context("missing upgrade error")?,
                )
                .map_err(|_| anyhow!("invalid upgrade error"))?;
                self.record(
                    "ws-denied",
                    json!({"status":401,"body":body,"headers":http_headers(response.headers())?}),
                )?;
                Ok(None)
            }
            Err(Error::Http(response)) => bail!("unexpected upgrade status: {}", response.status()),
            _ => bail!("unexpected WebSocket upgrade outcome"),
        }
    }

    pub fn checkpoint(&mut self, label: &str) -> Result<Value> {
        let db_path = self.home.path().join(DATABASE);
        let state = database(&db_path, &mut self.norm)?;
        if matches!(label, "ordered-events-receipts" | "restart-receipt-replay") {
            let rows = &state["tables"];
            let receipts = rows["orchestration_command_receipts"]
                .as_array()
                .context("missing receipts")?;
            let events = rows["orchestration_events"]
                .as_array()
                .context("missing events")?;
            for command in ["parity-create", "parity-pin", "parity-unpin"] {
                let mut matches = receipts.iter().filter(|row| row["command_id"] == command);
                let receipt = matches.next().context("missing command receipt")?;
                let mut effects = events.iter().filter(|row| row["command_id"] == command);
                let effect = effects.next().context("missing command effect")?;
                ensure!(
                    receipt["status"] == "accepted"
                        && receipt["result_sequence"] == effect["sequence"]
                        && matches.next().is_none()
                        && effects.next().is_none(),
                    "invalid receipt or duplicate effect"
                );
            }
        }
        let files = self.files()?;
        Ok(
            json!({"scenario":label,"observations":std::mem::take(&mut self.observations),"database":state,"filesystem":files}),
        )
    }

    fn files(&mut self) -> Result<Value> {
        let root = self.home.path();
        let mut files = json!({});
        for entry in WalkDir::new(root).min_depth(1).sort_by_file_name() {
            let entry = entry.map_err(|_| anyhow!("cannot enumerate side effects"))?;
            let path = entry.path();
            let relative = path
                .strip_prefix(root)?
                .to_str()
                .context("non-UTF8 file name")?;
            let mut name = relative.to_owned();
            let meta = fs::symlink_metadata(path)?;
            let mode = meta.permissions().mode() & 0o7777;
            let content = if meta.is_dir() {
                json!({"directory":true})
            } else if meta.is_symlink() {
                json!({"target":fs::read_link(path)?})
            } else {
                ensure!(meta.is_file(), "unexpected special file");
                match relative {
                    DATABASE
                    | "base/userdata/statev2.sqlite-wal"
                    | "base/userdata/statev2.sqlite-shm"
                    | "base/userdata/server-owner.sqlite-journal" => json!({"sqlite":true}),
                    "base/userdata/environment-id" => {
                        let raw = fs::read_to_string(path)?;
                        self.norm.uuid(raw.trim_end(), "environment")?;
                        json!(raw.replace(raw.trim_end(), "$environment"))
                    }
                    "base/userdata/secrets/server-signing-key.bin"
                    | "base/userdata/secrets/secret-request-salt.bin"
                    | "base/userdata/secrets/mcp-oauth-signing-key.bin"
                    | "base/userdata/secrets/asset-access-signing-key.bin" => {
                        let raw = fs::read(path)?;
                        ensure!(
                            raw.len() == 32 && mode & 0o077 == 0,
                            "invalid secret material or permissions"
                        );
                        self.norm.secret(&raw)?
                    }
                    _ if relative.starts_with("base/userdata/secrets/dpop-proof-") => {
                        let (i, (_, prefix)) = self
                            .proofs
                            .iter()
                            .enumerate()
                            .find(|(_, p)| p.0 == relative)
                            .context("unrecognized DPoP proof marker")?;
                        let raw = fs::read_to_string(path)?;
                        let consumed = raw.strip_prefix(prefix).context("wrong persisted proof")?;
                        ensure!(
                            millis(consumed)?.abs_diff(Utc::now().timestamp_millis()) < 120_000,
                            "invalid DPoP marker time"
                        );
                        name = format!("base/userdata/secrets/dpop-proof-{i}.bin");
                        let mut data = json!({"consumed_at":consumed});
                        self.norm.normalize(&name, &mut data)?;
                        data
                    }
                    "base/userdata/compacted-at-v2" => {
                        let mut data =
                            json!({"compactedAt":fs::read_to_string(path)?.trim().parse::<i64>()?});
                        self.norm.normalize("maintenance", &mut data)?;
                        data
                    }
                    "base/userdata/server.json" => {
                        let mut data: Value = serde_json::from_slice(&fs::read(path)?)?;
                        ensure!(
                            Some(&data["pid"])
                                == self
                                    .process
                                    .as_ref()
                                    .and_then(Child::id)
                                    .map(|p| json!(p))
                                    .as_ref(),
                            "server pid mismatch"
                        );
                        data["pid"] = json!(self.generation);
                        self.norm.uuid(
                            string(&data, "ownerId")?,
                            &format!("owner-{}", self.generation),
                        )?;
                        self.norm.normalize("server.json", &mut data)?;
                        data
                    }
                    _ if relative.starts_with("base/userdata/provider-processes/") => {
                        let mut data: Value = serde_json::from_slice(&fs::read(path)?)?;
                        let id = string(&data, "instanceId")?;
                        ensure!(
                            Uuid::try_parse(id).is_ok()
                                && relative.ends_with(&format!("/{id}.json")),
                            "invalid process record"
                        );
                        ensure!(
                            data["owner"]["pid"]
                                == self
                                    .process
                                    .as_ref()
                                    .and_then(Child::id)
                                    .context("stale provider owner")?
                                && data["stateDir"] == root.join("base/userdata").to_str().unwrap(),
                            "wrong process owner"
                        );
                        ensure!(
                            string(&data["owner"], "startTime")?
                                .split_once(':')
                                .is_some_and(|(_, t)| t.parse::<u64>().is_ok()),
                            "invalid process start"
                        );
                        name = relative.replace(id, "$instance");
                        data["instanceId"] = json!(self.generation);
                        data["owner"]["pid"] = json!(self.generation);
                        data["owner"]["startTime"] = json!(self.generation);
                        data["stateDir"] = json!("$ROOT/base/userdata");
                        data
                    }
                    _ if relative.starts_with("base/caches/") && relative.ends_with(".json") => {
                        let mut data: Value = serde_json::from_slice(&fs::read(path)?)?;
                        self.norm.normalize(relative, &mut data)?;
                        data
                    }
                    _ => {
                        if let Some(file) = relative.strip_prefix("base/userdata/attachments/") {
                            name = format!(
                                "base/userdata/attachments/{}",
                                self.norm.attachment_path(file)
                            );
                        }
                        json!({"sha256":hex::encode(Sha256::digest(fs::read(path)?))})
                    }
                }
            };
            ensure!(
                files
                    .as_object_mut()
                    .unwrap()
                    .insert(name, json!({"mode":mode,"content":content}))
                    .is_none(),
                "duplicate filesystem effect"
            );
        }
        Ok(files)
    }

    pub async fn audit(&mut self) -> Result<Value> {
        ensure!(self.process.is_none(), "audit requires a stopped server");
        let path = self.home.path().join(DATABASE);
        let before = self.checkpoint("audit")?;
        let digest = Sha256::digest(fs::read(&path)?);
        let output = timeout(
            LIMIT,
            self.command()
                .args(["audit-db", "--db"])
                .arg(&path)
                .output(),
        )
        .await??;
        ensure!(
            output.status.success(),
            "audit-db failed: {}",
            output.status
        );
        ensure!(
            digest == Sha256::digest(fs::read(&path)?),
            "audit-db changed database bytes"
        );
        let after = self.checkpoint("audit")?;
        compare(&before, &after).context("audit-db changed state")?;
        let mut report: Value =
            serde_json::from_slice(&output.stdout).map_err(|_| anyhow!("invalid audit-db JSON"))?;
        ensure!(
            report["schemaFingerprint"] == before["database"]["fingerprint"]
                && report["latestMigrationId"] == 142
                && report["quickCheckOk"] == true
                && report["foreignKeyCheckOk"] == true
                && report["fts5VocabMatch"] == true,
            "missing or failed audit results"
        );
        const EXEC_RUN_EXT_TABLES: [&str; 4] = [
            "run_ext_approval_receipts",
            "run_ext_external_gates",
            "run_ext_inputs",
            "run_ext_phase_states",
        ];
        if let Some(summaries) = report["tables"].as_array_mut() {
            for entry in summaries.iter() {
                if entry["table"]
                    .as_str()
                    .is_some_and(|t| EXEC_RUN_EXT_TABLES.contains(&t))
                {
                    ensure!(
                        entry["rowCount"] == 0,
                        "execution_runs extension table unexpectedly non-empty in audit-db: {entry}"
                    );
                }
            }
            summaries.retain(|entry| {
                !entry["table"]
                    .as_str()
                    .is_some_and(|t| EXEC_RUN_EXT_TABLES.contains(&t))
            });
        }
        let summaries = report["tables"]
            .as_array()
            .context("missing audit totals")?;
        for (table, rows) in before["database"]["tables"].as_object().unwrap() {
            // FTS5 shadow pages have no logical table totals in the CLI report.
            if matches!(
                table.as_str(),
                "sqlite_sequence"
                    | "orchestration_v2_message_search_data"
                    | "orchestration_v2_message_search_idx"
                    | "orchestration_v2_message_search_docsize"
                    | "orchestration_v2_message_search_config"
            ) {
                continue;
            }
            let mut matching = summaries.iter().filter(|s| s["table"] == table.as_str());
            ensure!(
                matching
                    .next()
                    .is_some_and(|s| s["rowCount"] == rows.as_array().unwrap().len())
                    && matching.next().is_none(),
                "missing, duplicate or wrong audit count"
            );
        }
        self.record("audit-db",json!({"exit":output.status.code(),"stdout":report,"stderr":hex::encode(Sha256::digest(output.stderr))}))?;
        self.checkpoint("audit-db")
    }
}

fn http_headers(headers: &HeaderMap) -> Result<Value> {
    let mut result = json!({});
    for (name, value) in headers {
        let key = name.as_str();
        ensure!(result.get(key).is_none(), "duplicate response header");
        let text = value.to_str()?;
        let data = match key {
            "set-cookie" => Value::Bool(true),
            "date" | "last-modified" => {
                let t = chrono::DateTime::parse_from_rfc2822(text)?.timestamp();
                ensure!(
                    t.abs_diff(Utc::now().timestamp()) < 120,
                    "invalid HTTP timestamp"
                );
                json!("$HTTP_DATE")
            }
            "etag" => {
                let (size, time) = text
                    .trim_matches('"')
                    .split_once('-')
                    .context("invalid asset etag")?;
                ensure!(
                    i64::from_str_radix(time, 16)?.abs_diff(Utc::now().timestamp_millis())
                        < 120_000,
                    "invalid asset modification time"
                );
                json!(format!("{size}-$mtime"))
            }
            _ => json!(text),
        };
        result[key] = data;
    }
    Ok(result)
}

fn database(path: &Path, norm: &mut Normalizer) -> Result<Value> {
    use canicode_server::execution_runs::schema::verify_and_project_v142;
    use canicode_server::storage::MigrationSchemaRow;

    const EXEC_RUN_EXT_TABLES: [&str; 4] = [
        "run_ext_approval_receipts",
        "run_ext_external_gates",
        "run_ext_inputs",
        "run_ext_phase_states",
    ];
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let tx = db.transaction()?;
    let mut objects =
        tx.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY name")?;
    let mut raw_schema = Vec::new();
    let mut rows = objects.query([])?;
    while let Some(row) = rows.next()? {
        let kind: String = row.get(0)?;
        let name: String = row.get(1)?;
        let table: String = row.get(2)?;
        let sql: Option<String> = row.get(3)?;
        raw_schema.push((kind, name, table, sql));
    }
    drop(rows);
    drop(objects);

    let mut projection_rows: Vec<MigrationSchemaRow> = raw_schema
        .iter()
        .filter(|(_, name, _, _)| !name.starts_with("sqlite_"))
        .filter_map(|(_, name, table, sql)| {
            sql.as_ref().map(|sql| MigrationSchemaRow {
                name: name.clone(),
                sql: sql.clone(),
                table_name: table.clone(),
            })
        })
        .collect();
    verify_and_project_v142(&mut projection_rows)
        .map_err(|e| anyhow!("execution_runs extension schema invalid: {e:?}"))?;
    let projected_by_name: std::collections::BTreeMap<String, String> = projection_rows
        .into_iter()
        .map(|r| (r.name, r.sql))
        .collect();

    let mut schema = json!({});
    let mut tables = json!({});
    let mut p5 = Vec::new();
    let mut full = Sha256::new();
    let mut first = true;
    static TOKENS: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r"'(?:''|[^'])*'|[a-zA-Z0-9_$]+|[^\s]").unwrap());
    for (kind, name, table, raw_sql) in raw_schema {
        if EXEC_RUN_EXT_TABLES.contains(&table.as_str()) {
            if kind == "table" {
                let name_sql = name.replace('"', "\"\"");
                let count: i64 =
                    tx.query_row(&format!("SELECT count(*) FROM \"{name_sql}\""), [], |r| {
                        r.get(0)
                    })?;
                ensure!(
                    count == 0,
                    "execution_runs extension table {name} unexpectedly non-empty during parity ({count} rows)"
                );
            }
            continue;
        }
        let effective_sql = if !name.starts_with("sqlite_") {
            projected_by_name.get(&name).cloned().or(raw_sql)
        } else {
            raw_sql
        };
        let sql = effective_sql.map(|s| {
            TOKENS
                .find_iter(&s)
                .map(|m| {
                    if m.as_str().starts_with('\'') {
                        m.as_str().to_owned()
                    } else {
                        m.as_str().to_ascii_lowercase()
                    }
                })
                .collect::<Vec<_>>()
                .join(" ")
        });
        if !name.starts_with("sqlite_")
            && let Some(s) = &sql
        {
            if !first {
                full.update(b"\n");
            }
            full.update(s);
            first = false;
        }
        if P5.contains(&table.as_str())
            && let Some(s) = &sql
        {
            p5.push(s.clone());
        }
        ensure!(
            schema
                .as_object_mut()
                .unwrap()
                .insert(name.clone(), json!([kind, table, sql]))
                .is_none(),
            "duplicate schema object"
        );
        if kind != "table" {
            continue;
        }
        let name_sql = name.replace('"', "\"\"");
        let mut query = tx.prepare(&format!("SELECT * FROM \"{name_sql}\""))?;
        let mut logical = Vec::new();
        let mut data = query.query([])?;
        while let Some(row) = data.next()? {
            let mut record = json!({});
            for i in 0..row.as_ref().column_count() {
                let field = row.as_ref().column_name(i)?;
                let val = match row.get_ref(i)? {
                    ValueRef::Null => Value::Null,
                    ValueRef::Integer(v) => json!(v),
                    ValueRef::Real(v) => json!({"real":v.to_bits()}),
                    ValueRef::Text(text) => {
                        if field.ends_with("_json") || field == "scopes" {
                            json!({"json":serde_json::from_slice::<Value>(text).map_err(|_|anyhow!("malformed SQLite JSON"))?})
                        } else {
                            json!(std::str::from_utf8(text)?)
                        }
                    }
                    ValueRef::Blob(bytes) => json!({"blob":hex::encode(bytes)}),
                };
                record[field] = val;
            }
            norm.normalize(&format!("{name}/{}", logical.len()), &mut record)?;
            logical.push(record);
        }
        tables[name] = Value::Array(logical);
    }
    let full = hex::encode(full.finalize());
    ensure!(
        full == "46e2a5de756b785a2092f5edec4bebd71f15fb46d7679ee5698ba49c2db80dde",
        "v142 schema fingerprint mismatch: {full}"
    );
    let fingerprint = hex::encode(Sha256::digest(p5.join("\n")));
    ensure!(
        fingerprint == FINGERPRINT,
        "seven-table bridge schema fingerprint mismatch: {fingerprint}"
    );
    ensure!(
        tables["effect_sql_migrations"].as_array().is_some_and(
            |rows| rows.len() == 142 && rows.last().is_some_and(|r| r["migration_id"] == 142)
        ),
        "incomplete migration ledger"
    );
    let integrity: String = tx.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
    ensure!(
        integrity == "ok"
            && tx
                .prepare("PRAGMA foreign_key_check")?
                .query([])?
                .next()?
                .is_none(),
        "database integrity check failed"
    );
    Ok(json!({"fingerprint":full,"optionB":fingerprint,"schema":schema,"tables":tables}))
}

pub struct Rpc {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    sequence: usize,
    id: String,
}

impl Rpc {
    async fn send(&mut self, value: Value) -> Result<()> {
        self.socket
            .send(Message::text(value.to_string()))
            .await
            .map_err(|_| anyhow!("WebSocket send failed"))
    }

    async fn receive(&mut self) -> Result<Value> {
        loop {
            let message = self
                .socket
                .next()
                .await
                .context("premature WebSocket EOF")?
                .map_err(|_| anyhow!("WebSocket read failed"))?;
            if matches!(message, Message::Ping(_) | Message::Pong(_)) {
                continue;
            }
            ensure!(
                message.is_text() || message.is_binary(),
                "premature WebSocket close"
            );
            let frame: Value = serde_json::from_slice(&message.into_data())
                .map_err(|_| anyhow!("invalid RPC JSON"))?;
            serde_json::from_value::<RpcFromServer>(frame.clone())
                .map_err(|_| anyhow!("invalid RPC envelope"))?;
            ensure!(
                frame["requestId"].as_str() == Some(self.id.as_str()),
                "unexpected request ID"
            );
            return Ok(frame);
        }
    }

    async fn begin(&mut self, method: &str, payload: Value) -> Result<()> {
        self.sequence += 1;
        self.id = self.sequence.to_string();
        self.send(json!({
            "_tag": "Request",
            "id": self.id,
            "tag": method,
            "payload": payload,
            "headers": [[PROTOCOL_HEADER, PROTOCOL_VERSION_TEXT]]
        }))
        .await
    }

    pub async fn call(&mut self, method: &str, input: Value) -> Result<Value> {
        self.begin(method, input).await?;
        let frame = timeout(LIMIT, self.receive())
            .await
            .with_context(|| format!("{method} timeout"))??;
        ensure!(frame["_tag"] == "Exit", "{method}: expected unary exit");
        Ok(frame)
    }

    pub async fn stream(&mut self, method: &str, input: Value) -> Result<Vec<Value>> {
        self.begin(method, input).await?;
        timeout(LIMIT, async {
            let mut events = vec![];
            loop {
                let mut frame = self.receive().await?;
                ensure!(
                    frame["_tag"] == "Chunk",
                    "{method}: stream ended before synchronized"
                );
                ensure!(
                    frame.as_object().is_some_and(|fields| fields.len() == 3),
                    "unrecognized stream envelope field"
                );
                self.send(json!({"_tag":"Ack","requestId":self.id})).await?;
                let items = frame["values"].as_array_mut().context("missing events")?;
                ensure!(!items.is_empty(), "empty stream chunk");
                events.append(items);
                if events.last().is_some_and(|v| v["kind"] == "synchronized") {
                    break;
                }
            }
            self.send(json!({"_tag":"Interrupt","requestId":self.id}))
                .await?;
            let exit = self.receive().await?;
            ensure!(
                exit["_tag"] == "Exit" && exit["exit"]["cause"][0]["_tag"] == "Interrupt",
                "expected interrupted stream exit"
            );
            events.push(exit);
            Ok(events)
        })
        .await
        .context("stream timeout")?
    }
}
