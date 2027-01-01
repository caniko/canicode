//! Startup filesystem bootstrap, keybindings compilation, settings folding,
//! and provider status cache snapshots matching the frozen P0 Node bridge.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use canicode_protocol::primitives::ModelSelection;
use chrono::Utc;
use rand::RngCore;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::defaults_data::{
    DEFAULT_CLAUDE_MODELS_JSON, DEFAULT_KEYBINDINGS_JSON, DEFAULT_SERVER_SETTINGS_JSON,
    KEYBINDINGS_MIGRATIONS_DEFAULT, OMP_STOP_EXTENSION_SOURCE,
};
use super::{Storage, StorageError};

pub use super::defaults_data::BRIDGE_SERVER_VERSION;

/// Runtime configuration material loaded/initialized during server startup for `server.getConfig`.
#[derive(Clone, Debug)]
pub struct ServerRuntimeBootstrap {
    pub keybindings: Vec<Value>,
    pub settings: Value,
    pub providers: Vec<Value>,
}

impl Default for ServerRuntimeBootstrap {
    fn default() -> Self {
        let env = BTreeMap::new();
        let keybindings = compile_keybindings_json(DEFAULT_KEYBINDINGS_JSON).unwrap_or_default();
        let settings =
            serde_json::from_str(DEFAULT_SERVER_SETTINGS_JSON).unwrap_or_else(|_| json!({}));
        let providers = build_provider_snapshots_only(&env);
        Self {
            keybindings,
            settings,
            providers,
        }
    }
}

/// Ensures `path` exists as a private directory (`0700` on Unix).
pub fn ensure_private_dir(path: &Path) -> std::io::Result<()> {
    if let Ok(meta) = fs::symlink_metadata(path)
        && meta.file_type().is_symlink()
    {
        if fs::metadata(path).map(|m| m.is_dir()).unwrap_or(false) {
            return Ok(());
        }
        return Err(std::io::Error::new(
            ErrorKind::InvalidInput,
            format!("symlink {} does not point to a directory", path.display()),
        ));
    }
    ensure_private_state_dir(path)
}

/// Private server state must not change permissions on a linked directory.
pub(crate) fn ensure_private_state_dir(path: &Path) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)?;
    #[cfg(unix)]
    {
        use nix::sys::stat::{FchmodatFlags, Mode, fchmodat};
        use std::os::unix::fs::PermissionsExt;

        let meta = fs::symlink_metadata(path)?;
        if !meta.is_dir() {
            return Err(std::io::Error::new(
                ErrorKind::InvalidInput,
                format!("private directory {} must not be a link", path.display()),
            ));
        }
        if meta.permissions().mode() & 0o7777 != 0o700 {
            // An owner can repair a directory even when it lacks read permission.
            fchmodat(
                nix::fcntl::AT_FDCWD,
                path,
                Mode::S_IRWXU,
                FchmodatFlags::NoFollowSymlink,
            )?;
        }
    }
    Ok(())
}

/// Atomically writes `bytes` to `path` with `0600` permissions on Unix.
pub fn atomic_write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        ensure_private_dir(parent)?;
    }
    let tmp_name = format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file"),
        uuid::Uuid::new_v4()
    );
    let tmp_path = path.with_file_name(tmp_name);
    let res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp_path)?;
        file.write_all(bytes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.sync_all()?;
        fs::rename(&tmp_path, path)?;
        Ok(())
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    res
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    true
}

/// Searches `env["PATH"]` for an executable regular file named `binary`.
pub fn find_executable_in_env(env: &BTreeMap<String, String>, binary: &str) -> Option<PathBuf> {
    let raw_path = env.get("PATH")?;
    for dir in std::env::split_paths(raw_path) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(binary);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn is_omp_installed(env: &BTreeMap<String, String>) -> bool {
    if let Some(explicit) = env
        .get("CANICODE_OMP_BIN")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        let path = Path::new(explicit);
        if path.components().count() > 1 {
            if is_executable_file(path) {
                return true;
            }
        } else if find_executable_in_env(env, explicit).is_some() {
            return true;
        }
    }
    find_executable_in_env(env, "omp").is_some()
}

/// Computes the content-addressed filename for the Oh My Pi subagent stop extension.
pub fn omp_stop_extension_filename() -> String {
    let digest = hex::encode(Sha256::digest(OMP_STOP_EXTENSION_SOURCE.as_bytes()));
    format!("stop-extension-{}.ts", &digest[..12])
}

