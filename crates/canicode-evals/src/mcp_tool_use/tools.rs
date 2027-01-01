#![forbid(unsafe_code)]

//! Rust ports of `evals/mcp-tool-use/{trim-capture,regrade,compare-arms}.ts`.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use flate2::Compression;
use flate2::write::GzEncoder;
use regex::Regex;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::fixtures::{parse_ndjson_str, read_ndjson, scan_for_leaks};
use crate::mcp_tool_use::grader::{
    McpToolUseCase, RecordedCall, SampleRun, grade_sample, pasted_text, world_file_paths,
};

const CLAUDE_SKILLS: &[&str] = &[
    "update-config",
    "keybindings-help",
    "code-review",
    "simplify",
    "fewer-permission-prompts",
    "loop",
    "claude-api",
    "workflow-authoring",
    "run",
    "plugin-authoring",
    "init",
    "security-review",
];

const CLAUDE_AGENTS: &[&str] = &["Explore", "general-purpose", "Plan", "statusline-setup"];
const CODEX_MODELS: &[&str] = &["gpt-6.1-sol", "gpt-6-astra", "gpt-6-luna"];

fn keep_entries(text: &str, header: &str, keep: &BTreeSet<&str>) -> String {
    let Some(header_pos) = text.find(header) else {
        return text.to_owned();
    };
    let start = header_pos + header.len();
    let Some(first_bullet) = text[start..].find("\n- ") else {
        return text.to_owned();
    };
    let bullet_abs = start + first_bullet;
    let end = text[bullet_abs..]
        .find("\n\n")
        .map(|rel| bullet_abs + rel)
        .unwrap_or(text.len());
    let entry_re = Regex::new(r"^- ([\w.-]+): ").expect("valid entry regex");
    let mut keeping = true;
    let filtered: Vec<&str> = text[start..end]
        .split('\n')
        .filter(|line| {
            if let Some(cap) = entry_re.captures(line) {
                keeping = keep.contains(&cap[1]);
            }
            keeping || line.is_empty()
        })
        .collect();
    format!("{}{}{}", &text[..start], filtered.join("\n"), &text[end..])
}

fn trim_model_list(value: Value) -> Value {
    let model_re = Regex::new(r"^- `([\w.-]+)`: ").expect("valid model regex");
    let allowed: BTreeSet<&str> = CODEX_MODELS.iter().copied().collect();
    match value {
        Value::Array(items) => Value::Array(items.into_iter().map(trim_model_list).collect()),
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                let next = if k == "description"
                    && let Some(desc) = v.as_str()
                    && desc.contains("model overrides")
                {
                    let lines: Vec<String> = desc
                        .split('\n')
                        .filter_map(|line| {
                            if let Some(cap) = model_re.captures(line) {
                                let id = &cap[1];
                                allowed.contains(id).then(|| format!("- `{id}`"))
                            } else {
                                Some(line.to_owned())
                            }
                        })
                        .collect();
                    Value::String(lines.join("\n"))
                } else {
                    trim_model_list(v)
                };
                out.insert(k, next);
            }
            Value::Object(out)
        }
        other => other,
    }
}

