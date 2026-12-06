use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    process::Command,
};

fn binary() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_canicode-native"));
    command
        .kill_on_drop(true)
        .env_remove("CANICODE_MESH_KEY")
        .env_remove("CANICODE_WG_INTERFACE")
        .env_remove("CANICODE_WG_CIDRS");
    command
}

async fn conversation(mode: &str, disabled: bool, commands: &[Value]) -> Result<Vec<Value>> {
    tokio::time::timeout(Duration::from_secs(8), async {
        let mut child = binary()
            .arg(mode)
            .env(
                "CANICODE_DISABLE_PROCESS_MONITOR",
                if disabled { "1" } else { "0" },
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let mut stdin = child.stdin.take().context("missing stdin")?;
        for command in commands {
            stdin.write_all(command.to_string().as_bytes()).await?;
            stdin.write_all(b"\n").await?;
        }
        let mut stdin = Some(stdin);
        if mode != "ipc" {
            drop(stdin.take());
        }
        let mut lines = BufReader::new(child.stdout.take().context("missing stdout")?).lines();
        let mut replies = Vec::new();
        while let Some(line) = lines.next_line().await? {
            replies.push(serde_json::from_str(&line)?);
            if mode == "ipc" && replies.len() == commands.len() {
                drop(stdin.take());
            }
        }
        assert!(child.wait().await?.success());
        Ok(replies)
    })
    .await?
}

#[tokio::test]
async fn cli_and_ipc_agree_on_verified_ip_and_disabled_actor_is_not_spawned() -> Result<()> {
    let url = "http://[::ffff:127.99.0.1]:1234";
    let replies = conversation("ipc", true, &[
        json!({"id":"a","op":"health","params":{}}),
        json!({"id":"b","op":"process.snapshot","params":{}}),
        json!({"id":"c","op":"wg.verifyPeerUrl","params":{"url":url,"allowedCidrs":[],"wgInterface":"unconfigured"}}),
    ]).await?;
    assert_eq!(replies.len(), 3);
    assert_eq!(replies[0]["ok"], true);
    let names = replies[0]["result"]["actors"]
        .as_array()
        .context("missing health actor list")?;
    assert!(!names.contains(&json!("ProcessMonitorActor")));
    assert_eq!(
        replies[1],
        json!({"id":"b","ok":true,"result":{"disabled":true,"processes":[]}})
    );
    let output = binary()
        .args(["wg-verify-url", "--url", url])
        .output()
        .await?;
    assert!(output.status.success());
    let verified: Value = serde_json::from_slice(&output.stdout)?;
    assert_eq!(replies[2]["result"], verified);
    assert_eq!(verified["transport"], "loopback");
    assert_eq!(verified["resolvedIp"], "127.99.0.1");
    assert!(verified["interface"].is_null());
    assert_eq!(verified.as_object().unwrap().len(), 5);
    let output = binary()
        .args(["wg-verify-url", "--url", "http://[::ffff:192.168.10.2]"])
        .output()
        .await?;
    assert_eq!(output.status.code(), Some(2));
    let rejected: Value = serde_json::from_slice(&output.stdout)?;
    assert_eq!(rejected["allowed"], false);
    assert_eq!(rejected["resolvedIp"], "192.168.10.2");
    Ok(())
}

#[tokio::test]
async fn disabled_monitor_answers_protocol_three_without_sampling() -> Result<()> {
    let replies = conversation("resource-monitor", true, &[
        json!({"version":3,"type":"configure","rootPid":std::process::id(),"sampleIntervalMs":0,"externalProcesses":[]}),
        json!({"version":3,"type":"setExternalProcesses","processes":[]}),
        json!({"version":3,"type":"setSampleInterval","sampleIntervalMs":0}),
        json!({"version":3,"type":"setStreaming","enabled":true}),
        json!({"version":3,"type":"sampleNow","requestId":"sample"}),
        json!({"version":3,"type":"processTable","requestId":"table","identities":true}),
        json!({"version":3,"type":"readHistory","requestId":"history","windowMs":5000}),
        json!({"version":3,"type":"memoryPressure","requestId":"pressure"}),
        json!({"version":3,"type":"shutdown"}),
    ]).await?;
    assert_eq!(replies[0]["type"], "hello");
    assert!(
        replies
            .iter()
            .all(|reply| reply["version"] == 3 && reply["type"] != "error")
    );
    let reply = |request: &str| {
        replies
            .iter()
            .find(|value| value["requestId"] == request)
            .unwrap()
    };
    assert_eq!(reply("sample")["scannedProcessCount"], 0);
    assert_eq!(reply("sample")["disabled"], true);
    assert_eq!(reply("table")["processes"], json!([]));
    assert_eq!(reply("history")["snapshots"][0]["disabled"], true);
    assert_eq!(reply("pressure")["level"], Value::Null);
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn ipc_disconnect_reaps_its_pty() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(8), async {
        let (mut child, stdin, _, pid) = ipc_with_pty().await?;
        drop(stdin);
        assert!(child.wait().await?.success());
        assert_reaped(pid);
        Ok(())
    }).await?
}