/// Initializes all required `base/` and `base/userdata/` directories and files (`0700`/`0600`),
/// folds legacy project settings on restart when projects exist, and writes provider status caches.
pub async fn initialize_server_filesystem(
    base_dir: &Path,
    state_dir: &Path,
    storage: &Storage,
    env: &BTreeMap<String, String>,
) -> Result<ServerRuntimeBootstrap, String> {
    let caches_dir = base_dir.join("caches");
    for dir in [
        base_dir.to_path_buf(),
        caches_dir.clone(),
        caches_dir.join("pi-status-probe"),
        caches_dir.join("pull-requests"),
        base_dir.join("worktrees"),
        state_dir.to_path_buf(),
        state_dir.join("attachments"),
        state_dir.join("logs"),
        state_dir.join("logs").join("provider"),
        state_dir.join("logs").join("terminals"),
        state_dir.join("themes"),
        state_dir.join("provider-ohmypi"),
        state_dir.join("provider-ohmypi").join("subagent-stop"),
        state_dir.join("provider-processes"),
    ] {
        ensure_private_dir(&dir)
            .map_err(|e| format!("failed to prepare directory {}: {e}", dir.display()))?;
    }

    // Materialize Oh My Pi subagent stop extension (`0600`).
    let stop_ext_path = state_dir
        .join("provider-ohmypi")
        .join(omp_stop_extension_filename());
    let needs_stop_ext = fs::read_to_string(&stop_ext_path)
        .map(|existing| existing != OMP_STOP_EXTENSION_SOURCE)
        .unwrap_or(true);
    if needs_stop_ext {
        atomic_write_private(&stop_ext_path, OMP_STOP_EXTENSION_SOURCE.as_bytes())
            .map_err(|e| format!("failed to write stop extension: {e}"))?;
    }

    // Materialize keybindings.json and keybindings-migrations (`0600`).
    let keybindings_path = state_dir.join("keybindings.json");
    if !keybindings_path.exists() {
        atomic_write_private(&keybindings_path, DEFAULT_KEYBINDINGS_JSON.as_bytes())
            .map_err(|e| format!("failed to write keybindings.json: {e}"))?;
    }
    let kb_migrations_path = state_dir.join("keybindings-migrations");
    if !kb_migrations_path.exists() {
        atomic_write_private(
            &kb_migrations_path,
            KEYBINDINGS_MIGRATIONS_DEFAULT.as_bytes(),
        )
        .map_err(|e| format!("failed to write keybindings-migrations: {e}"))?;
    }
    let kb_raw = fs::read_to_string(&keybindings_path)
        .unwrap_or_else(|_| DEFAULT_KEYBINDINGS_JSON.to_owned());
    let keybindings = compile_keybindings_json(&kb_raw)
        .or_else(|| compile_keybindings_json(DEFAULT_KEYBINDINGS_JSON))
        .unwrap_or_default();

    // Load and (when projects exist and not yet folded) persist settings.json (`0600`).
    let settings = load_and_fold_settings(state_dir, storage).await?;

    // Write provider status caches (`base/caches/*.json`, `0600`) and build getConfig providers.
    let providers = write_and_build_provider_caches(&caches_dir, env)?;

    Ok(ServerRuntimeBootstrap {
        keybindings,
        settings,
        providers,
    })
}

struct LegacyProjectSettingsRow {
    project_id: String,
    default_model_selection_json: Option<String>,
    default_thread_env_mode: Option<String>,
    auto_pull: i64,
    scripts_json: String,
}

fn set_project_override_if_absent(
    entries: &mut BTreeMap<String, Map<String, Value>>,
    project_id: &str,
    key: &str,
    value: Value,
) {
    let entry = entries.entry(project_id.to_owned()).or_default();
    if !entry.contains_key(key) {
        entry.insert(key.to_owned(), value);
    }
}

