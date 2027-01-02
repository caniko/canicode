use std::collections::{BTreeMap, HashSet};

use anyhow::{Result, bail};
use chrono::{DateTime, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::policy::{
    CanicodeBaseline, DEFAULT_COLLECTION_ORDER, DEFAULT_FAST_LANE_SUBJECT_PATTERNS,
    parse_stable_semver_tag, semver_after,
};

pub const ARCHIVE_LIMIT: usize = 8 * 1024 * 1024;
pub const MANIFEST_LIMIT: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefCursor {
    pub tip: String,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GhsaCursor {
    pub latest_updated_at: Option<String>,
    pub seen_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub history_complete: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaveTarget {
    pub base_tag: String,
    pub base_commit: String,
    pub target_tag: String,
    pub target_commit: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaveReference {
    pub repo: String,
    pub merge: String,
    pub commits: Vec<String>,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkMember {
    pub sha: String,
    pub patch_id: String,
    pub title: String,
    pub severity: String,
    pub refs: Vec<String>,
    pub relevant_paths: Vec<String>,
    pub excluded_paths: Vec<String>,
    pub exclusion_rules: Vec<String>,
    pub security_review_required: bool,
    pub platform_review_required: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitCandidate {
    pub candidate_id: String,
    pub repo: String,
    pub title: String,
    pub policy_version: u32,
    pub sha: String,
    pub members: Vec<ForkMember>,
    pub also_seen_in: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum Candidate {
    #[serde(rename = "commit")]
    Commit {
        #[serde(rename = "candidateId")]
        candidate_id: String,
        repo: String,
        title: String,
        #[serde(rename = "policyVersion")]
        policy_version: u32,
        sha: String,
        members: Vec<ForkMember>,
        also_seen_in: Vec<String>,
    },
    #[serde(rename = "signature")]
    Signature {
        #[serde(rename = "candidateId")]
        candidate_id: String,
        repo: String,
        title: String,
        #[serde(rename = "policyVersion")]
        policy_version: u32,
        sha: String,
        severity: String,
    },
    #[serde(rename = "security_advisory")]
    SecurityAdvisory {
        #[serde(rename = "candidateId")]
        candidate_id: String,
        repo: String,
        title: String,
        #[serde(rename = "policyVersion")]
        policy_version: u32,
        #[serde(rename = "advisoryId")]
        advisory_id: String,
        #[serde(rename = "updatedAt")]
        updated_at: String,
        severity: String,
        #[serde(rename = "securityReviewRequired")]
        security_review_required: bool,
    },
    #[serde(rename = "ref_rewritten")]
    RefRewritten {
        #[serde(rename = "candidateId")]
        candidate_id: String,
        repo: String,
        title: String,
        #[serde(rename = "policyVersion")]
        policy_version: u32,
        #[serde(rename = "ref")]
        git_ref: String,
        #[serde(rename = "oldTip")]
        old_tip: String,
        #[serde(rename = "newTip")]
        new_tip: String,
        severity: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanErrorEntry {
    pub repo: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchManifest {
    pub schema_version: u32,
    pub policy_version: u32,
    pub generated_at: String,
    pub scan_complete: bool,
    pub errors: Vec<ScanErrorEntry>,
    pub canicode_head: String,
    pub commits_behind_main: u64,
    pub wave: Option<WaveTarget>,
    pub references: Vec<WaveReference>,
    pub canicode_baseline: CanicodeBaseline,
    pub ref_cursors: BTreeMap<String, BTreeMap<String, RefCursor>>,
    pub ghsa_cursors: BTreeMap<String, GhsaCursor>,
    pub candidates: Vec<Candidate>,
}

pub fn is_valid_timestamp(s: &str) -> bool {
    let re = Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$").unwrap();
    if !re.is_match(s) || s.starts_with("0000") {
        return false;
    }
    let Ok(dt) = s.parse::<DateTime<Utc>>() else {
        return false;
    };
    dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string() == s
}

pub fn is_valid_oid(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64) && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_advisory(s: &str) -> bool {
    Regex::new(r"(?i)^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$")
        .unwrap()
        .is_match(s)
}

pub fn is_valid_repo(s: &str) -> bool {
    Regex::new(r"^[\w.-]+/[\w.-]+$").unwrap().is_match(s)
}

pub fn is_valid_ref(s: &str) -> bool {
    !s.is_empty() && !s.chars().any(|c| c < ' ' || c == '\x7f')
}

pub fn is_tag(s: &str) -> bool {
    parse_stable_semver_tag(s).is_some()
}

pub fn read_manifest(raw: &[u8]) -> Result<WatchManifest> {
    if raw.len() > MANIFEST_LIMIT {
        bail!("output exceeds {MANIFEST_LIMIT} bytes");
    }
    let text = std::str::from_utf8(raw).map_err(|_| anyhow::anyhow!("invalid UTF-8"))?;
    let data: WatchManifest =
        serde_json::from_str(text).map_err(|_| anyhow::anyhow!("invalid or incomplete upstream manifest"))?;
    validate_manifest(&data)?;
    Ok(data)
}

pub fn validate_manifest(data: &WatchManifest) -> Result<()> {
    if data.schema_version != 1
        || data.policy_version != 2
        || !data.scan_complete
        || !data.errors.is_empty()
        || !is_valid_timestamp(&data.generated_at)
        || !is_valid_oid(&data.canicode_head)
        || !is_tag(&data.canicode_baseline.upstream_tag)
        || !is_valid_oid(&data.canicode_baseline.upstream_commit)
        || data.canicode_baseline.effect_version.trim().is_empty()
    {
        bail!("invalid or incomplete upstream manifest");
    }

    for (repo, cursors) in &data.ref_cursors {
        if !is_valid_repo(repo) {
            bail!("invalid ref cursor");
        }
        for (r, cur) in cursors {
            if !is_valid_ref(r)
                || !is_valid_oid(&cur.tip)
                || !matches!(cur.status.as_str(), "active" | "rewritten" | "deleted")
            {
                bail!("invalid ref cursor");
            }
        }
    }

    for (repo, cur) in &data.ghsa_cursors {
        if !is_valid_repo(repo) {
            bail!("invalid GHSA cursor");
        }
        if let Some(ts) = &cur.latest_updated_at {
            if !is_valid_timestamp(ts) {
                bail!("invalid GHSA cursor");
            }
        } else if !cur.seen_ids.is_empty() {
            bail!("invalid GHSA cursor");
        }
        if !cur.seen_ids.iter().all(|id| is_valid_advisory(id)) {
            bail!("invalid GHSA cursor");
        }
    }

    if let Some(wave) = &data.wave
        && (!is_tag(&wave.base_tag)
            || !is_tag(&wave.target_tag)
            || !is_valid_oid(&wave.base_commit)
            || !is_valid_oid(&wave.target_commit)
            || wave.base_tag != data.canicode_baseline.upstream_tag
            || wave.base_commit != data.canicode_baseline.upstream_commit
            || !semver_after(&wave.target_tag, &wave.base_tag))
    {
        bail!("invalid wave");
    }

    for reference in &data.references {
        if !is_valid_repo(&reference.repo)
            || !is_valid_oid(&reference.merge)
            || !reference.commits.iter().all(|c| is_valid_oid(c))
            || !reference.paths.iter().all(|p| !p.is_empty())
        {
            bail!("invalid wave reference in upstream manifest");
        }
    }

    let forks = &DEFAULT_COLLECTION_ORDER[..DEFAULT_COLLECTION_ORDER.len() - 1];
    let fast_lane_regexes: Vec<Regex> = DEFAULT_FAST_LANE_SUBJECT_PATTERNS
        .iter()
        .map(|p| Regex::new(&format!("(?i){p}")).unwrap())
        .collect();

    let mut ids = HashSet::new();
    let mut patches = HashSet::new();
    let mut member_shas = HashSet::new();
    let mut order: isize = -1;

    for cand in &data.candidates {
        match cand {
            Candidate::Commit {
                candidate_id,
                repo,
                policy_version,
                sha,
                members,
                also_seen_in,
                ..
            } => {
                if *policy_version != 2 || !is_valid_oid(sha) || members.is_empty() {
                    bail!("invalid fork candidate in upstream manifest");
                }
                let Some(idx) = forks.iter().position(|r| r == repo) else {
                    bail!("invalid fork candidate in upstream manifest");
                };
                if (idx as isize) < order {
                    bail!("invalid fork candidate in upstream manifest");
                }
                for seen in also_seen_in {
                    let Some(seen_idx) = forks.iter().position(|r| r == seen) else {
                        bail!("invalid fork candidate in upstream manifest");
                    };
                    if seen_idx <= idx {
                        bail!("invalid fork candidate in upstream manifest");
                    }
                }
                order = idx as isize;
                for m in members {
                    if !is_valid_oid(&m.sha)
                        || !is_valid_oid(&m.patch_id)
                        || !matches!(m.severity.as_str(), "P0" | "P1")
                        || m.relevant_paths.is_empty()
                        || m.refs.is_empty()
                        || !m.refs.iter().all(|r| is_valid_ref(r))
                        || !m.relevant_paths.iter().all(|p| !p.is_empty())
                    {
                        bail!("invalid fork candidate in upstream manifest");
                    }
                    if !member_shas.insert(m.sha.clone()) || !patches.insert(m.patch_id.clone()) {
                        bail!("duplicate patch in upstream manifest");
                    }
                }
                let expected_id = format!("v2:{repo}:commit:{sha}");
                if candidate_id != &expected_id || !ids.insert(candidate_id.clone()) {
                    bail!("invalid or duplicate candidate in upstream manifest");
                }
            }
            Candidate::Signature {
                candidate_id,
                repo,
                title,
                policy_version,
                sha,
                severity,
            } => {
                if *policy_version != 2 || !is_valid_oid(sha) || severity != "P0" {
                    bail!("invalid signature candidate in upstream manifest");
                }
                if !fast_lane_regexes.iter().any(|re| re.is_match(title)) {
                    bail!("unrecognized fast-lane signature in upstream manifest");
                }
                let expected_id = format!("v2:{repo}:signature:{sha}");
                if !DEFAULT_COLLECTION_ORDER.contains(&repo.as_str())
                    || candidate_id != &expected_id
                    || !ids.insert(candidate_id.clone())
                {
                    bail!("invalid or duplicate candidate in upstream manifest");
                }
            }
            Candidate::SecurityAdvisory {
                candidate_id,
                repo,
                policy_version,
                advisory_id,
                updated_at,
                severity,
                security_review_required,
                ..
            } => {
                if *policy_version != 2
                    || !is_valid_advisory(advisory_id)
                    || !is_valid_timestamp(updated_at)
                    || severity != "P0"
                    || !*security_review_required
                {
                    bail!("invalid advisory candidate in upstream manifest");
                }
                let expected_id = format!("v2:{repo}:security_advisory:{advisory_id}");
                if !DEFAULT_COLLECTION_ORDER.contains(&repo.as_str())
                    || candidate_id != &expected_id
                    || !ids.insert(candidate_id.clone())
                {
                    bail!("invalid or duplicate candidate in upstream manifest");
                }
            }
            Candidate::RefRewritten {
                candidate_id,
                repo,
                policy_version,
                git_ref,
                old_tip,
                new_tip,
                severity,
                ..
            } => {
                if *policy_version != 2
                    || !is_valid_ref(git_ref)
                    || !is_valid_oid(old_tip)
                    || !is_valid_oid(new_tip)
                    || severity != "P0"
                {
                    bail!("invalid ref_rewritten candidate in upstream manifest");
                }
                let expected_id = format!("v2:{repo}:ref_rewritten:{git_ref}:{old_tip}:{new_tip}");
                if !DEFAULT_COLLECTION_ORDER.contains(&repo.as_str())
                    || candidate_id != &expected_id
                    || !ids.insert(candidate_id.clone())
                {
                    bail!("invalid or duplicate candidate in upstream manifest");
                }
            }
        }
    }

    Ok(())
}
