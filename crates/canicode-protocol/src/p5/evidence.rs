use std::collections::BTreeSet;
use std::fmt;

use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::p5::preflight::{StrictTargetOptions, WireEffortLevel};
use crate::primitives::{
    CanonicalAbsPath, EnvironmentId, ExecutionRunId, IsoDateTime, PlanThreadId, PositiveInt,
    ProjectId, ProviderDriverKind, ProviderInstanceId, RelativeGrantPath, Sha256Hex,
    StrictNonEmptyString, StrictSingleLineId, ThreadId, has_js_edge_whitespace, serde_helpers,
};

pub const BINDING_VERSION_V1: u32 = 1;
pub const EVIDENCE_VERSION_V1: u32 = 1;
pub const INVOCATION_VERSION_V1: u32 = 1;
pub const TARGET_VERSION_V1: u32 = 1;
pub const SUPPLIED_ONLY_PROFILE_V1: &str = "supplied_only.v1";

/// Closed six-variant P5 execution outcome vocabulary.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionOutcome {
    DeniedPreflight,
    StartupFailed,
    ExecutionFailed,
    Cancelled,
    UnverifiedComplete,
    VerifiedComplete,
}

impl ExecutionOutcome {
    pub const ALL: [Self; 6] = [
        Self::DeniedPreflight,
        Self::StartupFailed,
        Self::ExecutionFailed,
        Self::Cancelled,
        Self::UnverifiedComplete,
        Self::VerifiedComplete,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DeniedPreflight => "denied_preflight",
            Self::StartupFailed => "startup_failed",
            Self::ExecutionFailed => "execution_failed",
            Self::Cancelled => "cancelled",
            Self::UnverifiedComplete => "unverified_complete",
            Self::VerifiedComplete => "verified_complete",
        }
    }

    pub const fn is_complete(self) -> bool {
        matches!(self, Self::UnverifiedComplete | Self::VerifiedComplete)
    }

    pub const fn is_verified(self) -> bool {
        matches!(self, Self::VerifiedComplete)
    }

    pub const fn is_failure(self) -> bool {
        matches!(
            self,
            Self::DeniedPreflight | Self::StartupFailed | Self::ExecutionFailed
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SuppliedOnlyProfileV1 {
    #[serde(rename = "supplied_only.v1")]
    V1,
}

/// Closed `binding_json` v1 union persisted on `canicode_execution_evidence.binding_json`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ExecutionBinding {
    Interactive,
    ScopedWrite {
        checkout: CanonicalAbsPath,
        identity: StrictSingleLineId,
        paths: Vec<RelativeGrantPath>,
    },
    CheckoutReadOnly {
        checkout: CanonicalAbsPath,
        identity: StrictSingleLineId,
    },
    SuppliedOnly {
        profile: SuppliedOnlyProfileV1,
        packet_sha256: Sha256Hex,
    },
}

impl ExecutionBinding {
    pub fn validate(&self) -> Result<(), &'static str> {
        if let Self::ScopedWrite { paths, .. } = self {
            if paths.is_empty() {
                return Err("scoped_write binding requires non-empty paths");
            }
            let mut seen = BTreeSet::new();
            for p in paths {
                if !seen.insert(p.as_str()) {
                    return Err("scoped_write binding paths must not contain duplicates");
                }
            }
        }
        Ok(())
    }

    pub fn supplied_packet_sha256(&self) -> Option<&Sha256Hex> {
        match self {
            Self::SuppliedOnly { packet_sha256, .. } => Some(packet_sha256),
            _ => None,
        }
    }
}

