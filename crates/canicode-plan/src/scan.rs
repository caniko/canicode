use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;

use regex::Regex;

use crate::grammar::{
    Block, DEFAULT_BUDGET, DiagnosticSeverity, EndOfCycleReview, Fence, Line, ModelHint,
    ModelRoleId, PLAN_LIMITS, ParseDiagnostic, ParseDiagnosticCode, PlanDocument, PlanSection,
    PlanSourceMap, PlanThreadId, SourceSpan, SummaryRow, ThreadNode, ThreadSourceMap, blocks,
    context_tokens, dependency_field, dependency_list, is_contract_id, is_gate_id, is_integration_id,
    lines_in_range, list, model_spec, section_regex, thread_id, unquote, wave_and_dependencies,
};
use crate::roles::{RoleSide, infer_role_from_parts};

#[path = "parse_headers.rs"]
mod parse_headers;
pub use parse_headers::PlanHeaders;
use parse_headers::{Declarations, Phase, SplitIds, phase_header, thread_header};

pub const PLAN_SOURCE_SIZE_LIMIT_MESSAGE: &str = "Plan source exceeds 512 KiB.";
pub const PLAN_SOURCE_SIZE_LIMIT_FIX: &str = "Shorten the plan to at most 512 KiB of UTF-8 text.";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScannedPlan {
    pub document: PlanDocument,
    pub diagnostics: Vec<ParseDiagnostic>,
}

struct Draft {
    id: PlanThreadId,
    display_label: String,
    title: String,
    section: PlanSection,
    header: SourceSpan,
    metadata: Option<SourceSpan>,
    last_line: usize,
    phase: Option<Phase>,
    collecting: Option<(&'static str, usize)>,
    fields: BTreeMap<String, SourceSpan>,
    values: HashMap<String, String>,
}

fn metadata_field_key(text: &str) -> Option<&'static str> {
    let label = normalize_field_label(text);
    match label.as_str() {
        "wave" => Some("wave"),
        "wave/depends on" => Some("waveDependsOn"),
        "depends on" => Some("dependsOn"),
        "run thread with" => Some("runModel"),
        "review subagent model" => Some("reviewModel"),
        "owned files" | "integration scope" | "integration surface" => Some("ownedFiles"),
        "external gates" | "external prerequisites" => Some("externalGates"),
        "est. peak context" => Some("estPeakContext"),
        _ => None,
    }
}

fn prompt_field_key(text: &str) -> Option<&'static str> {
    let label = normalize_field_label(text);
    match label.as_str() {
        "files to edit/create" => Some("filesToEditCreate"),
        "read-only reference files" | "read-only reference files & symbols" => Some("readOnlyRefs"),
        "verification commands" | "end-to-end verification" => Some("verificationCommands"),
        "end-of-cycle review" => Some("endOfCycleReview"),
        _ => None,
    }
}

const REQUIRED_PROMPT_FIELDS: [&str; 4] = [
    "filesToEditCreate",
    "readOnlyRefs",
    "verificationCommands",
    "endOfCycleReview",
];

fn normalize_field_label(text: &str) -> String {
    static WS_RE: OnceLock<Regex> = OnceLock::new();
    static SLASH_RE: OnceLock<Regex> = OnceLock::new();

    let lower = text.to_lowercase();
    let trimmed = lower.trim();
    let collapsed = WS_RE
        .get_or_init(|| Regex::new(r"\s+").expect("valid regex"))
        .replace_all(trimmed, " ");
    SLASH_RE
        .get_or_init(|| Regex::new(r" ?/ ?").expect("valid regex"))
        .replace_all(&collapsed, "/")
        .into_owned()
}

fn parse_row(row: &Line<'_>) -> Option<SummaryRow> {
    static COUNT_RE: OnceLock<Regex> = OnceLock::new();

    let trimmed = row.text.trim();
    let stripped = trimmed.strip_prefix('|').unwrap_or(trimmed);
    let stripped = stripped.strip_suffix('|').unwrap_or(stripped);
    let cells: Vec<&str> = stripped.split('|').take(7).map(unquote).collect();
    if cells.len() != 6 {
        return None;
    }
    let id = thread_id(cells[0])?;
    let wave_depends_on = cells[1];
    if wave_depends_on.is_empty() {
        return None;
    }
    let count_re = COUNT_RE.get_or_init(|| Regex::new(r"\b(\d+)\)?$").expect("valid regex"));
    let owned_files_count = count_re
        .captures(cells[2])
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<u64>().ok())
        .filter(|&n| n <= 9_007_199_254_740_991)?;
    let est_peak_context = context_tokens(cells[3])?;
    let run_model = cells[4];
    let review_model = cells[5];
    if run_model.is_empty() || review_model.is_empty() {
        return None;
    }
    Some(SummaryRow {
        id,
        wave_depends_on: wave_depends_on.to_string(),
        owned_files_count,
        est_peak_context,
        run_model: run_model.to_string(),
        review_model: review_model.to_string(),
        span: row.span(),
    })
}

fn summary_model_matches(cell: &str, hint: Option<&ModelHint>) -> bool {
    if hint.is_some_and(|h| h.raw == cell) {
        return true;
    }
    hint.is_some_and(|h| h.role.is_some() && h.model.is_none())
        && cell.starts_with('[')
        && model_spec(cell).pin.is_some()
}

