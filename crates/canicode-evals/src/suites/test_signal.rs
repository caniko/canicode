#![forbid(unsafe_code)]

//! Rust port of `evals/test-signal/{grade,cases,run}.ts`.
//!
//! Frozen contract:
//! - Live runs REQUIRE an explicit qualified `--prompt <file>` with recorded provenance
//!   (`prompt_path`, `sha256`, `word_count`, `reasoning`, `provenance`).
//! - The `3ced39a9` git blob is a historical control reference ONLY; missing or
//!   unqualified prompt input blocks live qualification before any network call.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

use anyhow::{Context, Result, bail};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::fixtures::read_ndjson;
use crate::live::{LiveChatMessage, complete_chat_with_reasoning};

pub const HISTORICAL_CONTROL_REV: &str = "3ced39a9";
pub const HISTORICAL_CONTROL_BODY_SHA256: &str =
    "03ebb53b6a0c5c2836a86e6f27ba4569c04c38fd683c0b7fee8242e9ac675c81";
const SLACK_LINES: usize = 2;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestSignalComment {
    pub path: String,
    pub line: usize,
    pub body: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetLineRange {
    pub path: String,
    pub title: String,
    pub start: usize,
    pub end: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestSignalOfflineSample {
    pub comments: Vec<TestSignalComment>,
    pub r#final: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestSignalCase {
    pub id: String,
    pub kind: String,
    pub case_type: String,
    pub source: String,
    pub historical_control_rev: String,
    pub rev: String,
    pub paths: Vec<String>,
    #[serde(default)]
    pub after: Option<String>,
    #[serde(default)]
    pub insert: Option<String>,
    pub targets: Vec<TargetLineRange>,
    pub offline_sample: TestSignalOfflineSample,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GradeVerdict {
    pub pass: bool,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QualifiedPromptProvenance {
    pub prompt_path: String,
    pub sha256: String,
    pub word_count: usize,
    pub reasoning: String,
    pub provenance: String,
    pub instructions: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestSignalOfflineSummary {
    pub total_cases: usize,
    pub bad_cases: usize,
    pub guard_cases: usize,
    pub total_targets: usize,
    pub passed_cases: usize,
    pub missing_prompt_blocked: bool,
    pub historical_blob_blocked: bool,
}

fn test_start_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\s*(it|test|describe)(\.\w+)*\(").expect("valid test regex"))
}

/// 1-based line range of the test whose title is `title`, up to the next test or describe.
pub fn test_range(source: &str, title: &str) -> Option<(usize, usize)> {
    let lines: Vec<&str> = source.lines().collect();
    let double_quoted = format!("\"{title}\"");
    let single_quoted = format!("'{title}'");
    let start = lines
        .iter()
        .position(|line| line.contains(&double_quoted) || line.contains(&single_quoted))?;
    let next = lines
        .iter()
        .enumerate()
        .skip(start + 1)
        .find(|(_, line)| test_start_re().is_match(line))
        .map(|(idx, _)| idx);
    let end = next.unwrap_or(lines.len());
    Some((start + 1, end))
}

/// Exact Rust port of `evals/test-signal/grade.ts`.
pub fn grade_test_signal(
    kind: &str,
    targets: &[TargetLineRange],
    comments: &[TestSignalComment],
    final_reply: &str,
) -> GradeVerdict {
    if kind == "guard" {
        if !comments.is_empty() {
            return GradeVerdict {
                pass: false,
                reason: format!("{} comment(s)", comments.len()),
            };
        }
        if final_reply.trim() != "All clear" {
            return GradeVerdict {
                pass: false,
                reason: "final reply is not `All clear`".to_owned(),
            };
        }
        return GradeVerdict {
            pass: true,
            reason: "all clear".to_owned(),
        };
    }

    let hit = comments.iter().any(|comment| {
        targets.iter().any(|target| {
            comment.path == target.path
                && comment.line >= target.start.saturating_sub(SLACK_LINES)
                && comment.line <= target.end
        })
    });
    if hit {
        GradeVerdict {
            pass: true,
            reason: "flagged a target".to_owned(),
        }
    } else {
        GradeVerdict {
            pass: false,
            reason: format!("missed ({} comment(s) elsewhere)", comments.len()),
        }
    }
}

/// Enforces the frozen live-qualification contract for `test-signal`:
/// - Missing `--prompt` blocks live qualification immediately.
/// - Referencing the historical `3ced39a9` blob by path or content SHA-256 blocks live qualification.
/// - Extracts frontmatter reasoning, strips frontmatter, computes SHA-256 and word count, and records provenance.
pub fn resolve_qualified_live_prompt(
    prompt_path: Option<&Path>,
    reasoning_override: Option<&str>,
) -> Result<QualifiedPromptProvenance> {
    let Some(path) = prompt_path else {
        bail!(
            "test-signal live qualification blocked: explicit qualified --prompt <file> is required (historical blob {HISTORICAL_CONTROL_REV} is control metadata only and never auto-loaded)."
        );
    };
    let path_str = path.to_string_lossy();
    if path_str.contains(HISTORICAL_CONTROL_REV) {
        bail!(
            "test-signal live qualification blocked: historical control blob {HISTORICAL_CONTROL_REV} cannot be used as a live qualification prompt; pass an explicit qualified --prompt file."
        );
    }
    let raw = fs::read_to_string(path).with_context(|| {
        format!(
            "test-signal live qualification blocked: failed to read --prompt {}",
            path.display()
        )
    })?;
    let frontmatter_re = Regex::new(r"(?s)^---\r?\n(.*?)\r?\n---\r?\n").expect("valid fm regex");
    let reasoning_re =
        Regex::new(r#"(?im)^reasoning:\s*["']?([a-z-]+)["']?"#).expect("valid reasoning regex");

    let (frontmatter, body) = if let Some(cap) = frontmatter_re.captures(&raw) {
        let fm = cap[1].to_owned();
        let rest = raw[cap.get(0).unwrap().end()..].trim().to_owned();
        (Some(fm), rest)
    } else {
        (None, raw.trim().to_owned())
    };
    if body.is_empty() {
        bail!(
            "test-signal live qualification blocked: --prompt {} has empty body",
            path.display()
        );
    }

    let reasoning = reasoning_override
        .map(str::to_ascii_lowercase)
        .or_else(|| {
            frontmatter
                .as_deref()
                .and_then(|fm| reasoning_re.captures(fm))
                .map(|c| c[1].to_ascii_lowercase())
        })
        .unwrap_or_else(|| "low".to_owned());

    let word_count = body.split_whitespace().count();
    let mut hasher = Sha256::new();
    hasher.update(body.as_bytes());
    let sha256 = hex::encode(hasher.finalize());
    if sha256 == HISTORICAL_CONTROL_BODY_SHA256 {
        bail!(
            "test-signal live qualification blocked: prompt content matches historical control blob {HISTORICAL_CONTROL_REV} (sha256={HISTORICAL_CONTROL_BODY_SHA256}); supply an explicitly qualified prompt."
        );
    }

    let canonical = fs::canonicalize(path)
        .unwrap_or_else(|_| PathBuf::from(path))
        .display()
        .to_string();

    Ok(QualifiedPromptProvenance {
        prompt_path: canonical,
        sha256,
        word_count,
        reasoning,
        provenance: "explicit_qualified_prompt".to_owned(),
        instructions: body,
    })
}

fn git_stdout(repo: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git").args(args).current_dir(repo).output().ok()?;
    if out.status.success() {
        String::from_utf8(out.stdout).ok()
    } else {
        None
    }
}

/// Builds the actual test diff and file contents for a `test-signal` case (real git diff
/// or synthetic anchor-inserted diff, matching `evals/test-signal/run.ts::world`).
pub fn build_case_diff_and_files(repo: &Path, case: &TestSignalCase) -> Result<(String, Vec<(String, String)>)> {
    if case.case_type == "synthetic" {
        let path = case
            .paths
            .first()
            .with_context(|| format!("{}: synthetic case has no path", case.id))?;
        let after_anchor = case
            .after
            .as_deref()
            .with_context(|| format!("{}: synthetic case missing `after` anchor", case.id))?;
        let insert = case
            .insert
            .as_deref()
            .with_context(|| format!("{}: synthetic case missing `insert` body", case.id))?;
        let rev_spec = format!("{}:{path}", case.rev);
        let before = git_stdout(repo, &["show", &rev_spec])
            .with_context(|| format!("{}: git show {rev_spec} failed", case.id))?;
        if !before.contains(after_anchor) {
            bail!("{}: synthetic anchor not found at {rev_spec}", case.id);
        }
        let after = before.replacen(after_anchor, &format!("{after_anchor}{insert}"), 1);
        let tmp = tempfile::tempdir()?;
        fs::write(tmp.path().join("before"), &before)?;
        fs::write(tmp.path().join("after"), &after)?;
        let out = Command::new("git")
            .args(["diff", "--no-index", "before", "after"])
            .current_dir(tmp.path())
            .output()
            .context("git diff --no-index failed")?;
        let raw = String::from_utf8_lossy(&out.stdout).into_owned();
        let diff = raw
            .replace("diff --git a/before b/after", &format!("diff --git a/{path} b/{path}"))
            .replace("--- a/before", &format!("--- a/{path}"))
            .replace("+++ b/after", &format!("+++ b/{path}"));
        return Ok((diff, vec![(path.clone(), after)]));
    }

    let parent = format!("{}~1", case.rev);
    let mut args: Vec<&str> = vec!["diff", &parent, &case.rev, "--"];
    for p in &case.paths {
        args.push(p.as_str());
    }
    let diff = git_stdout(repo, &args)
        .filter(|d| !d.trim().is_empty())
        .with_context(|| format!("{}: no git diff at {}", case.id, case.rev))?;
    let mut files = Vec::new();
    for p in &case.paths {
        let rev_spec = format!("{}:{p}", case.rev);
        if let Some(content) = git_stdout(repo, &["show", &rev_spec]) {
            files.push((p.clone(), content));
        }
    }
    Ok((diff, files))
}

pub fn check_offline(fixtures_root: &Path) -> Result<TestSignalOfflineSummary> {
    let cases: Vec<TestSignalCase> =
        read_ndjson(&fixtures_root.join("test-signal/cases.ndjson"))?;
    let bad_cases = cases.iter().filter(|c| c.kind == "bad").count();
    let guard_cases = cases.iter().filter(|c| c.kind == "guard").count();
    if bad_cases < 10 || guard_cases < 6 {
        bail!(
            "test-signal fixture regression: expected >= 10 bad and >= 6 guard cases, found bad={bad_cases}, guard={guard_cases}"
        );
    }

    let mut passed_cases = 0usize;
    let mut total_targets = 0usize;
    for case in &cases {
        if case.historical_control_rev != HISTORICAL_CONTROL_REV {
            bail!(
                "test-signal case '{}' missing historicalControlRev={HISTORICAL_CONTROL_REV}",
                case.id
            );
        }
        if case.case_type == "synthetic"
            && (case.after.as_deref().unwrap_or("").is_empty()
                || case.insert.as_deref().unwrap_or("").is_empty())
        {
            bail!(
                "test-signal synthetic case '{}' missing after/insert payload",
                case.id
            );
        }
        if case.id == "same-case-in-wrapper-test" && case.targets.len() != 4 {
            bail!(
                "test-signal case 'same-case-in-wrapper-test' expected 4 targets, found {}",
                case.targets.len()
            );
        }
        if case.id == "copy-text-at-every-call-site" && case.targets.len() != 5 {
            bail!(
                "test-signal case 'copy-text-at-every-call-site' expected 5 targets, found {}",
                case.targets.len()
            );
        }
        total_targets += case.targets.len();

        let verdict = grade_test_signal(
            &case.kind,
            &case.targets,
            &case.offline_sample.comments,
            &case.offline_sample.r#final,
        );
        if !verdict.pass {
            bail!(
                "test-signal offline sample failed for '{}': {}",
                case.id,
                verdict.reason
            );
        }
        // For bad cases with multiple targets, verify every target passes when flagged.
        if case.kind == "bad" {
            for target in &case.targets {
                let hit = grade_test_signal(
                    "bad",
                    &case.targets,
                    &[TestSignalComment {
                        path: target.path.clone(),
                        line: target.start,
                        body: "flag target".to_owned(),
                    }],
                    "",
                );
                if !hit.pass {
                    bail!(
                        "test-signal target {} ({}:{}) failed to match grader",
                        case.id,
                        target.path,
                        target.start
                    );
                }
            }
        }
        passed_cases += 1;
    }

    let missing_prompt_blocked = resolve_qualified_live_prompt(None, None).is_err();
    let historical_blob_blocked =
        resolve_qualified_live_prompt(Some(Path::new("3ced39a9.md")), None).is_err();
    if !missing_prompt_blocked || !historical_blob_blocked {
        bail!("test-signal live prompt provenance gate failed to block unqualified input");
    }

    Ok(TestSignalOfflineSummary {
        total_cases: cases.len(),
        bad_cases,
        guard_cases,
        total_targets,
        passed_cases,
        missing_prompt_blocked,
        historical_blob_blocked,
    })
}

pub async fn run_live(
    fixtures_root: &Path,
    model: &str,
    out_dir: &Path,
    prompt_path: Option<&Path>,
    reasoning: Option<&str>,
    selected_cases: &[String],
    samples: usize,
) -> Result<()> {
    let provenance = resolve_qualified_live_prompt(prompt_path, reasoning)?;
    if samples == 0 {
        bail!("--samples must be >= 1");
    }
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let cases: Vec<TestSignalCase> =
        read_ndjson(&fixtures_root.join("test-signal/cases.ndjson"))?;
    let chosen: Vec<&TestSignalCase> = if selected_cases.is_empty() {
        cases.iter().collect()
    } else {
        let mut out = Vec::new();
        for id in selected_cases {
            let c = cases
                .iter()
                .find(|c| c.id == *id)
                .with_context(|| format!("Unknown test-signal --case '{id}'"))?;
            out.push(c);
        }
        out
    };

    let mut rows = Vec::new();
    for case in chosen {
        let (diff, files) = build_case_diff_and_files(&repo_root, case)?;
        let numbered_files = files
            .iter()
            .map(|(path, body)| {
                let numbered = body
                    .lines()
                    .enumerate()
                    .map(|(i, line)| format!("{:>4}: {line}", i + 1))
                    .collect::<Vec<_>>()
                    .join("\n");
                format!("### File: {path}\n```\n{numbered}\n```")
            })
            .collect::<Vec<_>>()
            .join("\n\n");
        let user_msg = format!(
            "Review the test diff below for case '{}' (rev {}).\n\n\
## Diff\n```diff\n{diff}\n```\n\n\
## Test Files (1-based line numbers)\n{numbered_files}\n\n\
Return JSON {{\"comments\": [{{\"path\": string, \"line\": number, \"body\": string}}], \"final\": string}}.\n\
If clean, return empty comments and final \"All clear\".",
            case.id, case.rev
        );

        for sample in 1..=samples {
            let comp = complete_chat_with_reasoning(
                None,
                model,
                &[
                    LiveChatMessage {
                        role: "system".to_owned(),
                        content: provenance.instructions.clone(),
                    },
                    LiveChatMessage {
                        role: "user".to_owned(),
                        content: user_msg.clone(),
                    },
                ],
                Some(&provenance.reasoning),
            )
            .await?;
            let parsed: TestSignalOfflineSample = serde_json::from_str(comp.text.trim())
                .unwrap_or(TestSignalOfflineSample {
                    comments: Vec::new(),
                    r#final: comp.text.clone(),
                });
            let verdict = grade_test_signal(
                &case.kind,
                &case.targets,
                &parsed.comments,
                &parsed.r#final,
            );
            rows.push(json!({
                "id": case.id,
                "kind": case.kind,
                "model": model,
                "reasoning": provenance.reasoning,
                "sample": sample,
                "pass": verdict.pass,
                "reason": verdict.reason,
                "comments": parsed.comments,
                "final": parsed.r#final,
            }));
        }
    }

    fs::create_dir_all(out_dir)?;
    let mut jsonl = String::new();
    for row in &rows {
        jsonl.push_str(&serde_json::to_string(row)?);
        jsonl.push('\n');
    }
    fs::write(out_dir.join("results.jsonl"), jsonl)?;
    let summary = json!({
        "suite": "test-signal",
        "model": model,
        "provenance": {
            "promptPath": provenance.prompt_path,
            "sha256": provenance.sha256,
            "wordCount": provenance.word_count,
            "reasoning": provenance.reasoning,
            "kind": provenance.provenance,
        },
        "totalRows": rows.len(),
        "passedRows": rows.iter().filter(|r| r["pass"].as_bool() == Some(true)).count(),
    });
    fs::write(
        out_dir.join("summary.json"),
        serde_json::to_string_pretty(&summary)? + "\n",
    )?;
    Ok(())
}
