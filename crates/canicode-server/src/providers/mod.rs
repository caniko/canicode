#![forbid(unsafe_code)]

//! Provider runtime adapters for `canicode-server`.
//!
//! P4B exports `acp` (`acpRegistry` + ACP JSON-RPC stdio bridge) and `ohmypi` (Oh My Pi).
//! Remaining provider drivers are wired alongside these modules by Thread 19.

pub mod acp;
pub mod ohmypi;
pub mod antigravity;
pub mod claude;
pub mod codex;
pub mod opencode;
pub mod pi;
pub mod stdio_stream;

pub use acp::{
    ACP_REGISTRY_DRIVER_KIND, AcpBridgeEvent, AcpError, AcpRegistryRuntime, AcpRegistrySettings,
    AcpSessionBridge, AcpSessionConfig, AcpSpawnSpec, AcpTransport, AcpTransportFactory,
    AcpTurnOutput, InteractiveCallbackHandler, JsonRpcErrorObject, JsonRpcMessage,
    LinuxProcessIdentity, PermissionDecision, PlanApprovalPrompt, RecordedAcpTransport,
    StdioAcpTransport, StructuredQuestion, StructuredQuestionForm, StructuredQuestionOption,
    SuppliedOnlyLockoutChannel, SuppliedOnlyLockoutEvent,
};
pub use ohmypi::{
    OHMYPI_DRIVER_KIND, OhMyPiError, OhMyPiLaunchSettings, OhMyPiRuntime, OmpExecutionProfile,
    OmpFourWayEvaluation, ProbeResult, ProfileEvaluation, ProfileEvaluationRequest,
    ProfileHealthProbe, REASON_CHECKOUT_NOT_ADMITTED, REASON_EFFORT_NOT_GRANTED,
    REASON_REVIEWER_SOCKET_UNAVAILABLE, REASON_WORKER_PROFILE_UNSUPPORTED, ResolvedScopedMount,
    UnixListenerHealthProbe, VerifiedListenerHealth, WorkerProfileConfig,
    evaluate_four_way_profiles, evaluate_profile, is_dev_ino_identity, load_verified_key_file,
    resolve_directory_identity, resolve_scoped_mounts, verify_binding_directory_identity,
};

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use crate::providers::stdio_stream::{UsageRecord, aggregate_usage_records};
use crate::traits::TraitError;

/// Completed assistant output keyed by the runtime-scoped turn run id.
///
/// Provider runtimes complete a turn before returning [`ProviderTurnHandle`], but the frozen
/// trait handle carries no output payload. Execution and review adapters drain the exact
/// assistant text recorded here by the runtime that actually ran the turn.
#[derive(Clone, Default)]
pub struct TurnOutputStore {
    outputs: Arc<Mutex<BTreeMap<String, String>>>,
}

impl TurnOutputStore {
    pub fn record(&self, run_id: impl Into<String>, output: String) {
        self.outputs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(run_id.into(), output);
    }

    pub fn take(&self, run_id: &str) -> Option<String> {
        self.outputs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(run_id)
    }
}

/// Drivers enabled by default when no explicit configuration overrides them.
pub const DEFAULT_ENABLED_DRIVERS: [&str; 3] = ["codex", "claudeAgent", "ohmypi"];

/// Built-in drivers initially disabled until explicitly enabled by the user.
pub const DEFAULT_DISABLED_DRIVERS: [&str; 3] = ["opencode", "antigravity", "pi"];

/// Config-driven driver whose enablement depends strictly on configured ACP entries.
pub const CONFIG_DRIVEN_DRIVERS: [&str; 1] = ["acpRegistry"];

/// Retired drivers: historical threads remain readable, but new turns are refused.
pub const RETIRED_DRIVERS: [&str; 5] = ["cursor", "grok", "fx", "kiro", "muse"];

