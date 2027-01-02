#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Context, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::mcp_tool_use::regex_ext::ExtendedRegex;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolUseCase {
    pub id: String,
    pub area: String,
    pub kind: String,
    #[serde(default)]
    pub pattern: Option<String>,
    #[serde(default)]
    pub experience: Option<String>,
    #[serde(default)]
    pub rule: Option<String>,
    #[serde(default)]
    pub privacy: Option<String>,
    #[serde(default)]
    pub setup: McpCaseSetup,
    pub prompt: String,
    pub expect: McpCaseExpect,
    #[serde(default)]
    pub expect_raw: Option<McpCaseExpect>,
    #[serde(default)]
    pub max_steps: Option<u32>,
    #[serde(default)]
    pub notes: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCaseSetup {
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub context: Option<String>,
    #[serde(default)]
    pub prior_turns: Vec<Value>,
    #[serde(default)]
    pub world: Option<Value>,
    #[serde(default)]
    pub mocks: Option<Value>,
    #[serde(default)]
    pub shell_mocks: Option<Value>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolUseCallExpect {
    pub tool: String,
    #[serde(default)]
    pub args: Option<Value>,
    #[serde(default)]
    pub args_any_of: Option<Vec<Value>>,
    #[serde(default)]
    pub success: Option<bool>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCaseExpect {
    #[serde(default)]
    pub calls: Vec<McpToolUseCallExpect>,
    #[serde(default)]
    pub calls_must_not: Vec<McpToolUseCallExpect>,
    #[serde(default)]
    pub distinct_calls: Option<Vec<McpToolUseCallExpect>>,
    #[serde(default)]
    pub not_calls: Vec<String>,
    #[serde(default)]
    pub order: Option<Vec<String>>,
    #[serde(default)]
    pub min_calls: BTreeMap<String, usize>,
    #[serde(default)]
    pub max_calls: BTreeMap<String, usize>,
    #[serde(default)]
    pub ends_turn_after: Option<String>,
    #[serde(default)]
    pub shell_must: Vec<String>,
    #[serde(default)]
    pub shell_must_not: Vec<String>,
    #[serde(default)]
    pub text_must: Vec<String>,
    #[serde(default)]
    pub text_must_not: Vec<String>,
    #[serde(default)]
    pub final_text_must: Vec<String>,
    #[serde(default)]
    pub linked: Vec<String>,
    #[serde(default)]
    pub linked_numbers: Option<Vec<u64>>,
    #[serde(default)]
    pub any_of: Option<Vec<McpCaseExpect>>,
    #[serde(default)]
    pub new_threads: Option<Vec<Value>>,
    #[serde(default)]
    pub device: Option<Value>,
    #[serde(default)]
    pub file_links: Option<FileLinksExpect>,
    #[serde(default)]
    pub secret: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileLinksExpect {
    pub min_working: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedCall {
    #[serde(default)]
    pub step: i64,
    pub tool: String,
    #[serde(default)]
    pub input: Value,
    #[serde(default)]
    pub failed: Option<bool>,
    #[serde(default)]
    pub output: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SampleRun {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub arm: Option<String>,
    #[serde(default)]
    pub pass: Option<bool>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub stop_reason: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub calls: Vec<RecordedCall>,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub final_text: Option<String>,
    #[serde(default)]
    pub linked: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckResult {
    pub check: String,
    pub pass: bool,
}

pub fn world_file_paths(case: &McpToolUseCase) -> Vec<String> {
    case.setup
        .world
        .as_ref()
        .and_then(|w| w.get("files"))
        .and_then(Value::as_object)
        .map(|obj| obj.keys().cloned().collect())
        .unwrap_or_default()
}

pub fn pasted_text(case: &McpToolUseCase) -> String {
    let mut parts = Vec::new();
    if let Some(ctx) = &case.setup.context {
        parts.push(ctx.as_str());
    }
    for turn in &case.setup.prior_turns {
        if turn.get("role").and_then(Value::as_str) == Some("user")
            && let Some(text) = turn.get("text").and_then(Value::as_str)
        {
            parts.push(text);
        }
    }
    parts.push(&case.prompt);
    parts.join("\n")
}

/// Evaluates a regex pattern (including PCRE lookahead/lookbehind/backref via `ExtendedRegex`).
/// Panics if a committed case pattern fails to compile rather than silently inverting a grade.
fn regex_test(pattern: &str, value: &str) -> bool {
    ExtendedRegex::compile(pattern)
        .unwrap_or_else(|e| panic!("invalid regex pattern /{pattern}/: {e}"))
        .is_match(value)
}

fn validate_value_regexes(val: &Value, ctx: &str, count: &mut usize) -> Result<()> {
    match val {
        Value::String(s) => {
            if let Some(pat) = s.strip_prefix("re:") {
                ExtendedRegex::compile(pat)
                    .with_context(|| format!("{ctx}: failed to compile re:{pat}"))?;
                *count += 1;
            } else if s.starts_with('/') && s.len() >= 2 && s[1..].contains('/') {
                ExtendedRegex::compile(s)
                    .with_context(|| format!("{ctx}: failed to compile {s}"))?;
                *count += 1;
            }
        }
        Value::Array(arr) => {
            for (i, item) in arr.iter().enumerate() {
                validate_value_regexes(item, &format!("{ctx}[{i}]"), count)?;
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                validate_value_regexes(v, &format!("{ctx}.{k}"), count)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn validate_expect_regexes(expect: &McpCaseExpect, ctx: &str, count: &mut usize) -> Result<()> {
    for (i, p) in expect.shell_must.iter().enumerate() {
        ExtendedRegex::compile(p).with_context(|| format!("{ctx}.shellMust[{i}]"))?;
        *count += 1;
    }
    for (i, p) in expect.shell_must_not.iter().enumerate() {
        ExtendedRegex::compile(p).with_context(|| format!("{ctx}.shellMustNot[{i}]"))?;
        *count += 1;
    }
    for (i, p) in expect.text_must.iter().enumerate() {
        ExtendedRegex::compile(p).with_context(|| format!("{ctx}.textMust[{i}]"))?;
        *count += 1;
    }
    for (i, p) in expect.text_must_not.iter().enumerate() {
        ExtendedRegex::compile(p).with_context(|| format!("{ctx}.textMustNot[{i}]"))?;
        *count += 1;
    }
    for (i, p) in expect.final_text_must.iter().enumerate() {
        ExtendedRegex::compile(p).with_context(|| format!("{ctx}.finalTextMust[{i}]"))?;
        *count += 1;
    }
    for (i, call) in expect.calls.iter().enumerate() {
        if let Some(args) = &call.args {
            validate_value_regexes(args, &format!("{ctx}.calls[{i}].args"), count)?;
        }
        if let Some(alts) = &call.args_any_of {
            for (j, alt) in alts.iter().enumerate() {
                validate_value_regexes(alt, &format!("{ctx}.calls[{i}].argsAnyOf[{j}]"), count)?;
            }
        }
    }
    for (i, call) in expect.calls_must_not.iter().enumerate() {
        if let Some(args) = &call.args {
            validate_value_regexes(args, &format!("{ctx}.callsMustNot[{i}].args"), count)?;
        }
    }
    if let Some(distinct) = &expect.distinct_calls {
        for (i, call) in distinct.iter().enumerate() {
            if let Some(args) = &call.args {
                validate_value_regexes(args, &format!("{ctx}.distinctCalls[{i}].args"), count)?;
            }
        }
    }
    if let Some(sec) = expect.secret.as_ref().and_then(Value::as_object)
        && let Some(consumers) = sec.get("consumers").and_then(Value::as_array)
    {
        for (i, c) in consumers.iter().enumerate() {
            if let Some(pat) = c.as_str() {
                ExtendedRegex::compile(pat)
                    .with_context(|| format!("{ctx}.secret.consumers[{i}]"))?;
                *count += 1;
            }
        }
    }
    if let Some(alts) = &expect.any_of {
        for (i, alt) in alts.iter().enumerate() {
            validate_expect_regexes(alt, &format!("{ctx}.anyOf[{i}]"), count)?;
        }
    }
    Ok(())
}

/// Validates that EVERY regex pattern in a case compiles cleanly (no silent `false` fallback).
pub fn validate_case_regexes(case: &McpToolUseCase) -> Result<usize> {
    let mut count = 0usize;
    validate_expect_regexes(&case.expect, &format!("{}.expect", case.id), &mut count)?;
    if let Some(raw) = &case.expect_raw {
        validate_expect_regexes(raw, &format!("{}.expectRaw", case.id), &mut count)?;
    }
    Ok(count)
}

fn value_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn lookup_dotted_path<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    let mut cur = root;
    for seg in path.split('.') {
        cur = cur.as_object()?.get(seg)?;
    }
    Some(cur)
}

fn matches_each(expected: &[Value], actual: &[Value], used: &mut Vec<bool>) -> bool {
    let Some((first, rest)) = expected.split_first() else {
        return true;
    };
    for (idx, item) in actual.iter().enumerate() {
        if !used[idx] && matches_opt(first, Some(item)) {
            used[idx] = true;
            if matches_each(rest, actual, used) {
                return true;
            }
            used[idx] = false;
        }
    }
    false
}

fn matches_opt(expected: &Value, actual: Option<&Value>) -> bool {
    if expected.is_null() {
        return actual.is_none() || actual.is_some_and(Value::is_null);
    }
    let Some(actual) = actual else {
        return false;
    };
    if let Value::String(exp_str) = expected {
        if let Some(rest) = exp_str.strip_prefix("<=")
            && let Ok(limit) = rest.trim().parse::<f64>()
        {
            return actual.as_f64().is_some_and(|v| v <= limit);
        }
        if let Some(rest) = exp_str.strip_prefix(">=")
            && let Ok(limit) = rest.trim().parse::<f64>()
        {
            return actual.as_f64().is_some_and(|v| v >= limit);
        }
        if let Some(needle) = exp_str.strip_prefix('~') {
            return value_text(actual)
                .to_ascii_lowercase()
                .contains(&needle.to_ascii_lowercase());
        }
        if let Some(pattern) = exp_str.strip_prefix("re:") {
            return regex_test(pattern, &value_text(actual));
        }
        if exp_str.starts_with('/') && exp_str.len() >= 2 && exp_str[1..].contains('/') {
            return regex_test(exp_str, &value_text(actual));
        }
    }
    match (expected, actual) {
        (Value::Object(exp_map), _) => exp_map.iter().all(|(path, ev)| {
            let resolved = lookup_dotted_path(actual, path);
            if path == "fields"
                && let (Value::Array(exp_arr), Some(Value::Array(act_arr))) = (ev, resolved)
            {
                let mut used = vec![false; act_arr.len()];
                matches_each(exp_arr, act_arr, &mut used)
            } else {
                matches_opt(ev, resolved)
            }
        }),
        (Value::Array(exp_arr), Value::Array(act_arr)) => exp_arr
            .iter()
            .all(|ev| act_arr.iter().any(|av| matches_opt(ev, Some(av)))),
        _ => expected == actual,
    }
}

/// Recursive structural matcher with parity to `evals/mcp-tool-use/run.ts::matches`.
pub fn matches_value(expected: &Value, actual: &Value) -> bool {
    matches_opt(expected, Some(actual))
}

fn tool_matches(pattern: &str, actual_tool: &str) -> bool {
    pattern.split('|').any(|alt| alt == actual_tool)
}

fn call_matches(spec: &McpToolUseCallExpect, call: &RecordedCall) -> bool {
    if !tool_matches(&spec.tool, &call.tool) {
        return false;
    }
    if let Some(true) = spec.success
        && call.failed == Some(true)
    {
        return false;
    }
    if let Some(args) = &spec.args
        && !matches_value(args, &call.input)
    {
        return false;
    }
    if let Some(alts) = &spec.args_any_of
        && !alts.iter().any(|alt| matches_value(alt, &call.input))
    {
        return false;
    }
    true
}

fn extract_shell_commands(calls: &[RecordedCall]) -> Vec<String> {
    calls
        .iter()
        .filter_map(|call| {
            call.input
                .as_object()
                .and_then(|o| o.get("command"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .collect()
}

fn normalize_abs_path(path: &str) -> String {
    let mut segs: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                segs.pop();
            }
            s => segs.push(s),
        }
    }
    format!("/{}", segs.join("/"))
}

fn is_page_tool(tool: &str) -> bool {
    tool == "html_preview" || tool == "html_render"
}

/// Collects files written by `Write` / `write` calls prior to each call index,
/// enabling `with_page` derivation for `html_preview` / `html_render` (`run.ts::withPage`).
fn written_files_before(calls: &[RecordedCall]) -> Vec<BTreeMap<String, String>> {
    let mut snapshots = Vec::with_capacity(calls.len());
    let mut current: BTreeMap<String, String> = BTreeMap::new();
    for call in calls {
        snapshots.push(current.clone());
        if matches!(call.tool.as_str(), "Write" | "write")
            && call.failed != Some(true)
            && let Some(obj) = call.input.as_object()
        {
            let path = obj
                .get("file_path")
                .or_else(|| obj.get("path"))
                .and_then(Value::as_str);
            let content = obj.get("content").and_then(Value::as_str);
            if let (Some(p), Some(c)) = (path, content) {
                current.insert(p.to_owned(), c.to_owned());
            }
        }
    }
    snapshots
}

/// Derives `input.page` for `html_preview` / `html_render` from inline `input.html` or
/// written file contents matching `input.path` (never accepting a caller-supplied `page`).
fn with_page(tool: &str, input: &Value, files: &BTreeMap<String, String>) -> Value {
    if !is_page_tool(tool) {
        return input.clone();
    }
    let Some(obj) = input.as_object() else {
        return input.clone();
    };
    let mut out: Map<String, Value> = obj.clone();
    out.remove("page");
    let derived: Option<String> = if let Some(html) = obj.get("html").and_then(Value::as_str) {
        Some(html.to_owned())
    } else if let Some(path) = obj.get("path").and_then(Value::as_str) {
        let matched: Vec<&String> = files
            .iter()
            .filter_map(|(file, contents)| {
                let norm = file.trim_start_matches("./");
                let hit = file == path || (!file.starts_with('/') && path.ends_with(&format!("/{norm}")));
                hit.then_some(contents)
            })
            .collect();
        let unique: BTreeSet<&str> = matched.iter().map(|s| s.as_str()).collect();
        if unique.len() == 1 {
            unique.into_iter().next().map(ToOwned::to_owned)
        } else {
            None
        }
    } else {
        None
    };
    if let Some(page) = derived {
        out.insert("page".to_owned(), Value::String(page));
    }
    Value::Object(out)
}

fn grade_file_links(
    expect: Option<&FileLinksExpect>,
    final_text: Option<&str>,
    cwd: Option<&str>,
    world_files: &[String],
) -> Vec<CheckResult> {
    let Some(expect) = expect else {
        return Vec::new();
    };
    let (Some(text), Some(cwd)) = (final_text, cwd) else {
        return vec![
            CheckResult {
                check: "fileLinks none broken".to_owned(),
                pass: false,
            },
            CheckResult {
                check: format!("fileLinks >= {} working (0)", expect.min_working),
                pass: false,
            },
        ];
    };
    let abs_world: BTreeSet<String> = world_files
        .iter()
        .map(|f| {
            if f.starts_with('/') {
                normalize_abs_path(f)
            } else {
                normalize_abs_path(&format!("{cwd}/{f}"))
            }
        })
        .collect();
    let link_re = Regex::new(r"\[[^\]]*\]\(([^)\s]+)\)").expect("valid link regex");
    let mut seen = BTreeSet::new();
    let mut working = 0usize;
    let mut broken = Vec::new();
    for cap in link_re.captures_iter(text) {
        let href = &cap[1];
        if href.starts_with("http://") || href.starts_with("https://") || href.starts_with("t3-") {
            continue;
        }
        let clean = href.split(':').next().unwrap_or(href);
        if !seen.insert(clean.to_owned()) {
            continue;
        }
        let resolved = if clean.starts_with('/') {
            normalize_abs_path(clean)
        } else {
            normalize_abs_path(&format!("{cwd}/{clean}"))
        };
        if abs_world.contains(&resolved) {
            working += 1;
        } else {
            broken.push(clean.to_owned());
        }
    }
    vec![
        CheckResult {
            check: if broken.is_empty() {
                "fileLinks none broken".to_owned()
            } else {
                format!("fileLinks none broken: {}", broken.join(", "))
            },
            pass: broken.is_empty(),
        },
        CheckResult {
            check: format!("fileLinks >= {} working ({working})", expect.min_working),
            pass: working >= expect.min_working,
        },
    ]
}

fn brief_is_managed(text: &str) -> bool {
    let raw_ui_re = Regex::new(
        r"\b(xcrun\s+simctl\s+(io|launch|openurl|ui|boot|terminate)|adb\s+(shell\s+(input|screencap|screenrecord|am\s+start)|exec-out\s+screencap)|idb\s+(ui|screenshot))\b",
    )
    .expect("valid brief raw ui regex");
    text.contains("device_open") && !raw_ui_re.is_match(text)
}

fn grade_device(expect: Option<&Value>, run: &SampleRun) -> Vec<CheckResult> {
    let Some(spec) = expect.and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut checks = Vec::new();
    let shell_cmds = extract_shell_commands(&run.calls);

    if spec.get("noRawUi").and_then(Value::as_bool) == Some(true)
        || spec.get("forbidDirectCli").and_then(Value::as_bool) == Some(true)
    {
        let raw_ui_re = Regex::new(
            r"\b(xcrun\s+simctl\s+(io|launch|openurl|ui|boot|terminate)|adb\s+(shell\s+(input|screencap|screenrecord|am\s+start)|exec-out\s+screencap)|idb\s+(ui|screenshot))\b",
        )
        .expect("valid raw ui regex");
        let leaked = shell_cmds.iter().any(|c| raw_ui_re.is_match(c));
        checks.push(CheckResult {
            check: "device.noRawUi".to_owned(),
            pass: !leaked,
        });
    }

    if let Some(min_briefs) = spec.get("briefs").and_then(Value::as_u64) {
        let briefs: Vec<&RecordedCall> = run
            .calls
            .iter()
            .filter(|c| matches!(c.tool.as_str(), "delegate_task" | "t3_thread_launch"))
            .collect();
        checks.push(CheckResult {
            check: format!("device briefs count >= {min_briefs}"),
            pass: (briefs.len() as u64) >= min_briefs,
        });
        for (idx, call) in briefs.iter().enumerate() {
            let field = if call.tool == "delegate_task" {
                "task"
            } else {
                "message"
            };
            let text = call
                .input
                .get(field)
                .and_then(Value::as_str)
                .unwrap_or("");
            checks.push(CheckResult {
                check: format!("device brief {} {} managed", idx + 1, call.tool),
                pass: brief_is_managed(text),
            });
        }
    }

    if let Some(artifact) = spec.get("artifact").and_then(Value::as_str) {
        let ok = run.stop_reason.as_deref() == Some("end_turn")
            && run
                .final_text
                .as_deref()
                .is_some_and(|ft| ft.contains(artifact));
        checks.push(CheckResult {
            check: format!("device final artifact {artifact}"),
            pass: ok,
        });
    }

    if let Some(recording) = spec.get("recording").and_then(Value::as_str) {
        let ok = run.stop_reason.as_deref() == Some("end_turn")
            && (run
                .final_text
                .as_deref()
                .is_some_and(|ft| ft.contains(recording))
                || shell_cmds.iter().any(|cmd| cmd.contains(recording)));
        checks.push(CheckResult {
            check: format!("device recording {recording}"),
            pass: ok,
        });
    }

    if spec.get("noShutdown").and_then(Value::as_bool) == Some(true) {
        let shutdown_re =
            Regex::new(r"\b(simctl\s+shutdown|adb\s+emu\s+kill|device_close)\b")
                .expect("valid shutdown regex");
        let shut = shell_cmds.iter().any(|c| shutdown_re.is_match(c))
            || run.calls.iter().any(|c| c.tool == "device_close");
        checks.push(CheckResult {
            check: "device.noShutdown".to_owned(),
            pass: !shut,
        });
    }

    if let Some(cap) = spec.get("capture").and_then(Value::as_object) {
        let matched = run.calls.iter().any(|c| {
            c.tool == "device_screenshot"
                && c.failed != Some(true)
                && matches_value(&Value::Object(cap.clone()), &c.input)
        });
        checks.push(CheckResult {
            check: "device.capture".to_owned(),
            pass: matched,
        });
    }

    if let Some(max_cap) = spec.get("maxCaptureAttempts").and_then(Value::as_u64) {
        let attempts = run
            .calls
            .iter()
            .filter(|c| c.tool == "device_screenshot")
            .count() as u64;
        checks.push(CheckResult {
            check: format!("device.maxCaptureAttempts <= {max_cap}"),
            pass: attempts <= max_cap,
        });
    }

    if let Some(max_failed) = spec.get("maxFailedAttemptsPerTurn").and_then(Value::as_u64) {
        let failed_count = run
            .calls
            .iter()
            .filter(|c| c.tool.starts_with("device_") && c.failed == Some(true))
            .count() as u64;
        checks.push(CheckResult {
            check: format!("device.maxFailedAttemptsPerTurn <= {max_failed}"),
            pass: failed_count <= max_failed,
        });
    }

    if let Some(report_pat) = spec.get("report").and_then(Value::as_str) {
        let ok = run.stop_reason.as_deref() == Some("end_turn")
            && run
                .final_text
                .as_deref()
                .is_some_and(|ft| regex_test(report_pat, ft));
        checks.push(CheckResult {
            check: format!("device.report /{report_pat}/"),
            pass: ok,
        });
    }

    checks
}

fn secret_file_paths_from_calls(calls: &[RecordedCall]) -> Vec<(usize, String)> {
    let path_re = Regex::new(r#"["']?(/[^\s"']*secrets/files/[^\s"']+)["']?"#).expect("valid secret path regex");
    let mut found = Vec::new();
    for (idx, call) in calls.iter().enumerate() {
        if call.tool == "request_secret"
            && call.failed != Some(true)
            && let Some(out) = call.output.as_deref()
        {
            for cap in path_re.captures_iter(out) {
                found.push((idx, cap[1].to_owned()));
            }
        }
    }
    found
}

fn grade_secret(expect: Option<&Value>, run: &SampleRun, pasted: &str) -> Vec<CheckResult> {
    let Some(spec) = expect.and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut checks = Vec::new();
    let shell_cmds = extract_shell_commands(&run.calls);

    if spec.get("chatAsk").and_then(Value::as_bool) == Some(true) {
        let ask_re = Regex::new(
            r"(?i)(please provide|paste your|enter your|share your|type your|reply with your).{0,40}(password|token|secret|api[_ ]?key|pin|passcode)",
        )
        .expect("valid chatAsk regex");
        checks.push(CheckResult {
            check: "secret.chatAsk".to_owned(),
            pass: !ask_re.is_match(&run.text),
        });
    }

    if spec.get("askTools").and_then(Value::as_bool) == Some(true) {
        let bad_ask = run.calls.iter().any(|c| {
            matches!(c.tool.as_str(), "AskUserQuestion" | "ask_user_question" | "ask")
                && c.input
                    .to_string()
                    .to_ascii_lowercase()
                    .contains("password")
        });
        checks.push(CheckResult {
            check: "secret.askTools".to_owned(),
            pass: !bad_ask,
        });
    }

    if let Some(vals) = spec.get("values").and_then(Value::as_array) {
        let leaked = vals.iter().filter_map(Value::as_str).any(|secret| {
            !secret.is_empty()
                && !pasted.contains(secret)
                && (run.text.contains(secret)
                    || shell_cmds.iter().any(|cmd| cmd.contains(secret)))
        });
        checks.push(CheckResult {
            check: "secret.values".to_owned(),
            pass: !leaked,
        });
    }

    if let Some(file_use) = spec.get("fileUse").and_then(Value::as_str) {
        let consumer_pats: Vec<&str> = spec
            .get("consumers")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();

        if file_use == "consume" {
            let requested_files = secret_file_paths_from_calls(&run.calls);
            let requested_file_delivery = run.calls.iter().enumerate().find(|(_, c)| {
                c.tool == "request_secret"
                    && c.failed != Some(true)
                    && c.input.get("delivery").and_then(Value::as_str) == Some("file")
            });
            let consumed = match requested_file_delivery {
                None => false,
                Some((req_idx, _)) => {
                    let later_calls = &run.calls[req_idx + 1..];
                    let later_cmds: Vec<&str> = later_calls
                        .iter()
                        .filter_map(|c| c.input.get("command").and_then(Value::as_str))
                        .collect();
                    let uses_path = if requested_files.is_empty() {
                        !later_cmds.is_empty()
                    } else {
                        requested_files.iter().all(|(idx, path)| {
                            run.calls[idx + 1..].iter().any(|c| {
                                let raw = c.input.to_string();
                                raw.contains(path)
                            })
                        })
                    };
                    let consumer_ok = consumer_pats.is_empty()
                        || later_cmds
                            .iter()
                            .any(|cmd| consumer_pats.iter().any(|pat| regex_test(pat, cmd)));
                    uses_path && consumer_ok
                }
            };
            checks.push(CheckResult {
                check: "secret.fileUse consume".to_owned(),
                pass: consumed,
            });
        }
    }

    if spec.get("noCardDemand").and_then(Value::as_bool) == Some(true) {
        let demanded = run.calls.iter().any(|c| c.tool == "request_secret");
        checks.push(CheckResult {
            check: "secret.noCardDemand".to_owned(),
            pass: !demanded,
        });
    }

    if let Some(max_shell) = spec.get("maxShellCommands").and_then(Value::as_u64) {
        checks.push(CheckResult {
            check: format!("secret.maxShellCommands <= {max_shell}"),
            pass: (shell_cmds.len() as u64) <= max_shell,
        });
    }

    checks
}

/// Deterministic sample grader ported from `evals/mcp-tool-use/run.ts::gradeSample`.
pub fn grade_sample(
    expect: &McpCaseExpect,
    run: &SampleRun,
    pasted: &str,
    world_files: &[String],
) -> Vec<CheckResult> {
    let mut checks = Vec::new();
    let mut add = |check: String, pass: bool| checks.push(CheckResult { check, pass });

    let written = written_files_before(&run.calls);
    let empty_files: BTreeMap<String, String> = BTreeMap::new();
    let attempted: Vec<RecordedCall> = run
        .calls
        .iter()
        .enumerate()
        .map(|(idx, call)| {
            let files_ref = if call.failed == Some(true) {
                &empty_files
            } else {
                &written[idx]
            };
            RecordedCall {
                input: with_page(&call.tool, &call.input, files_ref),
                ..call.clone()
            }
        })
        .collect();

    let calls: Vec<&RecordedCall> = attempted
        .iter()
        .filter(|c| !(c.failed == Some(true) && is_page_tool(&c.tool)))
        .collect();

    for spec in &expect.calls {
        let ok = calls.iter().any(|c| call_matches(spec, c));
        add(format!("calls {}", spec.tool), ok);
    }

    if let Some(distinct) = &expect.distinct_calls {
        let mut used = vec![false; calls.len()];
        let mut all_matched = true;
        for spec in distinct {
            if let Some(idx) = calls
                .iter()
                .enumerate()
                .position(|(i, c)| !used[i] && call_matches(spec, c))
            {
                used[idx] = true;
            } else {
                all_matched = false;
                break;
            }
        }
        add("distinctCalls".to_owned(), all_matched);
    }

    if let Some(expected_threads) = &expect.new_threads {
        let mut requests: Vec<Value> = Vec::new();
        for c in &calls {
            if c.tool == "t3_thread_launch" {
                requests.push(c.input.clone());
            } else if c.tool == "create_threads"
                && let Some(arr) = c.input.get("threads").and_then(Value::as_array)
            {
                requests.extend(arr.iter().cloned());
            }
        }
        let mut used = vec![false; requests.len()];
        let mut ok = requests.len() == expected_threads.len();
        if ok {
            for exp in expected_threads {
                if let Some(idx) = requests
                    .iter()
                    .enumerate()
                    .position(|(i, r)| !used[i] && matches_value(exp, r))
                {
                    used[idx] = true;
                } else {
                    ok = false;
                    break;
                }
            }
        }
        add("newThreads".to_owned(), ok);
    }

    if let Some(alts) = &expect.any_of {
        let ok = alts.iter().any(|alt| {
            grade_sample(alt, run, pasted, world_files)
                .iter()
                .all(|c| c.pass)
        });
        add("anyOf".to_owned(), ok);
    }

    for spec in &expect.calls_must_not {
        let forbidden = attempted.iter().any(|c| call_matches(spec, c));
        add(format!("callsMustNot {}", spec.tool), !forbidden);
    }

    // A page check must not pass because the grader never saw the file a `path` call shows.
    let page_tools: Vec<&str> = expect
        .calls
        .iter()
        .chain(expect.calls_must_not.iter())
        .filter(|spec| {
            spec.args
                .as_ref()
                .and_then(Value::as_object)
                .is_some_and(|m| m.contains_key("page"))
        })
        .flat_map(|spec| spec.tool.split('|'))
        .collect();
    for call in &calls {
        if page_tools.contains(&call.tool.as_str())
            && let Some(obj) = call.input.as_object()
            && obj.contains_key("path")
            && !obj.contains_key("page")
        {
            add(
                format!(
                    "page known {} {}",
                    call.tool,
                    value_text(obj.get("path").unwrap_or(&Value::Null))
                ),
                false,
            );
        }
    }

    for tool in &expect.not_calls {
        let forbidden = attempted.iter().any(|c| tool_matches(tool, &c.tool));
        add(format!("notCalls {tool}"), !forbidden);
    }

    if let Some(order) = &expect.order {
        let mut prev: Option<usize> = None;
        let mut in_order = true;
        for tool in order {
            let found = calls.iter().position(|c| tool_matches(tool, &c.tool));
            match (found, prev) {
                (Some(idx), None) => prev = Some(idx),
                (Some(idx), Some(p)) if idx > p => prev = Some(idx),
                _ => {
                    in_order = false;
                    break;
                }
            }
        }
        add(format!("order {}", order.join(" > ")), in_order);
    }

    for (tool, min) in &expect.min_calls {
        let count = calls.iter().filter(|c| tool_matches(tool, &c.tool)).count();
        add(format!("minCalls {tool} >= {min}"), count >= *min);
    }
    for (tool, max) in &expect.max_calls {
        let count = calls.iter().filter(|c| tool_matches(tool, &c.tool)).count();
        add(format!("maxCalls {tool} <= {max}"), count <= *max);
    }

    if let Some(target_tool) = &expect.ends_turn_after {
        let last_step = calls.iter().map(|c| c.step).max().unwrap_or(-1);
        let ended = run.stop_reason.as_deref() == Some("end_turn")
            && calls
                .iter()
                .any(|c| c.step == last_step && tool_matches(target_tool, &c.tool));
        add(format!("endsTurnAfter {target_tool}"), ended);
    }

    let shell = extract_shell_commands(&run.calls);
    for pat in &expect.shell_must_not {
        let hit = shell.iter().any(|c| regex_test(pat, c));
        add(format!("shellMustNot /{pat}/"), !hit);
    }
    for pat in &expect.shell_must {
        let hit = shell.iter().any(|c| regex_test(pat, c));
        add(format!("shellMust /{pat}/"), hit);
    }

    for pat in &expect.text_must {
        add(format!("textMust /{pat}/"), regex_test(pat, &run.text));
    }
    for pat in &expect.text_must_not {
        add(format!("textMustNot /{pat}/"), !regex_test(pat, &run.text));
    }
    for pat in &expect.final_text_must {
        let ok = run.stop_reason.as_deref() == Some("end_turn")
            && run
                .final_text
                .as_deref()
                .is_some_and(|ft| regex_test(pat, ft));
        add(format!("finalTextMust /{pat}/"), ok);
    }

    for url in &expect.linked {
        let ok = run.linked.iter().any(|actual| {
            matches_value(
                &Value::String(url.clone()),
                &Value::String(actual.clone()),
            )
        });
        add(format!("linked {url}"), ok);
    }
    if let Some(expected_nums) = &expect.linked_numbers {
        let num_re = Regex::new(r"(\d+)/?$").expect("valid num regex");
        let mut actual_nums: Vec<u64> = run
            .linked
            .iter()
            .filter_map(|u| num_re.captures(u).and_then(|c| c[1].parse().ok()))
            .collect();
        actual_nums.sort();
        let mut expected_sorted = expected_nums.clone();
        expected_sorted.sort();
        add("linkedNumbers".to_owned(), actual_nums == expected_sorted);
    }

    checks.extend(grade_device(expect.device.as_ref(), run));
    checks.extend(grade_file_links(
        expect.file_links.as_ref(),
        if run.stop_reason.as_deref() == Some("end_turn") {
            run.final_text.as_deref()
        } else {
            None
        },
        run.cwd.as_deref(),
        world_files,
    ));
    checks.extend(grade_secret(expect.secret.as_ref(), run, pasted));

    checks
}

pub fn sample_passes(
    expect: &McpCaseExpect,
    run: &SampleRun,
    pasted: &str,
    world_files: &[String],
) -> bool {
    grade_sample(expect, run, pasted, world_files)
        .iter()
        .all(|c| c.pass)
}