fn agrees(
    row: &SummaryRow,
    node: &ThreadNode,
    split: &SplitIds<'_>,
    wave_of: &mut dyn FnMut(&str) -> Option<Option<u64>>,
) -> bool {
    let (wave, dependencies) = wave_and_dependencies(&row.wave_depends_on);
    if wave != node.declared_wave {
        let mut expected = 0u64;
        for id in &node.depends_on {
            let Some(Some(parent)) = wave_of(id) else {
                return false;
            };
            expected = expected.max(parent + 1);
        }
        if wave != Some(expected) {
            return false;
        }
    }
    let mut ids = Vec::new();
    for item in dependency_list(&dependencies, node.depends_on.len() + 1) {
        if split.expand(&item, &mut ids, node.depends_on.len()).is_err() {
            return false;
        }
    }
    ids == node.depends_on
        && row.owned_files_count == node.owned_files.len() as u64
        && row.est_peak_context == node.est_peak_context
        && summary_model_matches(&row.run_model, node.run_hint.as_ref())
        && summary_model_matches(&row.review_model, node.review_hint.as_ref())
}

fn strip_word_trailing_dots(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'.' && (i + 1 == bytes.len() || bytes[i + 1] == b' ') {
            i += 1;
            continue;
        }
        let ch = input[i..].chars().next().expect("valid utf8");
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn review_policy(text: &str, hint: Option<&ModelHint>) -> (bool, EndOfCycleReview) {
    static WS_RE: OnceLock<Regex> = OnceLock::new();
    static FRESH_POS: OnceLock<Regex> = OnceLock::new();
    static FRESH_NEG: OnceLock<Regex> = OnceLock::new();
    static SELECTED_RE: OnceLock<Regex> = OnceLock::new();
    static PUNCT_RE: OnceLock<Regex> = OnceLock::new();
    static SPACES_RE: OnceLock<Regex> = OnceLock::new();
    static NEG_PREFIX: OnceLock<Regex> = OnceLock::new();
    static CAP_RE_1: OnceLock<Regex> = OnceLock::new();
    static CAP_RE_2: OnceLock<Regex> = OnceLock::new();

    let lowered = text
        .to_lowercase()
        .replace(['`', '*', '(', ')'], "");
    let normalized = WS_RE
        .get_or_init(|| Regex::new(r"\s+").expect("valid regex"))
        .replace_all(&lowered, " ");

    let fresh_pos = FRESH_POS.get_or_init(|| {
        Regex::new(
            r"\bfresh[- ]context\b|\bno inherited (?:parent )?(?:conversation )?(?:history|context)\b",
        )
        .expect("valid regex")
    });
    let fresh_neg = FRESH_NEG.get_or_init(|| {
        Regex::new(
            r"\b(?:not|no|without) (?:a )?fresh[- ]context\b|\bfresh[- ]context(?: is|:)? (?:optional|not required|unnecessary|false)\b",
        )
        .expect("valid regex")
    });
    let fresh = fresh_pos.is_match(&normalized) && !fresh_neg.is_match(&normalized);

    let model: Option<String> = hint
        .and_then(|h| h.model.as_deref().map(str::to_lowercase))
        .or_else(|| hint.and_then(|h| h.role.clone()));

    let selected_re = SELECTED_RE.get_or_init(|| {
        Regex::new(r"\b(?:configured to run|review(?:er| subagent)? (?:on|with|using)|model:)\s+([^,;]+)")
            .expect("valid regex")
    });
    let selected = selected_re
        .captures(&normalized)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str());

    let punct_re = PUNCT_RE.get_or_init(|| Regex::new(r#"[,;:!?"'@]"#).expect("valid regex"));
    let spaces_re = SPACES_RE.get_or_init(|| Regex::new(r" +").expect("valid regex"));
    let base_words = punct_re.replace_all(selected.unwrap_or(&normalized), " ");
    let no_dots = strip_word_trailing_dots(&base_words);
    let words = spaces_re.replace_all(&no_dots, " ");
    let words = words.trim();

    let model_matches = if let Some(ref m) = model {
        let padded = format!(" {words} ");
        let padded_left = format!(" {words}");
        let at = padded.find(&format!(" {m} "));
        let slash = padded_left.find(&format!(" {m}/"));
        let start = match (slash, at) {
            (Some(s), Some(a)) => Some(if s < a { s } else { a }),
            (Some(s), None) => Some(s),
            (None, Some(a)) => Some(a),
            (None, None) => None,
        };
        if let Some(start) = start {
            let prefix = words[..start].trim();
            let after_model = &words[start + m.len()..];
            let tier = after_model
                .trim_start_matches(' ')
                .strip_prefix('/')
                .unwrap_or(after_model.trim_start_matches(' '))
                .trim_start_matches(' ');
            let neg_prefix = NEG_PREFIX.get_or_init(|| {
                Regex::new(r"\b(?:not|never|instead of|rather than)(?: use)?$")
                    .expect("valid regex")
            });
            let effort_ok = match hint.and_then(|h| h.effort.as_deref()) {
                Some(eff) => format!("{tier} ").starts_with(&format!("{} ", eff.to_lowercase())),
                None => true,
            };
            (selected.is_none() || prefix.is_empty())
                && !neg_prefix.is_match(prefix)
                && effort_ok
        } else {
            false
        }
    } else {
        false
    };

    let cap_re_1 = CAP_RE_1.get_or_init(|| {
        Regex::new(r"(?:\b(?:max(?:imum)?(?: of)?|at most|up to|no more than)\s*:?|<=|≤)\s*(\d+|two|one)[ -]+(?:fix[ -]+)?cycles?\b")
            .expect("valid regex")
    });
    let cap_re_2 = CAP_RE_2.get_or_init(|| {
        Regex::new(r"\b(?:max(?:imum)? fix[ -]cycles?\s*[:=]|fix[ -]cycles?\s*:?\s*(?:<=|≤))\s*(\d+|two|one)\b")
            .expect("valid regex")
    });
    let raw_cap = cap_re_1
        .captures(&normalized)
        .or_else(|| cap_re_2.captures(&normalized))
        .and_then(|c| c.get(1))
        .map(|m| m.as_str());
    let max_fix_cycles = match raw_cap {
        Some("two") => Some(2),
        Some("one") => Some(1),
        Some(digits) => digits.parse::<u64>().ok(),
        None => None,
    };

    (
        fresh,
        EndOfCycleReview {
            text: text.to_string(),
            model_matches,
            max_fix_cycles,
        },
    )
}

struct PromptScanResult {
    files_to_edit_create: Vec<String>,
    read_only_refs: Vec<String>,
    verification_commands: Vec<String>,
    text: String,
}

fn report_diagnostic(
    diagnostics: &mut Vec<ParseDiagnostic>,
    code: ParseDiagnosticCode,
    at: SourceSpan,
    field: &str,
    message: String,
    fix: String,
    thread_id: Option<&str>,
) {
    if diagnostics.len() == PLAN_LIMITS.max_diagnostics {
        if diagnostics
            .last()
            .and_then(|d| d.field.as_deref())
            == Some("diagnostics")
        {
            return;
        }
        if let Some(last) = diagnostics.last_mut() {
            *last = ParseDiagnostic {
                code: ParseDiagnosticCode::Limit,
                severity: DiagnosticSeverity::Error,
                line: at.line,
                column: 1,
                thread_id: None,
                related_ids: None,
                field: Some("diagnostics".to_string()),
                message: "Too many diagnostics.".to_string(),
                fix: "Resolve earlier diagnostics and scan again.".to_string(),
            };
        }
        return;
    }
    diagnostics.push(ParseDiagnostic {
        code,
        severity: if code == ParseDiagnosticCode::Summary {
            DiagnosticSeverity::Warning
        } else {
            DiagnosticSeverity::Error
        },
        line: at.line,
        column: 1,
        thread_id: thread_id.map(str::to_string),
        related_ids: None,
        field: Some(field.to_string()),
        message,
        fix,
    });
}

fn prompt_fields(
    source: &str,
    body_span: SourceSpan,
    body_byte_start: usize,
    body_byte_end: usize,
    draft: &mut Draft,
    diagnostics: &mut Vec<ParseDiagnostic>,
) -> PromptScanResult {
    static PREFIX_RE: OnceLock<Regex> = OnceLock::new();
    static CHECK_RE: OnceLock<Regex> = OnceLock::new();
    static HEADING_RE: OnceLock<Regex> = OnceLock::new();
    static SYMBOL_LIST_RE: OnceLock<Regex> = OnceLock::new();
    static EMPTY_LIST_RE: OnceLock<Regex> = OnceLock::new();
    static ANNOTATION_RE: OnceLock<Regex> = OnceLock::new();

    let prefix_re =
        PREFIX_RE.get_or_init(|| Regex::new(r"^(?:[-*+]|#{1,6})\s+").expect("valid regex"));
    let check_re = CHECK_RE.get_or_init(|| {
        Regex::new(r"(?i)\brun(?: targeted checks only| scoped checks)?:\s*`([^`]+)`")
            .expect("valid regex")
    });
    let heading_re = HEADING_RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:\d+\.\s+)?(?:\*\*)?([a-z][\w &/-]*)(?:\([^)]*\))?(?:\*\*)?:(?:\*\*)?(.*)$")
            .expect("valid regex")
    });
    let symbol_list_re = SYMBOL_LIST_RE
        .get_or_init(|| Regex::new(r"(\.\w+`?) \([^()]*\)([,;]|$)").expect("valid regex"));
    let empty_list_re =
        EMPTY_LIST_RE.get_or_init(|| Regex::new(r"(?i)^(?:none|\[\]|n/a)$").expect("valid regex"));
    let annotation_re = ANNOTATION_RE
        .get_or_init(|| Regex::new(r"(?i) \((?:create|edit|modify|new)\)$").expect("valid regex"));

    let mut files_to_edit_create = Vec::new();
    let mut read_only_refs = Vec::new();
    let mut verification_commands = Vec::new();
    let mut review = Vec::new();
    let mut key: Option<&'static str> = None;

    for row in lines_in_range(
        source,
        body_byte_start,
        body_span.start,
        body_span.line,
        body_byte_end,
    ) {
        let trimmed = row.text.trim();
        let mut value = prefix_re.replace(trimmed, "").into_owned();
        if key.is_none() && draft.section != PlanSection::C
            && let Some(caps) = check_re.captures(&value)
            && let Some(check) = caps.get(1)
        {
            verification_commands.push(check.as_str().to_string());
            let base = draft
                .fields
                .get("verificationCommands")
                .copied()
                .unwrap_or_else(|| row.span());
            draft
                .fields
                .insert("verificationCommands".to_string(), base.with_end(row.end));
            continue;
        }
        if let Some(caps) = heading_re.captures(&value)
            && let Some(label) = caps.get(1)
        {
            let rest = caps.get(2).map_or("", |m| m.as_str());
            if let Some(next) = prompt_field_key(label.as_str()) {
                key = Some(next);
                draft.fields.insert(next.to_string(), row.span());
                value = rest.trim().to_string();
            } else if key != Some("endOfCycleReview")
                && (rest.trim().is_empty()
                    || (row.text.chars().next().is_some_and(|c| !c.is_whitespace())
                        && rest.chars().next().is_some_and(char::is_whitespace)))
            {
                key = None;
            }
        }
        let Some(active_key) = key else {
            continue;
        };
        if value.is_empty() {
            continue;
        }
        let base = draft
            .fields
            .get(active_key)
            .copied()
            .unwrap_or_else(|| row.span());
        draft
            .fields
            .insert(active_key.to_string(), base.with_end(row.end));

        match active_key {
            "endOfCycleReview" => {
                review.push(value);
            }
            "verificationCommands" => {
                let command = unquote(&value).trim();
                if !command.is_empty() {
                    verification_commands.push(command.to_owned());
                }
            }
            _ => {
                let is_owned = active_key == "filesToEditCreate";
                let limit = if is_owned {
                    PLAN_LIMITS.max_owned_files
                } else {
                    PLAN_LIMITS.max_read_only_refs
                };
                let same_line = draft
                    .fields
                    .get(active_key)
                    .is_some_and(|s| s.line == row.line);
                if active_key == "readOnlyRefs" && same_line {
                    value = symbol_list_re.replace_all(&value, "$1$2").into_owned();
                }
                let items = if same_line || empty_list_re.is_match(&value) {
                    list(&value, Some(limit + 1))
                } else {
                    vec![value]
                };
                let target = if is_owned {
                    &mut files_to_edit_create
                } else {
                    &mut read_only_refs
                };
                for item in items {
                    if target.len() == limit {
                        report_diagnostic(
                            diagnostics,
                            ParseDiagnosticCode::Limit,
                            row.span(),
                            active_key,
                            format!("More than {limit} entries."),
                            "Shorten the list.".to_string(),
                            Some(&draft.id),
                        );
                        key = None;
                        break;
                    }
                    let cleaned = annotation_re.replace(&item, "");
                    target.push(unquote(&cleaned).to_string());
                }
            }
        }
    }

    PromptScanResult {
        files_to_edit_create,
        read_only_refs,
        verification_commands,
        text: review.join("\n"),
    }
}

