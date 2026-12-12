use super::common::*;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Exact decimal integer string, interpreted in micro-USD by the money adapter.
#[derive(Clone, Debug, Serialize, JsonSchema, TS)]
#[serde(transparent)]
pub struct UsdMicros(#[schemars(regex(pattern = r"^(0|[1-9][0-9]{0,17}|[1-8][0-9]{18}|9[0-1][0-9]{17}|92[0-1][0-9]{16}|922[0-2][0-9]{15}|9223[0-2][0-9]{14}|92233[0-6][0-9]{13}|922337[0-1][0-9]{12}|92233720[0-2][0-9]{10}|922337203[0-5][0-9]{9}|9223372036[0-7][0-9]{8}|92233720368[0-4][0-9]{7}|922337203685[0-3][0-9]{6}|9223372036854[0-6][0-9]{5}|92233720368547[0-6][0-9]{4}|922337203685477[0-4][0-9]{3}|9223372036854775[0-7][0-9]{2}|922337203685477580[0-6]|9223372036854775807)$(?![\s\S])"))] String);
impl UsdMicros {
    pub fn as_str(&self) -> &str { &self.0 }
    pub fn value(&self) -> u64 { self.0.parse().expect("checked amount invariant") }
}
impl TryFrom<String> for UsdMicros {
    type Error = &'static str;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        if value.is_empty() || (value.len() > 1 && value.starts_with('0'))
            || !value.bytes().all(|c| c.is_ascii_digit()) { return Err("invalid unsigned decimal amount"); }
        let n: u64 = value.parse().map_err(|_| "amount overflow")?;
        if n > i64::MAX as u64 { return Err("amount exceeds storage range"); }
        Ok(Self(value))
    }
}
impl<'de> Deserialize<'de> for UsdMicros {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = String::deserialize(deserializer)?;
        Self::try_from(value).map_err(serde::de::Error::custom)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum CostEstimate {
    Unknown { reason: String },
    BilledActual { amount_usd_micros: UsdMicros, receipt_ref: Id },
    ComputedFromUsage { amount_usd_micros: UsdMicros, rate_card_ref: Id },
    Estimated { amount_usd_micros: UsdMicros, basis_ref: Id },
}
// Unknown has no amount field. Consumers must match the enum, never unwrap_or(0).

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct UsageTelemetry {
    pub input_tokens: Option<u64>,
    pub cached_input_tokens: Option<u64>,
    pub cache_write_input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub reasoning_output_tokens: Option<u64>,
    pub active_ms: Option<u64>,
    pub queue_ms: Option<u64>,
    pub missing_reasons: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema, TS)]
#[serde(deny_unknown_fields)]
pub struct UsageRecord {
    pub schema_version: SchemaVersion,
    pub provider_request_id: Id,
    pub route_instance_id: Id,
    pub task_id: Id,
    pub objective_id: Id,
    pub route_id: Id,
    pub effort: EffortLevel,
    pub tier_class: TierClass,
    pub telemetry: Option<UsageTelemetry>,
    pub cost: CostEstimate,
}
