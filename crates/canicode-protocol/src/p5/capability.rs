use std::fmt;

use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::primitives::{StrictNonEmptyString, StrictSingleLineId, serde_helpers};

pub const CAPABILITY_DECISION_VERSION_V1: u32 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CapabilityExposure {
    Exposed,
    Hidden,
    Disabled,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CapabilityEligibility {
    Eligible,
    Ineligible,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CapabilityReadiness {
    Ready,
    Blocked,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CapabilityFreshness {
    Fresh,
    Stale,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CapabilityDecisionScope {
    Live,
    Predicted,
}

/// Authoritative P5 `CapabilityDecision` v1 contract.
///
/// Decoding a payload with an absent `version` degrades fail-closed to `readiness = Unknown`
/// (`version = None`). Decoding a payload with `version = 1` enforces a closed schema
/// (`deny_unknown_fields`) and fail-closed readiness invariants.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CapabilityDecision {
    pub version: Option<u32>,
    pub operation: StrictSingleLineId,
    pub exposure: CapabilityExposure,
    pub eligibility: CapabilityEligibility,
    pub readiness: CapabilityReadiness,
    pub reason: Option<StrictNonEmptyString>,
    pub next_action: Option<StrictNonEmptyString>,
    pub freshness: CapabilityFreshness,
    pub scope: CapabilityDecisionScope,
}

impl CapabilityDecision {
    pub fn is_ready(&self) -> bool {
        self.version == Some(CAPABILITY_DECISION_VERSION_V1)
            && self.readiness == CapabilityReadiness::Ready
            && self.exposure == CapabilityExposure::Exposed
            && self.eligibility == CapabilityEligibility::Eligible
            && self.freshness == CapabilityFreshness::Fresh
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        match self.version {
            None => {
                if self.readiness != CapabilityReadiness::Unknown {
                    return Err("unversioned CapabilityDecision must have readiness = 'unknown'");
                }
            }
            Some(CAPABILITY_DECISION_VERSION_V1) => {
                if self.readiness == CapabilityReadiness::Ready
                    && (self.exposure != CapabilityExposure::Exposed
                        || self.eligibility != CapabilityEligibility::Eligible
                        || self.freshness != CapabilityFreshness::Fresh)
                {
                    return Err(
                        "CapabilityDecision with readiness = 'ready' requires exposure = 'exposed', eligibility = 'eligible', and freshness = 'fresh'",
                    );
                }
            }
            Some(_) => return Err("unsupported CapabilityDecision version; expected 1"),
        }
        Ok(())
    }
}

impl Serialize for CapabilityDecision {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.validate().map_err(serde::ser::Error::custom)?;
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Wire<'a> {
            #[serde(skip_serializing_if = "Option::is_none")]
            version: Option<u32>,
            operation: &'a StrictSingleLineId,
            exposure: CapabilityExposure,
            eligibility: CapabilityEligibility,
            readiness: CapabilityReadiness,
            #[serde(skip_serializing_if = "Option::is_none")]
            reason: &'a Option<StrictNonEmptyString>,
            #[serde(skip_serializing_if = "Option::is_none")]
            next_action: &'a Option<StrictNonEmptyString>,
            freshness: CapabilityFreshness,
            scope: CapabilityDecisionScope,
        }
        Wire {
            version: self.version,
            operation: &self.operation,
            exposure: self.exposure,
            eligibility: self.eligibility,
            readiness: self.readiness,
            reason: &self.reason,
            next_action: &self.next_action,
            freshness: self.freshness,
            scope: self.scope,
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for CapabilityDecision {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct DecisionVisitor;

        impl<'de> Visitor<'de> for DecisionVisitor {
            type Value = CapabilityDecision;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a CapabilityDecision JSON object")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut version_val: Option<serde_json::Value> = None;
                let mut operation_val: Option<serde_json::Value> = None;
                let mut exposure_val: Option<serde_json::Value> = None;
                let mut eligibility_val: Option<serde_json::Value> = None;
                let mut readiness_val: Option<serde_json::Value> = None;
                let mut reason_val: Option<serde_json::Value> = None;
                let mut next_action_val: Option<serde_json::Value> = None;
                let mut freshness_val: Option<serde_json::Value> = None;
                let mut scope_val: Option<serde_json::Value> = None;
                let mut unknown_keys: Vec<String> = Vec::new();

                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "version" => {
                            if version_val.is_some() {
                                return Err(de::Error::duplicate_field("version"));
                            }
                            version_val = Some(map.next_value()?);
                        }
                        "operation" => {
                            if operation_val.is_some() {
                                return Err(de::Error::duplicate_field("operation"));
                            }
                            operation_val = Some(map.next_value()?);
                        }
                        "exposure" => {
                            if exposure_val.is_some() {
                                return Err(de::Error::duplicate_field("exposure"));
                            }
                            exposure_val = Some(map.next_value()?);
                        }
                        "eligibility" => {
                            if eligibility_val.is_some() {
                                return Err(de::Error::duplicate_field("eligibility"));
                            }
                            eligibility_val = Some(map.next_value()?);
                        }
                        "readiness" => {
                            if readiness_val.is_some() {
                                return Err(de::Error::duplicate_field("readiness"));
                            }
                            readiness_val = Some(map.next_value()?);
                        }
                        "reason" => {
                            if reason_val.is_some() {
                                return Err(de::Error::duplicate_field("reason"));
                            }
                            reason_val = Some(map.next_value()?);
                        }
                        "nextAction" => {
                            if next_action_val.is_some() {
                                return Err(de::Error::duplicate_field("nextAction"));
                            }
                            next_action_val = Some(map.next_value()?);
                        }
                        "freshness" => {
                            if freshness_val.is_some() {
                                return Err(de::Error::duplicate_field("freshness"));
                            }
                            freshness_val = Some(map.next_value()?);
                        }
                        "scope" => {
                            if scope_val.is_some() {
                                return Err(de::Error::duplicate_field("scope"));
                            }
                            scope_val = Some(map.next_value()?);
                        }
                        other => {
                            unknown_keys.push(other.to_owned());
                            let _ = map.next_value::<de::IgnoredAny>()?;
                        }
                    }
                }

                // Absent version degrades fail-closed to `readiness = unknown` regardless of payload claims.
                let Some(ver_raw) = version_val else {
                    let operation = operation_val
                        .and_then(|v| serde_json::from_value::<StrictSingleLineId>(v).ok())
                        .unwrap_or_else(|| {
                            StrictSingleLineId::new("unknown").expect("valid fallback operation")
                        });
                    let exposure = exposure_val
                        .and_then(|v| serde_json::from_value::<CapabilityExposure>(v).ok())
                        .unwrap_or(CapabilityExposure::Unknown);
                    let eligibility = eligibility_val
                        .and_then(|v| serde_json::from_value::<CapabilityEligibility>(v).ok())
                        .unwrap_or(CapabilityEligibility::Unknown);
                    let freshness = freshness_val
                        .and_then(|v| serde_json::from_value::<CapabilityFreshness>(v).ok())
                        .unwrap_or(CapabilityFreshness::Unknown);
                    let scope = scope_val
                        .and_then(|v| serde_json::from_value::<CapabilityDecisionScope>(v).ok())
                        .unwrap_or(CapabilityDecisionScope::Predicted);
                    let reason = reason_val
                        .and_then(|v| serde_json::from_value::<StrictNonEmptyString>(v).ok());
                    let next_action = next_action_val
                        .and_then(|v| serde_json::from_value::<StrictNonEmptyString>(v).ok());
                    return Ok(CapabilityDecision {
                        version: None,
                        operation,
                        exposure,
                        eligibility,
                        readiness: CapabilityReadiness::Unknown,
                        reason,
                        next_action,
                        freshness,
                        scope,
                    });
                };

                let version: u32 = serde_json::from_value(ver_raw)
                    .map_err(|_| de::Error::custom("CapabilityDecision version must be integer 1"))?;
                if version != CAPABILITY_DECISION_VERSION_V1 {
                    return Err(de::Error::custom(format!(
                        "unsupported CapabilityDecision version {version}; expected 1"
                    )));
                }
                if let Some(unknown) = unknown_keys.first() {
                    return Err(de::Error::custom(format!(
                        "unknown field `{unknown}` in CapabilityDecision v1"
                    )));
                }

                let operation: StrictSingleLineId = serde_json::from_value(
                    operation_val.ok_or_else(|| de::Error::missing_field("operation"))?,
                )
                .map_err(de::Error::custom)?;
                let exposure: CapabilityExposure = serde_json::from_value(
                    exposure_val.ok_or_else(|| de::Error::missing_field("exposure"))?,
                )
                .map_err(de::Error::custom)?;
                let eligibility: CapabilityEligibility = serde_json::from_value(
                    eligibility_val.ok_or_else(|| de::Error::missing_field("eligibility"))?,
                )
                .map_err(de::Error::custom)?;
                let readiness: CapabilityReadiness = serde_json::from_value(
                    readiness_val.ok_or_else(|| de::Error::missing_field("readiness"))?,
                )
                .map_err(de::Error::custom)?;
                let reason = match reason_val {
                    None => None,
                    Some(v) => Some(
                        serde_json::from_value::<StrictNonEmptyString>(v)
                            .map_err(de::Error::custom)?,
                    ),
                };
                let next_action = match next_action_val {
                    None => None,
                    Some(v) => Some(
                        serde_json::from_value::<StrictNonEmptyString>(v)
                            .map_err(de::Error::custom)?,
                    ),
                };
                let freshness: CapabilityFreshness = serde_json::from_value(
                    freshness_val.ok_or_else(|| de::Error::missing_field("freshness"))?,
                )
                .map_err(de::Error::custom)?;
                let scope: CapabilityDecisionScope = serde_json::from_value(
                    scope_val.ok_or_else(|| de::Error::missing_field("scope"))?,
                )
                .map_err(de::Error::custom)?;

                let decision = CapabilityDecision {
                    version: Some(version),
                    operation,
                    exposure,
                    eligibility,
                    readiness,
                    reason,
                    next_action,
                    freshness,
                    scope,
                };
                decision.validate().map_err(de::Error::custom)?;
                Ok(decision)
            }
        }

        deserializer.deserialize_map(DecisionVisitor)
    }
}

/// Closed evaluation request for `p5.contract.CapabilityDecision`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyCapabilityEvaluationRequest {
    pub operation: StrictSingleLineId,
    pub scope: CapabilityDecisionScope,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub environment_id: Option<StrictSingleLineId>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub project_id: Option<StrictSingleLineId>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub provider_instance_id: Option<StrictSingleLineId>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "serde_helpers::optional_non_null")]
    pub model: Option<StrictSingleLineId>,
}

/// Tagged error for P5 capability/policy evaluation (`_tag: "PolicyEvaluationError"`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "_tag", deny_unknown_fields)]
pub enum PolicyEvaluationError {
    #[serde(rename = "PolicyEvaluationError", rename_all = "camelCase")]
    PolicyEvaluationError {
        code: StrictSingleLineId,
        message: StrictNonEmptyString,
    },
}
