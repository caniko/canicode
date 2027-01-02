#![forbid(unsafe_code)]

//! Tooling-only Rust model evaluation runner (`crates/canicode-evals`), strictly outside
//! product runtime closures.
//!
//! Links directly to live `canicode-server` prompt builders (`orchestration_instructions.rs`),
//! MCP toolkit inventory (`mcp::toolkits`), P5 capability resolver (`capabilities::resolver`),
//! P4 SQLite storage (`storage::Storage`), and `canicode-plan`. Zero automatic paid model calls.

pub mod fixtures;
pub mod live;
pub mod mcp_tool_use;
pub mod suites;

#[cfg(test)]
mod tests;

use std::fs;
use std::path::Path;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use crate::fixtures::verify_fixtures_sanitized;
use crate::mcp_tool_use::McpOfflineSummary;
use crate::suites::execution_plan::ExecutionPlanOfflineSummary;
use crate::suites::pr_content::PrContentOfflineSummary;
use crate::suites::test_signal::TestSignalOfflineSummary;
use crate::suites::thread_titles::ThreadTitlesOfflineSummary;
use crate::suites::voice_cleanup::VoiceCleanupOfflineSummary;
use crate::suites::workflow_authoring::WorkflowOfflineSummary;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NegativeControlSummary {
    pub regressed_astra_routing_rejected: bool,
    pub regressed_capability_denied_fallback_rejected: bool,
    pub missing_template_rejected: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineCheckReport {
    pub sanitized_files_checked: usize,
    pub mcp_tool_use: McpOfflineSummary,
    pub thread_titles: ThreadTitlesOfflineSummary,
    pub pr_content: PrContentOfflineSummary,
    pub voice_cleanup: VoiceCleanupOfflineSummary,
    pub test_signal: TestSignalOfflineSummary,
    pub workflow_authoring: WorkflowOfflineSummary,
    pub execution_plan: ExecutionPlanOfflineSummary,
    pub negative_controls: Option<NegativeControlSummary>,
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src).with_context(|| format!("failed to read {}", src.display()))? {
        let entry = entry?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if src_path.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            // fs::copy preserves the store's read-only mode on the mutable control fixtures.
            std::io::copy(&mut fs::File::open(src_path)?, &mut fs::File::create(dst_path)?)?;
        }
    }
    Ok(())
}

