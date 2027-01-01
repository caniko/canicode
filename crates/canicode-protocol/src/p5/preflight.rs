use std::collections::BTreeSet;
use std::fmt;

use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};

use crate::primitives::{
    CanonicalAbsPath, ProviderDriverKind, ProviderInstanceId, ProviderInteractionMode,
    RelativeGrantPath, RuntimeMode, StrictNonEmptyString, StrictSingleLineId,
    has_js_edge_whitespace, serde_helpers,
};

pub const P5_PREFLIGHT_HTTP_PATH: &str = "/api/p5/preflight";
pub const SUPPLIED_ONLY_MAX_TASK_CHARS: usize = 120_000;
pub const SUPPLIED_ONLY_MAX_CLIENT_REQUEST_ID_CHARS: usize = 256;
pub const SUPPLIED_ONLY_MAX_TITLE_CHARS: usize = 512;
pub const DELEGATION_WAIT_MAX_TIMEOUT_MS: u64 = 45_000;

/// Closed wire effort levels. `persistent` is intentionally excluded (not a wire effort string).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WireEffortLevel {
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

impl WireEffortLevel {
    pub fn parse_strict(value: &str) -> Option<Self> {
        match value {
            "low" => Some(Self::Low),
            "medium" => Some(Self::Medium),
            "high" => Some(Self::High),
            "xhigh" => Some(Self::Xhigh),
            "max" => Some(Self::Max),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
            Self::Max => "max",
        }
    }
}

/// Top-level delegation isolation mode (extends bridge isolation with P5 `supplied_only`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegationIsolation {
    Shared,
    Worktree,
    ExistingWorktree,
    SuppliedOnly,
}

/// Write-scope isolation matching `canicode_policy::delegation::Isolation` wire spelling.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WriteScopeIsolation {
    ReadOnly,
    Worktree,
    SharedWorkspace,
}

/// Closed write-scope wire object: rejects unknown fields, traversal paths, duplicates, and
/// non-empty `paths` when `isolation == "read_only"`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteScope {
    pub isolation: WriteScopeIsolation,
    pub paths: Vec<RelativeGrantPath>,
}