async fn load_and_fold_settings(state_dir: &Path, storage: &Storage) -> Result<Value, String> {
    let settings_path = state_dir.join("settings.json");
    let mut base: Map<String, Value> = serde_json::from_str::<Value>(DEFAULT_SERVER_SETTINGS_JSON)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();

    let (persisted_obj, settings_file_trusted) = match fs::read_to_string(&settings_path) {
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(Value::Object(obj)) => (Some(obj), true),
            Ok(_) => {
                tracing::warn!(
                    path = %settings_path.display(),
                    "settings.json did not contain a JSON object; using defaults without overwriting"
                );
                (None, false)
            }
            Err(err) => {
                tracing::warn!(
                    path = %settings_path.display(),
                    error = %err,
                    "failed to parse settings.json; using defaults without overwriting"
                );
                (None, false)
            }
        },
        Err(err) if err.kind() == ErrorKind::NotFound => (None, true),
        Err(err) => {
            tracing::warn!(
                path = %settings_path.display(),
                error = %err,
                "failed to read settings.json; using defaults without overwriting"
            );
            (None, false)
        }
    };

    if let Some(obj) = &persisted_obj {
        for (k, v) in obj {
            base.insert(k.clone(), v.clone());
        }
    }

    let already_folded = base
        .get("projectSettingsFolded")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    if settings_file_trusted && !already_folded {
        let rows: Vec<LegacyProjectSettingsRow> = storage
            .read(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT project_id, default_model_selection_json, default_thread_env_mode, auto_pull, scripts_json
                     FROM projection_projects
                     WHERE deleted_at IS NULL",
                )?;
                let mapped = stmt.query_map([], |r| {
                    Ok(LegacyProjectSettingsRow {
                        project_id: r.get(0)?,
                        default_model_selection_json: r.get(1)?,
                        default_thread_env_mode: r.get(2)?,
                        auto_pull: r.get(3)?,
                        scripts_json: r.get(4)?,
                    })
                })?;
                let mut out = Vec::new();
                for row in mapped {
                    out.push(row?);
                }
                Ok::<_, StorageError>(out)
            })
            .await
            .map_err(|e| format!("failed to query projects for settings fold: {e}"))?;

        let legacy_browser = base
            .get("projectAgentBrowserAccessOverrides")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let legacy_auto_pull = base
            .get("projectAutoPullOverrides")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let legacy_scripts = base
            .get("projectScriptOverrides")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();

        if !rows.is_empty()
            || !legacy_browser.is_empty()
            || !legacy_auto_pull.is_empty()
            || !legacy_scripts.is_empty()
        {
            let mut entries: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
            if let Some(existing) = base
                .get("projectSettingsOverrides")
                .and_then(Value::as_object)
            {
                for (project_id, entry_val) in existing {
                    if let Some(entry_obj) = entry_val.as_object() {
                        entries.insert(project_id.clone(), entry_obj.clone());
                    }
                }
            }

            for (project_id, value) in &legacy_browser {
                if value.is_boolean() {
                    set_project_override_if_absent(
                        &mut entries,
                        project_id,
                        "enableAgentBrowserAccess",
                        value.clone(),
                    );
                }
            }
            for (project_id, value) in &legacy_auto_pull {
                if value.is_boolean() {
                    set_project_override_if_absent(
                        &mut entries,
                        project_id,
                        "defaultAutoPull",
                        value.clone(),
                    );
                }
            }
            let mut reset_scripts: HashSet<String> = HashSet::new();
            for (project_id, value) in &legacy_scripts {
                if value.is_null() {
                    reset_scripts.insert(project_id.clone());
                } else if value.is_array() {
                    set_project_override_if_absent(
                        &mut entries,
                        project_id,
                        "defaultProjectScripts",
                        value.clone(),
                    );
                }
            }
            for row in &rows {
                if let Some(raw_model) = row.default_model_selection_json.as_deref()
                    && let Ok(model) = serde_json::from_str::<ModelSelection>(raw_model)
                    && let Ok(model_val) = serde_json::to_value(model)
                {
                    set_project_override_if_absent(
                        &mut entries,
                        &row.project_id,
                        "defaultModelSelection",
                        model_val,
                    );
                }
                if let Some(mode) = row.default_thread_env_mode.as_deref()
                    && (mode == "local" || mode == "worktree")
                {
                    set_project_override_if_absent(
                        &mut entries,
                        &row.project_id,
                        "defaultThreadEnvMode",
                        Value::String(mode.to_owned()),
                    );
                }
                if row.auto_pull == 1 {
                    set_project_override_if_absent(
                        &mut entries,
                        &row.project_id,
                        "defaultAutoPull",
                        Value::Bool(true),
                    );
                }
                if !reset_scripts.contains(&row.project_id)
                    && let Ok(Value::Array(scripts)) =
                        serde_json::from_str::<Value>(&row.scripts_json)
                    && !scripts.is_empty()
                {
                    set_project_override_if_absent(
                        &mut entries,
                        &row.project_id,
                        "defaultProjectScripts",
                        Value::Array(scripts),
                    );
                }
            }

            let mut folded_overrides = Map::new();
            let mut derived_browser = Map::new();
            let mut derived_auto_pull = Map::new();
            let mut derived_scripts = Map::new();
            for (project_id, entry) in entries {
                if entry.is_empty() {
                    continue;
                }
                if let Some(v) = entry.get("enableAgentBrowserAccess") {
                    derived_browser.insert(project_id.clone(), v.clone());
                }
                if let Some(v) = entry.get("defaultAutoPull") {
                    derived_auto_pull.insert(project_id.clone(), v.clone());
                }
                if let Some(v) = entry.get("defaultProjectScripts") {
                    derived_scripts.insert(project_id.clone(), v.clone());
                }
                folded_overrides.insert(project_id, Value::Object(entry));
            }

            base.insert(
                "projectSettingsOverrides".to_owned(),
                Value::Object(folded_overrides.clone()),
            );
            base.insert("projectSettingsFolded".to_owned(), Value::Bool(true));
            base.insert(
                "projectAgentBrowserAccessOverrides".to_owned(),
                Value::Object(derived_browser.clone()),
            );
            base.insert(
                "projectAutoPullOverrides".to_owned(),
                Value::Object(derived_auto_pull.clone()),
            );
            base.insert(
                "projectScriptOverrides".to_owned(),
                Value::Object(derived_scripts.clone()),
            );

            let rendered = if persisted_obj.is_none() && folded_overrides.is_empty() {
                "{\n  \"projectSettingsFolded\": true,\n  \"providerDisplayNamesMigrated\": true,\n  \"idleCompaction\": \"onReturn\"\n}\n".to_owned()
            } else {
                let mut out = persisted_obj.unwrap_or_default();
                if folded_overrides.is_empty() {
                    out.remove("projectSettingsOverrides");
                } else {
                    out.insert(
                        "projectSettingsOverrides".to_owned(),
                        Value::Object(folded_overrides),
                    );
                }
                if derived_browser.is_empty() {
                    out.remove("projectAgentBrowserAccessOverrides");
                } else {
                    out.insert(
                        "projectAgentBrowserAccessOverrides".to_owned(),
                        Value::Object(derived_browser),
                    );
                }
                if derived_auto_pull.is_empty() {
                    out.remove("projectAutoPullOverrides");
                } else {
                    out.insert(
                        "projectAutoPullOverrides".to_owned(),
                        Value::Object(derived_auto_pull),
                    );
                }
                if derived_scripts.is_empty() {
                    out.remove("projectScriptOverrides");
                } else {
                    out.insert(
                        "projectScriptOverrides".to_owned(),
                        Value::Object(derived_scripts),
                    );
                }
                out.insert("projectSettingsFolded".to_owned(), Value::Bool(true));
                out.insert("providerDisplayNamesMigrated".to_owned(), Value::Bool(true));
                out.entry("idleCompaction".to_owned())
                    .or_insert_with(|| Value::String("onReturn".to_owned()));
                format!(
                    "{}\n",
                    serde_json::to_string_pretty(&Value::Object(out))
                        .map_err(|e| format!("failed to encode settings.json: {e}"))?
                )
            };
            atomic_write_private(&settings_path, rendered.as_bytes())
                .map_err(|e| format!("failed to write settings.json: {e}"))?;
        }
    }

    Ok(Value::Object(base))
}

