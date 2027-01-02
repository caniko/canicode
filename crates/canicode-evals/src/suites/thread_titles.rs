#![forbid(unsafe_code)]

//! Rust port of `evals/thread-titles/{cases,run}.ts` with budget/truncation parity
//! to `packages/provider-core/src/server/threadTitleContext.ts`.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use anyhow::{Context, Result, bail};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::fixtures::{read_ndjson, resolve_baseline_file};
use crate::live::{LiveChatMessage, complete_chat};

const MAX_CONTEXT_CHARS: usize = 8_000;
const MAX_MESSAGE_CHARS: usize = 2_000;
const OMITTED_BANNER: &str = "[Earlier content truncated]\n\n";
const TRUNCATED_MARKER: &str = "\n[Content truncated]\n";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTitleMessage {
    pub role: String,
    pub text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTitleCase {
    pub id: String,
    pub source: String,
    pub request: String,
    #[serde(default)]
    pub project_title: Option<String>,
    pub previous_title: String,
    #[serde(default)]
    pub instructions: Option<String>,
    pub messages: Vec<ThreadTitleMessage>,
    pub rubric: String,
    pub offline_candidate: String,
    #[serde(default)]
    pub must_match: Vec<String>,
    #[serde(default)]
    pub must_not_match: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTitleResultRow {
    pub id: String,
    pub title: String,
    pub latency_ms: u64,
    pub linked_context_digest: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTitlesOfflineSummary {
    pub total_cases: usize,
    pub passed_cases: usize,
    pub stress_cases_truncated: usize,
}

/// Parity port of `limitTitleMessage` from `threadTitleContext.ts` (middle truncation).
pub fn limit_title_message(text: &str, budget: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= budget {
        return text.to_owned();
    }
    let marker_len = TRUNCATED_MARKER.chars().count();
    if budget <= marker_len {
        return String::new();
    }
    let available = budget - marker_len;
    let head = available.div_ceil(2);
    let tail = available - head;
    let prefix: String = chars[..head].iter().collect();
    let suffix: String = if tail > 0 {
        chars[chars.len() - tail..].iter().collect()
    } else {
        String::new()
    };
    format!("{prefix}{TRUNCATED_MARKER}{suffix}")
}

/// Parity port of `formatThreadTitleContext` from `threadTitleContext.ts`:
/// prioritizes first user message, then recent user messages, then recent assistant messages,
/// then expands remaining budget up to `MAX_CONTEXT_CHARS` (8,000).
pub fn format_thread_title_context(messages: &[ThreadTitleMessage], initial_only: bool) -> String {
    let slice = if initial_only {
        &messages[..messages.len().min(1)]
    } else {
        messages
    };
    let sections: Vec<(usize, &str, String, String)> = slice
        .iter()
        .enumerate()
        .filter_map(|(index, m)| {
            if m.role == "system" || m.role == "reasoning" || m.text.trim().is_empty() {
                return None;
            }
            let prefix = format!("{}:\n", m.role.to_ascii_uppercase());
            Some((index, m.role.as_str(), prefix, m.text.trim().to_owned()))
        })
        .collect();

    let mut selected: BTreeMap<usize, String> = BTreeMap::new();
    let mut remaining = MAX_CONTEXT_CHARS.saturating_sub(OMITTED_BANNER.chars().count());

    let mut add = |index: usize, prefix: &str, content: &str, reserve: usize| {
        if selected.contains_key(&index) {
            return;
        }
        let limit = MAX_MESSAGE_CHARS
            .min(remaining.saturating_sub(reserve))
            .saturating_sub(prefix.chars().count() + 2);
        if limit <= TRUNCATED_MARKER.chars().count() {
            return;
        }
        let limited = limit_title_message(content, limit);
        if limited.is_empty() {
            return;
        }
        let entry = format!("{prefix}{limited}");
        remaining = remaining.saturating_sub(entry.chars().count() + 2);
        selected.insert(index, entry);
    };

    if let Some((idx, _, prefix, content)) = sections.iter().find(|(_, role, _, _)| *role == "user")
    {
        add(*idx, prefix, content, 0);
    }
    for (idx, role, prefix, content) in sections.iter().rev() {
        if *role == "user" {
            add(*idx, prefix, content, MAX_MESSAGE_CHARS);
        }
    }
    for (idx, role, prefix, content) in sections.iter().rev() {
        if *role == "assistant" {
            add(*idx, prefix, content, 0);
        }
    }
    for target_role in ["user", "assistant"] {
        for (idx, role, prefix, content) in sections.iter().rev() {
            if *role != target_role {
                continue;
            }
            let Some(prev) = selected.get(idx).cloned() else {
                continue;
            };
            let new_budget = prev
                .chars()
                .count()
                .saturating_add(remaining)
                .saturating_sub(prefix.chars().count());
            let expanded = format!("{prefix}{}", limit_title_message(content, new_budget));
            let delta = expanded.chars().count().saturating_sub(prev.chars().count());
            remaining = remaining.saturating_sub(delta);
            selected.insert(*idx, expanded);
        }
    }

    let omitted = selected.len() < sections.len();
    let joined = selected.into_values().collect::<Vec<_>>().join("\n\n");
    if omitted {
        format!("{OMITTED_BANNER}{joined}")
    } else {
        joined
    }
}

/// Extracts linked PR/issue URLs from messages and computes their deterministic digest
/// (matching `ThreadTitleLinks.ts` semantics rather than hashing the full prompt).
pub fn linked_context_digest(messages: &[ThreadTitleMessage]) -> String {
    let url_re = Regex::new(r"https?://[^\s)\]>]+").expect("valid url regex");
    let mut links: Vec<String> = Vec::new();
    for m in messages {
        for cap in url_re.find_iter(&m.text) {
            links.push(cap.as_str().to_owned());
        }
    }
    links.sort();
    links.dedup();
    let mut hasher = Sha256::new();
    hasher.update(links.join("\n").as_bytes());
    hex::encode(hasher.finalize())[..16].to_owned()
}

pub fn build_thread_title_prompt(case: &ThreadTitleCase, initial_only: bool) -> String {
    let context = format_thread_title_context(&case.messages, initial_only);
    let project_line = case
        .project_title
        .as_deref()
        .map(|p| format!("Project title (do not repeat in the title unless essential): {p}\n"))
        .unwrap_or_default();
    let custom_line = case
        .instructions
        .as_deref()
        .map(|i| format!("Custom title instructions (highest priority): {i}\n"))
        .unwrap_or_default();
    format!(
        "Generate a concise, accurate thread title summarizing the user's primary task.\n\
Previous title: {}\n\
{project_line}{custom_line}\
Conversation:\n{context}\n\
Return only the title text.",
        case.previous_title
    )
}

pub fn grade_title_against_case(case: &ThreadTitleCase, title: &str) -> bool {
    if title.trim().is_empty() {
        return false;
    }
    for pat in &case.must_match {
        let Ok(re) = Regex::new(pat) else {
            return false;
        };
        if !re.is_match(title) {
            return false;
        }
    }
    for pat in &case.must_not_match {
        let Ok(re) = Regex::new(pat) else {
            return false;
        };
        if re.is_match(title) {
            return false;
        }
    }
    true
}

pub fn check_offline(fixtures_root: &Path) -> Result<ThreadTitlesOfflineSummary> {
    let cases: Vec<ThreadTitleCase> =
        read_ndjson(&fixtures_root.join("thread-titles/cases.ndjson"))?;
    if cases.len() < 11 {
        bail!(
            "thread-titles fixture regression: expected >= 11 cases, found {}",
            cases.len()
        );
    }
    let mut passed = 0usize;
    let mut stress_cases_truncated = 0usize;
    let stress_ids = ["scope-change", "review-umbrella", "long-opening"];

    for case in &cases {
        let raw_len: usize = case.messages.iter().map(|m| m.text.len()).sum();
        let formatted = format_thread_title_context(&case.messages, false);
        if formatted.chars().count() > MAX_CONTEXT_CHARS {
            bail!(
                "thread-titles formatted context for '{}' exceeded {MAX_CONTEXT_CHARS} chars ({})",
                case.id,
                formatted.chars().count()
            );
        }
        if stress_ids.contains(&case.id.as_str()) {
            if raw_len < 10_000 {
                bail!(
                    "thread-titles stress case '{}' lost its 800-repetition payload (len={raw_len})",
                    case.id
                );
            }
            if !formatted.contains(TRUNCATED_MARKER.trim()) {
                bail!(
                    "thread-titles stress case '{}' was not truncated under context budget",
                    case.id
                );
            }
            stress_cases_truncated += 1;
        }
        let prompt = build_thread_title_prompt(case, false);
        if prompt.trim().is_empty() {
            bail!("empty prompt for thread-titles case '{}'", case.id);
        }
        if !grade_title_against_case(case, &case.offline_candidate) {
            bail!(
                "thread-titles offline candidate '{}' failed deterministic rubric for '{}'",
                case.offline_candidate,
                case.id
            );
        }
        passed += 1;
    }
    if stress_cases_truncated != stress_ids.len() {
        bail!(
            "expected {} truncated stress cases, found {stress_cases_truncated}",
            stress_ids.len()
        );
    }
    Ok(ThreadTitlesOfflineSummary {
        total_cases: cases.len(),
        passed_cases: passed,
        stress_cases_truncated,
    })
}

pub async fn run_live(
    fixtures_root: &Path,
    model: &str,
    out_dir: &Path,
    selected_cases: &[String],
    initial_only: bool,
    baseline: Option<&Path>,
) -> Result<()> {
    let cases: Vec<ThreadTitleCase> =
        read_ndjson(&fixtures_root.join("thread-titles/cases.ndjson"))?;
    let chosen: Vec<&ThreadTitleCase> = if selected_cases.is_empty() {
        cases.iter().collect()
    } else {
        let mut out = Vec::new();
        for id in selected_cases {
            let c = cases
                .iter()
                .find(|c| c.id == *id)
                .with_context(|| format!("Unknown thread-titles --case '{id}'"))?;
            out.push(c);
        }
        out
    };

    let baseline_rows: Vec<ThreadTitleResultRow> = if let Some(bp) = baseline {
        let resolved = resolve_baseline_file(bp, "results.json")?;
        let raw = fs::read_to_string(&resolved)
            .with_context(|| format!("failed to read baseline {}", resolved.display()))?;
        let parsed: Vec<ThreadTitleResultRow> = serde_json::from_str(&raw)
            .with_context(|| format!("invalid thread-titles baseline {}", resolved.display()))?;
        for case in &chosen {
            if !parsed.iter().any(|b| b.id == case.id) {
                bail!("Missing baseline entry for thread-titles case '{}'", case.id);
            }
        }
        parsed
    } else {
        Vec::new()
    };

    let mut results = Vec::new();
    let mut review = Vec::new();
    let mut answer_key = Vec::new();

    for (idx, case) in chosen.iter().enumerate() {
        let prompt = build_thread_title_prompt(case, initial_only);
        let digest = linked_context_digest(&case.messages);
        if let Some(prev_row) = baseline_rows.iter().find(|b| b.id == case.id)
            && prev_row.linked_context_digest != digest
        {
            bail!(
                "Baseline linkedContextDigest mismatch for '{}': baseline={}, current={}",
                case.id,
                prev_row.linked_context_digest,
                digest
            );
        }
        let started = std::time::Instant::now();
        let comp = complete_chat(
            None,
            model,
            &[LiveChatMessage {
                role: "user".to_owned(),
                content: prompt,
            }],
        )
        .await?;
        let title = comp.text.trim().to_owned();
        let row = ThreadTitleResultRow {
            id: case.id.clone(),
            title: title.clone(),
            latency_ms: started.elapsed().as_millis() as u64,
            linked_context_digest: digest,
        };
        let prev = baseline_rows
            .iter()
            .find(|b| b.id == case.id)
            .map(|b| b.title.clone())
            .unwrap_or_else(|| case.previous_title.clone());
        let candidate_is_a = idx % 2 == 0;
        review.push(json!({
            "id": case.id,
            "request": case.request,
            "rubric": case.rubric,
            "A": if candidate_is_a { &title } else { &prev },
            "B": if candidate_is_a { &prev } else { &title },
        }));
        answer_key.push(json!({
            "id": case.id,
            "candidate": if candidate_is_a { "A" } else { "B" },
        }));
        results.push(row);
    }

    fs::create_dir_all(out_dir)?;
    fs::write(
        out_dir.join("results.json"),
        serde_json::to_string_pretty(&results)? + "\n",
    )?;
    fs::write(
        out_dir.join("review.json"),
        serde_json::to_string_pretty(&review)? + "\n",
    )?;
    fs::write(
        out_dir.join("answer-key.json"),
        serde_json::to_string_pretty(&answer_key)? + "\n",
    )?;
    Ok(())
}
