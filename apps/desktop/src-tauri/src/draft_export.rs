use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env,
    ffi::OsString,
    fs::{self, File},
    io::{BufWriter, Write},
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub(crate) const READER: &str = include_str!("../../../web/src/platform/tauriDraftExport.ts");
const FILE_NAME: &str = "tauri-draft-export.v1.json";

#[derive(Deserialize)]
pub(crate) struct Snapshot {
    composer: Option<String>,
    runtime: Option<Runtime>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Runtime {
    version: u32,
    environment_ids: Vec<String>,
    catalog: Option<String>,
}

#[derive(Deserialize)]
struct Composer {
    state: DraftState,
}

#[derive(Deserialize)]
struct DraftState {
    #[serde(rename = "draftsByThreadKey", alias = "draftsByThreadId")]
    drafts: BTreeMap<String, Value>,
    #[serde(
        default,
        rename = "draftThreadsByThreadKey",
        alias = "draftThreadsByThreadId"
    )]
    threads: BTreeMap<String, Value>,
}

fn drafts(raw: Option<&str>) -> Result<Vec<Value>> {
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let Composer { mut state } =
        serde_json::from_str(raw).map_err(|_| anyhow::anyhow!("Invalid composer storage"))?;
    let mut rows = Vec::new();
    for (key, draft) in state.drafts {
        ensure!(!key.trim().is_empty(), "Missing draft key");
        let prompt = draft["prompt"].as_str().context("Invalid draft prompt")?;
        let mut content = !prompt.trim().is_empty() || !draft["replyTo"].is_null();
        for field in [
            "attachments",
            "files",
            "terminalContexts",
            "previewAnnotations",
            "reviewComments",
            "threadContexts",
            "environmentContexts",
        ] {
            if let Some(items) = draft.get(field) {
                content |= !items
                    .as_array()
                    .context("Invalid draft content")?
                    .is_empty();
            }
        }
        // Composer also persists empty rows containing only a model/mode preference.
        if !content {
            continue;
        }
        let thread = state.threads.remove(&key);
        ensure!(
            thread.as_ref().is_none_or(Value::is_object),
            "Invalid draft thread"
        );
        let mut row = json!({"threadKey": key, "draftThread": thread});
        row["draft"] = draft;
        rows.push(row);
    }
    Ok(rows)
}

fn connections(runtime: Option<Runtime>) -> Result<Value> {
    let Some(runtime) = runtime else {
        return Ok(Value::Null);
    };
    ensure!(runtime.version == 5, "Unsupported connection runtime");
    let mut result = json!({"version": 5, "environmentIds": runtime.environment_ids});
    let catalog: Value = match runtime.catalog {
        Some(raw) => serde_json::from_str(&raw).context("Invalid connection catalog")?,
        None => json!({"schemaVersion": 1, "targets": [], "profiles": []}),
    };
    ensure!(catalog["schemaVersion"] == 1, "Unsupported catalog version");
    for (kind, count) in [("targets", "targetCount"), ("profiles", "profileCount")] {
        let entries = catalog[kind]
            .as_array()
            .context("Invalid catalog entries")?;
        let mut rows = Vec::with_capacity(entries.len());
        for entry in entries {
            let mut row = json!({"environmentId": entry["environmentId"].as_str().context("Invalid environment ID")?});
            for field in ["_tag", "connectionId", "label", "network"] {
                if let Some(value) = entry.get(field) {
                    ensure!(value.is_string(), "Invalid connection metadata");
                    row[field] = value.clone();
                }
            }
            if let Some(learned) = entry["learned"].as_bool() {
                row["learned"] = learned.into();
            }
            rows.push(row);
        }
        result[count] = rows.len().into();
        result[kind] = Value::Array(rows);
    }
    result["disabledEnvironmentIds"] = match catalog.get("disabledEnvironmentIds") {
        Some(ids) => {
            ensure!(
                ids.as_array()
                    .is_some_and(|ids| ids.iter().all(Value::is_string)),
                "Invalid disabled environment IDs"
            );
            ids.clone()
        }
        None => Value::Array(Vec::new()),
    };
    Ok(result)
}

