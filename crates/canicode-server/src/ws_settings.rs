use canicode_protocol::auth::AuthEnvironmentScope as Scope;
use canicode_protocol::primitives::{
    ProviderDriverKind, ProviderInstanceId, SecretReference, TrimmedNonEmptyString,
    serde_helpers::optional_non_null,
};
use serde::Deserialize;
use serde_json::{Map, Value};

use super::{
    AuthenticatedSession, RpcFromServer, RpcRequestId, UnifiedServerState, make_exit_auth_denied,
    make_exit_success, make_exit_tag,
};
use crate::storage::{DEFAULT_SERVER_SETTINGS_JSON, atomic_write_private};

const SAVED: &str = "••••••";
const OTLP_URLS: [&str; 3] = ["otlpTracesUrl", "otlpMetricsUrl", "otlpLogsUrl"];

fn redact_url(value: &mut Value) {
    if value == "" {
        return;
    }
    let Some(raw) = value.as_str() else {
        *value = Value::from("REDACTED");
        return;
    };
    let Ok(mut url) = url::Url::parse(raw) else {
        *value = Value::from("REDACTED");
        return;
    };
    if !matches!(url.scheme(), "http" | "https") {
        *value = Value::from("REDACTED");
        return;
    }
    if url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
    {
        return;
    }
    if !url.username().is_empty() {
        let _ = url.set_username("REDACTED");
    }
    if url.password().is_some() {
        let _ = url.set_password(Some("REDACTED"));
    }
    if let Some(query) = url.query() {
        let mut masked = url::form_urlencoded::Serializer::new(String::new());
        for (name, _) in url::form_urlencoded::parse(query.as_bytes()) {
            masked.append_pair(&name, "REDACTED");
        }
        url.set_query(Some(&masked.finish()));
    }
    url.set_fragment(None);
    *value = Value::String(url.into());
}

fn mask(value: &mut Value) {
    if !value.is_null()
        && value != ""
        && !(value.is_object() && SecretReference::deserialize(&*value).is_ok())
    {
        *value = Value::from(SAVED);
    }
}

fn redact_variable(variable: &mut Value) {
    if !variable.is_object() {
        mask(variable);
    } else if variable["sensitive"] == true || variable["valueRedacted"] == true {
        let value = &variable["value"];
        if !value.is_null()
            && value != ""
            && !(value.is_object() && SecretReference::deserialize(value).is_ok())
        {
            variable["value"] = Value::from("");
            variable["valueRedacted"] = Value::Bool(true);
        }
    }
}

fn redact_credentials(entry: &mut Value) {
    let Some(fields) = entry.as_object_mut() else {
        return;
    };
    for (field, value) in fields {
        match field.as_str() {
            "apiKey" | "serverPassword" | "managementKey" | "agentToken" => mask(value),
            "env" | "headers" | "environment" | "tokens" | "signIns" => match value {
                Value::Array(vars) => vars.iter_mut().for_each(redact_variable),
                Value::Object(vars) => vars.values_mut().for_each(mask),
                _ => mask(value),
            },
            "config" | "transport" | "oauth" => redact_credentials(value),
            "clientSecret" => redact_variable(value),
            _ => {}
        }
    }
}

fn redact_entry(group: &str, entry: &mut Value) {
    match group {
        "observability" => redact_url(entry),
        "cloudSpeechCredentials" => mask(entry),
        "secretProviders" => {
            if let Some(provider) = entry.as_object_mut() {
                provider.retain(|key, _| matches!(key.as_str(), "kind" | "label"));
            } else {
                *entry = Value::Null;
            }
        }
        "simlockDeviceHosts" => {
            if let Some(hosts) = entry.as_array_mut() {
                hosts.iter_mut().for_each(redact_credentials);
            }
        }
        "projectSettingsOverrides" => {
            if let Some(servers) = entry.get_mut("mcpServers").and_then(Value::as_object_mut) {
                servers.values_mut().for_each(redact_credentials);
            }
        }
        _ => redact_credentials(entry),
    }
}

const SECRET_GROUPS: [&str; 9] = [
    "observability",
    "cloudSpeechCredentials",
    "secretProviders",
    "projectSettingsOverrides",
    "providerInstances",
    "mcpServers",
    "usageLimitSources",
    "textGenerators",
    "sourceControlHosts",
];

