#[path = "conformance/driver_contract.rs"]
mod driver_contract;
#[path = "conformance/core.rs"]
mod control;
#[cfg(feature = "wire-guard")]
#[path = "conformance/omp.rs"]
mod omp;

use canicode_native::contracts::canicode_policy::{
    CheckStatus, ConformanceCase, CostEstimate, EffortLevel, ExpectedCaseOutcome,
    ExpectedDecision, TierClass,
};
use driver_contract::{AcceptanceCase, AssertionReceipt, FixtureIndexEntry, FixtureInputDescriptor, ProductionConformanceDriver};
use serde::de::DeserializeOwned;
use std::{collections::BTreeSet, error::Error, fs, path::{Path, PathBuf}};

type TestResult<T = ()> = Result<T, Box<dyn Error>>;

const LAYERS: [&str; 3] = [
    "01-core-control-plane",
    "02-policy-packs/openai-astra-sol",
    "03-harness-adapters/omp-openai",
];

fn fixture_root() -> PathBuf {
    std::env::var_os("CANICODE_HANDOFF_ROOT").map_or_else(
        || Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/conformance/fixtures"),
        PathBuf::from,
    )
}

fn read_json<T: DeserializeOwned>(path: &Path) -> TestResult<T> {
    Ok(serde_json::from_slice(&fs::read(path)?)
        .map_err(|error| format!("{}: {error}", path.display()))?)
}

fn discover_fixtures(dir: &Path, out: &mut BTreeSet<PathBuf>) -> TestResult {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_dir() {
            if entry.file_name() != "legacy" {
                discover_fixtures(&entry.path(), out)?;
            }
        } else if entry.file_name().to_str().is_some_and(|name| {
            name.ends_with(".valid.json") || name.ends_with(".invalid.json")
        }) {
            assert!(kind.is_file(), "not a regular fixture: {:?}", entry.path());
            out.insert(entry.path().canonicalize()?);
        }
    }
    Ok(())
}

struct Fixture {
    descriptor: FixtureInputDescriptor,
    input: serde_json::Value,
    expected_valid: bool,
    expected: Option<ExpectedCaseOutcome>,
}

struct Layer {
    path: PathBuf,
    fixtures: Vec<Fixture>,
    acceptance: Vec<AcceptanceCase>,
}

