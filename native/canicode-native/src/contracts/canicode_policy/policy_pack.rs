use super::{common::*, plugin_hooks::HookMethod};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use ts_rs::TS;

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct ConfigRefs { pub policy: String, pub capabilities: String, pub rates: String }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct PromptRefs {
    pub main: String,
    pub coordinator: String,
    pub leaf: String,
    pub reviewer: String,
    pub visual: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum PackImplementation { Declarative, Compiled { entry: String }, Stdio { entry: String } }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyPackManifest {
    pub schema_version: SchemaVersion,
    pub pack_id: String,
    pub pack_version: String,
    pub compatible_contract_version: SchemaVersion,
    pub config_refs: ConfigRefs,
    pub prompt_refs: PromptRefs,
    pub file_digests: BTreeMap<String, String>,
    pub required_hooks: Vec<HookMethod>,
    pub implementation: PackImplementation,
}
