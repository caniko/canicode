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
    fs::File,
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
                !(target.connection_id.starts_with("learned:")
                    && target.connection_id.contains('@')),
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
        let file = private_file(path, false)?.context("Missing import input")?;
        decode(BufReader::new(file))?
    };
    document.validate()?;
    Ok(document)
}

/// Headless: run before desktop initialization, passing args_os().skip(1).
pub fn run(args: impl IntoIterator<Item = OsString>) -> Result<bool> {
    let Some(args) = parse_arguments(args)? else {
        return Ok(false);
    };
    let document = read_input(&args.input, std::io::stdin().lock())?;
    let home = crate::lifecycle::home_with_override(args.home)?;
    let mut summary = import(&home, document)?;
    summary.notified_running_app = (summary.imported > 0 || summary.updated > 0)
        && crate::lifecycle::notify_connection_reload(&home);
    let mut stdout = std::io::stdout().lock();
    serde_json::to_writer(&mut stdout, &summary)?;
    writeln!(stdout)?;
    Ok(true)
}

use rustix::fs::{Mode, OFlags, openat};
use std::os::unix::fs::MetadataExt;

// Pin each component. Checking symlink_metadata and subsequently opening the path
// would allow a substitution between the two operations.
pub(crate) fn parent(path: &Path) -> Result<File> {
    let absolute = std::path::absolute(path)?;
    // Darwin spells the system temporary roots /tmp and /var via /private.
    #[cfg(target_os = "macos")]
    let absolute = if absolute.starts_with("/tmp") || absolute.starts_with("/var") {
        Path::new("/private").join(absolute.strip_prefix("/")?)
    } else {
        absolute
    };
    let mut dir = File::open("/")?;
    for component in absolute.parent().context("Missing parent")?.components() {
        use std::path::Component;
        let name = match component {
            Component::RootDir | Component::CurDir => continue,
            Component::Normal(name) => name,
            _ => bail!("Invalid private file path"),
        };
        dir = openat(
            &dir,
            name,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )?
        .into();
    }
    Ok(dir)
}

fn owner(meta: &std::fs::Metadata) -> bool {
    meta.uid() == nix::unistd::geteuid().as_raw()
}

pub(crate) fn check_private(meta: &std::fs::Metadata) -> Result<()> {
    ensure!(
        meta.is_file() && owner(meta) && meta.nlink() == 1 && meta.mode() & 0o077 == 0,
        "Expected a private regular file owned by the current user"
    );
    Ok(())
}

