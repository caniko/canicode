use super::{common::*, plugin_hooks::HookMethod};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Predicate {
    Eq { path: String, value: serde_json::Value },
    In { path: String, values: Vec<serde_json::Value> },
    All { conditions: Vec<Predicate> },
    Any { conditions: Vec<Predicate> },
    Not { condition: Box<Predicate> },
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum RulePatch { Replace { path: String, value: serde_json::Value } }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum RuleEffect {
    Allow,
    Deny { code: String, reason: String },
    Rewrite { patch: Vec<RulePatch>, reason: String },
    Record { code: String, reason: String },
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct DeclarativeRule {
    pub id: Id,
    pub hook: HookMethod,
    pub when: Predicate,
    pub effect: RuleEffect,
}
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct RuleSet { pub schema_version: SchemaVersion, pub rules: Vec<DeclarativeRule> }
// The evaluator enforces depth, size, CPU and permitted-patch-path limits.
// Pack data never executes shell strings, mints grants, or bypasses core checks.
