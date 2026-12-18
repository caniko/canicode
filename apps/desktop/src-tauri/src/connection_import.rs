//! Fleet import accepts the renderer's v1 catalog shape, restricted to complete bearer triples.
//! Each stable connectionId has one target, profile and credential. The environmentId must
//! agree between target and profile. Unrelated catalog state is never imported or reset.
//! In credentialsOnly mode the routes are preconditions checked under the catalog lock.

use anyhow::{Context, Result, bail, ensure};
use serde::{
    Deserialize, Deserializer, Serialize,
    de::{MapAccess, Visitor, value::MapAccessDeserializer},
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    ffi::{OsStr, OsString},
    fs::{File, OpenOptions},
    io::{BufReader, Read, Write},
    path::{Path, PathBuf},
};
use url::Url;

pub(crate) const CATALOG_FILE: &str = "desktop-connection-catalog.json";
const LOCK_FILE: &str = "desktop-connection-catalog.lock";

struct ObjectOnly<T>(T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for ObjectOnly<T> {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        deserialize_object(input).map(Self)
    }
}

fn deserialize_object<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    input: D,
) -> Result<T, D::Error> {
    struct ObjectVisitor<T>(std::marker::PhantomData<T>);

    impl<'de, T: Deserialize<'de>> Visitor<'de> for ObjectVisitor<T> {
        type Value = T;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a JSON object")
        }

        fn visit_map<M: MapAccess<'de>>(self, map: M) -> Result<T, M::Error> {
            T::deserialize(MapAccessDeserializer::new(map))
        }
    }

    input.deserialize_map(ObjectVisitor(std::marker::PhantomData))
}

