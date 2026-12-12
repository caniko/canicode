use super::common::SchemaVersion;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "snake_case")]
pub enum ExpectedDecision { Allow, Deny }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct ExpectedCaseOutcome { pub decision: ExpectedDecision, pub code: String }

/// Test-only metadata; expected is never sent to the production engine.
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConformanceCase {
    pub schema_version: SchemaVersion,
    pub operation: String,
    pub state: serde_json::Value,
    pub input: serde_json::Value,
    pub expected: ExpectedCaseOutcome,
}