fn load_corpus() -> TestResult<Vec<Layer>> {
    let root = fixture_root().canonicalize()?;
    let mut ids = BTreeSet::new();
    let mut scenarios = BTreeSet::new();
    LAYERS.iter().map(|name| {
        let path = root.join(name);
        let tests = path.join("tests").canonicalize()?;
        let mut discovered = BTreeSet::new();
        discover_fixtures(&tests, &mut discovered)?;
        let mut fixture_ids = BTreeSet::new();
        let mut fixtures = Vec::new();
        for entry in read_json::<Vec<FixtureIndexEntry>>(&tests.join("fixtures.json"))? {
            if Path::new(&entry.file).starts_with("legacy/v1.0") {
                continue;
            }
            let file = tests.join(&entry.file).canonicalize()?;
            assert!(discovered.remove(&file), "unknown or duplicate fixture: {}", entry.file);
            assert!(fixture_ids.insert(entry.id.clone()), "duplicate fixture ID: {}", entry.id);
            assert!(entry.compatibility_adapter.is_none(), "current fixture specifies a compatibility adapter: {}", entry.id);
            assert!(entry.schema.starts_with("https://canicode.invalid/contracts/v1.1/"), "non-v1.1 schema: {}", entry.id);
            assert_eq!(entry.expected_valid, entry.file.ends_with(".valid.json"));
            let mut input: serde_json::Value = read_json(&file)?;
            let expected = match entry.kind.as_str() {
                "schema" => {
                    assert!(entry.semantic_operation.is_none(), "schema fixture specifies an operation: {}", entry.id);
                    None
                }
                "semantic" => {
                    assert_eq!(entry.rust_type, "ConformanceCase");
                    let envelope: ConformanceCase = serde_json::from_value(input.clone())
                        .map_err(|error| format!("{}: {error}", entry.id))?;
                    assert_eq!(entry.semantic_operation.as_deref(), Some(envelope.operation.as_str()));
                    assert_eq!(entry.expected_valid, matches!(envelope.expected.decision, ExpectedDecision::Allow));
                    let object = input.as_object_mut().ok_or("semantic input is not an object")?;
                    object.remove("expected").ok_or("missing expected outcome")?;
                    Some(envelope.expected)
                }
                kind => return Err(format!("unknown fixture kind {kind}: {}", entry.id).into()),
            };
            fixtures.push(Fixture {
                descriptor: FixtureInputDescriptor {
                    id: entry.id,
                    rust_type: entry.rust_type,
                    semantic_operation: entry.semantic_operation,
                },
                input,
                expected_valid: entry.expected_valid,
                expected,
            });
        }
        assert!(discovered.is_empty(), "unindexed fixtures: {discovered:?}");

        let acceptance = read_json::<Vec<AcceptanceCase>>(&tests.join("ACCEPTANCE.json"))?;
        for case in &acceptance {
            assert!(ids.insert(case.id.clone()), "duplicate acceptance ID: {}", case.id);
            assert!(scenarios.insert(case.conformance.scenario.clone()), "duplicate scenario binding: {}", case.conformance.scenario);
            assert!(case.conformance.required && case.conformance.driver == "rust", "non-required Rust scenario: {}", case.id);
            assert!(!case.expected.is_empty(), "no assertions: {}", case.id);
            for id in &case.conformance.fixture_refs {
                assert!(fixture_ids.contains(id), "{} references unknown fixture {id}", case.id);
            }
        }
        Ok(Layer { path, fixtures, acceptance })
    }).collect()
}

fn decode_contract(fixture: Fixture) -> TestResult {
    let result = match fixture.descriptor.rust_type.as_str() {
        "CheckStatus" => serde_json::from_value::<CheckStatus>(fixture.input).map(drop),
        "CostEstimate" => serde_json::from_value::<CostEstimate>(fixture.input).map(drop),
        "TierClass" => serde_json::from_value::<TierClass>(fixture.input).map(drop),
        "EffortLevel" => serde_json::from_value::<EffortLevel>(fixture.input).map(drop),
        name => return Err(format!("unregistered contract decoder {name}").into()),
    };
    if result.is_ok() != fixture.expected_valid {
        return Err(format!("{}: expected accepted={}, got {result:?}", fixture.descriptor.id, fixture.expected_valid).into());
    }
    Ok(())
}

#[test]
fn contract_deserialization_fixtures() -> TestResult {
    let mut passed = 0;
    let mut failed = Vec::new();
    for fixture in load_corpus()?.into_iter().flat_map(|layer| layer.fixtures) {
        if fixture.expected.is_none() {
            match decode_contract(fixture) {
                Ok(()) => passed += 1,
                Err(error) => failed.push(error.to_string()),
            }
        }
    }
    println!("contract fixtures: {passed} passed, {} failed", failed.len());
    assert_eq!(passed + failed.len(), 8, "v1.1 contract fixture coverage changed");
    assert!(failed.is_empty(), "{}", failed.join("\n"));
    Ok(())
}

fn check_receipt(receipt: &AssertionReceipt) -> TestResult {
    if !receipt.passed || receipt.evidence_refs.is_empty() || receipt.evidence_refs.iter().any(|reference| reference.trim().is_empty()) {
        return Err("assertion failed or lacks evidence".into());
    }
    Ok(())
}

#[derive(Default)]
struct RuntimeResults {
    passed: usize,
    failed: Vec<String>,
    unrun: Vec<String>,
}