fn deserialize_objects<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    input: D,
) -> Result<Vec<T>, D::Error> {
    Vec::<ObjectOnly<T>>::deserialize(input)
        .map(|items| items.into_iter().map(|item| item.0).collect())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ImportDocument {
    schema_version: u32,
    #[serde(default)]
    credentials_only: bool,
    #[serde(deserialize_with = "deserialize_objects")]
    targets: Vec<Target>,
    #[serde(deserialize_with = "deserialize_objects")]
    profiles: Vec<Profile>,
    #[serde(deserialize_with = "deserialize_objects")]
    credentials: Vec<Credential>,
    #[serde(rename = "remoteDpopTokens")]
    _remote_dpop_tokens: [(); 0],
    #[serde(rename = "disabledEnvironmentIds")]
    _disabled_environment_ids: [(); 0],
}

#[derive(Deserialize, Serialize)]
enum TargetTag {
    BearerConnectionTarget,
}

#[derive(Deserialize, Serialize)]
enum ProfileTag {
    BearerConnectionProfile,
}

#[derive(Deserialize, Serialize)]
enum CredentialTag {
    BearerConnectionCredential,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Target {
    #[serde(rename = "_tag")]
    tag: TargetTag,
    connection_id: String,
    environment_id: String,
    label: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Profile {
    #[serde(rename = "_tag")]
    tag: ProfileTag,
    connection_id: String,
    environment_id: String,
    label: String,
    http_base_url: String,
    ws_base_url: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Credential {
    connection_id: String,
    #[serde(deserialize_with = "deserialize_object")]
    credential: Bearer,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Bearer {
    #[serde(rename = "_tag")]
    tag: CredentialTag,
    token: String,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    imported: usize,
    updated: usize,
    unchanged: usize,
    notified_running_app: bool,
}

fn parse_base_url(raw: &str, schemes: &[&str]) -> Option<Url> {
    let (scheme, address) = raw.split_once("://")?;
    if !schemes.contains(&scheme)
        || address.is_empty()
        || address.starts_with('/')
        || raw.contains('\\')
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    (url.host().is_some()
        && !address.split('/').next()?.contains('@')
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

fn nonempty_trimmed(value: &str) -> bool {
    !value.is_empty() && value.trim() == value && !value.chars().any(char::is_control)
}

impl ImportDocument {
    fn validate(&self) -> Result<()> {
        ensure!(self.schema_version == 1, "Import schemaVersion must be 1");
        ensure!(
            !self.targets.is_empty(),
            "Import must contain at least one connection"
        );
        let mut targets = HashMap::with_capacity(self.targets.len());
        for (index, target) in self.targets.iter().enumerate() {
            ensure!(
                nonempty_trimmed(&target.connection_id)
                    && nonempty_trimmed(&target.environment_id)
                    && nonempty_trimmed(&target.label),
                "Invalid ID or label in targets entry {}",
                index + 1
            );
            ensure!(
                !(target.connection_id.starts_with("learned:") && target.connection_id.contains('@')),
                "Target entry {} uses a learned connectionId with a different credential key",
                index + 1
            );
            ensure!(
                targets.insert(&target.connection_id, target).is_none(),
                "Duplicate target connectionId"
            );
        }
        ensure!(
            self.profiles.len() == targets.len() && self.credentials.len() == targets.len(),
            "Each target requires one profile and one credential"
        );
        let mut seen = HashSet::with_capacity(targets.len());
        for (index, profile) in self.profiles.iter().enumerate() {
            ensure!(
                targets
                    .get(&profile.connection_id)
                    .is_some_and(|target| target.environment_id == profile.environment_id
                        && target.label == profile.label)
                    && seen.insert(&profile.connection_id),
                "Profile entry {} must match exactly one target's IDs and label",
                index + 1
            );
            let valid_endpoints = parse_base_url(&profile.http_base_url, &["http", "https"])
                .zip(parse_base_url(&profile.ws_base_url, &["ws", "wss"]))
                .is_some_and(|(mut http, ws)| {
                    // A saved renderer profile may use independent endpoints.
                    // Renewal cannot add or change either of them.
                    if self.credentials_only {
                        return true;
                    }
                    let scheme = if http.scheme() == "https" {
                        "wss"
                    } else {
                        "ws"
                    };
                    http.set_scheme(scheme).is_ok() && http == ws
                });
            ensure!(
                valid_endpoints,
                "Invalid or mismatched HTTP/WebSocket URLs in profiles entry {}",
                index + 1
            );
        }
        seen.clear();
        for (index, credential) in self.credentials.iter().enumerate() {
            ensure!(
                targets.contains_key(&credential.connection_id)
                    && seen.insert(&credential.connection_id),
                "Credential entry {} must match exactly one target",
                index + 1
            );
            let token = &credential.credential.token;
            ensure!(
                !token.is_empty() && token.bytes().all(|byte| byte.is_ascii_graphic()),
                "Invalid bearer token in credentials entry {}",
                index + 1
            );
        }
        Ok(())
    }
}

struct Arguments {
    input: PathBuf,
    home: Option<PathBuf>,
}

fn parse_arguments(args: impl IntoIterator<Item = OsString>) -> Result<Option<Arguments>> {
    let args: Vec<_> = args.into_iter().collect();
    if !args.iter().any(|arg| arg == "--import-connections") {
        return Ok(None);
    }
    const USAGE: &str = "Usage: --import-connections <path|-> [--base-dir <dir>]";
    let mut args = args.into_iter();
    let (mut input, mut home) = (None, None);
    while let Some(flag) = args.next() {
        let slot = if flag == "--import-connections" {
            &mut input
        } else if flag == "--base-dir" {
            &mut home
        } else {
            bail!(USAGE);
        };
        let value = args.next().context(USAGE)?;
        ensure!(
            slot.is_none() && !value.is_empty() && !value.as_encoded_bytes().starts_with(b"--"),
            USAGE
        );
        *slot = Some(PathBuf::from(value));
    }
    Ok(Some(Arguments {
        input: input.context(USAGE)?,
        home,
    }))
}

fn read_input(path: &Path, stdin: impl Read) -> Result<ImportDocument> {
    fn decode(reader: impl Read) -> Result<ImportDocument> {
        serde_json::from_reader::<_, ObjectOnly<ImportDocument>>(reader)
            .map(|value| value.0)
            .map_err(|error| {
                // Serde errors can include the rejected value or an attacker-controlled key.
                anyhow::anyhow!(
                    "Invalid import document at line {}, column {} (expected a v1 bearer connection catalog)",
                    error.line(),
                    error.column()
                )
            })
    }
    let document = if path == OsStr::new("-") {
        decode(stdin)?
    } else {
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK);
        }
        let file = options
            .open(path)
            .context("Cannot open import input file")?;
        let meta = file
            .metadata()
            .context("Cannot inspect import input file")?;
        ensure!(
            meta.is_file(),
            "Import input must be a regular file or stdin"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            ensure!(
                meta.uid() == nix::unistd::geteuid().as_raw() && meta.mode() & 0o077 == 0,
                "Import input must be owned by this user and inaccessible to group and others"
            );
        }
        decode(BufReader::new(file))?
    };
    document.validate()?;
    Ok(document)
}

pub(crate) fn run(args: impl IntoIterator<Item = OsString>) -> Result<bool> {
    let Some(args) = parse_arguments(args)? else {
        return Ok(false);
    };
    let document = read_input(&args.input, std::io::stdin().lock())?;
    let home = crate::server_lifecycle::home_with_override(args.home)
        .context("Cannot prepare Canicode home")?;
    let summary = import(&home, document)?;
    #[cfg(unix)]
    let summary = Summary {
        notified_running_app: (summary.imported > 0 || summary.updated > 0)
            && crate::activation::notify_connection_reload(&home),
        ..summary
    };
    let mut stdout = std::io::stdout().lock();
    serde_json::to_writer(&mut stdout, &summary).context("Cannot write import summary")?;
    writeln!(stdout).context("Cannot write import summary")?;
    Ok(true)
}

fn lock_catalog(home: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(nix::libc::O_NOFOLLOW);
    }
    let lock = options
        .open(home.join(LOCK_FILE))
        .context("Cannot open connection catalog lock")?;
    lock.lock().context("Cannot lock connection catalog")?;
    Ok(lock)
}

fn read_disk(home: &Path) -> Result<Option<Value>> {
    crate::server_lifecycle::read_json(&home.join(CATALOG_FILE))
        .context("Cannot read connection catalog")
}

fn decode_renderer_value(value: Value) -> Result<Value> {
    match value {
        // Older Tauri builds persisted the renderer's JSON string as a JSON string literal.
        Value::String(raw) => {
            serde_json::from_str(&raw).context("Invalid stored connection catalog JSON")
        }
        value => Ok(value),
    }
}

pub(crate) fn read_renderer_catalog(home: &Path) -> Result<Option<String>> {
    Ok(read_disk(home)?.map(|value| match value {
        Value::String(raw) => raw,
        value => value.to_string(),
    }))
}

fn persist(home: &Path, value: &Value) -> Result<()> {
    crate::server_lifecycle::write_json(&home.join(CATALOG_FILE), value)
        .context("Cannot persist connection catalog")
}

#[derive(Deserialize)]
pub(crate) struct ExpectedCatalog {
    raw: Option<String>,
}

#[derive(Debug)]
pub(crate) struct StaleCatalogRevision;

impl std::fmt::Display for StaleCatalogRevision {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Connection catalog changed on disk; retry the operation")
    }
}

impl std::error::Error for StaleCatalogRevision {}

pub(crate) fn write_renderer_catalog(
    home: &Path,
    value: Value,
    expected: ExpectedCatalog,
) -> Result<()> {
    let value = decode_renderer_value(value)?;
    let _lock = lock_catalog(home)?;
    let current = read_renderer_catalog(home)?;
    // The renderer sends its own JSON encoding after a successful write; serde may reorder keys.
    let matches = current == expected.raw
        || current
            .as_deref()
            .zip(expected.raw.as_deref())
            .is_some_and(|(current, expected)| {
                serde_json::from_str::<Value>(current)
                    .ok()
                    .zip(serde_json::from_str::<Value>(expected).ok())
                    .is_some_and(|(current, expected)| current == expected)
            });
    if !matches {
        bail!(StaleCatalogRevision);
    }
    persist(home, &value)
}

#[derive(Clone, Copy, PartialEq)]
enum Update {
    Route,
    VerifyRoute,
    Credential,
}

fn upsert(rows: &mut Vec<Value>, incoming: Value, update: Update) -> Result<bool> {
    let id = &incoming["connectionId"];
    let mut candidates = rows
        .iter_mut()
        .filter(|row| row.get("connectionId") == Some(id));
    let Some(row) = candidates.next() else {
        ensure!(update != Update::VerifyRoute, "Missing route for renewal");
        rows.push(incoming);
        return Ok(true);
    };
    ensure!(
        candidates.next().is_none(),
        "Duplicate connectionId in existing catalog"
    );
    if update == Update::Credential {
        ensure!(
            row["credential"]["_tag"] == incoming["credential"]["_tag"],
            "Import connectionId conflicts with a non-bearer credential"
        );
    } else {
        ensure!(
            row["_tag"] == incoming["_tag"]
                && row["environmentId"] == incoming["environmentId"]
                && row["authorization"] != "t3-connect",
            "Import connectionId conflicts with an existing route"
        );
        if update == Update::VerifyRoute {
            if incoming.get("httpBaseUrl").is_some() {
                ensure!(
                    row["httpBaseUrl"] == incoming["httpBaseUrl"]
                        && row["wsBaseUrl"] == incoming["wsBaseUrl"],
                    "Connection endpoints changed before renewal"
                );
            }
            return Ok(false);
        }
    }
    let mut changed = false;
    let mut current = row
        .as_object_mut()
        .context("Invalid existing connection catalog entry")?;
    let Value::Object(mut incoming) = incoming else {
        bail!("Invalid import entry")
    };
    if update == Update::Credential {
        current = current
            .get_mut("credential")
            .and_then(Value::as_object_mut)
            .context("Invalid existing connection credential")?;
        let Some(Value::Object(fields)) = incoming.remove("credential") else {
            bail!("Invalid import credential")
        };
        incoming = fields;
    }
    for (field, value) in incoming {
        if current.get(&field) != Some(&value) {
            current.insert(field, value);
            changed = true;
        }
    }
    Ok(changed)
}

fn import(home: &Path, document: ImportDocument) -> Result<Summary> {
    let _lock = lock_catalog(home)?;
    let stored = read_disk(home)?;
    let legacy = matches!(stored, Some(Value::String(_)));
    let mut catalog = match stored {
        Some(value) => decode_renderer_value(value)?,
        None => json!({
            "schemaVersion": 1, "targets": [], "profiles": [], "credentials": [],
            "remoteDpopTokens": [], "disabledEnvironmentIds": []
        }),
    };
    ensure!(
        catalog["schemaVersion"] == 1,
        "Existing connection catalog must have schemaVersion 1"
    );
    ensure!(
        catalog["remoteDpopTokens"].is_array(),
        "Invalid remoteDpopTokens in existing catalog"
    );
    let targets = catalog["targets"]
        .as_array_mut()
        .context("Invalid targets in existing catalog")?;
    let mut counts = HashMap::with_capacity(document.targets.len());
    let route = if document.credentials_only {
        Update::VerifyRoute
    } else {
        Update::Route
    };
    for target in document.targets {
        let incoming = serde_json::to_value(&target).context("Cannot encode import target")?;
        let is_new = !targets
            .iter()
            .any(|row| row["connectionId"] == incoming["connectionId"]);
        let changed = upsert(targets, incoming, route)?;
        counts.insert(target.connection_id, (is_new, changed));
    }
    let profiles = catalog["profiles"]
        .as_array_mut()
        .context("Invalid profiles in existing catalog")?;
    for profile in document.profiles {
        let changed = upsert(
            profiles,
            serde_json::to_value(&profile).context("Cannot encode import profile")?,
            route,
        )?;
        counts
            .get_mut(&profile.connection_id)
            .context("Missing import target")?
            .1 |= changed;
    }
    let credentials = catalog["credentials"]
        .as_array_mut()
        .context("Invalid credentials in existing catalog")?;
    for credential in document.credentials {
        let changed = upsert(
            credentials,
            serde_json::to_value(&credential).context("Cannot encode import credential")?,
            Update::Credential,
        )?;
        counts
            .get_mut(&credential.connection_id)
            .context("Missing import target")?
            .1 |= changed;
    }
    let mut summary = Summary::default();
    for (is_new, changed) in counts.into_values() {
        match (is_new, changed) {
            (true, _) => summary.imported += 1,
            (false, true) => summary.updated += 1,
            (false, false) => summary.unchanged += 1,
        }
    }
    #[cfg(unix)]
    let needs_private_mode = {
        use std::os::unix::fs::MetadataExt;
        std::fs::metadata(home.join(CATALOG_FILE)).is_ok_and(|meta| meta.mode() & 0o777 != 0o600)
    };
    #[cfg(not(unix))]
    let needs_private_mode = false;
    if summary.imported > 0 || summary.updated > 0 || legacy || needs_private_mode {
        persist(home, &catalog)?;
    }
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "fixture-private-bearer";
    const RENEWED: &str = "fixture-renewed-bearer";

    fn fixture(id: &str, environment: &str, token: &str) -> Value {
        json!({
            "schemaVersion": 1,
            "targets": [{"_tag": "BearerConnectionTarget", "connectionId": id,
                "environmentId": environment, "label": "Fleet"}],
            "profiles": [{"_tag": "BearerConnectionProfile", "connectionId": id,
                "environmentId": environment, "label": "Fleet",
                "httpBaseUrl": "https://fleet.example/", "wsBaseUrl": "wss://fleet.example/"}],
            "credentials": [{"connectionId": id,
                "credential": {"_tag": "BearerConnectionCredential", "token": token}}],
            "remoteDpopTokens": [], "disabledEnvironmentIds": []
        })
    }

    fn import_fixture(home: &Path, input: &Value) -> Result<Summary> {
        import(
            home,
            read_input(Path::new("-"), input.to_string().as_bytes())?,
        )
    }

    #[test]
    fn creates_private_native_catalog_from_stdin() -> Result<()> {
        let parent = tempfile::tempdir()?;
        let home =
            crate::server_lifecycle::home_with_override(Some(parent.path().join("desktop")))?;
        let expected = fixture("bearer:atlas", "atlas", TOKEN);
        let summary = import_fixture(&home, &expected)?;
        assert_eq!(
            json!(summary),
            json!({"imported": 1, "updated": 0, "unchanged": 0, "notifiedRunningApp": false})
        );
        assert_eq!(read_disk(&home)?, Some(expected));
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(home.metadata()?.mode() & 0o777, 0o700);
            assert_eq!(home.join(CATALOG_FILE).metadata()?.mode() & 0o777, 0o600);
        }
        Ok(())
    }

    #[test]
    fn merges_batch_into_legacy_catalog_without_resetting_unrelated_state() -> Result<()> {
        let home = tempfile::tempdir()?;
        let mut existing = fixture("user", "user-environment", "user-token");
        existing["targets"][0]["futureField"] = json!({"custom": true});
        existing["remoteDpopTokens"] = json!([{
            "environmentId": "relay", "label": "Relay", "accessToken": "dpop-fixture",
            "expiresAtEpochMs": 1_800_000_000_000_i64, "dpopThumbprint": "fixture",
            "endpoint": { "httpBaseUrl": "https://relay.example/", "wsBaseUrl": "wss://relay.example/", "providerKind": "t3_relay" }
        }]);
        existing["githubRoutingPermissions"] = json!([{
            "environmentId": "user-environment", "connectionKey": "user-routing-key", "permission": "read"
        }]);
        existing["disabledEnvironmentIds"] = json!(["user-environment", "atlas"]);
        existing["activeEnvironmentId"] = json!("user-environment");
        existing["defaultEnvironmentId"] = json!("user-environment");
        existing["futureField"] = json!({"retain": [1, 2, 3]});
        persist(home.path(), &json!(existing.to_string()))?;

        let mut batch = fixture("bearer:atlas", "atlas", TOKEN);
        let other = fixture("bearer:nomad", "nomad", RENEWED);
        for field in ["targets", "profiles", "credentials"] {
            batch[field]
                .as_array_mut()
                .context("missing fixture array")?
                .push(other[field][0].clone());
            existing[field]
                .as_array_mut()
                .context("missing fixture array")?
                .extend(
                    batch[field]
                        .as_array()
                        .context("missing fixture array")?
                        .iter()
                        .cloned(),
                );
        }
        batch["profiles"]
            .as_array_mut()
            .context("missing fixture profiles")?
            .reverse();
        assert_eq!(import_fixture(home.path(), &batch)?.imported, 2);
        existing["profiles"]
            .as_array_mut()
            .context("missing fixture profiles")?
            .swap(1, 2);
        assert_eq!(read_disk(home.path())?, Some(existing));
        Ok(())
    }

    #[test]
    fn renews_only_the_selected_credential_and_is_idempotent() -> Result<()> {
        let home = tempfile::tempdir()?;
        let mut expected = fixture("bearer:atlas", "atlas", TOKEN);
        let other = fixture("bearer:nomad", "nomad", "other-token");
        for field in ["targets", "profiles", "credentials"] {
            expected[field]
                .as_array_mut()
                .context("missing fixture array")?
                .push(other[field][0].clone());
        }
        expected["credentials"][0]["credential"]["future"] = json!({"preserve": true});
        expected["profiles"][0]["future"] = json!(99);
        persist(home.path(), &expected)?;
        let renewal = fixture("bearer:atlas", "atlas", RENEWED);
        let summary = import_fixture(home.path(), &renewal)?;
        assert_eq!(
            (summary.imported, summary.updated, summary.unchanged),
            (0, 1, 0)
        );
        expected["credentials"][0]["credential"]["token"] = json!(RENEWED);
        assert_eq!(read_disk(home.path())?, Some(expected));
        let before = std::fs::read(home.path().join(CATALOG_FILE))?;
        assert_eq!(import_fixture(home.path(), &renewal)?.unchanged, 1);
        assert_eq!(std::fs::read(home.path().join(CATALOG_FILE))?, before);
        Ok(())
    }

    #[test]
    fn renews_split_routes_only_when_the_saved_endpoints_still_match() -> Result<()> {
        let home = tempfile::tempdir()?;
        let mut saved = fixture("bearer:local", "local", TOKEN);
        saved["profiles"][0]["httpBaseUrl"] = json!("https://custom.example/api/");
        saved["profiles"][0]["wsBaseUrl"] = json!("wss://custom.example/socket/");
        let mut renewal = saved.clone();
        renewal["targets"][0]["label"] = json!("Host");
        renewal["profiles"][0]["label"] = json!("Host");
        renewal["credentials"][0]["credential"]["token"] = json!(RENEWED);
        renewal["credentialsOnly"] = json!(true);
        assert!(import_fixture(home.path(), &renewal).is_err());
        assert_eq!(read_disk(home.path())?, None);

        for stored in [saved.clone(), json!(saved.to_string())] {
            persist(home.path(), &stored)?;
            let mut stale = renewal.clone();
            stale["profiles"][0]["wsBaseUrl"] = json!("wss://custom.example/old/");
            assert!(import_fixture(home.path(), &stale).is_err());
            let mut full = renewal.clone();
            full["credentialsOnly"] = json!(false);
            assert!(import_fixture(home.path(), &full).is_err());
            assert_eq!(read_disk(home.path())?, Some(stored));

            assert_eq!(import_fixture(home.path(), &renewal)?.updated, 1);
            let mut expected = saved.clone();
            expected["credentials"][0]["credential"]["token"] = json!(RENEWED);
            assert_eq!(read_disk(home.path())?, Some(expected));
            assert_eq!(import_fixture(home.path(), &renewal)?.unchanged, 1);
        }
        Ok(())
    }

    #[test]
    fn moves_the_managed_endpoint_in_place_and_retains_future_fields() -> Result<()> {
        let home = tempfile::tempdir()?;
        let mut expected = fixture("bearer:atlas", "atlas", TOKEN);
        expected["targets"][0]["future"] = json!(true);
        expected["profiles"][0]["network"] = json!("wireguard");
        persist(home.path(), &expected)?;
        let mut import = fixture("bearer:atlas", "atlas", TOKEN);
        for catalog in [&mut import, &mut expected] {
            catalog["targets"][0]["label"] = json!("New label");
            catalog["profiles"][0]["label"] = json!("New label");
            catalog["profiles"][0]["httpBaseUrl"] = json!("http://127.0.0.1:8080/path/");
            catalog["profiles"][0]["wsBaseUrl"] = json!("ws://127.0.0.1:8080/path/");
        }
        assert_eq!(import_fixture(home.path(), &import)?.updated, 1);
        assert_eq!(read_disk(home.path())?, Some(expected));
        Ok(())
    }

    #[test]
    fn rejects_bad_batches_and_id_collisions_without_touching_existing_bytes() -> Result<()> {
        let home = tempfile::tempdir()?;
        let mut input = fixture("bearer:atlas", "atlas", TOKEN);
        import_fixture(home.path(), &input)?;
        let before = std::fs::read(home.path().join(CATALOG_FILE))?;
        for (field, invalid) in [
            ("/schemaVersion", json!(2)),
            ("/targets/0/label", Value::Null),
            ("/profiles/0/httpBaseUrl", json!("not-a-url")),
            (
                "/profiles/0/httpBaseUrl",
                json!("https://user:password@fleet.example/"),
            ),
            ("/profiles/0/wsBaseUrl", json!("wss://wrong.example/")),
            ("/credentials/0/credential/token", json!("")),
            ("/credentials/0/credential/token", json!("token\r\n")),
            ("/credentials/0/credential/token", json!({TOKEN: TOKEN})),
            ("/credentials/0/connectionId", json!("not-the-target")),
            ("/disabledEnvironmentIds", json!(["atlas"])),
        ] {
            let mut bad = input.clone();
            *bad.pointer_mut(field).context("missing test field")? = invalid;
            let error = import_fixture(home.path(), &bad)
                .err()
                .context("invalid batch accepted")?;
            assert!(!format!("{error:#}").contains(TOKEN));
            assert_eq!(std::fs::read(home.path().join(CATALOG_FILE))?, before);
        }
        input["targets"][0]["environmentId"] = json!("different");
        input["profiles"][0]["environmentId"] = json!("different");
        assert!(import_fixture(home.path(), &input).is_err());
        assert_eq!(std::fs::read(home.path().join(CATALOG_FILE))?, before);
        Ok(())
    }

    #[test]
    fn rejects_positional_arrays_at_every_object_boundary() -> Result<()> {
        let valid = fixture("bearer:atlas", "atlas", TOKEN);
        let positional = json!([
            1, valid["targets"], valid["profiles"], valid["credentials"], [], []
        ]);
        assert!(read_input(Path::new("-"), positional.to_string().as_bytes()).is_err());
        for (pointer, value) in [
            (
                "/targets/0",
                json!(["BearerConnectionTarget", "bearer:atlas", "atlas", "Fleet"]),
            ),
            (
                "/profiles/0",
                json!([
                    "BearerConnectionProfile", "bearer:atlas", "atlas", "Fleet",
                    "https://fleet.example/", "wss://fleet.example/"
                ]),
            ),
            (
                "/credentials/0",
                json!(["bearer:atlas", valid["credentials"][0]["credential"]]),
            ),
            (
                "/credentials/0/credential",
                json!(["BearerConnectionCredential", TOKEN]),
            ),
        ] {
            let mut input = valid.clone();
            *input.pointer_mut(pointer).context("missing test field")? = value;
            assert!(
                read_input(Path::new("-"), input.to_string().as_bytes()).is_err(),
                "{pointer}"
            );
        }
        Ok(())
    }

    #[test]
    fn rejects_a_learned_alias_whose_credential_key_differs() {
        let input = fixture(
            "learned:atlas:https://fleet.example@bearer:atlas",
            "atlas",
            TOKEN,
        );
        let error = read_input(Path::new("-"), input.to_string().as_bytes()).err();
        assert!(error.is_some_and(|error| error.to_string().contains("different credential key")));
    }

    #[test]
    fn stale_renderer_write_cannot_replace_imported_credentials() -> Result<()> {
        let home = tempfile::tempdir()?;
        let original = fixture("bearer:atlas", "atlas", TOKEN);
        import_fixture(home.path(), &original)?;
        let stale = ExpectedCatalog {
            raw: read_renderer_catalog(home.path())?,
        };
        import_fixture(home.path(), &fixture("bearer:atlas", "atlas", RENEWED))?;
        let mut next = original;
        next["disabledEnvironmentIds"] = json!(["atlas"]);
        let error = write_renderer_catalog(home.path(), json!(next.to_string()), stale)
            .expect_err("stale revision must not overwrite the imported catalog");
        assert!(error.is::<StaleCatalogRevision>());
        let raw = read_renderer_catalog(home.path())?.context("missing catalog")?;
        let mut fresh: Value = serde_json::from_str(&raw)?;
        fresh["disabledEnvironmentIds"] = json!(["atlas"]);
        write_renderer_catalog(
            home.path(),
            json!(fresh.to_string()),
            ExpectedCatalog {
                raw: Some(serde_json::to_string_pretty(&serde_json::from_str::<Value>(&raw)?)?),
            },
        )?;
        assert_eq!(fresh["credentials"][0]["credential"]["token"], RENEWED);
        assert_eq!(read_disk(home.path())?, Some(fresh));
        Ok(())
    }

    #[test]
    fn catalog_io_failure_is_not_a_stale_revision() -> Result<()> {
        let home = tempfile::tempdir()?;
        persist(home.path(), &json!({"a": 1, "b": 2}))?;
        std::fs::create_dir(home.path().join(LOCK_FILE))?;
        let error = write_renderer_catalog(
            home.path(),
            json!({"a": 3, "b": 2}),
            ExpectedCatalog {
                raw: Some(r#"{"b":2,"a":1}"#.into()),
            },
        )
        .expect_err("opening the lock directory as a file must fail");
        assert!(!error.is::<StaleCatalogRevision>());
        assert_eq!(error.to_string(), "Cannot open connection catalog lock");
        assert_eq!(read_disk(home.path())?, Some(json!({"a": 1, "b": 2})));
        Ok(())
    }

    #[test]
    fn reads_private_files_and_reports_only_counts() -> Result<()> {
        let home = tempfile::tempdir()?;
        let mut file = tempfile::NamedTempFile::new_in(home.path())?;
        serde_json::to_writer(&mut file, &fixture("bearer:atlas", "atlas", TOKEN))?;
        let summary = import(home.path(), read_input(file.path(), std::io::empty())?)?;
        let stdout = serde_json::to_string(&summary)?;
        assert!(!stdout.contains(TOKEN));
        assert!(!stdout.contains("atlas"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.as_file()
                .set_permissions(std::fs::Permissions::from_mode(0o644))?;
            assert!(read_input(file.path(), std::io::empty()).is_err());
        }
        Ok(())
    }

    #[test]
    fn parses_headless_arguments_without_treating_normal_launch_as_import() -> Result<()> {
        let parse = |args: &[&str]| parse_arguments(args.iter().map(OsString::from));
        assert!(parse(&["--open-workspace", "path"])?.is_none());
        let args = parse(&["--base-dir", "/some/home", "--import-connections", "-"])?
            .context("missing import")?;
        assert_eq!(args.input, Path::new("-"));
        assert_eq!(args.home.as_deref(), Some(Path::new("/some/home")));
        assert!(parse(&["--import-connections"]).is_err());
        assert!(parse(&["--import-connections", "-", "--token", TOKEN]).is_err());
        Ok(())
    }
}
