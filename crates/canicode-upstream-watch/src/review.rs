use std::process::Command;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
struct Assignee {
    name: String,
}

#[derive(Debug, Deserialize)]
struct Trigger {
    kind: String,
    enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspacePolicy {
    enabled: bool,
    default_mode: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Project {
    name: String,
    paused_at: Option<String>,
    archived_at: Option<String>,
    execution_workspace_policy: WorkspacePolicy,
}

#[derive(Debug, Deserialize)]
struct Routine {
    title: String,
    status: String,
    assignee: Assignee,
    triggers: Vec<Trigger>,
    project: Project,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExperimentalSettings {
    enable_isolated_workspaces: bool,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReviewOutput {
    pub routine: String,
    pub isolated: bool,
    pub status: String,
}

pub fn validate_review_state(
    routine_id: &str,
    routine_json: &str,
    settings_json: &str,
) -> Result<ReviewOutput> {
    let state: Routine =
        serde_json::from_str(routine_json).context("invalid JSON response for routine")?;
    let policy = &state.project.execution_workspace_policy;
    let valid_policy = state.title == "Canicode upstream review"
        && state.project.name == "canicode"
        && state.assignee.name == "Engineering lead"
        && policy.enabled
        && policy.default_mode == "isolated_workspace"
        && state
            .triggers
            .iter()
            .all(|t| t.kind != "schedule" || !t.enabled);
    if !valid_policy {
        bail!("Unexpected Canicode review policy");
    }
    if state.status != "active"
        || state.project.paused_at.is_some()
        || state.project.archived_at.is_some()
    {
        bail!("Canicode review paused");
    }
    let settings: ExperimentalSettings =
        serde_json::from_str(settings_json).context("invalid JSON response for settings")?;
    if !settings.enable_isolated_workspaces {
        bail!("Paperclip isolated workspaces are disabled");
    }
    Ok(ReviewOutput {
        routine: routine_id.to_string(),
        isolated: true,
        status: state.status,
    })
}

pub fn run_review(routine: &str, paperclip_bin: &str) -> Result<ReviewOutput> {
    let call = |args: &[&str]| -> Result<String> {
        let mut full_args = args.to_vec();
        full_args.push("--json");
        let output = Command::new(paperclip_bin)
            .args(&full_args)
            .output()
            .with_context(|| format!("failed to execute {paperclip_bin}"))?;
        if !output.status.success() {
            bail!("{paperclip_bin} exited with status {}", output.status);
        }
        String::from_utf8(output.stdout).context("invalid UTF-8 from paperclip")
    };

    let routine_json = call(&["routine", "get", routine])?;
    let settings_json = call(&["instance", "settings:experimental"])?;
    validate_review_state(routine, &routine_json, &settings_json)
}
