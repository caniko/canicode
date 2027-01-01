use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::grammar::{
    Block, ModelRoleId, PLAN_LIMITS, Pin, PlanDocument, PlanThreadId, SourceSpan, SummaryRow,
    ThreadNode, ThreadSourceMap, blocks, dependency_field, is_valid_model_role_id, list,
    model_spec, section_regex, utf16_len, utf16_to_byte_offset,
};
use crate::prompt::{PLAN_DASH, WAVE_MAP_HEADER};
use crate::scan::scan_plan;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ModelChoice {
    Role(ModelRoleId),
    Pin(Pin),
}

fn deserialize_some_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadChanges {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "deserialize_some_option")]
    pub declared_wave: Option<Option<u64>>,
    #[serde(default)]
    pub depends_on: Option<Vec<PlanThreadId>>,
    #[serde(default)]
    pub owned_files: Option<Vec<String>>,
    #[serde(default)]
    pub read_only_refs: Option<Vec<String>>,
    #[serde(default)]
    pub est_peak_context: Option<u64>,
    #[serde(default)]
    pub run_why: Option<String>,
    #[serde(default)]
    pub review_why: Option<String>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub run_model: Option<ModelChoice>,
    #[serde(default)]
    pub review_model: Option<ModelChoice>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadModelPins {
    pub run: Pin,
    pub review: Pin,
}

#[expect(
    clippy::large_enum_variant,
    reason = "The public edit API borrows a single patch; boxing changes would break constructors"
)]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum PlanSourcePatch {
    #[serde(rename_all = "camelCase")]
    UpdateThread {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        original_source: Option<String>,
        thread_id: PlanThreadId,
        changes: ThreadChanges,
    },
    #[serde(rename_all = "camelCase")]
    RemapRole {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        original_source: Option<String>,
        role: ModelRoleId,
        to: ModelChoice,
    },
    #[serde(rename_all = "camelCase")]
    RefreshSummary {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        original_source: Option<String>,
        waves: Vec<Vec<PlanThreadId>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        models: Option<BTreeMap<PlanThreadId, ThreadModelPins>>,
    },
}