fn now_iso_millis() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn new_workspace_basis_epoch() -> String {
    let ms = Utc::now().timestamp_millis().max(0) as u64;
    let mut bytes = [0u8; 4];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    let rand_u32 = u32::from_be_bytes(bytes);
    format!("{ms}-{rand_u32}-1")
}

fn resolve_home_dir(env: &BTreeMap<String, String>) -> String {
    env.get("HOME")
        .cloned()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            dirs::home_dir().map(|p| p.to_string_lossy().into_owned())
        })
        .unwrap_or_else(|| "/tmp".to_owned())
}

fn build_provider_cache_entries(env: &BTreeMap<String, String>) -> Vec<(&'static str, Value, u64, bool)> {
    let home = resolve_home_dir(env);
    let claude_models: Value =
        serde_json::from_str(DEFAULT_CLAUDE_MODELS_JSON).unwrap_or_else(|_| json!([]));

    let codex_installed = find_executable_in_env(env, "codex").is_some();
    let codex_at = now_iso_millis();
    let mut codex = json!({
        "displayName": "Codex",
        "showInteractionModeToggle": true,
        "reportsContextWindow": true,
        "enabled": true,
        "installed": codex_installed,
        "version": null,
        "status": if codex_installed { "ready" } else { "error" },
        "auth": { "status": "unknown" },
        "setup": { "canAuthenticate": false, "canInstall": false },
        "checkedAt": codex_at,
        "models": [],
        "slashCommands": [],
        "skills": [],
        "instanceId": "codex",
        "driver": "codex",
        "continuation": { "groupKey": format!("codex:home:{home}/.codex") },
        "versionAdvisory": {
            "status": "unknown",
            "currentVersion": null,
            "latestVersion": null,
            "updateCommand": null,
            "canUpdate": false,
            "canInstallVersion": false,
            "checkedAt": codex_at,
            "message": null
        }
    });
    if !codex_installed
        && let Some(obj) = codex.as_object_mut()
    {
        obj.insert(
            "message".to_owned(),
            json!("Could not start Codex CLI (`codex`). Check Settings → Providers → Codex → Binary path on the server. Installing ChatGPT or Codex desktop may not add codex to PATH."),
        );
    }

    let claude_installed = find_executable_in_env(env, "claude").is_some();
    let claude_at = now_iso_millis();
    let mut claude = json!({
        "displayName": "Claude",
        "showInteractionModeToggle": true,
        "reportsContextWindow": true,
        "enabled": true,
        "installed": claude_installed,
        "version": null,
        "status": if claude_installed { "ready" } else { "error" },
        "auth": { "status": "unknown" },
        "setup": { "canAuthenticate": false, "canInstall": false },
        "checkedAt": claude_at,
        "models": claude_models,
        "slashCommands": [],
        "skills": [],
        "instanceId": "claudeAgent",
        "driver": "claudeAgent",
        "continuation": { "groupKey": format!("claude:home:{home}/.claude") },
        "versionAdvisory": {
            "status": "unknown",
            "currentVersion": null,
            "latestVersion": null,
            "updateCommand": null,
            "canUpdate": false,
            "canInstallVersion": false,
            "checkedAt": claude_at,
            "message": null
        }
    });
    if !claude_installed
        && let Some(obj) = claude.as_object_mut()
    {
        obj.insert(
            "message".to_owned(),
            json!("Claude Agent CLI (`claude`) was not found on PATH."),
        );
    }

    let omp_installed = is_omp_installed(env);
    let omp_at = now_iso_millis();
    let mut ohmypi = json!({
        "instanceId": "ohmypi",
        "driver": "ohmypi",
        "continuation": { "groupKey": "ohmypi:instance:ohmypi" },
        "supportsTextGeneration": false,
        "supportsSubagentStop": true,
        "enabled": true,
        "checkedAt": omp_at,
        "showInteractionModeToggle": true,
        "modelProviderLogin": true,
        "mcpManagement": true,
        "slashCommands": [],
        "skills": [],
        "installed": omp_installed,
        "version": null,
        "status": if omp_installed { "ready" } else { "error" },
        "auth": { "status": "unknown" },
        "setup": {
            "canAuthenticate": false,
            "canInstall": false,
            "documentationUrl": "https://omp.sh"
        },
        "models": [{
            "slug": "default",
            "name": "Default",
            "isCustom": false,
            "isDefault": true,
            "capabilities": { "optionDescriptors": [] }
        }]
    });
    if !omp_installed
        && let Some(obj) = ohmypi.as_object_mut()
    {
        obj.insert(
            "message".to_owned(),
            json!("Oh My Pi (`omp`) was not found on this environment's PATH. Install Oh My Pi from https://omp.sh, or set its binary path in provider settings."),
        );
    }

    let opencode_at = now_iso_millis();
    let opencode = json!({
        "displayName": "OpenCode",
        "showInteractionModeToggle": false,
        "enabled": false,
        "installed": false,
        "version": null,
        "status": "disabled",
        "auth": { "status": "unknown" },
        "setup": { "canAuthenticate": false, "canInstall": false },
        "checkedAt": opencode_at,
        "message": "OpenCode is disabled in T3 Code settings.",
        "models": [],
        "slashCommands": [],
        "skills": [],
        "usageLimits": {
            "checkedAt": opencode_at,
            "windows": [],
            "needsUsageAccess": true
        },
        "instanceId": "opencode",
        "driver": "opencode",
        "continuation": { "groupKey": "opencode:instance:opencode" }
    });

    let antigravity_at = now_iso_millis();
    let antigravity = json!({
        "displayName": "Antigravity",
        "showInteractionModeToggle": false,
        "supportedRuntimeModes": ["approval-required", "auto-accept-edits", "full-access"],
        "enabled": false,
        "installed": false,
        "version": null,
        "status": "disabled",
        "auth": { "status": "unknown", "type": "oauth-personal" },
        "setup": { "canAuthenticate": true, "canInstall": true },
        "checkedAt": antigravity_at,
        "message": "Antigravity is disabled in T3 Code settings.",
        "models": [],
        "slashCommands": [],
        "skills": [],
        "supportsConversationRollback": true,
        "supportsTextGeneration": false,
        "instanceId": "antigravity",
        "driver": "antigravity",
        "continuation": { "groupKey": "antigravity:instance:antigravity" }
    });

    let pi_at = now_iso_millis();
    let pi = json!({
        "displayName": "Pi",
        "showInteractionModeToggle": false,
        "reportsContextWindow": true,
        "supportedRuntimeModes": ["approval-required", "auto-accept-edits", "full-access"],
        "enabled": false,
        "installed": false,
        "version": null,
        "status": "disabled",
        "auth": { "status": "unknown" },
        "setup": { "canAuthenticate": false, "canInstall": false },
        "checkedAt": pi_at,
        "message": "Pi is disabled in T3 Code settings.",
        "models": [{
            "slug": "default",
            "name": "Pi default",
            "isCustom": false,
            "capabilities": { "optionDescriptors": [] }
        }],
        "slashCommands": [],
        "skills": [],
        "instanceId": "pi",
        "driver": "pi",
        "continuation": { "groupKey": "pi:instance:pi" }
    });

    vec![
        ("codex.json", codex, 2, false),
        ("claudeAgent.json", claude, 2, false),
        ("ohmypi.json", ohmypi, 2, false),
        ("opencode.json", opencode, 1, false),
        ("antigravity.json", antigravity, 2, true),
        ("pi.json", pi, 1, false),
    ]
}

