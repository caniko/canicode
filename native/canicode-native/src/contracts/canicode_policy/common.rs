use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub type Id = String;

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS, PartialEq, Eq)]
pub enum SchemaVersion { #[serde(rename = "1.1")] V11 }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Role { Main, Coordinator, Leaf, Reviewer }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TierClass { Standard, Deferred, Accelerated }

/// A provider-neutral requested capability. Persistent is not a wire effort string.
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EffortLevel { Low, Medium, High, Xhigh, Max, Persistent }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorkerStatus { Completed, Blocked, Failed, Cancelled, Checkpointed }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct NonEmptyEvidenceRefs {
    pub first: EvidenceRef,
    #[serde(default)]
    pub rest: Vec<EvidenceRef>,
}
impl NonEmptyEvidenceRefs {
    pub fn all(&self) -> impl Iterator<Item = &EvidenceRef> { std::iter::once(&self.first).chain(self.rest.iter()) }
}

/// A checked scalar, so Passed cannot deserialize blank first/rest references.
#[derive(Clone, Debug, Serialize, JsonSchema, TS)]
#[serde(transparent)]
pub struct EvidenceRef(#[schemars(regex(pattern = r"\S"))] String);
impl EvidenceRef {
    pub fn as_str(&self) -> &str { &self.0 }
}
impl TryFrom<String> for EvidenceRef {
    type Error = &'static str;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        if value.trim().is_empty() { Err("blank evidence reference") } else { Ok(Self(value)) }
    }
}
impl<'de> Deserialize<'de> for EvidenceRef {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = String::deserialize(deserializer)?;
        Self::try_from(value).map_err(serde::de::Error::custom)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct ArtifactReference {
    pub artifact_id: Id,
    pub relative_path: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub complete: bool,
    pub producer_task_id: Id,
    pub revision_id: Option<Id>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct CommandSpec {
    pub executable: String,
    pub argv: Vec<String>,
    pub cwd: String,
    pub environment_refs: Vec<Id>,
    pub timeout_seconds: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct Blocker {
    pub code: String,
    pub summary: String,
    pub evidence_refs: Vec<Id>,
}
