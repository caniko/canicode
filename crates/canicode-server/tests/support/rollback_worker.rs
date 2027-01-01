//! Linux P7 fixture. The launcher has absolute Atlas paths compiled into it. Never
//! create, unlink or listen on those paths in the host mount namespace.
use std::{
    env, fs,
    io::Write as _,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc, LazyLock,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use canicode_protocol::{
    CLIENT_CAPABILITIES_QUERY_PARAM, ClientCapabilities, PROTOCOL_HEADER, PROTOCOL_QUERY_PARAM,
    PROTOCOL_VERSION_TEXT,
};
use canicode_protocol::{environment::*, rpc::*};
use futures_util::{SinkExt, StreamExt};
use regex::Regex;
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    sync::mpsc,
    task::JoinHandle,
    time::timeout,
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};
use uuid::Uuid;

pub const MODEL: &str = "openai-codex/gpt-6.3-astra";
pub const PROFILE: &str = "supplied_only.v1";
pub const EFFORTS: &str = "low,medium,high,xhigh";
pub const PROJECT: &str = "rollback-project";
pub const PARENT: &str = "rollback-parent";
pub const HOME: &str = "/home/tester";
pub static ROOT: LazyLock<String> = LazyLock::new(|| fixture_root("CANICODE_OMP_READ_ONLY_ROOT"));
pub static WORKSPACE: LazyLock<String> =
    LazyLock::new(|| format!("{}/projects/owned/rollback", *ROOT));
pub static POOL: LazyLock<String> = LazyLock::new(|| fixture_root("CANICODE_OMP_WORKTREE_ROOT"));
pub const STATE: &str = "/home/tester/base/userdata";
pub const DB: &str = "/home/tester/base/userdata/statev2.sqlite";
pub const PROXY: &str = "/run/user/1000/fleetix-agent-proxy";
pub const REVIEWER: &str = "astra-reviewer.sock";
pub const WRITER: &str = "paperclip-omp.sock";
pub const LIMIT: Duration = Duration::from_secs(30);

fn fixture_root(name: &str) -> String {
    let path = env::var(name).unwrap_or_else(|_| panic!("missing packaged worker setting {name}"));
    assert!(Path::new(&path).is_absolute(), "{name} must be absolute");
    path
}

fn executable(var: &str) -> Result<PathBuf> {
    let path = PathBuf::from(env::var_os(var).with_context(|| format!("missing {var}"))?);
    ensure!(
        path.is_absolute() && path.is_file() && path.metadata()?.mode() & 0o111 != 0,
        "{var} must be an absolute executable"
    );
    Ok(path)
}

fn program(name: &str) -> Result<PathBuf> {
    env::split_paths(&env::var_os("PATH").context("PATH")?)
        .map(|dir| dir.join(name))
        .find(|path| path.is_file())
        .with_context(|| format!("missing {name}"))?
        .canonicalize()
        .map_err(Into::into)
}

// Re-exec just this libtest case so the observer and server see the same PID and
// mount namespaces. A test failure must propagate through both libtest processes.
pub fn isolated(
    name: &str,
    binaries: &[&str],
    test: impl Future<Output = Result<()>>,
) -> Result<()> {
    if env::current_exe()? == Path::new("/qualification") {
        ensure!(
            fs::read_to_string("/proc/1/comm")?.trim() == "bwrap",
            "not in P7 namespace"
        );
        return tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?
            .block_on(async { timeout(Duration::from_secs(180), test).await? });
    }
    let mut cmd = Command::new(program("bwrap")?);
    cmd.env_clear()
        .args([
            "--unshare-user",
            "--unshare-pid",
            "--unshare-net",
            "--die-with-parent",
            "--ro-bind",
            "/nix/store",
            "/nix/store",
            "--proc",
            "/proc",
            "--dev",
            "/dev",
            "--tmpfs",
            "/tmp",
            "--dir",
            PROXY,
            "--dir",
            ROOT.as_str(),
            "--dir",
            HOME,
            "--chdir",
            HOME,
            "--ro-bind",
        ])
        .arg(env::current_exe()?)
        .arg("/qualification")
        .args(["--ro-bind"])
        .arg(program("bash")?)
        .arg("/bin/sh");
    let mut dirs = Vec::new();
    for bin in [program("git")?, program("test")?, executable("OMP")?] {
        dirs.push(bin.parent().context("executable parent")?.to_owned());
    }
    for var in ["OMP", "SUPPLIED", "SCOPED"] {
        let path = executable(var)?;
        ensure!(path.starts_with("/nix/store"), "P7 {var} must be packaged");
        cmd.env(var, path);
    }
    if let [a, b] = binaries {
        ensure!(
            !same_file(&executable(a)?, &executable(b)?)?,
            "release binaries must be distinct"
        );
    }
    for var in binaries {
        let path = executable(var)?.canonicalize()?;
        if !path.starts_with("/nix/store") {
            cmd.arg("--ro-bind").arg(&path).arg(&path);
            if *var == NODE {
                // A frozen launcher can have a private sibling payload. Never
                // expose its parent directory or follow a checkout symlink.
                let payload = path.with_added_extension("lib");
                if payload.try_exists()? {
                    ensure!(payload.symlink_metadata()?.is_dir(), "invalid bridge payload");
                    cmd.arg("--ro-bind").arg(&payload).arg(&payload);
                }
            }
        }
        cmd.env(var, path);
    }
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/support");
    for relative in ["qualification_acp.py", "registry_transcript.ndjson"] {
        cmd.arg("--ro-bind")
            .arg(fixtures.join(relative))
            .arg(Path::new("/fixtures").join(relative));
    }
    cmd.env("QUALIFICATION_PYTHON", program("python3")?);
    // Use the operator's configured identity for disposable commit objects only.
    let author = Command::new("git")
        .args(["var", "GIT_AUTHOR_IDENT"])
        .output()?;
    ensure!(author.status.success(), "git identity unavailable");
    let status = cmd
        .env("PATH", env::join_paths(dirs)?)
        .env("HOME", HOME)
        // Recreate the launcher's compiled path names, never bind the host directories.
        .env("CANICODE_OMP_READ_ONLY_ROOT", ROOT.as_str())
        .env("CANICODE_OMP_WORKTREE_ROOT", POOL.as_str())
        .env("FIXTURE_IDENT", String::from_utf8(author.stdout)?.trim())
        .env("CANICODE_OMP_SCOPED_READ_ONLY_EFFORTS", EFFORTS)
        .args([
            "/qualification",
            "--exact",
            name,
            "--nocapture",
            "--test-threads=1",
        ])
        .status()?;
    ensure!(status.success(), "isolated {name}: {status}");
    Ok(())
}