fn trim_claude(native: &Value) -> Result<Value> {
    let messages = native
        .get("messages")
        .and_then(Value::as_array)
        .context("Claude capture missing messages array")?;
    let first_assistant = messages
        .iter()
        .position(|m| m.get("role").and_then(Value::as_str) == Some("assistant"))
        .unwrap_or(messages.len());
    let mut head: Vec<Value> = messages[..first_assistant].to_vec();
    let first = head
        .first_mut()
        .context("The capture has no first user turn.")?;
    let first_blocks = first
        .get("content")
        .and_then(Value::as_array)
        .context("The capture has no first user turn content array.")?;
    let mut kept_blocks: Vec<Value> = Vec::new();
    for block in first_blocks {
        if block.get("type").and_then(Value::as_str) != Some("text") {
            continue;
        }
        let text = block.get("text").and_then(Value::as_str).unwrap_or("");
        if text.contains("Codebase and user instructions are") {
            continue;
        }
        if text.contains("# gitStatus") {
            let mut b = block.clone();
            if let Some(obj) = b.as_object_mut() {
                obj.insert(
                    "text".to_owned(),
                    Value::String(
                        "<system-reminder>\n# gitStatus\n(Set by each case.)\n</system-reminder>"
                            .to_owned(),
                    ),
                );
            }
            kept_blocks.push(b);
        } else {
            kept_blocks.push(block.clone());
        }
    }
    if let Some(last) = kept_blocks.last_mut().and_then(Value::as_object_mut) {
        last.insert("text".to_owned(), Value::String("(Set by each case.)".to_owned()));
    }
    if let Some(obj) = first.as_object_mut() {
        obj.insert("content".to_owned(), Value::Array(kept_blocks));
    }

    let keep_agents: BTreeSet<&str> = CLAUDE_AGENTS.iter().copied().collect();
    let keep_skills: BTreeSet<&str> = CLAUDE_SKILLS.iter().copied().collect();
    let skills_re =
        Regex::new(r"The following skills are available[^\n]*\n\n").expect("valid skills regex");

    for msg in head.iter_mut().skip(1) {
        if let Some(text) = msg.get("content").and_then(Value::as_str) {
            let mut next = text.to_owned();
            if let Some(idx) = next.find("<runtime_info>") {
                next.truncate(idx + "<runtime_info>".len());
            }
            let agents_header = "Available agent types for the Agent tool:\n";
            if next.contains(agents_header) {
                next = keep_entries(&next, agents_header, &keep_agents);
            }
            if let Some(m) = skills_re.find(&next) {
                let hdr = m.as_str().to_owned();
                next = keep_entries(&next, &hdr, &keep_skills);
            }
            if let Some(obj) = msg.as_object_mut() {
                obj.insert("content".to_owned(), Value::String(next));
            }
        }
    }

    let system: Vec<Value> = native
        .get("system")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|b| {
            !b.get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .starts_with("x-anthropic-billing-header:")
        })
        .collect();

    Ok(json!({
        "system": system,
        "messages": head,
        "tools": native.get("tools").cloned().unwrap_or(Value::Null),
    }))
}