impl WriteScope {
    pub fn read_only() -> Self {
        Self {
            isolation: WriteScopeIsolation::ReadOnly,
            paths: Vec::new(),
        }
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        if self.isolation == WriteScopeIsolation::ReadOnly && !self.paths.is_empty() {
            return Err("read_only writeScope must have empty paths");
        }
        let mut seen = BTreeSet::new();
        for path in &self.paths {
            if !seen.insert(path.as_str()) {
                return Err("writeScope.paths must not contain duplicates");
            }
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for WriteScope {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            isolation: WriteScopeIsolation,
            paths: Vec<RelativeGrantPath>,
        }
        let raw = Raw::deserialize(deserializer)?;
        let scope = Self {
            isolation: raw.isolation,
            paths: raw.paths,
        };
        scope.validate().map_err(de::Error::custom)?;
        Ok(scope)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum StrictOptionSelectionValue {
    String(StrictSingleLineId),
    Boolean(bool),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StrictOptionSelection {
    pub id: StrictSingleLineId,
    pub value: StrictOptionSelectionValue,
}

/// Strict option selections (accepts array or map, never silently trims whitespace, rejects duplicate keys).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct StrictTargetOptions(pub Vec<StrictOptionSelection>);

impl StrictTargetOptions {
    pub fn extract_effort(&self) -> Result<Option<WireEffortLevel>, &'static str> {
        let mut found: Option<WireEffortLevel> = None;
        for entry in &self.0 {
            if is_effort_option_key(entry.id.as_str()) {
                let StrictOptionSelectionValue::String(raw) = &entry.value else {
                    return Err("effort option value must be a valid wire effort string");
                };
                let parsed = WireEffortLevel::parse_strict(raw.as_str())
                    .ok_or("effort option must be one of low|medium|high|xhigh|max")?;
                if let Some(prev) = found
                    && prev != parsed
                {
                    return Err("conflicting effort options in target.options");
                }
                found = Some(parsed);
            }
        }
        Ok(found)
    }
}

fn is_effort_option_key(key: &str) -> bool {
    matches!(
        key,
        "effort" | "reasoning" | "reasoningEffort" | "reasoning_effort" | "thinking"
    )
}

impl<'de> Deserialize<'de> for StrictTargetOptions {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct OptionsVisitor;

        impl<'de> Visitor<'de> for OptionsVisitor {
            type Value = StrictTargetOptions;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("an array of {id, value} options or a key-value map")
            }

            fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut out = Vec::new();
                let mut seen = BTreeSet::new();
                while let Some(item) = seq.next_element::<StrictOptionSelection>()? {
                    if !seen.insert(item.id.as_str().to_owned()) {
                        return Err(de::Error::custom(
                            "duplicate option id in target.options",
                        ));
                    }
                    out.push(item);
                }
                let opts = StrictTargetOptions(out);
                opts.extract_effort().map_err(de::Error::custom)?;
                Ok(opts)
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = Vec::new();
                let mut seen = BTreeSet::new();
                while let Some(raw_key) = map.next_key::<String>()? {
                    let id = StrictSingleLineId::new(raw_key).map_err(de::Error::custom)?;
                    if !seen.insert(id.as_str().to_owned()) {
                        return Err(de::Error::custom(
                            "duplicate option key in target.options",
                        ));
                    }
                    let value = map.next_value::<StrictOptionSelectionValue>()?;
                    out.push(StrictOptionSelection { id, value });
                }
                let opts = StrictTargetOptions(out);
                opts.extract_effort().map_err(de::Error::custom)?;
                Ok(opts)
            }
        }

        deserializer.deserialize_any(OptionsVisitor)
    }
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

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PreflightModeLiteral {
    Preflight,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DelegationExecutionMode {
    Async,
    Wait,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegationWakePolicy {
    GroupAll,
    PerChild,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DelegationRole {
    Implementation,
    Research,
    Review,
    Design,
    Test,
    General,
    Coordinator,
    Leaf,
    Reviewer,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DelegationRuntimeMode {
    Inherit(InheritLiteral),
    Explicit(RuntimeMode),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DelegationInteractionMode {
    Inherit(InheritLiteral),
    Explicit(ProviderInteractionMode),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InheritLiteral {
    Inherit,
}

/// Target object for bodyless preflight requests (`deny_unknown_fields`, strict non-trimming strings).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreflightTarget {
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
    pub environment_id: Option<StrictSingleLineId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<StrictSingleLineId>,
}

impl PreflightTarget {
    pub fn resolved_effort(&self) -> Result<Option<WireEffortLevel>, &'static str> {
        let opt_effort = match &self.options {
            Some(opts) => opts.extract_effort()?,
            None => None,
        };
        match (self.effort, opt_effort) {
            (Some(a), Some(b)) if a != b => {
                Err("target.effort conflicts with effort in target.options")
            }
            (Some(a), _) => Ok(Some(a)),
            (None, Some(b)) => Ok(Some(b)),
            (None, None) => Ok(None),
        }
    }
}

impl<'de> Deserialize<'de> for PreflightTarget {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            #[serde(
                default,
                deserialize_with = "deserialize_optional_strict_provider_instance_id"
            )]
            provider_instance_id: Option<ProviderInstanceId>,
            #[serde(
                default,
                deserialize_with = "deserialize_optional_strict_driver_kind"
            )]
            driver_kind: Option<ProviderDriverKind>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            model: Option<StrictSingleLineId>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            effort: Option<WireEffortLevel>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            options: Option<StrictTargetOptions>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            environment_id: Option<StrictSingleLineId>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            project_id: Option<StrictSingleLineId>,
        }
        let raw = Raw::deserialize(deserializer)?;
        let target = Self {
            provider_instance_id: raw.provider_instance_id,
            driver_kind: raw.driver_kind,
            model: raw.model,
            effort: raw.effort,
            options: raw.options,
            environment_id: raw.environment_id,
            project_id: raw.project_id,
        };
        target.resolved_effort().map_err(de::Error::custom)?;
        Ok(target)
    }
}

/// Authoritative P5 bodyless preflight contract:
/// `{ mode: "preflight", target, isolation, writeScope, worktreePath? }`.
///
/// Closed schema (`deny_unknown_fields`) rejecting `task`, `children`, `clientRequestId`,
/// wait options (`timeoutMs`, `wakePolicy`), and mixed modes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BodylessPreflightRequest {
    pub mode: PreflightModeLiteral,
    pub target: PreflightTarget,
    pub isolation: DelegationIsolation,
    pub write_scope: WriteScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<CanonicalAbsPath>,
}