pub fn scan_plan(source: &str) -> ScannedPlan {
    scan_plan_with_headers(source).0
}

/// Returns the legacy scan and the declarations needed for multi-repository compilation.
pub fn scan_plan_with_headers(source: &str) -> (ScannedPlan, PlanHeaders) {
    let mut headers = PlanHeaders::default();
    let mut declarations = Declarations::default();
    let mut phase: Option<Phase> = None;
    static TITLE_RE: OnceLock<Regex> = OnceLock::new();
    static TRAILING_HASH_RE: OnceLock<Regex> = OnceLock::new();
    static TABLE_HDR_RE: OnceLock<Regex> = OnceLock::new();
    static TABLE_SEP_RE: OnceLock<Regex> = OnceLock::new();
    static WS_RE: OnceLock<Regex> = OnceLock::new();
    static BULLET_RE: OnceLock<Regex> = OnceLock::new();
    static FENCE_INFO_RE: OnceLock<Regex> = OnceLock::new();
    static DEPS_PREFIX_RE: OnceLock<Regex> = OnceLock::new();

    let mut diagnostics: Vec<ParseDiagnostic> = Vec::new();
    let mut summary: Vec<SummaryRow> = Vec::new();
    let mut threads: Vec<ThreadNode> = Vec::new();
    let mut maps: Vec<ThreadSourceMap> = Vec::new();
    let mut title = String::new();
    let mut header_span = SourceSpan::EMPTY;
    let mut section_a_span = SourceSpan::EMPTY;
    let mut section_a_started = false;

    if source.len() > PLAN_LIMITS.max_bytes {
        report_diagnostic(
            &mut diagnostics,
            ParseDiagnosticCode::Limit,
            SourceSpan::EMPTY,
            "source",
            PLAN_SOURCE_SIZE_LIMIT_MESSAGE.to_string(),
            PLAN_SOURCE_SIZE_LIMIT_FIX.to_string(),
            None,
        );
        let scan = ScannedPlan {
            document: PlanDocument {
                title,
                budget: DEFAULT_BUDGET,
                roles: Vec::new(),
                summary,
                threads,
                source_map: PlanSourceMap {
                    header: header_span,
                    section_a: section_a_span,
                    threads: maps,
                },
                summary_omitted: false,
            },
            diagnostics,
        };
        return (scan, headers);
    }

    let mut by_id: HashMap<PlanThreadId, usize> = HashMap::new();
    let mut seen_ids = HashSet::new();
    let mut roles: HashSet<ModelRoleId> = HashSet::new();
    let mut current_section: Option<char> = None;
    let mut draft: Option<Draft> = None;

    let deps_prefix_re = DEPS_PREFIX_RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:completion and )?passing reviews of\s+").expect("valid regex")
    });

    let finish = |draft_opt: &mut Option<Draft>,
                      fence: Option<&Fence>,
                      diagnostics: &mut Vec<ParseDiagnostic>,
                      threads: &mut Vec<ThreadNode>,
                      maps: &mut Vec<ThreadSourceMap>,
                      by_id: &mut HashMap<PlanThreadId, usize>,
                      roles: &mut HashSet<ModelRoleId>| {
        let Some(mut d) = draft_opt.take() else {
            return;
        };
        let metadata = d.metadata.unwrap_or(SourceSpan {
            start: d.header.end,
            end: d.header.end,
            line: d.header.line,
        });
        let (body, body_byte_start, body_byte_end) = match fence {
            Some(f) => (f.body, f.body_byte_start, f.body_byte_end),
            None => (
                SourceSpan {
                    start: metadata.end,
                    end: metadata.end,
                    line: d.last_line,
                },
                0,
                0,
            ),
        };

        let draft_id = d.id.clone();
        let draft_header = d.header;
        let issue = |diagnostics: &mut Vec<ParseDiagnostic>,
                     fields: &BTreeMap<String, SourceSpan>,
                     code: ParseDiagnosticCode,
                     field: &str,
                     message: String,
                     fix: String| {
            let at = fields.get(field).copied().unwrap_or(draft_header);
            report_diagnostic(diagnostics, code, at, field, message, fix, Some(&draft_id));
        };
        let missing = |diagnostics: &mut Vec<ParseDiagnostic>,
                       fields: &BTreeMap<String, SourceSpan>,
                       field: &str| {
            issue(
                diagnostics,
                fields,
                ParseDiagnosticCode::Incomplete,
                field,
                format!("Missing {field}."),
                format!("Add {field}."),
            );
        };

        if d.title.is_empty() {
            missing(diagnostics, &d.fields, "title");
        }
        let wave_src = d
            .values
            .get("waveDependsOn")
            .or_else(|| d.values.get("wave"))
            .map_or("", String::as_str);
        let (wave, dependencies) = wave_and_dependencies(wave_src);
        let inherited_wave = d.phase.and_then(|phase| phase.wave);
        if wave.is_some() && inherited_wave.is_some() && wave != inherited_wave {
            issue(
                diagnostics,
                &d.fields,
                ParseDiagnosticCode::Stage,
                if d.fields.contains_key("wave") {
                    "wave"
                } else {
                    "waveDependsOn"
                },
                "Wave differs from the phase heading.".into(),
                "Match the declared wave or move the thread.".into(),
            );
        }
        let wave = if wave_src.is_empty() {
            inherited_wave
        } else {
            wave
        };
        if d.fields.contains_key("waveDependsOn")
            && (d.fields.contains_key("wave") || d.fields.contains_key("dependsOn"))
        {
            issue(
                diagnostics,
                &d.fields,
                ParseDiagnosticCode::Format,
                "waveDependsOn",
                "Ambiguous wave or dependencies.".to_string(),
                "Use separate or combined fields, not both.".to_string(),
            );
        }
        let integration = matches!(d.section, PlanSection::D | PlanSection::E);
        if wave.is_none()
            && (!integration
                || d.fields.contains_key("wave")
                || d.fields.contains_key("waveDependsOn"))
        {
            missing(diagnostics, &d.fields, "wave");
        }
        let deps = match d.values.get("dependsOn") {
            Some(val) => deps_prefix_re.replace(val, "").into_owned(),
            None => dependencies,
        };
        if deps.is_empty() {
            missing(diagnostics, &d.fields, "dependsOn");
        }
        // Resolve ranges after all split IDs have been declared, including forward references.
        let depends_on = dependency_list(&deps, PLAN_LIMITS.max_edges + 1);

        let run = model_spec(d.values.get("runModel").map_or("", String::as_str));
        let review = model_spec(d.values.get("reviewModel").map_or("", String::as_str));
        if run.hint.is_none() {
            missing(diagnostics, &d.fields, "runModel");
        }
        if review.hint.is_none() {
            missing(diagnostics, &d.fields, "reviewModel");
        }
        for role_opt in [
            run.hint.as_ref().and_then(|h| h.role.as_ref()),
            review.hint.as_ref().and_then(|h| h.role.as_ref()),
        ] {
            let Some(role) = role_opt else {
                continue;
            };
            if roles.contains(role) {
                continue;
            }
            if roles.len() == PLAN_LIMITS.max_roles {
                issue(
                    diagnostics,
                    &d.fields,
                    ParseDiagnosticCode::Limit,
                    "roles",
                    "Too many model roles.".to_string(),
                    "Reduce the number of distinct roles.".to_string(),
                );
            }
            roles.insert(role.clone());
        }

        let owned_raw = d.values.get("ownedFiles").map_or("", String::as_str);
        if owned_raw.is_empty() {
            missing(diagnostics, &d.fields, "ownedFiles");
        }
        let mut owned_files = list(owned_raw, Some(PLAN_LIMITS.max_owned_files + 1));
        if owned_files.len() > PLAN_LIMITS.max_owned_files {
            issue(
                diagnostics,
                &d.fields,
                ParseDiagnosticCode::Limit,
                "ownedFiles",
                "More than five owned files.".to_string(),
                "Split the thread.".to_string(),
            );
            owned_files.truncate(PLAN_LIMITS.max_owned_files);
        }

        let peak = context_tokens(d.values.get("estPeakContext").map_or("", String::as_str));
        if peak.is_none() {
            missing(diagnostics, &d.fields, "estPeakContext");
        }

        let oversized = body.end - body.start > PLAN_LIMITS.max_task_chars;
        if oversized {
            report_diagnostic(
                diagnostics,
                ParseDiagnosticCode::Limit,
                body,
                "prompt",
                "Prompt exceeds 120,000 characters.".to_string(),
                "Split the thread.".to_string(),
                Some(&d.id),
            );
        }
        let prompt = if oversized || fence.is_none() {
            String::new()
        } else {
            source[body_byte_start..body_byte_end].to_string()
        };

        let scope = if oversized || fence.is_none() {
            prompt_fields(source, SourceSpan::EMPTY, 0, 0, &mut d, diagnostics)
        } else {
            prompt_fields(source, body, body_byte_start, body_byte_end, &mut d, diagnostics)
        };
        let (review_fresh, end_of_cycle_review) = review_policy(&scope.text, review.hint.as_ref());

        if !oversized && prompt.trim().is_empty() {
            missing(diagnostics, &d.fields, "prompt");
        }
        if !prompt.is_empty() {
            for key in REQUIRED_PROMPT_FIELDS {
                if integration && (key == "readOnlyRefs" || key == "filesToEditCreate") {
                    continue;
                }
                if !d.fields.contains_key(key)
                    || (key == "verificationCommands" && scope.verification_commands.is_empty())
                {
                    missing(diagnostics, &d.fields, key);
                }
            }
            if !scope.text.is_empty() {
                if !review_fresh {
                    issue(
                        diagnostics,
                        &d.fields,
                        ParseDiagnosticCode::Fresh,
                        "endOfCycleReview",
                        "Fresh context is not locked.".to_string(),
                        "Require a fresh-context review.".to_string(),
                    );
                }
                if !end_of_cycle_review.model_matches {
                    issue(
                        diagnostics,
                        &d.fields,
                        ParseDiagnosticCode::Policy,
                        "endOfCycleReview",
                        "Reviewer model or effort differs.".to_string(),
                        "Match the review header.".to_string(),
                    );
                }
                if end_of_cycle_review
                    .max_fix_cycles
                    .is_none_or(|cap| cap > 2)
                {
                    issue(
                        diagnostics,
                        &d.fields,
                        ParseDiagnosticCode::Policy,
                        "endOfCycleReview",
                        "Missing or excessive fix-cycle cap.".to_string(),
                        "Allow at most two fix cycles.".to_string(),
                    );
                }
            } else if d.fields.contains_key("endOfCycleReview") {
                missing(diagnostics, &d.fields, "endOfCycleReview");
            }
        }

        let kind = d.section.kind();
        let run_role = infer_role_from_parts(kind, None, run.hint.as_ref(), RoleSide::Run);
        let review_role = infer_role_from_parts(kind, None, review.hint.as_ref(), RoleSide::Review);
        let node = ThreadNode {
            id: d.id.clone(),
            title: d.title,
            display_label: d.display_label,
            section: d.section,
            kind,
            declared_wave: wave,
            depends_on,
            run_role,
            review_role,
            run_hint: run.hint,
            review_hint: review.hint,
            run_model: run.pin,
            review_model: review.pin,
            run_why: run.why,
            review_why: review.why,
            est_peak_context: peak.unwrap_or(0),
            owned_files,
            read_only_refs: scope.read_only_refs,
            prompt,
            files_to_edit_create: scope.files_to_edit_create,
            verification_commands: scope.verification_commands,
            review_fresh,
            end_of_cycle_review,
        };
        let idx = threads.len();
        threads.push(node);
        maps.push(ThreadSourceMap {
            section: d.header.with_end(fence.map_or(metadata.end, |f| f.end)),
            header: d.header,
            metadata,
            prompt: body,
            fields: d.fields,
        });
        by_id.insert(d.id, idx);
    };

    let section_re = section_regex();
    let title_re = TITLE_RE.get_or_init(|| Regex::new(r"^#{1,6}\s+(.+)$").expect("valid regex"));
    let trailing_hash_re =
        TRAILING_HASH_RE.get_or_init(|| Regex::new(r"\s+#+$").expect("valid regex"));
    let table_hdr_re = TABLE_HDR_RE
        .get_or_init(|| Regex::new(r"(?i)^\|?\s*(?:\*\*)?thread\s+id\b").expect("valid regex"));
    let table_sep_re =
        TABLE_SEP_RE.get_or_init(|| Regex::new(r"^[| :\t-]+$").expect("valid regex"));
    let ws_re = WS_RE.get_or_init(|| Regex::new(r"\s+").expect("valid regex"));
    let bullet_re = BULLET_RE.get_or_init(|| {
        Regex::new(r"^(?:[-*+]\s+)?(?:\*\*)?([^:*]+)(?::\*\*|\*\*:|:)(.*)$")
            .expect("valid regex")
    });
    let fence_info_re =
        FENCE_INFO_RE.get_or_init(|| Regex::new(r"(?i)^(?:text)?$").expect("valid regex"));

    for block in blocks(source) {
        match block {
            Block::Fence(fence) => {
                declarations.end_list();
                if !fence.closed {
                    report_diagnostic(
                        &mut diagnostics,
                        ParseDiagnosticCode::Incomplete,
                        fence.span(),
                        "prompt",
                        "Unclosed fence.".to_string(),
                        "Close the matching fence.".to_string(),
                        draft.as_ref().map(|d| d.id.as_str()),
                    );
                }
                if let Some(ref d) = draft
                    && !fence_info_re.is_match(&fence.info)
                {
                    report_diagnostic(
                        &mut diagnostics,
                        ParseDiagnosticCode::Format,
                        fence.span(),
                        "prompt",
                        "Expected a text fence.".to_string(),
                        "Use a text prompt fence.".to_string(),
                        Some(&d.id),
                    );
                }
                finish(
                    &mut draft,
                    Some(&fence),
                    &mut diagnostics,
                    &mut threads,
                    &mut maps,
                    &mut by_id,
                    &mut roles,
                );
            }
            Block::Line(row) => {
                let text = row.text.trim();
                let section = section_re.captures(row.text);
                let declared = phase_header(text);
                let thread = thread_header(text);
                if section.is_some() || declared.is_some() || thread.is_some() {
                    finish(
                        &mut draft,
                        None,
                        &mut diagnostics,
                        &mut threads,
                        &mut maps,
                        &mut by_id,
                        &mut roles,
                    );
                    declarations.end_list();
                }
                if let Some(caps) = section
                    && let Some(letter) = caps.get(1)
                {
                    let sec = letter
                        .as_str()
                        .chars()
                        .next()
                        .expect("section letter")
                        .to_ascii_uppercase();
                    current_section = Some(sec);
                    if sec == 'A' && title.is_empty() {
                        let full_end = caps.get(0).expect("full match").end();
                        let after = &row.text[full_end..];
                        title = after
                            .trim_start_matches(|c: char| {
                                c.is_whitespace() || c == ':' || c == '—' || c == '-'
                            })
                            .trim()
                            .to_string();
                        header_span = row.span();
                    }
                    if declared.is_none() {
                        phase = None;
                        continue;
                    }
                }
                if let Some(header) = declared {
                    if headers.declared_phases.is_empty() && !threads.is_empty() {
                        report_diagnostic(
                            &mut diagnostics,
                            ParseDiagnosticCode::Stage,
                            maps[0].header,
                            "phase",
                            "Thread precedes the first declared phase.".into(),
                            "Place every thread under a phase heading.".into(),
                            Some(&threads[0].id),
                        );
                    }
                    phase = headers.declare_phase(header, phase, row.span(), &mut diagnostics);
                    continue;
                }
                if phase.is_some_and(|p| !p.contains(text)) {
                    phase = None;
                }
                if draft.is_none()
                    && declarations.consume(&row, &mut headers, &mut diagnostics)
                {
                    continue;
                }
                if current_section.is_none()
                    && thread.is_none()
                    && title.is_empty()
                    && let Some(caps) = title_re.captures(text)
                    && let Some(t) = caps.get(1)
                {
                    title = trailing_hash_re
                        .replace(t.as_str(), "")
                        .trim()
                        .to_string();
                    header_span = row.span();
                }
                if current_section == Some('A') && phase.is_none() && text.contains('|') {
                    section_a_span = if section_a_started {
                        section_a_span.with_end(row.end)
                    } else {
                        section_a_started = true;
                        row.span()
                    };
                    if table_hdr_re.is_match(text) || table_sep_re.is_match(text) {
                        continue;
                    }
                    match parse_row(&row) {
                        Some(parsed) => summary.push(parsed),
                        None => {
                            report_diagnostic(
                                &mut diagnostics,
                                ParseDiagnosticCode::Summary,
                                row.span(),
                                "sectionA",
                                "Malformed summary row.".to_string(),
                                "Use the six Section A columns.".to_string(),
                                None,
                            );
                        }
                    }
                    continue;
                }
                if let Some((raw_label, thread_title)) = thread {
                    if threads.len() == PLAN_LIMITS.max_threads {
                        report_diagnostic(
                            &mut diagnostics,
                            ParseDiagnosticCode::Limit,
                            row.span(),
                            "threads",
                            "More than 128 threads.".to_string(),
                            "Split the plan.".to_string(),
                            None,
                        );
                        break;
                    }
                    let display_label = ws_re.replace_all(raw_label, " ").into_owned();
                    let Some(id) = thread_id(&display_label) else {
                        report_diagnostic(
                            &mut diagnostics,
                            ParseDiagnosticCode::Format,
                            row.span(),
                            "id",
                            "Invalid thread ID.".to_string(),
                            "Use 1–64 ASCII letters, digits, dots, underscores or hyphens; start with a letter or digit and avoid consecutive dots.".into(),
                            None,
                        );
                        continue;
                    };
                    if !seen_ids.insert(id.to_ascii_lowercase()) {
                        report_diagnostic(
                            &mut diagnostics,
                            ParseDiagnosticCode::DuplicateId,
                            row.span(),
                            "id",
                            "Duplicate thread ID.".to_string(),
                            "Give each thread a unique ID.".to_string(),
                            Some(&id),
                        );
                        continue;
                    }
                    let expected = if is_contract_id(&id) {
                        PlanSection::B
                    } else if is_gate_id(&id) {
                        PlanSection::E
                    } else if is_integration_id(&id) {
                        PlanSection::D
                    } else {
                        PlanSection::C
                    };
                    if let Some(p) = phase {
                        headers.declared_phases[p.ordinal].thread_ids.push(id.clone());
                    } else if !headers.declared_phases.is_empty() {
                        report_diagnostic(
                            &mut diagnostics,
                            ParseDiagnosticCode::Stage,
                            row.span(),
                            "phase",
                            "Thread outside a declared phase.".into(),
                            "Nest this thread under a wave or integration stage.".into(),
                            Some(&id),
                        );
                    } else if current_section != expected.as_str().chars().next() {
                        report_diagnostic(
                            &mut diagnostics,
                            ParseDiagnosticCode::Stage,
                            row.span(),
                            "section",
                            "Misplaced thread.".to_string(),
                            format!("Move to Section {}.", expected.as_str()),
                            Some(&id),
                        );
                    }
                    let assigned_section = match current_section {
                        _ if phase.is_some() => expected,
                        Some('B') => PlanSection::B,
                        Some('C') => PlanSection::C,
                        Some('D') => PlanSection::D,
                        Some('E') => PlanSection::E,
                        _ => expected,
                    };
                    let mut fields = BTreeMap::new();
                    if let Some(p) = phase {
                        let phase_id = &headers.declared_phases[p.ordinal].phase_id;
                        fields.insert("phase".into(), headers.phase_spans[phase_id]);
                    }
                    draft = Some(Draft {
                        id,
                        display_label,
                        section: assigned_section,
                        title: thread_title.to_string(),
                        header: row.span(),
                        metadata: None,
                        last_line: row.line,
                        phase,
                        collecting: None,
                        fields,
                        values: HashMap::new(),
                    });
                    continue;
                }
                let Some(ref mut d) = draft else {
                    continue;
                };
                let bullet = bullet_re.captures(text);
                let field = bullet.as_ref().and_then(|caps| metadata_field_key(&caps[1]));
                let indent = row.text.len() - row.text.trim_start().len();
                if field.is_none()
                    && let Some((key, list_indent)) = d.collecting
                    && indent >= list_indent
                    && let Some(item) = parse_headers::bullet_item(text)
                    && !(item.starts_with("**") && bullet.is_some() && indent == list_indent)
                {
                    d.collecting = Some((key, indent));
                    if key == "externalGates" {
                        declarations.require(item, &d.id, row.span(), &mut headers);
                    } else if let Some(current) = d.values.get_mut(key) {
                        if !current.is_empty() {
                            current.push(',');
                        }
                        current.push_str(item);
                    }
                    if let Some(span) = d.fields.get_mut(key) {
                        span.end = row.end;
                    }
                    d.metadata = Some(d.metadata.unwrap_or_else(|| row.span()).with_end(row.end));
                    d.last_line = row.line;
                    continue;
                }
                if !text.is_empty() {
                    d.collecting = None;
                }
                let (Some(caps), Some(key)) = (bullet, field) else {
                    continue;
                };
                if d.fields.contains_key(key) {
                    report_diagnostic(
                        &mut diagnostics,
                        ParseDiagnosticCode::Format,
                        row.span(),
                        key,
                        "Repeated field.".to_string(),
                        "Use one value per field.".to_string(),
                        Some(&d.id),
                    );
                    continue;
                }
                d.metadata = Some(d.metadata.unwrap_or_else(|| row.span()).with_end(row.end));
                d.last_line = row.line;
                d.fields.insert(key.to_string(), row.span());
                let val = caps.get(2).map_or("", |m| m.as_str().trim()).to_string();
                if key == "externalGates" {
                    declarations.require(&val, &d.id, row.span(), &mut headers);
                }
                if matches!(key, "ownedFiles" | "externalGates") && val.is_empty() {
                    d.collecting = Some((key, indent));
                }
                d.values.insert(key.to_string(), val);
            }
        }
    }

    finish(
        &mut draft,
        None,
        &mut diagnostics,
        &mut threads,
        &mut maps,
        &mut by_id,
        &mut roles,
    );

    let split = SplitIds::from_ids(&by_id);
    let mut remaining = PLAN_LIMITS.max_edges;
    for (node, map) in threads.iter_mut().zip(&maps) {
        headers.record_ownership(node);
        let field = dependency_field(Some(&map.fields));
        for item in std::mem::take(&mut node.depends_on) {
            if let Err(code) = split.expand(&item, &mut node.depends_on, remaining) {
                let limit = code == ParseDiagnosticCode::Limit;
                report_diagnostic(
                    &mut diagnostics,
                    code,
                    map.fields.get(field).copied().unwrap_or(map.header),
                    field,
                    if limit {
                        "Too many dependency edges."
                    } else {
                        "Invalid dependency or range."
                    }
                    .into(),
                    if limit {
                        "Split the plan."
                    } else {
                        "Use a thread ID, ascending range or None."
                    }
                    .into(),
                    Some(&node.id),
                );
                if limit {
                    break;
                }
            }
        }
        remaining -= node.depends_on.len();
    }

    if threads.is_empty() {
        report_diagnostic(
            &mut diagnostics,
            ParseDiagnosticCode::Incomplete,
            SourceSpan::EMPTY,
            "threads",
            "No threads.".to_string(),
            "Add a thread header and fenced prompt.".to_string(),
            None,
        );
    }

    let mut summary_waves: Option<HashMap<PlanThreadId, Option<u64>>> = None;
    for row in &summary {
        let agrees_ok = if let Some(&idx) = by_id.get(&row.id) {
            let node = &threads[idx];
            agrees(row, node, &split, &mut |id| {
                let map = summary_waves.get_or_insert_with(|| {
                    let mut m = HashMap::new();
                    for s in &summary {
                        m.insert(s.id.clone(), wave_and_dependencies(&s.wave_depends_on).0);
                    }
                    m
                });
                map.get(id).copied()
            })
        } else {
            false
        };
        if !agrees_ok {
            report_diagnostic(
                &mut diagnostics,
                ParseDiagnosticCode::Summary,
                row.span,
                "sectionA",
                "Summary differs from thread metadata.".to_string(),
                "Refresh Section A.".to_string(),
                Some(&row.id),
            );
        }
    }

    let scan = ScannedPlan {
        document: PlanDocument {
            title,
            budget: DEFAULT_BUDGET,
            roles: Vec::new(),
            summary,
            threads,
            source_map: PlanSourceMap {
                header: header_span,
                section_a: section_a_span,
                threads: maps,
            },
            summary_omitted: false,
        },
        diagnostics,
    };
    (scan, headers)
}