fn build_provider_snapshots_only(env: &BTreeMap<String, String>) -> Vec<Value> {
    let epoch = new_workspace_basis_epoch();
    build_provider_cache_entries(env)
        .into_iter()
        .map(|(_, mut snapshot, rev, has_ws_snapshots)| {
            if let Some(obj) = snapshot.as_object_mut() {
                if has_ws_snapshots {
                    obj.insert("workspaceSnapshots".to_owned(), json!([]));
                }
                obj.insert("workspaceBasisEpoch".to_owned(), Value::String(epoch.clone()));
                obj.insert("workspaceBasisRevision".to_owned(), json!(rev));
            }
            snapshot
        })
        .collect()
}

fn write_and_build_provider_caches(
    caches_dir: &Path,
    env: &BTreeMap<String, String>,
) -> Result<Vec<Value>, String> {
    let epoch = new_workspace_basis_epoch();
    let mut providers = Vec::with_capacity(6);
    for (file_name, mut snapshot, rev, has_ws_snapshots) in build_provider_cache_entries(env) {
        let encoded = format!(
            "{}\n",
            serde_json::to_string_pretty(&snapshot)
                .map_err(|e| format!("failed to encode {file_name}: {e}"))?
        );
        atomic_write_private(&caches_dir.join(file_name), encoded.as_bytes())
            .map_err(|e| format!("failed to write cache {file_name}: {e}"))?;
        if let Some(obj) = snapshot.as_object_mut() {
            if has_ws_snapshots {
                obj.insert("workspaceSnapshots".to_owned(), json!([]));
            }
            obj.insert("workspaceBasisEpoch".to_owned(), Value::String(epoch.clone()));
            obj.insert("workspaceBasisRevision".to_owned(), json!(rev));
        }
        providers.push(snapshot);
    }
    Ok(providers)
}

#[derive(Deserialize)]
struct RawKeybindingRule {
    key: String,
    command: String,
    #[serde(default)]
    when: Option<String>,
}

/// Compiles raw `keybindings.json` rules into resolved shortcut + `whenAst` objects
/// matching `packages/shared/src/keybindings.ts::compileResolvedKeybindingRule`.
pub fn compile_keybindings_json(raw: &str) -> Option<Vec<Value>> {
    let rules: Vec<RawKeybindingRule> = serde_json::from_str(raw).ok()?;
    let mut out = Vec::with_capacity(rules.len());
    for rule in rules {
        let shortcut = parse_keybinding_shortcut(&rule.key)?;
        let mut obj = Map::new();
        obj.insert("command".to_owned(), Value::String(rule.command));
        obj.insert("shortcut".to_owned(), shortcut);
        if let Some(when_expr) = rule.when {
            let ast = parse_when_expression(&when_expr)?;
            obj.insert("whenAst".to_owned(), ast);
        }
        out.push(Value::Object(obj));
    }
    Some(out)
}