#[cfg(unix)]
async fn ipc_with_pty() -> Result<(tokio::process::Child, tokio::process::ChildStdin,
    IpcLines, nix::unistd::Pid)> {
    let (child, mut stdin, mut lines) = start_ipc()?;
    send(&mut stdin, json!({"id":"pty","op":"pty.spawn","params":{
        "sessionId":"owned","shell":"/bin/sh","args":["-c", "while read -r line; do :; done"],
        "cols":80,"rows":24
    }})).await?;
    let response = response(&mut lines).await?;
    assert_eq!(response["id"], "pty");
    assert_eq!(response["ok"], true, "{response}");
    let pid = response["result"]["pid"].as_i64().context("missing PTY child PID")?;
    Ok((child, stdin, lines, nix::unistd::Pid::from_raw(i32::try_from(pid)?)))
}

#[cfg(unix)]
fn assert_reaped(pid: nix::unistd::Pid) {
    assert_eq!(nix::unistd::getpgid(Some(pid)), Err(nix::errno::Errno::ESRCH));
}

type IpcLines = tokio::io::Lines<BufReader<tokio::process::ChildStdout>>;

fn start_ipc() -> Result<(tokio::process::Child, tokio::process::ChildStdin, IpcLines)> {
    let mut child = binary()
        .arg("ipc")
        .env("HTTP_PROXY", "http://127.0.0.1:1")
        .env("http_proxy", "http://127.0.0.1:1")
        .env("ALL_PROXY", "http://127.0.0.1:1")
        .env("NO_PROXY", "").env("no_proxy", "")
        .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn()?;
    let stdin = child.stdin.take().context("missing stdin")?;
    let lines = BufReader::new(child.stdout.take().context("missing stdout")?).lines();
    Ok((child, stdin, lines))
}

async fn send(stdin: &mut tokio::process::ChildStdin, request: Value) -> Result<()> {
    let mut line = serde_json::to_vec(&request)?;
    line.push(b'\n');
    stdin.write_all(&line).await?;
    Ok(())
}

async fn response(lines: &mut IpcLines) -> Result<Value> {
    loop {
        let value: Value = serde_json::from_str(&lines.next_line().await?.context("IPC disconnected")?)?;
        if value.get("id").is_some() {
            return Ok(value);
        }
    }
}

struct Proxy {
    address: std::net::SocketAddr,
    token: String,
}

async fn peer_proxy(stdin: &mut tokio::process::ChildStdin, lines: &mut IpcLines) -> Result<Proxy> {
    send(stdin, json!({"id":"proxy","op":"wg.peerProxy","params":{}})).await?;
    let reply = response(lines).await?;
    assert_eq!(reply["id"], "proxy");
    assert_eq!(reply["ok"], true, "{reply}");
    let endpoint = &reply["result"];
    let address = endpoint["proxyUrl"].as_str().and_then(|url| url.strip_prefix("http://"))
        .context("missing loopback proxy URL")?.parse::<std::net::SocketAddr>()?;
    assert_eq!(address.ip(), std::net::Ipv4Addr::LOCALHOST);
    let token = endpoint["proxyToken"].as_str().context("missing proxy token")?;
    assert_eq!(token.len(), 64);
    assert!(token.bytes().all(|byte| byte.is_ascii_hexdigit()));
    Ok(Proxy { address, token: token.to_owned() })
}