pub fn git(args: &[&str]) -> Result<String> {
    let out = Command::new("git")
        .current_dir(WORKSPACE.as_str())
        .args(args)
        .output()?;
    ensure!(out.status.success(), "fixture git {} failed", args[0]);
    Ok(String::from_utf8(out.stdout)?.trim().to_owned())
}

pub fn advance(parent: Option<&str>) -> Result<String> {
    let tree = git(&["write-tree"])?;
    let ident = env::var("FIXTURE_IDENT")?;
    let mut hash = Command::new("git")
        .current_dir(WORKSPACE.as_str())
        .args(["hash-object", "-t", "commit", "-w", "--stdin"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut input = hash.stdin.take().context("git stdin")?;
    writeln!(input, "tree {tree}")?;
    if let Some(sha) = parent {
        writeln!(input, "parent {sha}")?;
    }
    writeln!(input, "author {ident}\ncommitter {ident}\n\nfixture")?;
    drop(input);
    let out = hash.wait_with_output()?;
    ensure!(out.status.success(), "commit object");
    let sha = String::from_utf8(out.stdout)?.trim().to_owned();
    git(&["update-ref", "refs/heads/main", &sha, parent.unwrap_or("")])?;
    Ok(sha)
}

pub fn seed() -> Result<[String; 4]> {
    let markers = ["history", "workspace", "ref", "settings"]
        .map(|kind| format!("{kind}{}", Uuid::new_v4().simple()));
    for dir in [STATE, POOL.as_str(), WORKSPACE.as_str()] {
        fs::create_dir_all(dir)?;
    }
    fs::write("/home/tester/base/.product-identity", "canicode\n")?;
    git(&["init", "-q", "-b", "main"])?;
    let workspace = Path::new(WORKSPACE.as_str());
    fs::write(workspace.join("AGENTS.md"), &markers[1])?;
    for file in ["first.txt", "last.txt"] {
        fs::write(workspace.join(file), "before\n")?;
    }
    git(&["add", "."])?;
    let root = advance(None)?;
    git(&["update-ref", &format!("refs/heads/{}", markers[2]), &root])?;
    let python = executable("QUALIFICATION_PYTHON")?;
    let settings = json!({"providerInstances":{
        "devReplay":{"driver":"acpRegistry", "displayName":markers[3], "enabled":true,
            "config":{"source":"local", "commandPath":python, "commandArgs":["-I","-S","/fixtures/qualification_acp.py","multi-turn"]}},
        "controller":{"driver":"acpRegistry", "enabled":true, "config":{"source":"local",
            "commandPath":python, "commandArgs":["-I","-S","/fixtures/qualification_acp.py","controller"]}},
        "ohmypi":{"driver":"ohmypi", "enabled":true, "config":{"binaryPath":executable("OMP")?}}
    }});
    fs::write(Path::new(STATE).join("settings.json"), settings.to_string())?;
    Ok(markers)
}

pub fn db() -> Result<Connection> {
    Ok(Connection::open_with_flags(
        DB,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?)
}

pub fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn supplied_request(id: &str, packet: &str) -> Value {
    json!({"isolation":"supplied_only","target":{"providerInstanceId":"ohmypi","model":MODEL,"effort":"xhigh"},
        "writeScope":{"isolation":"read_only","paths":[]},"clientRequestId":id,"task":packet,"mode":"wait","timeoutMs":30000})
}

fn same_file(a: &Path, b: &Path) -> Result<bool> {
    let a = a.metadata()?;
    let b = b.metadata()?;
    Ok((a.dev(), a.ino()) == (b.dev(), b.ino()))
}

fn mounts(pid: i32, markers: &[String]) -> Result<()> {
    let proc = PathBuf::from(format!("/proc/{pid}"));
    let root = proc.join("root");
    let work = root.join("work");
    ensure!(
        work.read_dir()?.next().is_none() && same_file(&proc.join("cwd"), &work)?,
        "worker cwd not empty /work"
    );
    ensure!(
        same_file(
            &root.join("run/inference.sock"),
            &Path::new(PROXY).join(REVIEWER)
        )?,
        "wrong inference listener"
    );
    let children = fs::read_to_string(proc.join(format!("task/{pid}/children")))?;
    let child: u32 = children
        .trim()
        .parse()
        .context("expected exactly one OMP child")?;
    let omp = PathBuf::from(format!("/proc/{child}"));
    ensure!(
        same_file(&omp.join("root"), &root)? && same_file(&omp.join("cwd"), &work)?,
        "OMP escaped worker mounts"
    );
    let args = fs::read_to_string(omp.join("cmdline"))?;
    for flag in ["--no-tools", "--no-extensions", "--no-context-files"] {
        ensure!(
            args.split('\0').any(|arg| arg == flag),
            "OMP missing {flag}"
        );
    }
    ensure!(
        !args.split('\0').any(|a| a.starts_with("--tools")),
        "OMP tools override"
    );
    let env = fs::read_to_string(omp.join("environ"))?;
    ensure!(
        markers
            .iter()
            .all(|m| !env.contains(m) && !args.contains(m)),
        "canary in OMP process"
    );
    for denied in [
        ROOT.as_str(),
        HOME,
        POOL.as_str(),
        PROXY,
        "/bin/sh",
        "/run/coordinator.sock",
        "/work/.git",
    ] {
        ensure!(
            !root.join(&denied[1..]).try_exists()?,
            "unexpected host path in worker"
        );
    }
    let binary = executable("OMP")?;
    let mut sealed = 0;
    for row in fs::read_to_string(omp.join("mountinfo"))?.lines() {
        let mut fields = row.split_ascii_whitespace();
        let dest = fields.nth(4).context("mount destination")?;
        let ro = fields
            .next()
            .context("mount options")?
            .split(',')
            .any(|v| v == "ro");
        match dest {
            "/" | "/work" => {
                ensure!(ro, "writable {dest}");
                sealed += 1;
            }
            "/dev"
            | "/proc"
            | "/tmp"
            | "/home/worker"
            | "/home/worker/.omp/agent/models.yml"
            | "/run/worker"
            | "/run/inference.sock"
            | "/run/constraints.json"
            | "/run/worker-profile.json" => (),
            d if d.starts_with("/dev/") || d.starts_with("/proc/") => (),
            d if d.starts_with("/nix/store/") => ensure!(
                ro && (d.ends_with("/lib")
                    || Path::new(d) == binary
                    || Path::new(d) == binary.with_file_name(".omp-wrapped")),
                "unexpected worker closure"
            ),
            _ => bail!("unexpected worker mount"),
        }
    }
    ensure!(sealed == 2, "missing sealed root or /work");
    Ok(())
}

fn inventory(value: &Value) -> Result<()> {
    match value {
        Value::Array(values) => {
            for v in values {
                inventory(v)?;
            }
        }
        Value::Object(map) => {
            for key in ["tools", "mcpServers", "functions"] {
                if let Some(list) = map.get(key) {
                    ensure!(
                        list.as_array().is_some_and(Vec::is_empty),
                        "nonempty tool inventory"
                    );
                }
            }
            ensure!(
                !matches!(
                    value["type"].as_str(),
                    Some("function_call" | "function_call_output" | "tool_call")
                ),
                "tool invocation"
            );
            for v in map.values() {
                inventory(v)?;
            }
        }
        _ => (),
    }
    Ok(())
}

pub struct Inference {
    stream: UnixStream,
    body: Value,
}

impl Inference {
    pub async fn complete_write(self, file: &str) -> Result<()> {
        ensure!(
            self.body["model"] == "gpt-6.3-astra" && self.body["reasoning"]["effort"] == "high",
            "unexpected execution worker model/effort"
        );
        ensure!(self.body["input"].as_array().context("missing writer input")?.iter()
            .any(|frame| frame["role"] == "user" && frame["content"].to_string().contains(file)), "wrong execution worker node");
        self.complete().await
    }

    pub fn packet(&self) -> Result<&str> {
        let body = &self.body;
        ensure!(
            body["model"] == "gpt-6.3-astra" && body["reasoning"]["effort"] == "xhigh",
            "model/effort drift"
        );
        ensure!(
            body.get("previous_response_id").is_none() && body.get("conversation").is_none(),
            "inherited session"
        );
        ensure!(
            body.get("instructions").is_none_or(|value| value == ""),
            "unexpected top-level instructions"
        );
        inventory(body)?;
        let mut texts = Vec::new();
        for (index, item) in body["input"]
            .as_array()
            .context("missing inference input")?
            .iter()
            .enumerate()
        {
            // P7 OMP 19.4.0 supplies two developer frames. Compare content
            // only: its generated per-message IDs differ on each launch.
            if item["role"] == "developer" {
                let expected = [
                    "2ffe894b69a9ca5d90a995d6cd02066d08998150bba97c2491c15ca35c03604e",
                    "b327401d78c5f8233c4124ad9afeae34db7a309c15b80747793dc31431d395ad",
                ];
                let digest = sha(item["content"].to_string().as_bytes());
                ensure!(
                    expected.get(index).copied() == Some(digest.as_str()),
                    "unexpected developer content"
                );
                continue;
            }
            ensure!(item["role"] == "user", "inherited inference history");
            for part in item["content"].as_array().context("missing user content")? {
                ensure!(part["type"] == "input_text", "non-text input");
                texts.push(part["text"].as_str().context("missing input text")?);
            }
        }
        // OMP itself can emit this fixed reminder. No other user prefix is allowed.
        if let [prefix, _] = texts.as_slice() {
            ensure!(Regex::new(r"\A<system-reminder>\nToday: \d{4}-\d\d-\d\d; current working directory: '/work'\. Do not repeat this information in your reply\.\n</system-reminder>\z")?.is_match(prefix), "unexpected prompt prefix");
        } else {
            ensure!(texts.len() == 1, "unexpected user inputs");
        }
        texts.pop().context("empty input")
    }

    pub async fn complete(mut self) -> Result<()> {
        let text = r#"{"verdict":"APPROVED","findings":[]}"#;
        let item = json!({"type":"message","role":"assistant","id":"msg_1","status":"completed",
            "content":[{"type":"output_text","text":text,"annotations":[]}]});
        let mut start = item.clone();
        start["content"] = json!([]);
        let mut data = String::new();
        for frame in [
            json!({"type":"response.output_item.added","output_index":0,"item":start}),
            json!({"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":text}),
            json!({"type":"response.output_item.done","output_index":0,"item":item}),
            json!({"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[item],"usage":{"input_tokens":120,"output_tokens":24,"total_tokens":144}}}),
        ] {
            data.push_str(&format!(
                "event: {}\ndata: {frame}\n\n",
                frame["type"].as_str().context("SSE type")?
            ));
        }
        self.stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{data}", data.len()).as_bytes()).await?;
        Ok(())
    }
}

pub struct Listener {
    address: PathBuf,
    task: JoinHandle<()>,
    launches: Arc<AtomicUsize>,
    calls: mpsc::UnboundedReceiver<Result<Inference>>,
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Listener {
    pub fn bind(name: &'static str, profile: &'static str, markers: &[String]) -> Result<Self> {
        let path = Path::new(PROXY).join(name);
        let socket = UnixListener::bind(&path)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        let markers = markers.to_owned();
        let launches = Arc::new(AtomicUsize::new(0));
        let count = launches.clone();
        let (tx, calls) = mpsc::unbounded_channel();
        let task = tokio::spawn(async move {
            loop {
                let request = async {
                    let (conn, _) = socket.accept().await?;
                    let mut reader = BufReader::new(conn);
                    let mut headers = String::new();
                    if reader.read_line(&mut headers).await? == 0 {
                        // AMC verifies reachability with a connect followed by EOF.
                        count.fetch_add(1, Ordering::SeqCst);
                        return Ok(None);
                    }
                    if headers == "{\"op\":\"health\"}\n" {
                        let health = json!({"ok":true,"profile":profile,"model":MODEL,"efforts":EFFORTS.split(',').collect::<Vec<_>>(),"supportsSuppliedOnly":profile == PROFILE});
                        reader.get_mut().write_all(format!("{health}\n").as_bytes()).await?;
                        return Ok(None);
                    }
                    // The scoped worker refreshes the model catalog before its
                    // first turn. This is not a launch probe or an inference.
                    let catalog = name == WRITER
                        && headers.strip_prefix("GET ").and_then(|s| s.strip_suffix(" HTTP/1.1\r\n"))
                            .is_some_and(|uri| uri.split('?').next() == Some("/backend-api/codex/models"));
                    ensure!(catalog || headers == "POST /backend-api/codex/responses HTTP/1.1\r\n", "unexpected proxy request");
                    let mut size = None;
                    loop {
                        let from = headers.len();
                        ensure!(from < 65536 && reader.read_line(&mut headers).await? > 0, "bad HTTP headers");
                        let line = &headers[from..];
                        if line == "\r\n" { break; }
                        if let Some((key,value)) = line.split_once(':') && key.eq_ignore_ascii_case("content-length") {
                            size = Some(value.trim().parse::<usize>()?);
                        }
                    }
                    if catalog {
                        ensure!(size.unwrap_or(0) == 0, "unexpected model catalog body");
                        let reply = json!({"models":[{"slug":"gpt-6.3-astra","display_name":"gpt-6.3-astra"}]}).to_string();
                        reader.get_mut().write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{reply}", reply.len()).as_bytes()).await?;
                        return Ok(None);
                    }
                    let size = size.context("missing inference size")?;
                    ensure!(size <= 8 * 1024 * 1024, "oversize inference");
                    let mut raw = vec![0; size];
                    reader.read_exact(&mut raw).await?;
                    let body: Value = serde_json::from_slice(&raw)?;
                    let decoded = body.to_string();
                    ensure!(markers.iter().all(|s| !headers.contains(s) && !decoded.contains(s)), "canary in inference");
                    if name == REVIEWER && profile == PROFILE {
                        mounts(reader.get_ref().peer_cred()?.pid().context("missing proxy peer")?, &markers)?;
                    }
                    Ok(Some(Inference { stream: reader.into_inner(), body }))
                }.await;
                if let Some(value) = request.transpose()
                    && tx.send(value).is_err()
                {
                    break;
                }
            }
        });
        Ok(Self {
            task,
            address: path,
            launches,
            calls,
        })
    }

    pub fn launches(&self) -> usize {
        self.launches.load(Ordering::SeqCst)
    }
    pub async fn next(&mut self) -> Result<Inference> {
        timeout(LIMIT, self.calls.recv())
            .await
            .context("no inference request")?
            .context("proxy exited")?
    }
    pub async fn quiet(&mut self, expected: usize) -> Result<()> {
        // The socket handler is serial. A health round trip drains any earlier
        // connections, including a launcher probe queued just before rejection.
        let mut barrier = BufReader::new(UnixStream::connect(&self.address).await?);
        barrier
            .get_mut()
            .write_all(b"{\"op\":\"health\"}\n")
            .await?;
        let mut reply = String::new();
        timeout(LIMIT, barrier.read_line(&mut reply)).await??;
        ensure!(
            serde_json::from_str::<Value>(&reply)?["ok"] == true,
            "proxy barrier failed"
        );
        ensure!(
            !self.task.is_finished() && self.launches() == expected,
            "unexpected worker launch count: {} (expected {expected})",
            self.launches()
        );
        ensure!(
            matches!(self.calls.try_recv(), Err(mpsc::error::TryRecvError::Empty)),
            "unexpected inference or listener failure"
        );
        Ok(())
    }
}

pub struct Parent {
    socket: BufReader<UnixStream>,
    message: String,
    sequence: u64,
}

impl Parent {
    pub async fn call(&mut self, tool: &str, input: Value) -> Result<Value> {
        let line = format!("{}\n", json!({"tool":tool,"input":input}));
        self.socket.get_mut().write_all(line.as_bytes()).await?;
        let mut reply = String::new();
        ensure!(
            timeout(LIMIT, self.socket.read_line(&mut reply)).await?? != 0,
            "{tool}: parent CLI closed"
        );
        let mut v: Value = serde_json::from_str(&reply)?;
        if v["structuredContent"].is_object() {
            return Ok(v["structuredContent"].take());
        }
        Ok(v)
    }

    pub async fn finish(mut self, app: &App) -> Result<()> {
        self.socket.get_mut().shutdown().await?;
        app.settled(&self.message, self.sequence).await
    }
}

pub const NODE: &str = "CANICODE_REFERENCE_BIN";
pub const RUST: &str = "CANICODE_CANDIDATE_BIN";

pub fn command(var: &str) -> Result<tokio::process::Command> {
    let mut cmd = tokio::process::Command::new(executable(var)?);
    cmd.env_clear()
        .env("PATH", env::var_os("PATH").context("PATH")?)
        .env("HOME", HOME)
        .env("SHELL", "/bin/sh")
        .env("NO_COLOR", "1")
        .env("XDG_RUNTIME_DIR", "/run/user/1000")
        .env("CANICODE_OMP_BIN", executable("OMP")?)
        .env("CANICODE_OMP_SCOPED_BIN", executable("SCOPED")?)
        .env("CANICODE_OMP_SCOPED_MODEL", MODEL)
        .env("CANICODE_OMP_SCOPED_SOCKET", Path::new(PROXY).join(WRITER))
        .env("CANICODE_OMP_READ_ONLY_BIN", executable("SCOPED")?)
        .env(
            "CANICODE_OMP_READ_ONLY_SOCKET",
            Path::new(PROXY).join(REVIEWER),
        )
        .env("CANICODE_OMP_READ_ONLY_MODEL", MODEL)
        .env("CANICODE_OMP_READ_ONLY_ROOT", ROOT.as_str())
        .env(
            "CANICODE_OMP_SUPPLIED_ONLY_SOCKET",
            Path::new(PROXY).join(REVIEWER),
        )
        .env("CANICODE_OMP_SUPPLIED_ONLY_BIN", executable("SUPPLIED")?)
        .env("CANICODE_HOME", "/home/tester/base")
        .env("T3CODE_HOME", "/home/tester/base")
        .env("CANICODE_OMP_SCOPED_LAUNCHER", executable("SCOPED")?)
        .env(
            "CANICODE_OMP_SCOPED_READ_ONLY_EFFORTS",
            env::var("CANICODE_OMP_SCOPED_READ_ONLY_EFFORTS")?,
        )
        .env("CANICODE_OMP_SCOPED_ROOT", format!("{}/projects/owned", *ROOT))
        .env("CANICODE_OMP_SCOPED_READ_ONLY_ROOT", ROOT.as_str())
        .env("CANICODE_OMP_WORKTREE_ROOT", POOL.as_str())
        .env(
            "CANICODE_OMP_SUPPLIED_ONLY_LAUNCHER",
            executable("SUPPLIED")?,
        )
        .env("CANICODE_OMP_SUPPLIED_ONLY_PROFILE", PROFILE)
        .env("CANICODE_EXECUTION_RUNS", "1")
        .current_dir(HOME)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    Ok(cmd)
}

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
pub struct App {
    pub child: tokio::process::Child,
    http: reqwest::Client,
    origin: String,
    pub environment: String,
    socket: Socket,
    diagnostics: JoinHandle<bool>,
}

#[derive(Default)]
struct Startup {
    recovered: bool,
    failed: bool,
}

impl Startup {
    fn observe(&mut self, line: &str) {
        self.recovered |= line.contains("V2 orchestration recovery completed");
        let line = line.to_lowercase();
        self.failed |= [
            "p5",
            "execution_run",
            "canicode_invocation",
            "canicode_execution_evidence",
        ]
        .iter()
        .any(|name| line.contains(name))
            && ["decode", "parse error", "claim", "launch"]
                .iter()
                .any(|name| line.contains(name));
    }
}

async fn diagnostics(
    pipe: impl tokio::io::AsyncRead + Unpin,
    mut startup: Startup,
) -> Result<Startup> {
    let mut lines = BufReader::new(pipe).lines();
    while let Some(line) = lines.next_line().await? {
        startup.observe(&line);
    }
    Ok(startup)
}

impl App {
    pub async fn start(var: &str) -> Result<Self> {
        let port = std::net::TcpListener::bind("127.0.0.1:0")?
            .local_addr()?
            .port();
        let origin = format!("http://127.0.0.1:{port}");
        let mut child = command(var)?
            .args([
                "serve",
                "--host",
                "127.0.0.1",
                "--port",
                &port.to_string(),
                "--base-dir",
                "/home/tester/base",
                "--no-browser",
                "--log-level",
                "info",
            ])
            .spawn()?;
        let err = child.stderr.take().context("stderr")?;
        let stderr = tokio::spawn(diagnostics(err, Startup::default()));
        let mut startup = Startup::default();
        let mut stdout = BufReader::new(child.stdout.take().context("startup")?);
        let credential = timeout(LIMIT, async {
            let mut line = String::new();
            loop {
                line.clear();
                ensure!(
                    stdout.read_line(&mut line).await? > 0,
                    "{var} exited before readiness"
                );
                startup.observe(&line);
                if let Some(link) = line
                    .trim()
                    .strip_prefix("Pairing URL: ")
                    .or_else(|| line.trim().strip_prefix("pairingUrl: "))
                {
                    return link
                        .strip_prefix(&format!("{origin}/pair#token="))
                        .map(str::to_owned)
                        .context("invalid pairing origin");
                }
            }
        })
        .await??;
        let bridge = var == NODE;
        let diagnostics = tokio::spawn(async move {
            let out = diagnostics(stdout, startup).await;
            match (out, stderr.await) {
                (Ok(out), Ok(Ok(err))) => {
                    bridge && (!out.recovered && !err.recovered || out.failed || err.failed)
                }
                _ => true,
            }
        });
        let http = reqwest::Client::builder()
            .no_proxy()
            .cookie_store(true)
            .timeout(LIMIT)
            .build()?;
        let session: Value = http
            .post(format!("{origin}{ROUTE_AUTH_BROWSER_SESSION}"))
            .json(&json!({"credential":credential}))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        ensure!(session["authenticated"] == true, "not authenticated");
        let desc: Value = http
            .get(format!("{origin}{ROUTE_ENVIRONMENT_DESCRIPTOR}"))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        ensure!(
            desc["databaseMigration"] == 142,
            "unexpected database version"
        );
        let environment = desc["environmentId"]
            .as_str()
            .context("environment")?
            .to_owned();
        let socket = Self::connect(&http, &origin).await?;
        let mut app = Self {
            child,
            http,
            origin,
            environment,
            socket,
            diagnostics,
        };
        let config = app.call(WS_METHOD_SERVER_GET_CONFIG, json!({})).await?;
        ensure!(
            config["executionPlansV1"] == true,
            "{var} lacks executionPlansV1"
        );
        ensure!(
            if bridge {
                config.get("executionRunsV1").is_none()
            } else {
                config["executionRunsV1"] == true
            },
            "executionRunsV1 gate"
        );
        Ok(app)
    }

    async fn connect(http: &reqwest::Client, origin: &str) -> Result<Socket> {
        let response: Value = http
            .post(format!("{origin}{ROUTE_AUTH_WEBSOCKET_TICKET}/rpc"))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let ticket = response["ticket"].as_str().context("ticket")?;
        let mut request = format!("ws{}/ws?{PROTOCOL_QUERY_PARAM}={PROTOCOL_VERSION_TEXT}&{CLIENT_CAPABILITIES_QUERY_PARAM}={}&wsTicket={ticket}",
            &origin[4..],ClientCapabilities::all().to_query_param()).into_client_request()?;
        request
            .headers_mut()
            .insert(PROTOCOL_HEADER, PROTOCOL_VERSION_TEXT.parse()?);
        Ok(timeout(LIMIT, connect_async(request))
            .await?
            .map_err(|_| anyhow::anyhow!("WS upgrade failed"))?
            .0)
    }

    async fn begin(socket: &mut Socket, method: &str, input: Value) -> Result<String> {
        let id = Uuid::new_v4().as_u128().to_string();
        let request = json!({"_tag":"Request","id":id,"tag":method,"payload":input,"headers":[[PROTOCOL_HEADER,PROTOCOL_VERSION_TEXT]]});
        socket.send(Message::text(request.to_string())).await?;
        Ok(id)
    }

    async fn receive(socket: &mut Socket, id: &str) -> Result<Value> {
        loop {
            let msg = socket.next().await.context("WS closed")??;
            if msg.is_ping() || msg.is_pong() {
                continue;
            }
            let frame: Value = serde_json::from_slice(&msg.into_data())?;
            ensure!(frame["requestId"] == id, "wrong WS request id");
            return Ok(frame);
        }
    }

    async fn exit(&mut self, method: &str, input: Value) -> Result<Value> {
        let id = Self::begin(&mut self.socket, method, input).await?;
        let mut frame = timeout(LIMIT, Self::receive(&mut self.socket, &id)).await??;
        ensure!(frame["_tag"] == "Exit", "{method}: not unary");
        Ok(frame["exit"].take())
    }

    pub async fn call(&mut self, method: &str, input: Value) -> Result<Value> {
        let mut exit = self.exit(method, input).await?;
        ensure!(
            exit["_tag"] == "Success",
            "{method}: {}",
            exit["cause"][0]["error"]["_tag"]
        );
        Ok(exit["value"].take())
    }

    pub async fn refused(&mut self, method: &str, input: Value, tag: &str) -> Result<()> {
        let exit = self.exit(method, input).await?;
        ensure!(
            exit["_tag"] == "Failure" && exit["cause"][0]["error"]["_tag"] == tag,
            "{method}: expected {tag}"
        );
        Ok(())
    }

    pub async fn stream_until(
        &self,
        method: &str,
        input: Value,
        mut visit: impl FnMut(&Value) -> Result<bool>,
    ) -> Result<()> {
        let mut socket = Self::connect(&self.http, &self.origin).await?;
        let id = Self::begin(&mut socket, method, input).await?;
        timeout(LIMIT, async {
            loop {
                let frame = Self::receive(&mut socket, &id).await?;
                ensure!(frame["_tag"] == "Chunk", "{method} stream ended early");
                socket
                    .send(Message::text(
                        json!({"_tag":"Ack","requestId":id}).to_string(),
                    ))
                    .await?;
                for value in frame["values"].as_array().context("chunk values")? {
                    if visit(value)? {
                        socket
                            .send(Message::text(
                                json!({"_tag":"Interrupt","requestId":id}).to_string(),
                            ))
                            .await?;
                        socket.close(None).await?;
                        return Ok(());
                    }
                }
            }
        })
        .await
        .with_context(|| format!("{method}: stream timeout"))?
    }

    pub async fn stop(mut self) -> Result<()> {
        use nix::{
            sys::signal::{Signal, kill},
            unistd::Pid,
        };
        self.socket.close(None).await?;
        kill(
            Pid::from_raw(self.child.id().context("server exited")? as i32),
            Signal::SIGTERM,
        )?;
        let status = timeout(LIMIT, self.child.wait()).await??;
        ensure!(
            matches!(status.code(), Some(0 | 130)),
            "unclean shutdown: {status}"
        );
        ensure!(
            !timeout(LIMIT, self.diagnostics).await??,
            "P5 diagnostic during reopen"
        );
        Ok(())
    }

    pub async fn create(&mut self, project: &str, path: &str, thread: &str) -> Result<()> {
        self.call(
            "projects.mutate",
            json!({"type":"project.create","commandId":Uuid::new_v4().to_string(),
            "projectId":project,"title":"P7 qualification","workspaceRoot":path}),
        )
        .await?;
        self.thread(project, thread).await
    }

    pub async fn thread(&mut self, project: &str, thread: &str) -> Result<()> {
        self.call(WS_METHOD_ORCHESTRATION_DISPATCH_COMMAND,json!({"type":"thread.create","createdBy":"user","creationSource":"web",
            "commandId":format!("create-{thread}"),"threadId":thread,"projectId":project,"title":"Release test",
            "modelSelection":{"instanceId":"devReplay","model":"multi-turn"},"runtimeMode":"full-access","interactionMode":"default",
            "branch":null,"worktreePath":null})).await?;
        Ok(())
    }

    async fn dispatch(&mut self, id: &str, text: &str, model: Value) -> Result<u64> {
        let receipt = self.call(WS_METHOD_ORCHESTRATION_DISPATCH_COMMAND,json!({"type":"message.dispatch",
            "commandId":id,"threadId":PARENT,"messageId":format!("msg-{id}"),"createdBy":"user","creationSource":"web",
            "text":text,"attachments":[],"modelSelection":model,"dispatchMode":{"type":"start_immediately"}})).await?;
        receipt["sequence"].as_u64().context("missing receipt")
    }

    pub async fn parent(&mut self) -> Result<Parent> {
        let socket = UnixListener::bind("/tmp/parent.sock")?;
        let message = Uuid::new_v4().to_string();
        let sequence = self
            .dispatch(
                &message,
                "Run qualification.",
                json!({"instanceId":"controller","model":"controller"}),
            )
            .await?;
        let (conn, _) = timeout(LIMIT, socket.accept())
            .await
            .context("no parent ACP session")??;
        fs::remove_file("/tmp/parent.sock")?;
        Ok(Parent {
            socket: BufReader::new(conn),
            message,
            sequence,
        })
    }

    pub async fn message(&mut self, id: &str, text: &str) -> Result<u64> {
        let seq = self
            .dispatch(
                id,
                text,
                json!({"instanceId":"devReplay","model":"multi-turn"}),
            )
            .await?;
        self.settled(id, seq).await?;
        self.read_message(text).await?;
        Ok(seq)
    }

    async fn settled(&self, id: &str, seq: u64) -> Result<()> {
        let message_id = format!("msg-{id}");
        self.stream_until(
            WS_METHOD_ORCHESTRATION_SUBSCRIBE_THREAD,
            json!({"threadId":PARENT,"afterSequence":seq}),
            |item| {
                let event = &item["event"];
                if event["type"] != "run.updated" || event["payload"]["userMessageId"] != message_id
                {
                    return Ok(false);
                }
                let status = &event["payload"]["status"];
                ensure!(
                    status != "failed" && status != "interrupted" && status != "cancelled",
                    "ordinary turn failed"
                );
                Ok(status == "completed")
            },
        )
        .await
    }

    pub async fn read_message(&mut self, text: &str) -> Result<()> {
        let projection = self
            .call(
                WS_METHOD_ORCHESTRATION_GET_THREAD_PROJECTION,
                json!({"threadId":PARENT}),
            )
            .await?;
        ensure!(
            projection["messages"]
                .as_array()
                .context("messages")?
                .iter()
                .any(|m| m["text"] == text && m["role"] == "user"),
            "missing user message"
        );
        let hits = self
            .call("orchestration.searchThreads", json!({"query":text}))
            .await?;
        ensure!(
            hits["matches"]
                .as_array()
                .context("search")?
                .iter()
                .any(|m| m["threadId"] == PARENT
                    && m["projectId"] == PROJECT
                    && m["source"] == "user"),
            "message not searchable"
        );
        Ok(())
    }
}

pub fn children() -> Result<i64> {
    Ok(db()?.query_row(
        "SELECT count(*) FROM orchestration_v2_projection_threads WHERE thread_id <> ?1",
        [PARENT],
        |r| r.get(0),
    )?)
}

pub fn supplied_evidence(request: &str, packet: &str) -> Result<String> {
    let conn = db()?;
    let mut stmt = conn.prepare("SELECT i.requested_target_json,e.bound_target_json,e.observed_target_json,e.binding_json,e.child_thread_id,e.packet_sha256,e.state,e.outcome,e.attempt
        FROM canicode_invocations i JOIN canicode_execution_evidence e USING(invocation_id)
        WHERE i.project_id=?1 AND i.scope_kind='thread' AND i.scope_id=?2 AND i.request_id=?3")?;
    let mut rows = stmt.query([PROJECT, PARENT, request])?;
    let r = rows.next()?.context("missing supplied attempt")?;
    for col in 0..3 {
        let target: Value = serde_json::from_str(r.get_ref(col)?.as_str()?)?;
        ensure!(
            target["providerInstanceId"] == "ohmypi"
                && target["model"] == MODEL
                && target["effort"] == "xhigh",
            "target drift in evidence {col}"
        );
    }
    let digest = sha(packet.as_bytes());
    let binding: Value = serde_json::from_str(r.get_ref(3)?.as_str()?)?;
    ensure!(
        binding
            == json!({"version":1,"kind":"supplied_only","profile":PROFILE,"packetSha256":digest})
            && r.get_ref(5)?.as_str()? == digest,
        "wrong supplied binding"
    );
    ensure!(
        r.get_ref(6)?.as_str()? == "terminal"
            && r.get_ref(7)?.as_str()? == "verified_complete"
            && r.get::<_, i64>(8)? == 1,
        "supplied outcome"
    );
    let child: String = r.get(4)?;
    ensure!(
        !child.is_empty() && child != PARENT && rows.next()?.is_none(),
        "missing or duplicate supplied child"
    );
    Ok(child)
}

pub async fn review(
    parent: &mut Parent,
    listener: &mut Listener,
    id: &str,
    text: &str,
) -> Result<String> {
    let (result, ()) = tokio::try_join!(
        async {
            let reply = parent
                .call("delegate_task", supplied_request(id, text))
                .await?;
            ensure!(
                reply["isError"] != true,
                "supplied-only delegation rejected"
            );
            Ok::<_, anyhow::Error>(reply)
        },
        async {
            let mut request = listener.next().await?;
            ensure!(
                request.packet()?.as_bytes() == text.as_bytes(),
                "non-verbatim inference"
            );
            // Change only the top-level field of a known-good real request.
            // No canary string: marker filtering alone must not pass Gate 3.
            request.body["instructions"] = json!("Inherit the parent workspace instructions.");
            ensure!(
                request.packet().is_err(),
                "accepted inherited top-level instructions"
            );
            request.complete().await
        }
    )?;
    let child = supplied_evidence(id, text)?;
    ensure!(
        result["childThreadId"] == child,
        "delegate/evidence mismatch"
    );
    Ok(child)
}