impl Serialize for ExecutionBinding {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.validate().map_err(serde::ser::Error::custom)?;
        match self {
            Self::Interactive => {
                #[derive(Serialize)]
                struct Wire {
                    version: u32,
                    kind: &'static str,
                }
                Wire {
                    version: BINDING_VERSION_V1,
                    kind: "interactive",
                }
                .serialize(serializer)
            }
            Self::ScopedWrite {
                checkout,
                identity,
                paths,
            } => {
                #[derive(Serialize)]
                #[serde(rename_all = "camelCase")]
                struct Wire<'a> {
                    version: u32,
                    kind: &'static str,
                    checkout: &'a CanonicalAbsPath,
                    identity: &'a StrictSingleLineId,
                    paths: &'a [RelativeGrantPath],
                }
                Wire {
                    version: BINDING_VERSION_V1,
                    kind: "scoped_write",
                    checkout,
                    identity,
                    paths,
                }
                .serialize(serializer)
            }
            Self::CheckoutReadOnly { checkout, identity } => {
                #[derive(Serialize)]
                #[serde(rename_all = "camelCase")]
                struct Wire<'a> {
                    version: u32,
                    kind: &'static str,
                    checkout: &'a CanonicalAbsPath,
                    identity: &'a StrictSingleLineId,
                }
                Wire {
                    version: BINDING_VERSION_V1,
                    kind: "checkout_read_only",
                    checkout,
                    identity,
                }
                .serialize(serializer)
            }
            Self::SuppliedOnly {
                profile,
                packet_sha256,
            } => {
                #[derive(Serialize)]
                #[serde(rename_all = "camelCase")]
                struct Wire<'a> {
                    version: u32,
                    kind: &'static str,
                    profile: SuppliedOnlyProfileV1,
                    packet_sha256: &'a Sha256Hex,
                }
                Wire {
                    version: BINDING_VERSION_V1,
                    kind: "supplied_only",
                    profile: *profile,
                    packet_sha256,
                }
                .serialize(serializer)
            }
        }
    }
}

impl<'de> Deserialize<'de> for ExecutionBinding {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct BindingVisitor;

