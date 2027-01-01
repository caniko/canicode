use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};
use chrono::Utc;
use globset::{Glob, GlobSetBuilder};
use serde::{Deserialize, Serialize};

use crate::policy::{WatchPolicy, parse_stable_semver_tag};

const DEFAULT_SECURITY_GLOBS: &[&str] = &[
    "**/auth/**",
    "**/*Auth*",
    "**/*[dD][pP][oO][pP]*",
    "**/[sS]ecrets/**",
    "**/*[sS]ecret*",
    "**/*[iI]ngress*",
    "**/[iI]ngress/**",
    "packages/contracts/**",
    "apps/server/src/persistence/Migrations/**",
    "**/*CloudflareAccess*",
    "**/*[eE]gress*",
    "**/[eE]gress/**",
    "scripts/guardrails/**",
];

const DEFAULT_PLATFORM_GLOBS: &[&str] = &[
    "flake.nix",
    "flake.lock",
    "simit.toml",
    "Cargo.lock",
    "nix/**",
    "pnpm-workspace.yaml",
];

#[derive(Debug, Clone)]
pub struct WavePreflightOptions {
    pub base_tag: String,
    pub target_tag: String,
    pub repo_dir: PathBuf,
    pub canicode_ref: String,
    pub s2code_ref: String,
    pub m3code_ref: String,
    pub policy_path: Option<PathBuf>,
    pub generated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WavePreflightTotals {
    pub commit_count: usize,
    pub changed_files: usize,
    pub excluded_files: usize,
    pub active_files: usize,
    pub added_files: usize,
    pub modified_files: usize,
    pub deleted_files: usize,
    pub canicode_divergence_commits: usize,
    pub canicode_hotspot_files: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrossCompanyGates {
    pub security_review_required: bool,
    pub platform_review_required: bool,
    pub security_ticket_team: Option<String>,
    pub platform_ticket_team: Option<String>,
    pub security_matched_count: usize,
    pub platform_matched_count: usize,
    pub policy_source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaveGuardrails {
    pub security_review_required: bool,
    pub platform_review_required: bool,
    pub cross_company_gates: CrossCompanyGates,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubsystemPacket {
    pub id: String,
    pub title: String,
    pub file_count: usize,
    pub added_count: usize,
    pub modified_count: usize,
    pub deleted_count: usize,
    pub hotspot_count: usize,
    pub active_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WavePreflightReport {
    pub schema_version: u32,
    pub base_tag: String,
    pub base_commit: String,
    pub target_tag: String,
    pub target_commit: String,
    pub canicode_ref: String,
    pub canicode_head: String,
    pub generated_at: String,
    pub totals: WavePreflightTotals,
    pub guardrails: WaveGuardrails,
    pub subsystem_packets: Vec<SubsystemPacket>,
}

fn git_capture(repo_dir: &Path, args: &[&str]) -> Result<String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo_dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .output()
        .with_context(|| format!("failed to spawn git {}", args.join(" ")))?;
    if !out.status.success() {
        bail!(
            "git {} exited with {}: {}",
            args.join(" "),
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn is_auto_excluded(path: &str) -> bool {
    let prefixes = [
        ".repos/",
        "apps/watch/",
        "apps/mobile-nitro/",
        "infra/relay/",
        "apps/marketing/",
    ];
    prefixes.iter().any(|p| path.starts_with(p))
        || path.contains("/ios/")
        || path.contains(".ios.")
        || path.starts_with("apps/desktop/electron-builder")
        || path.starts_with("apps/desktop/src/main/autoUpdater")
}

fn classify_packet(path: &str) -> (&'static str, &'static str) {
    if path.starts_with("apps/server/") || path.starts_with("crates/canicode-server/") {
        ("server/orchestration", "Server & orchestration")
    } else if path.starts_with("packages/provider-") || path.contains("provider") {
        ("providers/acp/omp", "Providers, ACP & OMP")
    } else if path.starts_with("apps/web/") || path.starts_with("crates/canicode-web/") {
        ("web/ui", "Web UI")
    } else if path.starts_with("apps/mobile/") {
        ("mobile/android", "Mobile Android")
    } else if path.starts_with("apps/desktop/") || path.starts_with("crates/canicode-gpui/") {
        ("desktop/tauri", "Desktop")
    } else {
        ("shared/tests", "Shared & tests")
    }
}

fn build_globset(globs: &[String]) -> globset::GlobSet {
    let mut builder = GlobSetBuilder::new();
    for g in globs {
        if let Ok(compiled) = Glob::new(g) {
            builder.add(compiled);
        }
    }
    builder.build().expect("valid globset")
}

pub fn generate_wave_preflight(opts: &WavePreflightOptions) -> Result<WavePreflightReport> {
    if parse_stable_semver_tag(&opts.base_tag).is_none() {
        bail!("invalid --base-tag '{}'", opts.base_tag);
    }
    if parse_stable_semver_tag(&opts.target_tag).is_none() {
        bail!("invalid --target-tag '{}'", opts.target_tag);
    }

    let base_commit = git_capture(
        &opts.repo_dir,
        &["rev-parse", "--verify", &format!("{}^{{commit}}", opts.base_tag)],
    )?
    .trim()
    .to_string();
    let target_commit = git_capture(
        &opts.repo_dir,
        &["rev-parse", "--verify", &format!("{}^{{commit}}", opts.target_tag)],
    )?
    .trim()
    .to_string();
    let canicode_head = git_capture(
        &opts.repo_dir,
        &["rev-parse", "--verify", &format!("{}^{{commit}}", opts.canicode_ref)],
    )?
    .trim()
    .to_string();

    let commit_count: usize = git_capture(
        &opts.repo_dir,
        &["rev-list", "--count", &format!("{base_commit}..{target_commit}")],
    )?
    .trim()
    .parse()
    .unwrap_or(0);

    let canicode_divergence_commits: usize = git_capture(
        &opts.repo_dir,
        &["rev-list", "--count", &format!("{base_commit}..{canicode_head}")],
    )?
    .trim()
    .parse()
    .unwrap_or(0);

    let upstream_diff = git_capture(
        &opts.repo_dir,
        &["diff", "--name-status", "--no-renames", &base_commit, &target_commit],
    )?;
    let canicode_diff = git_capture(
        &opts.repo_dir,
        &["diff", "--name-only", "--no-renames", &base_commit, &canicode_head],
    )?;
    let canicode_touched: BTreeSet<String> = canicode_diff
        .lines()
        .filter(|l| !l.is_empty())
        .map(str::to_string)
        .collect();

    let (sec_globs, plat_globs, policy_source) = match &opts.policy_path {
        Some(path) if path.exists() => {
            let p = WatchPolicy::load(path)?;
            let rules = p.classification_rules.unwrap_or(crate::policy::ClassificationRules {
                fast_lane_p0: None,
                security_mandatory_path_globs: Vec::new(),
                platform_coordination_path_globs: Vec::new(),
            });
            let sg = if rules.security_mandatory_path_globs.is_empty() {
                DEFAULT_SECURITY_GLOBS.iter().map(|s| (*s).to_string()).collect()
            } else {
                rules.security_mandatory_path_globs
            };
            let pg = if rules.platform_coordination_path_globs.is_empty() {
                DEFAULT_PLATFORM_GLOBS.iter().map(|s| (*s).to_string()).collect()
            } else {
                rules.platform_coordination_path_globs
            };
            (sg, pg, path.display().to_string())
        }
        _ => (
            DEFAULT_SECURITY_GLOBS.iter().map(|s| (*s).to_string()).collect(),
            DEFAULT_PLATFORM_GLOBS.iter().map(|s| (*s).to_string()).collect(),
            "builtin-defaults".to_string(),
        ),
    };
    let sec_set = build_globset(&sec_globs);
    let plat_set = build_globset(&plat_globs);

    let mut changed_files = 0usize;
    let mut excluded_files = 0usize;
    let mut active_files = 0usize;
    let mut added_files = 0usize;
    let mut modified_files = 0usize;
    let mut deleted_files = 0usize;
    let mut hotspots = 0usize;
    let mut sec_matches = 0usize;
    let mut plat_matches = 0usize;

    let mut packets: BTreeMap<&'static str, SubsystemPacket> = BTreeMap::new();

    for line in upstream_diff.lines() {
        let mut parts = line.split('\t');
        let (Some(status), Some(path)) = (parts.next(), parts.next()) else {
            continue;
        };
        changed_files += 1;
        if is_auto_excluded(path) {
            excluded_files += 1;
            continue;
        }
        active_files += 1;
        match status {
            "A" => added_files += 1,
            "D" => deleted_files += 1,
            _ => modified_files += 1,
        }
        let is_hotspot = canicode_touched.contains(path);
        if is_hotspot {
            hotspots += 1;
        }
        if sec_set.is_match(path) {
            sec_matches += 1;
        }
        if plat_set.is_match(path) {
            plat_matches += 1;
        }

        let (id, title) = classify_packet(path);
        let entry = packets.entry(id).or_insert_with(|| SubsystemPacket {
            id: id.to_string(),
            title: title.to_string(),
            file_count: 0,
            added_count: 0,
            modified_count: 0,
            deleted_count: 0,
            hotspot_count: 0,
            active_paths: Vec::new(),
        });
        entry.file_count += 1;
        match status {
            "A" => entry.added_count += 1,
            "D" => entry.deleted_count += 1,
            _ => entry.modified_count += 1,
        }
        if is_hotspot {
            entry.hotspot_count += 1;
        }
        entry.active_paths.push(path.to_string());
    }

    let security_review_required = sec_matches > 0;
    let platform_review_required = plat_matches > 0;

    Ok(WavePreflightReport {
        schema_version: 1,
        base_tag: opts.base_tag.clone(),
        base_commit,
        target_tag: opts.target_tag.clone(),
        target_commit,
        canicode_ref: opts.canicode_ref.clone(),
        canicode_head,
        generated_at: opts
            .generated_at
            .clone()
            .unwrap_or_else(|| Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()),
        totals: WavePreflightTotals {
            commit_count,
            changed_files,
            excluded_files,
            active_files,
            added_files,
            modified_files,
            deleted_files,
            canicode_divergence_commits,
            canicode_hotspot_files: hotspots,
        },
        guardrails: WaveGuardrails {
            security_review_required,
            platform_review_required,
            cross_company_gates: CrossCompanyGates {
                security_review_required,
                platform_review_required,
                security_ticket_team: security_review_required.then(|| "SEC".to_string()),
                platform_ticket_team: platform_review_required.then(|| "CAN".to_string()),
                security_matched_count: sec_matches,
                platform_matched_count: plat_matches,
                policy_source,
            },
        },
        subsystem_packets: packets.into_values().collect(),
    })
}

pub fn render_wave_preflight_markdown(report: &WavePreflightReport) -> String {
    let mut lines = vec![
        format!("# Wave preflight: {} -> {}", report.base_tag, report.target_tag),
        String::new(),
        format!("- Base commit: `{}`", report.base_commit),
        format!("- Target commit: `{}`", report.target_commit),
        format!("- Canicode head ({}): `{}`", report.canicode_ref, report.canicode_head),
        format!(
            "- Commits: {} | Active files: {} (excluded: {}) | Hotspots: {}",
            report.totals.commit_count,
            report.totals.active_files,
            report.totals.excluded_files,
            report.totals.canicode_hotspot_files,
        ),
        format!(
            "- Security review required: {} | Platform review required: {}",
            report.guardrails.security_review_required,
            report.guardrails.platform_review_required,
        ),
        String::new(),
        "## Subsystem packets".to_string(),
        String::new(),
    ];
    for pkt in &report.subsystem_packets {
        lines.push(format!(
            "- **{}** (`{}`): {} files (+{} ~{} -{}, {} hotspots)",
            pkt.title,
            pkt.id,
            pkt.file_count,
            pkt.added_count,
            pkt.modified_count,
            pkt.deleted_count,
            pkt.hotspot_count
        ));
    }
    lines.push(String::new());
    lines.join("\n")
}

pub fn write_preflight_outputs(
    report: &WavePreflightReport,
    json_out: Option<&Path>,
    md_out: Option<&Path>,
) -> Result<()> {
    if let Some(path) = json_out {
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)?;
        }
        fs::write(path, serde_json::to_string_pretty(report)?)?;
    }
    if let Some(path) = md_out {
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)?;
        }
        fs::write(path, render_wave_preflight_markdown(report))?;
    }
    Ok(())
}