pub(crate) fn private_file(path: &Path, create: bool) -> Result<Option<File>> {
    let dir = parent(path)?;
    let flags = if create {
        let meta = dir.metadata()?;
        ensure!(
            owner(&meta) && meta.mode() & 0o022 == 0,
            "Unsafe private file directory"
        );
        OFlags::RDWR | OFlags::CREATE
    } else {
        OFlags::RDONLY
    };
    let file: File = match openat(
        &dir,
        path.file_name().context("Missing file name")?,
        flags | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::from_bits_truncate(0o600),
    ) {
        Ok(fd) => fd.into(),
        Err(rustix::io::Errno::NOENT) if !create => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    check_private(&file.metadata()?)?;
    Ok(Some(file))
}

pub(crate) fn lock(path: &Path) -> Result<File> {
    let file = private_file(path, true)?.context("Missing lock file")?;
    file.lock()?;
    Ok(file)
}

pub(crate) fn write_json(path: &Path, value: &impl Serialize) -> Result<()> {
    use rustix::fs::{AtFlags, renameat, unlinkat};
    let dir = parent(path)?;
    let meta = dir.metadata()?;
    ensure!(
        owner(&meta) && meta.mode() & 0o022 == 0,
        "Unsafe private file directory"
    );
    let name = path.file_name().context("Missing file name")?;
    let temp = format!(".canicode-{}", uuid::Uuid::new_v4());
    let mut file: File = openat(
        &dir,
        temp.as_str(),
        OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC,
        Mode::from_bits_truncate(0o600),
    )?
    .into();
    let result = (|| -> Result<()> {
        let mut writer = std::io::BufWriter::new(&mut file);
        serde_json::to_writer(&mut writer, value)?;
        writer.flush()?;
        drop(writer);
        file.sync_all()?;
        private_file(path, false)?;
        renameat(&dir, temp.as_str(), &dir, name)?;
        dir.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = unlinkat(dir, temp.as_str(), AtFlags::empty());
    }
    result
}

fn valid_text(value: &Value) -> bool {
    value.as_str().is_some_and(nonempty_trimmed)
}
fn endpoints(row: &Value) -> bool {
    row["httpBaseUrl"]
        .as_str()
        .and_then(|s| parse_base_url(s, &["http", "https"]))
        .is_some()
        && row["wsBaseUrl"]
            .as_str()
            .and_then(|s| parse_base_url(s, &["ws", "wss"]))
            .is_some()
}

fn validate_catalog(doc: &Value) -> Result<()> {
    ensure!(
        doc["schemaVersion"] == 1,
        "Unsupported connection catalog version"
    );
    let rows = |name: &str| doc[name].as_array().context("Invalid catalog array");
    let mut ids = HashMap::new();
    for row in rows("targets")? {
        ensure!(
            valid_text(&row["environmentId"]) && row["label"].is_string(),
            "Invalid target"
        );
        let kind = match row["_tag"].as_str() {
            Some("RelayConnectionTarget") => continue,
            Some("BearerConnectionTarget") => "BearerConnectionProfile",
            Some("SshConnectionTarget") => "SshConnectionProfile",
            _ => bail!("Invalid target type"),
        };
        let id = row["connectionId"].as_str().context("Missing target ID")?;
        ensure!(
            nonempty_trimmed(id) && ids.insert(id, (kind, &row["environmentId"])).is_none(),
            "Invalid or duplicate target ID"
        );
    }
    let mut seen = HashSet::new();
    for row in rows("profiles")? {
        let id = row["connectionId"].as_str().context("Missing profile ID")?;
        ensure!(
            nonempty_trimmed(id)
                && seen.insert(id)
                && valid_text(&row["environmentId"])
                && row["label"].is_string(),
            "Invalid profile"
        );
        if let Some((kind, env)) = ids.get(id) {
            ensure!(
                row["_tag"] == *kind && row["environmentId"] == **env,
                "Conflicting profile"
            );
        }
        match row["_tag"].as_str() {
            Some("BearerConnectionProfile") => ensure!(
                endpoints(row)
                    && row.get("authorization").is_none_or(|v| v == "t3-connect")
                    && row.get("learned").is_none_or(|v| v == true)
                    && row.get("network").is_none_or(|v| matches!(
                        v.as_str(),
                        Some("wireguard" | "tailscale" | "vpn")
                    )),
                "Invalid bearer profile"
            ),
            Some("SshConnectionProfile") => {
                let target = &row["target"];
                ensure!(
                    target["alias"].is_string()
                        && valid_text(&target["hostname"])
                        && target
                            .get("username")
                            .is_some_and(|v| v.is_null() || v.is_string())
                        && target
                            .get("port")
                            .is_some_and(|v| v.is_null() || v.is_number()),
                    "Invalid SSH profile"
                );
            }
            _ => bail!("Invalid profile type"),
        }
    }
    seen.clear();
    for row in rows("credentials")? {
        let id = row["connectionId"]
            .as_str()
            .context("Missing credential ID")?;
        ensure!(
            nonempty_trimmed(id) && seen.insert(id),
            "Invalid or duplicate credential ID"
        );
        let credential = &row["credential"];
        match credential["_tag"].as_str() {
            Some("BearerConnectionCredential") => ensure!(
                credential["token"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic())),
                "Invalid bearer credential"
            ),
            Some("DpopConnectionCredential") => ensure!(
                valid_text(&credential["accessToken"])
                    && credential["expiresAtEpochMs"].is_number(),
                "Invalid DPoP credential"
            ),
            _ => bail!("Invalid credential type"),
        }
    }
    for row in rows("remoteDpopTokens")? {
        ensure!(
            ["environmentId", "accessToken", "dpopThumbprint"]
                .iter()
                .all(|field| valid_text(&row[field]))
                && row["label"].is_string()
                && row["expiresAtEpochMs"].is_number()
                && endpoints(&row["endpoint"])
                && matches!(
                    row["endpoint"]["providerKind"].as_str(),
                    Some("manual" | "cloudflare_tunnel" | "t3_relay")
                )
                && row.get("accountId").is_none_or(Value::is_string),
            "Invalid remote credential"
        );
    }
    if doc.get("disabledEnvironmentIds").is_some() {
        ensure!(
            rows("disabledEnvironmentIds")?.iter().all(valid_text),
            "Invalid disabled environments"
        );
    }
    if doc.get("githubRoutingPermissions").is_some() {
        ensure!(
            rows("githubRoutingPermissions")?
                .iter()
                .all(|r| valid_text(&r["environmentId"])
                    && valid_text(&r["connectionKey"])
                    && matches!(
                        r["permission"].as_str(),
                        Some("off" | "read" | "read-write")
                    )),
            "Invalid routing permission"
        );
    }
    Ok(())
}

// serde_json::Value normally discards earlier duplicate fields. This would let
// validation see different data than a cached byte stream or a catalog writer.
pub(crate) struct UniqueJson(pub Value);

impl<'de> Deserialize<'de> for UniqueJson {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        struct Unique;
        impl<'de> Visitor<'de> for Unique {
            type Value = UniqueJson;
            fn expecting(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                out.write_str("JSON without duplicate keys")
            }
            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<UniqueJson, M::Error> {
                let mut fields = serde_json::Map::new();
                while let Some((key, value)) = map.next_entry::<String, UniqueJson>()? {
                    if fields.insert(key, value.0).is_some() {
                        return Err(serde::de::Error::custom("Duplicate JSON field"));
                    }
                }
                Ok(UniqueJson(Value::Object(fields)))
            }
            fn visit_seq<S: serde::de::SeqAccess<'de>>(
                self,
                mut seq: S,
            ) -> Result<UniqueJson, S::Error> {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element::<UniqueJson>()? {
                    items.push(item.0);
                }
                Ok(UniqueJson(Value::Array(items)))
            }
            fn visit_unit<E>(self) -> Result<UniqueJson, E> {
                Ok(UniqueJson(Value::Null))
            }
            fn visit_bool<E>(self, value: bool) -> Result<UniqueJson, E> {
                Ok(UniqueJson(value.into()))
            }
            fn visit_i64<E>(self, value: i64) -> Result<UniqueJson, E> {
                Ok(UniqueJson(value.into()))
            }
            fn visit_u64<E>(self, value: u64) -> Result<UniqueJson, E> {
                Ok(UniqueJson(value.into()))
            }
            fn visit_f64<E>(self, value: f64) -> Result<UniqueJson, E> {
                Ok(UniqueJson(value.into()))
            }
            fn visit_str<E>(self, value: &str) -> Result<UniqueJson, E> {
                Ok(UniqueJson(value.into()))
            }
        }
        input.deserialize_any(Unique)
    }
}