impl BodylessPreflightRequest {
    pub fn validate(&self) -> Result<(), &'static str> {
        self.write_scope.validate()?;
        let effort = self.target.resolved_effort()?;
        match self.isolation {
            DelegationIsolation::ExistingWorktree => {
                if self.worktree_path.is_none() {
                    return Err("existing_worktree preflight requires worktreePath");
                }
                if self.write_scope.isolation != WriteScopeIsolation::ReadOnly
                    || !self.write_scope.paths.is_empty()
                {
                    return Err(
                        "existing_worktree preflight requires writeScope { isolation: 'read_only', paths: [] }",
                    );
                }
            }
            DelegationIsolation::SuppliedOnly => {
                if self.worktree_path.is_some() {
                    return Err("supplied_only preflight rejects worktreePath");
                }
                if self.target.project_id.is_some() {
                    return Err("supplied_only preflight rejects target.projectId");
                }
                if self.write_scope.isolation != WriteScopeIsolation::ReadOnly
                    || !self.write_scope.paths.is_empty()
                {
                    return Err(
                        "supplied_only preflight requires writeScope { isolation: 'read_only', paths: [] }",
                    );
                }
                if self.target.provider_instance_id.is_none()
                    || self.target.model.is_none()
                    || effort.is_none()
                {
                    return Err(
                        "supplied_only preflight requires explicit providerInstanceId, model, and wire effort",
                    );
                }
            }
            DelegationIsolation::Shared => {
                if self.worktree_path.is_some() {
                    return Err("shared preflight rejects worktreePath");
                }
                if self.write_scope.isolation == WriteScopeIsolation::Worktree {
                    return Err("shared preflight cannot use worktree writeScope");
                }
            }
            DelegationIsolation::Worktree => {
                if self.worktree_path.is_some() {
                    return Err("worktree preflight rejects worktreePath");
                }
                if self.write_scope.isolation == WriteScopeIsolation::SharedWorkspace {
                    return Err("worktree preflight cannot use shared_workspace writeScope");
                }
            }
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for BodylessPreflightRequest {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            mode: PreflightModeLiteral,
            target: PreflightTarget,
            isolation: DelegationIsolation,
            write_scope: WriteScope,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            worktree_path: Option<CanonicalAbsPath>,
        }
        let raw = Raw::deserialize(deserializer)?;
        let req = Self {
            mode: raw.mode,
            target: raw.target,
            isolation: raw.isolation,
            write_scope: raw.write_scope,
            worktree_path: raw.worktree_path,
        };
        req.validate().map_err(de::Error::custom)?;
        Ok(req)
    }
}

/// Closed target for `supplied_only` delegation: requires explicit `providerInstanceId`, `model`,
/// and granted wire effort; rejects `projectId` and any whitespace-altering trimming.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuppliedOnlyTarget {
    pub provider_instance_id: ProviderInstanceId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver_kind: Option<ProviderDriverKind>,
    pub model: StrictSingleLineId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<WireEffortLevel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<StrictTargetOptions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_id: Option<StrictSingleLineId>,
}

impl SuppliedOnlyTarget {
    pub fn resolved_effort(&self) -> Result<WireEffortLevel, &'static str> {
        let opt_effort = match &self.options {
            Some(opts) => opts.extract_effort()?,
            None => None,
        };
        match (self.effort, opt_effort) {
            (Some(a), Some(b)) if a != b => {
                Err("supplied_only target.effort conflicts with effort in target.options")
            }
            (Some(a), _) => Ok(a),
            (None, Some(b)) => Ok(b),
            (None, None) => Err("supplied_only requires explicit granted effort"),
        }
    }
}

impl<'de> Deserialize<'de> for SuppliedOnlyTarget {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            #[serde(deserialize_with = "deserialize_strict_provider_instance_id")]
            provider_instance_id: ProviderInstanceId,
            #[serde(
                default,
                deserialize_with = "deserialize_optional_strict_driver_kind"
            )]
            driver_kind: Option<ProviderDriverKind>,
            model: StrictSingleLineId,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            effort: Option<WireEffortLevel>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            options: Option<StrictTargetOptions>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            environment_id: Option<StrictSingleLineId>,
        }
        let raw = Raw::deserialize(deserializer)?;
        let target = Self {
            provider_instance_id: raw.provider_instance_id,
            driver_kind: raw.driver_kind,
            model: raw.model,
            effort: raw.effort,
            options: raw.options,
            environment_id: raw.environment_id,
        };
        target.resolved_effort().map_err(de::Error::custom)?;
        Ok(target)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SuppliedOnlyIsolationLiteral {
    #[serde(rename = "supplied_only")]
    SuppliedOnly,
}

/// Authoritative P5 `supplied_only` delegation request.
///
/// Requires `writeScope: { isolation: "read_only", paths: [] }`, explicit `providerInstanceId`,
/// `model`, granted wire effort, and stable `clientRequestId`.
/// Rejects `worktreePath`, `target.projectId`, extra grant paths, `mode: "preflight"`, `children`,
/// and any input that would trigger whitespace-altering trimming.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuppliedOnlyDelegationRequest {
    pub isolation: SuppliedOnlyIsolationLiteral,
    pub write_scope: WriteScope,
    pub target: SuppliedOnlyTarget,
    pub task: StrictNonEmptyString,
    pub client_request_id: StrictSingleLineId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<DelegationExecutionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<StrictSingleLineId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<DelegationRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant_ref: Option<StrictSingleLineId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_key: Option<StrictSingleLineId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_mode: Option<DelegationRuntimeMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interaction_mode: Option<DelegationInteractionMode>,
}