pub(super) fn redact_for_client(settings: &mut Value) {
    static DEFAULTS: std::sync::LazyLock<Map<String, Value>> = std::sync::LazyLock::new(|| {
        serde_json::from_str(DEFAULT_SERVER_SETTINGS_JSON).unwrap_or_default()
    });
    let Some(fields) = settings.as_object_mut() else {
        *settings = Value::Object(Map::new());
        return;
    };
    fields.retain(|key, value| {
        DEFAULTS.contains_key(key)
            && (!SECRET_GROUPS.contains(&key.as_str()) || value.is_object())
            && (key != "simlockDeviceHosts" || value.is_array())
    });
    for group in SECRET_GROUPS {
        if let Some(entries) = fields.get_mut(group).and_then(Value::as_object_mut) {
            if group == "observability" {
                entries.retain(|key, _| OTLP_URLS.contains(&key.as_str()));
            }
            for entry in entries.values_mut() {
                redact_entry(group, entry);
            }
        }
    }
    if let Some(hosts) = fields.get_mut("simlockDeviceHosts") {
        redact_entry("simlockDeviceHosts", hosts);
    }
}

fn has_saved_marker(value: &Value) -> bool {
    match value {
        Value::Object(map) => {
            value["valueRedacted"] == true || map.values().any(has_saved_marker)
        }
        Value::Array(values) => values.iter().any(has_saved_marker),
        _ => value == SAVED,
    }
}

// Keep inline secrets across display edits, never across a change of command,
// destination or driver. Reject an ambiguous echo rather than saving a mask.
fn preserve_echo(group: &str, next: &mut Value, stored: &mut Value) -> Result<(), &'static str> {
    if next == stored {
        return Ok(());
    }
    if let (Some(new), Some(old)) = (next.as_object(), stored.as_object_mut()) {
        for key in ["enabled", "label", "displayName", "accentColor"] {
            match new.get(key) {
                Some(value) => {
                    old.insert(key.to_owned(), value.clone());
                }
                None => {
                    old.remove(key);
                }
            }
        }
    }
    let mut projected = stored.clone();
    redact_entry(group, &mut projected);
    if *next == projected {
        *next = stored.take();
    } else if projected != *stored && has_saved_marker(next) {
        return Err("Re-enter saved credentials after changing their settings.");
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SettingsUpdate {
    patch: Map<String, Value>,
    #[serde(default, deserialize_with = "optional_non_null")]
    provider_instance_mutation: Option<ProviderMutation>,
}

#[derive(Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum ProviderMutation {
    Create {
        instance_id: ProviderInstanceId,
        instance: Value,
    },
    Upsert {
        instance_id: ProviderInstanceId,
        instance: Value,
    },
    Remove {
        instance_id: ProviderInstanceId,
    },
}

fn valid_variable(entry: &Value) -> bool {
    let Some(name) = entry["name"].as_str() else {
        return false;
    };
    !name.is_empty()
        && name.len() <= 128
        && name
            .bytes()
            .enumerate()
            .all(|(i, b)| b == b'_' || b.is_ascii_alphabetic() || (i > 0 && b.is_ascii_digit()))
        && entry.get("value").is_none_or(Value::is_string)
        && entry.get("sensitive").is_none_or(Value::is_boolean)
        && entry.get("valueRedacted").is_none_or(Value::is_boolean)
        && entry
            .get("secret")
            .is_none_or(|v| SecretReference::deserialize(v).is_ok())
}

// Only the driver's config is opaque. Never pass flattened command fields to
// the legacy settings-file loader through the RPC envelope.
fn valid_instance(instance: &Value) -> bool {
    ProviderDriverKind::deserialize(&instance["driver"]).is_ok()
        && instance.as_object().is_some_and(|fields| {
            fields.iter().all(|(key, value)| match key.as_str() {
                "driver" | "config" => true,
                "displayName" | "accentColor" => TrimmedNonEmptyString::deserialize(value).is_ok(),
                "enabled" => value.is_boolean(),
                "environment" => value
                    .as_array()
                    .is_some_and(|vars| vars.iter().all(valid_variable)),
                "usageAccess" => matches!(value.as_str(), Some("allowed" | "denied")),
                _ => false,
            })
        })
}

fn contains_secret_reference(value: &Value) -> bool {
    match value {
        Value::Object(obj) => {
            (obj.contains_key("provider") && obj.contains_key("reference"))
                || obj.values().any(contains_secret_reference)
        }
        Value::Array(values) => values.iter().any(contains_secret_reference),
        _ => false,
    }
}

#[derive(Default)]
struct RequiredScopes {
    providers: bool,
    settings: bool,
    access: bool,
    scripts: bool,
}