async fn open_peer(
    proxy: &Proxy,
    target: &str,
    token: Option<&str>,
    method: &str,
    length: usize,
) -> Result<BufReader<TcpStream>> {
    let mut stream = TcpStream::connect(proxy.address).await?;
    let auth = token.map_or_else(String::new, |token| format!("X-Canicode-Proxy-Auth: {token}\r\n"));
    stream.write_all(format!(
        "{method} /ignored HTTP/1.1\r\nHost: localhost\r\n\
        {auth}X-Canicode-Peer-Target: {target}\r\n\
        X-Canicode-WG-Interface: no-such-wg\r\nX-Canicode-WG-Cidrs: 127.0.0.0/8, ::1/128\r\n\
        X-Canicode-Proxy-Extra: private\r\nX-Canicode-Peer-Extra: private\r\n\
        X-Canicode-WG-Extra: private\r\nX-Peer: test\r\nContent-Length: {length}\r\n\r\n"
    ).as_bytes()).await?;
    Ok(BufReader::new(stream))
}

async fn headers(stream: &mut BufReader<TcpStream>) -> Result<String> {
    let mut result = String::new();
    loop {
        let start = result.len();
        assert_ne!(stream.read_line(&mut result).await?, 0, "HTTP headers ended prematurely");
        if &result[start..] == "\r\n" {
            return Ok(result);
        }
    }
}

async fn upstream_request(listener: &TcpListener, method: &str) -> Result<BufReader<TcpStream>> {
    let mut stream = BufReader::new(listener.accept().await?.0);
    let request = headers(&mut stream).await?;
    assert!(request.starts_with(&format!("{method} /peer?q=1 HTTP/1.1\r\n")), "{request}");
    assert!(request.contains(&format!("host: {}\r\n", listener.local_addr()?)), "{request}");
    assert!(request.contains("x-peer: test\r\n"), "{request}");
    assert!(!request.contains("x-canicode-"), "{request}");
    Ok(stream)
}

fn peer_url(listener: &TcpListener) -> Result<String> {
    Ok(format!("http://{}/peer?q=1#fragment", listener.local_addr()?))
}

#[tokio::test]
async fn peer_proxy_ignores_env_proxies_and_preserves_raw_307_and_308() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(8), async {
        let (mut child, mut stdin, mut lines) = start_ipc()?;
        let proxy = peer_proxy(&mut stdin, &mut lines).await?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        for status in [307, 308] {
            let mut client = open_peer(&proxy, &peer_url(&listener)?, Some(&proxy.token), "POST", 2).await?;
            client.write_all(&[0, 0x80]).await?;
            let mut upstream = upstream_request(&listener, "POST").await?;
            let mut bytes = [0; 2];
            upstream.read_exact(&mut bytes).await?;
            assert_eq!(bytes, [0, 0x80]);
            let location = format!("http://{}/not-followed", listener.local_addr()?);
            upstream.write_all(format!(
                "HTTP/1.1 {status} Redirect\r\nLocation: {location}\r\nX-Peer: one\r\nX-Peer: two\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
            ).as_bytes()).await?;
            let response = headers(&mut client).await?;
            assert!(response.starts_with(&format!("HTTP/1.1 {status} ")), "{response}");
            for value in [format!("location: {location}"), "x-peer: one".into(), "x-peer: two".into()] {
                assert!(response.contains(&format!("{value}\r\n")), "{response}");
            }
            client.read_exact(&mut bytes).await?;
            assert_eq!(&bytes, b"ok");
        }
        drop(stdin);
        assert!(child.wait().await?.success());
        Ok(())
    }).await?
}

#[tokio::test]
async fn peer_proxy_streams_sse_before_eof_and_cancels_when_client_drops() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(8), async {
        let (mut child, mut stdin, mut lines) = start_ipc()?;
        let proxy = peer_proxy(&mut stdin, &mut lines).await?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let mut client = open_peer(&proxy, &peer_url(&listener)?, Some(&proxy.token), "GET", 0).await?;
        let mut upstream = upstream_request(&listener, "GET").await?;
        upstream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\
            Transfer-Encoding: chunked\r\n\r\nb\r\ndata: one\n\n\r\n").await?;
        let response = headers(&mut client).await?;
        assert!(response.starts_with("HTTP/1.1 200 "));
        assert!(response.contains("content-type: text/event-stream\r\n"));
        let mut line = String::new();
        while line != "data: one\n" {
            line.clear();
            assert_ne!(client.read_line(&mut line).await?, 0);
        }
        drop(client);
        assert_eq!(upstream.read(&mut [0]).await?, 0);

        let client = open_peer(&proxy, &peer_url(&listener)?, Some(&proxy.token), "GET", 0).await?;
        let mut upstream = upstream_request(&listener, "GET").await?;
        drop(client);
        assert_eq!(upstream.read(&mut [0]).await?, 0);
        drop(stdin);
        assert!(child.wait().await?.success());
        Ok(())
    }).await?
}