fn credential_field(name: &str) -> bool {
    let name: String = name
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .collect();
    [
        "token",
        "credential",
        "bearer",
        "dpop",
        "privatekey",
        "secret",
        "password",
        "authorization",
        "apikey",
        "cookie",
        "jwk",
        "passphrase",
        "signingkey",
        "keypair",
        "authheader",
        "privatepem",
        "sshkey",
        "keymaterial",
        "jwt",
    ]
    .iter()
    .any(|part| name.contains(part))
        || matches!(
            name.as_str(),
            "auth" | "pem" | "kty" | "sessionkey" | "ticket"
        )
}

fn check_text(text: &str) -> Result<()> {
    if text.len() < 5 {
        return Ok(());
    }
    if text.contains("eyJ") {
        for token in
            text.split(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '-' | '_' | '.'))
        {
            ensure!(
                !token.starts_with("eyJ") || token.matches('.').count() < 2,
                "JWT in draft"
            );
        }
    }
    let lower = text.to_ascii_lowercase();
    ensure!(
        !lower.contains("private key-----")
            && !lower.contains("private key block-----")
            && !lower.contains("bearer ")
            && !lower.contains("bearer\t")
            && !lower.contains("dpop ")
            && !lower.contains("dpop\t")
            && !lower.contains("\"kty\"")
            && !lower.contains("/api/assets/"),
        "Credential-like draft content"
    );
    for word in lower.split_whitespace() {
        if let Some((_, rest)) = word.split_once("://") {
            ensure!(
                !rest
                    .split(['/', '?', '#'])
                    .next()
                    .is_some_and(|host| host.contains('@')),
                "URL contains credentials"
            );
        }
        for part in word.split(['?', '&', '#', ';']) {
            if let Some((key, _)) = part.split_once(['=', ':']) {
                // Bearer route IDs are `bearer:<environmentId>`, not authorization headers.
                ensure!(
                    !part.contains('=') && part.starts_with("bearer:")
                        || key.len() > 128
                        || !credential_field(key),
                    "Credential parameter"
                );
            }
        }
    }
    Ok(())
}

fn reject_credentials(value: &Value) -> Result<()> {
    match value {
        Value::Array(items) => items.iter().try_for_each(reject_credentials),
        Value::Object(fields) => {
            for (key, item) in fields {
                ensure!(!credential_field(key), "Credential field in draft");
                if matches!(key.as_str(), "id" | "key" | "name")
                    && item.as_str().is_some_and(credential_field)
                    && fields.contains_key("value")
                {
                    bail!("Credential option in draft");
                }
                reject_credentials(item)?;
            }
            Ok(())
        }
        Value::String(text) => check_text(text),
        _ => Ok(()),
    }
}

fn directory() -> Result<PathBuf> {
    let state = env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| env::home_dir().map(|home| home.join(".local/state")))
        .context("No state directory")?;
    Ok(state.join("canicode"))
}

fn atomic_write(path: &Path, write: impl FnOnce(&mut File) -> Result<()>) -> Result<()> {
    let dir = path.parent().context("Missing export directory")?;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    temp.as_file()
        .set_permissions(fs::Permissions::from_mode(0o600))?;
    write(temp.as_file_mut())?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    File::open(dir)?.sync_all()?;
    Ok(())
}