pub fn read(home: &Path) -> Result<Option<Value>> {
    let Some(file) = private_file(&home.join(CATALOG_FILE), false)? else {
        return Ok(None);
    };
    let value = match serde_json::from_reader::<_, UniqueJson>(BufReader::new(file))
        .context("Malformed connection catalog")?
        .0
    {
        Value::String(raw) => {
            serde_json::from_str::<UniqueJson>(&raw)
                .context("Malformed legacy connection catalog")?
                .0
        }
        value => value,
    };
    validate_catalog(&value)?;
    Ok(Some(value))
}

#[derive(Debug)]
pub struct StaleCatalogRevision;

impl std::fmt::Display for StaleCatalogRevision {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Connection catalog changed on disk; retry the operation")
    }
}

impl std::error::Error for StaleCatalogRevision {}

/// The snapshot, including credentials, is the v1 compare-and-swap revision.
pub fn replace(home: &Path, expected: Option<&Value>, value: &Value) -> Result<()> {
    validate_catalog(value)?;
    let _guard = lock(&home.join(LOCK_FILE))?;
    let current = read(home)?;
    if current.as_ref() != expected {
        bail!(StaleCatalogRevision);
    }
    if current.as_ref() != Some(value) {
        write_json(&home.join(CATALOG_FILE), value)?;
    }
    Ok(())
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
    let _guard = lock(&home.join(LOCK_FILE))?;
    let mut catalog = read(home)?.unwrap_or_else(|| {
        json!({
            "schemaVersion": 1, "targets": [], "profiles": [], "credentials": [],
            "remoteDpopTokens": [], "disabledEnvironmentIds": []
        })
    });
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
    if summary.imported > 0 || summary.updated > 0 {
        validate_catalog(&catalog)?;
        write_json(&home.join(CATALOG_FILE), &catalog)?;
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
    fn rejects_positional_arrays_at_every_object_boundary() -> Result<()> {
        let valid = fixture("bearer:atlas", "atlas", TOKEN);
        let positional = json!([
            1,
            valid["targets"],
            valid["profiles"],
            valid["credentials"],
            [],
            []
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
                    "BearerConnectionProfile",
                    "bearer:atlas",
                    "atlas",
                    "Fleet",
                    "https://fleet.example/",
                    "wss://fleet.example/"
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

    #[test]
    fn stale_snapshot_cannot_undo_renewal_or_retarget_a_token() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let mut saved = fixture("id", "env", TOKEN);
        saved["profiles"][0]["future"] = json!(1);
        saved["profiles"][0]["wsBaseUrl"] = json!("wss://other.example/");
        let mut renewal = fixture("id", "env", RENEWED);
        renewal["credentialsOnly"] = json!(true);
        assert!(import_fixture(home, &renewal).is_err());
        assert!(read(home)?.is_none());
        replace(home, None, &saved)?;
        assert!(import_fixture(home, &renewal).is_err());
        assert_eq!(read(home)?.as_ref(), Some(&saved));
        renewal["profiles"][0]["wsBaseUrl"] = saved["profiles"][0]["wsBaseUrl"].clone();
        assert_eq!(import_fixture(home, &renewal)?.updated, 1);
        assert!(
            replace(home, Some(&saved), &saved)
                .unwrap_err()
                .is::<StaleCatalogRevision>()
        );
        assert_eq!(import_fixture(home, &renewal)?.unchanged, 1);
        saved["credentials"][0]["credential"]["token"] = json!(RENEWED);
        assert_eq!(read(home)?, Some(saved));
        Ok(())
    }

    #[test]
    fn rejects_symlinks_permissions_and_malformed_state_without_rewrite() -> Result<()> {
        use std::fs;
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = tempfile::tempdir()?;
        let home = dir.path();
        let value = fixture("id", "env", TOKEN);
        let path = home.join(CATALOG_FILE);
        let original = home.join("original");
        write_json(&original, &value)?;
        assert!(read_input(&original, std::io::empty()).is_ok());
        symlink(&original, &path)?;
        assert!(read_input(&path, std::io::empty()).is_err());
        assert!(import_fixture(home, &value).is_err());
        assert!(path.is_symlink());
        fs::remove_file(&path)?;
        fs::rename(&original, &path)?;
        let bytes = fs::read(&path)?;
        for bit in [0o040, 0o020, 0o010, 0o004, 0o002, 0o001] {
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600 | bit))?;
            assert!(read_input(&path, std::io::empty()).is_err());
            assert!(read(home).is_err());
            assert!(import_fixture(home, &value).is_err());
            assert_eq!(fs::read(&path)?, bytes);
            assert_eq!(fs::metadata(&path)?.mode() & 0o077, bit);
        }
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        for bad in [
            "{",
            r#"{"schemaVersion":1}"#,
            r#"{"schemaVersion":2,"schemaVersion":1,"targets":[],"profiles":[],"credentials":[],"remoteDpopTokens":[]}"#,
            r#"{"schemaVersion":1,"targets":[{}],"profiles":[],"credentials":[],"remoteDpopTokens":[]}"#,
        ] {
            fs::write(&path, bad)?;
            assert!(replace(home, None, &value).is_err());
            assert!(import_fixture(home, &value).is_err());
            assert_eq!(fs::read_to_string(&path)?, bad);
        }
        fs::remove_file(home.join(LOCK_FILE))?;
        symlink(&path, home.join(LOCK_FILE))?;
        assert!(lock(&home.join(LOCK_FILE)).is_err());
        Ok(())
    }
}
