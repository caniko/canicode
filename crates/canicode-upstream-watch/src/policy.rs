use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const PINNED_POLICY_V2_ERROR: &str = "Canicode upstream requires a policyVersion 2 package pin";

pub const DEFAULT_COLLECTION_ORDER: &[&str] = &[
    "MiaAI-Lab/m3code",
    "zt-hky/k-code",
    "shuv1337/s2code",
    "pingdotgg/t3code",
];

pub const DEFAULT_FORK_INITIAL_CURSORS: &[(&str, &str)] = &[
    ("MiaAI-Lab/m3code", "b04a1049af3a1d33ac37f7da6d01d90894575278"),
    ("zt-hky/k-code", "6f8e65aabe9b04aa3ba354dd9b6f0b1cf648d302"),
    ("shuv1337/s2code", "07f100a40db03faf381d68427fb757b922be4b72"),
];

pub const DEFAULT_UPSTREAM_TAG: &str = "v0.1.14";
pub const DEFAULT_UPSTREAM_COMMIT: &str = "c0eed7328db2609e5a535be704e90638aef1c111";

pub const DEFAULT_FAST_LANE_SUBJECT_PATTERNS: &[&str] = &[
    r"\bCVE-\d{4}-\d{4,}\b",
    r"\b(?:auth(?:entication|orization)?|DPoP)[ -]bypass\b",
    r"\b(?:bypass(?:es|ed|ing)?)[ -](?:auth(?:entication|orization)?|DPoP)\b",
    r"\b(?:secrets?[ -]leak(?:s|age|ed|ing)?|leak(?:s|ed|ing)?[ -]secrets?)\b",
    r"\bSQLite[ -](?:database[ -])?corruption\b",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanicodeBaseline {
    pub upstream_tag: String,
    pub upstream_commit: String,
    pub effect_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryPolicy {
    #[serde(default)]
    pub order: usize,
    pub url: String,
    pub default_branch: String,
    pub track: String,
    #[serde(default)]
    pub watch_ghsa: bool,
    #[serde(default)]
    pub watch_stable_tags: bool,
    #[serde(default)]
    pub watch_all_tags: bool,
    #[serde(default)]
    pub watched_branch_patterns: Vec<String>,
    #[serde(default)]
    pub initial_cursors: BTreeMap<String, String>,
    #[serde(default)]
    pub emit_main_commits: Option<bool>,
    #[serde(default)]
    pub exclude_upstream_main: bool,
    #[serde(default)]
    pub exclude_canicode_main: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FastLaneP0 {
    #[serde(default)]
    pub kinds: Vec<String>,
    #[serde(default)]
    pub subject_patterns: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassificationRules {
    #[serde(default)]
    pub fast_lane_p0: Option<FastLaneP0>,
    #[serde(default)]
    pub security_mandatory_path_globs: Vec<String>,
    #[serde(default)]
    pub platform_coordination_path_globs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchPolicy {
    pub schema_version: u32,
    pub policy_version: u32,
    #[serde(default)]
    pub fork_sync_cadence_days: Option<u32>,
    #[serde(default)]
    pub wave_target_policy: Option<String>,
    #[serde(default)]
    pub collection_order: Vec<String>,
    pub canicode_baseline: CanicodeBaseline,
    pub repositories: BTreeMap<String, RepositoryPolicy>,
    #[serde(default)]
    pub classification_rules: Option<ClassificationRules>,
}

impl WatchPolicy {
    pub fn load(path: &Path) -> Result<Self> {
        let raw = fs::read_to_string(path)
            .with_context(|| format!("failed to read policy at {}", path.display()))?;
        let policy: Self = serde_json::from_str(&raw)
            .with_context(|| format!("failed to parse policy at {}", path.display()))?;
        Ok(policy)
    }

    pub fn forks(&self) -> Vec<String> {
        if self.collection_order.len() > 1 {
            self.collection_order[..self.collection_order.len() - 1].to_vec()
        } else {
            DEFAULT_COLLECTION_ORDER[..DEFAULT_COLLECTION_ORDER.len() - 1]
                .iter()
                .map(|s| (*s).to_string())
                .collect()
        }
    }

    pub fn initial_cursor(&self, repo: &str) -> Option<String> {
        self.repositories
            .get(repo)
            .and_then(|r| r.initial_cursors.get("refs/heads/main"))
            .cloned()
            .or_else(|| {
                DEFAULT_FORK_INITIAL_CURSORS
                    .iter()
                    .find(|(r, _)| *r == repo)
                    .map(|(_, sha)| (*sha).to_string())
            })
    }

    pub fn fast_lane_patterns(&self) -> Vec<String> {
        self.classification_rules
            .as_ref()
            .and_then(|r| r.fast_lane_p0.as_ref())
            .filter(|f| !f.subject_patterns.is_empty())
            .map(|f| f.subject_patterns.clone())
            .unwrap_or_else(|| {
                DEFAULT_FAST_LANE_SUBJECT_PATTERNS
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect()
            })
    }
}

pub fn assert_pinned_policy_v2(value: &Value) -> Result<()> {
    let ok = value.as_object().is_some_and(|obj| {
        obj.get("policyVersion").and_then(Value::as_u64) == Some(2)
            && obj.get("forkSyncCadenceDays").and_then(Value::as_u64) == Some(4)
            && obj.get("waveTargetPolicy").and_then(Value::as_str) == Some("latest-stable-tag")
    });
    if !ok {
        bail!("{PINNED_POLICY_V2_ERROR}");
    }
    Ok(())
}

fn strip_baseline_fields(value: &Value) -> Value {
    let mut cloned = value.clone();
    if let Some(obj) = cloned.as_object_mut()
        && let Some(baseline) = obj
            .get_mut("canicodeBaseline")
            .and_then(Value::as_object_mut)
    {
        baseline.remove("upstreamTag");
        baseline.remove("upstreamCommit");
    }
    cloned
}

pub fn policies_match_ignoring_baseline(live_policy: &Value, pinned_policy: &Value) -> bool {
    strip_baseline_fields(live_policy) == strip_baseline_fields(pinned_policy)
}

pub fn parse_stable_semver_tag(tag: &str) -> Option<(u64, u64, u64)> {
    let stripped = tag.strip_prefix('v')?;
    let mut parts = stripped.split('.');
    let major = parts.next()?;
    let minor = parts.next()?;
    let patch = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    for part in [major, minor, patch] {
        if part.is_empty() || (part.len() > 1 && part.starts_with('0')) {
            return None;
        }
        if !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
    }
    Some((major.parse().ok()?, minor.parse().ok()?, patch.parse().ok()?))
}

pub fn semver_after(candidate: &str, baseline: &str) -> bool {
    match (
        parse_stable_semver_tag(candidate),
        parse_stable_semver_tag(baseline),
    ) {
        (Some(a), Some(b)) => a > b,
        _ => false,
    }
}

pub fn select_next_stable_tag(tags: &[String], base_tag: &str) -> Option<String> {
    let base = parse_stable_semver_tag(base_tag)?;
    let mut best: Option<(String, (u64, u64, u64))> = None;
    for raw in tags {
        let tag = raw.trim();
        let Some(ver) = parse_stable_semver_tag(tag) else {
            continue;
        };
        if ver <= base {
            continue;
        }
        if best.as_ref().is_none_or(|(_, b)| ver > *b) {
            best = Some((tag.to_string(), ver));
        }
    }
    best.map(|(tag, _)| tag)
}
