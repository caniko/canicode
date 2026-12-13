//! The driver receives inputs only; expected outcomes stay in the runner.
use serde::Deserialize;
use std::{collections::BTreeMap, path::Path};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FixtureIndexEntry {
    pub id: String,
    pub file: String,
    pub kind: String,
    pub schema: String,
    pub rust_type: String,
    pub expected_valid: bool,
    pub compatibility_adapter: Option<String>,
    pub semantic_operation: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScenarioBinding {
    pub driver: String,
    pub scenario: String,
    pub required: bool,
    pub fixture_refs: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AcceptanceCase {
    pub id: String,
    #[serde(rename = "feature")]
    pub _feature: String,
    #[serde(rename = "title")]
    pub _title: String,
    #[serde(rename = "preconditions")]
    pub _preconditions: Vec<String>,
    #[serde(rename = "action")]
    pub _action: String,
    pub expected: Vec<String>,
    #[serde(rename = "gate")]
    pub _gate: String,
    pub conformance: ScenarioBinding,
}

#[derive(Debug)]
pub struct AssertionReceipt {
    pub passed: bool,
    pub evidence_refs: Vec<String>,
}

#[derive(Debug)]
pub struct FixtureObservation {
    /// Admission by the production operation handler.
    pub accepted: bool,
    pub code: String,
    pub assertions: BTreeMap<String, AssertionReceipt>,
}

/// Safe descriptor passed to the production-facing fixture driver. Expected
/// validity and expected semantic outcome are deliberately absent.
pub struct FixtureInputDescriptor {
    pub id: String,
    pub rust_type: String,
    pub semantic_operation: Option<String>,
}

#[derive(Debug)]
pub struct ScenarioObservation {
    pub executed: bool,
    pub assertions: BTreeMap<String, AssertionReceipt>,
}

/// A facade over real Rust decoders and production services with injected test
/// clock/database/transport. Returning expected data without observation is invalid.
pub trait ProductionConformanceDriver {
    /// Input must exclude a semantic envelope's expected member. Never let a
    /// production policy/plugin see the oracle. Infrastructure errors return Err;
    /// they must not be counted as expected contract rejection.
    fn execute_fixture(
        &mut self,
        layer: &Path,
        descriptor: &FixtureInputDescriptor,
        input_without_expected: serde_json::Value,
    ) -> Result<FixtureObservation, Box<dyn std::error::Error>>;

    fn registered_scenarios(&self) -> Vec<String>;

    /// Only a registered scenario key is passed. Expected assertion text/counts
    /// remain in the test runner and are not an input to the production facade.
    fn execute_scenario(
        &mut self,
        layer: &Path,
        scenario: &str,
    ) -> Result<ScenarioObservation, Box<dyn std::error::Error>>;
}