#[tokio::test]
async fn peer_proxy_streams_a_50_mib_upload_before_request_eof() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(8), async {
        const CHUNK_SIZE: usize = 64 * 1024;
        const CHUNKS: usize = 50 * 1024 * 1024 / CHUNK_SIZE + 1;
        let (mut child, mut stdin, mut lines) = start_ipc()?;
        let proxy = peer_proxy(&mut stdin, &mut lines).await?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let mut client = open_peer(&proxy, &peer_url(&listener)?, Some(&proxy.token), "POST", CHUNK_SIZE * CHUNKS).await?;
        let mut upstream = upstream_request(&listener, "POST").await?;
        let chunk = vec![0xbe; CHUNK_SIZE];
        let mut received = vec![0; CHUNK_SIZE];
        client.write_all(&chunk).await?;
        upstream.read_exact(&mut received).await?;
        assert_eq!(received, chunk);
        let upload = async {
            for _ in 1..CHUNKS {
                client.write_all(&chunk).await?;
            }
            Ok::<_, anyhow::Error>(())
        };
        let receive = async {
            for _ in 1..CHUNKS {
                upstream.read_exact(&mut received).await?;
                assert_eq!(received, chunk);
            }
            Ok::<_, anyhow::Error>(())
        };
        tokio::try_join!(upload, receive)?;
        upstream.write_all(b"HTTP/1.1 201 Created\r\nContent-Length: 0\r\n\r\n").await?;
        assert!(headers(&mut client).await?.starts_with("HTTP/1.1 201 "));
        drop(stdin);
        assert!(child.wait().await?.success());
        Ok(())
    }).await?
}

#[tokio::test]
async fn peer_proxy_reuses_one_endpoint_rejects_bad_auth_and_stops_on_ipc_eof() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(8), async {
        let (mut child, mut stdin, mut lines) = start_ipc()?;
        let proxy = peer_proxy(&mut stdin, &mut lines).await?;
        let again = peer_proxy(&mut stdin, &mut lines).await?;
        assert_eq!(again.address, proxy.address);
        assert!(again.token == proxy.token);
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let wrong = if proxy.token.starts_with('0') { "1".repeat(64) } else { "0".repeat(64) };
        for token in [None, Some(wrong.as_str())] {
            let mut client = open_peer(&proxy, &peer_url(&listener)?, token, "GET", 0).await?;
            assert!(headers(&mut client).await?.starts_with("HTTP/1.1 403 "));
        }
        let mut client = open_peer(&proxy, "http://192.0.2.1:8123/", Some(&proxy.token), "GET", 0).await?;
        assert!(headers(&mut client).await?.starts_with("HTTP/1.1 403 "));
        let client = open_peer(&proxy, &peer_url(&listener)?, Some(&proxy.token), "GET", 0).await?;
        let mut upstream = upstream_request(&listener, "GET").await?;
        drop(stdin);
        assert_eq!(upstream.read(&mut [0]).await?, 0);
        assert!(child.wait().await?.success());
        assert!(TcpStream::connect(proxy.address).await.is_err());
        drop(client);

        let (mut child, mut stdin, mut lines) = start_ipc()?;
        let next = peer_proxy(&mut stdin, &mut lines).await?;
        assert!(next.token != proxy.token);
        // Zero-credential listener authentication challenge on a keep-alive connection.
        let mut challenge_stream = BufReader::new(TcpStream::connect(next.address).await?);
        let nonce = "0123456789abcdef0123456789abcdef";
        challenge_stream.get_mut().write_all(format!(
            "OPTIONS /__canicode_proxy_auth HTTP/1.1\r\nHost: localhost\r\nX-Canicode-Proxy-Nonce: {nonce}\r\nConnection: keep-alive\r\n\r\n"
        ).as_bytes()).await?;
        let challenge_reply = headers(&mut challenge_stream).await?;
        assert!(challenge_reply.starts_with("HTTP/1.1 200 "), "{challenge_reply}");
        let proof_line = challenge_reply
            .lines()
            .find(|line| line.to_ascii_lowercase().starts_with("x-canicode-proxy-proof:"))
            .context("missing challenge proof header")?;
        let proof = proof_line.split_once(':').context("malformed proof header")?.1.trim();
        assert_eq!(proof.len(), 64);
        assert!(proof.bytes().all(|b| b.is_ascii_hexdigit()));
        drop(challenge_stream);
        drop(stdin);
        assert!(child.wait().await?.success());
        Ok(())
    }).await?
}