impl RuntimeResults {
    fn add(&mut self, id: &str, result: TestResult) {
        match result {
            Ok(()) => self.passed += 1,
            Err(error) => self.failed.push(format!("{id}: {error}")),
        }
    }

    fn report(&self, label: &str, expected_count: usize) {
        println!("{label}: {} passed, {} failed, {} unrun", self.passed, self.failed.len(), self.unrun.len());
        for failure in &self.failed {
            println!("FAILED {failure}");
        }
        for id in &self.unrun {
            println!("UNRUN  {id}");
        }
        assert_eq!(self.passed + self.failed.len() + self.unrun.len(), expected_count, "v1.1 {label} coverage changed");
    }

    fn complete(&self) -> bool {
        self.failed.is_empty() && self.unrun.is_empty()
    }
}

fn run_runtime_conformance(mut driver: Option<&mut dyn ProductionConformanceDriver>) -> TestResult {
    let registered: BTreeSet<_> = driver.as_ref().map_or_else(BTreeSet::new, |driver| {
        driver.registered_scenarios().into_iter().collect()
    });
    let mut semantic = RuntimeResults::default();
    let mut acceptance = RuntimeResults::default();
    for layer in load_corpus()? {
        for fixture in layer.fixtures {
            let Some(expected) = fixture.expected else { continue };
            let operation = fixture.descriptor.semantic_operation.as_deref().ok_or("semantic fixture without an operation")?;
            let id = format!("{} ({operation})", fixture.descriptor.id);
            // Legacy receipts remain immutable. A historical allow is not
            // a current dispatch entitlement for a retired model.
            let retired = operation == "classify_failure" && fixture.input["state"]["model"] == "openai/gpt-6.2-sol";
            let (valid, code) = if retired { (false, "MODEL_NOT_ADMITTED") }
                else { (fixture.expected_valid, expected.code.as_str()) };
            let Some(driver) = driver.as_deref_mut().filter(|_| layer.path.ends_with(LAYERS[0]) ||
                (cfg!(feature="policy-openai") && layer.path.ends_with(LAYERS[1])) ||
                (layer.path.ends_with(LAYERS[2]) && operation == "admit_response")) else {
                semantic.unrun.push(id);
                continue;
            };
            semantic.add(&id, (|| {
                let observed = driver.execute_fixture(&layer.path, &fixture.descriptor, fixture.input)?;
                if observed.accepted != valid || observed.code != code {
                    return Err(format!("unexpected decision: {} ({})", observed.accepted, observed.code).into());
                }
                if observed.assertions.is_empty() {
                    return Err("no side-effect assertions".into());
                }
                observed.assertions.values().try_for_each(check_receipt)
            })());
        }
        for case in layer.acceptance {
            let Some(driver) = driver.as_deref_mut().filter(|_| registered.contains(&case.conformance.scenario)) else {
                acceptance.unrun.push(format!("{} ({})", case.id, case.conformance.scenario));
                continue;
            };
            acceptance.add(&case.id, (|| {
                let observed = driver.execute_scenario(&layer.path, &case.conformance.scenario)?;
                if !observed.executed || observed.assertions.len() != case.expected.len() {
                    return Err("scenario did not execute all assertions".into());
                }
                for index in 1..=case.expected.len() {
                    let key = format!("{}:{index}", case.id);
                    let receipt = observed.assertions.get(&key).ok_or_else(|| format!("missing assertion receipt {key}"))?;
                    check_receipt(receipt).map_err(|error| format!("{key}: {error}"))?;
                }
                Ok(())
            })());
        }
    }
    semantic.report("semantic fixtures", 14);
    acceptance.report("acceptance scenarios", 114);
    assert!(semantic.complete() && acceptance.complete(), "required production conformance is incomplete");
    Ok(())
}

#[test]
fn production_conformance() -> TestResult {
    run_runtime_conformance(Some(&mut control::Driver))
}