fn export(dir: &Path, profile: &Path, snapshot: Snapshot) -> Result<usize> {
    ensure!(
        snapshot.composer.is_some() || snapshot.runtime.is_some(),
        "No Canicode storage in this profile"
    );
    let drafts = drafts(snapshot.composer.as_deref())?;
    let count = drafts.len();
    let mut bundle = json!({
        "schemaVersion": 1,
        "sourceProfileId": format!("{:x}", Sha256::digest(profile.as_os_str().as_encoded_bytes())),
        "draftCount": count,
        "connectionRuntime": connections(snapshot.runtime)?,
    });
    bundle["drafts"] = Value::Array(drafts);
    reject_credentials(&bundle)?;
    // Hash compact, recursively key-sorted JSON, excluding only the clock and digest.
    bundle.sort_all_objects();
    let mut digest = Sha256::new();
    serde_json::to_writer(&mut digest, &bundle)?;
    bundle["sha256"] = format!("{:x}", digest.finalize()).into();
    let path = dir.join(FILE_NAME);
    if let Ok(meta) = path.symlink_metadata()
        && meta.is_file()
        && meta.permissions().mode() & 0o777 == 0o600
        && let Ok(bytes) = fs::read(&path)
        && let Ok(Value::Object(mut previous)) = serde_json::from_slice(&bytes)
        && previous
            .remove("exportedAtIso")
            .and_then(|v| chrono::DateTime::parse_from_rfc3339(v.as_str()?).ok())
            .is_some()
        && Value::Object(previous) == bundle
    {
        return Ok(count);
    }
    bundle["exportedAtIso"] = chrono::Utc::now()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        .into();
    atomic_write(&path, |file| {
        let mut out = BufWriter::new(file);
        serde_json::to_writer(&mut out, &bundle)?;
        out.flush()?;
        Ok(())
    })?;
    Ok(count)
}

struct Recovery(PathBuf);

#[tauri::command(async)]
pub(crate) fn export_drafts(
    window: WebviewWindow,
    snapshot: Option<Snapshot>,
) -> Result<(), String> {
    let recovery = window.try_state::<Recovery>();
    let result = (|| -> Result<usize> {
        ensure!(
            window.label() == "main"
                && crate::same_origin(&window.url()?, &url::Url::parse("tauri://localhost/")?),
            "Untrusted draft source"
        );
        let profile = match &recovery {
            Some(path) => path.0.clone(),
            None => window.path().app_local_data_dir()?.canonicalize()?,
        };
        export(
            &directory()?,
            &profile,
            snapshot.context("Cannot read WebView storage")?,
        )
    })();
    if recovery.is_some() {
        match &result {
            Ok(count) => println!("Exported {count} drafts to {FILE_NAME}"),
            Err(error) => eprintln!("Draft export failed: {error}"),
        }
        window.app_handle().exit(i32::from(result.is_err()));
    } else if let Err(error) = &result {
        tracing::warn!(%error, "Draft export failed");
    }
    result
        .map(|_| ())
        .map_err(|_| "Draft export failed".to_owned())
}

pub(crate) fn run(
    mut args: impl Iterator<Item = OsString>,
    context: tauri::Context<tauri::Wry>,
) -> Result<()> {
    let profile = match args.next() {
        None => None,
        Some(flag) if cfg!(target_os = "linux") && flag == "--profile-dir" => {
            let dir = PathBuf::from(args.next().context("Missing profile directory")?);
            ensure!(
                dir.is_absolute() && dir.is_dir(),
                "Expected an existing absolute WebView profile directory"
            );
            Some(dir.canonicalize()?)
        }
        _ => bail!("Usage: --export-drafts [--profile-dir PATH]"),
    };
    ensure!(args.next().is_none(), "Unexpected export arguments");
    // Serve a blank page at the installed origin: no app hydration, sync, server or single-instance forwarding.
    tauri::Builder::default()
        .register_uri_scheme_protocol("tauri", |_, _| {
            let mut response = tauri::http::Response::new(b"<!doctype html>".as_slice());
            response.headers_mut().insert(
                tauri::http::header::CONTENT_TYPE,
                tauri::http::HeaderValue::from_static("text/html"),
            );
            response
        })
        .invoke_handler(tauri::generate_handler![export_drafts])
        .setup(move |app| {
            let profile = profile
                .unwrap_or(app.path().app_local_data_dir()?)
                .canonicalize()?;
            app.manage(Recovery(profile.clone()));
            let url = WebviewUrl::CustomProtocol(url::Url::parse("tauri://localhost/")?);
            WebviewWindowBuilder::new(app, "main", url)
                .data_directory(profile)
                .visible(false)
                .initialization_script(READER)
                .build()?;
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_secs(30)).await;
                eprintln!("Timed out reading the WebView profile");
                handle.exit(1);
            });
            Ok(())
        })
        .run(context)?;
    Ok(())
}

#[cfg(test)]
#[path = "draft_export_test.rs"]
mod tests;