#[cfg(unix)]
#[tokio::test]
async fn sigterm_cancels_pending_http_and_reaps_pty_with_stdin_still_open() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(8), async {
        let (mut child, mut stdin, mut lines, pid) = ipc_with_pty().await?;
        let proxy = peer_proxy(&mut stdin, &mut lines).await?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let client = open_peer(&proxy, &peer_url(&listener)?, Some(&proxy.token), "GET", 0).await?;
        let mut http = upstream_request(&listener, "GET").await?;
        send(&mut stdin, json!({"id":"resize","op":"pty.resize","params":{
            "sessionId":"owned","cols":81,"rows":25
        }})).await?;
        assert_eq!(response(&mut lines).await?["ok"], true);
        let process = i32::try_from(child.id().context("missing IPC PID")?)?;
        nix::sys::signal::kill(nix::unistd::Pid::from_raw(process), nix::sys::signal::Signal::SIGTERM)?;
        assert!(child.wait().await?.success());
        assert_reaped(pid);
        assert_eq!(http.read_line(&mut String::new()).await?, 0);
        assert!(lines.next_line().await?.is_none());
        drop(client);
        drop(stdin);
        Ok(())
    }).await?
}

#[cfg(unix)]
#[tokio::test]
async fn active_monitor_never_serializes_secret_argv() -> Result<()> {
    let mut child = Command::new("/bin/sh")
        .kill_on_drop(true)
        .args([
            "-c",
            "read -r line",
            "resource-monitor-test",
            "--token",
            "synthetic-only-argv",
            "CANICODE_CLOUDFLARE_ACCESS_CLIENT_SECRET=synthetic-cf-env",
            "CF_ACCESS_CLIENT_ID=synthetic-cf-id",
            "CF-Access-Client-Secret=synthetic-cf-header",
            "CUSTOM_SECRET=synthetic-custom-secret",
            "CUSTOM_TOKEN=synthetic-custom-token",
            "CUSTOM_KEY=synthetic-custom-key",
            "CUSTOM_PASSWORD=synthetic-custom-password",
            "synthetic-unclassified-argument",
        ])
        .stdin(Stdio::piped())
        .spawn()?;
    let pid = child.id().context("missing sample fixture PID")?;
    let replies = conversation("resource-monitor", false, &[
        json!({"version":3,"type":"configure","rootPid":pid,"sampleIntervalMs":0,"externalProcesses":[]}),
        json!({"version":3,"type":"sampleNow","requestId":"sample"}),
        json!({"version":3,"type":"readHistory","requestId":"history","windowMs":5000}),
        json!({"version":3,"type":"shutdown"}),
    ]).await?;
    let sample = replies
        .iter()
        .find(|value| value["requestId"] == "sample")
        .context("missing sample")?;
    let history = replies.iter().find(|value| value["requestId"] == "history")
        .context("missing history")?;
    for snapshot in [sample, &history["snapshots"][0]] {
        let row = snapshot["processes"].as_array().context("missing processes")?
            .iter().find(|row| row["pid"] == pid).context("fixture process not collected")?;
        assert!(!row.to_string().contains("synthetic-"), "{row}");
        let argv = row["argv"].as_array().context("missing argv")?;
        assert_eq!(argv.len(), 1);
        assert_eq!(row["command"], argv[0]);
    }
    child.kill().await?;
    Ok(())
}
