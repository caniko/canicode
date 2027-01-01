use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use anyhow::{Context, Result, bail};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const ARTIFACT_NAME: &str = "thread-transfer-results";
pub const RESULT_FILE: &str = "thread-transfer-result.json";
pub const SCENARIOS_FILE: &str = "thread-transfer-scenarios.json";
pub const COMMENT_MARKER: &str = "<!-- t3-thread-transfer-report -->";
pub const PROVIDERS: &[&str] = &["codex", "claudeAgent"];
pub const MAX_SCENARIO_ROWS: usize = 100;
pub const MAX_ARTIFACT_BYTES: u64 = 64 * 1024;
const MAX_METRIC: u64 = 1_000_000_000;

const OBSERVED_KEYS: &[&str] = &[
    "totalWireBytes",
    "threadSnapshotWireBytes",
    "threadSnapshotDecodedBytes",
    "measuredTurnWebSocketWireBytes",
    "measuredTurnWebSocketDecodedBytes",
    "measuredTurnWebSocketMessages",
];
const CEILING_KEYS: &[&str] = &[
    "totalWireBytes",
    "threadSnapshotWireBytes",
    "measuredTurnWebSocketWireBytes",
    "measuredTurnWebSocketDecodedBytes",
    "measuredTurnWebSocketMessages",
];
const SCENARIO_KEYS: &[&str] = &[
    "id",
    "historyTurns",
    "historyCommandToolsPerTurn",
    "historyMcpResultBytes",
    "measuredCommandTools",
    "measuredMcpResultBytes",
];
const SCENARIO_ROW_KEYS: &[&str] = &["phase", "metric", "unit", "observed", "ceiling"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioSpec {
    pub id: String,
    pub history_turns: u64,
    pub history_command_tools_per_turn: u64,
    pub history_mcp_result_bytes: u64,
    pub measured_command_tools: u64,
    pub measured_mcp_result_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedMetrics {
    pub total_wire_bytes: u64,
    pub thread_snapshot_wire_bytes: u64,
    pub thread_snapshot_decoded_bytes: u64,
    pub measured_turn_web_socket_wire_bytes: u64,
    pub measured_turn_web_socket_decoded_bytes: u64,
    pub measured_turn_web_socket_messages: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CeilingMetrics {
    pub total_wire_bytes: u64,
    pub thread_snapshot_wire_bytes: u64,
    pub measured_turn_web_socket_wire_bytes: u64,
    pub measured_turn_web_socket_decoded_bytes: u64,
    pub measured_turn_web_socket_messages: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderResult {
    pub observed: ObservedMetrics,
    pub ceiling: CeilingMetrics,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderResults {
    pub codex: ProviderResult,
    pub claude_agent: ProviderResult,
}

impl ProviderResults {
    fn get(&self, provider: &str) -> &ProviderResult {
        match provider {
            "codex" => &self.codex,
            _ => &self.claude_agent,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTransferResult {
    pub schema_version: u64,
    pub scenario: ScenarioSpec,
    pub providers: ProviderResults,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScenarioRow {
    pub phase: String,
    pub metric: String,
    pub unit: String,
    pub observed: u64,
    pub ceiling: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioProviders {
    pub codex: Vec<ScenarioRow>,
    pub claude_agent: Vec<ScenarioRow>,
}

impl ScenarioProviders {
    fn get(&self, provider: &str) -> &[ScenarioRow] {
        match provider {
            "codex" => &self.codex,
            _ => &self.claude_agent,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTransferScenarios {
    pub schema_version: u64,
    pub providers: ScenarioProviders,
}

#[derive(Debug, Clone)]
pub struct RunInfo {
    pub sha: String,
    pub conclusion: String,
    pub url: String,
    pub matches_base: bool,
}

pub fn result_sha_marker(sha: &str) -> String {
    format!("<!-- t3-thread-transfer-result-sha:{sha} -->")
}

fn as_object<'a>(value: &'a Value, label: &str) -> Result<&'a Map<String, Value>> {
    value
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("{label} must be an object"))
}

fn assert_exact_keys<'a>(
    value: &'a Value,
    expected: &[&str],
    label: &str,
) -> Result<&'a Map<String, Value>> {
    let obj = as_object(value, label)?;
    let mut actual: Vec<&str> = obj.keys().map(String::as_str).collect();
    actual.sort_unstable();
    let mut wanted: Vec<&str> = expected.to_vec();
    wanted.sort_unstable();
    if actual != wanted {
        bail!("{label} has unexpected fields");
    }
    Ok(obj)
}

fn assert_metric(value: &Value, label: &str) -> Result<u64> {
    if let Some(n) = value.as_u64()
        && n <= MAX_METRIC
    {
        return Ok(n);
    }
    bail!("{label} must be a non-negative safe integer below 1,000,000,000");
}

pub fn validate_result(value: &Value) -> Result<ThreadTransferResult> {
    let root = assert_exact_keys(value, &["schemaVersion", "scenario", "providers"], "result")?;
    if root["schemaVersion"].as_u64() != Some(1) {
        bail!("result.schemaVersion must be 1");
    }

    let scenario_obj = assert_exact_keys(&root["scenario"], SCENARIO_KEYS, "result.scenario")?;
    let scenario_id = scenario_obj["id"]
        .as_str()
        .filter(|id| matches!(*id, "thread-transfer-v1" | "thread-transfer-v2"))
        .ok_or_else(|| anyhow::anyhow!("result.scenario.id is not supported"))?;
    for key in &SCENARIO_KEYS[1..] {
        assert_metric(&scenario_obj[*key], &format!("result.scenario.{key}"))?;
    }

    let providers_obj = assert_exact_keys(&root["providers"], PROVIDERS, "result.providers")?;
    for provider in PROVIDERS {
        let entry = assert_exact_keys(
            &providers_obj[*provider],
            &["observed", "ceiling"],
            &format!("result.providers.{provider}"),
        )?;
        let obs = assert_exact_keys(
            &entry["observed"],
            OBSERVED_KEYS,
            &format!("result.providers.{provider}.observed"),
        )?;
        let ceil = assert_exact_keys(
            &entry["ceiling"],
            CEILING_KEYS,
            &format!("result.providers.{provider}.ceiling"),
        )?;
        for key in OBSERVED_KEYS {
            assert_metric(&obs[*key], &format!("result.providers.{provider}.observed.{key}"))?;
        }
        for key in CEILING_KEYS {
            assert_metric(&ceil[*key], &format!("result.providers.{provider}.ceiling.{key}"))?;
        }
    }

    let parsed: ThreadTransferResult = serde_json::from_value(value.clone())
        .with_context(|| format!("failed to materialize result for scenario {scenario_id}"))?;
    Ok(parsed)
}

fn scenario_key(phase: &str, metric: &str) -> String {
    format!("{phase}|{metric}")
}

pub fn validate_scenarios(value: &Value) -> Result<ThreadTransferScenarios> {
    let label_re = Regex::new(r"^[A-Za-z0-9][A-Za-z0-9 ,-]{0,79}$").unwrap();
    let root = assert_exact_keys(value, &["schemaVersion", "providers"], "scenarios")?;
    if root["schemaVersion"].as_u64() != Some(1) {
        bail!("scenarios.schemaVersion must be 1");
    }
    let providers_obj = assert_exact_keys(&root["providers"], PROVIDERS, "scenarios.providers")?;
    for provider in PROVIDERS {
        let Some(rows) = providers_obj[*provider].as_array() else {
            bail!("scenarios.providers.{provider} must list at most {MAX_SCENARIO_ROWS} rows");
        };
        if rows.len() > MAX_SCENARIO_ROWS {
            bail!("scenarios.providers.{provider} must list at most {MAX_SCENARIO_ROWS} rows");
        }
        let mut seen = HashSet::new();
        for (index, row) in rows.iter().enumerate() {
            let label = format!("scenarios.providers.{provider}[{index}]");
            let row_obj = assert_exact_keys(row, SCENARIO_ROW_KEYS, &label)?;
            for key in ["phase", "metric"] {
                let Some(s) = row_obj[key].as_str() else {
                    bail!("{label}.{key} must be a short plain label");
                };
                if !label_re.is_match(s) {
                    bail!("{label}.{key} must be a short plain label");
                }
            }
            let unit = row_obj["unit"].as_str().unwrap_or("");
            if unit != "bytes" && unit != "count" {
                bail!("{label}.unit must be bytes or count");
            }
            assert_metric(&row_obj["observed"], &format!("{label}.observed"))?;
            assert_metric(&row_obj["ceiling"], &format!("{label}.ceiling"))?;
            let key = scenario_key(
                row_obj["phase"].as_str().unwrap(),
                row_obj["metric"].as_str().unwrap(),
            );
            if !seen.insert(key) {
                bail!("{label} repeats an earlier row");
            }
        }
    }

    let parsed: ThreadTransferScenarios = serde_json::from_value(value.clone())?;
    Ok(parsed)
}

fn read_artifact_json(directory: &Path, name: &str) -> Result<Option<Value>> {
    let file = directory.join(name);
    if !file.exists() {
        return Ok(None);
    }
    let meta = fs::symlink_metadata(&file)?;
    if !meta.file_type().is_file() || meta.len() > MAX_ARTIFACT_BYTES {
        bail!("{name} must be a regular file smaller than 64 KiB");
    }
    let raw = fs::read_to_string(&file)?;
    let parsed: Value = serde_json::from_str(&raw)?;
    Ok(Some(parsed))
}

pub fn read_result(directory: &Path) -> Result<Option<ThreadTransferResult>> {
    match read_artifact_json(directory, RESULT_FILE)? {
        Some(v) => Ok(Some(validate_result(&v)?)),
        None => Ok(None),
    }
}

pub fn read_scenarios(directory: &Path) -> Result<Option<ThreadTransferScenarios>> {
    match read_artifact_json(directory, SCENARIOS_FILE)? {
        Some(v) => Ok(Some(validate_scenarios(&v)?)),
        None => Ok(None),
    }
}

fn format_bytes(bytes: u64) -> String {
    if bytes < 1_024 {
        format!("{bytes} B")
    } else if bytes >= 1_024 * 1_024 {
        format!("{:.2} MiB", (bytes as f64) / 1_024.0 / 1_024.0)
    } else {
        format!("{:.1} KiB", (bytes as f64) / 1_024.0)
    }
}

fn format_thousands(n: u64) -> String {
    let s = n.to_string();
    let mut out = String::with_capacity(s.len() + s.len() / 3);
    for (idx, ch) in s.chars().enumerate() {
        if idx > 0 && (s.len() - idx).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

fn format_value(value: u64, kind: &str) -> String {
    if kind == "bytes" {
        format_bytes(value)
    } else {
        format_thousands(value)
    }
}

fn format_impact(current: u64, baseline: Option<u64>, kind: &str) -> String {
    let Some(base) = baseline else {
        return "—".to_string();
    };
    let delta = (current as i128) - (base as i128);
    let prefix = if delta > 0 {
        "+"
    } else if delta < 0 {
        "−"
    } else {
        ""
    };
    let magnitude = format_value(delta.unsigned_abs() as u64, kind);
    let percent = if base == 0 {
        String::new()
    } else {
        format!(
            " ({prefix}{:.1}%)",
            ((delta as f64) / (base as f64) * 100.0).abs()
        )
    };
    format!("{prefix}{magnitude}{percent}")
}

fn provider_label(provider: &str) -> &'static str {
    if provider == "codex" {
        "Codex"
    } else {
        "Claude"
    }
}

fn render_scenarios(
    current: Option<&ThreadTransferScenarios>,
    baseline: Option<&ThreadTransferScenarios>,
    ceiling_changes: &mut Vec<String>,
) -> (Vec<String>, bool) {
    let Some(current) = current else {
        return (Vec::new(), false);
    };
    let header = [
        "| Provider | Scenario | Metric | Main baseline | This PR | Impact | PR ceiling | |",
        "| --- | --- | --- | ---: | ---: | ---: | ---: | --- |",
    ];
    let mut all = Vec::new();
    let mut notable = Vec::new();
    let mut failed = false;
    let mut without_baseline = 0usize;

    for provider in PROVIDERS {
        let baseline_rows: HashMap<String, &ScenarioRow> = baseline
            .map(|b| {
                b.providers
                    .get(provider)
                    .iter()
                    .map(|row| (scenario_key(&row.phase, &row.metric), row))
                    .collect()
            })
            .unwrap_or_default();
        for row in current.providers.get(provider) {
            let before = baseline_rows.get(&scenario_key(&row.phase, &row.metric)).copied();
            let before_observed = before.filter(|b| b.unit == row.unit).map(|b| b.observed);
            let pass = row.observed <= row.ceiling;
            failed |= !pass;
            if before_observed.is_none() {
                without_baseline += 1;
            }
            let base_str = before_observed
                .map(|v| format_value(v, &row.unit))
                .unwrap_or_else(|| "—".to_string());
            let line = format!(
                "| {} | `{}` | `{}` | {} | {} | {} | {} | {} |",
                provider_label(provider),
                row.phase,
                row.metric,
                base_str,
                format_value(row.observed, &row.unit),
                format_impact(row.observed, before_observed, &row.unit),
                format_value(row.ceiling, &row.unit),
                if pass { "✅" } else { "❌" },
            );
            all.push(line.clone());
            if !pass || before_observed.is_some_and(|b| b != row.observed) {
                notable.push(line);
            }
            if let (Some(_), Some(b)) = (before_observed, before)
                && b.ceiling != row.ceiling
            {
                ceiling_changes.push(format!(
                    "- {} `{}` `{}`: {} → {}",
                    provider_label(provider),
                    row.phase,
                    row.metric,
                    format_value(b.ceiling, &row.unit),
                    format_value(row.ceiling, &row.unit),
                ));
            }
        }
    }

    let compared = all.len().saturating_sub(without_baseline);
    let summary = if baseline.is_none() {
        format!(
            "No `main` baseline exists yet for these {} scenario measurements.",
            all.len()
        )
    } else {
        let mut parts = Vec::new();
        if !notable.is_empty() {
            parts.push(format!(
                "{} of {} scenario measurements changed or failed.",
                notable.len(),
                all.len()
            ));
        } else {
            let prefix = if compared == all.len() { "All " } else { "" };
            parts.push(format!(
                "{prefix}{compared} scenario measurements match `main`."
            ));
        }
        if without_baseline > 0 {
            parts.push(format!("{without_baseline} have no `main` baseline."));
        }
        parts.join(" ")
    };

    let mut lines = vec!["### Other scenarios".to_string(), String::new(), summary];
    if !notable.is_empty() {
        lines.push(String::new());
        lines.extend(header.iter().map(|s| (*s).to_string()));
        lines.extend(notable);
    }
    lines.push(String::new());
    lines.push("<details>".to_string());
    lines.push(format!("<summary>All {} scenario measurements</summary>", all.len()));
    lines.push(String::new());
    lines.extend(header.iter().map(|s| (*s).to_string()));
    lines.extend(all);
    lines.push(String::new());
    lines.push("</details>".to_string());
    lines.push(String::new());

    (lines, failed)
}

pub fn render_comment(
    current: &ThreadTransferResult,
    baseline: Option<&ThreadTransferResult>,
    current_scenarios: Option<&ThreadTransferScenarios>,
    baseline_scenarios: Option<&ThreadTransferScenarios>,
    current_run: &RunInfo,
    baseline_run: Option<&RunInfo>,
) -> String {
    let comparable = baseline.is_some_and(|b| b.scenario == current.scenario);
    let mut rows = Vec::new();
    let mut ceiling_changes = Vec::new();
    let mut failed = false;

    struct MetricRow<'a> {
        label: &'a str,
        kind: &'a str,
        observed: u64,
        ceiling: u64,
        base_pair: Option<(u64, u64)>,
    }

    for provider in PROVIDERS {
        let cur = current.providers.get(provider);
        let base = baseline.filter(|_| comparable).map(|b| b.providers.get(provider));
        let metrics = [
            MetricRow {
                label: "Total thread wire",
                kind: "bytes",
                observed: cur.observed.total_wire_bytes,
                ceiling: cur.ceiling.total_wire_bytes,
                base_pair: base.map(|b| (b.observed.total_wire_bytes, b.ceiling.total_wire_bytes)),
            },
            MetricRow {
                label: "Thread snapshot wire",
                kind: "bytes",
                observed: cur.observed.thread_snapshot_wire_bytes,
                ceiling: cur.ceiling.thread_snapshot_wire_bytes,
                base_pair: base.map(|b| {
                    (
                        b.observed.thread_snapshot_wire_bytes,
                        b.ceiling.thread_snapshot_wire_bytes,
                    )
                }),
            },
            MetricRow {
                label: "Live turn WebSocket wire",
                kind: "bytes",
                observed: cur.observed.measured_turn_web_socket_wire_bytes,
                ceiling: cur.ceiling.measured_turn_web_socket_wire_bytes,
                base_pair: base.map(|b| {
                    (
                        b.observed.measured_turn_web_socket_wire_bytes,
                        b.ceiling.measured_turn_web_socket_wire_bytes,
                    )
                }),
            },
            MetricRow {
                label: "Live turn WebSocket decoded",
                kind: "bytes",
                observed: cur.observed.measured_turn_web_socket_decoded_bytes,
                ceiling: cur.ceiling.measured_turn_web_socket_decoded_bytes,
                base_pair: base.map(|b| {
                    (
                        b.observed.measured_turn_web_socket_decoded_bytes,
                        b.ceiling.measured_turn_web_socket_decoded_bytes,
                    )
                }),
            },
            MetricRow {
                label: "Live turn messages",
                kind: "messages",
                observed: cur.observed.measured_turn_web_socket_messages,
                ceiling: cur.ceiling.measured_turn_web_socket_messages,
                base_pair: base.map(|b| {
                    (
                        b.observed.measured_turn_web_socket_messages,
                        b.ceiling.measured_turn_web_socket_messages,
                    )
                }),
            },
        ];

        for MetricRow {
            label,
            kind,
            observed,
            ceiling,
            base_pair,
        } in metrics
        {
            let baseline_observed = base_pair.map(|(o, _)| o);
            let pass = observed <= ceiling;
            failed |= !pass;
            rows.push(format!(
                "| {} | {} | {} | {} | {} | {} | {} |",
                provider_label(provider),
                label,
                baseline_observed
                    .map(|v| format_value(v, kind))
                    .unwrap_or_else(|| "—".to_string()),
                format_value(observed, kind),
                format_impact(observed, baseline_observed, kind),
                format_value(ceiling, kind),
                if pass { "✅" } else { "❌" },
            ));
            if let Some((_, base_ceiling)) = base_pair
                && base_ceiling != ceiling
            {
                ceiling_changes.push(format!(
                    "- {} {}: {} → {}",
                    provider_label(provider),
                    label,
                    format_value(base_ceiling, kind),
                    format_value(ceiling, kind),
                ));
            }
        }
    }

    let (scenario_lines, scenarios_failed) =
        render_scenarios(current_scenarios, baseline_scenarios, &mut ceiling_changes);
    failed |= scenarios_failed;

    let baseline_link = baseline_run
        .map(|r| format!("[`{}`]({})", &r.sha[..r.sha.len().min(7)], r.url))
        .unwrap_or_else(|| "unavailable".to_string());
    let current_link = format!(
        "[`{}`]({})",
        &current_run.sha[..current_run.sha.len().min(7)],
        current_run.url
    );

    let mut notices = Vec::new();
    if baseline.is_none() {
        notices.push(
            "> ℹ️ No successful `main` baseline artifact is available yet. This run establishes the initial measurement."
                .to_string(),
        );
    } else if !comparable {
        notices.push(
            "> ⚠️ The thread fixture changed, so impact percentages are not directly comparable to the `main` baseline."
                .to_string(),
        );
    } else if baseline_run.is_some_and(|r| !r.matches_base) {
        notices.push(
            "> ℹ️ The exact PR base did not have a successful artifact. Baseline uses the latest successful `main` measurement shown below."
                .to_string(),
        );
    }
    if !ceiling_changes.is_empty() {
        let body = ceiling_changes
            .iter()
            .map(|l| format!("> {l}"))
            .collect::<Vec<_>>()
            .join("\n");
        notices.push(format!(
            "> ⚠️ **This PR changes transfer ceilings:**\n>\n{body}"
        ));
    }

    let mut out = vec![
        COMMENT_MARKER.to_string(),
        result_sha_marker(&current_run.sha),
        "## Thread transfer impact".to_string(),
        String::new(),
        if failed {
            "❌ One or more thread transfer ceilings were exceeded.".to_string()
        } else {
            "✅ Thread transfer remains within every enforced ceiling.".to_string()
        },
    ];
    if !notices.is_empty() {
        out.push(String::new());
        out.extend(notices);
    }
    out.push(String::new());
    out.push("| Provider | Metric | Main baseline | This PR | Impact | PR ceiling | |".to_string());
    out.push("| --- | --- | ---: | ---: | ---: | ---: | --- |".to_string());
    out.extend(rows);
    out.push(String::new());
    out.extend(scenario_lines);
    out.push(format!(
        "Baseline: {baseline_link} · PR result: {current_link} · Source CI: {}",
        current_run.conclusion
    ));
    out.push(String::new());
    out.push("<details>".to_string());
    out.push("<summary>Scenario and decoded snapshot size</summary>".to_string());
    out.push(String::new());
    out.push(format!(
        "{} historical turns, {} command tools per turn, {} retained MCP result per historical turn, and a {} retained result in the measured turn.",
        current.scenario.history_turns,
        current.scenario.history_command_tools_per_turn,
        format_bytes(current.scenario.history_mcp_result_bytes),
        format_bytes(current.scenario.measured_mcp_result_bytes),
    ));
    out.push(String::new());
    for provider in PROVIDERS {
        out.push(format!(
            "- {} decoded thread snapshot: {}",
            provider_label(provider),
            format_bytes(current.providers.get(provider).observed.thread_snapshot_decoded_bytes),
        ));
    }
    out.push(String::new());
    out.push("</details>".to_string());
    out.push(String::new());
    out.push(
        "_Updated in place by a trusted workflow. PR artifacts are strictly validated and never executed._"
            .to_string(),
    );

    out.join("\n")
}