pub const RETIRED_DRIVER_MESSAGE: &str =
    "This provider was retired. You can read existing threads, but new work requires another provider.";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DriverDefaultState {
    EnabledByDefault,
    DisabledByDefault,
    ConfigDriven,
    Retired,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverAvailabilitySummary {
    pub driver: String,
    pub default_state: DriverDefaultState,
    pub history_readable: bool,
    pub new_work_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostic: Option<String>,
}

pub fn is_retired_driver(driver: &str) -> bool {
    RETIRED_DRIVERS.contains(&driver)
}

pub fn driver_default_state(driver: &str) -> DriverDefaultState {
    if is_retired_driver(driver) {
        DriverDefaultState::Retired
    } else if DEFAULT_ENABLED_DRIVERS.contains(&driver) {
        DriverDefaultState::EnabledByDefault
    } else if CONFIG_DRIVEN_DRIVERS.contains(&driver) {
        DriverDefaultState::ConfigDriven
    } else {
        DriverDefaultState::DisabledByDefault
    }
}

pub fn is_driver_enabled_by_default(driver: &str) -> bool {
    driver_default_state(driver) == DriverDefaultState::EnabledByDefault
}

/// Evaluates whether a driver can start new turns given optional explicit config enablement.
/// Retired drivers always stay readable for history and unavailable for new turns.
pub fn evaluate_driver_availability(
    driver: &str,
    explicitly_enabled: Option<bool>,
) -> DriverAvailabilitySummary {
    let default_state = driver_default_state(driver);
    match default_state {
        DriverDefaultState::Retired => DriverAvailabilitySummary {
            driver: driver.to_string(),
            default_state,
            history_readable: true,
            new_work_available: false,
            diagnostic: Some(RETIRED_DRIVER_MESSAGE.to_string()),
        },
        DriverDefaultState::EnabledByDefault => DriverAvailabilitySummary {
            driver: driver.to_string(),
            default_state,
            history_readable: true,
            new_work_available: explicitly_enabled.unwrap_or(true),
            diagnostic: None,
        },
        DriverDefaultState::DisabledByDefault | DriverDefaultState::ConfigDriven => {
            DriverAvailabilitySummary {
                driver: driver.to_string(),
                default_state,
                history_readable: true,
                new_work_available: explicitly_enabled.unwrap_or(false),
                diagnostic: None,
            }
        }
    }
}

pub fn retired_driver_error(driver: &str) -> TraitError {
    TraitError::Unavailable(format!("{driver}: {RETIRED_DRIVER_MESSAGE}"))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BuiltInUsageReaderKind {
    Claude,
    Codex,
    Pi,
    OpenCode,
    OhMyPi,
    Antigravity,
}

/// Canonical order matching `apps/server/src/provider/builtInDrivers.ts:BUILT_IN_USAGE_DRIVERS`.
pub const CANONICAL_USAGE_READER_ORDER: [BuiltInUsageReaderKind; 6] = [
    BuiltInUsageReaderKind::Claude,
    BuiltInUsageReaderKind::Codex,
    BuiltInUsageReaderKind::Pi,
    BuiltInUsageReaderKind::OpenCode,
    BuiltInUsageReaderKind::OhMyPi,
    BuiltInUsageReaderKind::Antigravity,
];

/// Reads usage from a directory using the specified built-in reader.
pub fn read_usage_for_reader(kind: BuiltInUsageReaderKind, dir: &Path) -> Vec<UsageRecord> {
    match kind {
        BuiltInUsageReaderKind::Claude => claude::read_claude_usage_dir(dir),
        BuiltInUsageReaderKind::Codex => codex::read_codex_usage_dir(dir),
        BuiltInUsageReaderKind::Pi => pi::read_pi_usage_dir(dir),
        BuiltInUsageReaderKind::OpenCode => opencode::read_opencode_usage_dir(dir),
        BuiltInUsageReaderKind::OhMyPi => pi::read_omp_usage_dir(dir),
        BuiltInUsageReaderKind::Antigravity => antigravity::read_antigravity_usage_dir(dir),
    }
}

/// Aggregates usage across all configured reader directories in canonical priority order.
pub fn aggregate_all_usage_readers(
    dirs: &[(BuiltInUsageReaderKind, &Path)],
) -> Vec<UsageRecord> {
    let mut combined = Vec::new();
    for canonical in CANONICAL_USAGE_READER_ORDER {
        for (kind, path) in dirs {
            if *kind == canonical {
                combined.extend(read_usage_for_reader(canonical, path));
            }
        }
    }
    aggregate_usage_records(combined)
}

#[cfg(test)]
mod default_policy_tests {
    use super::*;

    #[test]
    fn driver_defaults_and_retired_contracts_match_frozen_spec() {
        for enabled in ["codex", "claudeAgent", "ohmypi"] {
            assert!(is_driver_enabled_by_default(enabled));
            let avail = evaluate_driver_availability(enabled, None);
            assert!(avail.history_readable && avail.new_work_available);
        }
        for disabled in ["opencode", "antigravity", "pi"] {
            assert!(!is_driver_enabled_by_default(disabled));
            assert_eq!(
                driver_default_state(disabled),
                DriverDefaultState::DisabledByDefault
            );
            let avail = evaluate_driver_availability(disabled, None);
            assert!(avail.history_readable && !avail.new_work_available);
        }
        assert_eq!(
            driver_default_state("acpRegistry"),
            DriverDefaultState::ConfigDriven
        );
        assert!(!evaluate_driver_availability("acpRegistry", None).new_work_available);
        assert!(evaluate_driver_availability("acpRegistry", Some(true)).new_work_available);

        for retired in ["cursor", "grok", "fx", "kiro", "muse"] {
            assert!(is_retired_driver(retired));
            let avail = evaluate_driver_availability(retired, Some(true));
            assert!(avail.history_readable);
            assert!(!avail.new_work_available);
            assert_eq!(avail.diagnostic.as_deref(), Some(RETIRED_DRIVER_MESSAGE));
        }
    }
}