impl SuppliedOnlyDelegationRequest {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.write_scope.isolation != WriteScopeIsolation::ReadOnly
            || !self.write_scope.paths.is_empty()
        {
            return Err(
                "supplied_only requires writeScope { isolation: 'read_only', paths: [] }",
            );
        }
        self.target.resolved_effort()?;
        if has_js_edge_whitespace(self.task.as_str())
            || self.task.as_str().chars().count() > SUPPLIED_ONLY_MAX_TASK_CHARS
        {
            return Err("invalid supplied_only task bounds or edge whitespace");
        }
        if has_js_edge_whitespace(self.client_request_id.as_str())
            || self.client_request_id.as_str().chars().count()
                > SUPPLIED_ONLY_MAX_CLIENT_REQUEST_ID_CHARS
        {
            return Err("invalid supplied_only clientRequestId bounds or edge whitespace");
        }
        if let Some(title) = &self.title
            && title.as_str().chars().count() > SUPPLIED_ONLY_MAX_TITLE_CHARS
        {
            return Err("supplied_only title exceeds 512 characters");
        }
        if let Some(timeout_ms) = self.timeout_ms {
            if self.mode != Some(DelegationExecutionMode::Wait) {
                return Err("timeoutMs is only allowed when mode is 'wait'");
            }
            if timeout_ms == 0 || timeout_ms > DELEGATION_WAIT_MAX_TIMEOUT_MS {
                return Err("timeoutMs must be between 1 and 45000");
            }
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for SuppliedOnlyDelegationRequest {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            isolation: SuppliedOnlyIsolationLiteral,
            write_scope: WriteScope,
            target: SuppliedOnlyTarget,
            task: StrictNonEmptyString,
            client_request_id: StrictSingleLineId,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            mode: Option<DelegationExecutionMode>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            timeout_ms: Option<u64>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            title: Option<StrictSingleLineId>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            role: Option<DelegationRole>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            grant_ref: Option<StrictSingleLineId>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            child_key: Option<StrictSingleLineId>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            runtime_mode: Option<DelegationRuntimeMode>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            interaction_mode: Option<DelegationInteractionMode>,
        }
        let raw = Raw::deserialize(deserializer)?;
        let req = Self {
            isolation: raw.isolation,
            write_scope: raw.write_scope,
            target: raw.target,
            task: raw.task,
            client_request_id: raw.client_request_id,
            mode: raw.mode,
            timeout_ms: raw.timeout_ms,
            title: raw.title,
            role: raw.role,
            grant_ref: raw.grant_ref,
            child_key: raw.child_key,
            runtime_mode: raw.runtime_mode,
            interaction_mode: raw.interaction_mode,
        };
        req.validate().map_err(de::Error::custom)?;
        Ok(req)
    }
}

/// Unified P5 delegation-or-preflight envelope that prevents mixed modes across single and batch requests.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum P5DelegationRequest {
    Preflight(BodylessPreflightRequest),
    SuppliedOnly(SuppliedOnlyDelegationRequest),
}

impl<'de> Deserialize<'de> for P5DelegationRequest {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = serde_helpers::deserialize_unique_json_value(deserializer)?;
        let Some(obj) = raw.as_object() else {
            return Err(de::Error::custom("expected JSON object for P5DelegationRequest"));
        };
        let mode_str = obj.get("mode").and_then(serde_json::Value::as_str);
        if mode_str == Some("preflight") {
            return serde_json::from_value(raw)
                .map(Self::Preflight)
                .map_err(de::Error::custom);
        }
        if let Some(serde_json::Value::Array(children)) = obj.get("children") {
            for child in children {
                if child.get("mode").and_then(serde_json::Value::as_str) == Some("preflight") {
                    return Err(de::Error::custom(
                        "mixed mode: mode='preflight' is forbidden inside children",
                    ));
                }
            }
            return Err(de::Error::custom(
                "children batch is not valid for preflight or supplied_only requests",
            ));
        }
        if obj.get("isolation").and_then(serde_json::Value::as_str) == Some("supplied_only") {
            return serde_json::from_value(raw)
                .map(Self::SuppliedOnly)
                .map_err(de::Error::custom);
        }
        Err(de::Error::custom(
            "expected mode='preflight' or isolation='supplied_only'",
        ))
    }
}