fn parse_keybinding_shortcut(raw: &str) -> Option<Value> {
    let lower = raw.to_ascii_lowercase();
    let mut tokens: Vec<&str> = lower.split('+').map(str::trim).collect();
    let mut trailing_empty = 0usize;
    while tokens.last().is_some_and(|t| t.is_empty()) {
        trailing_empty += 1;
        tokens.pop();
    }
    if trailing_empty == 2 {
        tokens.push("+");
    } else if trailing_empty != 0 {
        return None;
    }
    if tokens.is_empty() || tokens.iter().any(|t| t.is_empty()) {
        return None;
    }

    let mut key: Option<String> = None;
    let mut meta_key = false;
    let mut ctrl_key = false;
    let mut shift_key = false;
    let mut alt_key = false;
    let mut mod_key = false;

    for token in tokens {
        match token {
            "cmd" | "meta" => meta_key = true,
            "ctrl" | "control" => ctrl_key = true,
            "shift" => shift_key = true,
            "alt" | "option" => alt_key = true,
            "mod" => mod_key = true,
            other => {
                if key.is_some() || other.chars().any(char::is_whitespace) {
                    return None;
                }
                key = Some(match other {
                    "space" => " ".to_owned(),
                    "esc" => "escape".to_owned(),
                    k => k.to_owned(),
                });
            }
        }
    }

    let key = key?;
    Some(json!({
        "key": key,
        "metaKey": meta_key,
        "ctrlKey": ctrl_key,
        "shiftKey": shift_key,
        "altKey": alt_key,
        "modKey": mod_key,
    }))
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum WhenToken {
    Ident(String),
    Not,
    And,
    Or,
    LParen,
    RParen,
}

fn tokenize_when(expr: &str) -> Option<Vec<WhenToken>> {
    let bytes = expr.as_bytes();
    let mut tokens = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let ch = bytes[i] as char;
        if ch.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if expr[i..].starts_with("&&") {
            tokens.push(WhenToken::And);
            i += 2;
            continue;
        }
        if expr[i..].starts_with("||") {
            tokens.push(WhenToken::Or);
            i += 2;
            continue;
        }
        match ch {
            '!' => {
                tokens.push(WhenToken::Not);
                i += 1;
            }
            '(' => {
                tokens.push(WhenToken::LParen);
                i += 1;
            }
            ')' => {
                tokens.push(WhenToken::RParen);
                i += 1;
            }
            c if c.is_ascii_alphabetic() || c == '_' => {
                let start = i;
                i += 1;
                while i < bytes.len() {
                    let b = bytes[i] as char;
                    if b.is_ascii_alphanumeric() || matches!(b, '_' | '.' | '-') {
                        i += 1;
                    } else {
                        break;
                    }
                }
                tokens.push(WhenToken::Ident(expr[start..i].to_owned()));
            }
            _ => return None,
        }
    }
    Some(tokens)
}

fn parse_when_expression(expr: &str) -> Option<Value> {
    let tokens = tokenize_when(expr)?;
    if tokens.is_empty() {
        return None;
    }
    let mut pos = 0usize;
    let ast = parse_when_or(&tokens, &mut pos, 0)?;
    if pos != tokens.len() {
        return None;
    }
    Some(ast)
}

fn parse_when_or(tokens: &[WhenToken], pos: &mut usize, depth: usize) -> Option<Value> {
    let mut left = parse_when_and(tokens, pos, depth)?;
    while matches!(tokens.get(*pos), Some(WhenToken::Or)) {
        *pos += 1;
        let right = parse_when_and(tokens, pos, depth)?;
        left = json!({ "type": "or", "left": left, "right": right });
    }
    Some(left)
}

fn parse_when_and(tokens: &[WhenToken], pos: &mut usize, depth: usize) -> Option<Value> {
    let mut left = parse_when_unary(tokens, pos, depth)?;
    while matches!(tokens.get(*pos), Some(WhenToken::And)) {
        *pos += 1;
        let right = parse_when_unary(tokens, pos, depth)?;
        left = json!({ "type": "and", "left": left, "right": right });
    }
    Some(left)
}

fn parse_when_unary(tokens: &[WhenToken], pos: &mut usize, depth: usize) -> Option<Value> {
    let mut not_count = 0usize;
    while matches!(tokens.get(*pos), Some(WhenToken::Not)) {
        *pos += 1;
        not_count += 1;
        if not_count > 64 {
            return None;
        }
    }
    let mut node = parse_when_primary(tokens, pos, depth)?;
    for _ in 0..not_count {
        node = json!({ "type": "not", "node": node });
    }
    Some(node)
}