impl PlanSourcePatch {
    fn original_source(&self) -> Option<&str> {
        match self {
            Self::UpdateThread { original_source, .. }
            | Self::RemapRole { original_source, .. }
            | Self::RefreshSummary { original_source, .. } => original_source.as_deref(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Error, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PatchError {
    #[error("stale")]
    Stale,
    #[error("missing_thread")]
    MissingThread,
    #[error("invalid")]
    Invalid,
}

#[derive(Clone, Debug)]
struct Replacement {
    byte_start: usize,
    byte_end: usize,
    text: String,
}

fn span_bytes(source: &str, span: SourceSpan) -> Option<(usize, usize)> {
    let start = utf16_to_byte_offset(source, span.start)?;
    let end = utf16_to_byte_offset(source, span.end)?;
    (start <= end && end <= source.len()).then_some((start, end))
}

fn format_model(choice: &ModelChoice, role: Option<&str>) -> Option<String> {
    match choice {
        ModelChoice::Role(r) => is_valid_model_role_id(r).then(|| format!("@{r}")),
        ModelChoice::Pin(pin) => {
            let text = serde_json::to_string(pin).ok()?;
            if text.contains('|') || model_spec(&text).pin.as_ref() != Some(pin) {
                return None;
            }
            Some(match role {
                Some(r) => format!("@{r} {text}"),
                None => text,
            })
        }
    }
}

fn summary_edits(
    source: &str,
    document: &PlanDocument,
    summary: &[SummaryRow],
    waves: &[Vec<PlanThreadId>],
    models: Option<&BTreeMap<PlanThreadId, ThreadModelPins>>,
    edits: &mut Vec<Replacement>,
) -> bool {
    static HDR_RE: OnceLock<Regex> = OnceLock::new();
    static SEP_RE: OnceLock<Regex> = OnceLock::new();
    static EOL_RE: OnceLock<Regex> = OnceLock::new();

    let mut nodes: HashMap<&str, &ThreadNode> = document
        .threads
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    let pins: HashMap<&str, &Pin> = document
        .roles
        .iter()
        .map(|entry| (entry.role.as_str(), &entry.pin))
        .collect();

    let mut rows: Vec<String> = Vec::new();
    for (wave, ids) in waves.iter().enumerate() {
        for id in ids {
            let Some(node) = nodes.remove(id.as_str()) else {
                return false;
            };
            let resolved = models.and_then(|m| m.get(id));
            let run_cell = {
                let pin = resolved
                    .map(|r| &r.run)
                    .or(node.run_model.as_ref())
                    .or_else(|| pins.get(node.run_role.as_str()).copied());
                match pin {
                    Some(p) => {
                        let role_tag = node
                            .run_model
                            .as_ref()
                            .and_then(|_| node.run_hint.as_ref().and_then(|h| h.role.as_deref()));
                        format_model(&ModelChoice::Pin(p.clone()), role_tag)
                    }
                    None => node.run_hint.as_ref().map(|h| h.raw.clone()),
                }
            };
            let review_cell = {
                let pin = resolved
                    .map(|r| &r.review)
                    .or(node.review_model.as_ref())
                    .or_else(|| pins.get(node.review_role.as_str()).copied());
                match pin {
                    Some(p) => {
                        let role_tag = node.review_model.as_ref().and_then(|_| {
                            node.review_hint.as_ref().and_then(|h| h.role.as_deref())
                        });
                        format_model(&ModelChoice::Pin(p.clone()), role_tag)
                    }
                    None => node.review_hint.as_ref().map(|h| h.raw.clone()),
                }
            };
            let (Some(run_cell), Some(review_cell)) = (run_cell, review_cell) else {
                return false;
            };
            if run_cell.is_empty()
                || review_cell.is_empty()
                || run_cell.contains('|')
                || review_cell.contains('|')
            {
                return false;
            }
            let deps = if node.depends_on.is_empty() {
                "None".to_string()
            } else {
                node.depends_on.join(", ")
            };
            rows.push(format!(
                "| {id} | {wave} / {deps} | {} | {} | {run_cell} | {review_cell} |",
                node.owned_files.len(),
                node.est_peak_context,
            ));
        }
    }
    if !nodes.is_empty() || rows.is_empty() {
        return false;
    }

    let span = document.source_map.section_a;
    let row_starts: HashSet<usize> = summary.iter().map(|r| r.span.start).collect();
    let sec_re = section_regex();
    let hdr_re = HDR_RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:\*\*)?thread\s+id(?:\*\*)?\s*\|\s*(?:\*\*)?wave\s*/\s*depends\s+on\b")
            .expect("valid regex")
    });
    let sep_re = SEP_RE.get_or_init(|| Regex::new(r"^[| :\t-]+$").expect("valid regex"));

    let mut heading: Option<(usize, usize)> = None;
    let mut separator_line = 0usize;
    let mut table: Vec<(usize, usize)> = Vec::new();

    for block in blocks(source) {
        let Block::Line(row) = block else {
            continue;
        };
        if let Some(caps) = sec_re.captures(row.text)
            && let Some(letter) = caps.get(1)
        {
            if heading.is_some() {
                break;
            }
            if letter.as_str().eq_ignore_ascii_case("A") {
                heading = Some((row.byte_start, row.byte_end));
            }
        }
        if heading.is_none() || row.start < span.start || row.end > span.end {
            continue;
        }
        let text = row.text.trim();
        let text = text.strip_prefix('|').unwrap_or(text).trim_start();
        if hdr_re.is_match(text) {
            separator_line = row.line + 1;
        } else if !(row.line == separator_line && sep_re.is_match(text))
            && !row_starts.contains(&row.start)
        {
            continue;
        }
        table.push((row.byte_start, row.byte_end));
    }

    let Some((_, heading_byte_end)) = heading else {
        return false;
    };
    let eol = EOL_RE
        .get_or_init(|| Regex::new(r"\r\n?|\n").expect("valid regex"))
        .find(source)
        .map_or("\n", |m| m.as_str());
    let mut output: Vec<String> = WAVE_MAP_HEADER.split('\n').map(str::to_string).collect();
    output.extend(rows);

    if table.is_empty() {
        edits.push(Replacement {
            byte_start: heading_byte_end,
            byte_end: heading_byte_end,
            text: format!("{eol}{}", output.join(eol)),
        });
    } else {
        let last_idx = table.len() - 1;
        for (i, (byte_start, byte_end)) in table.into_iter().enumerate() {
            let text = if i == last_idx {
                if i < output.len() {
                    output[i..].join(eol)
                } else {
                    String::new()
                }
            } else {
                output.get(i).cloned().unwrap_or_default()
            };
            edits.push(Replacement {
                byte_start,
                byte_end,
                text,
            });
        }
    }
    true
}

fn prompt_edits(
    source: &str,
    map: &ThreadSourceMap,
    text: &str,
    edits: &mut Vec<Replacement>,
) -> bool {
    static OPENING_RE: OnceLock<Regex> = OnceLock::new();
    static CLOSING_RE: OnceLock<Regex> = OnceLock::new();

    if text.trim().is_empty() || utf16_len(text) > PLAN_LIMITS.max_task_chars {
        return false;
    }
    let Some((prompt_start, prompt_end)) = span_bytes(source, map.prompt) else {
        return false;
    };
    let Some((_, metadata_end)) = span_bytes(source, map.metadata) else {
        return false;
    };
    let Some((_, section_end)) = span_bytes(source, map.section) else {
        return false;
    };
    if metadata_end > prompt_start || prompt_end > section_end {
        return false;
    }

    let opening_re = OPENING_RE.get_or_init(|| {
        Regex::new(r"(?:^|[\r\n]) {0,3}(`{3,}|~{3,})[^\r\n]*(\r\n?|\n)$").expect("valid regex")
    });
    let closing_re = CLOSING_RE
        .get_or_init(|| Regex::new(r"^(\r\n?|\n)?( *)(`{3,}|~{3,})\s*$").expect("valid regex"));

    let before = &source[metadata_end..prompt_start];
    let Some(fence_caps) = opening_re.captures(before) else {
        return false;
    };
    let Some(marker_match) = fence_caps.get(1) else {
        return false;
    };
    let Some(open_eol) = fence_caps.get(2) else {
        return false;
    };
    let after = &source[prompt_end..section_end];
    let Some(close_caps) = closing_re.captures(after) else {
        return false;
    };
    let Some(close_marker) = close_caps.get(3) else {
        return false;
    };
    let marker = marker_match.as_str();
    if !close_marker.as_str().starts_with(marker) {
        return false;
    }

    let fence_char = marker.as_bytes()[0] as char;
    let mut size = marker.len();
    let mut cur_run = 0usize;
    for ch in text.chars() {
        if ch == fence_char {
            cur_run += 1;
            if cur_run + 1 > size {
                size = cur_run + 1;
            }
        } else {
            cur_run = 0;
        }
    }

    if size > marker.len() {
        let wider: String = std::iter::repeat_n(fence_char, size).collect();
        let open_at = metadata_end + marker_match.start();
        edits.push(Replacement {
            byte_start: open_at,
            byte_end: open_at + marker.len(),
            text: wider.clone(),
        });
        if close_marker.as_str().len() < size {
            let close_at = prompt_end + close_marker.start();
            edits.push(Replacement {
                byte_start: close_at,
                byte_end: close_at + close_marker.as_str().len(),
                text: wider,
            });
        }
    }

    let replacement_text = if close_caps.get(1).is_some() {
        text.to_string()
    } else {
        format!("{text}{}", open_eol.as_str())
    };
    edits.push(Replacement {
        byte_start: prompt_start,
        byte_end: prompt_end,
        text: replacement_text,
    });
    true
}

fn is_review_boundary_before(candidates: &str, start: usize) -> bool {
    if start == 0 {
        return true;
    }
    let Some(ch) = candidates[..start].chars().next_back() else {
        return true;
    };
    !(ch.is_ascii_alphanumeric() || matches!(ch, '_' | '@' | '.' | '/' | '-'))
}

fn is_review_boundary_after(candidates: &str, end: usize) -> bool {
    if end == candidates.len() {
        return true;
    }
    let Some(ch) = candidates[end..].chars().next() else {
        return true;
    };
    ch.is_whitespace() || matches!(ch, ',' | ';' | '.' | '!' | '?' | '`' | '*' | ')')
}

fn find_review_selection(
    candidates: &str,
    re: &Regex,
    from: usize,
) -> Option<(usize, usize)> {
    let mut pos = from;
    while pos <= candidates.len() {
        let m = re.find_at(candidates, pos)?;
        if is_review_boundary_before(candidates, m.start())
            && is_review_boundary_after(candidates, m.end())
        {
            return Some((m.start(), m.end()));
        }
        let next_step = candidates[m.start()..]
            .chars()
            .next()
            .map_or(1, char::len_utf8);
        pos = m.start() + next_step;
    }
    None
}

fn thread_edits(
    source: &str,
    node: &ThreadNode,
    map: &ThreadSourceMap,
    changes: &ThreadChanges,
    edits: &mut Vec<Replacement>,
) -> bool {
    static PREFIX_RE: OnceLock<Regex> = OnceLock::new();
    static DIRECTIVE_RE: OnceLock<Regex> = OnceLock::new();

    let prefix_re = PREFIX_RE
        .get_or_init(|| Regex::new(r"^[^:\r\n]*:(?:\*\*)?[ \t]*").expect("valid regex"));
    let directive_re = DIRECTIVE_RE.get_or_init(|| {
        Regex::new(r"(?i)(?:configured to run|review(?:er| subagent)? (?:on|with|using)|model:)\s+")
            .expect("valid regex")
    });

    let fields = &map.fields;
    let replace_prompt = changes
        .prompt
        .as_deref()
        .is_some_and(|p| p != node.prompt.as_str());

    let push_value = |span: Option<SourceSpan>, text: &str, edits: &mut Vec<Replacement>| -> bool {
        let Some(span) = span else {
            return false;
        };
        if text.contains(['\r', '\n']) {
            return false;
        }
        let Some((byte_start, byte_end)) = span_bytes(source, span) else {
            return false;
        };
        let original = &source[byte_start..byte_end];
        let Some(prefix) = prefix_re.find(original) else {
            return false;
        };
        let start = byte_start + prefix.end();
        let trimmed_end = byte_start + original.trim_end().len();
        edits.push(Replacement {
            byte_start: start,
            byte_end: start.max(trimmed_end),
            text: text.to_string(),
        });
        true
    };

    if let Some(new_title) = &changes.title {
        if new_title.trim().is_empty() || new_title.contains(['\r', '\n']) {
            return false;
        }
        let Some((hdr_start, hdr_end)) = span_bytes(source, map.header) else {
            return false;
        };
        let header = &source[hdr_start..hdr_end];
        let Some(colon) = header.find(':') else {
            return false;
        };
        let after_colon = colon + 1;
        let Some(rel_idx) = header[after_colon..].find(&node.title) else {
            return false;
        };
        let title_start = hdr_start + after_colon + rel_idx;
        edits.push(Replacement {
            byte_start: title_start,
            byte_end: title_start + node.title.len(),
            text: new_title.clone(),
        });
    }

    if changes.declared_wave.is_some() || changes.depends_on.is_some() {
        let wave = match changes.declared_wave {
            Some(w) => w,
            None => node.declared_wave,
        };
        let Some(wave) = wave.filter(|&w| w <= 9_007_199_254_740_991) else {
            return false;
        };
        let deps_slice = changes.depends_on.as_deref().unwrap_or(&node.depends_on);
        let deps = if deps_slice.is_empty() {
            "None".to_string()
        } else {
            deps_slice.join(", ")
        };
        let field = dependency_field(Some(fields));
        if field != "dependsOn" {
            if !push_value(fields.get(field).copied(), &format!("{wave} / {deps}"), edits) {
                return false;
            }
        } else {
            if changes.declared_wave.is_some()
                && !push_value(fields.get("wave").copied(), &wave.to_string(), edits)
            {
                return false;
            }
            if changes.depends_on.is_some()
                && !push_value(fields.get("dependsOn").copied(), &deps, edits)
            {
                return false;
            }
        }
    }

    if let Some(peak) = changes.est_peak_context
        && (peak > 9_007_199_254_740_991
            || !push_value(
                fields.get("estPeakContext").copied(),
                &peak.to_string(),
                edits,
            ))
    {
        return false;
    }

    for (owned, paths_opt) in [
        (true, changes.owned_files.as_ref()),
        (false, changes.read_only_refs.as_ref()),
    ] {
        let Some(paths) = paths_opt else {
            continue;
        };
        let text = if paths.is_empty() {
            "None".to_string()
        } else {
            paths.join(", ")
        };
        let limit = if owned {
            PLAN_LIMITS.max_owned_files
        } else {
            PLAN_LIMITS.max_read_only_refs
        };
        if paths.len() > limit || list(&text, None) != *paths {
            return false;
        }
        if owned && !push_value(fields.get("ownedFiles").copied(), &text, edits) {
            return false;
        }
        if !replace_prompt {
            let prompt_key = if owned {
                "filesToEditCreate"
            } else {
                "readOnlyRefs"
            };
            if !push_value(fields.get(prompt_key).copied(), &text, edits) {
                return false;
            }
        }
    }

    for is_review in [false, true] {
        let field = if is_review { "reviewModel" } else { "runModel" };
        let choice = if is_review {
            changes.review_model.as_ref()
        } else {
            changes.run_model.as_ref()
        };
        let reason = if is_review {
            changes.review_why.as_deref()
        } else {
            changes.run_why.as_deref()
        };
        if choice.is_none() && reason.is_none() {
            continue;
        }
        let hint = if is_review {
            node.review_hint.as_ref()
        } else {
            node.run_hint.as_ref()
        };
        let role = if is_review {
            node.review_role.as_str()
        } else {
            node.run_role.as_str()
        };
        let model = match choice {
            None => hint.map(|h| h.raw.clone()),
            Some(c) => format_model(c, Some(role)),
        };
        let (Some(model), Some(span)) = (model, fields.get(field).copied()) else {
            return false;
        };
        let Some((span_start, span_end)) = span_bytes(source, span) else {
            return false;
        };
        let original = &source[span_start..span_end];
        if reason.is_none()
            && let Some(h) = hint
        {
            let Some(colon) = original.find(':') else {
                return false;
            };
            let after_colon = colon + 1;
            let Some(rel_at) = original[after_colon..].find(&h.raw) else {
                return false;
            };
            let at = after_colon + rel_at;
            edits.push(Replacement {
                byte_start: span_start + at,
                byte_end: span_start + at + h.raw.len(),
                text: model.clone(),
            });
        } else {
            let formatted = match reason {
                Some(r) if !r.is_empty() => format!("{model} {PLAN_DASH} {r}"),
                _ => model.clone(),
            };
            if !push_value(Some(span), &formatted, edits) {
                return false;
            }
        }

        if is_review && let Some(c) = choice && !replace_prompt {
            let (Some(review_span), Some(h)) = (fields.get("endOfCycleReview").copied(), hint)
            else {
                return false;
            };
            let Some(name) = h.model.as_deref().or(h.role.as_deref()) else {
                return false;
            };
            let Some((rev_start, rev_end)) = span_bytes(source, review_span) else {
                return false;
            };
            let body = &source[rev_start..rev_end];
            let mut directives = directive_re.find_iter(body);
            let directive = directives.next();
            if directives.next().is_some() {
                return false;
            }
            let offset = match directive {
                Some(d) => d.end(),
                None => match body.find(':') {
                    Some(c) => c + 1,
                    None => 0,
                },
            };
            let effort_part = match h.effort.as_deref() {
                Some(eff) => format!(r"(?:\s+|\s*/\s*){}", regex::escape(eff)),
                None => String::new(),
            };
            let prefix_opt = if h.model.is_some() { "" } else { "@?" };
            let pat = format!(r"(?i){prefix_opt}{}{effort_part}", regex::escape(name));
            let Ok(sel_re) = Regex::new(&pat) else {
                return false;
            };
            let candidates = &body[offset..];
            let Some((m_start, m_end)) = find_review_selection(candidates, &sel_re, 0) else {
                return false;
            };
            if directive.is_none() && find_review_selection(candidates, &sel_re, m_end).is_some() {
                return false;
            }
            let next = match c {
                ModelChoice::Role(_) => model,
                ModelChoice::Pin(pin) => format!("{} {}", pin[1], pin[2]),
            };
            let start = rev_start + offset + m_start;
            edits.push(Replacement {
                byte_start: start,
                byte_end: start + (m_end - m_start),
                text: next,
            });
        }
    }

    if replace_prompt {
        prompt_edits(source, map, changes.prompt.as_deref().unwrap_or(""), edits)
    } else {
        true
    }
}

fn wire_thread_eq(a: &ThreadNode, b: &ThreadNode) -> bool {
    a.id == b.id
        && a.display_label == b.display_label
        && a.title == b.title
        && a.kind == b.kind
        && a.section == b.section
        && a.depends_on == b.depends_on
        && a.owned_files == b.owned_files
        && a.read_only_refs == b.read_only_refs
        && a.est_peak_context == b.est_peak_context
        && a.run_why == b.run_why
        && a.review_why == b.review_why
        && a.prompt == b.prompt
        && a.declared_wave == b.declared_wave
        && a.run_role == b.run_role
        && a.review_role == b.review_role
        && a.run_hint == b.run_hint
        && a.review_hint == b.review_hint
        && a.run_model == b.run_model
        && a.review_model == b.review_model
        && a.review_fresh == b.review_fresh
}

pub fn apply_plan_edit(
    source: &str,
    document: &PlanDocument,
    edit: &PlanSourcePatch,
) -> Result<String, PatchError> {
    if let PlanSourcePatch::UpdateThread { thread_id, .. } = edit
        && !document.threads.iter().any(|n| n.id == *thread_id)
    {
        return Err(PatchError::MissingThread);
    }
    if let Some(orig) = edit.original_source()
        && orig != source
    {
        return Err(PatchError::Stale);
    }

    let current = scan_plan(source).document;
    let is_refresh = matches!(edit, PlanSourcePatch::RefreshSummary { .. });
    if current.title != document.title
        || current.threads.len() != document.threads.len()
        || (!document.summary_omitted && current.summary != document.summary)
        || (is_refresh
            && edit.original_source().is_none()
            && document.summary_omitted
            && current.source_map.section_a.end != 0)
        || current.source_map.threads != document.source_map.threads
        || current.source_map.section_a != document.source_map.section_a
    {
        return Err(PatchError::Stale);
    }

    let mut edits: Vec<Replacement> = Vec::new();
    let mut ids: HashSet<&str> = HashSet::new();

    for (index, node) in document.threads.iter().enumerate() {
        let Some(live) = current.threads.get(index) else {
            return Err(PatchError::Stale);
        };
        let Some(map) = document.source_map.threads.get(index) else {
            return Err(PatchError::Stale);
        };
        if !wire_thread_eq(live, node) {
            return Err(PatchError::Stale);
        }
        if !ids.insert(node.id.as_str()) {
            return Err(PatchError::Invalid);
        }
        match edit {
            PlanSourcePatch::RefreshSummary { .. } => {}
            PlanSourcePatch::UpdateThread {
                thread_id, changes, ..
            } => {
                if node.id == *thread_id && !thread_edits(source, node, map, changes, &mut edits) {
                    return Err(PatchError::Invalid);
                }
            }
            PlanSourcePatch::RemapRole { role, to, .. } => {
                let changes = ThreadChanges {
                    run_model: (node.run_model.is_none() && node.run_role == *role)
                        .then(|| to.clone()),
                    review_model: (node.review_model.is_none() && node.review_role == *role)
                        .then(|| to.clone()),
                    ..ThreadChanges::default()
                };
                if !thread_edits(source, node, map, &changes, &mut edits) {
                    return Err(PatchError::Invalid);
                }
            }
        }
    }

    if let PlanSourcePatch::RefreshSummary { waves, models, .. } = edit
        && !summary_edits(
            source,
            document,
            &current.summary,
            waves,
            models.as_ref(),
            &mut edits,
        )
    {
        return Err(PatchError::Invalid);
    }

    if edits.is_empty() {
        return Err(PatchError::Invalid);
    }

    edits.sort_by_key(|edit| std::cmp::Reverse(edit.byte_start));
    let mut end = source.len();
    let mut parts: Vec<&str> = Vec::with_capacity(edits.len() * 2 + 1);
    for replacement in &edits {
        if replacement.byte_end > end
            || replacement.byte_start > replacement.byte_end
            || !source.is_char_boundary(replacement.byte_start)
            || !source.is_char_boundary(replacement.byte_end)
        {
            return Err(PatchError::Invalid);
        }
        parts.push(&source[replacement.byte_end..end]);
        parts.push(&replacement.text);
        end = replacement.byte_start;
    }
    parts.push(&source[..end]);
    parts.reverse();
    let updated: String = parts.concat();

    match edit {
        PlanSourcePatch::RemapRole { role, .. } => {
            if document
                .threads
                .iter()
                .any(|n| n.review_model.is_none() && n.review_role == *role)
            {
                let scanned = scan_plan(&updated);
                for (index, node) in document.threads.iter().enumerate() {
                    if node.review_model.is_none()
                        && node.review_role == *role
                        && !scanned
                            .document
                            .threads
                            .get(index)
                            .is_some_and(|t| t.end_of_cycle_review.model_matches)
                    {
                        return Err(PatchError::Invalid);
                    }
                }
            }
        }
        PlanSourcePatch::UpdateThread {
            thread_id, changes, ..
        } => {
            if changes.review_model.is_some()
                || changes.prompt.is_some()
                || changes.owned_files.is_some()
                || changes.read_only_refs.is_some()
            {
                let scanned = scan_plan(&updated);
                let Some(node) = scanned.document.threads.iter().find(|t| t.id == *thread_id)
                else {
                    return Err(PatchError::Invalid);
                };
                let limit_hit = scanned.diagnostics.iter().any(|d| {
                    d.code == crate::grammar::ParseDiagnosticCode::Limit
                        && d.thread_id
                            .as_deref()
                            .is_none_or(|id| id == thread_id.as_str())
                });
                if limit_hit
                    || changes
                        .owned_files
                        .as_ref()
                        .is_some_and(|of| node.owned_files != *of)
                    || ((changes.owned_files.is_some() || changes.prompt.is_some())
                        && node.files_to_edit_create != node.owned_files)
                    || changes
                        .read_only_refs
                        .as_ref()
                        .is_some_and(|rr| node.read_only_refs != *rr)
                    || (changes.review_model.is_some() && !node.end_of_cycle_review.model_matches)
                {
                    return Err(PatchError::Invalid);
                }
            }
        }
        PlanSourcePatch::RefreshSummary { .. } => {}
    }

    Ok(updated)
}