        impl<'de> Visitor<'de> for BindingVisitor {
            type Value = ExecutionBinding;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a binding_json v1 object")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut version: Option<u32> = None;
                let mut kind: Option<String> = None;
                let mut checkout: Option<serde_json::Value> = None;
                let mut identity: Option<serde_json::Value> = None;
                let mut paths: Option<serde_json::Value> = None;
                let mut profile: Option<serde_json::Value> = None;
                let mut packet_sha256: Option<serde_json::Value> = None;

                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "version" => {
                            if version.is_some() {
                                return Err(de::Error::duplicate_field("version"));
                            }
                            version = Some(map.next_value()?);
                        }
                        "kind" => {
                            if kind.is_some() {
                                return Err(de::Error::duplicate_field("kind"));
                            }
                            kind = Some(map.next_value()?);
                        }
                        "checkout" => {
                            if checkout.is_some() {
                                return Err(de::Error::duplicate_field("checkout"));
                            }
                            checkout = Some(map.next_value()?);
                        }
                        "identity" => {
                            if identity.is_some() {
                                return Err(de::Error::duplicate_field("identity"));
                            }
                            identity = Some(map.next_value()?);
                        }
                        "paths" => {
                            if paths.is_some() {
                                return Err(de::Error::duplicate_field("paths"));
                            }
                            paths = Some(map.next_value()?);
                        }
                        "profile" => {
                            if profile.is_some() {
                                return Err(de::Error::duplicate_field("profile"));
                            }
                            profile = Some(map.next_value()?);
                        }
                        "packetSha256" => {
                            if packet_sha256.is_some() {
                                return Err(de::Error::duplicate_field("packetSha256"));
                            }
                            packet_sha256 = Some(map.next_value()?);
                        }
                        other => {
                            return Err(de::Error::custom(format!(
                                "unknown field `{other}` in binding_json v1"
                            )));
                        }
                    }
                }

                let version = version.ok_or_else(|| de::Error::missing_field("version"))?;
                if version != BINDING_VERSION_V1 {
                    return Err(de::Error::custom(format!(
                        "unsupported binding_json version {version}; expected 1"
                    )));
                }
                let kind = kind.ok_or_else(|| de::Error::missing_field("kind"))?;

                let binding = match kind.as_str() {
                    "interactive" => {
                        if checkout.is_some()
                            || identity.is_some()
                            || paths.is_some()
                            || profile.is_some()
                            || packet_sha256.is_some()
                        {
                            return Err(de::Error::custom(
                                "interactive binding forbids extra fields",
                            ));
                        }
                        ExecutionBinding::Interactive
                    }
                    "scoped_write" => {
                        if profile.is_some() || packet_sha256.is_some() {
                            return Err(de::Error::custom(
                                "scoped_write binding forbids profile/packetSha256",
                            ));
                        }
                        let checkout: CanonicalAbsPath = serde_json::from_value(
                            checkout.ok_or_else(|| de::Error::missing_field("checkout"))?,
                        )
                        .map_err(de::Error::custom)?;
                        let identity: StrictSingleLineId = serde_json::from_value(
                            identity.ok_or_else(|| de::Error::missing_field("identity"))?,
                        )
                        .map_err(de::Error::custom)?;
                        let paths: Vec<RelativeGrantPath> = serde_json::from_value(
                            paths.ok_or_else(|| de::Error::missing_field("paths"))?,
                        )
                        .map_err(de::Error::custom)?;
                        ExecutionBinding::ScopedWrite {
                            checkout,
                            identity,
                            paths,
                        }
                    }
                    "checkout_read_only" => {
                        if paths.is_some() || profile.is_some() || packet_sha256.is_some() {
                            return Err(de::Error::custom(
                                "checkout_read_only binding forbids paths/profile/packetSha256",
                            ));
                        }
                        let checkout: CanonicalAbsPath = serde_json::from_value(
                            checkout.ok_or_else(|| de::Error::missing_field("checkout"))?,
                        )
                        .map_err(de::Error::custom)?;
                        let identity: StrictSingleLineId = serde_json::from_value(
                            identity.ok_or_else(|| de::Error::missing_field("identity"))?,
                        )
                        .map_err(de::Error::custom)?;
                        ExecutionBinding::CheckoutReadOnly { checkout, identity }
                    }
                    "supplied_only" => {
                        if checkout.is_some() || identity.is_some() || paths.is_some() {
                            return Err(de::Error::custom(
                                "supplied_only binding forbids checkout/identity/paths",
                            ));
                        }
                        let profile: SuppliedOnlyProfileV1 = serde_json::from_value(
                            profile.ok_or_else(|| de::Error::missing_field("profile"))?,
                        )
                        .map_err(de::Error::custom)?;
                        let packet_sha256: Sha256Hex = serde_json::from_value(
                            packet_sha256
                                .ok_or_else(|| de::Error::missing_field("packetSha256"))?,
                        )
                        .map_err(de::Error::custom)?;
                        ExecutionBinding::SuppliedOnly {
                            profile,
                            packet_sha256,
                        }
                    }
                    other => {
                        return Err(de::Error::custom(format!(
                            "unknown binding_json kind '{other}'"
                        )));
                    }
                };
                binding.validate().map_err(de::Error::custom)?;
                Ok(binding)
            }
        }

        deserializer.deserialize_map(BindingVisitor)
    }
}

/// Canonical `run_node` scope ID encoder: compact JSON array `[run_id, plan_thread_id]`.
pub fn encode_run_node_scope_id(run_id: &str, plan_thread_id: &str) -> Result<String, &'static str> {
    if run_id.is_empty()
        || plan_thread_id.is_empty()
        || has_js_edge_whitespace(run_id)
        || has_js_edge_whitespace(plan_thread_id)
    {
        return Err("run_node scope ID requires two non-empty strings without edge whitespace");
    }
    serde_json::to_string(&(run_id, plan_thread_id))
        .map_err(|_| "failed to serialize run_node scope ID")
}