fn parse_when_primary(tokens: &[WhenToken], pos: &mut usize, depth: usize) -> Option<Value> {
    if depth > 64 {
        return None;
    }
    match tokens.get(*pos)? {
        WhenToken::Ident(name) => {
            let name = name.clone();
            *pos += 1;
            Some(json!({ "type": "identifier", "name": name }))
        }
        WhenToken::LParen => {
            *pos += 1;
            let inner = parse_when_or(tokens, pos, depth + 1)?;
            if !matches!(tokens.get(*pos), Some(WhenToken::RParen)) {
                return None;
            }
            *pos += 1;
            Some(inner)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::StorageConfig;
    use tempfile::TempDir;

    #[tokio::test]
    async fn bootstrap_creates_expected_files_modes_and_folds_settings_only_when_projects_exist() {
        let dir = TempDir::new().unwrap();
        let base_dir = dir.path().join("base");
        let state_dir = base_dir.join("userdata");
        ensure_private_dir(&state_dir).unwrap();
        let storage = Storage::open(StorageConfig::file(state_dir.join("statev2.sqlite"))).unwrap();

        let mut env = BTreeMap::new();
        env.insert("HOME".to_owned(), dir.path().to_string_lossy().into_owned());

        let boot1 = initialize_server_filesystem(&base_dir, &state_dir, &storage, &env)
            .await
            .unwrap();
        assert_eq!(boot1.keybindings.len(), 94);
        assert_eq!(boot1.providers.len(), 6);
        assert_eq!(boot1.settings["projectSettingsFolded"], json!(false));
        assert!(!state_dir.join("settings.json").exists());

        let stop_ext = state_dir
            .join("provider-ohmypi")
            .join("stop-extension-4dafb3dd8798.ts");
        assert!(stop_ext.is_file());
        assert!(state_dir.join("keybindings.json").is_file());
        assert_eq!(
            fs::read_to_string(state_dir.join("keybindings-migrations")).unwrap(),
            "composer.sendBackground:mod+enter\n"
        );
        for cache in [
            "antigravity.json",
            "claudeAgent.json",
            "codex.json",
            "ohmypi.json",
            "opencode.json",
            "pi.json",
        ] {
            let p = base_dir.join("caches").join(cache);
            assert!(p.is_file(), "missing {cache}");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
            }
        }

        // Insert a project row and re-run bootstrap (simulating restart) -> settings.json is folded.
        storage
            .write(|conn| {
                conn.execute(
                    "INSERT INTO projection_projects (
                        project_id, title, workspace_root, scripts_json, created_at, updated_at, tracked_folders_json
                    ) VALUES ('p1', 'No project', '/tmp/scratch', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '[]')",
                    [],
                )?;
                Ok::<_, StorageError>(())
            })
            .await
            .unwrap();

        let boot2 = initialize_server_filesystem(&base_dir, &state_dir, &storage, &env)
            .await
            .unwrap();
        assert_eq!(boot2.settings["projectSettingsFolded"], json!(true));
        assert_eq!(
            fs::read_to_string(state_dir.join("settings.json")).unwrap(),
            "{\n  \"projectSettingsFolded\": true,\n  \"providerDisplayNamesMigrated\": true,\n  \"idleCompaction\": \"onReturn\"\n}\n"
        );
    }

    #[test]
    fn keybindings_compiler_handles_mod_plus_and_when_ast() {
        let compiled = compile_keybindings_json(DEFAULT_KEYBINDINGS_JSON).unwrap();
        assert_eq!(compiled.len(), 94);
        let zoom_plus = compiled
            .iter()
            .find(|v| v["command"] == "preview.zoomIn" && v["shortcut"]["key"] == "+")
            .expect("mod++ entry");
        assert_eq!(zoom_plus["shortcut"]["modKey"], json!(true));
        assert_eq!(
            zoom_plus["whenAst"],
            json!({ "type": "identifier", "name": "previewFocus" })
        );
        let right_new = compiled
            .iter()
            .find(|v| v["command"] == "rightPanel.new")
            .expect("rightPanel.new");
        assert_eq!(
            right_new["whenAst"],
            json!({
                "type": "and",
                "left": { "type": "identifier", "name": "rightPanelOpen" },
                "right": { "type": "not", "node": { "type": "identifier", "name": "terminalFocus" } }
            })
        );
    }

    #[cfg(unix)]
    #[test]
    fn ensure_private_dir_does_not_chmod_symlink_target() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = TempDir::new().unwrap();
        let shared = dir.path().join("shared-worktrees");
        fs::create_dir_all(&shared).unwrap();
        fs::set_permissions(&shared, fs::Permissions::from_mode(0o755)).unwrap();
        let link = dir.path().join("worktrees");
        symlink(&shared, &link).unwrap();

        ensure_private_dir(&link).unwrap();
        assert_eq!(fs::metadata(&shared).unwrap().permissions().mode() & 0o777, 0o755);
    }

    #[cfg(unix)]
    #[test]
    fn restart_repairs_unreadable_secret_directory() {
        use std::os::unix::fs::PermissionsExt;

        let dir = TempDir::new().unwrap();
        let secrets = dir.path().join("userdata/secrets");
        fs::create_dir_all(&secrets).unwrap();
        fs::set_permissions(&secrets, fs::Permissions::from_mode(0o300)).unwrap();
        crate::auth::ServerSecretStore::new(&secrets).unwrap();
        assert_eq!(
            fs::metadata(secrets).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }

    #[cfg(unix)]
    #[test]
    fn sensitive_state_directories_never_write_through_shared_links() {
        use crate::auth::ServerSecretStore;
        use crate::http::AssetService;
        use crate::systemd::ProviderProcessOwnerGuard;
        use std::os::unix::fs::{PermissionsExt, symlink};
        use std::sync::Arc;

        let root = TempDir::new().unwrap();
        let shared = root.path().join("shared");
        fs::create_dir(&shared).unwrap();
        fs::set_permissions(&shared, fs::Permissions::from_mode(0o755)).unwrap();
        for name in ["secrets", "attachments", "provider-processes"] {
            symlink(&shared, root.path().join(name)).unwrap();
        }
        assert!(ServerSecretStore::new(root.path().join("secrets")).is_err());
        let secrets = Arc::new(ServerSecretStore::new(root.path().join("private")).unwrap());
        assert!(AssetService::new(secrets, root.path().join("attachments"), None).is_err());
        assert!(ProviderProcessOwnerGuard::acquire(root.path(), "host").is_err());
        assert_eq!(
            fs::metadata(&shared).unwrap().permissions().mode() & 0o777,
            0o755
        );
        assert!(fs::read_dir(shared).unwrap().next().is_none());
    }

    #[tokio::test]
    async fn malformed_settings_json_is_preserved_without_overwrite_on_startup() {
        let dir = TempDir::new().unwrap();
        let base_dir = dir.path().join("base");
        let state_dir = base_dir.join("userdata");
        ensure_private_dir(&state_dir).unwrap();
        let storage = Storage::open(StorageConfig::file(state_dir.join("statev2.sqlite"))).unwrap();
        storage
            .write(|conn| {
                conn.execute(
                    "INSERT INTO projection_projects (
                        project_id, title, workspace_root, scripts_json, created_at, updated_at, tracked_folders_json
                    ) VALUES ('p1', 'Proj', '/tmp/p1', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '[]')",
                    [],
                )?;
                Ok::<_, StorageError>(())
            })
            .await
            .unwrap();
        let broken = "{ not valid json\n";
        let settings_path = state_dir.join("settings.json");
        fs::write(&settings_path, broken).unwrap();

        let mut env = BTreeMap::new();
        env.insert("HOME".to_owned(), dir.path().to_string_lossy().into_owned());
        let boot = initialize_server_filesystem(&base_dir, &state_dir, &storage, &env)
            .await
            .unwrap();
        assert_eq!(boot.settings["projectSettingsFolded"], json!(false));
        assert_eq!(fs::read_to_string(&settings_path).unwrap(), broken);
    }

    #[tokio::test]
    async fn legacy_project_settings_are_folded_and_persisted_into_settings_json() {
        let dir = TempDir::new().unwrap();
        let base_dir = dir.path().join("base");
        let state_dir = base_dir.join("userdata");
        ensure_private_dir(&state_dir).unwrap();
        let storage = Storage::open(StorageConfig::file(state_dir.join("statev2.sqlite"))).unwrap();
        storage
            .write(|conn| {
                conn.execute(
                    "INSERT INTO projection_projects (
                        project_id, title, workspace_root, default_thread_env_mode, auto_pull,
                        scripts_json, created_at, updated_at, tracked_folders_json
                    ) VALUES (
                        'proj-1', 'Proj', '/tmp/p1', 'worktree', 1,
                        '[{\"id\":\"s1\",\"name\":\"test\",\"command\":\"cargo test\",\"icon\":\"terminal\",\"runOnWorktreeCreate\":false}]',
                        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '[]'
                    )",
                    [],
                )?;
                Ok::<_, StorageError>(())
            })
            .await
            .unwrap();

        let mut env = BTreeMap::new();
        env.insert("HOME".to_owned(), dir.path().to_string_lossy().into_owned());
        let boot = initialize_server_filesystem(&base_dir, &state_dir, &storage, &env)
            .await
            .unwrap();
        assert_eq!(boot.settings["projectSettingsFolded"], json!(true));
        assert_eq!(
            boot.settings["projectSettingsOverrides"]["proj-1"]["defaultThreadEnvMode"],
            json!("worktree")
        );
        assert_eq!(
            boot.settings["projectSettingsOverrides"]["proj-1"]["defaultAutoPull"],
            json!(true)
        );
        assert_eq!(
            boot.settings["projectSettingsOverrides"]["proj-1"]["defaultProjectScripts"][0]["id"],
            json!("s1")
        );

        let persisted: Value =
            serde_json::from_str(&fs::read_to_string(state_dir.join("settings.json")).unwrap())
                .unwrap();
        assert_eq!(persisted["projectSettingsFolded"], json!(true));
        assert_eq!(
            persisted["projectSettingsOverrides"]["proj-1"]["defaultThreadEnvMode"],
            json!("worktree")
        );
        assert_eq!(
            persisted["projectSettingsOverrides"]["proj-1"]["defaultAutoPull"],
            json!(true)
        );
        assert_eq!(persisted["projectAutoPullOverrides"]["proj-1"], json!(true));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn provider_caches_reflect_installed_cli_binaries_on_path() {
        use std::os::unix::fs::PermissionsExt;
        let dir = TempDir::new().unwrap();
        let bin_dir = dir.path().join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let omp = bin_dir.join("omp");
        fs::write(&omp, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&omp, fs::Permissions::from_mode(0o755)).unwrap();

        let base_dir = dir.path().join("base");
        let state_dir = base_dir.join("userdata");
        ensure_private_dir(&state_dir).unwrap();
        let storage = Storage::open(StorageConfig::file(state_dir.join("statev2.sqlite"))).unwrap();

        let mut env = BTreeMap::new();
        env.insert("HOME".to_owned(), dir.path().to_string_lossy().into_owned());
        env.insert("PATH".to_owned(), bin_dir.to_string_lossy().into_owned());

        let boot = initialize_server_filesystem(&base_dir, &state_dir, &storage, &env)
            .await
            .unwrap();
        let omp_provider = boot
            .providers
            .iter()
            .find(|p| p["instanceId"] == "ohmypi")
            .unwrap();
        assert_eq!(omp_provider["installed"], json!(true));
        assert_eq!(omp_provider["status"], json!("ready"));
        assert!(omp_provider.get("message").is_none());

        let codex_provider = boot
            .providers
            .iter()
            .find(|p| p["instanceId"] == "codex")
            .unwrap();
        assert_eq!(codex_provider["installed"], json!(false));
        assert_eq!(codex_provider["status"], json!("error"));
        assert!(codex_provider.get("message").is_some());

        let cached: Value = serde_json::from_str(
            &fs::read_to_string(base_dir.join("caches").join("ohmypi.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(cached["installed"], json!(true));
        assert_eq!(cached["status"], json!("ready"));
    }
}