fn item_text(item: &Value) -> String {
    item.get("content")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

fn trim_codex(native: &Value) -> Result<Value> {
    let raw_input = native
        .get("input")
        .and_then(Value::as_array)
        .context("Codex capture missing input array")?;
    let env_re = Regex::new(r"(?s)<environment_context>.*?</environment_context>")
        .expect("valid env regex");
    let user_skill_re = Regex::new(r"^- `r[02]` = |\(file: r[02]/").expect("valid skill regex");

    let mut input: Vec<Value> = Vec::new();
    for item in raw_input {
        let mut cloned = item.clone();
        if let Some(obj) = cloned.as_object_mut() {
            obj.remove("id");
        }
        let kind = cloned.get("type").and_then(Value::as_str).unwrap_or("");
        if kind != "message" && kind != "additional_tools" {
            continue;
        }
        if cloned.get("role").and_then(Value::as_str) == Some("assistant") {
            continue;
        }
        let text = item_text(&cloned);
        if text.contains("<t3_code_") {
            continue;
        }
        if cloned.get("role").and_then(Value::as_str) == Some("user") {
            if let Some(m) = env_re.find(&text) {
                if let Some(obj) = cloned.as_object_mut() {
                    obj.insert(
                        "content".to_owned(),
                        json!([{ "type": "input_text", "text": m.as_str() }]),
                    );
                }
                input.push(cloned);
            }
            continue;
        }
        if kind == "additional_tools" {
            let trimmed_tools = trim_model_list(
                cloned.get("tools").cloned().unwrap_or(Value::Null),
            );
            if let Some(obj) = cloned.as_object_mut() {
                obj.insert("tools".to_owned(), trimmed_tools);
            }
            input.push(cloned);
            continue;
        }
        if text.contains("<skills_instructions>")
            && let Some(arr) = cloned.get_mut("content").and_then(Value::as_array_mut)
        {
            for block in arr.iter_mut() {
                let next_text = block.get("text").and_then(Value::as_str).map(|bt| {
                    bt.split('\n')
                        .filter(|line| !user_skill_re.is_match(line))
                        .collect::<Vec<_>>()
                        .join("\n")
                });
                if let Some(next) = next_text
                    && let Some(obj) = block.as_object_mut()
                {
                    obj.insert("text".to_owned(), Value::String(next));
                }
            }
        }
        input.push(cloned);
    }

    input.push(json!({
        "type": "message",
        "role": "developer",
        "content": [{ "type": "input_text", "text": "<t3_code_runtime></t3_code_runtime>" }]
    }));

    Ok(json!({
        "reasoning": native.get("reasoning").cloned().unwrap_or(Value::Null),
        "instructions": native.get("instructions").cloned().unwrap_or(Value::Null),
        "text": native.get("text").cloned().unwrap_or(Value::Null),
        "tool_choice": native.get("tool_choice").cloned().unwrap_or(Value::Null),
        "input": input,
    }))
}

/// Rust port of `evals/mcp-tool-use/trim-capture.ts`.
pub fn trim_capture(harness: &str, capture_path: &Path, out_path: &Path) -> Result<()> {
    if harness != "claude" && harness != "codex" {
        bail!("Expected harness 'claude' or 'codex', got '{harness}'.");
    }
    let raw_in = fs::read_to_string(capture_path)
        .with_context(|| format!("failed to read capture {}", capture_path.display()))?;
    let parsed: Value = serde_json::from_str(&raw_in).context("capture is not valid JSON")?;
    let native = parsed
        .pointer("/request/provider_native")
        .context("capture missing request.provider_native")?;
    let trimmed = if harness == "claude" {
        trim_claude(native)?
    } else {
        trim_codex(native)?
    };
    let raw_out = serde_json::to_string(&json!({
        "request": { "provider_native": trimmed }
    }))?;

    let home_re = Regex::new(r"/(home|Users)/([^/\s\x22\\]+)").expect("valid home regex");
    let discovered_user = home_re.captures(&raw_out).map(|cap| cap[2].to_owned());
    let sanitized = if let Some(ref user) = discovered_user {
        let replace_re = Regex::new(&format!(r"/(home|Users)/{}\b", regex::escape(user)))
            .expect("valid user replace regex");
        replace_re.replace_all(&raw_out, "/$1/user").into_owned()
    } else {
        raw_out
    };

    scan_for_leaks(&sanitized, &out_path.display().to_string())?;
    if let Some(ref user) = discovered_user
        && user != "user"
    {
        let residual_re = Regex::new(&format!(r"(?i)\b{}\b", regex::escape(user)))
            .expect("valid residual username regex");
        if let Some(m) = residual_re.find(&sanitized) {
            let start = m.start().saturating_sub(60);
            let end = (m.end() + 60).min(sanitized.len());
            bail!(
                "User data is left near: {}",
                &sanitized[start..end]
            );
        }
    }

    if let Some(parent) = out_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(sanitized.as_bytes())?;
    let compressed = encoder.finish()?;
    fs::write(out_path, compressed)
        .with_context(|| format!("failed to write {}", out_path.display()))?;
    Ok(())
}

/// Loads MCP tool-use cases from explicit files or from `fixtures_root/mcp-tool-use/*.ndjson`.
pub fn load_case_map(
    case_files: &[PathBuf],
    fixtures_root: &Path,
) -> Result<BTreeMap<String, McpToolUseCase>> {
    let files: Vec<PathBuf> = if !case_files.is_empty() {
        case_files.to_vec()
    } else {
        let dir = fixtures_root.join("mcp-tool-use");
        let mut out: Vec<PathBuf> = fs::read_dir(&dir)
            .with_context(|| format!("failed to read {}", dir.display()))?
            .filter_map(|e| e.ok().map(|entry| entry.path()))
            .filter(|p| {
                p.extension().and_then(|s| s.to_str()) == Some("ndjson")
                    && p.file_name().and_then(|s| s.to_str()) != Some("offline-samples.ndjson")
            })
            .collect();
        out.sort();
        out
    };

    let mut map = BTreeMap::new();
    for path in files {
        for case in read_ndjson::<McpToolUseCase>(&path)? {
            if map.insert(case.id.clone(), case).is_some() {
                bail!("duplicate mcp-tool-use case id in {}", path.display());
            }
        }
    }
    Ok(map)
}

#[derive(Default)]
struct RegradeCount {
    n: usize,
    was: usize,
    now: usize,
    cut: usize,
}

/// Rust port of `evals/mcp-tool-use/regrade.ts`.
pub fn regrade_files(
    results_files: &[PathBuf],
    case_files: &[PathBuf],
    fixtures_root: &Path,
) -> Result<String> {
    if results_files.is_empty() {
        bail!("Specify at least one results.jsonl file to regrade.");
    }
    let cases = load_case_map(case_files, fixtures_root)?;
    let mut output = String::new();

    for file in results_files {
        let raw = fs::read_to_string(file)
            .with_context(|| format!("failed to read {}", file.display()))?;
        let rows: Vec<SampleRun> = parse_ndjson_str(&raw, file)?;
        let mut counts: BTreeMap<String, RegradeCount> = BTreeMap::new();

        for row in rows {
            if row.error.is_some() {
                continue;
            }
            let Some(case) = cases.get(&row.id) else {
                continue;
            };
            let expect = if row.arm.as_deref() == Some("raw") {
                case.expect_raw.as_ref().unwrap_or(&case.expect)
            } else {
                &case.expect
            };
            let failed: Vec<_> = grade_sample(expect, &row, &pasted_text(case), &world_file_paths(case))
                .into_iter()
                .filter(|c| !c.pass)
                .collect();
            let cut = failed.is_empty() && row.stop_reason.as_deref() == Some("failed_early");
            let pass = failed.is_empty() && !cut;
            let was_pass = row.pass.unwrap_or(false);
            let entry = counts.entry(row.id.clone()).or_default();
            entry.n += 1;
            if was_pass {
                entry.was += 1;
            }
            if pass {
                entry.now += 1;
            }
            if cut {
                entry.cut += 1;
            }
            if pass != was_pass || cut {
                let status_now = if cut {
                    "cut short"
                } else if pass {
                    "pass"
                } else {
                    "FAIL"
                };
                let detail = if failed.is_empty() {
                    String::new()
                } else {
                    format!(
                        ": {}",
                        failed
                            .iter()
                            .map(|c| c.check.chars().take(100).collect::<String>())
                            .collect::<Vec<_>>()
                            .join(" | ")
                    )
                };
                output.push_str(&format!(
                    "{}#{} {} -> {}{}\n",
                    row.id,
                    entry.n,
                    if was_pass { "pass" } else { "FAIL" },
                    status_now,
                    detail
                ));
            }
        }
        output.push_str(&format!(
            "\n{}\n| case | was | now |\n| --- | --- | --- |\n",
            file.display()
        ));
        for (id, c) in counts {
            let cut_suffix = if c.cut > 0 {
                format!(" ({} cut short)", c.cut)
            } else {
                String::new()
            };
            let changed = if c.was == c.now { "" } else { " *" };
            output.push_str(&format!(
                "| {id} | {}/{} | {}/{}{}{} |\n",
                c.was, c.n, c.now, c.n, cut_suffix, changed
            ));
        }
    }
    Ok(output)
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    #[serde(default)]
    input: f64,
    #[serde(default)]
    output: f64,
    #[serde(default)]
    cache_write: f64,
    #[serde(default)]
    cache_read: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompareRow {
    id: String,
    #[serde(default)]
    arm: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    stop_reason: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    calls: Vec<RecordedCall>,
    #[serde(default)]
    text: String,
    #[serde(default)]
    final_text: Option<String>,
    #[serde(default)]
    linked: Vec<String>,
    #[serde(default)]
    model_calls: Option<usize>,
    #[serde(default)]
    shell_model: Option<String>,
    #[serde(default)]
    usage: Usage,
    #[serde(default)]
    shell_usage: Usage,
}

#[derive(Default)]
struct ArmStats {
    n: usize,
    pass: usize,
    steps: usize,
    forge: usize,
    failed: usize,
    bytes: usize,
    sleep: usize,
    help: usize,
    tokens: f64,
    cost: f64,
}

fn rate_for_model(model: &str) -> Option<(f64, f64, f64)> {
    // (input, output, cache_read) USD per 1M tokens — exact parity with evals/mcp-tool-use/run.ts::PRICES
    match model {
        "claude-sonnet-5-5" => Some((2.0, 10.0, 0.2)),
        "claude-haiku-5-5" => Some((0.1, 0.5, 0.01)),
        "claude-opus-5-5" => Some((4.0, 20.0, 0.2)),
        _ => None,
    }
}

/// Exact parity with `evals/mcp-tool-use/run.ts::modelRequests`.
pub fn model_requests(
    model_calls: Option<usize>,
    calls: &[RecordedCall],
    stop_reason: Option<&str>,
) -> usize {
    if let Some(n) = model_calls {
        return n;
    }
    if calls.is_empty() {
        return 1;
    }
    let max_step = calls.iter().map(|c| c.step).max().unwrap_or(0).max(0) as usize;
    max_step + 1 + usize::from(stop_reason == Some("end_turn"))
}

fn price_usage(usage: &Usage, model: &str) -> f64 {
    let Some((inp, out, cache)) = rate_for_model(model) else {
        return f64::NAN;
    };
    (usage.input * inp
        + usage.output * out
        + usage.cache_write * cache
        + usage.cache_read * cache)
        / 1e6
}

/// Rust port of `evals/mcp-tool-use/compare-arms.ts`.
pub fn compare_arms(
    results_files: &[PathBuf],
    model: &str,
    shell_model: &str,
    cases_file: Option<&Path>,
    fixtures_root: &Path,
) -> Result<String> {
    if results_files.is_empty() {
        bail!("Specify at least one results.jsonl file to compare.");
    }
    let default_cases = fixtures_root.join("mcp-tool-use/pr-tools-vs-cli.ndjson");
    let cases_path = cases_file.unwrap_or(&default_cases);
    let cases = load_case_map(&[cases_path.to_path_buf()], fixtures_root)?;

    let forge_tool_re = Regex::new(
        r"^(pull_request_\w+|ci_logs|ci_rerun|(un)?watch_pull_request|(un)?link_pull_requests?|list_thread_pull_requests)$",
    )
    .expect("valid forge tool regex");
    let forge_cmd_re =
        Regex::new(r"(^|[\s;&|(`$])(gh|cafe|glab|tea|src)\s|api\.github\.com|git\.cafe/api")
            .expect("valid forge cmd regex");
    let sleep_re = Regex::new(r"\bsleep\s+(\d+)").expect("valid sleep regex");
    let help_re = Regex::new(r"--help\b|\shelp\s*$").expect("valid help regex");

    let mut by_case: BTreeMap<String, BTreeMap<String, ArmStats>> = BTreeMap::new();
    let mut totals: BTreeMap<String, ArmStats> = BTreeMap::new();
    let mut unmatched = 0usize;

    for file in results_files {
        let raw = fs::read_to_string(file)
            .with_context(|| format!("failed to read {}", file.display()))?;
        let rows: Vec<CompareRow> = parse_ndjson_str(&raw, file)?;
        for row in rows {
            if row.error.is_some() {
                continue;
            }
            let Some(case) = cases.get(&row.id) else {
                unmatched += 1;
                continue;
            };
            let arm = row.arm.clone().unwrap_or_else(|| "tools".to_owned());
            let expect = if arm == "raw" {
                case.expect_raw.as_ref().unwrap_or(&case.expect)
            } else {
                &case.expect
            };
            let sample = SampleRun {
                id: row.id.clone(),
                arm: row.arm.clone(),
                pass: None,
                error: None,
                stop_reason: row.stop_reason.clone(),
                cwd: row.cwd.clone(),
                calls: row.calls.clone(),
                text: row.text.clone(),
                final_text: row.final_text.clone(),
                linked: row.linked.clone(),
            };
            let passed = grade_sample(expect, &sample, &pasted_text(case), &world_file_paths(case))
                .iter()
                .all(|c| c.pass);

            let update = |stats: &mut ArmStats| {
                stats.n += 1;
                if passed {
                    stats.pass += 1;
                }
                let steps = model_requests(row.model_calls, &row.calls, row.stop_reason.as_deref());
                stats.steps += steps;
                for call in &row.calls {
                    let cmd = if call.tool == "Bash" {
                        call.input
                            .get("command")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                    } else {
                        ""
                    };
                    let is_forge = forge_tool_re.is_match(&call.tool) || forge_cmd_re.is_match(cmd);
                    if is_forge {
                        stats.forge += 1;
                        if call.failed == Some(true) {
                            stats.failed += 1;
                        }
                        stats.bytes += call.output.as_deref().map_or(0, str::len);
                        if help_re.is_match(cmd) {
                            stats.help += 1;
                        }
                    }
                    let sleep_s: usize = sleep_re
                        .captures_iter(cmd)
                        .filter_map(|c| c[1].parse::<usize>().ok())
                        .sum();
                    stats.sleep += sleep_s
                        + if call.tool == "sleep" || call.tool == "Monitor" {
                            60
                        } else {
                            0
                        };
                }
                stats.tokens += row.usage.input
                    + row.usage.cache_write
                    + row.usage.cache_read
                    + row.usage.output;
                let sh_model = row.shell_model.as_deref().unwrap_or(shell_model);
                stats.cost += price_usage(&row.usage, model) + price_usage(&row.shell_usage, sh_model);
            };

            update(
                by_case
                    .entry(row.id.clone())
                    .or_default()
                    .entry(arm.clone())
                    .or_default(),
            );
            update(totals.entry(arm).or_default());
        }
    }

    let mean = |val: f64, n: usize, digits: usize| -> String {
        if n == 0 {
            "-".to_owned()
        } else {
            format!("{:.*}", digits, val / n as f64)
        }
    };
    let fmt_cells = |s: &ArmStats| -> String {
        let cost_cell = if s.cost.is_nan() {
            "-".to_owned()
        } else {
            format!("${}", mean(s.cost, s.n, 3))
        };
        [
            format!("{}/{}", s.pass, s.n),
            mean(s.steps as f64, s.n, 1),
            mean(s.forge as f64, s.n, 1),
            mean(s.failed as f64, s.n, 1),
            mean(s.bytes as f64 / 1024.0, s.n, 1),
            mean(s.sleep as f64, s.n, 0),
            mean(s.help as f64, s.n, 1),
            mean(s.tokens / 1000.0, s.n, 0),
            cost_cell,
        ]
        .join(" | ")
    };

    let header = "| case | arm | pass | model calls | forge calls | failed | forge KB | sleep s | --help | ktokens | $/sample |";
    let mut out = format!("# Tools vs raw CLI ({model})\n\nMeans per sample.");
    if unmatched > 0 {
        out.push_str(&format!(
            " Left out {unmatched} rows whose case is not in {}.",
            cases_path.display()
        ));
    }
    out.push_str(&format!(
        "\n\n{header}\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n"
    ));
    for (id, per_arm) in &by_case {
        for (arm, stats) in per_arm.iter().rev() {
            out.push_str(&format!("| {id} | {arm} | {} |\n", fmt_cells(stats)));
        }
    }
    out.push_str("\n## All cases\n\n");
    out.push_str(&format!(
        "{}\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n",
        header.replace("| case ", "")
    ));
    for (arm, stats) in totals.iter().rev() {
        out.push_str(&format!("| {arm} | {} |\n", fmt_cells(stats)));
    }
    out.push('\n');
    for (arm, stats) in totals.iter().rev() {
        if !stats.cost.is_nan() && stats.pass > 0 {
            out.push_str(&format!(
                "- {arm}: cost per passing sample ${:.3}\n",
                stats.cost / stats.pass as f64
            ));
        }
    }
    Ok(out)
}
