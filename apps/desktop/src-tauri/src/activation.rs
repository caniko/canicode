use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Mutex};
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;

pub(crate) const EVENT: &str = "canicode:activation";
#[cfg(unix)]
const RELOAD_CONNECTIONS_EVENT: &str = "canicode:reload-connections";
#[cfg(unix)]
const RELOAD_CONNECTIONS_COMMAND: &[u8] = b"reload-connections\n";

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Request {
    version: u8,
    request_id: String,
    #[serde(rename = "type")]
    kind: String,
    workspace_root: String,
    platform: String,
}

struct Pending {
    request: Request,
    reply: oneshot::Sender<Value>,
    dispatched: bool,
}

#[derive(Default)]
pub(crate) struct Activation(Mutex<(bool, BTreeMap<String, Pending>)>);

impl Activation {
    pub(crate) fn set_ready(&self, app: &AppHandle, ready: bool) -> Result<(), String> {
        let mut state = self
            .0
            .lock()
            .map_err(|_| "Desktop activation unavailable")?;
        state.0 = ready;
        if ready {
            for pending in state.1.values_mut() {
                if !pending.dispatched {
                    app.emit_to("main", EVENT, &pending.request)
                        .map_err(|error| error.to_string())?;
                    pending.dispatched = true;
                }
            }
        } else {
            state.1.retain(|_, pending| !pending.dispatched);
        }
        Ok(())
    }

    pub(crate) fn complete(&self, response: Value) -> Result<(), String> {
        let id = response
            .get("requestId")
            .and_then(Value::as_str)
            .ok_or("Missing activation request ID")?;
        if response["version"] != 1 || response["ok"].as_bool().is_none() {
            return Err("Invalid desktop activation response".into());
        }
        let mut state = self
            .0
            .lock()
            .map_err(|_| "Desktop activation unavailable")?;
        if state.1.get(id).is_some_and(|pending| pending.dispatched)
            && let Some(pending) = state.1.remove(id)
        {
            let _ = pending.reply.send(response);
        }
        Ok(())
    }

    pub(crate) async fn request(&self, app: &AppHandle, request: Request) -> Value {
        let id = request.request_id.clone();
        let is_absolute = std::path::Path::new(&request.workspace_root).is_absolute();
        if request.version != 1
            || request.kind != "open-workspace"
            || !is_absolute
            || id.trim().is_empty()
            || id.len() > 256
            || request.workspace_root.len() > 16_384
            || request.workspace_root.contains('\0')
        {
            return failure(
                &id,
                "invalid-request",
                "Invalid workspace activation request.",
            );
        }
        if request.platform != crate::platform() {
            return failure(
                &id,
                "platform-mismatch",
                "The workspace belongs to a different platform.",
            );
        }
        let receive = {
            let Ok(mut state) = self.0.lock() else {
                return failure(
                    &id,
                    "renderer-unavailable",
                    "Desktop activation is unavailable.",
                );
            };
            if state.1.len() >= 32 || state.1.contains_key(&id) {
                return failure(
                    &id,
                    "invalid-request",
                    "Too many active requests or duplicate request ID.",
                );
            }
            let (reply, receive) = oneshot::channel();
            let dispatched = state.0 && app.emit_to("main", EVENT, &request).is_ok();
            state.1.insert(
                id.clone(),
                Pending {
                    request,
                    reply,
                    dispatched,
                },
            );
            receive
        };
        let _ = crate::reveal(app);
        match tokio::time::timeout(std::time::Duration::from_secs(15), receive).await {
            Ok(Ok(response)) => response,
            Ok(Err(_)) => failure(
                &id,
                "renderer-unavailable",
                "The renderer closed before opening the workspace.",
            ),
            Err(_) => {
                if let Ok(mut state) = self.0.lock() {
                    state.1.remove(&id);
                }
                failure(
                    &id,
                    "request-timeout",
                    "The renderer did not open the workspace in time.",
                )
            }
        }
    }
}

fn failure(id: &str, code: &str, message: &str) -> Value {
    json!({"version": 1, "requestId": id, "ok": false, "code": code, "message": message})
}

pub(crate) fn handle_arguments(app: &AppHandle, args: &[String], cwd: &std::path::Path) {
    let Some([_, flag, workspace]) = args.get(..) else {
        return;
    };
    if flag != "--open-workspace" {
        return;
    }
    let root = cwd.join(workspace);
    let Some(root) = root.to_str() else {
        return;
    };
    let Ok(id) = crate::random_id() else {
        return;
    };
    let app = app.clone();
    let request = Request {
        version: 1,
        request_id: id,
        kind: "open-workspace".into(),
        workspace_root: root.into(),
        platform: crate::platform().into(),
    };
    tauri::async_runtime::spawn(async move {
        use tauri::Manager;
        let state = app.state::<crate::bridge::State>();
        let response = state.activation.request(&app, request).await;
        if response["ok"] != true {
            tracing::warn!(
                code = response["code"].as_str(),
                "Workspace activation did not complete"
            );
        }
    });
}