impl SettingsUpdate {
    fn required_scopes(&self) -> Result<RequiredScopes, &'static str> {
        let mut scopes = RequiredScopes::default();
        if let Some(mutation) = &self.provider_instance_mutation {
            scopes.providers = true;
            if let ProviderMutation::Create { instance, .. }
            | ProviderMutation::Upsert { instance, .. } = mutation
                && !valid_instance(instance)
            {
                return Err("Invalid provider instance.");
            }
        }
        for (key, value) in &self.patch {
            scopes.providers |= contains_secret_reference(value);
            match key.as_str() {
                "providerInstances" => {
                    if !value.as_object().is_some_and(|map| {
                        map.iter().all(|(id, instance)| {
                            ProviderInstanceId::new_strict(id).is_ok() && valid_instance(instance)
                        })
                    }) {
                        return Err("Invalid provider instances.");
                    }
                    scopes.providers = true;
                }
                "usageLimitSources" | "textGenerators" | "secretProviders" | "mcpServers" => {
                    let map = value.as_object().ok_or("Invalid provider settings.")?;
                    scopes.providers = true;
                    scopes.settings |= key == "secretProviders" && map.values().any(Value::is_null);
                }
                "requireConnectDeviceApproval" | "enablePreviewTunnel" if value.is_boolean() => {
                    scopes.access = true
                }
                "defaultProjectScripts" if value.is_array() => {
                    scopes.settings = true;
                    scopes.scripts = true;
                }
                "projectScriptOverrides" | "projectSettingsOverrides" => {
                    let map = value.as_object().ok_or("Invalid project overrides.")?;
                    scopes.settings = true;
                    for entry in map.values().filter(|v| !v.is_null()) {
                        scopes.scripts |= key == "projectScriptOverrides"
                            || entry.get("defaultProjectScripts").is_some();
                        scopes.providers |=
                            entry["mcpServers"].as_object().is_some_and(|servers| {
                                servers
                                    .values()
                                    .any(|server| server.get("transport").is_some())
                            });
                    }
                }
                _ if valid_preference(key, value) => scopes.settings = true,
                _ => return Err("Invalid or unsupported settings patch."),
            }
        }
        scopes.settings |= self.patch.is_empty() && self.provider_instance_mutation.is_none();
        Ok(scopes)
    }

    fn apply(mut self, current: &mut Map<String, Value>) -> Result<(), &'static str> {
        if let Some(ProviderMutation::Create { instance_id, .. }) = &self.provider_instance_mutation
            && current
                .get("providerInstances")
                .and_then(|instances| instances.get(instance_id.as_str()))
                .is_some()
        {
            return Err("Provider instance already exists.");
        }
        for group in SECRET_GROUPS {
            if let (Some(next), Some(stored)) = (
                self.patch.get_mut(group).and_then(Value::as_object_mut),
                current.get_mut(group).and_then(Value::as_object_mut),
            ) {
                for (id, entry) in next {
                    if let Some(old) = stored.get_mut(id) {
                        preserve_echo(group, entry, old)?;
                    }
                }
            }
        }
        if let (Some(next), Some(stored)) = (
            self.patch.get_mut("simlockDeviceHosts"),
            current.get_mut("simlockDeviceHosts"),
        ) {
            preserve_echo("simlockDeviceHosts", next, stored)?;
        }
        current.extend(self.patch);
        let Some(mutation) = self.provider_instance_mutation else {
            return Ok(());
        };
        let instances = current
            .entry("providerInstances")
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .ok_or("Invalid stored provider instances.")?;
        match mutation {
            ProviderMutation::Create {
                instance_id,
                mut instance,
            }
            | ProviderMutation::Upsert {
                instance_id,
                mut instance,
            } => {
                if let Some(old) = instances.get_mut(instance_id.as_str()) {
                    preserve_echo("providerInstances", &mut instance, old)?;
                }
                instances.insert(instance_id.to_string(), instance);
            }
            ProviderMutation::Remove { instance_id } => {
                let id = instance_id.as_str();
                if let Some(old) = instances.remove(id)
                    && old["driver"] != id
                    && let Some(projects) = current
                        .get_mut("projectSettingsOverrides")
                        .and_then(Value::as_object_mut)
                {
                    for project in projects.values_mut() {
                        if let Some(overrides) = project
                            .get_mut("providerInstances")
                            .and_then(Value::as_object_mut)
                        {
                            overrides.remove(id);
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

fn valid_preference(key: &str, value: &Value) -> bool {
    match key {
        "fastWorktreeCheckout"
        | "enableProviderUpdateChecks"
        | "continueThreadsAfterServerUpdate"
        | "keepAwakeWhileAgentsWork"
        | "enableAgentBrowserAccess"
        | "defaultAutoPull"
        | "enableAgentDeviceAccess"
        | "enableDeviceSupport"
        | "deviceOnboardingCompleted"
        | "simlockDeviceHostsEnabled"
        | "sidebarAutoSettleKeepPullRequests"
        | "sidebarAutoSettleOnMerge"
        | "autoResumeLimitedThreads"
        | "snoozeLimitedThreads"
        | "hideTaggedThreads"
        | "guestSharingEnabled"
        | "linkedEnvironmentsEnabled"
        | "workflowsEnabled"
        | "promptSuggestionsEnabled"
        | "mcpGatewayEnabled"
        | "newWorktreesStartFromOrigin"
        | "ghqCloneLayout"
        | "removeAgentCreditsOnMerge"
        | "reviewGuidesEnabled" => value.is_boolean(),
        "compactIdleThreads" => value.is_boolean() || value.is_string(),
        "worktreesDirectory"
        | "speechModelId"
        | "speechAcceleration"
        | "speechModelUnloadTimeout"
        | "idleCompaction"
        | "backgroundActivityProfile"
        | "addProjectBaseDirectory"
        | "autopilotSystemPrompt"
        | "threadTitleInstructions"
        | "branchNamingMode"
        | "branchNamePrefix"
        | "branchNameInstructions"
        | "reviewGuideInstructions" => value.is_string(),
        "defaultRuntimeMode" => {
            canicode_protocol::primitives::RuntimeMode::deserialize(value).is_ok()
        }
        "worktreeSubmodules" => {
            value.is_null() || matches!(value.as_str(), Some("recursive" | "top-level" | "none"))
        }
        "responseStreamingMode" => matches!(value.as_str(), Some("turn" | "paragraph")),
        "defaultThreadEnvMode" | "environmentIcon" | "pullRequestMergeMethod" => {
            value.is_string() || value.is_null()
        }
        "sidebarAutoSettleAfterDays" => value.is_null() || value.is_u64(),
        "workflowSkippedRunsKept"
        | "automaticGitFetchInterval"
        | "providerHealthRefreshInterval"
        | "usageHistoryRetentionDays" => value.is_u64(),
        "speechProjectCustomWords"
        | "deviceHosts"
        | "simlockDeviceHosts"
        | "snoozePresets"
        | "hiddenThreadTags"
        | "disabledSkills" => value.is_array(),
        "storageCleanup"
        | "agentFeedback"
        | "cloudSpeechCredentials"
        | "projectAgentBrowserAccessOverrides"
        | "projectAutoPullOverrides"
        | "backgroundActivity"
        | "textGenerationModelSelection"
        | "sourceControlWritingStyle"
        | "observability"
        | "sourceControlHosts"
        | "offeredSourceControlProviders"
        | "usagePriceOverrides"
        | "usageModelAliases"
        | "providerModelPreferences" => value.is_object(),
        "worktreeCleanup"
        | "speechPostProcessingModelSelection"
        | "defaultModelSelection"
        | "fallbackModelSelection"
        | "autopilotOrchestratorModelSelection"
        | "autopilotSuborchestratorModelSelection"
        | "sourceControlWriterModelSelection"
        | "reviewGuideModelSelection" => value.is_object() || value.is_null(),
        "favorites" => value.is_array(),
        _ => false,
    }
}

pub(super) async fn update(
    id: RpcRequestId,
    payload: Value,
    session: &AuthenticatedSession,
    state: &UnifiedServerState,
) -> RpcFromServer {
    let error = |message| make_exit_tag(id.clone(), "ServerSettingsError", message);
    let Ok(update) = serde_json::from_value::<SettingsUpdate>(payload) else {
        return error("Invalid settings update.");
    };
    let scopes = match update.required_scopes() {
        Ok(scopes) => scopes,
        Err(message) => return error(message),
    };
    for (required, scope) in [
        (scopes.providers, Scope::ProvidersManage),
        (scopes.settings, Scope::SettingsWrite),
        (scopes.access, Scope::AccessWrite),
        (scopes.scripts, Scope::OrchestrationOperate),
    ] {
        if required && !session.has_scope(scope) {
            return make_exit_auth_denied(id, scope);
        }
    }
    let reload = update.provider_instance_mutation.is_some()
        || update.patch.contains_key("providerInstances");
    let _guard = state.settings_write.lock().await;
    let path = state.state_dir.join("settings.json");
    let mut current = match std::fs::read(&path) {
        Ok(bytes) => match serde_json::from_slice::<Map<String, Value>>(&bytes) {
            Ok(map) => map,
            Err(_) => return error("Invalid stored settings."),
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Map::new(),
        Err(_) => return error("Could not read settings."),
    };
    if let Err(message) = update.apply(&mut current) {
        return error(message);
    }
    let mut settings = Value::Object(current);
    let Ok(encoded) = serde_json::to_vec_pretty(&settings) else {
        return error("Could not encode settings.");
    };
    if atomic_write_private(&path, &encoded).is_err() {
        return error("Could not write settings.");
    }
    if reload {
        state.providers.apply_provider_settings(&settings);
    }
    state.capability_resolver.freshness().invalidate_settings();
    redact_for_client(&mut settings);
    make_exit_success(id, settings)
}