/// Canonical `run_node` scope ID decoder: requires exact compact JSON array of two non-empty strings.
pub fn decode_run_node_scope_id(raw: &str) -> Result<(String, String), &'static str> {
    let (run_id, plan_thread_id): (String, String) =
        serde_json::from_str(raw).map_err(|_| "run_node scope ID must be a 2-string JSON array")?;
    let canonical = encode_run_node_scope_id(&run_id, &plan_thread_id)?;
    if raw != canonical {
        return Err("run_node scope ID must use canonical compact JSON encoding");
    }
    Ok((run_id, plan_thread_id))
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct RunNodeScopeId {
    pub run_id: ExecutionRunId,
    pub plan_thread_id: PlanThreadId,
}

impl RunNodeScopeId {
    pub fn new(run_id: ExecutionRunId, plan_thread_id: PlanThreadId) -> Result<Self, &'static str> {
        encode_run_node_scope_id(run_id.as_str(), plan_thread_id.as_str())?;
        Ok(Self {
            run_id,
            plan_thread_id,
        })
    }

    pub fn encode_scope_id(&self) -> String {
        encode_run_node_scope_id(self.run_id.as_str(), self.plan_thread_id.as_str())
            .expect("validated RunNodeScopeId encodes")
    }

    pub fn decode_scope_id(raw: &str) -> Result<Self, &'static str> {
        let (run_id, plan_thread_id) = decode_run_node_scope_id(raw)?;
        let run_id = ExecutionRunId::new(run_id)?;
        let plan_thread_id = PlanThreadId::new(plan_thread_id)?;
        Ok(Self {
            run_id,
            plan_thread_id,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InvocationScopeKind {
    Thread,
    RunNode,
}

fn deserialize_strict_provider_instance_id<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<ProviderInstanceId, D::Error> {
    let raw = String::deserialize(deserializer)?;
    ProviderInstanceId::new_strict(raw).map_err(de::Error::custom)
}

fn deserialize_optional_strict_provider_instance_id<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<ProviderInstanceId>, D::Error> {
    deserialize_strict_provider_instance_id(deserializer).map(Some)
}

fn deserialize_optional_strict_driver_kind<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<ProviderDriverKind>, D::Error> {
    let raw = String::deserialize(deserializer)?;
    ProviderDriverKind::new_strict(raw)
        .map(Some)
        .map_err(de::Error::custom)
}

fn check_target_effort_consistency(
    effort: Option<WireEffortLevel>,
    options: Option<&StrictTargetOptions>,
) -> Result<(), &'static str> {
    if let Some(opts) = options {
        let opt_effort = opts.extract_effort()?;
        if let (Some(a), Some(b)) = (effort, opt_effort)
            && a != b
        {
            return Err("target.effort conflicts with effort in target.options");
        }
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestedTargetV1 {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_instance_id: Option<ProviderInstanceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver_kind: Option<ProviderDriverKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<StrictSingleLineId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<WireEffortLevel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<StrictTargetOptions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_id: Option<EnvironmentId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
}

impl<'de> Deserialize<'de> for RequestedTargetV1 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            version: u32,
            #[serde(default, deserialize_with = "deserialize_optional_strict_provider_instance_id")]
            provider_instance_id: Option<ProviderInstanceId>,
            #[serde(default, deserialize_with = "deserialize_optional_strict_driver_kind")]
            driver_kind: Option<ProviderDriverKind>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            model: Option<StrictSingleLineId>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            effort: Option<WireEffortLevel>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            options: Option<StrictTargetOptions>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            environment_id: Option<EnvironmentId>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            project_id: Option<ProjectId>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.version != TARGET_VERSION_V1 {
            return Err(de::Error::custom("RequestedTargetV1 requires version = 1"));
        }
        check_target_effort_consistency(raw.effort, raw.options.as_ref())
            .map_err(de::Error::custom)?;
        Ok(Self {
            version: raw.version,
            provider_instance_id: raw.provider_instance_id,
            driver_kind: raw.driver_kind,
            model: raw.model,
            effort: raw.effort,
            options: raw.options,
            environment_id: raw.environment_id,
            project_id: raw.project_id,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundTargetV1 {
    pub version: u32,
    pub provider_instance_id: ProviderInstanceId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver_kind: Option<ProviderDriverKind>,
    pub model: StrictSingleLineId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<WireEffortLevel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<StrictTargetOptions>,
}

impl<'de> Deserialize<'de> for BoundTargetV1 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            version: u32,
            #[serde(deserialize_with = "deserialize_strict_provider_instance_id")]
            provider_instance_id: ProviderInstanceId,
            #[serde(default, deserialize_with = "deserialize_optional_strict_driver_kind")]
            driver_kind: Option<ProviderDriverKind>,
            model: StrictSingleLineId,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            effort: Option<WireEffortLevel>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            options: Option<StrictTargetOptions>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.version != TARGET_VERSION_V1 {
            return Err(de::Error::custom("BoundTargetV1 requires version = 1"));
        }
        check_target_effort_consistency(raw.effort, raw.options.as_ref())
            .map_err(de::Error::custom)?;
        Ok(Self {
            version: raw.version,
            provider_instance_id: raw.provider_instance_id,
            driver_kind: raw.driver_kind,
            model: raw.model,
            effort: raw.effort,
            options: raw.options,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedTargetV1 {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_instance_id: Option<ProviderInstanceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver_kind: Option<ProviderDriverKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<StrictSingleLineId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<WireEffortLevel>,
}

impl<'de> Deserialize<'de> for ObservedTargetV1 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            version: u32,
            #[serde(default, deserialize_with = "deserialize_optional_strict_provider_instance_id")]
            provider_instance_id: Option<ProviderInstanceId>,
            #[serde(default, deserialize_with = "deserialize_optional_strict_driver_kind")]
            driver_kind: Option<ProviderDriverKind>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            model: Option<StrictSingleLineId>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            effort: Option<WireEffortLevel>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.version != TARGET_VERSION_V1 {
            return Err(de::Error::custom("ObservedTargetV1 requires version = 1"));
        }
        Ok(Self {
            version: raw.version,
            provider_instance_id: raw.provider_instance_id,
            driver_kind: raw.driver_kind,
            model: raw.model,
            effort: raw.effort,
        })
    }
}

/// Versioned invocation row (`canicode_invocations`, Migration 142).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanicodeInvocationRecord {
    pub invocation_id: StrictSingleLineId,
    pub version: u32,
    pub environment_id: EnvironmentId,
    pub project_id: ProjectId,
    pub scope_kind: InvocationScopeKind,
    pub scope_id: StrictSingleLineId,
    pub request_id: StrictSingleLineId,
    pub request_hash: Sha256Hex,
    pub requested_target: RequestedTargetV1,
    pub created_at: IsoDateTime,
}

impl<'de> Deserialize<'de> for CanicodeInvocationRecord {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            invocation_id: StrictSingleLineId,
            version: u32,
            environment_id: EnvironmentId,
            project_id: ProjectId,
            scope_kind: InvocationScopeKind,
            scope_id: StrictSingleLineId,
            request_id: StrictSingleLineId,
            request_hash: Sha256Hex,
            requested_target: RequestedTargetV1,
            created_at: IsoDateTime,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.version != INVOCATION_VERSION_V1 {
            return Err(de::Error::custom(
                "CanicodeInvocationRecord requires version = 1",
            ));
        }
        if raw.scope_kind == InvocationScopeKind::RunNode {
            RunNodeScopeId::decode_scope_id(raw.scope_id.as_str()).map_err(de::Error::custom)?;
        }
        Ok(Self {
            invocation_id: raw.invocation_id,
            version: raw.version,
            environment_id: raw.environment_id,
            project_id: raw.project_id,
            scope_kind: raw.scope_kind,
            scope_id: raw.scope_id,
            request_id: raw.request_id,
            request_hash: raw.request_hash,
            requested_target: raw.requested_target,
            created_at: raw.created_at,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionEvidenceState {
    Pending,
    Starting,
    Running,
    Terminal,
}

/// Versioned execution evidence row (`canicode_execution_evidence`, Migration 142).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionEvidenceRecord {
    pub invocation_id: StrictSingleLineId,
    pub attempt: PositiveInt,
    pub version: u32,
    pub run_id: Option<ExecutionRunId>,
    pub plan_thread_id: Option<PlanThreadId>,
    pub child_thread_id: Option<ThreadId>,
    pub binding: Option<ExecutionBinding>,
    pub bound_target: Option<BoundTargetV1>,
    pub observed_target: Option<ObservedTargetV1>,
    pub packet_sha256: Option<Sha256Hex>,
    pub state: ExecutionEvidenceState,
    pub outcome: Option<ExecutionOutcome>,
    pub reason: Option<StrictNonEmptyString>,
    pub created_at: IsoDateTime,
    pub updated_at: IsoDateTime,
    pub completed_at: Option<IsoDateTime>,
}

impl ExecutionEvidenceRecord {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.version != EVIDENCE_VERSION_V1 {
            return Err("ExecutionEvidenceRecord requires version = 1");
        }
        if self.run_id.is_none() != self.plan_thread_id.is_none() {
            return Err("runId and planThreadId must be either both null or both present");
        }
        if self.outcome.is_none() != self.completed_at.is_none() {
            return Err("outcome and completedAt must be either both null or both present");
        }
        if (self.state == ExecutionEvidenceState::Terminal) != self.outcome.is_some() {
            return Err("state == 'terminal' iff outcome is present");
        }
        if self.updated_at.utc_ms() < self.created_at.utc_ms() {
            return Err("ExecutionEvidenceRecord updatedAt cannot precede createdAt");
        }
        if let Some(completed) = &self.completed_at
            && completed.utc_ms() < self.created_at.utc_ms()
        {
            return Err("ExecutionEvidenceRecord completedAt cannot precede createdAt");
        }
        if self.outcome == Some(ExecutionOutcome::DeniedPreflight)
            && (self.child_thread_id.is_some() || self.packet_sha256.is_some())
        {
            return Err("denied_preflight evidence must have null childThreadId and null packetSha256");
        }
        if let Some(binding) = &self.binding {
            binding.validate()?;
            match binding.supplied_packet_sha256() {
                Some(expected_sha) => {
                    if self.packet_sha256.as_ref() != Some(expected_sha) {
                        return Err(
                            "supplied_only binding requires packetSha256 matching binding.packetSha256",
                        );
                    }
                }
                None => {
                    if self.packet_sha256.is_some() {
                        return Err("non-supplied_only binding must have null packetSha256");
                    }
                }
            }
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for ExecutionEvidenceRecord {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            invocation_id: StrictSingleLineId,
            attempt: PositiveInt,
            version: u32,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            run_id: Option<ExecutionRunId>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            plan_thread_id: Option<PlanThreadId>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            child_thread_id: Option<ThreadId>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            binding: Option<ExecutionBinding>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            bound_target: Option<BoundTargetV1>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            observed_target: Option<ObservedTargetV1>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            packet_sha256: Option<Sha256Hex>,
            state: ExecutionEvidenceState,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            outcome: Option<ExecutionOutcome>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            reason: Option<StrictNonEmptyString>,
            created_at: IsoDateTime,
            updated_at: IsoDateTime,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            completed_at: Option<IsoDateTime>,
        }
        let raw = Raw::deserialize(deserializer)?;
        let record = Self {
            invocation_id: raw.invocation_id,
            attempt: raw.attempt,
            version: raw.version,
            run_id: raw.run_id,
            plan_thread_id: raw.plan_thread_id,
            child_thread_id: raw.child_thread_id,
            binding: raw.binding,
            bound_target: raw.bound_target,
            observed_target: raw.observed_target,
            packet_sha256: raw.packet_sha256,
            state: raw.state,
            outcome: raw.outcome,
            reason: raw.reason,
            created_at: raw.created_at,
            updated_at: raw.updated_at,
            completed_at: raw.completed_at,
        };
        record.validate().map_err(de::Error::custom)?;
        Ok(record)
    }
}