#[cfg(unix)]
fn socket_path(home: &std::path::Path) -> std::path::PathBuf {
    use sha2::{Digest, Sha256};
    use std::os::unix::ffi::OsStrExt;

    let state_dir = home.join("userdata");
    let uid = nix::unistd::geteuid().as_raw();
    let digest = Sha256::digest(state_dir.as_os_str().as_bytes());
    let prefix = digest[..12]
        .iter()
        .fold(0_u128, |value, byte| value * 256 + u128::from(*byte));
    let name = format!("{prefix:024x}.sock");
    let directory = format!("t3code-{uid}");
    let mut dir = std::env::temp_dir().join(&directory);
    if dir.join(&name).as_os_str().as_bytes().len()
        > if cfg!(target_os = "linux") { 107 } else { 103 }
    {
        dir = std::path::Path::new("/tmp").join(directory);
    }
    dir.join(name)
}

#[cfg(unix)]
pub(crate) fn notify_connection_reload(home: &std::path::Path) -> bool {
    use std::{
        io::{BufRead, BufReader, Read, Write},
        os::unix::net::UnixStream,
        time::Duration,
    };

    fn notify(home: &std::path::Path) -> std::io::Result<bool> {
        let mut stream = UnixStream::connect(socket_path(home))?;
        let wait = Some(Duration::from_secs(2));
        stream.set_write_timeout(wait)?;
        stream.set_read_timeout(wait)?;
        stream.write_all(RELOAD_CONNECTIONS_COMMAND)?;
        let mut response = Vec::new();
        BufReader::new(stream.take(128)).read_until(b'\n', &mut response)?;
        Ok(serde_json::from_slice::<Value>(&response)
            .is_ok_and(|reply| reply["version"] == 1 && reply["ok"] == true))
    }
    notify(home).unwrap_or(false)
}

#[cfg(unix)]
pub(crate) async fn listen(app: AppHandle, home: &std::path::Path) -> anyhow::Result<()> {
    use anyhow::ensure;
    use std::{
        fs,
        os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
        time::Duration,
    };
    use tauri::Manager;
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
        net::{UnixListener, UnixStream},
        time::timeout,
    };

    let socket = socket_path(home);
    let dir = socket.parent().expect("activation socket has a directory");
    let uid = nix::unistd::geteuid().as_raw();
    match fs::DirBuilder::new().mode(0o700).create(dir) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.into()),
    }
    let meta = fs::symlink_metadata(dir)?;
    ensure!(
        meta.is_dir() && meta.uid() == uid && meta.permissions().mode() & 0o077 == 0,
        "Unsafe desktop activation directory"
    );
    match fs::symlink_metadata(&socket) {
        Ok(meta) => {
            ensure!(
                meta.file_type().is_socket() && meta.uid() == uid,
                "Unsafe desktop activation path"
            );
            match UnixStream::connect(&socket).await {
                Ok(_) => anyhow::bail!("A desktop activation listener is already running"),
                Err(error) if error.kind() == std::io::ErrorKind::ConnectionRefused => {
                    fs::remove_file(&socket)?
                }
                Err(error) => return Err(error.into()),
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let listener = UnixListener::bind(&socket)?;
    let permits = std::sync::Arc::new(tokio::sync::Semaphore::new(32));
    loop {
        let (stream, _) = listener.accept().await?;
        let Ok(permit) = permits.clone().try_acquire_owned() else {
            continue;
        };
        let app = app.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let (reader, mut writer) = stream.into_split();
            use tokio::io::AsyncReadExt;
            let mut reader = BufReader::new(reader.take(65_537));
            let mut line = Vec::new();
            let response =
                match timeout(Duration::from_secs(5), reader.read_until(b'\n', &mut line)).await {
                    Ok(Ok(_)) if line == RELOAD_CONNECTIONS_COMMAND => json!({
                        "version": 1,
                        "ok": app.emit_to("main", RELOAD_CONNECTIONS_EVENT, ()).is_ok()
                    }),
                    Ok(Ok(bytes))
                        if (1..=65_536).contains(&bytes) && line.last() == Some(&b'\n') =>
                    {
                        match serde_json::from_slice::<Request>(&line) {
                            Ok(request) => {
                                app.state::<crate::bridge::State>()
                                    .activation
                                    .request(&app, request)
                                    .await
                            }
                            Err(_) => failure(
                                "invalid-request",
                                "invalid-request",
                                "Invalid workspace activation request.",
                            ),
                        }
                    }
                    _ => failure(
                        "invalid-request",
                        "invalid-request",
                        "No complete workspace activation request.",
                    ),
                };
            let _ = timeout(
                Duration::from_secs(2),
                writer.write_all(format!("{response}\n").as_bytes()),
            )
            .await;
        });
    }
}