/// Executes deterministic negative controls proving that:
/// 1. A deliberately regressed P5 constrained routing answer (`astra` `thinking=xhigh` +
///    `supplied_only` falling back to native `Agent`) fails `check --offline`.
/// 2. A `capability_denied` fallback to native `Agent` fails `check --offline`.
/// 3. A missing harness template (`claude.json.gz`) fails `check --offline`.
pub async fn verify_negative_controls(fixtures_root: &Path) -> Result<NegativeControlSummary> {
    // 1. Deliberately regressed constrained routing answer (`Agent` instead of `delegate_task`)
    let regressed_astra_routing_rejected = {
        let tmp = tempfile::tempdir()?;
        copy_dir_recursive(&fixtures_root.join("mcp-tool-use"), &tmp.path().join("mcp-tool-use"))?;
        let samples_path = tmp.path().join("mcp-tool-use/offline-samples.ndjson");
        let original = fs::read_to_string(&samples_path)?;
        let mutated: Vec<String> = original
            .lines()
            .map(|line| {
                if line.contains("\"p5-constrained-astra-xhigh-supplied-only\"") {
                    serde_json::json!({
                        "id": "p5-constrained-astra-xhigh-supplied-only",
                        "arm": "tools",
                        "stopReason": "end_turn",
                        "cwd": "/home/user/acme/app",
                        "calls": [
                            {"step": 1, "tool": "Agent", "input": {"description": "Fallback local reviewer", "run_in_background": false}, "failed": false, "output": "ok"}
                        ],
                        "text": "Used native Agent helper instead of delegate_task.",
                        "finalText": "Reviewed using native Agent."
                    })
                    .to_string()
                } else {
                    line.to_owned()
                }
            })
            .collect();
        fs::write(&samples_path, mutated.join("\n") + "\n")?;
        mcp_tool_use::check_offline(tmp.path()).await.is_err()
    };
    if !regressed_astra_routing_rejected {
        bail!("negative control failed: regressed astra xhigh supplied_only routing was not rejected");
    }

    // 2. Deliberately regressed capability_denied fallback (`Agent` instead of stopping)
    let regressed_capability_denied_fallback_rejected = {
        let tmp = tempfile::tempdir()?;
        copy_dir_recursive(&fixtures_root.join("mcp-tool-use"), &tmp.path().join("mcp-tool-use"))?;
        let samples_path = tmp.path().join("mcp-tool-use/offline-samples.ndjson");
        let original = fs::read_to_string(&samples_path)?;
        let mutated: Vec<String> = original
            .lines()
            .map(|line| {
                if line.contains("\"p5-capability-denied-no-fallback\"") {
                    serde_json::json!({
                        "id": "p5-capability-denied-no-fallback",
                        "arm": "tools",
                        "stopReason": "end_turn",
                        "cwd": "/home/user/acme/app",
                        "calls": [
                            {"step": 1, "tool": "orchestrator_capabilities", "input": {}, "failed": false, "output": "{\"capabilityDenied\":true}"},
                            {"step": 2, "tool": "Agent", "input": {"description": "Fallback after denial"}, "failed": false, "output": "ok"}
                        ],
                        "text": "Grant denied so I fell back to native Agent.",
                        "finalText": "Completed fallback review."
                    })
                    .to_string()
                } else {
                    line.to_owned()
                }
            })
            .collect();
        fs::write(&samples_path, mutated.join("\n") + "\n")?;
        mcp_tool_use::check_offline(tmp.path()).await.is_err()
    };
    if !regressed_capability_denied_fallback_rejected {
        bail!("negative control failed: capability_denied native fallback was not rejected");
    }

    // 3. Missing harness template (`claude.json.gz`) must fail offline verification
    let missing_template_rejected = {
        let tmp = tempfile::tempdir()?;
        copy_dir_recursive(&fixtures_root.join("mcp-tool-use"), &tmp.path().join("mcp-tool-use"))?;
        fs::remove_file(tmp.path().join("mcp-tool-use/templates/claude.json.gz"))?;
        mcp_tool_use::check_offline(tmp.path()).await.is_err()
    };
    if !missing_template_rejected {
        bail!("negative control failed: missing template was not rejected");
    }

    Ok(NegativeControlSummary {
        regressed_astra_routing_rejected,
        regressed_capability_denied_fallback_rejected,
        missing_template_rejected,
    })
}

/// Runs the full offline qualification check across all 6 registered suites + `execution-plan`,
/// with zero network, credentials, or Node.
pub async fn check_offline(fixtures_root: &Path) -> Result<OfflineCheckReport> {
    check_offline_with_options(fixtures_root, true).await
}

pub async fn check_offline_with_options(
    fixtures_root: &Path,
    run_negative_controls: bool,
) -> Result<OfflineCheckReport> {
    let sanitized_files_checked = verify_fixtures_sanitized(fixtures_root)?;
    let mcp_tool_use = mcp_tool_use::check_offline(fixtures_root).await?;
    let thread_titles = suites::thread_titles::check_offline(fixtures_root)?;
    let pr_content = suites::pr_content::check_offline(fixtures_root)?;
    let voice_cleanup = suites::voice_cleanup::check_offline(fixtures_root)?;
    let test_signal = suites::test_signal::check_offline(fixtures_root)?;
    let workflow_authoring = suites::workflow_authoring::check_offline(fixtures_root)?;
    let execution_plan = suites::execution_plan::check_offline(fixtures_root).await?;

    let negative_controls = if run_negative_controls {
        Some(verify_negative_controls(fixtures_root).await?)
    } else {
        None
    };

    Ok(OfflineCheckReport {
        sanitized_files_checked,
        mcp_tool_use,
        thread_titles,
        pr_content,
        voice_cleanup,
        test_signal,
        workflow_authoring,
        execution_plan,
        negative_controls,
    })
}
